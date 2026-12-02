import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "opencode-js-plugin";

const LOG_LEVELS = ["debug", "info", "warn", "error"];
const TELEGRAM_KEYS = ["bot_token", "chat_id", "allowed_user_ids", "enabled", "start_paused", "notify", "decision_timeout_minutes"];
const NOTIFY_KEYS = ["finished", "errors", "permissions", "questions"];

const RUNPOD_KEYS = ["enabled", "api_key", "profiles", "default_profile", "idle_stop_minutes", "idle_action", "ready_timeout_minutes"];
const PROFILE_KEYS = ["provider_id", "model_id", "port", "base_path", "health_path", "server_api_key", "server_api_key_env", "pod"];

/**
 * Fields of RunPod's create-pod request (POST /pods) a profile may set, passed through
 * verbatim. Left out on purpose: `name` (the plugin names pods opencode-<profile>) and
 * `locked` (a locked pod cannot be stopped, which would defeat auto-stop).
 */
const POD_KEYS = [
  "allowedCudaVersions", "cloudType", "computeType", "containerDiskInGb", "containerRegistryAuthId",
  "countryCodes", "cpuFlavorIds", "cpuFlavorPriority", "dataCenterIds", "dataCenterPriority",
  "dockerEntrypoint", "dockerStartCmd", "env", "globalNetworking", "gpuCount", "gpuTypeIds",
  "gpuTypePriority", "imageName", "interruptible", "minDiskBandwidthMBps", "minDownloadMbps",
  "minRAMPerGPU", "minUploadMbps", "minVCPUPerGPU", "networkVolumeId", "ports", "supportPublicIp",
  "templateId", "vcpuCount", "volumeInGb", "volumeMountPath",
];

/**
 * Environment overrides use plugin-specific names on purpose: generic names such as
 * TELEGRAM_BOT_TOKEN are commonly set for other tools and must not silently point
 * this plugin at another bot or chat.
 */
const TELEGRAM_ENV = {
  bot_token: "OPENCODE_TELEGRAM_BOT_TOKEN",
  chat_id: "OPENCODE_TELEGRAM_CHAT_ID",
  allowed_user_ids: "OPENCODE_TELEGRAM_ALLOWED_USER_IDS",
  enabled: "OPENCODE_TELEGRAM_ENABLED",
  start_paused: "OPENCODE_TELEGRAM_START_PAUSED",
};

export function opencodeConfigDir(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
}

export function defaultConfigFile(env = process.env) {
  return env.OPENCODE_JS_PLUGIN_CONFIG || path.join(opencodeConfigDir(env), `${PLUGIN_ID}.jsonc`);
}

export function defaultDataDir(env = process.env) {
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), PLUGIN_ID);
}

/**
 * Loads configuration from (lowest to highest priority):
 *   1. ~/.config/opencode/opencode-js-plugin.jsonc
 *   2. plugin options from opencode.json(c): { "package": "<dir>", "options": { ... } }
 *   3. environment variables (OPENCODE_TELEGRAM_BOT_TOKEN, OPENCODE_TELEGRAM_CHAT_ID, ...)
 *
 * Never throws. `ok` is false when anything is invalid. Errors are also kept per
 * feature (`fileErrors`, `telegramErrors`, `runpodErrors`), so a mistake in one section
 * does not have to switch off the other. `telegram` / `runpod` are null when that
 * section is not configured at all; a section turned off with `enabled: false` is not
 * validated further.
 */
