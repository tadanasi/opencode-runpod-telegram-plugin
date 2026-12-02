import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import plugin from "../index.js";
import { getRunPodManager } from "../src/runpod/manager.js";
import { CHAT_ID, TOKEN, fakeOpencode, fakeRunPod, fakeTelegram, flush, waitFor } from "./helpers.js";

const HUB_KEY = Symbol.for("opencode-js-plugin/telegram-hub");
const RUNPOD_KEY = "rpa_TESTKEY0123456789abcdef";

/**
 * Points config and data at a temp dir, hides any real TELEGRAM_* / RunPod variables
 * and replaces fetch (so nothing here can reach the real Telegram or RunPod).
 */
function isolate(fetch = async (url) => assert.fail(`unexpected request to ${url}`)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocjs-index-"));
  const saved = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("TELEGRAM_") || key.startsWith("OPENCODE_TELEGRAM_") || key.startsWith("OPENCODE_RUNPOD_")) delete process.env[key];
  }
  process.env.OPENCODE_JS_PLUGIN_CONFIG = path.join(dir, "missing.jsonc");
  process.env.OPENCODE_JS_PLUGIN_DATA_DIR = dir;
  globalThis.fetch = fetch;
  return () => {
    globalThis.fetch = savedFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  };
}

const telegramOptions = (overrides = {}) => ({ bot_token: TOKEN, chat_id: CHAT_ID, allowed_user_ids: [1], ...overrides });
const runpodOptions = (overrides = {}) => ({
  api_key: RUNPOD_KEY,
  profiles: { qwen: { provider_id: "runpod", pod: { image: "ghcr.io/ggml-org/llama.cpp:server-cuda", gpu: { id: "NVIDIA GeForce RTX 4090" } } } },
  ...overrides,
});

test("exports the opencode v2 plugin shape", () => {
  assert.equal(plugin.id, "opencode-js-plugin");
  assert.equal(typeof plugin.setup, "function");
});

test("without Telegram config the plugin loads as a no-op", async () => {
  const restore = isolate();
  try {
    const { ctx } = fakeOpencode();
    const cleanup = await plugin.setup(ctx);
    assert.equal(typeof cleanup, "function");
    await cleanup();
  } finally {
    restore();
  }
});

test("telegram.enabled = false starts nothing: no hub, no polling, no remote control", async () => {
  const restore = isolate();
  try {
    const { ctx, registered } = fakeOpencode();
    ctx.options = { telegram: telegramOptions({ enabled: false }) };
    const cleanup = await plugin.setup(ctx);
    assert.equal(globalThis[HUB_KEY], undefined);
    assert.equal(registered.commands.length, 0);
    await cleanup();
  } finally {
    restore();
  }
});

test("invalid config fails setup with a readable error that never echoes the token", async () => {
  const restore = isolate();
  try {
    const { ctx } = fakeOpencode();
    ctx.options = { telegram: { bot_token: "123:secret-but-malformed", chat_id: "-1001234567890" } };
    await assert.rejects(plugin.setup(ctx), (error) => {
      assert.match(error.message, /allowed_user_ids is required/);
      assert.match(error.message, /bot_token is missing or malformed/);
      assert.ok(!error.message.includes("secret-but-malformed"));
      return true;
    });
  } finally {
    restore();
  }
});

test("a broken runpod section only switches RunPod off: Telegram runs and reports it once", async () => {
  const telegram = fakeTelegram();
  const restore = isolate(telegram.fetch);
  try {
    const first = fakeOpencode();
    const second = fakeOpencode({ directory: "C:\\work\\other" });
    const options = { telegram: telegramOptions(), runpod: runpodOptions({ profiles: {} }) };
    first.ctx.options = options;
    second.ctx.options = options;
    const cleanups = [await plugin.setup(first.ctx), await plugin.setup(second.ctx)];
    assert.ok(globalThis[HUB_KEY], "the Telegram bridge runs");
    assert.equal(getRunPodManager(), null);
    const report = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("RunPod control is off")));
    assert.match(report.text, /at least one profile/);
    await flush();
    assert.equal(telegram.of("sendMessage").filter((p) => p.text.includes("RunPod control is off")).length, 1, "once per process");
    for (const cleanup of cleanups) await cleanup();
  } finally {
    restore();
  }
});

test("a broken telegram section does not stop RunPod (running pods keep their auto-stop)", async () => {
  const runpod = fakeRunPod();
  const restore = isolate(runpod.fetch);
  try {
    const { ctx, registered } = fakeOpencode();
    ctx.options = { telegram: telegramOptions({ allowed_user_ids: [] }), runpod: runpodOptions() };
    const cleanup = await plugin.setup(ctx);
    assert.equal(globalThis[HUB_KEY], undefined);
    assert.ok(registered.commands.some((command) => command.name === "pod-start"));
    await waitFor(() => getRunPodManager()?.reconciled);
    assert.ok(runpod.of("GET", "/pods").length > 0);
    await cleanup();
    assert.equal(getRunPodManager(), null);
  } finally {
    restore();
  }
});

test("with nothing usable left, setup fails", async () => {
  const restore = isolate();
  try {
    const { ctx } = fakeOpencode();
    ctx.options = { telegram: telegramOptions({ enabled: false }), runpod: runpodOptions({ api_key: "short" }) };
    await assert.rejects(plugin.setup(ctx), /runpod.api_key is missing or malformed/);
  } finally {
    restore();
  }
});
