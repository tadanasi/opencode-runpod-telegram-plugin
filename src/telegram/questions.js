import { describeError } from "../shared/log.js";
import { escapeHtml, fitLines, truncate } from "./format.js";

/** Where the agent logs the choices it made by itself while the user was away. */
const DECISIONS_FILE = "DECISIONS.md";

/**
 * Lets questions asked by the agent (opencode's built-in `question` tool) be answered
 * from Telegram as well as from the opencode UI, whichever happens first.
 *
 * The v2 plugin API cannot answer opencode's question forms directly, so the plugin
 * wraps the tool's execute(): the original keeps running (the form shows in the UI)
 * while the question is mirrored to Telegram. If Telegram answers first, the original
 * is aborted, which makes opencode cancel its form, and the Telegram answers are
 * returned in exactly the shape the original tool returns.
 *
 * The Telegram copy is only posted after opencode publishes `form.created` for this
 * tool call, i.e. after the "question" permission check passed, so answering from
 * Telegram can never skip that permission.
 *
 * A question nobody answers within the decision timeout is closed the same way, with
 * a result that tells the agent to decide by itself and write its choices down.
 */
export class QuestionBridge {
  constructor(hub) {
    this.hub = hub;
    this.requests = new Map(); // request id -> request
  }

  install(ctx) {
    return ctx.tool.transform((editor) => {
      editor.update("question", (tool) => {
        const original = tool.execute;
        if (typeof original !== "function") return;
        tool.execute = (input, context) => this.execute(original, input, context);
      });
    });
  }

  async execute(original, input, context) {
    const questions = Array.isArray(input?.questions) ? input.questions.map(normalizeQuestion) : [];
    const request = questions.length > 0 ? this.start(context, questions) : null;
    if (!request) return original(input, context);

    const controller = new AbortController();
    const forward = () => controller.abort(context.signal?.reason);
    if (context.signal?.aborted) forward();
    else context.signal?.addEventListener("abort", forward, { once: true });

    const ui = original(input, { ...context, signal: controller.signal });
    try {
      const winner = await Promise.race([
        ui.then((result) => ({ source: "opencode", result })),
        request.promise.then((answers) => ({ source: "telegram", answers })),
      ]);
      if (winner.source === "opencode") {
        this.finish(request, "↩️ Answered in opencode.");
        return winner.result;
      }
      ui.catch(() => {}); // rejected by the abort below, which is expected
      controller.abort(); // opencode cancels its form when the tool call is interrupted
      if (request.timedOut) return timeoutResult(questions, winner.answers, this.hub.config.decisionTimeoutMinutes);
      return toolResult(questions, winner.answers);
    } catch (error) {
      this.finish(request, controller.signal.aborted ? "✖️ Cancelled." : "✖️ Dismissed in opencode.");
      throw error;
    } finally {
      context.signal?.removeEventListener("abort", forward);
    }
  }

  start(context, questions) {
    const hub = this.hub;
    // Without the Telegram copy (notifications paused or off) only the decision timeout applies.
    const mirror = !hub.paused && Boolean(hub.config.notify.questions);
    if (hub.stopped || (!mirror && !hub.decisionTimeoutMs)) return null;
    let resolve;
    const request = {
      id: hub.randomToken(),
      sessionID: context.sessionID,
      messageID: context.messageID,
      callID: context.id,
      questions,
      index: 0,
      answers: [],
      selected: new Set(),
      mirror,
      shown: false,
      messageId: null,
      html: "",
      buttons: [],
      done: false,
      timedOut: false,
      finalStatus: null,
      createdAt: hub.now(),
      waitingSince: hub.now(), // restarts when the form appears and with every answer
      promise: new Promise((r) => (resolve = r)),
    };
    request.resolve = resolve;
    this.requests.set(request.id, request);
    return request;
  }

  /**
   * Called by the hub for `form.created`; shows the matching question in Telegram.
   * Tool call ids are provider-generated and not unique across sessions (some
   * OpenAI-compatible servers emit "call_0"), so session and message must match too.
   */
  onFormCreated(form) {
    const tool = form?.metadata?.tool;
    if (form?.metadata?.kind !== "question" || !tool?.id) return;
    for (const request of this.requests.values()) {
      if (request.shown || request.done) continue;
      if (request.callID !== tool.id || request.sessionID !== form.sessionID) continue;
      if (request.messageID && tool.messageID && request.messageID !== tool.messageID) continue;
      request.shown = true;
      request.waitingSince = this.hub.now();
      if (!request.mirror) return;
      this.show(request).catch((error) => {
        this.hub.log.error("could not post question to Telegram", { error: describeError(error) });
      });
      return;
    }
  }

  async show(request) {
    const hub = this.hub;
    request.rootID ??= await hub.rootOf(request.sessionID);
    const question = request.questions[request.index];
    request.selected = new Set();
    this.dropButtons(request);
    const html = await this.render(request, question);
    const rows = this.keyboard(request, question);
    const message = await hub.sendToSession(request.sessionID, html, rows.length > 0 ? { buttons: rows } : {});
    request.messageId = message?.message_id ?? null;
    request.html = html;
    // finish() may have run while the message was being sent.
    if (request.done && request.messageId) await this.closeMessage(request, request.finalStatus);
  }

