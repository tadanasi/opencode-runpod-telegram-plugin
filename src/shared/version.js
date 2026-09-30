import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Identifies the plugin code on disk (newest .js mtime + file count).
 *
 * opencode evaluates the plugin module separately for every project and again on
 * hot reload, while process-wide services (Telegram hub, RunPod manager) are shared
 * through globalThis. Comparing versions lets edited code take over with fresh
 * services instead of silently reusing ones built from the old code.
 */
function codeVersion() {
  try {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    let newest = 0;
    let count = 0;
    const visit = (file) => {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
      count += 1;
    };
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) visit(full);
      }
    };
    visit(path.join(root, "index.js"));
    walk(path.join(root, "src"));
    return `${count}:${newest}`;
  } catch {
    return "unknown";
  }
}

export const CODE_VERSION = codeVersion();
