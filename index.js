import { attachRunPod, getRunPodManager } from "./src/runpod/manager.js";
import { registerRunPodTelegram } from "./src/runpod/telegram.js";
import { loadConfig, PLUGIN_ID } from "./src/shared/config.js";
import { getLogger } from "./src/shared/log.js";
import { escapeHtml } from "./src/telegram/format.js";
import { attachTelegram, getTelegramHub } from "./src/telegram/hub.js";

/** Configuration problems already sent to Telegram by this process (setup runs once per project). */
const REPORTED = Symbol.for("opencode-js-plugin/reported-config-errors");

/**
 * opencode v2 plugin entry point.
 *
 * v2 loads `export default { id, setup }` (the Promise plugin API); `Plugin.define()`
 * from @opencode/plugin is an identity function, so no dependency is needed. setup()
 * runs once per project directory opened in opencode and returns a cleanup function
 * that opencode awaits when the project closes or the plugin reloads.
 */
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = loadConfig({ options: ctx.options });
    const log = getLogger(config.logFile, config.logLevel);
    for (const warning of config.warnings) log.warn(warning);
    for (const error of config.errors) log.error(`invalid configuration: ${error}`);

    // A mistake in one section only switches that feature off: a broken Telegram section
    // must not stop the auto-stop of running pods, and vice versa.
    const telegramOn = config.telegram?.enabled === true && config.telegramErrors.length === 0;
    const runpodOn = config.runpod?.enabled === true && config.runpodErrors.length === 0;
    if (config.fileErrors.length > 0 || (!config.ok && !telegramOn && !runpodOn)) {
      // Failing setup makes opencode list the plugin as failed, with this message.
      throw new Error(`${PLUGIN_ID}: invalid configuration: ${config.errors.join("; ")}`);
    }

    const cleanups = [];
    if (!config.telegram) log.info("Telegram is not configured; see README.md");
    else if (!config.telegram.enabled) log.info("Telegram bridge is off (telegram.enabled = false)");
    else if (!telegramOn) log.error("Telegram bridge not started because of the configuration errors above");
    else cleanups.push(await attachTelegram(ctx, config, log));

    if (runpodOn) {
      cleanups.push(await attachRunPod(ctx, config, log, { telegram: getTelegramHub }));
      const hub = getTelegramHub();
      const manager = getRunPodManager();
      if (hub && manager) registerRunPodTelegram(hub, manager);
    } else if (config.runpod?.enabled) {
      log.error("RunPod control not started because of the configuration errors above");
      reportOnce(`⚠️ RunPod control is off: fix ${config.file}\n• ${config.runpodErrors.join("\n• ")}`, log);
    } else if (config.runpod) {
      log.info("RunPod integration is off (runpod.enabled = false)");
    }

    return async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
    };
  },
};

function reportOnce(text, log) {
  const hub = getTelegramHub();
  if (!hub) return;
  const reported = (globalThis[REPORTED] ??= new Set());
  if (reported.has(text)) return;
  reported.add(text);
  hub.sendToNamedTopic("runpod", "🖥 RunPod", escapeHtml(text)).catch((error) => {
    log.warn("could not report the configuration problem to Telegram", { error: String(error?.message ?? error) });
  });
}