  /** Each part is capped on its raw text so the message stays under Telegram's limit. */
  async render(request, question) {
    const hub = this.hub;
    const total = request.questions.length;
    const lines = [`❓ <b>${total > 1 ? `Question ${request.index + 1}/${total}` : "Question"}</b>${await hub.subagentSuffix(request.sessionID)}${await hub.contextLabel(request.sessionID)}`];
    if (request.index === 0) {
      const context = hub.tracker.get(request.sessionID)?.text;
      if (context) lines.push(`<i>${escapeHtml(truncate(context.trim(), 800))}</i>`);
    }
    if (question.header) lines.push(`<b>${escapeHtml(truncate(question.header, 100))}</b>`);
    lines.push(escapeHtml(truncate(question.question, 1000)));
    if (question.options.length > 0) {
      // Every option keeps its button even when its description does not fit here.
      const options = question.options.map((option, i) => {
        const description = option.description ? ` — ${escapeHtml(truncate(option.description, 120))}` : "";
        return `${i + 1}. <b>${escapeHtml(truncate(option.label, 80))}</b>${description}`;
      });
      lines.push(fitLines(options, 1200));
    }
    lines.push(
      question.multiple
        ? "<i>Tap options to toggle them, then Done. Or reply with numbers (e.g. 1,3) or your own answer.</i>"
        : question.options.length > 0
          ? "<i>Tap an option, or reply with your own answer.</i>"
          : "<i>Reply with your answer.</i>",
    );
    return lines.join("\n\n");
  }

  keyboard(request, question) {
    const hub = this.hub;
    const base = { requestID: request.id, index: request.index };
    const rows = question.options.map((option, i) => {
      const data = hub.button("q", { ...base, action: question.multiple ? "toggle" : "pick", option: i });
      request.buttons.push(data);
      const text = question.multiple ? `${request.selected.has(i) ? "☑" : "☐"} ${option.label}` : option.label;
      return [{ text: truncate(text, 60), callback_data: data }];
    });
    if (question.multiple) {
      const data = hub.button("q", { ...base, action: "done" });
      request.buttons.push(data);
      rows.push([{ text: "✅ Done", callback_data: data }]);
    }
    return rows;
  }

  /** Inline button press routed here by the hub. Returns the toast text for Telegram. */
  async onButton(entry) {
    const { requestID, index, action, option } = entry.payload;
    const request = this.requests.get(requestID);
    if (!request || request.done || request.index !== index) return "This question is no longer active.";
    request.waitingSince = this.hub.now();
    const question = request.questions[index];
    if (action === "pick") {
      const picked = question.options[option];
      if (!picked) return "Unknown option.";
      await this.answer(request, [picked.label]);
      return "Answered";
    }
    if (action === "toggle") {
      if (!question.options[option]) return "Unknown option.";
      if (request.selected.has(option)) request.selected.delete(option);
      else request.selected.add(option);
      await this.refreshToggles(request, question);
      return "";
    }
    if (action === "done") {
      if (request.selected.size === 0) return "Select at least one option, or reply with your own answer.";
      const labels = [...request.selected].sort((a, b) => a - b).map((i) => question.options[i].label);
      await this.answer(request, labels);
      return "Answered";
    }
    return "";
  }

  async refreshToggles(request, question) {
    if (!request.messageId) return;
    const rows = question.options.map((option, i) => [
      { text: truncate(`${request.selected.has(i) ? "☑" : "☐"} ${option.label}`, 60), callback_data: request.buttons[i] },
    ]);
    rows.push([{ text: "✅ Done", callback_data: request.buttons[question.options.length] }]);
    await this.hub.editMarkup(request.messageId, rows);
  }

  /** A text message in the session's topic answers its pending question, if there is one. */
  answerText(rootID, text) {
    let target = null;
    for (const request of this.requests.values()) {
      if (request.done || !request.messageId) continue;
      if (request.rootID === rootID) target = request; // latest wins
    }
    if (!target) return false;
    const question = target.questions[target.index];
    this.answer(target, parseTextAnswer(question, text)).catch((error) => {
      this.hub.log.error("could not record question answer", { error: describeError(error) });
    });
    return true;
  }

  async answer(request, values) {
    if (request.done) return;
    request.waitingSince = this.hub.now();
    request.answers[request.index] = values;
    await this.closeMessage(request, `✅ ${escapeHtml(truncate(values.join(", "), 300))}`);
    request.index += 1;
    if (request.index < request.questions.length) {
      await this.show(request);
      return;
    }
    request.done = true;
    this.requests.delete(request.id);
    this.dropButtons(request);
    request.resolve(request.answers);
  }