export function loadConfig({ options = {}, env = process.env, readFile = readTextFile } = {}) {
  const errors = [];
  const warnings = [];
  const file = defaultConfigFile(env);

  let fromFile = {};
  let text;
  try {
    text = readFile(file);
  } catch (error) {
    errors.push(`Cannot read ${file}: ${error.message}`);
  }
  if (text !== undefined) {
    try {
      fromFile = parseJsonc(text);
    } catch (error) {
      errors.push(`Cannot parse ${file}: ${error.message}`);
    }
    if (!isPlainObject(fromFile)) {
      errors.push(`${file} must contain a JSON object`);
      fromFile = {};
    }
  }

  const merged = mergeObjects(fromFile, isPlainObject(options) ? options : {});

  const telegramRaw = isPlainObject(merged.telegram) ? { ...merged.telegram } : {};
  for (const [key, name] of Object.entries(TELEGRAM_ENV)) {
    const value = env[name];
    if (value === undefined || value === "") continue;
    if (telegramRaw[key] !== undefined && key !== "enabled" && key !== "start_paused") {
      warnings.push(`${name} overrides telegram.${key} from the config file / plugin options`);
    }
    telegramRaw[key] = value;
  }

  const logLevel = String(env.OPENCODE_JS_PLUGIN_LOG_LEVEL || merged.log_level || "info").toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) warnings.push(`log_level "${logLevel}" is not one of ${LOG_LEVELS.join(", ")}`);

  const dataDir = env.OPENCODE_JS_PLUGIN_DATA_DIR || (typeof merged.data_dir === "string" && merged.data_dir) || defaultDataDir(env);

  const telegramErrors = [];
  const telegram = Object.keys(telegramRaw).length > 0 ? parseTelegram(telegramRaw, telegramErrors, warnings) : null;

  const runpodErrors = [];
  const runpodRaw = isPlainObject(merged.runpod) && Object.keys(merged.runpod).length > 0 ? { ...merged.runpod } : null;
  if (env.OPENCODE_RUNPOD_API_KEY) {
    // The key only completes a configured section; on its own it turns nothing on.
    if (!runpodRaw) warnings.push("OPENCODE_RUNPOD_API_KEY is set but there is no runpod section, so RunPod stays off");
    else {
      if (runpodRaw.api_key !== undefined) warnings.push("OPENCODE_RUNPOD_API_KEY overrides runpod.api_key from the config file / plugin options");
      runpodRaw.api_key = env.OPENCODE_RUNPOD_API_KEY;
    }
  }
  const runpod = runpodRaw ? parseRunpod(runpodRaw, runpodErrors, warnings) : null;

  const allErrors = [...errors, ...telegramErrors, ...runpodErrors];
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    fileErrors: errors,
    telegramErrors,
    runpodErrors,
    warnings,
    file,
    dataDir,
    logFile: path.join(dataDir, "plugin.log"),
    logLevel: LOG_LEVELS.includes(logLevel) ? logLevel : "info",
    telegram,
    runpod,
  };
}

function parseRunpod(raw, errors, warnings) {
  for (const key of Object.keys(raw)) {
    if (!RUNPOD_KEYS.includes(key)) warnings.push(`Unknown runpod option "${key}" was ignored`);
  }
  const enabled = parseBoolean(raw.enabled, true);
  if (enabled === null) errors.push("runpod.enabled must be true or false");
  if (enabled === false) return { enabled: false };

  // Sent as an HTTP header, so it must be a single token.
  const apiKey = String(raw.api_key ?? "").trim();
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(apiKey)) {
    errors.push("runpod.api_key is missing or malformed (RunPod console → Settings → API Keys)");
  }

  const idleStopMinutes = parseNumber(raw.idle_stop_minutes, 30, 0, 24 * 60, "runpod.idle_stop_minutes", errors);
  const readyTimeoutMinutes = parseNumber(raw.ready_timeout_minutes, 20, 1, 240, "runpod.ready_timeout_minutes", errors);
  const idleAction = raw.idle_action ?? "stop";
  if (idleAction !== "stop" && idleAction !== "terminate") errors.push('runpod.idle_action must be "stop" or "terminate"');

  const profiles = [];
  if (!isPlainObject(raw.profiles) || Object.keys(raw.profiles).length === 0) {
    errors.push("runpod.profiles must define at least one profile");
  } else {
    for (const [name, value] of Object.entries(raw.profiles)) {
      const profile = parseProfile(name, value, errors, warnings);
      if (profile) profiles.push(profile);
    }
  }
  const providers = new Set();
  for (const profile of profiles) {
    if (providers.has(profile.providerId)) {
      errors.push(`runpod profiles must use different provider_id values ("${profile.providerId}" is used twice)`);
    }
    providers.add(profile.providerId);
  }
  const defaultProfile = raw.default_profile ?? profiles[0]?.name ?? null;
  if (raw.default_profile !== undefined && !profiles.some((profile) => profile.name === raw.default_profile)) {
    errors.push(`runpod.default_profile "${raw.default_profile}" is not a defined profile`);
  }

  return { enabled: enabled ?? true, apiKey, idleStopMinutes, idleAction, readyTimeoutMinutes, profiles, defaultProfile };
}

