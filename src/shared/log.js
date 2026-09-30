import fs from "node:fs";
import path from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const REGISTRY = Symbol.for("opencode-js-plugin/loggers");

/**
 * Returns the process-wide logger for `file`.
 *
 * opencode evaluates the plugin module once per project directory (and again on
 * hot reload), so module-level singletons are not shared. The registry lives on
 * globalThis so every copy of the module appends through one logger.
 */
export function getLogger(file, level = "info") {
  const registry = (globalThis[REGISTRY] ??= new Map());
  let logger = registry.get(file);
  if (!logger) {
    logger = createLogger(file);
    registry.set(file, logger);
  }
  logger.setLevel(level);
  return logger;
}

export function createLogger(file, { maxBytes = 2 * 1024 * 1024 } = {}) {
  const secrets = new Set();
  let min = LEVELS.info;
  let size = -1;

  const redact = (text) => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join("<redacted>");
    return out;
  };

  const rotate = () => {
    // Another opencode process may already have rotated the shared file.
    size = fileSize(file);
    if (size <= maxBytes) return;
    try {
      fs.renameSync(file, file + ".1");
    } catch {
      try {
        // Some runtimes refuse to replace an existing file on Windows.
        fs.rmSync(file + ".1", { force: true });
        fs.renameSync(file, file + ".1");
      } catch {
        // Locked (e.g. open in an editor on Windows): keep appending, retry after another maxBytes.
      }
    }
    size = 0;
  };

  const write = (level, message, extra) => {
    if (LEVELS[level] < min) return;
    let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`;
    if (extra !== undefined) line += " " + safeJson(extra);
    // One entry per line keeps the log greppable; secrets are removed as the last step.
    line = redact(line.replace(/\r?\n/g, "\\n")) + "\n";
    try {
      if (size < 0) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        size = fileSize(file);
      }
      if (size > maxBytes) rotate();
      fs.appendFileSync(file, line);
      size += Buffer.byteLength(line);
    } catch {
      // Logging must never break the plugin (read-only disk, locked file, ...).
    }
  };

  return {
    file,
    debug: (message, extra) => write("debug", message, extra),
    info: (message, extra) => write("info", message, extra),
    warn: (message, extra) => write("warn", message, extra),
    error: (message, extra) => write("error", message, extra),
    addSecret(secret) {
      if (typeof secret === "string" && secret.length >= 8) secrets.add(secret);
    },
    setLevel(level) {
      min = LEVELS[level] ?? LEVELS.info;
    },
  };
}

/** Short, single-line description of anything thrown (Error, opencode tagged errors, strings). */
export function describeError(error) {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    if (typeof error.message === "string" && error.message) return error.message;
    if (typeof error._tag === "string") return error._tag;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) return { name: item.name, message: item.message };
      if (typeof item === "bigint") return item.toString();
      return item;
    });
  } catch {
    return '"[unserializable]"';
  }
}
