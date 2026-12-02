import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { RunPodApi } from "../src/runpod/api.js";
import { RunPodManager, computerId, createBody, gpuChoices } from "../src/runpod/manager.js";
import { registerRunPodTelegram } from "../src/runpod/telegram.js";
import { buttonPress, clock, event, fakeOpencode, fakeRunPod, fakeStorage, fakeTelegram, setup, silentLog, textMessage, waitFor } from "./helpers.js";

const API_KEY = "rpa_TESTKEY0123456789abcdef";
const DIR = "C:\\work\\demo";
const MIN = 60_000;
const OWNER = "a1b2c3d4";
/** Name of qwen's pods rented from this (test) computer. */
const OWN = `opencode-qwen-${OWNER}`;
/** Name of qwen's pods rented from another computer. */
const THEIRS = "opencode-qwen-ffffffff";

function profile(overrides = {}) {
  return {
    name: "qwen",
    providerId: "runpod",
    modelId: "qwen-27b",
    port: 8000,
    basePath: "/v1",
    healthPath: "/health",
    serverApiKey: null,
    serverApiKeyEnv: null,
    pod: { templateId: "tpl123", gpu: { id: "NVIDIA GeForce RTX 4090" }, cloud: "SECURE" },
    ...overrides,
  };
}

function runpodConfig(overrides = {}, profileOverrides = {}) {
  return {
    runpod: {
      enabled: true,
      apiKey: API_KEY,
      idleStopMinutes: 30,
      idleAction: "stop",
      readyTimeoutMinutes: 20,
      defaultProfile: "qwen",
      profiles: [profile(profileOverrides)],
      ...overrides,
    },
  };
}

async function manager({ config = runpodConfig(), time = clock(), runpod, hub = null, opencode } = {}) {
  const rp = runpod ?? fakeRunPod(time);
  const oc = opencode ?? fakeOpencode();
  const m = new RunPodManager(config, silentLog(), {
    fetch: rp.fetch,
    now: time.fn,
    sleep: async () => {},
    telegram: () => hub,
    owner: OWNER,
  });
  const detach = await m.attach(oc.ctx);
  await m.ready;
  return { m, rp, oc, time, detach };
}

/** Rents the qwen pod and lets its model server answer. */
async function readyPod(m, rp) {
  const { state } = await m.startPod("qwen", {});
  rp.health.set(state.podId, 200);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "ready");
  return state.podId;
}

function routeRequest(oc, providerID, baseURL = "https://old-8000.proxy.runpod.net/v1") {
  const hook = oc.registered.hooks.find((h) => h.name === "model.request" && h.options?.providerID === providerID);
  const request = { sessionID: "ses_1", agent: "build", model: { providerID, id: "qwen-27b" }, kind: "primary", baseURL, headers: {} };
  hook?.callback(request);
  return request;
}

const logged = (m, pattern) => m.log.entries.filter((entry) => pattern.test(entry.message));
const stops = (rp, podId) => rp.actions(podId, "stop");

// --- config -----------------------------------------------------------------------------

const loadRunpod = (runpod, env = {}) => loadConfig({ options: { runpod }, env: { XDG_CONFIG_HOME: "/x", ...env }, readFile: () => undefined });
const podErrors = (pod) => loadRunpod({ api_key: API_KEY, profiles: { qwen: { provider_id: "runpod", pod } } }).runpodErrors.join("\n");

test("runpod config: valid profile, env key override, strict pod fields", () => {
  const good = loadRunpod({
    api_key: "rpa_fromfile0123456789",
    profiles: { qwen: { provider_id: "runpod", model_id: "m", pod: { templateId: "t1", gpu: { id: ["NVIDIA L40S", "NVIDIA RTX A6000"], count: 1 } } } },
  }, { OPENCODE_RUNPOD_API_KEY: API_KEY });
  assert.equal(good.ok, true, good.errors.join("; "));
  assert.equal(good.runpod.apiKey, API_KEY);
  assert.equal(good.runpod.profiles[0].port, 8000);
  assert.equal(good.runpod.profiles[0].basePath, "/v1");
  assert.equal(good.runpod.idleAction, "stop");
  assert.equal(podErrors({ image: "i", cpu: { id: "cpu3c", vcpuCount: 4 }, mounts: { network: [{ volumeId: "v", path: "/workspace" }] } }), "");

  const bad = loadRunpod({
    api_key: API_KEY,
    profiles: {
      a: { provider_id: "runpod", pod: { templateId: "t", gpu: { id: "x" }, gpuTypeId: ["x"] } },
      b: { provider_id: "runpod", pod: { image: "i", gpu: { id: "x" }, queue: {} } },
      c: { provider_id: "other", pod: { gpu: { id: "x" } } },
    },
  });
  assert.equal(bad.ok, false);
  const errors = bad.runpodErrors.join("\n");
  assert.match(errors, /pod\.gpuTypeId is not a supported Runpod create-pod field/);
  assert.match(errors, /pod\.queue .*created later/);
  assert.match(errors, /profiles\.c\.pod needs templateId or image/);
  assert.match(errors, /different provider_id values/);
  assert.deepEqual(bad.telegramErrors, []);
});