function parseProfile(name, raw, errors, warnings) {
  const where = `runpod.profiles.${name}`;
  // Profile names end up in pod names and Telegram commands.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) {
    errors.push(`${where}: profile names use letters, digits, - and _ (at most 32)`);
    return null;
  }
  if (!isPlainObject(raw)) {
    errors.push(`${where} must be an object`);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!PROFILE_KEYS.includes(key)) warnings.push(`Unknown option ${where}.${key} was ignored`);
  }

  const providerId = String(raw.provider_id ?? "").trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(providerId)) {
    errors.push(`${where}.provider_id is required: the opencode provider (from opencode.json) to point at this pod`);
  }
  const modelId = raw.model_id === undefined ? null : String(raw.model_id);
  const port = raw.port === undefined ? 8000 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push(`${where}.port must be a TCP port number`);
  const basePath = raw.base_path === undefined ? "/v1" : String(raw.base_path);
  if (basePath && !/^\/[A-Za-z0-9/_.-]*$/.test(basePath)) errors.push(`${where}.base_path must look like "/v1"`);
  const healthPath = raw.health_path === undefined ? "/health" : String(raw.health_path);
  if (!/^\/[A-Za-z0-9/_.-]*$/.test(healthPath)) errors.push(`${where}.health_path must look like "/health"`);

  const serverApiKey = raw.server_api_key === undefined ? null : String(raw.server_api_key);
  if (serverApiKey !== null && !/^[\x21-\x7e]{1,500}$/.test(serverApiKey)) {
    errors.push(`${where}.server_api_key must be printable text without spaces`);
  }
  const serverApiKeyEnv = raw.server_api_key_env === undefined ? null : String(raw.server_api_key_env);
  if (serverApiKeyEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(serverApiKeyEnv)) {
    errors.push(`${where}.server_api_key_env must be an environment variable name`);
  }
  if (serverApiKeyEnv && !serverApiKey) errors.push(`${where}.server_api_key_env needs server_api_key`);

  const pod = isPlainObject(raw.pod) ? structuredClone(raw.pod) : null;
  if (!pod) {
    errors.push(`${where}.pod is required: what to rent (templateId or imageName, gpuTypeIds, ...)`);
  } else {
    // Unknown fields are errors, not warnings: a typo in a money-relevant setting
    // (gpuTypeId instead of gpuTypeIds) would silently rent something else.
    for (const key of Object.keys(pod)) {
      if (POD_KEYS.includes(key)) continue;
      const why =
        key === "locked" ? " (a locked pod cannot be stopped, which would defeat auto-stop)" :
        key === "name" ? " (the plugin names pods opencode-<profile>)" : "";
      errors.push(`${where}.pod.${key} is not a supported RunPod create-pod field${why}`);
    }
    if (!pod.templateId && !pod.imageName) errors.push(`${where}.pod needs templateId or imageName`);
    if (pod.env !== undefined && (!isPlainObject(pod.env) || Object.values(pod.env).some((v) => typeof v !== "string"))) {
      errors.push(`${where}.pod.env must map variable names to strings`);
    }
  }
  return { name, providerId, modelId, port, basePath, healthPath, serverApiKey, serverApiKeyEnv, pod: pod ?? {} };
}

function parseNumber(value, fallback, min, max, name, errors) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    errors.push(`${name} must be a number between ${min} and ${max}`);
    return fallback;
  }
  return number;
}

