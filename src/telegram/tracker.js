/**
 * Live, in-memory view of the sessions this process is running, built only from
 * opencode's event stream (the v2 plugin API has no "read messages" call):
 *   - the final assistant text of the current run (sent when the run finishes)
 *   - latest reasoning / tool call / text for /peek
 *   - busy/idle state
 */
export class Tracker {
  constructor({ limit = 300, now = Date.now } = {}) {
    this.limit = limit;
    this.now = now;
    this.sessions = new Map();
  }

  get(sessionID) {
    return this.sessions.get(sessionID);
  }

  ensure(sessionID) {
    let state = this.sessions.get(sessionID);
    if (state) {
      // Re-insert so Map order doubles as least-recently-used order.
      this.sessions.delete(sessionID);
    } else {
      state = {
        id: sessionID,
        local: false,
        busy: false,
        runStartedAt: 0,
        runEndedAt: 0,
        outcome: null,
        final: { messageID: null, parts: new Map() },
        thoughts: null,
        tool: null,
        text: null,
        toolNames: new Map(),
        activityAt: 0,
      };
    }
    this.sessions.set(sessionID, state);
    this.prune();
    return state;
  }

  /** Sessions whose events this process has seen are run by this process. */
  markLocal(sessionID) {
    this.ensure(sessionID).local = true;
  }

  isLocal(sessionID) {
    return this.sessions.get(sessionID)?.local === true;
  }

  runStarted(sessionID) {
    const state = this.ensure(sessionID);
    state.local = true;
    state.busy = true;
    state.runStartedAt = this.now();
    state.outcome = null;
    state.final = { messageID: null, parts: new Map() };
    state.activityAt = state.runStartedAt;
  }

  /** Marks the run finished and returns its final assistant text ("" if it produced none). */
  runEnded(sessionID, outcome) {
    const state = this.ensure(sessionID);
    state.busy = false;
    state.runEndedAt = this.now();
    state.outcome = outcome;
    return this.finalText(sessionID);
  }

  /** Text parts of the latest assistant message that had text; each step starts a new message. */
  textEnded(sessionID, messageID, ordinal, text) {
    if (typeof text !== "string") return;
    const state = this.ensure(sessionID);
    if (state.final.messageID !== messageID) state.final = { messageID, parts: new Map() };
    state.final.parts.set(Number(ordinal) || 0, text);
    state.text = text;
    state.activityAt = this.now();
  }

  finalText(sessionID) {
    const parts = this.sessions.get(sessionID)?.final.parts;
    if (!parts) return "";
    return [...parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text.trim())
      .filter(Boolean)
      .join("\n\n");
  }

  reasoning(sessionID, text) {
    if (typeof text !== "string" || !text.trim()) return;
    const state = this.ensure(sessionID);
    state.thoughts = text;
    state.activityAt = this.now();
  }

  toolNamed(sessionID, callID, name) {
    const names = this.ensure(sessionID).toolNames;
    names.set(callID, String(name ?? "tool"));
    if (names.size > 50) names.delete(names.keys().next().value);
  }

  toolCalled(sessionID, callID, input) {
    const state = this.ensure(sessionID);
    state.tool = { id: callID, name: state.toolNames.get(callID) ?? "tool", input, status: "running", output: "" };
    state.activityAt = this.now();
  }

  toolFinished(sessionID, callID, status, output) {
    const state = this.ensure(sessionID);
    if (state.tool?.id !== callID) return;
    state.tool.status = status;
    state.tool.output = output ?? "";
    state.activityAt = this.now();
  }

  busySessions() {
    return [...this.sessions.values()].filter((state) => state.busy);
  }

  forget(sessionID) {
    this.sessions.delete(sessionID);
  }

  prune() {
    for (const [id, state] of this.sessions) {
      if (this.sessions.size <= this.limit) break;
      if (!state.busy) this.sessions.delete(id);
    }
  }
}

/** Flattens tool result content (text blocks, file references, ...) into display text. */
export function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (item?.type === "text" && typeof item.text === "string") return item.text;
      if (item?.type === "file") return `[file ${item.name ?? item.uri ?? ""}]`.trim();
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