test("runpod config: a v1 pod section is refused with what replaced each field", () => {
  // The profile as it was written for the retired v1 API.
  const errors = podErrors({ templateId: "dxjr7f8tu7", gpuTypeIds: ["L40S"], cloudType: "SECURE", interruptible: false });
  assert.match(errors, /pod\.gpuTypeIds is a field of Runpod's retired v1 API; v2 uses gpu\.id/);
  assert.match(errors, /pod\.cloudType is a field of Runpod's retired v1 API; v2 uses cloud\b/);
  assert.match(errors, /pod\.interruptible .*v2 has no such setting, remove it/);
  assert.match(errors, /needs exactly one of gpu .* or cpu/);
  assert.doesNotMatch(errors, /gpuTypeIds is not a supported/, "reported once, as a v1 field");
});

test("runpod config: gpu and cpu settings are checked", () => {
  assert.match(podErrors({ image: "i" }), /needs exactly one of gpu/);
  assert.match(podErrors({ image: "i", gpu: { id: "g" }, cpu: { id: "c", vcpuCount: 2 } }), /needs exactly one of gpu/);
  assert.match(podErrors({ image: "i", gpu: { id: "g", cout: 2 } }), /pod\.gpu\.cout is not a supported field/);
  for (const id of [[], ["a", "a"], [""], 5, undefined]) {
    assert.match(podErrors({ image: "i", gpu: { id } }), /gpu\.id must be a GPU type id/, JSON.stringify(id));
  }
  assert.match(podErrors({ image: "i", gpu: { id: "g", count: 0 } }), /gpu\.count must be a whole number/);
  assert.match(podErrors({ image: "i", cpu: { id: "c" } }), /cpu needs id and vcpuCount/);
  assert.match(podErrors({ image: "i", gpu: { id: "g" }, cloud: "secure" }), /cloud must be "SECURE" or "COMMUNITY"/);
  assert.match(podErrors({ image: "i", gpu: { id: "g" }, ports: "8888/http" }), /ports must be a list/);
  assert.match(podErrors({ image: "i", gpu: { id: "g" }, cmd: "--port 8000" }), /cmd must be a list of strings/);
  assert.match(podErrors({ image: "i", gpu: { id: "g" }, name: "x" }), /pod\.name .*names pods/);
});

test("runpod config: turned off means not validated; the env key alone turns nothing on", () => {
  const load = (options, env = {}) => loadConfig({ options, env: { XDG_CONFIG_HOME: "/x", ...env }, readFile: () => undefined });
  const off = load({ runpod: { enabled: false, profiles: "unfinished" } });
  assert.equal(off.ok, true, off.errors.join("; "));
  assert.equal(off.runpod.enabled, false);

  const keyOnly = load({}, { OPENCODE_RUNPOD_API_KEY: API_KEY });
  assert.equal(keyOnly.ok, true);
  assert.equal(keyOnly.runpod, null);
  assert.match(keyOnly.warnings.join(), /no runpod section/);
});

// --- create body ---------------------------------------------------------------------------

test("create body: per-computer name, model port always exposed as http, server key passed to the pod", () => {
  const gpu = { id: "G" };
  const body = createBody(
    profile({ serverApiKey: "secret-key", serverApiKeyEnv: "LLAMA_API_KEY", pod: { image: "llama", gpu, env: { MODEL: "x" } } }),
    { owner: OWNER },
  );
  assert.equal(body.name, OWN);
  assert.deepEqual(body.ports, ["8000/http"]);
  assert.deepEqual(body.env, { MODEL: "x", LLAMA_API_KEY: "secret-key" });
  const ports = (pod, template) => createBody(profile({ pod: { gpu, ...pod } }), { template, owner: OWNER }).ports;
  assert.deepEqual(ports({ templateId: "t" }), ["8000/http"], "sent even when the template has none");
  assert.equal("env" in createBody(profile({ pod: { templateId: "t", gpu } }), { owner: OWNER }), false, "no env unless there is some");
  assert.deepEqual(ports({ image: "i", ports: ["22/tcp"] }), ["22/tcp", "8000/http"]);
  assert.deepEqual(ports({ image: "i", ports: ["8000/http"] }), ["8000/http"]);
  assert.deepEqual(ports({ templateId: "t" }, { ports: ["8000/tcp", "22/tcp"] }), ["22/tcp", "8000/http"], "tcp would never answer through the proxy");
  assert.match(computerId(), /^[0-9a-f]{8}$/);
  assert.equal(computerId(), computerId(), "stable");
});

test("create body with a template: Runpod applies it; only its ports are kept, one GPU type per request", () => {
  const template = {
    image: "ghcr.io/ggml-org/llama.cpp:server-cuda",
    args: "--port 8000 -m /workspace/model.gguf",
    disk: 50,
    ports: ["8888/http", "22/tcp"],
    env: { MODEL: "template", HF_TOKEN: "hf_secret" },
  };
  const pod = { templateId: "t", gpu: { id: ["NVIDIA L40S", "NVIDIA RTX A6000"], count: 1 }, cloud: "SECURE", disk: 80, env: { MODEL: "profile" } };
  const qwen = profile({ serverApiKey: "k", serverApiKeyEnv: "LLAMA_API_KEY", pod });
  assert.deepEqual(gpuChoices(qwen), ["NVIDIA L40S", "NVIDIA RTX A6000"]);
  assert.deepEqual(createBody(qwen, { template, owner: OWNER, gpuId: "NVIDIA RTX A6000" }), {
    templateId: "t",
    gpu: { id: "NVIDIA RTX A6000", count: 1 },
    cloud: "SECURE",
    disk: 80,
    env: { MODEL: "profile", LLAMA_API_KEY: "k" }, // Runpod merges the template's env per key
    name: OWN,
    ports: ["8888/http", "22/tcp", "8000/http"],
  });
  assert.equal(createBody(qwen, { template, owner: OWNER }).gpu.id, "NVIDIA L40S", "the first type by default");
  assert.deepEqual(qwen.pod.gpu.id, ["NVIDIA L40S", "NVIDIA RTX A6000"], "the profile is not changed");

  const cpu = profile({ pod: { image: "i", cpu: { id: "cpu3c", vcpuCount: 4 } } });
  assert.deepEqual(gpuChoices(cpu), [null]);
  assert.deepEqual(createBody(cpu, { owner: OWNER }), { image: "i", cpu: { id: "cpu3c", vcpuCount: 4 }, name: OWN, ports: ["8000/http"] });
});

// --- lifecycle ------------------------------------------------------------------------------

test("start rents a pod, waits for the model server, then routes the provider to it", async () => {
  const { m, rp, oc, detach } = await manager();
  const result = await m.startPod(undefined, {});
  assert.equal(result.created, true);
  assert.deepEqual(
    rp.calls.slice(0, 4).map((call) => `${call.method} ${call.path}`),
    ["GET /pods", "GET /pods", "GET /templates/tpl123", "POST /pods"],
    "loads pods, looks for the profile's pods, reads the template, then rents",
  );
  assert.deepEqual(rp.of("GET", "/pods")[0].query, { limit: "1000" });
  const create = rp.of("POST", "/pods")[0];
  assert.equal(create.auth, `Bearer ${API_KEY}`);
  assert.deepEqual(create.body, {
    templateId: "tpl123",
    gpu: { id: "NVIDIA GeForce RTX 4090" },
    cloud: "SECURE",
    name: OWN,
    ports: ["8000/http"],
  });
  assert.equal(rp.pods.get(result.state.podId).status, "PROVISIONING", "a new pod is up before it runs");
  assert.equal(result.state.gpu, "NVIDIA GeForce RTX 4090");
  const podId = result.state.podId;

  await m.tick();
  assert.equal(m.pods.get("qwen").status, "starting", "502 from the proxy: not ready");
  assert.equal(routeRequest(oc, "runpod").baseURL, `https://${podId}-8000.proxy.runpod.net/v1`, "requests already go to the new pod");

  rp.health.set(podId, 200);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "ready");
  assert.ok(rp.calls.some((call) => call.probe && call.url === `https://${podId}-8000.proxy.runpod.net/health`));
  assert.equal(routeRequest(oc, "other-provider").baseURL, "https://old-8000.proxy.runpod.net/v1", "other providers untouched");

  const again = await m.startPod("qwen", {});
  assert.equal(again.already, true);
  assert.equal(rp.of("POST", "/pods").length, 1, "never rents a second pod");
  await detach();
});

test("stop keeps the pod for later; start resumes the same pod (same URL)", async () => {
  const { m, rp, oc, detach } = await manager();
  const podId = await readyPod(m, rp);
  const stopped = await m.stopPod("qwen");
  assert.equal(stops(rp, podId), 1);
  assert.equal(stopped.state.status, "stopped");
  assert.equal(routeRequest(oc, "runpod").baseURL, "https://old-8000.proxy.runpod.net/v1", "no rewrite while stopped");

  const resumed = await m.startPod("qwen", {});
  assert.equal(resumed.resumed, true);
  assert.equal(rp.actions(podId, "start"), 1);
  assert.equal(rp.of("POST", "/pods").length, 1, "resumed, not re-rented");
  await detach();
});

test("a stopped pod that cannot be resumed is reported; a new one is only rented when asked", async () => {
  const { m, rp, detach } = await manager();
  const { state } = await m.startPod("qwen", {});
  await m.stopPod("qwen");
  rp.fail("POST", `/pods/${state.podId}/action:start`, 400, "There are not enough free GPUs on the host machine");
  const result = await m.startPod("qwen", {});
  assert.equal(result.resumeFailed.podId, state.podId);
  assert.match(result.resumeFailed.error, /not enough free GPUs/);
  assert.equal(rp.of("POST", "/pods").length, 1, "no second pod without asking");
  assert.equal(m.pods.get("qwen").status, "stopped");

  const rented = await m.startPod("qwen", {}, { rentNew: true });
  assert.equal(rented.created, true);
  assert.notEqual(rented.state.podId, state.podId);
  assert.equal(rp.pods.get(state.podId).status, "EXITED", "the old pod is left for the user to decide");
  await detach();
});

test("a resume whose answer was lost is checked with RunPod, never turned into a second pod", async () => {
  const { m, rp, detach } = await manager();
  const { state } = await m.startPod("qwen", {});
  await m.stopPod("qwen");
  rp.override("POST", `/pods/${state.podId}/action:start`, ({ pods, json }) => {
    pods.get(state.podId).status = "RUNNING";
    return json({ error: "gateway timeout" }, 504);
  });
  const result = await m.startPod("qwen", {});
  assert.equal(result.resumed, true);
  assert.equal(result.state.podId, state.podId);
  assert.equal(rp.of("POST", "/pods").length, 1);
  await detach();
});

test("resume and stop go through the pod's action endpoint", async () => {
  const { m, rp, detach } = await manager();
  const { state } = await m.startPod("qwen", {});
  await m.stopPod("qwen");
  const lookups = rp.of("GET", `/pods/${state.podId}`).length;
  assert.equal((await m.startPod("qwen", {})).resumed, true);
  assert.deepEqual(
    rp.of("POST", `/pods/${state.podId}/action`).map((call) => call.body),
    [{ action: "stop" }, { action: "start" }],
  );
  assert.equal(rp.of("GET", `/pods/${state.podId}`).length, lookups, "no error, so nothing to double-check");
  assert.equal(rp.pods.get(state.podId).status, "STARTING");
  await detach();
});

test("Runpod's problem details reach the user, including each validation error", async () => {
  const { m, rp, detach } = await manager({ config: runpodConfig({}, { pod: { image: "i", gpu: { id: "G" }, bogus: 1 } }) });
  await assert.rejects(m.startPod("qwen", {}), /create pod failed: 422 request body has an error: additional properties 'bogus' not allowed/);
  assert.equal(rp.of("POST", "/pods").length, 1);
  await detach();
});

test("terminate deletes the pod", async () => {
  const { m, rp, detach } = await manager();
  const { state } = await m.startPod("qwen", {});
  await m.terminatePod("qwen");
  assert.equal(rp.of("DELETE", `/pods/${state.podId}`).length, 1);
  assert.equal(m.pods.has("qwen"), false);
  await detach();
});

test("pods deleted or stopped outside opencode are noticed", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  rp.pods.get(podId).status = "EXITED";
  time.advance(61_000);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "stopped");

  await m.startPod("qwen", {});
  rp.pods.delete(podId);
  time.advance(31_000);
  await m.tick();
  assert.equal(m.pods.has("qwen"), false);
  await detach();
});

