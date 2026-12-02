import { describeError } from "../shared/log.js";
import { escapeHtml, fitLines, truncate } from "../telegram/format.js";
import { isGone, isUp } from "./api.js";
import { ACTIVE, UserError, formatCostPerHour, formatDuration, gpuLabel, podCost, probeText, usageText } from "./manager.js";

const POD_ID = /^[a-z0-9]{6,40}$/i;

/** Adds the RunPod commands and buttons to the Telegram bridge. Safe to call repeatedly. */
export function registerRunPodTelegram(hub, manager, { answerWithinMs = 5000 } = {}) {
  const inBackground = (work, early) => handBack(work, manager, answerWithinMs, early);
  const add = (definition) => hub.commands.add({ ...definition, run: (c) => inBackground(() => definition.run(c)) });
  add({ name: "pods", description: "RunPod: pods, status and cost", run: (c) => cmdPods(c, hub, manager) });
  add({ name: "pod_start", usage: "[profile] [--new]", description: "RunPod: start or resume a pod", run: (c) => cmdStart(c, manager) });
  add({ name: "pod_stop", usage: "[profile|pod id]", description: "RunPod: stop a pod (keeps its disk)", run: (c) => cmdStop(c, hub, manager) });
  add({
    name: "pod_terminate",
    usage: "[profile|pod id]",
    description: "RunPod: delete a pod and its disk",
    run: (c) => cmdTerminate(c, hub, manager),
  });
  add({ name: "pod_use", usage: "<pod id> [profile]", description: "RunPod: let a profile manage an existing pod", run: (c) => cmdUse(c, manager) });
  add({ name: "pod_templates", description: "RunPod: list your templates", run: (c) => cmdTemplates(c, manager) });
  hub.registerButtonKind("r", (entry, inbound) => inBackground(() => onButton(hub, manager, entry, inbound), "Working on it…"));
  hub.errorHints.set("runpod", (sessionID) => manager.errorHint(sessionID));
  hub.refreshCommandMenu();
}

/**
 * Pod operations can take a minute (renting, a slow RunPod API, waiting for the
 * profile's turn). Telegram polling waits for command and button handlers, so after a
 * few seconds they hand back and the work finishes in the background; it reports its
 * result by message as usual.
 */
function handBack(work, manager, ms, early) {
  const run = Promise.resolve().then(work);
  run.catch((error) => manager.log.error("RunPod: Telegram action failed", { error: describeError(error) }));
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(early), ms);
    timer.unref?.();
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

function origin(c) {
  return { telegram: true, threadId: c.inbound.threadId ?? null, messageId: c.inbound.messageId ?? null, sessionID: c.rootID ?? null };
}

function button(hub, text, payload) {
  return { text, callback_data: hub.button("r", payload, 24 * 60 * 60_000) };
}

function failure(action, error) {
  return `❌ Could not ${action}: ${escapeHtml(describeError(error))}`;
}

function words(c) {
  return c.args.split(/\s+/).filter(Boolean);
}

/** A profile name, or the id of a pod (managed or not). */
function resolveTarget(manager, argument) {
  if (!argument || manager.profiles.has(argument)) return { profile: manager.profileFor(argument || undefined) };
  const name = manager.profileNameForPod(argument);
  if (name) return { profile: manager.profileFor(name) };
  if (POD_ID.test(argument)) return { podId: argument };
  throw new UserError(`"${argument}" is neither a profile (${[...manager.profiles.keys()].join(", ")}) nor a pod id.`);
}

