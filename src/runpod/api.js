import { describeError } from "../shared/log.js";

/**
 * Runpod REST API v2 (spec: https://api.runpod.io/v2/openapi.json; v1 at rest.runpod.io
 * was retired on 2026-11-15). Together with the pods' own proxy URLs
 * (https://<podId>-<port>.proxy.runpod.net) these are the only Runpod hosts this plugin
 * contacts.
 */
const RUNPOD_API = "https://api.runpod.io/v2";

/** List endpoints return at most 1000 items per page; this bounds a runaway cursor loop. */
const MAX_PAGES = 50;
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Pod `status` values (v2 reports the actual state, not the requested one). A pod in
 * these states holds its machine and bills for compute. ERROR counts as up: its
 * container is broken, but nothing says the GPU was released, so it is watched and
 * stopped like any pod whose model server does not answer.
 */
const UP = new Set(["PROVISIONING", "STARTING", "RUNNING", "ERROR"]);

/** Running, or on its way (billing). */
export function isUp(pod) {
  return UP.has(pod?.status);
}

/** Stopped: GPU released, resumable. */
export function isStopped(pod) {
  return pod?.status === "EXITED";
}

/** Deleted (or never existed). */
export function isGone(pod) {
  return !pod || pod.status === "TERMINATED";
}

export class RunPodError extends Error {
  constructor(status, detail, operation, { code = null } = {}) {
    super(`RunPod ${operation} failed: ${status ? `${status} ` : ""}${detail}`);
    this.name = "RunPodError";
    this.status = status;
    this.detail = detail;
    this.operation = operation;
    this.code = code;
  }

  get isNotFound() {
    return this.status === 404;
  }
  get isUnauthorized() {
    return this.status === 401 || this.status === 403;
  }
}

/** Pod ids go into URL paths and host names, so only Runpod's plain id format is accepted. */
export function assertPodId(id) {
  if (typeof id !== "string" || !/^[a-z0-9]{6,40}$/i.test(id)) {
    throw new Error(`invalid RunPod pod id: ${String(id).slice(0, 50)}`);
  }
  return id;
}

/** HTTP port of a pod through Runpod's proxy. */
export function proxyUrl(podId, port) {
  return `https://${assertPodId(podId)}-${Number(port)}.proxy.runpod.net`;
}

export class RunPodApi {
  constructor({ apiKey, fetch = globalThis.fetch, sleep = defaultSleep }) {
    this.apiKey = apiKey;
    this.fetch = fetch;
    this.sleep = sleep;
  }

  /**
   * One API call. `retries` repeats network errors, 5xx and 429 (after Retry-After);
   * calls that rent or resume GPUs pass 0, because a lost answer may hide a success.
   */
  async request(operation, method, path, { body, query, retries = 0, timeoutMs = 30_000 } = {}) {
    const url = new URL(RUNPOD_API + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await this.fetch(url.href, {
          method,
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            accept: "application/json",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (attempt < retries) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new RunPodError(0, `network error (${describeError(error)})`, operation);
      }
      if (response.ok) {
        if (response.status === 204) return null;
        const text = await response.text();
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch {
          throw new RunPodError(response.status, "invalid JSON in the response", operation);
        }
      }
      const problem = await readProblem(response);
      if ((response.status >= 500 || response.status === 429) && attempt < retries) {
        await this.sleep(retryDelay(response, attempt));
        continue;
      }
      throw new RunPodError(response.status, problem.detail, operation, { code: problem.code });
    }
  }

  /** Every page of a list endpoint (`key` is the list's field, e.g. "pods"). */
  async listAll(operation, path, key, query = {}) {
    const items = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.request(operation, "GET", path, { retries: 2, query: { ...query, limit: 1000, cursor } });
      const list = result?.[key];
      if (!Array.isArray(list)) throw new RunPodError(200, `unexpected answer (no "${key}" list)`, operation);
      items.push(...list);
      const next = result.pagination?.hasNextPage === true ? result.pagination.nextCursor : null;
      if (typeof next !== "string" || !next || next === cursor) return items;
      cursor = next;
    }
    throw new RunPodError(200, `more than ${MAX_PAGES} pages`, operation);
  }