test("after a restart the plugin finds its pod again (by name) and watches it quietly", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const pod = rp.makePod({ name: OWN, startedAt: new Date(time.now - 5 * MIN).toISOString() });
  // Newer pods that aren't this computer's must never be picked up.
  rp.makePod({ name: "someone else's pod" });
  rp.makePod({ name: THEIRS });
  rp.makePod({ name: "opencode-qwen" });
  rp.health.set(pod.id, 200);
  const { m, detach } = await manager({ time, runpod: rp });
  assert.equal(m.pods.get("qwen").podId, pod.id);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "ready");
  assert.equal(logged(m, /second/).length, 0, "the others are not reported as duplicates");
  await detach();
});

test("if RunPod is unreachable at startup nothing is rented, and loading is retried", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const pod = rp.makePod({ name: OWN });
  rp.health.set(pod.id, 200);
  rp.fail("GET", "/pods", 503, "unavailable", 6); // 3 attempts at startup, 3 for the start below
  const { m, detach } = await manager({ time, runpod: rp });
  assert.equal(m.reconciled, false);
  await assert.rejects(m.startPod("qwen", {}), /list pods failed: 503/);
  assert.equal(rp.of("POST", "/pods").length, 0);

  const attempts = rp.of("GET", "/pods").length;
  await m.tick();
  assert.equal(rp.of("GET", "/pods").length, attempts, "waits before retrying");
  time.advance(2 * MIN + 1);
  await m.tick();
  assert.equal(m.reconciled, true);
  assert.equal(m.pods.get("qwen").podId, pod.id, "the running pod is watched again");
  assert.equal(m.pods.get("qwen").status, "ready");
  await detach();
});

test("an adopted pod from before a restart is not replaced while RunPod was unreachable", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const adopted = rp.makePod({ name: "created in the console" });
  const oc = fakeOpencode();
  oc.storage.map.set("runpod:pod:qwen", { podId: adopted.id, adopted: true });
  rp.fail("GET", "/pods", 503, "unavailable", 3);
  const { m, detach } = await manager({ time, runpod: rp, opencode: oc });
  assert.equal(m.reconciled, false);
  const result = await m.startPod("qwen", {});
  assert.equal(result.already, true, "loaded first, so the adopted pod is known");
  assert.equal(result.state.podId, adopted.id);
  assert.equal(result.state.adopted, true);
  assert.equal(rp.of("POST", "/pods").length, 0);
  await detach();
});

