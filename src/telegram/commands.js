import { describeError } from "../shared/log.js";
import {
  escapeHtml,
  fitLines,
  formatCost,
  formatCount,
  formatDate,
  projectName,
  timeAgo,
  truncate,
  truncateStart,
} from "./format.js";
import { modelCommand } from "./model-menu.js";

/**
 * Telegram bot commands. Other features (e.g. the planned RunPod module) register
 * their own commands through `hub.commands.add(...)`.
 *
 * A definition is { name, description, usage?, scope, run(c) }:
 *   scope "global"  - runs in the process that polls Telegram
 *   scope "session" - needs a target session and runs in the process that owns it
 *                     (c.sessionID is set; the target comes from the topic, or from
 *                     the first argument when `targetArg` is true)
 */
export class CommandRegistry {
  constructor() {
    this.commands = new Map();
  }

  add(definition) {
    if (!/^[a-z0-9_]{1,32}$/.test(definition.name)) throw new Error(`invalid command name: ${definition.name}`);
    this.commands.set(definition.name, { scope: "global", ...definition });
  }

  get(name) {
    return this.commands.get(name);
  }

  list() {
    return [...this.commands.values()];
  }

  /** Command list for Telegram's "/" menu (setMyCommands). */
  menu() {
    return this.list().map((command) => ({ command: command.name, description: truncate(command.description, 256) }));
  }
}

/**
 * Parses "/name@bot args". Returns null for plain text and { otherBot: true } for another
 * bot's command. Hyphens are accepted so opencode commands like /code-review pass through.
 */
export function parseCommand(text, botUsername) {
  const match = /^\/([A-Za-z0-9_-]{1,64})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
  if (!match) return null;
  if (match[2] && botUsername && match[2].toLowerCase() !== botUsername.toLowerCase()) return { otherBot: true };
  return { name: match[1].toLowerCase(), args: (match[3] ?? "").trim() };
}

export function registerBuiltinCommands(registry) {
  registry.add({ name: "help", description: "Show available commands", run: cmdHelp });
  registry.add({ name: "status", description: "Bridge status, projects and running sessions", run: cmdStatus });
  registry.add({
    name: "sessions",
    usage: "[filter] [--limit N] [--all]",
    description: "List recent sessions",
    run: cmdSessions,
  });
  registry.add({ name: "session", usage: "<slug|id>", description: "Show session details", run: cmdSession });
  registry.add({
    name: "new",
    usage: "[project] [first prompt]",
    description: "Start a new session (optionally with a first prompt)",
    run: cmdNew,
  });
  registry.add({
    name: "peek",
    usage: "[slug]",
    description: "What the agent is doing right now",
    scope: "session",
    targetArg: true,
    run: cmdPeek,
  });
  registry.add({
    name: "stop",
    usage: "[slug]",
    description: "Interrupt the running agent",
    scope: "session",
    targetArg: true,
    run: cmdStop,
  });
  registry.add({
    name: "model",
    usage: "[provider/model]",
    description: "Show or switch this session's model",
    scope: "session",
    run: (c) => modelCommand(c.hub, c),
  });
  registry.add({ name: "agents", description: "List agents", run: cmdAgents });
  registry.add({ name: "mcps", description: "List MCP servers and their status", run: cmdMcps });
  registry.add({ name: "skills", description: "List skills", run: cmdSkills });
  registry.add({
    name: "archive",
    usage: "[slug] | --list",
    description: "Close a session's topic (Telegram only)",
    run: cmdArchive,
  });
  registry.add({ name: "resume", usage: "[slug]", description: "Reopen an archived topic", run: cmdResume });
}

/** Finds a known session by slug, full id, or id suffix (at least 6 characters). */
export function findSession(hub, reference) {
  const needle = String(reference ?? "").trim().toLowerCase();
  if (!needle) return undefined;
  const sessions = hub.store.listSessions();
  return (
    sessions.find((s) => s.slug?.toLowerCase() === needle) ??
    sessions.find((s) => s.id.toLowerCase() === needle) ??
    (needle.length >= 6 ? sessions.find((s) => s.id.toLowerCase().endsWith(needle)) : undefined)
  );
}

function sessionRef(session) {
  return session.slug || session.id;
}

async function cmdHelp(c) {
  const lines = c.hub.commands.list().map((command) => {
    const usage = command.usage ? ` ${escapeHtml(command.usage)}` : "";
    return `/${command.name}${usage} — ${escapeHtml(command.description)}`;
  });
  await c.reply(
    [
      "<b>Commands</b>",
      fitLines(lines, 3300),
      "<i>Any other message in a session topic is sent to that session. Other /commands run the matching opencode command (e.g. /review) when one exists.</i>",
    ].join("\n\n"),
  );
}