  /**
   * All pods, or only those named exactly `name`. Filtered here: v2 silently ignores
   * query parameters it does not know, so `?name=` would return every pod.
   */
  async listPods({ name } = {}) {
    const pods = await this.listAll("list pods", "/pods", "pods");
    return name === undefined ? pods : pods.filter((pod) => pod?.name === name);
  }

  /** Your own or a public catalog template; null when there is none with this id. */
  async getTemplate(templateId) {
    if (typeof templateId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(templateId)) return null;
    try {
      return await this.request("get template", "GET", `/templates/${templateId}`, { retries: 2 });
    } catch (error) {
      if (error instanceof RunPodError && error.isNotFound) return null;
      throw error;
    }
  }

  /** null when the pod does not exist (anymore). */
  async getPod(podId) {
    try {
      return await this.request("get pod", "GET", `/pods/${assertPodId(podId)}`, { retries: 2 });
    } catch (error) {
      if (error instanceof RunPodError && error.isNotFound) return null;
      throw error;
    }
  }

  /** Never retried: if a response got lost, a retry could rent a second GPU. */
  createPod(body) {
    return this.request("create pod", "POST", "/pods", { body, timeoutMs: 90_000 });
  }

  /** Resumes a stopped pod on its machine. Answers with the updated pod. */
  startPod(podId) {
    return this.request("start pod", "POST", `/pods/${assertPodId(podId)}/action`, { body: { action: "start" }, timeoutMs: 90_000 });
  }

  /** Releases the GPU, keeps the pod (and its volume disk). Answers with the updated pod. */
  stopPod(podId) {
    return this.request("stop pod", "POST", `/pods/${assertPodId(podId)}/action`, { body: { action: "stop" }, retries: 1, timeoutMs: 60_000 });
  }

  terminatePod(podId) {
    return this.request("terminate pod", "DELETE", `/pods/${assertPodId(podId)}`, { retries: 1, timeoutMs: 60_000 });
  }

  listTemplates() {
    return this.listAll("list templates", "/templates", "templates");
  }
}

/**
 * v2 errors are RFC 9457 problem objects: {title, status, detail, errors?, code?}.
 * Validation failures list each problem in `errors`.
 */
async function readProblem(response) {
  const text = await response.text().catch(() => "");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON (e.g. a proxy's HTML error page).
  }
  if (json && typeof json === "object") {
    const parts = [json.detail ?? json.message ?? json.error ?? json.title].filter((part) => typeof part === "string" && part);
    if (Array.isArray(json.errors)) {
      const listed = json.errors.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).filter(Boolean);
      if (listed.length > 0) parts.push(listed.slice(0, 5).join("; "));
    }
    if (parts.length > 0) {
      return { detail: truncate(parts.join(": "), 500), code: typeof json.code === "string" ? json.code : null };
    }
  }
  return { detail: truncate(text.trim(), 300) || `HTTP ${response.status}`, code: null };
}

function retryDelay(response, attempt) {
  const seconds = Number(response.headers.get("retry-after"));
  if (response.status === 429 && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  return 1000 * 2 ** attempt;
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Asks the model server inside the pod whether it is up. Only 2xx counts: Runpod's
 * proxy answers 404/502 until the port listens, llama.cpp answers 503 while loading.
 * Redirects are not followed, so the check never leaves the pod's own host.
 */
export async function probe(fetchImpl, url, { headers, timeoutMs = 8000 } = {}) {
  try {
    const response = await fetchImpl(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel?.().catch?.(() => {});
    return { ok: response.status >= 200 && response.status < 300, status: response.status };
  } catch (error) {
    return { ok: false, status: 0, error: describeError(error) };
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