  /** Ends a request that was settled elsewhere (opencode UI, dismissal, interruption). */
  finish(request, status) {
    if (request.done) return;
    request.done = true;
    request.finalStatus = status;
    this.requests.delete(request.id);
    if (request.messageId) {
      this.closeMessage(request, status).catch(() => {});
    } else {
      this.dropButtons(request);
    }
  }

  async closeMessage(request, status) {
    this.dropButtons(request);
    if (!request.messageId) return;
    try {
      await this.hub.editMessage(request.messageId, `${request.html}\n\n${status}`);
    } catch (error) {
      this.hub.log.warn("could not update question message", { error: describeError(error) });
    }
  }

  dropButtons(request) {
    for (const data of request.buttons) this.hub.dropButton(data);
    request.buttons = [];
  }

  cancelAll(status) {
    for (const request of [...this.requests.values()]) this.finish(request, status);
  }

  /**
   * The user is away: questions left unanswered for the decision timeout stop waiting.
   * Answers already given are kept; the agent decides the rest (see timeoutResult).
   */
  expire() {
    const hub = this.hub;
    if (!hub.decisionTimeoutMs) return;
    for (const request of [...this.requests.values()]) {
      if (request.done || hub.now() - request.waitingSince < hub.decisionTimeoutMs) continue;
      // No form yet: opencode is still asking for the "question" permission, which has its own timeout.
      if (!request.shown && [...hub.permissions.values()].some((pending) => pending.sessionID === request.sessionID)) continue;
      request.timedOut = true;
      this.finish(
        request,
        `⏰ <b>No answer for ${hub.config.decisionTimeoutMinutes} min.</b> The agent was told to go with its recommended options and note them in ${DECISIONS_FILE}.`,
      );
      hub.log.info("question closed automatically: nobody answered in time", { sessionID: request.sessionID });
      request.resolve(request.answers);
    }
  }
}

function normalizeQuestion(question) {
  const options = Array.isArray(question?.options) ? question.options : [];
  return {
    header: typeof question?.header === "string" ? question.header : "",
    question: String(question?.question ?? ""),
    multiple: question?.multiple === true,
    options: options
      .map((option) => ({
        label: String(option?.label ?? "").trim(),
        description: typeof option?.description === "string" ? option.description : "",
      }))
      .filter((option) => option.label)
      .slice(0, 20),
  };
}

/**
 * "2" picks option 2, an option's label picks that option, "1, 3" picks several
 * options for a multi-select question; anything else is a free-form answer.
 */
export function parseTextAnswer(question, text) {
  const trimmed = String(text).trim();
  const count = question.options.length;
  if (question.multiple) {
    if (/^\d+(\s*[,\s]\s*\d+)*$/.test(trimmed)) {
      const picks = [...new Set(trimmed.split(/[\s,]+/).map(Number))];
      if (picks.every((n) => n >= 1 && n <= count)) return picks.sort((a, b) => a - b).map((n) => question.options[n - 1].label);
    }
    return [trimmed];
  }
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 1 && n <= count) return [question.options[n - 1].label];
  }
  const match = question.options.find((option) => option.label.toLowerCase() === trimmed.toLowerCase());
  return [match ? match.label : trimmed];
}

/** Same output as opencode's own question tool (core/src/tool/plugin/question.ts). */
export function toolResult(questions, answers) {
  const normalized = questions.map((_, i) => (Array.isArray(answers[i]) ? answers[i].map(String) : []));
  const formatted = questions
    .map((question, i) => `"${question.question}"="${normalized[i].length ? normalized[i].join(", ") : "Unanswered"}"`)
    .join(", ");
  return {
    output: { answers: normalized },
    content: `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`,
    metadata: { answers: normalized },
  };
}

/**
 * Result for questions the user never answered: instead of a dismissal, which stops
 * the run, the agent is told to decide by itself and to log what it decided.
 */
export function timeoutResult(questions, answers, minutes) {
  const normalized = questions.map((_, i) => (Array.isArray(answers[i]) ? answers[i].map(String) : []));
  const quote = (i) => `"${questions[i].question}"`;
  const answered = normalized.flatMap((answer, i) => (answer.length ? [`${quote(i)}="${answer.join(", ")}"`] : []));
  const open = normalized.flatMap((answer, i) => (answer.length ? [] : [quote(i)]));
  const content = [
    `The user is away and did not answer within ${minutes} min. Do not wait for them and do not ask again.`,
    answered.length > 0 ? `The user answered: ${answered.join(", ")}.` : "",
    open.length > 0 ? `Unanswered: ${open.join(", ")}.` : "",
    "For each unanswered question go with the option you recommended (use your best judgement where you recommended none) and continue with the task.",
    `Record each of these decisions in ${DECISIONS_FILE} in the project's root directory (create the file, or append to it): ` +
      "the question, the options, what you chose and why, so the user can review them later. " +
      "If you cannot write that file, list the decisions in your final reply instead.",
  ];
  return { output: { answers: normalized }, content: content.filter(Boolean).join("\n"), metadata: { answers: normalized } };
}