// --- never renting twice, never touching other computers' pods ---------------------------------

test("a running pod of this computer (started by another process) is used instead of renting another", async () => {
  for (const status of ["PROVISIONING", "STARTING", "RUNNING", "ERROR"]) {
    const { m, rp, detach } = await manager();
    const pod = rp.makePod({ name: OWN, status });
    const result = await m.startPod("qwen", {});
    assert.equal(result.found, true, status);
    assert.equal(result.state.podId, pod.id);
    assert.equal(rp.of("POST", "/pods").length, 0);
    await detach();
  }
});

test("all pages of the pod list are read (v2 pages, and ignores a name filter)", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  rp.pageSize = 2;
  for (let i = 0; i < 4; i++) rp.makePod({ name: `other ${i}`, status: "EXITED" });
  const pod = rp.makePod({ name: OWN }); // on the third page
  const { m, detach } = await manager({ time, runpod: rp });
  assert.equal(m.pods.get("qwen")?.podId, pod.id);
  assert.deepEqual(
    rp.of("GET", "/pods").slice(0, 3).map((call) => call.query.cursor ?? null),
    [null, "c2", "c4"],
  );
  assert.equal((await m.startPod("qwen", {})).already, true);
  assert.equal(rp.of("POST", "/pods").length, 0);
  await detach();
});

test("a stopped pod of this computer is resumed even when the plugin lost track of it (the latest one)", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const at = (minutesAgo) => new Date(time.now - minutesAgo * MIN).toISOString();
  const older = rp.makePod({ name: OWN, status: "EXITED", startedAt: at(120) });
  const pod = rp.makePod({ name: OWN, status: "EXITED", startedAt: at(60) });
  const result = await m.startPod("qwen", {});
  assert.equal(result.resumed, true);
  assert.equal(result.state.podId, pod.id);
  assert.equal(rp.actions(older.id, "start"), 0);
  assert.equal(rp.of("POST", "/pods").length, 0);
  await detach();
});

test("pods rented from another computer are never used, stopped or deleted automatically", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time, config: runpodConfig({ idleAction: "terminate" }) });
  const theirs = rp.makePod({ name: THEIRS });
  const stoppedTheirs = rp.makePod({ name: THEIRS, status: "EXITED" });
  const result = await m.startPod("qwen", {});
  assert.equal(result.created, true, "this computer rents its own pod");
  assert.equal(rp.actions(stoppedTheirs.id, "start"), 0);
  rp.health.set(result.state.podId, 200);
  for (let i = 0; i < 12; i++) {
    time.advance(10 * MIN); // discovery runs, and our own pod goes idle and is terminated
    await m.tick();
  }
  assert.equal(rp.of("DELETE", `/pods/${result.state.podId}`).length, 1);
  for (const pod of [theirs, stoppedTheirs]) {
    assert.equal(stops(rp, pod.id) + rp.of("DELETE", `/pods/${pod.id}`).length, 0);
  }
  assert.equal(logged(m, /Found a running|second/).length, 0);
  await detach();
});

test("when the rent answer is lost but the pod was created, it is watched and not rented twice", async () => {
  for (const failure of ["gateway timeout", "network"]) {
    const { m, rp, detach } = await manager();
    rp.override("POST", "/pods", ({ body, makePod, json }) => {
      makePod({ name: body.name });
      if (failure === "network") throw new TypeError("fetch failed");
      return json({ error: "upstream timeout" }, 504);
    });
    const result = await m.startPod("qwen", {});
    assert.equal(result.created, true, failure);
    assert.equal(m.pods.get("qwen").podId, [...rp.pods.keys()][0]);
    assert.equal((await m.startPod("qwen", {})).already, true);
    assert.equal(rp.of("POST", "/pods").length, 1);
    await detach();
  }
});

test("a refused rent is reported as is; a failed one is never retried", async () => {
  const { m, rp, detach } = await manager();
  rp.fail("POST", "/pods", 400, "There are no longer any instances available with the requested specifications");
  await assert.rejects(m.startPod("qwen", {}), /no longer any instances available/);
  rp.fail("POST", "/pods", 500, "internal error");
  await assert.rejects(m.startPod("qwen", {}), /create pod failed: 500/);
  assert.equal(rp.of("POST", "/pods").length, 2, "one request per start, never retried");
  assert.equal(m.pods.has("qwen"), false);
  await detach();
});

test("GPU types are tried in order; only 'can't place this one' moves on to the next", async () => {
  const gpus = ["NVIDIA L40S", "NVIDIA RTX A6000", "NVIDIA GeForce RTX 4090"];
  const config = runpodConfig({}, { pod: { templateId: "tpl123", gpu: { id: gpus, count: 1 } } });
  const tried = (rp) => rp.of("POST", "/pods").map((call) => call.body.gpu.id);

  const first = await manager({ config });
  first.rp.unavailable.add("NVIDIA L40S");
  const result = await first.m.startPod("qwen", {});
  assert.equal(result.created, true);
  assert.deepEqual(tried(first.rp), ["NVIDIA L40S", "NVIDIA RTX A6000"]);
  assert.equal(result.state.gpu, "NVIDIA RTX A6000");
  assert.equal(first.rp.pods.size, 1);
  await first.detach();

  const none = await manager({ config });
  for (const gpu of gpus) none.rp.unavailable.add(gpu);
  await assert.rejects(none.m.startPod("qwen", {}), (error) => {
    assert.match(error.message, /create pod failed: 400 no GPU type could be rented/);
    for (const gpu of gpus) assert.match(error.message, new RegExp(`${gpu}: There are no longer any instances available`));
    return true;
  });
  assert.deepEqual(tried(none.rp), gpus);
  assert.equal(none.m.pods.has("qwen"), false);
  await none.detach();

  for (const [status, message] of [[402, "insufficient balance"], [409, "usage tier limit"], [500, "internal"]]) {
    const stop = await manager({ config });
    stop.rp.fail("POST", "/pods", status, message);
    await assert.rejects(stop.m.startPod("qwen", {}), new RegExp(`create pod failed: ${status} ${message}`));
    assert.deepEqual(tried(stop.rp), ["NVIDIA L40S"], `${status}: no other GPU type is tried`);
    await stop.detach();
  }
});