async function cmdPods(c, hub, manager) {
  let pods;
  try {
    await manager.ensureReconciled();
    pods = await manager.api.listPods();
  } catch (error) {
    return c.reply(failure("list pods", error));
  }
  const now = manager.now();
  const lines = ["🖥 <b>RunPod</b>"];
  const rows = [];
  for (const profile of manager.profiles.values()) {
    const state = manager.pods.get(profile.name);
    const isDefault = profile.name === manager.config.defaultProfile ? " · default" : "";
    lines.push(`\n<b>${escapeHtml(profile.name)}</b> → provider <code>${escapeHtml(profile.providerId)}</code>${isDefault}`);
    if (!state) {
      lines.push("⚪ no pod");
      rows.push([button(hub, `▶️ Start ${profile.name}`, { action: "start", profile: profile.name })]);
      continue;
    }
    const icon = { ready: "✅", starting: "⏳", stopped: "⏹" }[state.status] ?? "•";
    const parts = [`${icon} ${state.status}`, escapeHtml(state.gpu ?? "GPU ?"), formatCostPerHour(state)];
    if (ACTIVE.has(state.status)) {
      const usage = manager.usage(state);
      parts.push(`up ${formatDuration(usage.ms)}${Number.isFinite(usage.cost) ? ` ≈ $${usage.cost.toFixed(2)}` : ""}`);
    }
    lines.push(parts.join(" · "));
    const extra = [`pod <code>${escapeHtml(state.podId)}</code>${state.adopted ? " (adopted)" : ""}`];
    if (state.status === "starting") extra.push(`model server: ${escapeHtml(probeText(state.probe))}`);
    if (state.status === "ready" && manager.config.idleStopMinutes > 0) {
      const busy = state.busy.size > 0 ? "in use" : `idle ${formatDuration(now - state.lastActivity)}`;
      extra.push(`${busy} · auto-${manager.autoAction(state)} after ${manager.config.idleStopMinutes}m idle`);
    }
    lines.push(extra.join(" · "));
    if (state.failure) lines.push(`⚠️ automatic stop failing: ${escapeHtml(truncate(state.failure.error ?? "", 200))}`);
    rows.push(
      ACTIVE.has(state.status)
        ? [
            button(hub, `⏹ Stop ${profile.name}`, { action: "stop", profile: profile.name }),
            button(hub, `🗑 Terminate`, { action: "terminate", profile: profile.name }),
          ]
        : [
            button(hub, `▶️ Resume ${profile.name}`, { action: "start", profile: profile.name }),
            button(hub, `🗑 Terminate`, { action: "terminate", profile: profile.name }),
          ],
    );
  }

  const managed = new Set([...manager.pods.values()].map((state) => state.podId));
  const others = pods.filter((pod) => pod?.id && !managed.has(pod.id) && !isGone(pod));
  lines.push(`\n<i>Pods rented from this computer are named opencode-&lt;profile&gt;-${escapeHtml(manager.owner)}.</i>`);
  if (others.length > 0) {
    lines.push("\n<b>Other pods</b> (not managed from here)");
    for (const pod of others) {
      const price = podCost(pod);
      lines.push(
        `• <code>${escapeHtml(pod.id)}</code> ${escapeHtml(truncate(pod.name ?? "", 40))} · ${escapeHtml(pod.status ?? "?")}` +
          `${gpuLabel(pod) ? ` · ${escapeHtml(gpuLabel(pod))}` : ""}${price ? ` · $${price.toFixed(2)}/hr` : ""}`,
      );
      if (isUp(pod)) rows.push([button(hub, `⏹ Stop ${pod.id}`, { action: "stop-pod", podId: pod.id })]);
    }
    lines.push("<i>/pod_use &lt;pod id&gt; [profile] lets a profile manage one of them.</i>");
  }
  await c.reply(fitLines(lines), { buttons: rows.slice(0, 30) });
}

async function cmdStart(c, manager) {
  const args = words(c);
  const from = origin(c);
  try {
    const result = await manager.startPod(
      args.find((word) => word !== "--new"),
      from,
      { rentNew: args.includes("--new") },
    );
    if (result.resumeFailed) return manager.reportResumeFailure(result, from);
    if (result.already) {
      const { profile, state } = result;
      await c.reply(`ℹ️ <b>${escapeHtml(profile.name)}</b> is already ${state.status} (pod <code>${escapeHtml(state.podId)}</code>).`, {
        // "Use in this session" refers to the session this command came from.
        buttons: manager.podButtons(profile, { ...state, origin: from, switched: false }),
      });
    }
    // Otherwise the manager posted a progress message that it keeps updating.
  } catch (error) {
    if (!(error instanceof UserError)) manager.log.error("RunPod: /pod_start failed", { error: describeError(error) });
    await c.reply(failure("start a pod", error));
  }
}