async function cmdStatus(c) {
  const hub = c.hub;
  const lines = ["<b>opencode · Telegram bridge</b>"];
  lines.push(`Notifications: ${hub.paused ? "🔕 paused (/telegram-resume in opencode)" : "🔔 on"}`);
  lines.push(`Telegram poller: ${hub.isLeader ? `this process (pid ${hub.pid})` : `another process (${hub.lock.holder()?.pid ?? "?"})`}`);

  const instances = hub.instances();
  lines.push(`\n<b>Projects loaded</b> (${instances.length})`);
  for (const instance of instances) lines.push(`• ${escapeHtml(instance.project)} — <code>${escapeHtml(instance.directory)}</code>`);

  const busy = hub.tracker.busySessions();
  lines.push(`\n<b>Running now</b> (${busy.length})`);
  for (const state of busy.slice(0, 15)) {
    const info = hub.store.session(state.id) ?? { id: state.id };
    lines.push(`🔄 <code>${escapeHtml(sessionRef({ id: state.id, ...info }))}</code> ${escapeHtml(truncate(info.title ?? "", 50))} · ${timeAgo(state.runStartedAt, hub.now())}`);
  }

  const roots = hub.store.listSessions().filter((s) => !s.parentID);
  const footer = `\nKnown sessions: ${roots.length} · topics: ${hub.store.topics.size}`;
  await c.reply(`${fitLines(lines, 3400)}\n${footer}`);
}

async function cmdSessions(c) {
  const hub = c.hub;
  const words = c.args.split(/\s+/).filter(Boolean);
  let limit = 10;
  let all = false;
  const filters = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--all") all = true;
    else if (words[i] === "--limit" && words[i + 1]) limit = Math.min(Math.max(parseInt(words[++i], 10) || 10, 1), 50);
    else filters.push(words[i].toLowerCase());
  }
  const sessions = hub.store
    .listSessions()
    .filter((s) => !s.parentID)
    .filter((s) => all || !hub.store.topic(s.id)?.archived)
    .filter((s) => {
      const haystack = `${s.slug ?? ""} ${s.title ?? ""} ${projectName(s.directory)}`.toLowerCase();
      return filters.every((word) => haystack.includes(word));
    })
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (sessions.length === 0) return c.reply("No sessions found. The bridge learns about sessions as they run.");

  const lines = [`<b>Sessions</b> (${Math.min(limit, sessions.length)} of ${sessions.length})`];
  for (const session of sessions.slice(0, limit)) {
    const busy = hub.tracker.get(session.id)?.busy;
    const topic = hub.store.topic(session.id);
    const link = topic ? hub.topicLink(topic.threadId) : null;
    const extras = [escapeHtml(projectName(session.directory)), `${timeAgo(session.updatedAt ?? session.createdAt ?? 0, hub.now())} ago`];
    if (topic?.archived) extras.push("archived");
    if (link) extras.push(`<a href="${link}">topic</a>`);
    lines.push(`${busy ? "🔄" : "•"} <code>${escapeHtml(sessionRef(session))}</code> <b>${escapeHtml(truncate(session.title ?? "untitled", 60))}</b>\n    ${extras.join(" · ")}`);
  }
  await c.reply(fitLines(lines));
}

