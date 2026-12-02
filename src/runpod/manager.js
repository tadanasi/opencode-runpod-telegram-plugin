import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { consumeEvents, createSeenSet, normalizeDirectory, sleep } from "../shared/events.js";
import { describeError } from "../shared/log.js";
import { CODE_VERSION } from "../shared/version.js";
import { escapeHtml, htmlToPlain } from "../telegram/format.js";
import { RunPodApi, RunPodError, assertPodId, isGone, isStopped, isUp, probe, proxyUrl } from "./api.js";

const MANAGER_KEY = Symbol.for("opencode-js-plugin/runpod-manager");
const SEEN_KEY = Symbol.for("opencode-js-plugin/runpod-seen-events");
const RECORD_KEY = "runpod:pod:";
const ACTIVITY_KEY = "runpod:activity:";

const TICK_MS = 10_000;
const RUNNING_CHECK_MS = 60_000; // status refresh of a running pod
const STARTING_CHECK_MS = 30_000;
const STOPPED_CHECK_MS = 5 * 60_000; // notices a stopped pod resumed from the console
const DISCOVERY_MS = 10 * 60_000; // looks for this computer's pods started by another process
const RECONCILE_RETRY_MS = 60_000;
const PROGRESS_EDIT_MS = 30_000;
const WARN_LEAD_MS = 5 * 60_000;
const TRACK_GRACE_MS = 5 * 60_000; // a pod found after a restart gets this long before a "not ready" warning
const KEEP_ALIVE_MS = 60 * 60_000;
const KEEP_WAITING_MS = 30 * 60_000;
const SHARED_ACTIVITY_MS = 30_000;
const REMIND_MS = 60 * 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** A session that has not started a model step for this long no longer counts as busy. */
const BUSY_MAX_MS = 3 * 60 * 60_000;

/** Pod states that bill GPU time and receive model requests. */
export const ACTIVE = new Set(["starting", "ready"]);