async function cmdStop(c, hub, manager) {
  try {
    await manager.ensureReconciled();
    const target = resolveTarget(manager, words(c)[0]);
    if (target.podId) {
      await manager.stopById(target.podId);
      return c.reply(`⏹ Stopped pod <code>${escapeHtml(target.podId)}</code>.`);
    }
    const result = await manager.stopPod(target.profile.name);
    const name = escapeHtml(target.profile.name);
    if (result.nothing) return c.reply(`ℹ️ <b>${name}</b> has no running pod.`);
    await c.reply(`⏹ Stopped <b>${name}</b>. Its disk is kept, so /pod_start resumes the same pod.${usageText(result.usage)}`, {
      buttons: [[button(hub, "▶️ Start again", { action: "start", profile: target.profile.name })]],
    });
  } catch (error) {
    await c.reply(failure("stop the pod", error));
  }
}

async function cmdTerminate(c, hub, manager) {
  try {
    await manager.ensureReconciled();
    await askTerminate(c.reply, hub, manager, resolveTarget(manager, words(c)[0]));
  } catch (error) {
    await c.reply(failure("terminate", error));
  }
}

/**
 * Terminating deletes the pod's disk, so it always asks first. The confirmation names
 * one pod id, and only that pod is ever deleted by it.
 */
async function askTerminate(send, hub, manager, target) {
  // Until the pods are loaded, "has no pod" could be wrong.
  await manager.ensureReconciled();
  let podId = target.podId;
  const name = target.profile?.name ?? manager.profileNameForPod(podId);
  if (!podId) {
    const state = manager.pods.get(name);
    if (!state) return send(`ℹ️ <b>${escapeHtml(name)}</b> has no pod.`);
    podId = state.podId;
  }
  const label = name ? `the <b>${escapeHtml(name)}</b> pod (<code>${escapeHtml(podId)}</code>)` : `pod <code>${escapeHtml(podId)}</code>`;
  return send(`🗑 Terminate ${label}? This deletes the pod and its disk and cannot be undone.`, {
    buttons: [[button(hub, "🗑 Yes, terminate", { action: "terminate-yes", podId }), button(hub, "Cancel", { action: "cancel" })]],
  });
}

async function cmdUse(c, manager) {
  const [podId, name] = words(c);
  if (!podId || !POD_ID.test(podId)) return c.reply("Usage: /pod_use &lt;pod id&gt; [profile] (pod ids are listed by /pods)");
  try {
    const { profile, state } = await manager.adoptPod(podId, name, origin(c));
    const when = state.status === "stopped" ? "once it runs again (it is stopped)" : "as soon as its model server answers";
    const minutes = manager.config.idleStopMinutes;
    const never = manager.autoAction(state) === "stop" && manager.config.idleAction === "terminate";
    const autoStop =
      minutes > 0
        ? ` It is ${manager.autoAction(state) === "terminate" ? "terminated" : "stopped"} after ${minutes} min without use${never ? " (adopted pods are only ever stopped automatically, never terminated)" : ""}.`
        : "";
    await c.reply(
      `📌 <b>${escapeHtml(profile.name)}</b> now manages pod <code>${escapeHtml(podId)}</code>. opencode's <code>${escapeHtml(profile.providerId)}</code> provider uses it ${when}.${autoStop}`,
    );
  } catch (error) {
    await c.reply(failure("adopt the pod", error));
  }
}

