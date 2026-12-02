import { TelegramHub } from "../src/telegram/hub.js";

export const CHAT_ID = "-1001234567890";
export const USER_ID = 111222333;
export const TOKEN = "123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKKlll";

let eventCounter = 0;
let updateCounter = 1000;

export function nextEventId() {
  eventCounter += 1;
  return `evt_test${String(eventCounter).padStart(8, "0")}`;
}

export function event(type, data, location) {
  return { id: nextEventId(), type, created: Date.now(), data, ...(location ? { location } : {}) };
}

/** In-memory stand-in for ctx.storage (opencode's plugin KV). */
export function fakeStorage() {
  const map = new Map();
  return {
    map,
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async set(key, value) {
      map.set(key, structuredClone(value));
    },
    async remove(key) {
      map.delete(key);
    },
    async scan({ prefix, after, limit = 100 }) {
      const keys = [...map.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort();
      const page = keys.slice(0, limit);
      const result = { entries: page.map((key) => ({ key, value: structuredClone(map.get(key)) })) };
      if (keys.length > limit) result.next = page[page.length - 1];
      return result;
    },
  };
}

/** Async-iterable event stream like ctx.event.subscribe(). */
export function eventBus() {
  const subscribers = new Set();
  return {
    subscribe(signal) {
      const queue = [];
      let wake = null;
      let closed = false;
      const subscriber = {
        push(item) {
          queue.push(item);
          wake?.();
        },
      };
      subscribers.add(subscriber);
      const close = () => {
        closed = true;
        subscribers.delete(subscriber);
        wake?.();
      };
      signal?.addEventListener("abort", close, { once: true });
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (queue.length === 0 && !closed) await new Promise((resolve) => (wake = resolve));
              wake = null;
              if (queue.length === 0) return { done: true, value: undefined };
              return { done: false, value: queue.shift() };
            },
            async return() {
              close();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
    emit(item) {
      for (const subscriber of subscribers) subscriber.push(item);
    },
  };
}

/** Fake opencode plugin context with the parts of the v2 API the bridge uses. */
export function fakeOpencode({ directory = "C:\\work\\demo", storage = fakeStorage(), bus = eventBus() } = {}) {
  const calls = [];
  const sessions = new Map();
  const tools = new Map();
  const registered = { commands: [], hooks: [] };
  let sessionCounter = 0;

  const ctx = {
    app: { name: "opencode", version: "2.0.18", channel: "latest" },
    location: { directory, project: { id: "prj_test", directory } },
    options: {},
    storage,
    event: { subscribe: ({ signal } = {}) => bus.subscribe(signal) },
    session: {
      async get({ sessionID }) {
        const session = sessions.get(sessionID);
        if (!session) throw Object.assign(new Error(`Session not found: ${sessionID}`), { _tag: "SessionNotFoundError" });
        return session;
      },
      async create(input) {
        sessionCounter += 1;
        const session = { id: `ses_new${sessionCounter}`, location: { directory: input?.location?.directory ?? directory } };
        sessions.set(session.id, session);
        calls.push(["create", input]);
        return session;
      },
      async prompt(input) {
        calls.push(["prompt", input]);
        return { type: "user" };
      },
      async command(input) {
        calls.push(["command", input]);
      },
      async interrupt(input) {
        calls.push(["interrupt", input]);
        return { interrupted: true };
      },
      async switchModel(input) {
        calls.push(["switchModel", input]);
      },
      async hook(name, callback, options) {
        registered.hooks.push({ name, callback, options });
        return { dispose: async () => {} };
      },
    },
    permission: {
      async reply(input) {
        calls.push(["permissionReply", input]);
      },
    },
    model: {
      async list() {
        return {
          location: { directory },
          data: [
            { id: "big-model", providerID: "acme", name: "Big Model", enabled: true },
            { id: "small-model", providerID: "acme", name: "Small Model", enabled: true },
            { id: "pod-model", providerID: "runpod", name: "Pod Model", enabled: true },
            { id: "off-model", providerID: "acme", name: "Disabled", enabled: false },
          ],
        };
      },
    },
    agent: { list: async () => ({ location: { directory }, data: [{ id: "build", name: "build", mode: "primary", hidden: false }] }) },
    mcp: { list: async () => ({ location: { directory }, data: [{ name: "github", status: { status: "connected" } }] }) },
    skill: { list: async () => ({ location: { directory }, data: [{ id: "s1", name: "deploy", description: "Deploy things" }] }) },
    command: {
      list: async () => ({ location: { directory }, data: [{ name: "review", description: "Review changes" }] }),
      async transform(callback) {
        callback({ add: (definition) => registered.commands.push(definition) });
        return { dispose: async () => {} };
      },
    },
    tool: {
      async transform(callback) {
        const editor = {
          update(id, update) {
            const tool = tools.get(id);
            if (tool) update(tool);
          },
        };
        callback(editor);
        return { dispose: async () => {} };
      },
    },
  };

  return { ctx, calls, sessions, tools, registered, bus, storage };
}

/** Fake Telegram Bot API behind an injected fetch(). */
export function fakeTelegram() {
  const calls = [];
  const queue = [];
  let waiter = null;
  let messageId = 100;
  let threadId = 500;
  const failures = new Map(); // method -> [error, ...] consumed one per call

  const handlers = {
    getMe: () => ({ id: 42, is_bot: true, username: "demo_bot" }),
    setMyCommands: () => true,
    createForumTopic: (params) => ({ message_thread_id: threadId++, name: params.name }),
    sendMessage: (params) => ({
      message_id: messageId++,
      chat: { id: Number(params.chat_id) },
      message_thread_id: params.message_thread_id,
      text: params.text,
    }),
    sendDocument: () => ({ message_id: messageId++ }),
    editMessageText: () => true,
    editMessageReplyMarkup: () => true,
    answerCallbackQuery: () => true,
    setMessageReaction: () => true,
    closeForumTopic: () => true,
    reopenForumTopic: () => true,
    editForumTopic: () => true,
  };

  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

  async function fetch(url, init) {
    const method = String(url).split("/").pop();
    const params = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body);
    calls.push({ method, params });
    const failure = failures.get(method)?.shift();
    if (failure) return json({ ok: false, error_code: failure.code, description: failure.description });
    if (method === "getUpdates") {
      if (params.offset === -1 || params.timeout === 0) return json({ ok: true, result: [] });
      if (queue.length === 0) {
        await new Promise((resolve, reject) => {
          waiter = resolve;
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      return json({ ok: true, result: queue.splice(0) });
    }
    const handler = handlers[method];
    return json({ ok: true, result: handler ? handler(params) : true });
  }

  return {
    fetch,
    calls,
    handlers,
    failNext(method, code, description) {
      if (!failures.has(method)) failures.set(method, []);
      failures.get(method).push({ code, description });
    },
    push(update) {
      queue.push({ update_id: updateCounter++, ...update });
      const wake = waiter;
      waiter = null;
      wake?.();
    },
    of(method) {
      return calls.filter((call) => call.method === method).map((call) => call.params);
    },
  };
}

/** Controllable clock for code that takes `now`. */
export function clock(start = Date.parse("2026-09-30T10:00:00Z")) {
  const c = { now: start };
  c.fn = () => c.now;
  c.advance = (ms) => (c.now += ms);
  return c;
}

/** Fields Runpod v2 accepts in a create-pod body (it refuses others with 422). */
const CREATE_POD_FIELDS = new Set([
  "name", "args", "cmd", "entrypoint", "disk", "env", "image", "ports", "registry", "cloud", "cpu", "dataCenterIds",
  "globalNetworking", "gpu", "mounts", "startJupyter", "startSsh", "templateId", "queue",
]);
const TITLES = {
  400: "Bad Request", 402: "Payment Required", 403: "Forbidden", 404: "Not Found", 409: "Conflict",
  422: "Unprocessable Entity", 429: "Too Many Requests", 500: "Internal Server Error", 503: "Service Unavailable", 504: "Gateway Timeout",
};

/**
 * Fake Runpod: the REST API v2 at api.runpod.io plus each pod's proxy host (health
 * checks). Like v2 it wraps and cursor-paginates lists (`pageSize` shrinks the pages),
 * refuses unknown create fields (422), places one GPU type per pod (types in
 * `unavailable` answer 400), changes state through POST /pods/<id>/action and answers
 * errors as RFC 9457 problems. `fail` queues error responses (status 0 = network
 * error); `override` replaces the handler of one endpoint until removed. Actions are
 * keyed "POST /pods/<id>/action:<action>".
 */
export function fakeRunPod(time = clock()) {
  const pods = new Map();
  const templates = new Map([
    ["tpl123", { id: "tpl123", name: "llama.cpp", image: "ghcr.io/ggml-org/llama.cpp:server-cuda", ports: ["8000/http"], env: {}, serverless: false }],
  ]);
  const health = new Map();
  const calls = [];
  const failures = new Map();
  const overrides = new Map();
  const unavailable = new Set();
  let counter = 0;
  const json = (body, status = 200) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const problem = (status, detail, errors) =>
    new Response(JSON.stringify({ title: TITLES[status] ?? "Error", status, detail, ...(errors ? { errors } : {}) }), {
      status,
      headers: { "content-type": "application/problem+json" },
    });
  const makePod = (overrides = {}) => {
    counter += 1;
    const now = new Date(time.now).toISOString();
    const pod = {
      id: `pod${String(counter).padStart(6, "0")}x`,
      name: "my pod",
      status: "RUNNING",
      cost: 0.69,
      gpu: { id: "NVIDIA GeForce RTX 4090", count: 1, vcpuCount: 16, memory: 62 },
      image: "ghcr.io/ggml-org/llama.cpp:server-cuda",
      ports: ["8000/http"],
      env: {},
      mounts: {},
      cloud: "SECURE",
      runtime: null,
      createdAt: now,
      startedAt: now,
      ...overrides,
    };
    pods.set(pod.id, pod);
    return pod;
  };
  const fake = { pageSize: 1000 };

  function page(list, key, target) {
    const size = Math.min(Number(target.searchParams.get("limit") ?? 1000), fake.pageSize);
    const cursor = target.searchParams.get("cursor");
    const offset = cursor === null ? 0 : Number(cursor.replace(/^c/, ""));
    const hasNextPage = offset + size < list.length;
    return json({ [key]: list.slice(offset, offset + size), pagination: { hasNextPage, nextCursor: hasNextPage ? `c${offset + size}` : null } });
  }

  function createPod(body) {
    const unknown = Object.keys(body ?? {}).filter((key) => !CREATE_POD_FIELDS.has(key));
    if (unknown.length > 0) return problem(422, "request body has an error", unknown.map((key) => `additional properties '${key}' not allowed`));
    if (typeof body.name !== "string") return problem(422, "request body has an error", ["property 'name' is missing"]);
    if (body.gpu && typeof body.gpu.id !== "string") return problem(422, "request body has an error", ["gpu.id: value must be a string"]);
    if (!body.image && !body.templateId) return problem(400, "image is required unless templateId is set");
    if (Boolean(body.gpu) === Boolean(body.cpu)) return problem(400, "exactly one of gpu or cpu must be set");
    if (body.templateId && !templates.has(body.templateId)) return problem(404, "template not found");
    if (body.gpu && unavailable.has(body.gpu.id)) return problem(400, "There are no longer any instances available with the requested specifications");
    const gpu = body.gpu ? { id: body.gpu.id, count: body.gpu.count ?? 1, vcpuCount: 16, memory: 62 } : undefined;
    return json(makePod({ name: body.name, status: "PROVISIONING", gpu, cpu: body.cpu, ports: body.ports ?? [] }), 201);
  }

  async function fetch(url, init = {}) {
    const target = new URL(url);
    const method = init.method ?? "GET";
    if (target.hostname.endsWith(".proxy.runpod.net")) {
      const podId = target.hostname.split("-")[0];
      calls.push({ method, url: target.href, probe: true, headers: init.headers });
      return new Response("{}", { status: health.get(podId) ?? 502 });
    }
    if (target.origin !== "https://api.runpod.io" || !target.pathname.startsWith("/v2/")) {
      throw new Error(`unexpected address contacted: ${target.origin}${target.pathname}`);
    }
    const path = target.pathname.slice("/v2".length);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, query: Object.fromEntries(target.searchParams), body, auth: init.headers?.authorization });
    const action = method === "POST" && /^\/pods\/[^/]+\/action$/.test(path) ? body?.action : null;
    const keys = action ? [`${method} ${path}:${action}`, `${method} ${path}`] : [`${method} ${path}`];
    for (const key of keys) {
      const failure = failures.get(key)?.shift();
      if (!failure) continue;
      if (failure.status === 0) throw new TypeError("fetch failed");
      return problem(failure.status, failure.message);
    }
    for (const key of keys) {
      const override = overrides.get(key);
      if (override) return override({ body, pods, makePod, json, problem });
    }
    if (method === "GET" && path === "/pods") return page([...pods.values()], "pods", target);
    if (method === "GET" && path === "/templates") return page([...templates.values()], "templates", target);
    const template = /^\/templates\/([^/]+)$/.exec(path);
    if (method === "GET" && template) return templates.has(template[1]) ? json(templates.get(template[1])) : problem(404, "template not found");
    if (method === "POST" && path === "/pods") return createPod(body);
    const match = /^\/pods\/([^/]+)(\/action)?$/.exec(path);
    const pod = match && pods.get(match[1]);
    if (!pod) return problem(404, "pod not found");
    if (method === "GET" && !match[2]) return json(pod);
    if (method === "POST" && match[2]) {
      if (action === "start") {
        pod.status = "STARTING";
        pod.startedAt = new Date(time.now).toISOString();
        return json(pod);
      }
      if (action === "stop") {
        pod.status = "EXITED";
        return json(pod);
      }
      return problem(422, "request body has an error", ["action: value is not one of the allowed values"]);
    }
    if (method === "DELETE" && !match[2]) {
      pods.delete(pod.id);
      return new Response(null, { status: 204 });
    }
    return problem(405, "method not allowed");
  }

  return Object.assign(fake, {
    fetch,
    pods,
    templates,
    health,
    calls,
    unavailable,
    makePod,
    json,
    problem,
    fail(method, path, status, message = "failed", times = 1) {
      const key = `${method} ${path}`;
      if (!failures.has(key)) failures.set(key, []);
      for (let i = 0; i < times; i++) failures.get(key).push({ status, message });
    },
    override(method, path, handler) {
      overrides.set(`${method} ${path}`, handler);
      return () => overrides.delete(`${method} ${path}`);
    },
    of(method, path) {
      return calls.filter((call) => call.method === method && call.path === path);
    },
    /** Number of `action` requests (start, stop) for the pod. */
    actions(podId, action) {
      return calls.filter((call) => call.method === "POST" && call.path === `/pods/${podId}/action` && call.body?.action === action).length;
    },
  });
}

export function textMessage(text, { threadId, userId = USER_ID, chatId = CHAT_ID, replyTo, date } = {}) {
  return {
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      date: date ?? Math.floor(Date.now() / 1000),
      chat: { id: Number(chatId), type: "supergroup", is_forum: true },
      from: { id: userId, is_bot: false, first_name: "Test" },
      text,
      ...(threadId != null ? { message_thread_id: threadId, is_topic_message: true } : {}),
      ...(replyTo != null ? { reply_to_message: { message_id: replyTo } } : {}),
    },
  };
}

export function buttonPress(data, { messageId = 1, threadId, userId = USER_ID, chatId = CHAT_ID } = {}) {
  return {
    callback_query: {
      id: `cb${Math.random()}`,
      from: { id: userId, is_bot: false, first_name: "Test" },
      data,
      message: {
        message_id: messageId,
        chat: { id: Number(chatId), type: "supergroup" },
        ...(threadId != null ? { message_thread_id: threadId, is_topic_message: true } : {}),
      },
    },
  };
}

export function silentLog() {
  const entries = [];
  const push = (level) => (message, extra) => entries.push({ level, message, extra });
  return { entries, debug: push("debug"), info: push("info"), warn: push("warn"), error: push("error"), addSecret() {}, setLevel() {} };
}

export function alwaysLeaderLock(pid) {
  return { tryAcquire: () => true, heartbeat: () => true, release() {}, holder: () => ({ pid }) };
}

export function neverLeaderLock(pid) {
  return { tryAcquire: () => false, heartbeat: () => false, release() {}, holder: () => ({ pid }) };
}

export function testConfig(overrides = {}) {
  return {
    dataDir: "unused",
    telegram: {
      botToken: TOKEN,
      chatId: CHAT_ID,
      allowedUserIds: [String(USER_ID)],
      enabled: true,
      decisionTimeoutMinutes: 10,
      notify: { finished: true, errors: true, permissions: true, questions: true },
      ...overrides,
    },
  };
}

/** Creates a hub wired to fakes and attaches one fake opencode instance. */
export async function setup({ pid = 4242, leader = true, telegram = fakeTelegram(), opencode, config, isPidAlive, now } = {}) {
  const log = silentLog();
  const oc = opencode ?? fakeOpencode();
  const hub = new TelegramHub(config ?? testConfig(), log, {
    pid,
    now,
    fetch: telegram.fetch,
    sleep: (ms, signal) => new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(ms, 5));
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }),
    lock: leader ? alwaysLeaderLock(pid) : neverLeaderLock(pid),
    isPidAlive: isPidAlive ?? (() => true),
  });
  const detach = await hub.attach(oc.ctx);
  await hub.ready;
  return { hub, log, telegram, oc, detach };
}

export async function waitFor(check, { timeout = 2000, message = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}
