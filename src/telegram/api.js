import { htmlToPlain } from "./format.js";
import { describeError } from "../shared/log.js";

/**
 * The only Telegram endpoint. The plugin's other network calls all go to RunPod and
 * are made in src/runpod/api.js (its REST API, and health checks of your pods).
 */
const API_ROOT = "https://api.telegram.org";

export class TelegramError extends Error {
  constructor(method, code, description, parameters) {
    super(`Telegram ${method} failed: ${code} ${description}`);
    this.name = "TelegramError";
    this.method = method;
    this.code = code;
    this.description = String(description ?? "");
    this.parameters = parameters ?? {};
  }

  get retryAfter() {
    return Number(this.parameters.retry_after) || 0;
  }
  get isParseError() {
    return this.code === 400 && /can't parse entities|unsupported start tag|can't find end tag|unexpected end tag/i.test(this.description);
  }
  get isNotModified() {
    return /message is not modified/i.test(this.description);
  }
  get isThreadMissing() {
    return /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(this.description);
  }
  get isTopicClosed() {
    return /TOPIC_CLOSED/i.test(this.description);
  }
  get isUnauthorized() {
    return this.code === 401;
  }
  get isConflict() {
    return this.code === 409;
  }
}

export class TelegramApi {
  constructor({ token, fetch = globalThis.fetch, sleep = defaultSleep, log }) {
    this.token = token;
    this.fetch = fetch;
    this.sleep = sleep;
    this.log = log;
  }

  /** JSON call with retries for network errors, 5xx and 429 (honouring retry_after). */
  call(method, params = {}, options = {}) {
    return this.request(
      method,
      () => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
      options,
    );
  }

  /** multipart/form-data call for file uploads (sendDocument). */
  upload(method, fields, file, options = {}) {
    return this.request(
      method,
      () => {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined || value === null) continue;
          form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        form.append(file.field, new Blob([file.content], { type: file.type ?? "text/plain" }), file.name);
        return { body: form };
      },
      options,
    );
  }

  async request(method, build, { timeoutMs = 30_000, signal, retries = 2 } = {}) {
    for (let attempt = 0; ; attempt++) {
      let response;
      let payload;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await this.fetch(`${API_ROOT}/bot${this.token}/${method}`, {
          method: "POST",
          ...build(),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        payload = await response.json().catch(() => null);
      } catch (error) {
        if (signal?.aborted) throw error;
        // Deliberately not wrapping the original error: runtime fetch errors can embed the URL (and so the token).
        if (attempt >= retries) throw new Error(`Telegram ${method}: network error (${describeError(error)})`);
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (payload?.ok === true) return payload.result;
      const error = new TelegramError(
        method,
        payload?.error_code ?? response.status,
        payload?.description ?? `HTTP ${response.status}`,
        payload?.parameters,
      );
      if (error.code === 429 && attempt < 5) {
        await this.sleep(Math.min(Math.max(error.retryAfter, 1), 60) * 1000);
        continue;
      }
      if (error.code >= 500 && attempt < retries) {
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw error;
    }
  }

  /** sendMessage in HTML mode; if Telegram rejects the markup, resend the same text as plain text. */
  async sendHtml(params) {
    const base = { ...params, parse_mode: "HTML", link_preview_options: { is_disabled: true } };
    try {
      return await this.call("sendMessage", base);
    } catch (error) {
      if (!(error instanceof TelegramError) || !error.isParseError) throw error;
      this.log?.warn("Telegram rejected the HTML, resending as plain text", { description: error.description });
      const { parse_mode: _drop, ...plain } = base;
      return this.call("sendMessage", { ...plain, text: htmlToPlain(params.text) });
    }
  }

  /** editMessageText in HTML mode. Omitting `reply_markup` removes the inline keyboard. */
  async editHtml(params) {
    const base = { ...params, parse_mode: "HTML", link_preview_options: { is_disabled: true } };
    try {
      return await this.call("editMessageText", base);
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      if (error.isNotModified) return null;
      if (!error.isParseError) throw error;
      const { parse_mode: _drop, ...plain } = base;
      return this.call("editMessageText", { ...plain, text: htmlToPlain(params.text) });
    }
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