test("a pod in ERROR is reported once, and auto-stop still applies", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  rp.pods.get(podId).status = "ERROR";
  for (let i = 0; i < 3; i++) {
    time.advance(61_000);
    await m.tick();
  }
  assert.equal(logged(m, /reports the qwen pod .* in ERROR/).length, 1);
  assert.equal(m.pods.get("qwen").status, "ready", "still watched (and billing)");
  time.advance(30 * MIN);
  await m.tick();
  time.advance(5 * MIN);
  await m.tick();
  assert.equal(stops(rp, podId), 1, "idle auto-stop applies");
  await detach();
});

test("API client: rate limits are retried after Retry-After for reads, never for renting", async () => {
  const waits = [];
  let calls = 0;
  const fetch = async (url, init) => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ title: "Too Many Requests", status: 429, detail: "slow down" }), {
        status: 429,
        headers: { "content-type": "application/problem+json", "retry-after": "3" },
      });
    }
    return Response.json({ pods: [], pagination: { hasNextPage: false, nextCursor: null } });
  };
  const api = new RunPodApi({ apiKey: API_KEY, fetch, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(await api.listPods(), []);
  assert.deepEqual(waits, [3000]);

  calls = 0;
  await assert.rejects(api.createPod({ name: "x" }), /create pod failed: 429 slow down/);
  assert.equal(calls, 1);
});

test("the template is read before renting; if that fails or it doesn't exist, nothing is rented", async () => {
  const { m, rp, detach } = await manager();
  rp.fail("GET", "/templates/tpl123", 500, "boom", 3);
  await assert.rejects(m.startPod("qwen", {}), /could not read template tpl123, so nothing was rented/);
  rp.templates.delete("tpl123");
  await assert.rejects(m.startPod("qwen", {}), /RunPod has no template tpl123/);
  assert.equal(rp.of("POST", "/pods").length, 0);
  await detach();
});

test("concurrent starts rent a single pod", async () => {
  const { m, rp, detach } = await manager();
  const [first, second] = await Promise.all([m.startPod("qwen", {}), m.startPod("qwen", {})]);
  assert.equal(rp.of("POST", "/pods").length, 1);
  assert.equal(first.created, true);
  assert.equal(second.already, true);
  await detach();
});

test("two opencode processes on one computer share the adopted pod and never rent a second", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const storage = fakeStorage();
  const first = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
  const second = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
  const manual = rp.makePod({ name: "created in the console" });
  await first.m.adoptPod(manual.id, "qwen");

  const result = await second.m.startPod("qwen", {});
  assert.equal(result.found, true);
  assert.equal(result.state.podId, manual.id);
  assert.equal(result.state.adopted, true);
  assert.equal(rp.of("POST", "/pods").length, 0);

  // A newer pod named for this computer shows up (e.g. rented by hand): the recorded pod stays the managed one.
  const newer = rp.makePod({ name: OWN, startedAt: new Date(time.now + MIN).toISOString() });
  await first.detach();
  const restarted = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
  assert.equal(restarted.m.pods.get("qwen").podId, manual.id);
  assert.equal(restarted.m.pods.get("qwen").adopted, true);
  assert.equal(logged(restarted.m, new RegExp(`second .*${newer.id}`)).length, 1, "the other one is reported as a duplicate");
  await second.detach();
  await restarted.detach();
});

// --- idle auto-stop ------------------------------------------------------------------------

test("idle pods get a warning, then are stopped; use in between keeps them alive", async () => {
  const time = clock();
  const { m, rp, oc, detach } = await manager({ time });
  const podId = await readyPod(m, rp);

  time.advance(26 * MIN);
  await m.tick();
  assert.ok(m.pods.get("qwen").warnedAt, "warned 5 minutes before stopping");
  routeRequest(oc, "runpod"); // the pod gets used again
  await m.tick();
  assert.equal(m.pods.get("qwen").warnedAt, null, "warning withdrawn");

  time.advance(26 * MIN);
  await m.tick();
  time.advance(5 * MIN);
  await m.tick();
  assert.equal(stops(rp, podId), 1);
  assert.equal(m.pods.get("qwen").status, "stopped");
  await detach();
});

test("after a long sleep an idle pod still gets its warning before the stop", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  time.advance(3 * 60 * MIN); // e.g. the computer was asleep
  await m.tick();
  assert.ok(m.pods.get("qwen").warnedAt);
  time.advance(4 * MIN);
  await m.tick();
  assert.equal(stops(rp, podId), 0, "the warning's 5 minutes are honoured");
  time.advance(MIN);
  await m.tick();
  assert.equal(stops(rp, podId), 1);
  await detach();
});

test("restarts and hot reloads don't reset the idle clock", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const storage = fakeStorage();
  let current = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
  const podId = await readyPod(current.m, rp);
  routeRequest(current.oc, "runpod"); // last use
  const idleSince = time.now;
  while (stops(rp, podId) === 0 && time.now - idleSince < 3 * 60 * MIN) {
    time.advance(MIN);
    await current.m.tick();
    if ((time.now - idleSince) % (20 * MIN) === 0) {
      await current.detach(); // restart every 20 minutes
      current = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
    }
  }
  assert.equal(stops(rp, podId), 1);
  assert.ok(time.now - idleSince <= 31 * MIN, `stopped after ${(time.now - idleSince) / MIN} min idle`);
  await current.detach();
});

test("a session still running on the pod keeps it alive, even during long tool calls", async () => {
  const time = clock();
  const { m, rp, oc, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  oc.bus.emit(event("session.step.started", { sessionID: "ses_busy", assistantMessageID: "msg_1", model: { providerID: "runpod", id: "qwen-27b" } }));
  await waitFor(() => m.pods.get("qwen").busy.size === 1);
  for (let i = 0; i < 12; i++) {
    time.advance(10 * MIN); // two hours without a model step (a long build/test run)
    await m.tick();
  }
  assert.equal(stops(rp, podId), 0);
  oc.bus.emit(event("session.execution.succeeded", { sessionID: "ses_busy" }));
  await waitFor(() => m.pods.get("qwen").busy.size === 0);
  time.advance(31 * MIN);
  await m.tick();
  time.advance(6 * MIN);
  await m.tick();
  assert.equal(stops(rp, podId), 1);
  await detach();
});

test("idle_action terminate deletes the pod instead", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time, config: runpodConfig({ idleAction: "terminate", idleStopMinutes: 10 }) });
  const podId = await readyPod(m, rp);
  time.advance(6 * MIN);
  await m.tick();
  time.advance(5 * MIN);
  await m.tick();
  assert.equal(rp.of("DELETE", `/pods/${podId}`).length, 1);
  await detach();
});