function parseTelegram(raw, errors, warnings) {
  for (const key of Object.keys(raw)) {
    if (!TELEGRAM_KEYS.includes(key)) warnings.push(`Unknown telegram option "${key}" was ignored`);
  }

  // enabled: false turns the whole bridge off (no polling, no remote control).
  // start_paused only mutes notifications until /telegram-resume.
  const enabled = parseBoolean(raw.enabled, true);
  if (enabled === null) errors.push("telegram.enabled must be true or false");
  if (enabled === false) return { enabled: false };

  // The token is interpolated into the API URL path, so it must match Telegram's exact format.
  const botToken = String(raw.bot_token ?? "").trim();
  if (!/^\d{5,16}:[A-Za-z0-9_-]{30,100}$/.test(botToken)) {
    errors.push('telegram.bot_token is missing or malformed (expected "123456789:AA...", from @BotFather)');
  }

  const chatId = String(raw.chat_id ?? "").trim();
  if (!/^-?\d{5,20}$/.test(chatId)) {
    errors.push("telegram.chat_id is missing or not numeric (forum supergroups look like -1001234567890)");
  } else if (!chatId.startsWith("-100")) {
    warnings.push("telegram.chat_id is not a supergroup id (-100...): per-session topics need a supergroup with Topics enabled");
  }

  const allowedUserIds = parseIdList(raw.allowed_user_ids);
  if (allowedUserIds === null) {
    errors.push("telegram.allowed_user_ids must be a list of numeric Telegram user ids");
  } else if (allowedUserIds.length === 0) {
    errors.push("telegram.allowed_user_ids is required: list the Telegram user ids allowed to control opencode");
  }

  const startPaused = parseBoolean(raw.start_paused, false);
  if (startPaused === null) errors.push("telegram.start_paused must be true or false");

  // How long a permission request or question may stay unanswered before the agent goes on alone.
  const decisionTimeoutMinutes = parseNumber(raw.decision_timeout_minutes, 10, 0, 24 * 60, "telegram.decision_timeout_minutes", errors);

  const notify = Object.fromEntries(NOTIFY_KEYS.map((key) => [key, true]));
  if (raw.notify !== undefined) {
    if (!isPlainObject(raw.notify)) {
      errors.push("telegram.notify must be an object like { \"finished\": true, \"errors\": true }");
    } else {
      for (const [key, value] of Object.entries(raw.notify)) {
        if (!NOTIFY_KEYS.includes(key)) {
          warnings.push(`Unknown telegram.notify option "${key}" was ignored`);
          continue;
        }
        const parsed = parseBoolean(value, true);
        if (parsed === null) errors.push(`telegram.notify.${key} must be true or false`);
        else notify[key] = parsed;
      }
    }
  }

  return {
    botToken,
    chatId,
    allowedUserIds: allowedUserIds ?? [],
    enabled: enabled ?? true,
    startPaused: startPaused ?? false,
    decisionTimeoutMinutes,
    notify,
  };
}

/** Accepts [123, "456"] or "123, 456". Returns null when any entry is not a numeric id. */
export function parseIdList(value) {
  if (value === undefined || value === null || value === "") return [];
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,;]+/) : [value];
  const ids = [];
  for (const item of items) {
    const text = String(item).trim();
    if (!text) continue;
    if (!/^\d{1,20}$/.test(text)) return null;
    if (!ids.includes(text)) ids.push(text);
  }
  return ids;
}

function parseBoolean(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  return null;
}

/** JSON with // and /* comments and trailing commas (the format opencode uses for .jsonc). */
export function parseJsonc(text) {
  return JSON.parse(stripJsonc(String(text).replace(/^﻿/, "")));
}

export function stripJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      out += " ";
    } else {
      out += ch;
      i++;
    }
  }
  return removeTrailingCommas(out);
}

function removeTrailingCommas(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Index just past the closing quote of the string literal starting at `start`. */
function stringEnd(text, start) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === '"') return i + 1;
    else i++;
  }
  return text.length;
}

function readTextFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeObjects(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? mergeObjects(out[key], value) : value;
  }
  return out;
}
