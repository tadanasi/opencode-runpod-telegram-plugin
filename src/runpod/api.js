import { describeError } from "../shared/log.js";

/**
 * RunPod REST API (spec: https://rest.runpod.io/v1/openapi.json). Together with the
 * pods' own proxy URLs (https://<podId>-<port>.proxy.runpod.net) these are the only
 * RunPod hosts this plugin contacts.
 */
const RUNPOD_API = "https://rest.runpod.io/v1";

export class RunPodError extends Error {
  constructor(status, detail, operation) {
    super(`RunPod ${operation} failed: ${status ? `${status} ` : ""}${detail}`);
    this.name = "RunPodError";
    this.status = status;
    this.detail = detail;
    this.operation = operation;
  }

  get isNotFound() {
    return this.status === 404;
  }
  get isUnauthorized() {
    return this.status === 401 || this.status === 403;
  }
}

/** Pod ids go into URL paths and host names, so only RunPod's plain id format is accepted. */
export function assertPodId(id) {
  if (typeof id !== "string" || !/^[a-z0-9]{6,40}$/i.test(id)) {
    throw new Error(`invalid RunPod pod id: ${String(id).slice(0, 50)}`);
  }
  return id;
}

/** HTTP port of a pod through RunPod's proxy. */
export function proxyUrl(podId, port) {
  return `https://${assertPodId(podId)}-${Number(port)}.proxy.runpod.net`;
}

export class RunPodApi {
  constructor({ apiKey, fetch = globalThis.fetch, sleep = defaultSleep }) {
    this.apiKey = apiKey;
    this.fetch = fetch;
    this.sleep = sleep;
  }

  async request(operation, method, path, { body, query, retries = 0, timeoutMs = 30_000 } = {}) {
    const url = new URL(RUNPOD_API + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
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
          // e.g. POST /start and /stop answer 200 with a plain-text message: still a success.
          if (/json/i.test(response.headers.get("content-type") ?? "")) {
            throw new RunPodError(response.status, "invalid JSON in the response", operation);
          }
          return text;
        }
      }
      const detail = await errorDetail(response);
      if (response.status >= 500 && attempt < retries) {
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new RunPodError(response.status, detail, operation);
    }
  }

  /** All pods, or only those named exactly `name` (filtered here, not by RunPod). */
  async listPods({ name } = {}) {
    const pods = await this.request("list pods", "GET", "/pods", { retries: 2 });
    const list = Array.isArray(pods) ? pods : [];
    return name === undefined ? list : list.filter((pod) => pod?.name === name);
  }

  /** Your own, official or public template; null when there is none with this id. */
  async getTemplate(templateId) {
    if (typeof templateId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(templateId)) return null;
    try {
      return await this.request("get template", "GET", `/templates/${templateId}`, {
        retries: 2,
        query: { includePublicTemplates: true, includeRunpodTemplates: true },
      });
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

  startPod(podId) {
    return this.request("start pod", "POST", `/pods/${assertPodId(podId)}/start`, { timeoutMs: 90_000 });
  }

  stopPod(podId) {
    return this.request("stop pod", "POST", `/pods/${assertPodId(podId)}/stop`, { retries: 1, timeoutMs: 60_000 });
  }

  terminatePod(podId) {
    return this.request("terminate pod", "DELETE", `/pods/${assertPodId(podId)}`, { retries: 1, timeoutMs: 60_000 });
  }

  async listTemplates() {
    const templates = await this.request("list templates", "GET", "/templates", { retries: 2 });
    return Array.isArray(templates) ? templates : [];
  }
}

async function errorDetail(response) {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    const message = json?.error ?? json?.message ?? json?.detail;
    if (message) return typeof message === "string" ? message : JSON.stringify(message);
  } catch {
    // Not JSON.
  }
  return text.trim().slice(0, 300) || `HTTP ${response.status}`;
}

/**
 * Asks the model server inside the pod whether it is up. Only 2xx counts: RunPod's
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