test("adopted pods are only ever stopped automatically, never terminated (even one named for this computer)", async () => {
  for (const name of ["created in the console", OWN]) {
    const time = clock();
    const { m, rp, detach } = await manager({ time, config: runpodConfig({ idleAction: "terminate", idleStopMinutes: 10 }) });
    const manual = rp.makePod({ name });
    rp.health.set(manual.id, 200);
    await m.adoptPod(manual.id, "qwen");
    await m.tick();
    time.advance(6 * MIN);
    await m.tick();
    time.advance(5 * MIN);
    await m.tick();
    assert.equal(rp.of("DELETE", `/pods/${manual.id}`).length, 0, name);
    assert.equal(stops(rp, manual.id), 1, name);
    await detach();
  }
});

test("a failing automatic stop is retried with backoff and reported once", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  time.advance(26 * MIN);
  await m.tick();
  time.advance(5 * MIN);
  const heal = rp.override("POST", `/pods/${podId}/action:stop`, ({ json }) => json({ error: "internal" }, 500));
  await m.tick();
  assert.equal(stops(rp, podId), 2, "one request and its retry");
  for (let i = 0; i < 5; i++) {
    time.advance(10_000);
    await m.tick();
  }
  assert.equal(stops(rp, podId), 2, "not hammered every 10 seconds");
  time.advance(20_000);
  await m.tick();
  assert.equal(stops(rp, podId), 4, "retried after a minute");
  assert.equal(logged(m, /Could not stop/).length, 1, "the same error is reported once");
  heal();
  time.advance(2 * MIN + 1);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "stopped");
  await detach();
});

/** Holds RunPod's answer to stopping `podId` until `release()`. */
function gateStop(rp, podId) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  rp.override("POST", `/pods/${podId}/action:stop`, async ({ pods, json }) => {
    await gate;
    pods.get(podId).status = "EXITED";
    return json(null);
  });
  return () => release();
}

test("periodic checks never interleave with a pod operation", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  time.advance(26 * MIN);
  await m.tick();
  time.advance(5 * MIN); // the automatic stop is due
  const release = gateStop(rp, podId);
  const manual = m.stopPod("qwen");
  await waitFor(() => stops(rp, podId) === 1);
  await m.tick();
  release();
  await manual;
  assert.equal(stops(rp, podId), 1);
  assert.equal(m.pods.get("qwen").status, "stopped");
  await detach();
});

test("Keep running pressed while an automatic stop is under way waits for it and says so", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  time.advance(26 * MIN);
  await m.tick();
  time.advance(5 * MIN);
  const release = gateStop(rp, podId);
  const ticking = m.tick();
  await waitFor(() => stops(rp, podId) === 1);
  const keep = m.keepAlive(m.profileFor("qwen"));
  release();
  await ticking;
  assert.equal(await keep, false, "not 'keeping it running' for a pod that was just stopped");
  assert.equal(m.pods.get("qwen").status, "stopped");
  await detach();
});

// --- model server never comes up -----------------------------------------------------------------

test("a pod whose model server never answers is stopped after a warning", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const { state } = await m.startPod("qwen", {});
  time.advance(21 * MIN);
  await m.tick();
  assert.equal(m.pods.get("qwen").timeoutNotified, true);
  assert.equal(logged(m, /still not answering after 21 min.*in 29m, I will stop it/).length, 1, "30 min after the ready timeout");
  time.advance(28 * MIN);
  await m.tick();
  assert.equal(stops(rp, state.podId), 0);
  time.advance(MIN);
  await m.tick();
  assert.equal(stops(rp, state.podId), 1);
  assert.equal(m.pods.get("qwen").status, "stopped");
  assert.equal(logged(m, /model server never answered/).length, 1);
  await detach();
});

test("restarts don't reset the clock of a pod whose model server never answers", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const storage = fakeStorage();
  let current = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
  const { state } = await current.m.startPod("qwen", {});
  const started = time.now;
  while (stops(rp, state.podId) === 0 && time.now - started < 3 * 60 * MIN) {
    time.advance(MIN);
    await current.m.tick();
    if ((time.now - started) % (15 * MIN) === 0) {
      await current.detach(); // restart every 15 minutes
      current = await manager({ time, runpod: rp, opencode: fakeOpencode({ storage }) });
    }
  }
  assert.equal(stops(rp, state.podId), 1);
  assert.ok(time.now - started <= 56 * MIN, `stopped ${(time.now - started) / MIN} min after starting`);
  await current.detach();
});

test("keep waiting postpones the stop of a slow pod; without auto-stop it only reminds", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const { state } = await m.startPod("qwen", {});
  time.advance(21 * MIN); // warned; the stop would come 30 minutes later
  await m.tick();
  time.advance(19 * MIN);
  assert.equal(await m.keepWaiting(m.profileFor("qwen")), true);
  time.advance(12 * MIN); // past the original stop time
  await m.tick();
  assert.equal(stops(rp, state.podId), 0, "no stop at the old time");
  assert.equal(m.pods.get("qwen").timeoutNotified, false, "and no new warning within the 30 minutes");
  time.advance(18 * MIN + 1);
  await m.tick();
  assert.equal(m.pods.get("qwen").timeoutNotified, true, "then it warns again");
  assert.match(logged(m, /still not answering/).at(-1).message, /in 30m, I will stop it/, "with the full stop delay again");
  await detach();

  const off = await manager({ time: clock(), config: runpodConfig({ idleStopMinutes: 0 }) });
  const pod = (await off.m.startPod("qwen", {})).state.podId;
  for (let i = 0; i < 18; i++) {
    off.time.advance(10 * MIN); // three hours
    await off.m.tick();
  }
  assert.equal(stops(off.rp, pod), 0);
  assert.equal(logged(off.m, /Auto-stop is off/).length, 1);
  assert.ok(logged(off.m, /still billing/).length >= 2, "hourly reminders");
  await off.detach();
});

// --- pods changed outside opencode ------------------------------------------------------------------

test("a stopped pod resumed in the RunPod console is watched again", async () => {
  const time = clock();
  const { m, rp, oc, detach } = await manager({ time });
  const podId = await readyPod(m, rp);
  await m.stopPod("qwen");
  rp.pods.get(podId).status = "RUNNING";
  time.advance(4 * MIN);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "stopped", "checked every 5 minutes");
  time.advance(MIN + 1);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "starting");
  assert.equal(routeRequest(oc, "runpod").baseURL, `https://${podId}-8000.proxy.runpod.net/v1`);
  assert.equal(logged(m, /was started outside opencode/).length, 1);
  await m.tick();
  assert.equal(m.pods.get("qwen").status, "ready", "and auto-stop applies again");
  await detach();
});

