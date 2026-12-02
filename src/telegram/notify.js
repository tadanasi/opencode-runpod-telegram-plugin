import { describeError } from "../shared/log.js";
import { CHUNK_LIMIT, MAX_CHUNKS, escapeHtml, markdownToHtml, splitMarkdown, truncate } from "./format.js";

/** Permission decisions accepted by opencode (`Permission.Reply`), with their Telegram labels. */
export const DECISIONS = {
  once: { button: "✅ Once", done: "✅ Allowed once", toast: "Allowed once" },
  always: { button: "♾️ Always", done: "♾️ Always allowed", toast: "Always allowed" },
  reject: { button: "❌ Reject", done: "❌ Rejected", toast: "Rejected" },
};

/** A root session finished its run: send the final assistant reply. */
export async function runFinished(hub, sessionID, text) {
  if (!hub.shouldNotify("finished")) return;
  // Subagent runs are summarised by their parent's reply.
  if ((await hub.sessionInfo(sessionID)).parentID) return;
  const heading = `✅ <b>Done</b>${await hub.contextLabel(sessionID)}`;
  if (!text) {
    await hub.sendToSession(sessionID, `${heading}\n<i>The run produced no text reply.</i>`);
    return;
  }
  await sendMarkdown(hub, sessionID, heading, text, "reply");
}

export async function runFailed(hub, sessionID, error) {
  if (!hub.shouldNotify("errors")) return;
  if ((await hub.sessionInfo(sessionID)).parentID) return;
  const type = error?.type ? ` <code>${escapeHtml(error.type)}</code>` : "";
  const message = truncate(error?.message ?? describeError(error), 1500);
  // Features can explain likely causes, e.g. RunPod: "no pod is running for this model".
  const hints = [...hub.errorHints.values()]
    .map((hint) => {
      try {
        return hint(sessionID, error);
      } catch {
        return null;
      }
    })
    .filter((hint) => typeof hint === "string" && hint)
    .map((hint) => `\n💡 ${escapeHtml(truncate(hint, 300))}`)
    .join("");
  await hub.sendToSession(sessionID, `❌ <b>Error</b>${type}${await hub.contextLabel(sessionID)}\n${escapeHtml(message)}${hints}`);
}

/** Only inactivity timeouts are reported; user stops are deliberate and shutdowns resume later. */
export async function runInterrupted(hub, sessionID, reason) {
  if (reason !== "inactivity" || !hub.shouldNotify("errors")) return;
  if ((await hub.sessionInfo(sessionID)).parentID) return;
  await hub.sendToSession(sessionID, `⏸️ <b>Stopped</b>: no activity for too long.${await hub.contextLabel(sessionID)}`);
}

/**
 * Sends long Markdown as a few messages; very long text goes out as the first part
 * plus the full text as a .md attachment.
 */
export async function sendMarkdown(hub, sessionID, heading, markdown, name) {
  const chunks = splitMarkdown(markdown, CHUNK_LIMIT);
  if (chunks.length <= MAX_CHUNKS) {
    for (let i = 0; i < chunks.length; i++) {
      const body = markdownToHtml(chunks[i]);
      await hub.sendToSession(sessionID, i === 0 ? `${heading}\n\n${body}` : body);
    }
    return;
  }
  await hub.sendToSession(
    sessionID,
    `${heading}\n\n${markdownToHtml(chunks[0])}\n\n<i>… the full text (${markdown.length} characters) is attached.</i>`,
  );
  await hub.sendFileToSession(sessionID, `${name}-${hub.now()}.md`, markdown);
}

// --- permissions --------------------------------------------------------------