const EVENTS = new Set([
  "session.step.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

/** Errors meant for the user (shown as-is, not logged as failures). */
export class UserError extends Error {}

export function getRunPodManager() {
  const manager = globalThis[MANAGER_KEY];
  return manager && !manager.stopped ? manager : null;
}

/**
 * Short id of this computer and user account. It is part of the names of the pods
 * rented from here, so opencode on another computer (with its own idle clock) never
 * mistakes them for its own, and vice versa.
 */
export function computerId() {
  let home = "";
  try {
    home = os.homedir();
  } catch {
    // No home directory: the host name alone still tells computers apart.
  }
  return createHash("sha256").update(`${os.hostname()}\n${home}`).digest("hex").slice(0, 8);
}

/** Pods the plugin rents are named after their profile and computer, so they can always be found again. */
export function podName(profile, owner) {
  return `opencode-${profile.name}-${owner}`;
}

/**
 * Attaches one plugin instance (one per project) to the process-wide RunPod manager.
 * `telegram` returns the Telegram hub when the bridge runs (for notifications and buttons).
 */
export async function attachRunPod(ctx, config, log, { telegram } = {}) {
  let manager = globalThis[MANAGER_KEY];
  if (manager && !manager.stopped && manager.codeVersion !== CODE_VERSION) {
    log.info("plugin code changed; starting a new RunPod manager");
    manager = null;
  }
  if (!manager || manager.stopped) {
    manager = new RunPodManager(config, log, { telegram });
    manager.codeVersion = CODE_VERSION;
    globalThis[MANAGER_KEY] = manager;
  }
  return manager.attach(ctx);
}

/**
 * Starts, stops and watches RunPod pods, and points opencode at them.
 *
 * Pointing: a `model.request` hook replaces the base URL of every request made with a
 * profile's opencode provider by the URL of that profile's pod (RunPod's proxy URL
 * changes with every new pod). Without a managed pod, requests are left untouched.
 *
 * Money rules:
 *   - RunPod is the source of truth: before renting, the profile's pods are looked up
 *     (by name, and the pod recorded in opencode's storage), so a lost response, a
 *     restart or a second opencode process on this computer never leads to two pods.
 *   - Renting is never retried, and a failed resume never silently rents a second GPU.
 *   - Idle pods stop after `idle_stop_minutes` (warning first); so do pods whose model
 *     server never comes up. A session still running on a pod keeps it alive. The
 *     clocks start at the pod's own start time, so restarts don't reset them.
 *   - Only pods the plugin rented from this computer (named opencode-<profile>-<id>) or
 *     that were adopted with /pod_use are ever managed; adopted pods are stopped, never
 *     deleted, automatically.
 */
export class RunPodManager {
  constructor(config, log, deps = {}) {
    this.config = config.runpod;
    this.log = log;
    this.now = deps.now ?? Date.now;
    this.fetch = deps.fetch ?? ((...args) => globalThis.fetch(...args));
    this.sleep = deps.sleep ?? sleep;
    this.api = deps.api ?? new RunPodApi({ apiKey: this.config.apiKey, fetch: this.fetch, sleep: this.sleep });
    this.telegram = deps.telegram ?? (() => null);
    this.owner = deps.owner ?? computerId();
    this.profiles = new Map(this.config.profiles.map((profile) => [profile.name, profile]));
    this.byProvider = new Map(this.config.profiles.map((profile) => [profile.providerId, profile]));
    this.pods = new Map(); // profile name -> state
    this.sessionProfile = new Map(); // session id -> profile it last used (for error hints)
    this.instancesById = new Map();
    this.locks = new Map();
    this.sharedActivityAt = new Map();
    this.discoveredAt = new Map();
    this.duplicateWarned = new Set();
    this.firstSighting = createSeenSet(SEEN_KEY);
    this.timers = [];
    this.started = false;
    this.stopped = false;
    this.ticking = false;
    this.ready = Promise.resolve();
    this.reconciled = false;
    this.reconciling = null;
    this.reconcileFailures = 0;
    this.nextReconcileAt = 0;
    this.apiError = null;

    log.addSecret(this.config.apiKey);
    for (const profile of this.profiles.values()) if (profile.serverApiKey) log.addSecret(profile.serverApiKey);
  }

  get readyTimeoutMs() {
    return this.config.readyTimeoutMinutes * 60_000;
  }

  /** Name of the pods this computer rents for the profile. */
  nameFor(profile) {
    return podName(profile, this.owner);
  }

  // --- lifecycle ------------------------------------------------------------------

  async attach(ctx) {
    const instance = {
      id: randomUUID(),
      ctx,
      directory: String(ctx.location?.directory ?? ""),
      controller: new AbortController(),
    };
    this.instancesById.set(instance.id, instance);
    if (!this.started) this.start();

    for (const profile of this.profiles.values()) {
      try {
        await ctx.session.hook("model.request", (event) => this.route(event), { providerID: profile.providerId });
      } catch (error) {
        this.log.warn("RunPod: could not install the request routing hook", { profile: profile.name, error: describeError(error) });
      }
    }
    try {
      await ctx.command.transform((editor) => {
        editor.add({
          name: "pod-start",
          description: "RunPod: start or resume the pod ([profile] [--new])",
          execute: (input) => this.fromOpencode("start", input),
        });
        editor.add({
          name: "pod-stop",
          description: "RunPod: stop the pod, keeping its disk ([profile])",
          execute: (input) => this.fromOpencode("stop", input),
        });
      });
    } catch (error) {
      this.log.warn("RunPod: could not register /pod-start and /pod-stop", { error: describeError(error) });
    }
    consumeEvents({
      ctx,
      signal: instance.controller.signal,
      onEvent: (event) => this.onEvent(event),
      log: this.log,
      sleep: this.sleep,
      isStopped: () => this.stopped,
    });
    return () => this.detach(instance.id);
  }

  async detach(instanceID) {
    const instance = this.instancesById.get(instanceID);
    if (!instance) return;
    instance.controller.abort();
    if (this.instancesById.size === 1) this.stop();
    this.instancesById.delete(instanceID);
  }

  start() {
    this.started = true;
    this.ready = this.ensureReconciled().catch(() => {});
    const timer = setInterval(() => {
      this.tick().catch((error) => this.log.error("RunPod: periodic check failed", { error: describeError(error) }));
    }, TICK_MS);
    timer.unref?.();
    this.timers.push(timer);
  }

  /** Pods keep running when opencode stops; only the watching stops. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    if (globalThis[MANAGER_KEY] === this) delete globalThis[MANAGER_KEY];
  }

  anyInstance() {
    return this.instancesById.values().next().value ?? null;
  }

  hasInstanceFor(directory) {
    const wanted = normalizeDirectory(directory);
    for (const instance of this.instancesById.values()) {
      if (normalizeDirectory(instance.directory) === wanted) return true;
    }
    return false;
  }

  profileFor(name) {
    const profile = this.profiles.get(name ?? this.config.defaultProfile);
    if (!profile) {
      const known = [...this.profiles.keys()].join(", ");
      throw new UserError(`Unknown RunPod profile "${name}". Profiles: ${known}`);
    }
    return profile;
  }

  /** Name of the profile managing this pod, if any. */
  profileNameForPod(podId) {
    for (const [name, state] of this.pods) if (state.podId === podId) return name;
    return null;
  }

  /**
   * One pod operation per profile at a time. Later ones wait for their turn and then
   * see the new state, so a double click answers "already running" instead of renting twice.
   */
  exclusive(name, task) {
    const previous = this.locks.get(name) ?? Promise.resolve();
    // Released before the caller continues, so a check right after an operation runs.
    const run = previous
      .then(() => task())
      .finally(() => {
        if (this.locks.get(name) === settled) this.locks.delete(name);
      });
    const settled = run.catch(() => {});
    this.locks.set(name, settled);
    return run;
  }

  /** Periodic checks skip a profile while an operation holds it. */
  tryExclusive(name, task) {
    return this.locks.has(name) ? Promise.resolve() : this.exclusive(name, task);
  }

  // --- storage ----------------------------------------------------------------------

  kv() {
    const storage = this.anyInstance()?.ctx.storage;
    if (!storage) throw new Error("no opencode storage available");
    return storage;
  }

  /**
   * The pod recorded for the profile in opencode's storage, which every opencode
   * process on this computer shares (one key per profile, so processes don't
   * overwrite each other's other profiles).
   */
  async readRecord(profile) {
    try {
      const value = await this.kv().get(RECORD_KEY + profile.name);
      return typeof value?.podId === "string" ? { podId: value.podId, adopted: value.adopted === true } : null;
    } catch {
      return null;
    }
  }

  async persist(profile) {
    const state = this.pods.get(profile.name);
    try {
      if (state) await this.kv().set(RECORD_KEY + profile.name, { podId: state.podId, adopted: state.adopted === true });
      else await this.kv().remove(RECORD_KEY + profile.name);
    } catch (error) {
      this.log.warn("RunPod: could not save pod state", { error: describeError(error) });
    }
  }

  /**
   * Loads each profile's pod from RunPod (the recorded pod, or one named for this
   * computer). Until this succeeds nothing is rented or stopped, and it is retried: a
   * pod from before a restart must not go unwatched because RunPod was briefly unreachable.
   */
  ensureReconciled() {
    if (this.reconciled) return Promise.resolve();
    this.reconciling ??= this.reconcile()
      .catch((error) => {
        this.reconcileFailed(error);
        throw error;
      })
      .finally(() => {
        this.reconciling = null;
      });
    return this.reconciling;
  }

  async reconcile() {
    const pods = await this.api.listPods();
    for (const profile of this.profiles.values()) {
      const record = await this.readRecord(profile);
      const name = this.nameFor(profile);
      const candidates = pods.filter(
        (pod) => pod?.id && !isGone(pod) && (pod.id === record?.podId || pod.name === name),
      );
      const recorded = candidates.find((pod) => pod.id === record?.podId);
      // The recorded pod while it runs; otherwise a running pod before a stopped one.
      const pod =
        (isUp(recorded) ? recorded : null) ??
        pickPod(candidates.filter(isUp)) ??
        recorded ??
        pickPod(candidates);
      if (pod) {
        this.track(profile, pod, { adopted: record?.adopted === true && record.podId === pod.id, quiet: true });
        await this.persist(profile);
      }
      this.discoveredAt.set(profile.name, this.now());
      this.warnDuplicates(profile, candidates.filter((other) => other !== pod && isUp(other)));
    }
    this.reconciled = true;
    this.reconcileFailures = 0;
    this.apiError = null;
    this.log.info("RunPod: pods loaded", { pods: this.pods.size, computer: this.owner });
  }

  reconcileFailed(error) {
    this.reconcileFailures += 1;
    this.nextReconcileAt = this.now() + Math.min(RECONCILE_RETRY_MS * this.reconcileFailures, 10 * 60_000);
    this.apiError = describeError(error);
    this.log.error("RunPod: could not load pods from RunPod", { error: this.apiError, attempt: this.reconcileFailures });
    if (this.reconcileFailures === 3) {
      void this.send(
        `⚠️ RunPod is not reachable (${escapeHtml(this.apiError)}). Pods that were running are not watched (no auto-stop) until it is; I keep retrying.`,
      );
    }
  }

  /**
   * Watching state for a pod. `startedAt` defaults to the pod's own start time, so a pod
   * found after a restart or hot reload keeps the time it has already been up (idle, or
   * without an answering model server) instead of getting fresh clocks.
   */
  stateFromPod(profile, pod, extra = {}) {
    const now = this.now();
    const startedAt = extra.startedAt ?? Math.min(Date.parse(pod.startedAt ?? "") || now, now);
    return {
      podId: assertPodId(pod.id),
      status: isStopped(pod) ? "stopped" : "starting",
      url: proxyUrl(pod.id, profile.port),
      costPerHr: podCost(pod),
      gpu: gpuLabel(pod),
      startedAt,
      readyAt: null,
      stoppedAt: null,
      readyBy: startedAt + this.readyTimeoutMs,
      deadline: Math.max(startedAt + this.readyTimeoutMs, now + TRACK_GRACE_MS),
      giveUpAt: null,
      timeoutNotified: false,
      remindedAt: 0,
      lastActivity: extra.quiet ? startedAt : now,
      busy: new Map(),
      warnedAt: null,
      stopAt: null,
      errorWarned: false,
      warning: null,
      keepUntil: 0,
      failure: null,
      checkedAt: now,
      probe: null,
      progress: null,
      progressAt: 0,
      origin: null,
      quiet: false,
      adopted: false,
      switched: false,
      ...extra,
    };
  }

  /** Makes `pod` the profile's current pod. */
  track(profile, pod, extra) {
    const state = this.stateFromPod(profile, pod, extra);
    this.pods.set(profile.name, state);
    return state;
  }

  /**
   * This computer's pods of the profile according to RunPod, not terminated: the ones
   * named for it, plus the pod recorded for it (adopted, or saved by another opencode
   * process here). All pods are listed and filtered here, so nothing depends on how
   * RunPod's own name filter matches.
   */
  async ownPods(profile) {
    const record = await this.readRecord(profile);
    const current = this.pods.get(profile.name);
    const known = new Set([record?.podId, current?.podId].filter(Boolean));
    const adopted = new Set();
    if (record?.adopted) adopted.add(record.podId);
    if (current?.adopted) adopted.add(current.podId);
    const name = this.nameFor(profile);
    const pods = (await this.api.listPods()).filter((pod) => {
      if (!pod?.id || isGone(pod) || (pod.name !== name && !known.has(pod.id))) return false;
      const owner = this.profileNameForPod(pod.id);
      return !owner || owner === profile.name;
    });
    return { pods, record, isAdopted: (podId) => adopted.has(podId) };
  }

  // --- pod operations -----------------------------------------------------------------

  /**
   * Makes the profile's pod run: an already running one is (re)used, a stopped one is
   * resumed (same URL, disk kept), otherwise a new one is rented. With `rentNew` a
   * stopped pod is left alone and a new one is rented.
   *
   * Returns { already | found | resumed | created } with the state, or { resumeFailed }
   * when a stopped pod could not be resumed: renting another GPU is then the user's decision.
   */
  startPod(name, origin = {}, { rentNew = false } = {}) {
    const profile = this.profileFor(name);
    return this.exclusive(profile.name, async () => {
      await this.ensureReconciled();
      const current = this.pods.get(profile.name);
      if (current && ACTIVE.has(current.status)) return { profile, state: current, already: true };

      const own = await this.ownPods(profile);
      const running = pickPod(own.pods.filter(isUp));
      if (running) {
        // Started outside this process (console, another opencode process) or by a lost request.
        const state = this.track(profile, running, { origin, adopted: own.isAdopted(running.id) });
        await this.persist(profile);
        this.log.info("RunPod: found the profile's pod already running", { profile: profile.name, podId: running.id });
        await this.showProgress(profile, state, true);
        return { profile, state, found: true };
      }
      if (!rentNew) {
        const stopped =
          own.pods.find((pod) => pod.id === current?.podId) ?? own.pods.find((pod) => pod.id === own.record?.podId) ?? pickPod(own.pods);
        if (stopped) return this.resume(profile, stopped, origin, own.isAdopted(stopped.id));
      }
      return this.rent(profile, origin);
    });
  }

  async resume(profile, pod, origin, adopted) {
    try {
      await this.api.startPod(pod.id);
    } catch (error) {
      // An error response does not prove the start failed (it may have been lost on the
      // way back), so ask RunPod. Renting a replacement is left to the user either way.
      const after = await this.api.getPod(pod.id).catch(() => undefined);
      if (!isUp(after)) {
        if (after === null || after?.status === "TERMINATED") this.pods.delete(profile.name);
        else this.track(profile, after ?? pod, { adopted });
        await this.persist(profile);
        this.log.warn("RunPod: could not resume the stopped pod", { profile: profile.name, podId: pod.id, error: describeError(error) });
        return { profile, resumeFailed: { podId: pod.id, error: describeError(error) } };
      }
    }
    const state = this.track(profile, { ...pod, status: "STARTING" }, { origin, adopted, startedAt: this.now() });
    await this.persist(profile);
    this.log.info("RunPod: resumed pod", { profile: profile.name, podId: state.podId });
    await this.showProgress(profile, state, true);
    return { profile, state, resumed: true };
  }

  /**
   * Rents a new pod. Runpod v2 places exactly one GPU type per request, so a profile's
   * list of GPU types is tried in order; only a definite "can't place this one" (400,
   * 403) moves on to the next type. Any other failure ends the attempt.
   */
  async rent(profile, origin) {
    let template = null;
    if (profile.pod.templateId) {
      // Runpod applies the template itself, but sending `ports` replaces the template's,
      // so its ports are needed to keep them. Never rent with a template we can't see.
      try {
        template = await this.api.getTemplate(profile.pod.templateId);
      } catch (error) {
        throw new Error(`could not read template ${profile.pod.templateId}, so nothing was rented: ${describeError(error)}`);
      }
      if (!template) throw new UserError(`RunPod has no template ${profile.pod.templateId} (see /pod_templates), so nothing was rented.`);
    }
    const choices = gpuChoices(profile);
    const refused = [];
    for (const [index, gpuId] of choices.entries()) {
      let pod;
      try {
        pod = await this.api.createPod(createBody(profile, { template, owner: this.owner, gpuId }));
        assertPodId(pod?.id);
      } catch (error) {
        if (isUnplaceable(error) && index < choices.length - 1) {
          refused.push(`${gpuId}: ${error.detail}`);
          this.log.info("RunPod: GPU type not available, trying the next one", { profile: profile.name, gpu: gpuId, error: error.detail });
          continue;
        }
        // A lost or failed response may still have rented the pod. Look for it, so it is
        // watched instead of billing unnoticed (and a later retry won't rent a second one).
        pod = null;
        if (!isDefiniteRejection(error)) {
          const own = await this.ownPods(profile).catch(() => null);
          const name = this.nameFor(profile);
          pod = pickPod(own?.pods.filter((candidate) => isUp(candidate) && candidate.name === name) ?? []) ?? null;
        }
        if (!pod) {
          if (refused.length === 0 || !(error instanceof RunPodError)) throw error;
          const tried = [...refused, `${gpuId}: ${error.detail}`].join("; ");
          throw new RunPodError(error.status, `no GPU type could be rented (${tried})`, "create pod", { code: error.code });
        }
        this.log.warn("RunPod: the rent request failed but the pod exists; watching it", { profile: profile.name, podId: pod.id });
      }
      const state = this.track(profile, pod, { origin, startedAt: this.now() });
      await this.persist(profile);
      this.log.info("RunPod: rented pod", { profile: profile.name, podId: state.podId, gpu: gpuId ?? undefined });
      await this.showProgress(profile, state, true);
      return { profile, state, created: true };
    }
    throw new Error("no GPU type to rent"); // unreachable: the config requires at least one
  }

  /** Stops the pod (GPU released, disk kept, resumable with the same URL). */
  stopPod(name, { reason = "manual" } = {}) {
    const profile = this.profileFor(name);
    return this.exclusive(profile.name, async () => {
      await this.ensureReconciled();
      let state = this.pods.get(profile.name);
      if (!state || state.status === "stopped") {
        // It may run anyway (resumed in the console, another opencode process): ask RunPod.
        const own = await this.ownPods(profile);
        const running = pickPod(own.pods.filter(isUp));
        if (!running) return { profile, state, nothing: true };
        state = this.track(profile, running, { adopted: own.isAdopted(running.id), quiet: true });
      }
      return this.doStop(profile, state, reason);
    });
  }

  async doStop(profile, state, reason) {
    await this.api.stopPod(state.podId);
    const usage = this.usage(state);
    Object.assign(state, { status: "stopped", stoppedAt: this.now(), checkedAt: this.now(), busy: new Map(), failure: null });
    await this.persist(profile);
    this.log.info("RunPod: stopped pod", { profile: profile.name, podId: state.podId, reason });
    await this.closeMessages(profile, state, reason === "auto" ? "💤 Stopped automatically." : "⏹ Stopped.");
    return { profile, state, usage };
  }

  /**
   * Deletes the profile's pod and its disk. With `podId`, exactly that pod (the one a
   * confirmation named) is deleted, even if the profile has moved on to another pod.
   */
  terminatePod(name, { reason = "manual", podId } = {}) {
    const profile = this.profileFor(name);
    return this.exclusive(profile.name, async () => {
      await this.ensureReconciled();
      const state = this.pods.get(profile.name);
      if (podId && state?.podId !== podId) return { profile, ...(await this.terminateOther(podId)) };
      if (!state) return { profile, nothing: true };
      return this.doTerminate(profile, state, reason);
    });
  }

  async doTerminate(profile, state, reason) {
    await this.api.terminatePod(state.podId);
    const usage = state.status === "stopped" ? null : this.usage(state);
    this.pods.delete(profile.name);
    await this.persist(profile);
    this.log.info("RunPod: terminated pod", { profile: profile.name, podId: state.podId, reason });
    await this.closeMessages(profile, state, reason === "auto" ? "💤 Terminated automatically." : "🗑 Terminated.");
    return { profile, state, usage };
  }

  async terminateOther(podId) {
    const pod = await this.api.getPod(podId);
    if (isGone(pod)) return { gone: true, podId };
    await this.api.terminatePod(podId);
    this.log.info("RunPod: terminated pod", { podId });
    return { podId, terminated: true };
  }

  /** Stop any pod by id; managed pods go through their profile so state stays right. */
  async stopById(podId) {
    assertPodId(podId);
    await this.ensureReconciled();
    const name = this.profileNameForPod(podId);
    if (name) return this.stopPod(name);
    await this.api.stopPod(podId);
    this.log.info("RunPod: stopped pod", { podId });
    return { podId, stopped: true };
  }

  /** Terminate any pod by id (after the user confirmed exactly this pod). */
  async terminateById(podId) {
    assertPodId(podId);
    await this.ensureReconciled();
    const name = this.profileNameForPod(podId);
    if (name) return this.terminatePod(name, { podId });
    return this.terminateOther(podId);
  }

  /**
   * Puts an existing pod (e.g. created in the RunPod console) under a profile. Adopted
   * pods are only ever stopped automatically, never terminated.
   */
  adoptPod(podId, name, origin = {}) {
    const profile = this.profileFor(name);
    assertPodId(podId);
    return this.exclusive(profile.name, async () => {
      await this.ensureReconciled();
      const other = this.profileNameForPod(podId);
      if (other && other !== profile.name) throw new UserError(`Pod ${podId} is already managed by ${other}.`);
      const current = this.pods.get(profile.name);
      if (current && current.podId !== podId && ACTIVE.has(current.status)) {
        throw new UserError(`${profile.name} already has a running pod (${current.podId}). Stop or terminate it first.`);
      }
      const pod = await this.api.getPod(podId);
      if (isGone(pod)) throw new UserError(`Pod ${podId} does not exist (or was terminated).`);
      const namedFor = [...this.profiles.values()].find((other) => other !== profile && pod.name === this.nameFor(other));
      if (namedFor) throw new UserError(`Pod ${podId} is ${namedFor.name}'s pod (named ${this.nameFor(namedFor)}).`);
      const state = this.track(profile, pod, { adopted: true, origin });
      await this.persist(profile);
      this.log.info("RunPod: adopted pod", { profile: profile.name, podId });
      if (state.status === "starting") await this.showProgress(profile, state, true);
      return { profile, state };
    });
  }

  /** Switches a session to the profile's model (profile.model_id). */
  async useInSession(profile, sessionID) {
    if (!profile.modelId || !sessionID) return false;
    const instance = this.anyInstance();
    if (!instance) return false;
    try {
      await instance.ctx.session.switchModel({ sessionID, model: { providerID: profile.providerId, id: profile.modelId } });
      this.log.info("RunPod: session switched to the pod's model", { profile: profile.name, sessionID });
      return true;
    } catch (error) {
      this.log.warn("RunPod: could not switch the session model", { error: describeError(error) });
      return false;
    }
  }

  /** "Keep running 1h". Takes the profile's turn, so it can't race an automatic stop already under way. */
  keepAlive(profile) {
    return this.exclusive(profile.name, async () => {
      const state = this.pods.get(profile.name);
      if (!state || !ACTIVE.has(state.status)) return false;
      state.keepUntil = this.now() + KEEP_ALIVE_MS;
      this.touch(profile, state);
      await this.closeWarning(state, "▶️ Keeping it running for another hour.");
      return true;
    });
  }

  /** Gives a pod whose model server is slow to come up more time before it is stopped. */
  keepWaiting(profile) {
    return this.exclusive(profile.name, async () => {
      const state = this.pods.get(profile.name);
      if (!state || state.status !== "starting") return false;
      state.readyBy = this.now() + KEEP_WAITING_MS;
      Object.assign(state, { deadline: state.readyBy, timeoutNotified: false, giveUpAt: null });
      await this.closeWarning(state, `⏳ Waiting ${formatDuration(KEEP_WAITING_MS)} more.`);
      return true;
    });
  }

  // --- routing and activity --------------------------------------------------------------

  /**
   * `model.request` hook: send this provider's requests to the profile's pod. With no
   * managed pod the configured URL stays (so a pod you run by hand keeps working).
   */
  route(event) {
    const profile = this.byProvider.get(event?.model?.providerID);
    if (!profile) return;
    const state = this.pods.get(profile.name);
    if (!state || !ACTIVE.has(state.status)) return;
    this.touch(profile, state);
    event.baseURL = state.url + profile.basePath;
  }

  onEvent(event) {
    const type = event?.type;
    if (this.stopped || !EVENTS.has(type)) return;
    const data = event.data ?? {};
    const directory = event.location?.directory;
    if (directory && !this.hasInstanceFor(directory)) return;
    // After a hot reload the newest manager tracks activity; checked before marking the event seen.
    const current = globalThis[MANAGER_KEY];
    if (current && current !== this && !current.stopped && (!directory || current.hasInstanceFor(directory))) return;
    if (!this.firstSighting(event.id)) return;
    const sessionID = data.sessionID;
    if (typeof sessionID !== "string") return;

    if (type === "session.step.started") {
      const profile = this.byProvider.get(data.model?.providerID);
      if (!profile) return;
      this.sessionProfile.set(sessionID, profile.name);
      if (this.sessionProfile.size > 500) this.sessionProfile.delete(this.sessionProfile.keys().next().value);
      const state = this.pods.get(profile.name);
      if (!state) return;
      state.busy.set(sessionID, this.now());
      this.touch(profile, state);
      return;
    }
    // The run ended: that session no longer keeps any pod alive.
    for (const [name, state] of this.pods) {
      if (state.busy.delete(sessionID)) this.touch(this.profiles.get(name), state);
    }
  }

  touch(profile, state) {
    const now = this.now();
    if (state) state.lastActivity = now;
    // Shared through opencode's storage so another opencode process using the pod keeps
    // it alive, and a restart knows how long the pod has been idle.
    if (profile && now - (this.sharedActivityAt.get(profile.name) ?? 0) >= SHARED_ACTIVITY_MS) {
      this.sharedActivityAt.set(profile.name, now);
      try {
        void this.kv()
          .set(ACTIVITY_KEY + profile.name, { at: now })
          .catch(() => {});
      } catch {
        // No storage while detaching.
      }
    }
  }

  async sharedActivity(profile) {
    try {
      return Number((await this.kv().get(ACTIVITY_KEY + profile.name))?.at) || 0;
    } catch {
      return 0;
    }
  }

  /** Explanation appended to failed-run notifications for sessions that used a pod. */
  errorHint(sessionID) {
    const name = this.sessionProfile.get(sessionID);
    if (!name) return null;
    const state = this.pods.get(name);
    if (state?.status === "ready") return null;
    if (state?.status === "starting") return `The RunPod pod for ${name} is still starting; try again once it is ready.`;
    return `No RunPod pod is running for ${name}. Start one with /pod_start ${name}.`;
  }

  // --- periodic checks ---------------------------------------------------------------------

  async tick() {
    // After a hot reload only the newest manager acts (no double warnings or stops).
    const current = globalThis[MANAGER_KEY];
    if (this.stopped || this.ticking || (current && current !== this)) return;
    this.ticking = true;
    try {
      if (!this.reconciled) {
        if (this.now() < this.nextReconcileAt) return;
        await this.ensureReconciled().catch(() => {});
        if (!this.reconciled) return;
      }
      for (const profile of this.profiles.values()) {
        await this.tryExclusive(profile.name, () => this.check(profile)).catch((error) => {
          this.log.warn("RunPod: pod check failed", { profile: profile.name, error: describeError(error) });
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Runs with the profile's lock held, so it never interleaves with a user operation. */
  async check(profile) {
    if (this.now() - (this.discoveredAt.get(profile.name) ?? 0) >= DISCOVERY_MS) await this.discover(profile);
    const state = this.pods.get(profile.name);
    if (!state) return;
    if (state.status === "stopped") return this.checkStopped(profile, state);
    if (state.status === "starting") return this.checkStarting(profile, state);
    return this.checkReady(profile, state);
  }

  /**
   * Finds this computer's pods of the profile that this process isn't watching (started
   * by another opencode process here, or a rent whose answer got lost), and duplicates.
   * Pods rented from other computers have other names and are left to them.
   */
  async discover(profile) {
    this.discoveredAt.set(profile.name, this.now());
    const state = this.pods.get(profile.name);
    const own = await this.ownPods(profile);
    const running = own.pods.filter((pod) => isUp(pod) && pod.id !== state?.podId);
    if (running.length === 0) return;
    if (!state || !ACTIVE.has(state.status)) {
      const pod = running.find((candidate) => candidate.id === own.record?.podId) ?? pickPod(running);
      running.splice(running.indexOf(pod), 1);
      const next = this.track(profile, pod, { adopted: own.isAdopted(pod.id), quiet: true });
      await this.persist(profile);
      await this.send(
        `🔎 Found a running <b>${escapeHtml(profile.name)}</b> pod <code>${escapeHtml(pod.id)}</code> (${cost(next)}) that wasn't being watched (started by another opencode process on this computer, or a rent whose answer got lost). Watching it now: requests go to it once its model server answers, and auto-stop applies.`,
        { buttons: this.podButtons(profile, next) },
      );
    }
    this.warnDuplicates(profile, running);
  }

  warnDuplicates(profile, pods) {
    const managed = this.pods.get(profile.name)?.podId;
    for (const pod of pods) {
      if (pod.id === managed || this.duplicateWarned.has(pod.id)) continue;
      this.duplicateWarned.add(pod.id);
      void this.send(
        `⚠️ A second <b>${escapeHtml(profile.name)}</b> pod is running: <code>${escapeHtml(pod.id)}</code>${podCost(pod) ? ` ($${podCost(pod).toFixed(2)}/hr)` : ""}, besides the one opencode uses. It isn't managed (no auto-stop); probably a duplicate.`,
        {
          buttons: this.telegram()
            ? [
                [
                  this.button("⏹ Stop it", { action: "stop-pod", podId: pod.id }),
                  this.button("🗑 Terminate it", { action: "terminate-pod", podId: pod.id }),
                ],
              ]
            : undefined,
        },
      );
    }
  }

  /** Notices a stopped pod that was resumed (or deleted) outside opencode. */
  async checkStopped(profile, state) {
    if (this.now() - state.checkedAt < STOPPED_CHECK_MS) return;
    state.checkedAt = this.now();
    const pod = await this.api.getPod(state.podId);
    if (isGone(pod)) {
      this.pods.delete(profile.name);
      await this.persist(profile);
      this.log.info("RunPod: stopped pod no longer exists", { profile: profile.name, podId: state.podId });
      return;
    }
    if (!isUp(pod)) return;
    const next = this.track(profile, pod, { adopted: state.adopted, quiet: true });
    await this.persist(profile);
    await this.send(
      `▶️ The <b>${escapeHtml(profile.name)}</b> pod <code>${escapeHtml(pod.id)}</code> was started outside opencode (${cost(next)}). Watching it again: requests go to it once its model server answers, and auto-stop applies.`,
      { buttons: this.podButtons(profile, next) },
    );
  }

  async checkStarting(profile, state) {
    if (this.now() - state.checkedAt >= STARTING_CHECK_MS && !(await this.refreshRunning(profile, state))) return;
    state.probe = await probe(this.fetch, state.url + profile.healthPath, { headers: this.serverHeaders(profile) });
    if (state.probe.ok) return this.markReady(profile, state);
    const now = this.now();
    if (now > state.deadline) {
      // Not answering means not usable either: without this it would bill forever.
      if (!state.timeoutNotified) {
        state.timeoutNotified = true;
        state.remindedAt = now;
        const idleStopMs = this.config.idleStopMinutes * 60_000;
        state.giveUpAt = idleStopMs > 0 ? Math.max(state.readyBy + idleStopMs, now + WARN_LEAD_MS) : null;
        const minutes = Math.round((now - state.startedAt) / 60_000);
        const plan = state.giveUpAt
          ? `If it still isn't answering in ${formatDuration(state.giveUpAt - now)}, I will ${this.autoAction(state)} it.`
          : "Auto-stop is off, so it bills until you stop it.";
        const html = `⚠️ <b>${escapeHtml(profile.name)}</b>: the model server is still not answering after ${minutes} min (${escapeHtml(probeText(state.probe))}). Pod <code>${escapeHtml(state.podId)}</code> is billing ${cost(state)}. ${plan}`;
        const message = await this.send(html, { buttons: this.startingButtons(profile), origin: state.origin });
        state.warning = message?.message_id ? { messageId: message.message_id, html } : null;
      } else if (state.giveUpAt && now >= state.giveUpAt) {
        await this.autoStop(profile, state, "its model server never answered");
        return;
      } else if (!state.giveUpAt && now - state.remindedAt >= REMIND_MS) {
        state.remindedAt = now;
        await this.send(`⏰ <b>${escapeHtml(profile.name)}</b> is still billing ${cost(state)} without a working model server.`, {
          buttons: this.startingButtons(profile),
        });
      }
    }
    await this.showProgress(profile, state);
  }

  startingButtons(profile) {
    if (!this.telegram()) return undefined;
    return [
      [this.button("⏳ Keep waiting 30m", { action: "keep-waiting", profile: profile.name })],
      [
        this.button("⏹ Stop", { action: "stop", profile: profile.name }),
        this.button("🗑 Terminate", { action: "terminate", profile: profile.name }),
      ],
    ];
  }

  async checkReady(profile, state) {
    if (this.now() - state.checkedAt >= RUNNING_CHECK_MS && !(await this.refreshRunning(profile, state))) return;
    await this.checkIdle(profile, state);
  }

  /** Detects running pods stopped, deleted or broken outside opencode (console, crash). */
  async refreshRunning(profile, state) {
    state.checkedAt = this.now();
    const pod = await this.api.getPod(state.podId);
    if (isGone(pod)) {
      this.pods.delete(profile.name);
      await this.persist(profile);
      await this.closeMessages(profile, state, "⚠️ The pod no longer exists.");
      await this.send(`⚠️ Pod <code>${escapeHtml(state.podId)}</code> of <b>${escapeHtml(profile.name)}</b> no longer exists (terminated outside opencode).`);
      return false;
    }
    if (isStopped(pod)) {
      Object.assign(state, { status: "stopped", stoppedAt: this.now(), busy: new Map() });
      await this.persist(profile);
      await this.closeMessages(profile, state, "⏹ The pod was stopped.");
      await this.send(
        `⏹ The <b>${escapeHtml(profile.name)}</b> pod was stopped outside opencode (console, or the container exited).`,
        { buttons: this.telegram() ? [[this.button("▶️ Start again", { action: "start", profile: profile.name })]] : undefined },
      );
      return false;
    }
    state.costPerHr = podCost(pod) ?? state.costPerHr;
    state.gpu = gpuLabel(pod) ?? state.gpu;
    if (pod.status === "ERROR" && !state.errorWarned) {
      // Its model server won't answer, so it is stopped like any pod that never gets ready
      // (or when idle); until then it may be billing.
      state.errorWarned = true;
      this.log.warn("RunPod: the pod reports ERROR", { profile: profile.name, podId: state.podId });
      await this.send(
        `⚠️ RunPod reports the <b>${escapeHtml(profile.name)}</b> pod <code>${escapeHtml(state.podId)}</code> in ERROR: its container cannot run. It may still be billing ${cost(state)}.`,
        {
          buttons: this.telegram()
            ? [
                [
                  this.button("⏹ Stop", { action: "stop", profile: profile.name }),
                  this.button("🗑 Terminate", { action: "terminate", profile: profile.name }),
                ],
              ]
            : undefined,
        },
      );
    }
    return true;
  }

  async markReady(profile, state) {
    const now = this.now();
    Object.assign(state, { status: "ready", readyAt: now, failure: null });
    // A pod that just became usable starts a fresh idle period (a quietly re-found one keeps its clock).
    if (!state.quiet) state.lastActivity = now;
    this.log.info("RunPod: pod ready", { profile: profile.name, podId: state.podId, seconds: Math.round((now - state.startedAt) / 1000) });
    await this.closeWarning(state, "✅ It answers now.");
    if (state.origin?.switchModel) state.switched = await this.useInSession(profile, state.origin.sessionID);
    if (state.quiet) return;
    await this.showProgress(profile, state, true);
  }

  async checkIdle(profile, state) {
    const idleMs = this.config.idleStopMinutes * 60_000;
    if (!idleMs) return;
    const now = this.now();
    for (const [sessionID, at] of state.busy) if (now - at > BUSY_MAX_MS) state.busy.delete(sessionID);
    if (state.busy.size > 0) {
      this.touch(profile, state);
      if (state.warnedAt) await this.closeWarning(state, "▶️ In use again; the pod keeps running.");
      return;
    }
    const idleFor = now - Math.max(state.lastActivity, await this.sharedActivity(profile));
    const lead = Math.min(WARN_LEAD_MS, idleMs / 2);
    if (state.warnedAt) {
      if (idleFor < idleMs - lead) await this.closeWarning(state, "▶️ In use again; the pod keeps running.");
      // The stop comes when the warning said, even if the idle time was already over
      // (after "Keep running" expired, or when the computer wakes from sleep).
      else if (now >= state.stopAt) await this.autoStop(profile, state, `unused for ${formatDuration(idleFor)}`);
      return;
    }
    if (now < state.keepUntil || idleFor < idleMs - lead) return;
    state.warnedAt = now;
    state.stopAt = now + Math.max(idleMs - idleFor, lead);
    const verb = this.autoAction(state);
    const html = `💤 <b>${escapeHtml(profile.name)}</b> has been idle for ${formatDuration(idleFor)}. I will ${verb} it in ${formatDuration(state.stopAt - now)} (${cost(state)}).`;
    const buttons = this.telegram()
      ? [
          [
            this.button("▶️ Keep running 1h", { action: "keep", profile: profile.name }),
            this.button(verb === "terminate" ? "🗑 Terminate now" : "⏹ Stop now", {
              action: verb === "terminate" ? "terminate" : "stop",
              profile: profile.name,
            }),
          ],
        ]
      : undefined;
    const message = await this.send(html, { buttons });
    state.warning = message?.message_id ? { messageId: message.message_id, html } : null;
  }

  /** Adopted pods were created by hand, so they are only ever stopped automatically, never deleted. */
  autoAction(state) {
    return this.config.idleAction === "terminate" && !state.adopted ? "terminate" : "stop";
  }

  /** Automatic stop (idle pod, or model server never came up); retried with backoff on failure. */
  async autoStop(profile, state, why) {
    const now = this.now();
    if (state.failure && now < state.failure.retryAt) return;
    const terminate = this.autoAction(state) === "terminate";
    try {
      const result = terminate ? await this.doTerminate(profile, state, "auto") : await this.doStop(profile, state, "auto");
      await this.send(`💤 ${terminate ? "Terminated" : "Stopped"} <b>${escapeHtml(profile.name)}</b>: ${escapeHtml(why)}.${usageText(result.usage)}`, {
        buttons: this.telegram() ? [[this.button("▶️ Start again", { action: "start", profile: profile.name })]] : undefined,
      });
    } catch (error) {
      const message = describeError(error);
      const failure = state.failure ?? { count: 0, error: null, notifiedAt: 0 };
      failure.count += 1;
      failure.retryAt = now + Math.min(60_000 * 2 ** (failure.count - 1), RETRY_MAX_MS);
      const changed = failure.error !== message;
      failure.error = message;
      state.failure = failure;
      this.log.error("RunPod: automatic stop failed", { profile: profile.name, error: message, attempt: failure.count });
      // One message per new problem (and an hourly reminder), not one per retry.
      if (failure.count === 1 || changed || now - failure.notifiedAt >= REMIND_MS) {
        failure.notifiedAt = now;
        await this.send(`❌ Could not ${terminate ? "terminate" : "stop"} <b>${escapeHtml(profile.name)}</b> (${escapeHtml(why)}): ${escapeHtml(message)}. It is still billing; I keep retrying.`);
      }
    }
  }

  // --- messages -------------------------------------------------------------------------------

  serverHeaders(profile) {
    return profile.serverApiKey ? { authorization: `Bearer ${profile.serverApiKey}` } : undefined;
  }

  button(text, payload) {
    const hub = this.telegram();
    return hub ? { text, callback_data: hub.button("r", payload, 24 * 60 * 60_000) } : null;
  }

  podButtons(profile, state) {
    if (!this.telegram()) return undefined;
    const rows = [];
    if (state.status === "ready" && state.origin?.sessionID && profile.modelId && !state.switched) {
      rows.push([this.button("🧠 Use in this session", { action: "use", profile: profile.name, sessionID: state.origin.sessionID })]);
    }
    if (ACTIVE.has(state.status)) {
      rows.push([
        this.button("⏹ Stop", { action: "stop", profile: profile.name }),
        this.button("🗑 Terminate", { action: "terminate", profile: profile.name }),
      ]);
    }
    return rows.length > 0 ? rows : undefined;
  }

  /** Message with the choice after a failed resume (nothing is rented without asking). */
  async reportResumeFailure(result, origin) {
    const { profile, resumeFailed } = result;
    const html =
      `⚠️ Could not resume the stopped <b>${escapeHtml(profile.name)}</b> pod <code>${escapeHtml(resumeFailed.podId)}</code>: ${escapeHtml(resumeFailed.error)}\n` +
      `A stopped pod only resumes on its original machine, whose GPU may be taken now. Rent a new pod instead? (The model downloads again unless it is on a network volume.)`;
    const buttons = this.telegram()
      ? [
          [this.button("🆕 Rent a new pod", { action: "start", profile: profile.name, rentNew: true })],
          [this.button("🗑 Terminate the stopped pod", { action: "terminate-pod", podId: resumeFailed.podId })],
        ]
      : undefined;
    return this.send(html, { buttons, origin });
  }

  progressHtml(profile, state) {
    const pod = `Pod <code>${escapeHtml(state.podId)}</code> · ${escapeHtml(state.gpu ?? "GPU ?")} · ${cost(state)}`;
    const lines = [];
    if (state.status === "ready") {
      lines.push(`✅ <b>${escapeHtml(profile.name)}</b> is ready: opencode's <code>${escapeHtml(profile.providerId)}</code> provider now uses it.`);
      lines.push(`${pod} · started in ${formatDuration(state.readyAt - state.startedAt)}`);
      if (state.switched) lines.push(`🧠 This session now uses <code>${escapeHtml(profile.providerId)}/${escapeHtml(profile.modelId)}</code>.`);
      if (this.config.idleStopMinutes > 0) {
        const verb = this.autoAction(state) === "terminate" ? "Terminates" : "Stops";
        lines.push(`<i>${verb} automatically after ${this.config.idleStopMinutes} min without use.</i>`);
      }
    } else {
      lines.push(`⏳ <b>${escapeHtml(profile.name)}</b> is starting…`);
      lines.push(pod);
      lines.push(`Up ${formatDuration(this.now() - state.startedAt)} · model server: ${escapeHtml(probeText(state.probe))}`);
    }
    return lines.join("\n");
  }

  /** One progress message per start, edited as it goes (at most every 30s). */
  async showProgress(profile, state, force = false) {
    if (state.quiet) return;
    const now = this.now();
    if (!force && now - state.progressAt < PROGRESS_EDIT_MS) return;
    state.progressAt = now;
    const html = this.progressHtml(profile, state);
    const buttons = this.podButtons(profile, state);
    if (state.progress?.messageId) {
      await this.edit(state.progress.messageId, html, buttons);
      state.progress.html = html;
      return;
    }
    const message = await this.send(html, { buttons, origin: state.origin });
    if (message?.message_id) state.progress = { messageId: message.message_id, html };
  }

  /** Removes the buttons from this pod's progress and warning messages once it is gone. */
  async closeMessages(profile, state, status) {
    if (state.progress?.messageId) {
      await this.edit(state.progress.messageId, `${state.progress.html ?? this.progressHtml(profile, state)}\n\n${status}`);
      state.progress = null;
    }
    await this.closeWarning(state, status);
  }

  async closeWarning(state, status) {
    const warning = state.warning;
    state.warnedAt = null;
    state.stopAt = null;
    state.warning = null;
    if (warning?.messageId) await this.edit(warning.messageId, `${warning.html}\n\n${status}`);
  }

  /**
   * Telegram when the bridge runs, the log otherwise. Replies go where the request came
   * from (the Telegram thread, or the session's topic for /pod-start in opencode);
   * everything else goes to a "RunPod" topic.
   */
  async send(html, { buttons, origin } = {}) {
    const hub = this.telegram();
    if (!hub) {
      this.log.info(`RunPod: ${htmlToPlain(html)}`);
      return null;
    }
    try {
      if (origin?.telegram) return await hub.sendMessage(origin.threadId ?? null, html, { buttons, replyTo: origin.messageId ?? undefined });
      if (origin?.sessionID) return await hub.sendToSession(origin.sessionID, html, { buttons });
      return await hub.sendToNamedTopic("runpod", "🖥 RunPod", html, { buttons });
    } catch (error) {
      this.log.warn("RunPod: could not send a Telegram message", { error: describeError(error) });
      return null;
    }
  }

  async edit(messageId, html, buttons) {
    const hub = this.telegram();
    if (!hub || !messageId) return;
    try {
      await hub.editMessage(messageId, html, buttons);
    } catch (error) {
      this.log.debug("RunPod: could not edit a Telegram message", { error: describeError(error) });
    }
  }

  /**
   * `/pod-start [profile] [--new]` and `/pod-stop [profile]` typed in opencode. Results go
   * to Telegram (or the log); failures are also thrown so opencode shows them.
   */
  async fromOpencode(action, input) {
    const words = String(input?.prompt?.text ?? "").trim().split(/\s+/).filter(Boolean);
    const rentNew = words.includes("--new");
    const name = words.find((word) => word !== "--new");
    const origin = { sessionID: input?.sessionID, switchModel: true };
    try {
      if (action === "start") {
        const result = await this.startPod(name, origin, { rentNew });
        if (result.resumeFailed) {
          await this.reportResumeFailure(result, origin);
          throw new UserError(
            `Could not resume the stopped pod ${result.resumeFailed.podId} (${result.resumeFailed.error}). Run /pod-start ${result.profile.name} --new to rent a new one.`,
          );
        }
        if (result.already) {
          const { profile, state } = result;
          const switched = state.status === "ready" && (await this.useInSession(profile, origin.sessionID));
          const note = switched ? ` This session now uses <code>${escapeHtml(profile.providerId)}/${escapeHtml(profile.modelId)}</code>.` : "";
          await this.send(`ℹ️ <b>${escapeHtml(profile.name)}</b> is already ${state.status}.${note}`, { origin });
        }
        return;
      }
      const result = await this.stopPod(name, { reason: "opencode" });
      await this.send(
        result.nothing
          ? `ℹ️ <b>${escapeHtml(result.profile.name)}</b> has no running pod.`
          : `⏹ Stopped <b>${escapeHtml(result.profile.name)}</b>.${usageText(result.usage)}`,
        { origin },
      );
    } catch (error) {
      if (!(error instanceof UserError)) {
        this.log.error(`RunPod: /pod-${action} failed`, { error: describeError(error) });
        await this.send(`❌ /pod-${action}: ${escapeHtml(describeError(error))}`, { origin });
      }
      throw error;
    }
  }

  /** Runtime and estimated cost of the current run of a pod. */
  usage(state) {
    const ms = this.now() - state.startedAt;
    return { ms, cost: Number.isFinite(state.costPerHr) ? (state.costPerHr * ms) / 3_600_000 : null };
  }
}

/**
 * GPU types to try, in order (a profile may list several; Runpod v2 places one type per
 * pod). [null] for a CPU pod.
 */
export function gpuChoices(profile) {
  const id = profile.pod?.gpu?.id;
  if (id === undefined) return [null];
  return Array.isArray(id) ? [...id] : [id];
}

/**
 * Request body for POST /v2/pods from a profile: its `pod` settings, with one GPU type.
 * Runpod applies a template itself (body fields win, env is merged per key), so only
 * the ports need care: the model server's port is always exposed as HTTP (the plugin
 * reaches it through Runpod's HTTP proxy), and since sending `ports` replaces the
 * template's, those are kept. v2 has no default ports and no default volume.
 */
export function createBody(profile, { template = null, owner = computerId(), gpuId } = {}) {
  const body = structuredClone(profile.pod);
  body.name = podName(profile, owner);
  if (body.gpu) body.gpu.id = gpuId ?? gpuChoices(profile)[0];
  const fromTemplate = body.templateId && template ? template : null;
  const port = String(profile.port);
  const others = [...portList(fromTemplate?.ports), ...portList(body.ports)].filter((entry) => entry.split("/")[0] !== port);
  body.ports = [...new Set(others), `${port}/http`];
  const keyEnv = profile.serverApiKey && profile.serverApiKeyEnv ? { [profile.serverApiKeyEnv]: profile.serverApiKey } : {};
  const env = { ...(body.env ?? {}), ...keyEnv };
  if (Object.keys(env).length > 0) body.env = env;
  else delete body.env;
  return body;
}

function portList(value) {
  return (Array.isArray(value) ? value : []).map((entry) => String(entry).trim()).filter(Boolean);
}

/** A 4xx from RunPod means the request was refused and nothing was rented. */
function isDefiniteRejection(error) {
  return error instanceof RunPodError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

/**
 * Runpod could not place this GPU type (400) or the account can't use its pool (403):
 * the next GPU type may work. 402 (no balance), 409 (account limits) and 422 (invalid
 * request) would fail for every type.
 */
function isUnplaceable(error) {
  return error instanceof RunPodError && (error.status === 400 || error.status === 403);
}

/** Prefers a running (or starting) pod, then the most recently started one. */
function pickPod(pods) {
  const live = pods.filter((pod) => pod && !isGone(pod));
  const rank = (pod) => (isUp(pod) ? 1 : 0);
  return live.sort((a, b) => rank(b) - rank(a) || (Date.parse(b.startedAt ?? "") || 0) - (Date.parse(a.startedAt ?? "") || 0))[0];
}

/** Hourly compute rate in USD (reported for stopped pods too). */
export function podCost(pod) {
  const value = Number(pod?.cost);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function gpuLabel(pod) {
  if (!pod?.gpu?.id && pod?.cpu?.id) return `CPU ${pod.cpu.vcpuCount ?? "?"} vCPU`;
  const name = pod?.gpu?.id;
  if (!name) return null;
  const count = Number(pod.gpu.count ?? 1);
  return count > 1 ? `${name} ×${count}` : String(name);
}

function cost(state) {
  return Number.isFinite(state.costPerHr) ? `$${state.costPerHr.toFixed(2)}/hr` : "$?/hr";
}

function probeText(probeResult) {
  if (!probeResult) return "not checked yet";
  if (probeResult.ok) return "ready";
  if (probeResult.status === 0) return `not reachable yet (${probeResult.error ?? "no answer"})`;
  if (probeResult.status === 503) return "loading the model (HTTP 503)";
  return `not ready yet (HTTP ${probeResult.status})`;
}

export function usageText(usage) {
  if (!usage) return "";
  const money = Number.isFinite(usage.cost) ? ` ≈ $${usage.cost.toFixed(2)}` : "";
  return ` Ran ${formatDuration(usage.ms)}${money}.`;
}

export function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

export { cost as formatCostPerHour, probeText };