test("a pod of this computer that isn't watched (another process, lost answer) is found and watched", async () => {
  const time = clock();
  const { m, rp, detach } = await manager({ time });
  const pod = rp.makePod({ name: OWN });
  rp.makePod({ name: THEIRS });
  time.advance(10 * MIN);
  await m.tick();
  assert.equal(m.pods.get("qwen")?.podId, pod.id);
  assert.equal(logged(m, /Found a running/).length, 1);
  await detach();
});

// --- adopting and terminating by id -----------------------------------------------------------------

test("a pod belongs to one profile only", async () => {
  const config = runpodConfig();
  config.runpod.profiles.push(profile({ name: "llama", providerId: "runpod2" }));
  const { m, rp, detach } = await manager({ config });
  const { state } = await m.startPod("qwen", {});
  await assert.rejects(m.adoptPod(state.podId, "llama"), /already managed by qwen/);
  const named = rp.makePod({ name: OWN, status: "EXITED" });
  await assert.rejects(m.adoptPod(named.id, "llama"), /is qwen's pod/);
  assert.equal((await m.startPod("llama", {})).created, true, "llama rents its own pod");
  assert.equal(m.pods.get("qwen").podId, state.podId);
  await detach();
});

test("terminating by id deletes exactly that pod, even after the profile moved on", async () => {
  const { m, rp, detach } = await manager();
  const old = (await m.startPod("qwen", {})).state.podId;
  await m.stopPod("qwen");
  const fresh = (await m.startPod("qwen", {}, { rentNew: true })).state.podId;
  const result = await m.terminateById(old);
  assert.equal(result.terminated, true);
  assert.equal(rp.of("DELETE", `/pods/${old}`).length, 1);
  assert.equal(rp.of("DELETE", `/pods/${fresh}`).length, 0);
  assert.equal(m.pods.get("qwen").podId, fresh);
  assert.equal((await m.terminateById(old)).gone, true);

  await m.stopById(fresh);
  assert.equal(m.pods.get("qwen").status, "stopped", "a managed pod stopped by id keeps its state right");
  await detach();
});

// --- opencode commands -----------------------------------------------------------------------------

test("/pod-start in opencode: failures reach opencode, --new rents a fresh pod, ready pods switch the session", async () => {
  const { m, rp, oc, detach } = await manager();
  const start = oc.registered.commands.find((command) => command.name === "pod-start");
  rp.fail("POST", "/pods", 400, "no GPU available");
  await assert.rejects(start.execute({ sessionID: "ses_1", prompt: { text: "" } }), /no GPU available/);

  await start.execute({ sessionID: "ses_1", prompt: { text: "" } });
  const first = m.pods.get("qwen").podId;
  await m.stopPod("qwen");
  rp.fail("POST", `/pods/${first}/action:start`, 400, "not enough free GPUs");
  await assert.rejects(start.execute({ sessionID: "ses_1", prompt: { text: "qwen" } }), /--new/);
  await start.execute({ sessionID: "ses_1", prompt: { text: "qwen --new" } });
  const second = m.pods.get("qwen").podId;
  assert.notEqual(second, first);

  rp.health.set(second, 200);
  await m.tick();
  await start.execute({ sessionID: "ses_2", prompt: { text: "" } });
  assert.ok(oc.calls.some(([name, input]) => name === "switchModel" && input.sessionID === "ses_2"));
  await detach();
});

test("error hint: a failed run on the RunPod provider without a pod explains why", async () => {
  const { m, oc, detach } = await manager();
  oc.bus.emit(event("session.step.started", { sessionID: "ses_x", assistantMessageID: "msg_1", model: { providerID: "runpod", id: "qwen-27b" } }));
  await waitFor(() => m.sessionProfile.has("ses_x"));
  assert.match(m.errorHint("ses_x"), /No RunPod pod is running for qwen/);
  assert.equal(m.errorHint("ses_other"), null);
  await detach();
});

// --- Telegram ----------------------------------------------------------------------------

async function withTelegram(time = clock(), { runpod, answerWithinMs } = {}) {
  const telegram = fakeTelegram();
  const opencode = fakeOpencode();
  const bridge = await setup({ telegram, opencode });
  const rp = runpod ?? fakeRunPod(time);
  const { m, detach } = await manager({ time, runpod: rp, hub: bridge.hub, opencode });
  registerRunPodTelegram(bridge.hub, m, { answerWithinMs });
  return {
    m,
    rp,
    time,
    telegram,
    opencode,
    hub: bridge.hub,
    async close() {
      await detach();
      await bridge.detach();
    },
  };
}

function buttons(message) {
  return message.reply_markup.inline_keyboard.flat();
}

test("/pod_start from a session topic reports progress and offers to switch the session", async () => {
  const t = await withTelegram();
  t.opencode.storage.map.set("tg:topic:ses_chat", { threadId: 777, name: "demo — x", archived: false, createdAt: 1 });
  t.opencode.storage.map.set("tg:thread:777", "ses_chat");
  t.opencode.storage.map.set("tg:session:ses_chat", { title: "x", directory: DIR, parentID: null });
  t.telegram.push(textMessage("/pod_start", { threadId: 777 }));
  const progress = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("is starting")));
  assert.equal(progress.message_thread_id, 777);
  const podId = t.m.pods.get("qwen").podId;
  t.rp.health.set(podId, 200);
  await t.m.tick();
  const ready = await waitFor(() => t.telegram.of("editMessageText").find((p) => p.text.includes("is ready")));
  const use = buttons(ready).find((b) => b.text.includes("Use in this session"));
  t.telegram.push(buttonPress(use.callback_data, { threadId: 777 }));
  await waitFor(() => t.opencode.calls.find(([name]) => name === "switchModel"));
  assert.deepEqual(t.opencode.calls.find(([name]) => name === "switchModel")[1], {
    sessionID: "ses_chat",
    model: { providerID: "runpod", id: "qwen-27b" },
  });
  await t.close();
});

test("/pod_start asks before renting a new pod when the stopped one cannot be resumed", async () => {
  const t = await withTelegram();
  const { state } = await t.m.startPod("qwen", {});
  await t.m.stopPod("qwen");
  t.rp.fail("POST", `/pods/${state.podId}/action:start`, 400, "There are not enough free GPUs on the host machine");
  t.telegram.push(textMessage("/pod_start"));
  const ask = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("Could not resume")));
  assert.match(ask.text, /not enough free GPUs/);
  assert.equal(t.rp.of("POST", "/pods").length, 1);
  assert.ok(buttons(ask).some((b) => b.text.includes("Terminate the stopped pod")));
  t.telegram.push(buttonPress(buttons(ask).find((b) => b.text.includes("Rent a new pod")).callback_data));
  await waitFor(() => t.rp.of("POST", "/pods").length === 2);
  await t.close();
});

