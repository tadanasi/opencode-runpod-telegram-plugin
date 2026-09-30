import { describeError } from "./log.js";

/**
 * Reads `ctx.event.subscribe()` until `signal` aborts. If the stream fails or ends
 * early (a single event failing to encode ends it), resubscribe with backoff: a
 * silently dead subscription would stop every notification.
 */
export function consumeEvents({ ctx, signal, onEvent, log, sleep, isStopped = () => false }) {
  (async () => {
    let delay = 1000;
    while (!signal.aborted && !isStopped()) {
      try {
        for await (const event of ctx.event.subscribe({ signal })) {
          if (signal.aborted) break;
          delay = 1000;
          try {
            onEvent(event);
          } catch (error) {
            log.error("could not process event", { type: event?.type, error: describeError(error) });
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        log.warn("event stream failed; resubscribing", { error: describeError(error) });
      }
      if (signal.aborted || isStopped()) break;
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 30_000);
    }
  })();
}

/**
 * opencode delivers each event to every plugin instance (one per project), so each
 * consumer de-duplicates by event id. The set lives on globalThis under `key` so
 * copies of the module (per project, hot reload) share it.
 */
export function createSeenSet(key, limit = 5000) {
  return (id) => {
    if (typeof id !== "string") return true;
    const seen = (globalThis[key] ??= new Map());
    if (seen.has(id)) return false;
    seen.set(id, true);
    if (seen.size > limit) seen.delete(seen.keys().next().value);
    return true;
  };
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function normalizeDirectory(directory) {
  const value = String(directory ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}