async function cmdSession(c) {
  const hub = c.hub;
  const known = c.args ? findSession(hub, c.args.split(/\s+/)[0]) : c.rootID ? { id: c.rootID, ...hub.store.session(c.rootID) } : null;
  if (!known) return c.reply(c.args ? `Session not found: <code>${escapeHtml(c.args)}</code>` : "Usage: /session &lt;slug|id&gt;");

  let live = null;
  const instance = await hub.instanceForSession(known.id);
  try {
    live = instance ? await instance.ctx.session.get({ sessionID: known.id }) : null;
  } catch (error) {
    hub.log.debug("session.get failed", { error: describeError(error) });
  }

  const title = live?.title ?? known.title ?? "untitled";
  const directory = live?.location?.directory ?? known.directory;
  const state = hub.tracker.get(known.id);
  const lines = [`<b>${escapeHtml(title)}</b>`];
  lines.push(`${known.slug ? `<code>${escapeHtml(known.slug)}</code> · ` : ""}<code>${escapeHtml(known.id)}</code>`);
  lines.push(`Project: ${escapeHtml(projectName(directory))} — <code>${escapeHtml(directory ?? "?")}</code>`);
  if (known.parentID ?? live?.parentID) lines.push(`Subagent of <code>${escapeHtml(known.parentID ?? live.parentID)}</code>`);
  const status = state?.busy ? `🔄 running for ${timeAgo(state.runStartedAt, hub.now())}` : "💤 idle";
  const outcome = live?.outcome ?? state?.outcome;
  lines.push(`Status: ${status}${outcome ? ` · last run ${escapeHtml(outcome)}` : ""}`);
  if (live?.model) lines.push(`Model: <code>${escapeHtml(`${live.model.providerID}/${live.model.id}`)}</code>`);
  if (live?.agent) lines.push(`Agent: ${escapeHtml(live.agent)}`);
  if (live?.tokens) {
    const t = live.tokens;
    lines.push(`Cost: ${formatCost(live.cost)} · tokens in ${formatCount(t.input)} / out ${formatCount(t.output)} / cache ${formatCount((t.cache?.read ?? 0) + (t.cache?.write ?? 0))}`);
  }
  const created = live?.time?.created ?? known.createdAt;
  const updated = live?.time?.updated ?? known.updatedAt;
  lines.push(`Created: ${formatDate(Number(created))} · updated ${timeAgo(Number(updated), hub.now())} ago`);
  const topic = hub.store.topic(known.id);
  if (topic) {
    const link = hub.topicLink(topic.threadId);
    lines.push(`Topic: ${link ? `<a href="${link}">open</a>` : `#${topic.threadId}`}${topic.archived ? " (archived)" : ""}`);
  }
  await c.reply(lines.join("\n"));
}

async function cmdPeek(c) {
  const hub = c.hub;
  const state = hub.tracker.get(c.sessionID);
  const info = await hub.sessionInfo(c.sessionID);
  const lines = [`👀 <b>${escapeHtml(truncate(info.title ?? "Session", 80))}</b>`];
  if (!state) {
    lines.push("<i>No activity seen since the plugin started.</i>");
    return c.reply(lines.join("\n"));
  }
  lines.push(
    state.busy
      ? `🔄 running for ${timeAgo(state.runStartedAt, hub.now())}, last activity ${timeAgo(state.activityAt, hub.now())} ago`
      : `💤 idle${state.runEndedAt ? `, finished ${timeAgo(state.runEndedAt, hub.now())} ago` : ""}`,
  );
  if (state.thoughts) lines.push(`\n💭 <i>${escapeHtml(truncateStart(state.thoughts.trim(), 600))}</i>`);
  if (state.tool) {
    const input = typeof state.tool.input === "string" ? state.tool.input : JSON.stringify(state.tool.input ?? {});
    lines.push(`\n🔧 <b>${escapeHtml(state.tool.name)}</b> <i>(${escapeHtml(state.tool.status)})</i>`);
    if (input && input !== "{}") lines.push(`<code>${escapeHtml(truncate(input.replace(/\s+/g, " "), 300))}</code>`);
    if (state.tool.output) lines.push(`<pre>${escapeHtml(truncateStart(String(state.tool.output).trim(), 700))}</pre>`);
  }
  if (state.text) lines.push(`\n📝 ${escapeHtml(truncateStart(state.text.trim(), 700))}`);
  await c.reply(lines.join("\n"));
}

async function cmdStop(c) {
  const hub = c.hub;
  const instance = await hub.instanceForSession(c.sessionID);
  if (!instance) return c.reply("opencode is not available right now.");
  try {
    const result = await instance.ctx.session.interrupt({ sessionID: c.sessionID });
    await c.reply(result?.interrupted ? "⏹️ Stopped." : "Nothing is running in this session.");
  } catch (error) {
    await c.reply(`❌ Could not stop: ${escapeHtml(describeError(error))}`);
  }
}

async function cmdNew(c) {
  const hub = c.hub;
  const words = c.args.split(/\s+/).filter(Boolean);
  const projects = hub.knownProjects();
  let directory = null;
  let prompt = c.args;
  const named = words[0] ? projects.get(words[0].toLowerCase()) : undefined;
  if (named) {
    directory = named;
    prompt = c.args.slice(words[0].length).trim();
  } else if (c.rootID) {
    directory = (await hub.sessionInfo(c.rootID)).directory ?? null;
  } else if (projects.size === 1) {
    directory = [...projects.values()][0];
  }
  if (!directory) {
    const names = [...projects.keys()].map((name) => `• ${escapeHtml(name)}`).join("\n");
    return c.reply(`Which project?\n/new &lt;project&gt; [first prompt]\n\n${names || "<i>No projects known yet: open opencode in a project first.</i>"}`);
  }

  const instance = hub.instanceFor(directory);
  if (!instance) return c.reply("opencode is not available right now.");
  let session;
  try {
    session = await instance.ctx.session.create({ location: { directory } });
  } catch (error) {
    return c.reply(`❌ Could not create a session: ${escapeHtml(describeError(error))}`);
  }
  await hub.rememberSession(session.id, {
    title: session.title,
    directory: session.location?.directory ?? directory,
    parentID: null,
  });
  const threadId = await hub.ensureTopic(session.id);
  await hub.sendToSession(
    session.id,
    `🆕 <b>New session</b> in <code>${escapeHtml(projectName(directory))}</code>.${prompt ? "" : " Send a message here to start."}`,
  );
  if (prompt) await hub.prompt(session.id, prompt, { threadId, messageId: null });
  if (threadId && threadId !== c.inbound.threadId) {
    const link = hub.topicLink(threadId);
    await c.reply(`✅ Created${link ? `: <a href="${link}">open topic</a>` : "."}`);
  }
}

async function projectList(c, kind) {
  const instance = await c.instance();
  if (!instance) {
    await c.reply("opencode is not available right now.");
    return null;
  }
  try {
    const result = await instance.ctx[kind].list();
    const data = Array.isArray(result) ? result : result?.data;
    return { instance, items: Array.isArray(data) ? data : [] };
  } catch (error) {
    await c.reply(`❌ Could not list ${kind}: ${escapeHtml(describeError(error))}`);
    return null;
  }
}

async function cmdAgents(c) {
  const list = await projectList(c, "agent");
  if (!list) return;
  const rank = { primary: 0, all: 1, subagent: 2 };
  const agents = list.items
    .filter((agent) => !agent.hidden)
    .sort((a, b) => (rank[a.mode] ?? 3) - (rank[b.mode] ?? 3) || String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)));
  if (agents.length === 0) return c.reply("No agents configured.");
  const lines = agents.map((agent) => {
    const description = agent.description ? `\n    ${escapeHtml(truncate(agent.description, 120))}` : "";
    return `<b>${escapeHtml(agent.name ?? agent.id)}</b> <i>(${escapeHtml(agent.mode ?? "?")})</i>${description}`;
  });
  await c.reply(`<b>Agents</b> · ${escapeHtml(list.instance.project)}\n\n${fitLines(lines)}`);
}