export async function permissionAsked(hub, request) {
  const { id: requestID, sessionID } = request;
  if (typeof requestID !== "string" || typeof sessionID !== "string") return;
  const pending = {
    sessionID,
    action: String(request.action ?? "unknown"),
    resources: Array.isArray(request.resources) ? request.resources.map(String) : [],
    html: "",
    messageId: null,
    buttons: [],
    via: null,
    closed: false,
    status: null,
    createdAt: hub.now(),
  };
  // Tracked even when it is not posted to Telegram: the decision timeout still applies.
  hub.permissions.set(requestID, pending);
  if (!hub.shouldNotify("permissions")) return;
  const rendered = await renderPermission(hub, request);
  if (pending.closed) return;
  const row = Object.entries(DECISIONS).map(([decision, label]) => ({
    text: label.button,
    callback_data: hub.button("p", { sessionID, requestID, decision }),
  }));
  pending.html = rendered.html;
  pending.buttons = row.map((button) => button.callback_data);
  let message;
  try {
    message = await hub.sendToSession(sessionID, rendered.html, { buttons: [row] });
  } catch (error) {
    for (const data of pending.buttons) hub.dropButton(data);
    pending.buttons = [];
    throw error;
  }
  pending.messageId = message?.message_id ?? null;
  // Answered in opencode while the Telegram message was still being sent.
  if (pending.closed && pending.messageId) await editClosed(hub, pending);
  if (rendered.attachment) {
    await hub
      .sendFileToSession(sessionID, rendered.attachment.name, rendered.attachment.content)
      .catch((error) => hub.log.warn("could not attach full diff", { error: describeError(error) }));
  }
}

/** Raw-text budgets per part keep the visible length under Telegram's 4096 characters. */
async function renderPermission(hub, request) {
  const action = String(request.action ?? "unknown");
  const lines = [`🔐 <b>Permission</b>: <code>${escapeHtml(action)}</code>${await hub.subagentSuffix(request.sessionID)}${await hub.contextLabel(request.sessionID)}`];

  const context = hub.tracker.get(request.sessionID)?.text;
  if (context) lines.push(`<i>${escapeHtml(truncate(context.trim(), 400))}</i>`);

  const resources = Array.isArray(request.resources) ? request.resources.map(String) : [];
  if (resources.length > 0) lines.push(`<pre>${escapeHtml(truncate(resources.join("\n"), 800))}</pre>`);

  let attachment = null;
  const files = Array.isArray(request.metadata?.files) ? request.metadata.files : [];
  const patches = files.filter((file) => typeof file?.patch === "string" && file.patch.trim());
  if (patches.length > 0) {
    const diff = patches.map((file) => file.patch.trim()).join("\n\n");
    lines.push(`<pre><code class="language-diff">${escapeHtml(truncate(diff, 1600))}</code></pre>`);
    if (diff.length > 1600) attachment = { name: `permission-${request.id}.diff`, content: diff };
  }

  if (typeof request.message === "string" && request.message.trim()) {
    lines.push(escapeHtml(truncate(request.message.trim(), 400)));
  }

  const save = Array.isArray(request.save) ? request.save.map(String) : [];
  if (save.length > 0) {
    const scope = save.includes("*")
      ? `every future <code>${escapeHtml(action)}</code> request`
      : save.map((pattern) => `<code>${escapeHtml(truncate(pattern, 80))}</code>`).slice(0, 5).join(", ");
    lines.push(`<i>“Always” allows ${scope}</i>`);
  }
  return { html: lines.join("\n\n"), attachment };
}

/** Inline button press on a permission prompt. Returns the toast text. */
export async function onPermissionButton(hub, entry) {
  const { sessionID, requestID, decision } = entry.payload;
  const label = DECISIONS[decision];
  const pending = hub.permissions.get(requestID);
  if (!label) return "";
  if (!pending || pending.closed || pending.via === "timeout") return "This request is no longer pending.";
  pending.via = "telegram";
  const instance = await hub.instanceForSession(sessionID);
  if (!instance) {
    pending.via = null;
    return "opencode is not available right now.";
  }
  try {
    await instance.ctx.permission.reply({ sessionID, requestID, decision });
  } catch (error) {
    hub.log.warn("permission reply failed", { requestID, error: describeError(error) });
    await closePermission(hub, requestID, "⚠️ No longer pending (answered elsewhere or expired).");
    return "No longer pending";
  }
  hub.log.info("permission answered from Telegram", { requestID, decision });
  await closePermission(hub, requestID, label.done);
  return label.toast;
}

