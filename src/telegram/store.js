import { describeError } from "../shared/log.js";

/**
 * Persistent bridge state, kept in opencode's own plugin storage (`ctx.storage`).
 *
 * opencode stores it in its database under this plugin's namespace, shared by every
 * project and process, so no extra database file is needed. Keys:
 *   tg:topic:<sessionID>   -> { threadId, name, archived, createdAt }
 *   tg:thread:<threadId>   -> sessionID (reverse index for inbound messages)
 *   tg:session:<sessionID> -> { slug, title, directory, parentID, pid, createdAt, updatedAt }
 *   tg:offset              -> { offset, at } last processed Telegram update
 *   tg:inbox:<pid>:<id>    -> cross-process relay messages (see relay.js)
 *   tg:proc:<pid>          -> { at } heartbeat of each running opencode process with the bridge
 *   tg:named:<key>         -> { threadId } topics owned by features (e.g. RunPod)
 *
 * Reads hit an in-memory cache first; lookups that can be affected by another
 * process fall back to storage.
 */
export const KEYS = {
  topic: "tg:topic:",
  thread: "tg:thread:",
  session: "tg:session:",
  offset: "tg:offset",
  inbox: "tg:inbox:",
  proc: "tg:proc:",
  named: "tg:named:",
};

const MAX_SESSIONS = 2000;

export class Store {
  constructor({ storage, log }) {
    this.storage = storage; // () => ctx.storage of any attached instance
    this.log = log;
    this.topics = new Map();
    this.threads = new Map();
    this.sessions = new Map();
  }

  kv() {
    const storage = this.storage();
    if (!storage) throw new Error("no opencode storage available");
    return storage;
  }

  async load() {
    for (const { key, value } of await this.scanAll(KEYS.topic)) {
      if (isTopic(value)) this.cacheTopic(key.slice(KEYS.topic.length), value);
    }
    for (const { key, value } of await this.scanAll(KEYS.session)) {
      if (value && typeof value === "object") this.sessions.set(key.slice(KEYS.session.length), value);
    }
    await this.prune();
    this.log.info("bridge state loaded", { topics: this.topics.size, sessions: this.sessions.size });
  }

  async scanAll(prefix) {
    const entries = [];
    let after;
    for (let page = 0; page < 100; page++) {
      const result = await this.kv().scan({ prefix, after, limit: 500 });
      entries.push(...(result?.entries ?? []));
      if (!result?.next) break;
      after = result.next;
    }
    return entries;
  }

  async scan(prefix, limit = 100) {
    const result = await this.kv().scan({ prefix, limit });
    return result?.entries ?? [];
  }

  async get(key) {
    return this.kv().get(key);
  }

  async put(key, value) {
    try {
      await this.kv().set(key, JSON.parse(JSON.stringify(value)));
    } catch (error) {
      this.log.error("storage write failed", { key, error: describeError(error) });
    }
  }

  async del(key) {
    try {
      await this.kv().remove(key);
    } catch (error) {
      this.log.warn("storage delete failed", { key, error: describeError(error) });
    }
  }

  // --- topics ---------------------------------------------------------------

  topic(sessionID) {
    return this.topics.get(sessionID);
  }

  async topicFresh(sessionID) {
    try {
      const value = await this.get(KEYS.topic + sessionID);
      if (isTopic(value)) {
        this.cacheTopic(sessionID, value);
        return value;
      }
      this.dropCachedTopic(sessionID);
      return undefined;
    } catch (error) {
      this.log.warn("topic lookup failed", { error: describeError(error) });
      return this.topics.get(sessionID);
    }
  }

  async sessionForThread(threadId) {
    const cached = this.threads.get(threadId);
    if (cached) return cached;
    try {
      const sessionID = await this.get(KEYS.thread + threadId);
      if (typeof sessionID !== "string") return undefined;
      const topic = await this.topicFresh(sessionID);
      return topic?.threadId === threadId ? sessionID : undefined;
    } catch (error) {
      this.log.warn("thread lookup failed", { error: describeError(error) });
      return undefined;
    }
  }

  async saveTopic(sessionID, topic) {
    const previous = this.topics.get(sessionID);
    const moved = previous?.threadId !== topic.threadId;
    if (previous && moved) {
      this.threads.delete(previous.threadId);
      await this.del(KEYS.thread + previous.threadId);
    }
    this.cacheTopic(sessionID, topic);
    await this.put(KEYS.topic + sessionID, topic);
    if (moved) await this.put(KEYS.thread + topic.threadId, sessionID);
  }

  async removeTopic(sessionID) {
    const topic = this.topics.get(sessionID);
    this.dropCachedTopic(sessionID);
    if (topic) await this.del(KEYS.thread + topic.threadId);
    await this.del(KEYS.topic + sessionID);
  }

  cacheTopic(sessionID, topic) {
    this.topics.set(sessionID, topic);
    this.threads.set(topic.threadId, sessionID);
  }

  dropCachedTopic(sessionID) {
    const topic = this.topics.get(sessionID);
    if (topic && this.threads.get(topic.threadId) === sessionID) this.threads.delete(topic.threadId);
    this.topics.delete(sessionID);
  }

  // --- session registry -------------------------------------------------------

  session(sessionID) {
    return this.sessions.get(sessionID);
  }

  async sessionFresh(sessionID) {
    try {
      const value = await this.get(KEYS.session + sessionID);
      if (value && typeof value === "object") {
        this.sessions.set(sessionID, value);
        return value;
      }
    } catch (error) {
      this.log.warn("session lookup failed", { error: describeError(error) });
    }
    return this.sessions.get(sessionID);
  }

  /** Merges `patch` into the registry entry; skips the write when nothing meaningful changed. */
  async upsertSession(sessionID, patch, now = Date.now()) {
    const previous = this.sessions.get(sessionID);
    const next = { ...(previous ?? { createdAt: now }), ...withoutUndefined(patch) };
    const changed = !previous || Object.keys(patch).some((key) => patch[key] !== undefined && previous[key] !== patch[key]);
    if (!changed && now - (previous.updatedAt ?? 0) < 60_000) return previous;
    next.updatedAt = now;
    this.sessions.set(sessionID, next);
    await this.put(KEYS.session + sessionID, next);
    return next;
  }

  listSessions() {
    return [...this.sessions.entries()].map(([id, value]) => ({ id, ...value }));
  }

  /** Forget the oldest sessions that have no topic once the registry grows large. */
  async prune() {
    if (this.sessions.size <= MAX_SESSIONS) return;
    const removable = this.listSessions()
      .filter((session) => !this.topics.has(session.id))
      .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
      .slice(0, this.sessions.size - MAX_SESSIONS);
    for (const session of removable) {
      this.sessions.delete(session.id);
      await this.del(KEYS.session + session.id);
    }
  }
}

function isTopic(value) {
  return value !== null && typeof value === "object" && Number.isInteger(value.threadId);
}

function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