async function cmdTemplates(c, manager) {
  let templates;
  try {
    templates = await manager.api.listTemplates();
  } catch (error) {
    return c.reply(failure("list templates", error));
  }
  const pods = templates.filter((template) => template?.id && template.serverless !== true);
  if (pods.length === 0) return c.reply("No pod templates yet. Save one in the RunPod console (Pods → Templates), then set its id as <code>templateId</code>.");
  const lines = pods.map(
    (template) =>
      `• <code>${escapeHtml(template.id)}</code> <b>${escapeHtml(truncate(template.name ?? "", 50))}</b>\n    ${escapeHtml(truncate(template.image ?? "", 80))}${template.ports?.length ? ` · ports ${escapeHtml(template.ports.join(", "))}` : ""}`,
  );
  await c.reply(`<b>Your RunPod templates</b>\n${fitLines(lines, 3300)}\n\n<i>Use an id as "templateId" in a profile's "pod" settings.</i>`);
}

async function onButton(hub, manager, entry, inbound) {
  const { action, profile: name, podId, sessionID } = entry.payload;
  const where = { telegram: true, threadId: inbound.threadId ?? null, messageId: null };
  const reply = (html, options) => hub.sendMessage(inbound.threadId ?? null, html, options);
  const confirmMessage = (html) => hub.editMessage(inbound.messageId, html).catch(() => {});
  try {
    switch (action) {
      case "start": {
        const result = await manager.startPod(name, where, { rentNew: entry.payload.rentNew === true });
        if (result.resumeFailed) {
          await manager.reportResumeFailure(result, where);
          return "Could not resume";
        }
        if (result.already) return `Already ${result.state.status}`;
        if (result.found) return "It was already running";
        return result.created ? "Renting a new pod…" : "Resuming…";
      }
      case "stop": {
        const result = await manager.stopPod(name);
        if (result.nothing) return "No running pod";
        await reply(`⏹ Stopped <b>${escapeHtml(name)}</b>.${usageText(result.usage)}`, {
          buttons: [[button(hub, "▶️ Start again", { action: "start", profile: name })]],
        });
        return "Stopped";
      }
      case "stop-pod":
        await manager.stopById(podId);
        await reply(`⏹ Stopped pod <code>${escapeHtml(podId)}</code>.`);
        return "Stopped";
      case "terminate":
        await askTerminate(reply, hub, manager, { profile: manager.profileFor(name) });
        return "";
      case "terminate-pod":
        await askTerminate(reply, hub, manager, { podId });
        return "";
      case "terminate-yes": {
        const result = await manager.terminateById(podId);
        if (result.gone) {
          await confirmMessage(`ℹ️ Pod <code>${escapeHtml(podId)}</code> no longer exists.`);
          return "Already gone";
        }
        const who = result.state ? ` <b>${escapeHtml(result.profile.name)}</b>` : "";
        await confirmMessage(`🗑 Terminated${who} pod <code>${escapeHtml(podId)}</code>.${usageText(result.usage)}`);
        return "Terminated";
      }
      case "cancel":
        await confirmMessage("Cancelled.");
        return "Cancelled";
      case "keep":
        return (await manager.keepAlive(manager.profileFor(name))) ? "Keeping it running" : "The pod is not running";
      case "keep-waiting":
        return (await manager.keepWaiting(manager.profileFor(name))) ? "Waiting 30 more minutes" : "It is not starting anymore";
      case "use": {
        const profile = manager.profileFor(name);
        if (!(await manager.useInSession(profile, sessionID))) return "Could not switch the model";
        await reply(`🧠 This session now uses <code>${escapeHtml(profile.providerId)}/${escapeHtml(profile.modelId)}</code>.`);
        return "Model switched";
      }
      default:
        return "";
    }
  } catch (error) {
    if (!(error instanceof UserError)) manager.log.error("RunPod: button action failed", { action, error: describeError(error) });
    await reply(failure(action.replace(/-.*/, ""), error)).catch(() => {});
    return "Failed";
  }
}