/** `permission.replied`: the request was settled (by this plugin or in opencode). */
export async function permissionReplied(hub, data) {
  const pending = hub.permissions.get(data?.requestID);
  if (!pending || pending.via) return;
  const label = DECISIONS[data.reply]?.done ?? `Replied: ${escapeHtml(String(data.reply))}`;
  await closePermission(hub, data.requestID, `${label} <i>(in opencode)</i>`);
}

/**
 * Declines permission requests nobody answered within the decision timeout, so an
 * agent whose user is away does not wait forever, and tells the agent to go on.
 *
 * The rejection carries a message on purpose: opencode stops the run after a bare
 * rejection, but lets the agent continue after one with feedback (core/src/permission.ts:
 * DeclinedError vs CorrectedError). In opencode 2.0.18 that feedback gets lost on the
 * way to the model (CorrectedError has no `message`, so the tool's own failure text
 * is shown), so the same note is also sent to the session as a message. Rejecting
 * one request also makes opencode cancel the session's other pending requests and
 * stop its run; the note then starts it again.
 */
export async function expirePermissions(hub) {
  if (!hub.decisionTimeoutMs) return;
  const minutes = hub.config.decisionTimeoutMinutes;
  for (const [requestID, pending] of [...hub.permissions]) {
    if (hub.now() - pending.createdAt < hub.decisionTimeoutMs) continue;
    const { sessionID } = pending;
    const instance = await hub.instanceForSession(sessionID);
    // Closed, or being answered from Telegram right now.
    if (!instance || pending.closed || pending.via) continue;
    const cancelled = [...hub.permissions.values()].filter((other) => other.sessionID === sessionID && !other.via);
    for (const other of cancelled) other.via = "timeout";
    const what = cancelled.map((other) => [other.action, other.resources.join(", ")].filter(Boolean).join(": ")).join("; ");
    const note =
      `[Automatic message] The user is away and did not answer within ${minutes} min, so this was declined: ${truncate(what, 400)}. ` +
      "Do not wait for the user, do not retry it and do not ask again. " +
      "Finish as much of the task as you can without it, and say in your final reply what you had to skip.";
    try {
      await instance.ctx.permission.reply({ sessionID, requestID, decision: "reject", message: note });
    } catch (error) {
      hub.log.warn("automatic permission rejection failed", { requestID, error: describeError(error) });
      for (const other of cancelled) other.via = null;
      await closePermission(hub, requestID, "⚠️ No longer pending (answered elsewhere or expired).");
      continue;
    }
    hub.log.info("permission declined automatically: nobody answered in time", { requestID, sessionID });
    await closeSessionPermissions(
      hub,
      sessionID,
      `⏰ <b>Declined automatically</b>: no answer for ${minutes} min. The agent was told to carry on without it.`,
    );
    try {
      await instance.ctx.session.prompt({ sessionID, text: note });
    } catch (error) {
      hub.log.warn("could not tell the agent that the user is away", { sessionID, error: describeError(error) });
    }
  }
}

/**
 * opencode drops a session's pending permission requests when its run fails or is
 * interrupted, without publishing `permission.replied`, so close their prompts here.
 */
export async function closeSessionPermissions(hub, sessionID, status) {
  for (const [requestID, pending] of [...hub.permissions]) {
    if (pending.sessionID === sessionID) await closePermission(hub, requestID, status);
  }
}

export async function closePermission(hub, requestID, status) {
  const pending = hub.permissions.get(requestID);
  if (!pending || pending.closed) return;
  pending.closed = true;
  pending.status = status;
  hub.permissions.delete(requestID);
  for (const data of pending.buttons) hub.dropButton(data);
  if (pending.messageId) await editClosed(hub, pending);
}

async function editClosed(hub, pending) {
  try {
    await hub.editMessage(pending.messageId, `${pending.html}\n\n${pending.status}`);
  } catch (error) {
    hub.log.warn("could not update permission message", { error: describeError(error) });
  }
}