async function cmdMcps(c) {
  const list = await projectList(c, "mcp");
  if (!list) return;
  if (list.items.length === 0) return c.reply("No MCP servers configured.");
  const icons = { connected: "✅", pending: "⏳", disabled: "⏸️", failed: "❌", needs_auth: "🔑" };
  const lines = list.items
    .slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((server) => {
      const status = typeof server.status === "string" ? server.status : server.status?.status ?? "unknown";
      const error = server.status?.error ? `\n    ${escapeHtml(truncate(String(server.status.error), 150))}` : "";
      return `${icons[status] ?? "•"} <b>${escapeHtml(server.name)}</b> <i>(${escapeHtml(status)})</i>${error}`;
    });
  await c.reply(`<b>MCP servers</b> · ${escapeHtml(list.instance.project)}\n\n${fitLines(lines)}`);
}

async function cmdSkills(c) {
  const list = await projectList(c, "skill");
  if (!list) return;
  if (list.items.length === 0) return c.reply("No skills available.");
  const lines = list.items
    .slice()
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((skill) => `<b>${escapeHtml(skill.name)}</b>${skill.description ? `\n    ${escapeHtml(truncate(skill.description, 120))}` : ""}`);
  await c.reply(`<b>Skills</b> (${list.items.length}) · ${escapeHtml(list.instance.project)}\n\n${fitLines(lines)}`);
}

async function cmdArchive(c) {
  const hub = c.hub;
  if (c.args === "--list") {
    const archived = hub.store
      .listSessions()
      .filter((s) => hub.store.topic(s.id)?.archived)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (archived.length === 0) return c.reply("No archived topics.");
    const lines = archived.map((s) => `• <code>${escapeHtml(sessionRef(s))}</code> ${escapeHtml(truncate(s.title ?? "untitled", 60))}`);
    return c.reply(`<b>Archived topics</b>\n${fitLines(lines)}\n\n/resume &lt;slug&gt; reopens one.`);
  }
  const sessionID = c.args ? findSession(hub, c.args.split(/\s+/)[0])?.id : c.rootID;
  if (!sessionID) return c.reply(c.args ? `Session not found: <code>${escapeHtml(c.args)}</code>` : "Usage: /archive [slug] (inside a topic: archives it)");
  if (!hub.store.topic(sessionID)) return c.reply("That session has no topic.");
  await c.reply("🗄️ Archived. The topic reopens by itself when the session runs again, or with /resume.");
  await hub.archiveTopic(sessionID);
}

async function cmdResume(c) {
  const hub = c.hub;
  const session = c.args ? findSession(hub, c.args.split(/\s+/)[0]) : c.rootID ? { id: c.rootID } : null;
  if (!session) return c.reply(c.args ? `Session not found: <code>${escapeHtml(c.args)}</code>` : "Usage: /resume &lt;slug&gt; (or send /resume inside the archived topic)");
  const topic = hub.store.topic(session.id);
  if (!topic?.archived) return c.reply("That topic is not archived.");
  await hub.reopenTopic(session.id);
  const link = hub.topicLink(topic.threadId);
  await c.reply(`📂 Reopened${link ? `: <a href="${link}">open topic</a>` : "."}`);
}
