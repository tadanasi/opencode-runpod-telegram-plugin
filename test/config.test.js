import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, parseIdList, parseJsonc } from "../src/shared/config.js";

const TOKEN = "123456789:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKKlll";
const env = { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" };

function load(fileText, { options = {}, extraEnv = {} } = {}) {
  return loadConfig({ options, env: { ...env, ...extraEnv }, readFile: () => fileText });
}

test("parseJsonc handles comments, trailing commas, BOM and comment-like strings", () => {
  const value = parseJsonc('﻿{\n  // comment\n  "url": "http://x/*not a comment*/",\n  "list": [1, 2,], /* block */\n  "s": "a, }",\n}');
  assert.deepEqual(value, { url: "http://x/*not a comment*/", list: [1, 2], s: "a, }" });
});

test("parseIdList accepts arrays and comma strings, rejects junk", () => {
  assert.deepEqual(parseIdList([1, "2", 2]), ["1", "2"]);
  assert.deepEqual(parseIdList("1, 3 ;4"), ["1", "3", "4"]);
  assert.equal(parseIdList(["12a"]), null);
  assert.deepEqual(parseIdList(undefined), []);
});

test("valid file config", () => {
  const config = load(JSON.stringify({ telegram: { bot_token: TOKEN, chat_id: "-1001234567890", allowed_user_ids: [42] } }));
  assert.equal(config.ok, true, config.errors.join("; "));
  assert.equal(config.telegram.chatId, "-1001234567890");
  assert.deepEqual(config.telegram.allowedUserIds, ["42"]);
  assert.equal(config.telegram.enabled, true);
  assert.ok(config.logFile.includes("opencode-js-plugin"));
});

test("no telegram section means telegram is disabled, not an error", () => {
  const config = load(undefined);
  assert.equal(config.ok, true);
  assert.equal(config.telegram, null);
});

test("allowed_user_ids is required and the token format is enforced", () => {
  const missing = load(JSON.stringify({ telegram: { bot_token: TOKEN, chat_id: "-1001234567890" } }));
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(), /allowed_user_ids is required/);

  const badToken = load(JSON.stringify({ telegram: { bot_token: "123:abc/../x", chat_id: "-1001", allowed_user_ids: [1] } }));
  assert.equal(badToken.ok, false);
  assert.match(badToken.errors.join(), /bot_token/);
  assert.ok(!badToken.errors.join().includes("abc/../x"), "errors must not echo the token");
});

test("plugin-specific env vars override plugin options, which override the file", () => {
  const config = load(
    JSON.stringify({ telegram: { bot_token: TOKEN, chat_id: "-1000000000001", allowed_user_ids: [1], enabled: true } }),
    {
      options: { telegram: { chat_id: "-1000000000002" } },
      extraEnv: { OPENCODE_TELEGRAM_ALLOWED_USER_IDS: "7,8", OPENCODE_TELEGRAM_START_PAUSED: "true" },
    },
  );
  assert.equal(config.ok, true, config.errors.join("; "));
  assert.equal(config.telegram.chatId, "-1000000000002");
  assert.deepEqual(config.telegram.allowedUserIds, ["7", "8"]);
  assert.equal(config.telegram.startPaused, true);
  assert.match(config.warnings.join(), /OPENCODE_TELEGRAM_ALLOWED_USER_IDS overrides telegram.allowed_user_ids/);
});

test("generic TELEGRAM_* variables from other tools are ignored", () => {
  const config = load(JSON.stringify({ telegram: { bot_token: TOKEN, chat_id: "-1000000000001", allowed_user_ids: [1] } }), {
    extraEnv: {
      TELEGRAM_BOT_TOKEN: "999999999:ZZZzzzZZZzzzZZZzzzZZZzzzZZZzzzZZZzz",
      TELEGRAM_CHAT_ID: "-1009999999999",
      TELEGRAM_ALLOWED_USER_IDS: "666",
    },
  });
  assert.equal(config.telegram.botToken, TOKEN);
  assert.equal(config.telegram.chatId, "-1000000000001");
  assert.deepEqual(config.telegram.allowedUserIds, ["1"]);
});

test("enabled turns the bridge off; start_paused only mutes notifications", () => {
  const base = { bot_token: TOKEN, chat_id: "-1001234567890", allowed_user_ids: [1] };
  assert.equal(load(JSON.stringify({ telegram: { ...base, enabled: false } })).telegram.enabled, false);
  const paused = load(JSON.stringify({ telegram: { ...base, start_paused: true } })).telegram;
  assert.equal(paused.enabled, true);
  assert.equal(paused.startPaused, true);
  assert.equal(load(JSON.stringify({ telegram: { ...base, enabled: "maybe" } })).ok, false);
});

test("decision_timeout_minutes: 10 by default, 0 turns it off, junk is an error", () => {
  const base = { bot_token: TOKEN, chat_id: "-1001234567890", allowed_user_ids: [1] };
  const timeout = (value) => load(JSON.stringify({ telegram: { ...base, decision_timeout_minutes: value } }));
  assert.equal(load(JSON.stringify({ telegram: base })).telegram.decisionTimeoutMinutes, 10);
  assert.equal(timeout(0).telegram.decisionTimeoutMinutes, 0);
  assert.equal(timeout(25).telegram.decisionTimeoutMinutes, 25);
  assert.equal(timeout(25).ok, true);
  assert.deepEqual(timeout(25).warnings, []);
  for (const bad of ["soon", -1, 24 * 60 + 1]) {
    assert.equal(timeout(bad).ok, false, String(bad));
    assert.match(timeout(bad).telegramErrors.join(), /telegram\.decision_timeout_minutes must be a number between 0 and 1440/);
  }
});

test("telegram.enabled = false: the rest of the section is not validated", () => {
  const config = load(JSON.stringify({ telegram: { enabled: false, bot_token: "unfinished" } }));
  assert.equal(config.ok, true, config.errors.join("; "));
  assert.equal(config.telegram.enabled, false);
});

test("errors are kept per section, so one broken feature can be switched off alone", () => {
  const config = load(
    JSON.stringify({
      telegram: { bot_token: TOKEN, chat_id: "-1001234567890" },
      runpod: { api_key: "rpa_TESTKEY0123456789abcdef", profiles: { qwen: { provider_id: "runpod", pod: { image: "i", gpu: { id: "NVIDIA L40S" } } } } },
    }),
  );
  assert.equal(config.ok, false);
  assert.match(config.telegramErrors.join(), /allowed_user_ids is required/);
  assert.deepEqual(config.runpodErrors, []);
  assert.deepEqual(config.fileErrors, []);
  assert.deepEqual(config.errors, config.telegramErrors);
  assert.match(load("{ nope").fileErrors.join(), /Cannot parse/);
});

test("broken JSONC is reported, unknown keys warn", () => {
  assert.equal(load("{ nope").ok, false);
  const config = load(JSON.stringify({ telegram: { bot_token: TOKEN, chat_id: "-1001234567890", allowed_user_ids: [1], alowed: 1 } }));
  assert.equal(config.ok, true);
  assert.match(config.warnings.join(), /Unknown telegram option "alowed"/);
});