test("a slow pod operation doesn't hold up Telegram", async () => {
  const t = await withTelegram(clock(), { answerWithinMs: 20 });
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  t.rp.override("POST", "/pods", async ({ body, makePod, json }) => {
    await gate;
    return json(makePod({ name: body.name }), 201);
  });
  t.telegram.push(textMessage("/pod_start"));
  await waitFor(() => t.rp.of("POST", "/pods").length === 1);
  t.telegram.push(textMessage("/pods"));
  await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("🖥 <b>RunPod</b>")), { message: "/pods answered meanwhile" });
  release();
  await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("is starting")));
  await t.close();
});

test("a slow model server: the warning offers to keep waiting", async () => {
  const time = clock();
  const t = await withTelegram(time);
  await t.m.startPod("qwen", {});
  time.advance(21 * MIN);
  await t.m.tick();
  const warning = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("still not answering")));
  assert.match(warning.text, /I will stop it/);
  t.telegram.push(buttonPress(buttons(warning).find((b) => b.text.includes("Keep waiting")).callback_data));
  await waitFor(() => t.telegram.of("editMessageText").find((p) => p.text.includes("Waiting 30m more")));
  assert.equal(t.m.pods.get("qwen").giveUpAt, null);
  await t.close();
});

test("/pod_terminate asks for confirmation before deleting", async () => {
  const t = await withTelegram();
  const { state } = await t.m.startPod("qwen", {});
  t.telegram.push(textMessage("/pod_terminate"));
  const confirm = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("Terminate the")));
  assert.equal(t.rp.of("DELETE", `/pods/${state.podId}`).length, 0, "nothing deleted before confirming");
  t.telegram.push(buttonPress(buttons(confirm)[0].callback_data, { messageId: 500 }));
  await waitFor(() => t.rp.of("DELETE", `/pods/${state.podId}`).length === 1);
  await waitFor(() => t.telegram.of("editMessageText").find((p) => p.text.includes("Terminated")));
  await t.close();
});

test("/pod_terminate waits until the pods are loaded instead of answering 'no pod'", async () => {
  const time = clock();
  const rp = fakeRunPod(time);
  const pod = rp.makePod({ name: OWN });
  rp.fail("GET", "/pods", 503, "unavailable", 3); // the startup load fails
  const t = await withTelegram(time, { runpod: rp });
  assert.equal(t.m.reconciled, false);
  t.telegram.push(textMessage("/pod_terminate"));
  const confirm = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("Terminate the")));
  assert.match(confirm.text, new RegExp(pod.id));
  assert.equal(t.telegram.of("sendMessage").filter((p) => p.text.includes("has no pod")).length, 0);
  await t.close();
});

test("an old terminate confirmation never deletes a newer pod of the profile", async () => {
  const t = await withTelegram();
  const first = (await t.m.startPod("qwen", {})).state.podId;
  t.telegram.push(textMessage("/pod_terminate"));
  const confirm = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("Terminate the")));
  await t.m.terminatePod("qwen"); // e.g. terminated from another message meanwhile
  const second = (await t.m.startPod("qwen", {})).state.podId;
  t.telegram.push(buttonPress(buttons(confirm)[0].callback_data, { messageId: 500 }));
  await waitFor(() => t.telegram.of("editMessageText").find((p) => p.text.includes("no longer exists")));
  assert.equal(t.rp.of("DELETE", `/pods/${second}`).length, 0);
  assert.equal(t.rp.of("DELETE", `/pods/${first}`).length, 1);
  assert.equal(t.m.pods.get("qwen").podId, second);
  await t.close();
});

test("a duplicate pod of this computer is reported once, with stop and terminate buttons", async () => {
  const time = clock();
  const t = await withTelegram(time);
  const { state } = await t.m.startPod("qwen", {});
  const duplicate = t.rp.makePod({ name: OWN });
  time.advance(10 * MIN);
  await t.m.tick();
  const warning = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("A second")));
  assert.match(warning.text, new RegExp(duplicate.id));
  time.advance(10 * MIN);
  await t.m.tick();
  assert.equal(t.telegram.of("sendMessage").filter((p) => p.text.includes("A second")).length, 1);

  t.telegram.push(buttonPress(buttons(warning).find((b) => b.text.includes("Terminate it")).callback_data));
  const confirm = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes(`Terminate pod <code>${duplicate.id}`)));
  t.telegram.push(buttonPress(buttons(confirm)[0].callback_data, { messageId: 600 }));
  await waitFor(() => t.rp.of("DELETE", `/pods/${duplicate.id}`).length === 1);
  assert.equal(t.rp.of("DELETE", `/pods/${state.podId}`).length, 0);
  assert.equal(t.m.pods.get("qwen").podId, state.podId);
  await t.close();
});

test("/pods lists profiles and unmanaged pods with a stop button", async () => {
  const t = await withTelegram();
  const other = t.rp.makePod({ name: "manual llama" });
  t.telegram.push(textMessage("/pods"));
  const list = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("RunPod")));
  assert.match(list.text, /qwen/);
  assert.match(list.text, new RegExp(other.id));
  assert.match(list.text, new RegExp(`opencode-&lt;profile&gt;-${OWNER}`));
  const stop = buttons(list).find((b) => b.text === `⏹ Stop ${other.id}`);
  t.telegram.push(buttonPress(stop.callback_data));
  await waitFor(() => stops(t.rp, other.id) === 1);
  await t.close();
});

test("/pod_use adopts an existing pod, which then gets routing and auto-stop", async () => {
  const t = await withTelegram();
  const manual = t.rp.makePod({ name: "created in the console" });
  t.telegram.push(textMessage(`/pod_use ${manual.id} qwen`));
  const reply = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("now manages pod")));
  assert.match(reply.text, /stopped after 30 min without use\./);
  assert.equal(t.m.pods.get("qwen").podId, manual.id);
  assert.equal(t.m.pods.get("qwen").adopted, true);
  await t.close();
});

test("failed runs on the RunPod provider include a hint", async () => {
  const t = await withTelegram();
  t.opencode.bus.emit(event("session.step.started", { sessionID: "ses_fail", assistantMessageID: "m1", model: { providerID: "runpod", id: "qwen-27b" } }));
  await waitFor(() => t.m.sessionProfile.has("ses_fail"));
  t.opencode.bus.emit(event("session.execution.failed", { sessionID: "ses_fail", error: { type: "api", message: "fetch failed" } }));
  const failed = await waitFor(() => t.telegram.of("sendMessage").find((p) => p.text.includes("fetch failed")));
  assert.match(failed.text, /💡 No RunPod pod is running for qwen/);
  await t.close();
});
