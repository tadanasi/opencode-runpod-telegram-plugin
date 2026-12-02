import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { consumeEvents, createSeenSet, normalizeDirectory, sleep } from "../shared/events.js";
import { describeError } from "../shared/log.js";
import { CODE_VERSION } from "../shared/version.js";
import { TelegramApi, TelegramError } from "./api.js";
import { CommandRegistry, findSession, parseCommand, registerBuiltinCommands } from "./commands.js";
import { escapeHtml, projectName, topicName, truncate } from "./format.js";
import { createPollerLock, isPidAlive } from "./lock.js";
import { onModelButton } from "./model-menu.js";
import * as notify from "./notify.js";
import { QuestionBridge } from "./questions.js";
import { Relay } from "./relay.js";
import { KEYS, Store } from "./store.js";
import { Tracker, contentText } from "./tracker.js";

const HUB_KEY = Symbol.for("opencode-js-plugin/telegram-hub");
const SEEN_KEY = Symbol.for("opencode-js-plugin/seen-events");

const DAY_MS = 24 * 60 * 60_000;
/** Messages older than this (e.g. queued while opencode was down) are never executed. */
const STALE_MESSAGE_S = 10 * 60;
const TOPIC_RETRY_MS = 10 * 60_000;
const PROCESS_HEARTBEAT_MS = 20_000;
const PROCESS_STALE_MS = 60_000;
const RUN_ENDED = "✖️ No longer pending: the run ended.";
const OFFSET_RESUME_MS = 60 * 60_000;
const DECISION_CHECK_MS = 15_000;

/** Everything else on the event stream (streaming deltas, usage, ...) is dropped before any work. */
const EVENTS = new Set([
  "session.created",
  "session.renamed",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "permission.asked",
  "permission.replied",
  "form.created",
]);

const firstSighting = createSeenSet(SEEN_KEY);

/** The Telegram hub of this process, if the bridge is running (used by other features). */
export function getTelegramHub() {
  const hub = globalThis[HUB_KEY];
  return hub && !hub.stopped ? hub : null;
}

/**
 * Attaches one opencode plugin instance (one per project directory) to the
 * process-wide hub, creating the hub on first use. Returns the cleanup function.
 */
export async function attachTelegram(ctx, config, log) {
  let hub = globalThis[HUB_KEY];
  if (hub && !hub.stopped && hub.codeVersion !== CODE_VERSION) {
    // The old hub keeps serving its instances until they reload; the poller lock
    // passes to the new hub once the old one has no instances left.
    log.info("plugin code changed; starting a new Telegram hub");
    hub = null;
  }
  if (!hub || hub.stopped) {
    hub = new TelegramHub(config, log);
    hub.codeVersion = CODE_VERSION;
    globalThis[HUB_KEY] = hub;
  } else {
    hub.checkConfig(config.telegram);
  }
  return hub.attach(ctx);
}

/**
 * One hub per opencode process, shared by every project's plugin instance:
 *   - outbound: opencode events -> Telegram (one forum topic per root session)
 *   - inbound:  Telegram updates -> opencode (prompts, permission replies, answers, commands)
 * Only one process polls Telegram (lock.js); actions for sessions run by another
 * process are relayed to it (relay.js).
 */
export class TelegramHub {
  constructor(config, log, deps = {}) {
    this.config = config.telegram;
    this.log = log;
    this.pid = deps.pid ?? process.pid;
    this.now = deps.now ?? Date.now;
    this.isPidAlive = deps.isPidAlive ?? isPidAlive;
    this.chatId = this.config.chatId;
    this.allowed = new Set(this.config.allowedUserIds.map(String));
    this.api = deps.api ?? new TelegramApi({ token: this.config.botToken, fetch: deps.fetch, sleep: deps.sleep, log });
    this.lock =
      deps.lock ?? createPollerLock({ file: path.join(config.dataDir, "telegram-poller.lock"), pid: this.pid, now: this.now, log });
    this.sleep = deps.sleep ?? ((ms, signal) => sleep(ms, signal));

    this.instancesById = new Map();
    this.store = new Store({ storage: () => this.anyInstance()?.ctx.storage, log });
    this.tracker = new Tracker({ now: this.now });
    this.questions = new QuestionBridge(this);
    this.relay = new Relay(this);
    this.commands = new CommandRegistry();
    registerBuiltinCommands(this.commands);

    this.paused = this.config.startPaused === true;
    this.decisionTimeoutMs = (Number(this.config.decisionTimeoutMinutes) || 0) * 60_000; // 0 = wait forever
    this.buttons = new Map(); // token -> { kind, payload, expires }
    this.buttonKinds = new Map(); // extra button kinds registered by other features (e.g. RunPod)
    this.errorHints = new Map(); // name -> (sessionID, error) => hint text for failed runs
    this.permissions = new Map(); // permission request id -> Telegram message state
    this.sentIndex = new Map(); // Telegram message id -> root session id (reply routing)
    this.topicInflight = new Map();
    this.chains = new Map();
    this.sendChain = Promise.resolve();
    this.foreignChats = new Set();
    this.timers = [];
    this.started = false;
    this.stopped = false;
    this.ready = Promise.resolve();
    this.poller = null;
    this.isLeader = false;
    this.fatal = null;
    this.botUsername = null;
    this.topicsBlockedUntil = 0;
    this.warnedTopics = false;
    this.offset = 0;

    log.addSecret(this.config.botToken);
  }

  /**
   * Every project attaching to this hub brings its own resolved config. Chat and bot
   * stay as first configured; allowlists are intersected so the strictest one wins.
   */
  checkConfig(telegram) {
    if (telegram?.chatId !== this.chatId || telegram?.botToken !== this.config.botToken) {
      this.log.warn("another project supplied a different Telegram chat or bot; the first one stays in use");
    }
    const other = new Set((telegram?.allowedUserIds ?? []).map(String));
    const narrowed = [...this.allowed].filter((id) => other.has(id));
    if (narrowed.length !== this.allowed.size) {
      this.log.warn("projects configure different allowed_user_ids; only users allowed by all of them keep access");
      this.allowed = new Set(narrowed);
    }
  }

  randomToken() {
    return randomBytes(6).toString("base64url");
  }

  // --- lifecycle ------------------------------------------------------------------

  async attach(ctx) {
    const instance = {
      id: randomUUID(),
      ctx,
      directory: String(ctx.location?.directory ?? ""),
      controller: new AbortController(),
    };
    instance.project = projectName(instance.directory);
    this.instancesById.set(instance.id, instance);
    if (!this.started) this.start();

    try {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "telegram-pause",
          description: "Pause Telegram notifications",
          execute: () => this.setPaused(true, "opencode"),
        });
        editor.add({
          name: "telegram-resume",
          description: "Resume Telegram notifications",
          execute: () => this.setPaused(false, "opencode"),
        });
      });
    } catch (error) {
      this.log.warn("could not register /telegram-pause and /telegram-resume", { error: describeError(error) });
    }
    try {
      await this.questions.install(ctx);
    } catch (error) {
      this.log.warn("could not bridge the question tool", { error: describeError(error) });
    }
    this.consumeEvents(instance);
    this.log.info("plugin instance attached", { directory: instance.directory, instances: this.instancesById.size });
    return () => this.detach(instance.id);
  }

  async detach(instanceID) {
    const instance = this.instancesById.get(instanceID);
    if (!instance) return;
    instance.controller.abort();
    // Stop before removing the last instance: saving state needs its storage handle.
    if (this.instancesById.size === 1) await this.stop();
    this.instancesById.delete(instanceID);
    this.log.info("plugin instance detached", { directory: instance.directory, instances: this.instancesById.size });
  }

  start() {
    this.started = true;
    this.ready = this.store
      .load()
      .catch((error) => {
        this.log.error("could not load bridge state", { error: describeError(error) });
      })
      .then(() => this.heartbeat());
    this.every(5_000, () => this.leaderTick());
    this.every(1_500, () => (this.isLeader ? undefined : this.relay.poll()));
    this.every(PROCESS_HEARTBEAT_MS, () => this.heartbeat());
    this.every(DECISION_CHECK_MS, () => this.expireDecisions());
    this.every(10 * 60_000, () => this.sweep());
    queueMicrotask(() => this.leaderTick());
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    clearTimeout(this.menuRefresh);
    this.questions.cancelAll("✖️ Cancelled: the opencode plugin stopped.");
    this.poller?.controller.abort();
    this.lock.release();
    this.isLeader = false;
    // During a hot reload a newer hub in this process keeps the heartbeat alive.
    if (globalThis[HUB_KEY] === this) {
      delete globalThis[HUB_KEY];
      await this.store.del(KEYS.proc + this.pid);
    }
    this.log.info("telegram bridge stopped");
  }

  /**
   * Marks this process as running the bridge (other processes relay only to live
   * heartbeats); the poller also refreshes its saved offset so a restart can resume.
   */
  async heartbeat() {
    if (this.stopped) return;
    await this.store.put(KEYS.proc + this.pid, { at: this.now() });
    if (this.isLeader && this.offset > 0) await this.saveOffset(this.offset);
  }

  /**
   * True only for an opencode process that runs this bridge right now. A bare pid
   * check is not enough: Windows reuses pids quickly, and a message relayed to a pid
   * that now belongs to some other program would be lost without any feedback.
   */
  async isProcessAlive(pid) {
    if (pid === this.pid) return true;
    if (!Number.isInteger(pid) || !this.isPidAlive(pid)) return false;
    try {
      const record = await this.store.get(KEYS.proc + pid);
      return this.now() - Number(record?.at ?? 0) < PROCESS_STALE_MS;
    } catch {
      return false;
    }
  }

  every(ms, task) {
    const timer = setInterval(() => {
      Promise.resolve()
        .then(task)
        .catch((error) => this.log.error("periodic task failed", { error: describeError(error) }));
    }, ms);
    timer.unref?.();
    this.timers.push(timer);
  }

  /**
   * The user is away: permission requests and questions left unanswered for
   * `decision_timeout_minutes` are settled so the agent can go on (see
   * notify.expirePermissions and QuestionBridge.expire). This also covers requests
   * that were not posted to Telegram because notifications are paused or turned off.
   */
  async expireDecisions() {
    if (this.stopped) return;
    // Questions first: one that still waits for its "question" permission is left to that permission's timeout.
    this.questions.expire();
    await notify.expirePermissions(this);
  }

  sweep() {
    const now = this.now();
    for (const [token, entry] of this.buttons) if (entry.expires < now) this.buttons.delete(token);
    for (const [requestID, pending] of this.permissions) {
      if (now - pending.createdAt > DAY_MS) {
        this.permissions.delete(requestID);
        for (const data of pending.buttons) this.dropButton(data);
      }
    }
    this.tracker.prune();
    if (this.isLeader) return this.relay.sweep();
  }

  // --- instances ------------------------------------------------------------------

  instances() {
    return [...this.instancesById.values()];
  }

  anyInstance() {
    return this.instancesById.values().next().value ?? null;
  }

  /** The plugin instance for a project directory, or any instance (sessions are global in opencode v2). */
  instanceFor(directory) {
    const wanted = normalizeDirectory(directory);
    const all = this.instances();
    return all.find((instance) => normalizeDirectory(instance.directory) === wanted) ?? all[0] ?? null;
  }

  async instanceForSession(sessionID) {
    return this.instanceFor((await this.sessionInfo(sessionID)).directory);
  }

  hasInstanceFor(directory) {
    const wanted = normalizeDirectory(directory);
    for (const instance of this.instancesById.values()) {
      if (normalizeDirectory(instance.directory) === wanted) return true;
    }
    return false;
  }

  /** Project name -> directory, from loaded projects first, then from sessions seen before. */
  knownProjects() {
    const projects = new Map();
    for (const instance of this.instances()) projects.set(instance.project.toLowerCase(), instance.directory);
    const sessions = this.store
      .listSessions()
      .filter((session) => session.directory)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const session of sessions) {
      const name = projectName(session.directory).toLowerCase();
      if (!projects.has(name)) projects.set(name, session.directory);
    }
    return projects;
  }

  // --- opencode events ------------------------------------------------------------

  /** Reads the instance's event stream for as long as it is attached (resubscribing on failure). */
  consumeEvents(instance) {
    consumeEvents({
      ctx: instance.ctx,
      signal: instance.controller.signal,
      onEvent: (event) => this.onEvent(event),
      log: this.log,
      sleep: this.sleep,
      isStopped: () => this.stopped,
    });
  }

  /**
   * opencode delivers every project's events to every plugin instance, so events are
   * de-duplicated by id and only handled for projects this plugin is attached to
   * (a plugin enabled for one project must not forward the others). State updates
   * happen synchronously; Telegram work is queued per session to keep messages in order.
   */
  onEvent(event) {
    const type = event?.type;
    if (this.stopped || !EVENTS.has(type)) return;
    const data = event.data ?? {};
    const directory = event.location?.directory ?? data.location?.directory;
    if (directory && !this.hasInstanceFor(directory)) return;
    // After a hot reload the newest hub handles events; checked before marking the event seen.
    const current = globalThis[HUB_KEY];
    if (current && current !== this && !current.stopped && (!directory || current.hasInstanceFor(directory))) return;
    if (!firstSighting(event.id)) return;
    if (type === "form.created") return this.questions.onFormCreated(data.form);
    const sessionID = data.sessionID;
    if (typeof sessionID !== "string") return;

    switch (type) {
      case "session.text.ended":
        return this.tracker.textEnded(sessionID, data.assistantMessageID, data.ordinal, data.text);
      case "session.reasoning.ended":
        return this.tracker.reasoning(sessionID, data.text);
      case "session.tool.input.started":
        return this.tracker.toolNamed(sessionID, data.id, data.name);
      case "session.tool.called":
        return this.tracker.toolCalled(sessionID, data.id, data.input);
      case "session.tool.success":
        return this.tracker.toolFinished(sessionID, data.id, "completed", contentText(data.content));
      case "session.tool.failed":
        return this.tracker.toolFinished(sessionID, data.id, "error", data.error?.message ?? "");
      case "session.created":
        this.tracker.markLocal(sessionID);
        return this.queue(sessionID, () =>
          this.rememberSession(sessionID, {
            slug: data.slug,
            title: data.title,
            directory: data.location?.directory ?? event.location?.directory,
            parentID: data.parentID ?? null,
            pid: this.pid,
          }),
        );
      case "session.renamed":
        return this.queue(sessionID, () => this.onRenamed(sessionID, data.title));
      case "session.deleted":
        this.tracker.forget(sessionID);
        return this.queue(sessionID, () => this.onDeleted(sessionID));
      case "session.execution.started":
        this.tracker.runStarted(sessionID);
        return this.queue(sessionID, () => this.markLocal(sessionID));
      case "session.execution.succeeded": {
        const text = this.tracker.runEnded(sessionID, "succeeded");
        return this.queue(sessionID, async () => {
          await notify.closeSessionPermissions(this, sessionID, RUN_ENDED);
          await notify.runFinished(this, sessionID, text);
        });
      }
      case "session.execution.failed":
        this.tracker.runEnded(sessionID, "failed");
        return this.queue(sessionID, async () => {
          await notify.closeSessionPermissions(this, sessionID, RUN_ENDED);
          await notify.runFailed(this, sessionID, data.error);
        });
      case "session.execution.interrupted":
        this.tracker.runEnded(sessionID, "interrupted");
        return this.queue(sessionID, async () => {
          await notify.closeSessionPermissions(this, sessionID, RUN_ENDED);
          await notify.runInterrupted(this, sessionID, data.reason);
        });
      case "permission.asked":
        this.tracker.markLocal(sessionID);
        return this.queue(sessionID, async () => {
          await this.markLocal(sessionID);
          await notify.permissionAsked(this, data);
        });
      case "permission.replied":
        return this.queue(sessionID, () => notify.permissionReplied(this, data));
    }
  }

  queue(key, task) {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous
      .then(() => this.ready)
      .then(task)
      .catch((error) => this.log.error("event handling failed", { error: describeError(error) }));
    this.chains.set(key, next);
    next.then(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  async onRenamed(sessionID, title) {
    if (typeof title !== "string" || !title.trim()) return;
    const info = await this.rememberSession(sessionID, { title });
    const topic = this.store.topic(sessionID);
    if (!topic || info.parentID) return;
    const name = topicName(projectName(info.directory), title);
    if (topic.name === name) return;
    try {
      await this.api.call("editForumTopic", { chat_id: this.chatId, message_thread_id: topic.threadId, name });
      await this.store.saveTopic(sessionID, { ...topic, name });
    } catch (error) {
      this.log.warn("could not rename topic", { error: describeError(error) });
    }
  }

  async onDeleted(sessionID) {
    const topic = this.store.topic(sessionID) ?? (await this.store.topicFresh(sessionID));
    if (topic) {
      await this.sendMessage(topic.threadId, "🗑️ This session was deleted in opencode.").catch(() => {});
      await this.api.call("closeForumTopic", { chat_id: this.chatId, message_thread_id: topic.threadId }).catch(() => {});
      await this.store.removeTopic(sessionID);
    }
    this.store.sessions.delete(sessionID);
    await this.store.del(KEYS.session + sessionID);
  }

  // --- sessions ---------------------------------------------------------------------

  rememberSession(sessionID, patch) {
    return this.store.upsertSession(sessionID, patch, this.now());
  }

  markLocal(sessionID) {
    this.tracker.markLocal(sessionID);
    return this.rememberSession(sessionID, { pid: this.pid });
  }

  /** Registry entry for a session, completed from opencode when the plugin has not seen it before. */
  async sessionInfo(sessionID) {
    let info = this.store.session(sessionID);
    if (info?.directory) return { id: sessionID, ...info };
    info = await this.store.sessionFresh(sessionID);
    if (info?.directory) return { id: sessionID, ...info };
    const instance = this.anyInstance();
    if (instance) {
      try {
        const live = await instance.ctx.session.get({ sessionID });
        if (live) {
          info = await this.rememberSession(sessionID, {
            title: live.title,
            directory: live.location?.directory,
            parentID: live.parentID ?? null,
          });
        }
      } catch (error) {
        this.log.debug("session lookup failed", { sessionID, error: describeError(error) });
      }
    }
    return { id: sessionID, ...(info ?? {}) };
  }

  /** Subagent sessions share their root session's topic. */
  async rootOf(sessionID) {
    let current = sessionID;
    for (let depth = 0; depth < 10; depth++) {
      const info = await this.sessionInfo(current);
      if (!info.parentID || info.parentID === current) return current;
      current = info.parentID;
    }
    return current;
  }

  /** pid of the opencode process that runs the session (this process unless another live one claimed it). */
  async ownerOf(sessionID) {
    if (this.tracker.isLocal(sessionID)) return this.pid;
    const info = await this.store.sessionFresh(sessionID);
    const pid = Number(info?.pid);
    if (Number.isInteger(pid) && pid !== this.pid && (await this.isProcessAlive(pid))) return pid;
    return this.pid;
  }

  async subagentSuffix(sessionID) {
    return (await this.sessionInfo(sessionID)).parentID ? " · <i>subagent</i>" : "";
  }

  /** Inside a topic the topic name already says which session this is; in the main chat, say it. */
  async contextLabel(sessionID) {
    const rootID = await this.rootOf(sessionID);
    if (this.store.topic(rootID) || this.now() >= this.topicsBlockedUntil) return "";
    const info = await this.sessionInfo(rootID);
    return ` · ${escapeHtml(projectName(info.directory))} · <b>${escapeHtml(truncate(info.title ?? "session", 60))}</b>`;
  }

  shouldNotify(kind) {
    return !this.stopped && !this.paused && this.config.notify[kind] !== false;
  }

  async setPaused(paused, source) {
    if (this.paused === paused) return;
    this.paused = paused;
    this.log.info(paused ? "notifications paused" : "notifications resumed", { source });
    await this.sendMessage(null, paused ? "🔕 Notifications paused from opencode." : "🔔 Notifications resumed.").catch(() => {});
  }

  // --- topics ---------------------------------------------------------------------

  async ensureTopic(sessionID) {
    const rootID = await this.rootOf(sessionID);
    const existing = this.store.topic(rootID) ?? (await this.store.topicFresh(rootID));
    if (existing) {
      if (existing.archived) await this.reopenTopic(rootID);
      return existing.threadId;
    }
    if (this.now() < this.topicsBlockedUntil) return null;
    let pending = this.topicInflight.get(rootID);
    if (!pending) {
      pending = this.createTopic(rootID).finally(() => this.topicInflight.delete(rootID));
      this.topicInflight.set(rootID, pending);
    }
    return pending;
  }

  async createTopic(rootID) {
    const info = await this.sessionInfo(rootID);
    const name = topicName(projectName(info.directory), info.title);
    try {
      const topic = await this.api.call("createForumTopic", { chat_id: this.chatId, name });
      const threadId = topic?.message_thread_id;
      if (!Number.isInteger(threadId)) throw new Error("createForumTopic returned no thread id");
      await this.store.saveTopic(rootID, { threadId, name, archived: false, createdAt: this.now() });
      this.log.info("created topic", { sessionID: rootID, threadId });
      return threadId;
    } catch (error) {
      this.log.error("could not create a forum topic; using the main chat", { error: describeError(error) });
      if (error instanceof TelegramError && (error.code === 400 || error.code === 403)) {
        this.topicsBlockedUntil = this.now() + TOPIC_RETRY_MS;
        if (!this.warnedTopics) {
          this.warnedTopics = true;
          await this.sendMessage(
            null,
            "⚠️ I can't create forum topics in this chat. Enable Topics for the group and make me an admin with <b>Manage Topics</b>. Until then sessions post here; reply to a message to continue its session.",
          ).catch(() => {});
        }
      }
      return null;
    }
  }

  async archiveTopic(sessionID) {
    const topic = this.store.topic(sessionID);
    if (!topic) return false;
    await this.store.saveTopic(sessionID, { ...topic, archived: true });
    await this.api
      .call("closeForumTopic", { chat_id: this.chatId, message_thread_id: topic.threadId })
      .catch((error) => this.log.warn("could not close topic", { error: describeError(error) }));
    return true;
  }

  async reopenTopic(sessionID) {
    const topic = this.store.topic(sessionID);
    if (!topic) return false;
    await this.api.call("reopenForumTopic", { chat_id: this.chatId, message_thread_id: topic.threadId }).catch((error) => {
      if (!/TOPIC_NOT_MODIFIED/i.test(error?.description ?? "")) this.log.warn("could not reopen topic", { error: describeError(error) });
    });
    await this.store.saveTopic(sessionID, { ...topic, archived: false });
    return true;
  }

  /** t.me link to a topic; only supergroups (-100...) have one. */
  topicLink(threadId) {
    return this.chatId.startsWith("-100") && Number.isInteger(threadId) ? `https://t.me/c/${this.chatId.slice(4)}/${threadId}` : null;
  }

  // --- sending --------------------------------------------------------------------

  /** Posts into the session's topic (created on first use); recovers from deleted or closed topics. */
  async sendToSession(sessionID, html, options = {}) {
    const rootID = await this.rootOf(sessionID);
    const threadId = await this.ensureTopic(rootID);
    const send = (thread) => this.sendMessage(thread, html, { ...options, sessionID: rootID });
    try {
      return await send(threadId);
    } catch (error) {
      if (!(error instanceof TelegramError) || threadId == null) throw error;
      if (error.isTopicClosed) {
        await this.reopenTopic(rootID);
        return send(threadId);
      }
      if (error.isThreadMissing) {
        this.log.warn("topic was deleted in Telegram; creating a new one", { sessionID: rootID });
        await this.store.removeTopic(rootID);
        return send(await this.ensureTopic(rootID));
      }
      throw error;
    }
  }

  async sendFileToSession(sessionID, filename, content) {
    const threadId = await this.ensureTopic(await this.rootOf(sessionID));
    return this.serial(() =>
      this.api.upload(
        "sendDocument",
        { chat_id: this.chatId, message_thread_id: threadId ?? undefined },
        { field: "document", name: filename, content, type: "text/plain" },
      ),
    );
  }

  sendMessage(threadId, html, options = {}) {
    return this.serial(async () => {
      const params = { chat_id: this.chatId, text: html };
      if (threadId != null) params.message_thread_id = threadId;
      if (options.buttons) params.reply_markup = { inline_keyboard: options.buttons };
      if (options.replyTo) params.reply_parameters = { message_id: options.replyTo, allow_sending_without_reply: true };
      const message = await this.api.sendHtml(params);
      if (options.sessionID && message?.message_id) this.rememberSent(message.message_id, options.sessionID);
      return message;
    });
  }

  replyTo(inbound, html, options = {}) {
    return this.sendMessage(inbound?.threadId ?? null, html, { replyTo: inbound?.messageId ?? undefined, ...options });
  }

  /** Omitting `buttons` removes the message's inline keyboard. */
  editMessage(messageId, html, buttons) {
    return this.serial(() =>
      this.api.editHtml({
        chat_id: this.chatId,
        message_id: messageId,
        text: html,
        ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
      }),
    );
  }

  editMarkup(messageId, buttons) {
    return this.serial(() =>
      this.api
        .call("editMessageReplyMarkup", { chat_id: this.chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons } })
        .catch((error) => {
          if (!(error instanceof TelegramError && error.isNotModified)) throw error;
        }),
    );
  }

  /** Small visual acknowledgement that a message reached opencode. */
  react(inbound, emoji) {
    if (!inbound?.messageId) return;
    this.api
      .call(
        "setMessageReaction",
        { chat_id: this.chatId, message_id: inbound.messageId, reaction: [{ type: "emoji", emoji }] },
        { retries: 0 },
      )
      .catch(() => {});
  }

  /** Telegram calls are serialized so messages keep their order and bursts stay under rate limits. */
  serial(task) {
    const run = this.sendChain.then(task, task);
    this.sendChain = run.catch(() => {});
    return run;
  }

  rememberSent(messageId, sessionID) {
    this.sentIndex.set(messageId, sessionID);
    if (this.sentIndex.size > 2000) this.sentIndex.delete(this.sentIndex.keys().next().value);
  }

  button(kind, payload, ttlMs = DAY_MS) {
    const token = this.randomToken();
    this.buttons.set(token, { kind, payload, expires: this.now() + ttlMs });
    return `${kind}:${this.pid.toString(36)}:${token}`;
  }

  dropButton(data) {
    const parsed = parseButtonData(data);
    if (parsed) this.buttons.delete(parsed.token);
  }

  // --- Telegram polling (one process only) -------------------------------------------

  leaderTick() {
    if (this.stopped || this.fatal) return;
    if (this.poller) {
      if (!this.lock.heartbeat()) {
        this.log.warn("another process took over Telegram polling");
        this.stopPoller();
      }
      return;
    }
    if (!this.lock.tryAcquire()) return;
    const controller = new AbortController();
    this.poller = { controller };
    this.isLeader = true;
    this.pollLoop(controller.signal)
      .catch((error) => this.log.error("Telegram polling crashed", { error: describeError(error) }))
      .finally(() => {
        if (this.poller?.controller !== controller) return;
        this.poller = null;
        this.isLeader = false;
        this.lock.release();
      });
  }

  stopPoller() {
    this.poller?.controller.abort();
    this.poller = null;
    this.isLeader = false;
  }

  async pollLoop(signal) {
    await this.ready;
    await this.onBecameLeader();
    let offset = await this.initialOffset();
    this.offset = offset;
    let failures = 0;
    while (!signal.aborted) {
      let updates;
      try {
        updates = await this.api.call(
          "getUpdates",
          { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
          { timeoutMs: 40_000, signal, retries: 0 },
        );
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof TelegramError && error.isUnauthorized) {
          this.fatal = "unauthorized";
          this.log.error("Telegram rejected the bot token (401); polling stopped until opencode restarts");
          break;
        }
        if (error instanceof TelegramError && error.isConflict) {
          this.log.warn("another program is polling this bot (409 Conflict); retrying in 30s");
          await this.sleep(30_000, signal);
          continue;
        }
        failures += 1;
        this.log.warn("Telegram poll failed", { error: describeError(error), failures });
        await this.sleep(Math.min(30_000, 1000 * 2 ** failures), signal);
        continue;
      }
      for (const update of Array.isArray(updates) ? updates : []) {
        if (signal.aborted) break;
        offset = Math.max(offset, update.update_id + 1);
        // Saved before handling (at most once): after a crash or restart the next poller
        // skips this update instead of running a prompt or command twice.
        await this.saveOffset(offset);
        await this.dispatch(update);
      }
    }
  }

  async onBecameLeader() {
    this.log.info("this process now polls Telegram", { pid: this.pid });
    try {
      const me = await this.api.call("getMe");
      this.botUsername = me?.username ?? null;
    } catch (error) {
      this.log.warn("getMe failed", { error: describeError(error) });
    }
    await this.publishCommandMenu();
  }

  async publishCommandMenu() {
    try {
      await this.api.call("setMyCommands", { commands: this.commands.menu(), scope: { type: "chat", chat_id: this.chatId } });
    } catch (error) {
      this.log.warn("could not register the command menu", { error: describeError(error) });
    }
  }

  /** Other features call this after adding commands so Telegram's "/" menu lists them. */
  refreshCommandMenu() {
    if (!this.isLeader || this.menuRefresh) return;
    this.menuRefresh = setTimeout(() => {
      this.menuRefresh = null;
      if (this.isLeader && !this.stopped) void this.publishCommandMenu();
    }, 1000);
    this.menuRefresh.unref?.();
  }

  /** Registers a button kind handled by another feature: handler(entry, inbound) -> toast text. */
  registerButtonKind(kind, handler) {
    if (!/^[a-z]{1,2}$/.test(kind) || ["p", "q", "m"].includes(kind)) throw new Error(`invalid button kind: ${kind}`);
    this.buttonKinds.set(kind, handler);
  }

  /**
   * A forum topic owned by a feature rather than a session (e.g. "RunPod"), created
   * on first use and remembered in storage. Falls back to the main chat (null).
   */
  async namedTopic(key, title) {
    const storageKey = `${KEYS.named}${key}`;
    let pending = this.topicInflight.get(storageKey);
    if (!pending) {
      pending = (async () => {
        const saved = await this.store.get(storageKey).catch(() => undefined);
        if (Number.isInteger(saved?.threadId)) return saved.threadId;
        if (this.now() < this.topicsBlockedUntil) return null;
        try {
          const topic = await this.api.call("createForumTopic", { chat_id: this.chatId, name: truncate(title, 128) });
          if (!Number.isInteger(topic?.message_thread_id)) return null;
          await this.store.put(storageKey, { threadId: topic.message_thread_id });
          return topic.message_thread_id;
        } catch (error) {
          this.log.warn("could not create a topic", { key, error: describeError(error) });
          return null;
        }
      })().finally(() => this.topicInflight.delete(storageKey));
      this.topicInflight.set(storageKey, pending);
    }
    return pending;
  }

  /** Posts to a feature topic; recreates the topic if it was deleted in Telegram. */
  async sendToNamedTopic(key, title, html, options = {}) {
    const threadId = await this.namedTopic(key, title);
    try {
      return await this.sendMessage(threadId, html, options);
    } catch (error) {
      if (!(error instanceof TelegramError) || threadId == null || !error.isThreadMissing) throw error;
      await this.store.del(`${KEYS.named}${key}`);
      return this.sendMessage(await this.namedTopic(key, title), html, options);
    }
  }

  /**
   * Resumes after the last handled update when polling stopped recently (restart, hot
   * reload), so messages sent in between are not lost; the per-message age check still
   * keeps stale ones from running. After longer downtime the backlog is skipped:
   * Telegram may even restart update ids at a random value after a quiet week.
   */
  async initialOffset() {
    try {
      const saved = await this.store.get(this.offsetKey());
      if (Number.isInteger(saved?.offset) && this.now() - Number(saved.at) < OFFSET_RESUME_MS) return saved.offset;
    } catch (error) {
      this.log.debug("could not read saved offset", { error: describeError(error) });
    }
    try {
      const pending = await this.api.call("getUpdates", { offset: -1, timeout: 0 }, { retries: 1 });
      if (Array.isArray(pending) && pending.length > 0) {
        this.log.info("skipped Telegram updates received while no opencode process was polling");
        return pending[pending.length - 1].update_id + 1;
      }
    } catch (error) {
      this.log.warn("could not skip the update backlog", { error: describeError(error) });
    }
    return 0;
  }

  /** Update ids are per bot, so the offset is stored per bot id (the public part of the token). */
  offsetKey() {
    return `${KEYS.offset}:${this.config.botToken.split(":")[0]}`;
  }

  async saveOffset(offset) {
    this.offset = offset;
    await this.store.put(this.offsetKey(), { offset, at: this.now() });
  }

  async dispatch(update) {
    // After a hot reload the newest hub owns the buttons and pending questions.
    const current = globalThis[HUB_KEY];
    const handler = current && current !== this && !current.stopped ? current : this;
    let timer;
    try {
      // A stuck handler must not stall polling for everyone else.
      await Promise.race([
        handler.handleUpdate(update),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("update handler timed out")), 60_000);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      this.log.error("could not handle Telegram update", { error: describeError(error) });
    } finally {
      clearTimeout(timer);
    }
  }

  // --- inbound: security checks ----------------------------------------------------

  isOurChat(chat) {
    return chat != null && String(chat.id) === this.chatId;
  }

  isAllowedUser(user) {
    return user != null && user.is_bot !== true && this.allowed.has(String(user.id));
  }

  noteForeignChat(chat) {
    const id = String(chat?.id ?? "?");
    if (this.foreignChats.has(id) || this.foreignChats.size > 50) return;
    this.foreignChats.add(id);
    this.log.warn("ignored an update from a chat other than telegram.chat_id", { chatId: id, type: chat?.type });
  }

  async handleUpdate(update) {
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const message = update.message;
    if (!message) return;
    if (!this.isOurChat(message.chat)) return this.noteForeignChat(message.chat);
    if (!this.isAllowedUser(message.from)) {
      if (message.from && !message.from.is_bot) {
        this.log.warn("ignored a message from a user not in allowed_user_ids", { userId: message.from.id });
      }
      return;
    }
    if (Number.isFinite(message.date) && this.now() / 1000 - message.date > STALE_MESSAGE_S) {
      this.log.info("ignored a stale message", { ageSeconds: Math.round(this.now() / 1000 - message.date) });
      return;
    }
    return this.handleInbound({
      text: String(message.text ?? message.caption ?? "").trim(),
      voice: Boolean(message.voice || message.audio || message.video_note),
      media: Boolean(message.photo || message.document || message.video || message.sticker || message.animation),
      threadId: message.is_topic_message ? message.message_thread_id : null,
      messageId: message.message_id,
      replyTo: message.reply_to_message?.message_id ?? null,
      userId: message.from.id,
    });
  }

  async handleCallback(query) {
    const answer = (text) =>
      this.api
        .call("answerCallbackQuery", { callback_query_id: query.id, ...(text ? { text: truncate(text, 190) } : {}) }, { retries: 0 })
        .catch(() => {});
    const message = query.message;
    if (!message || !this.isOurChat(message.chat)) return answer();
    if (!this.isAllowedUser(query.from)) {
      this.log.warn("ignored a button press from a user not in allowed_user_ids", { userId: query.from?.id });
      return answer("You are not allowed to control this bot.");
    }
    const button = parseButtonData(query.data);
    if (!button) return answer();
    const inbound = {
      button,
      messageId: message.message_id,
      threadId: message.is_topic_message ? message.message_thread_id : null,
      userId: query.from.id,
    };
    if (button.pid !== this.pid) {
      if (!(await this.isProcessAlive(button.pid))) return answer("This button expired: its opencode process is gone.");
      await this.relay.forward(button.pid, { kind: "button", inbound });
      return answer("Sent to opencode");
    }
    return answer(await this.handleButton(inbound));
  }

  /** Runs a button action in this process; returns the toast text shown in Telegram. */
  async handleButton(inbound) {
    const entry = this.buttons.get(inbound.button.token);
    if (!entry || entry.kind !== inbound.button.kind || entry.expires < this.now()) return "This button has expired.";
    try {
      if (entry.kind === "p") return await notify.onPermissionButton(this, entry, inbound);
      if (entry.kind === "q") return await this.questions.onButton(entry, inbound);
      if (entry.kind === "m") return await onModelButton(this, entry, inbound);
      const handler = this.buttonKinds.get(entry.kind);
      if (handler) return (await handler(entry, inbound)) ?? "";
    } catch (error) {
      this.log.error("button action failed", { kind: entry.kind, error: describeError(error) });
      return "Something went wrong; see the plugin log.";
    }
    return "";
  }

  // --- inbound: routing --------------------------------------------------------------

  /** Root session addressed by an inbound message: its topic, or the bot message it replies to. */
  async sessionForInbound(inbound) {
    if (inbound.rootID) return inbound.rootID;
    if (inbound.threadId != null) {
      const sessionID = await this.store.sessionForThread(inbound.threadId);
      if (sessionID) return sessionID;
    }
    if (inbound.replyTo != null) {
      const sessionID = this.sentIndex.get(inbound.replyTo);
      if (sessionID) return this.rootOf(sessionID);
    }
    return null;
  }

  async handleInbound(inbound, { relayed = false } = {}) {
    const command = parseCommand(inbound.text, this.botUsername);
    if (command?.otherBot) return;
    const rootID = await this.sessionForInbound(inbound);
    const definition = command ? this.commands.get(command.name) : undefined;
    if (definition) return this.runCommand(definition, command, inbound, rootID, relayed);

    if (!rootID) {
      if (!inbound.text && !inbound.voice) return;
      return this.replyTo(
        inbound,
        inbound.threadId == null
          ? "Talk to a session inside its topic, or start one with /new. /help lists the commands."
          : "No opencode session is bound to this topic. Start one with /new.",
      );
    }
    if (this.store.topic(rootID)?.archived) return this.replyTo(inbound, "This topic is archived. Send /resume here to reopen it.");
    if (!relayed) {
      const owner = await this.ownerOf(rootID);
      if (owner !== this.pid) return this.relay.forward(owner, { kind: "inbound", inbound: { ...inbound, rootID } });
    }

    let text = inbound.text;
    if (!text && inbound.voice) text = "The user sent a voice message but transcription was not available.";
    if (!text) {
      if (inbound.media) await this.replyTo(inbound, "Only text messages can be sent to the agent.");
      return;
    }
    if (!command && this.questions.answerText(rootID, text)) return;
    if (command && (await this.runOpencodeCommand(rootID, command, inbound))) return;
    await this.prompt(rootID, text, inbound);
  }

  async runCommand(definition, command, inbound, rootID, relayed) {
    const c = {
      hub: this,
      name: command.name,
      args: command.args,
      inbound,
      rootID,
      sessionID: null,
      reply: (html, options) => this.replyTo(inbound, html, options),
      instance: async () => (rootID ? await this.instanceForSession(rootID) : null) ?? this.anyInstance(),
    };
    if (definition.scope === "session") {
      let target = rootID;
      if (!relayed && definition.targetArg && command.args) {
        const [first, ...rest] = command.args.split(/\s+/);
        const found = findSession(this, first);
        if (!found) return c.reply(`Session not found: <code>${escapeHtml(first)}</code>`);
        target = found.id;
        c.args = rest.join(" ");
      }
      if (!target) {
        const alternative = definition.targetArg ? ` or name one: /${definition.name} &lt;slug&gt;` : "";
        return c.reply(`/${definition.name} works inside a session topic${alternative}.`);
      }
      if (!relayed) {
        const owner = await this.ownerOf(target);
        if (owner !== this.pid) {
          const text = `/${command.name}${c.args ? " " + c.args : ""}`;
          return this.relay.forward(owner, { kind: "inbound", inbound: { ...inbound, text, rootID: target } });
        }
      }
      c.sessionID = target;
    }
    try {
      await definition.run(c);
    } catch (error) {
      this.log.error(`/${command.name} failed`, { error: describeError(error) });
      await c.reply(`❌ /${escapeHtml(command.name)} failed: ${escapeHtml(describeError(error))}`).catch(() => {});
    }
  }

  /** Unknown /commands run the opencode command of the same name (e.g. /review) if there is one. */
  async runOpencodeCommand(sessionID, command, inbound) {
    const instance = await this.instanceForSession(sessionID);
    if (!instance) return false;
    let available;
    try {
      const result = await instance.ctx.command.list();
      available = Array.isArray(result) ? result : result?.data;
    } catch {
      return false;
    }
    if (!Array.isArray(available) || !available.some((item) => item?.name === command.name)) return false;
    try {
      await instance.ctx.session.command({ sessionID, name: command.name, text: command.args });
      this.tracker.markLocal(sessionID);
      this.react(inbound, "👀");
    } catch (error) {
      await this.replyTo(inbound, `❌ /${escapeHtml(command.name)} failed: ${escapeHtml(describeError(error))}`);
    }
    return true;
  }

  async prompt(sessionID, text, inbound = {}) {
    const instance = await this.instanceForSession(sessionID);
    if (!instance) {
      await this.replyTo(inbound, "opencode is not available right now.");
      return false;
    }
    try {
      await instance.ctx.session.prompt({ sessionID, text });
      this.tracker.markLocal(sessionID);
      this.react(inbound, "👀");
      this.log.info("delivered a Telegram message to a session", { sessionID, length: text.length });
      return true;
    } catch (error) {
      this.log.error("prompt failed", { sessionID, error: describeError(error) });
      await this.replyTo(inbound, `❌ Could not send the message: ${escapeHtml(describeError(error))}`);
      return false;
    }
  }
}

/** Callback data format: "<kind>:<pid base36>:<token>" (well under Telegram's 64-byte limit). */
export function parseButtonData(data) {
  const match = /^([a-z]{1,2}):([0-9a-z]{1,10}):([A-Za-z0-9_-]{6,16})$/.exec(String(data ?? ""));
  return match ? { kind: match[1], pid: parseInt(match[2], 36), token: match[3] } : null;
}
