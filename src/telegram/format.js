/**
 * Helpers for Telegram's HTML parse mode.
 *
 * Rule of thumb: build HTML only from raw text through these helpers, and never
 * truncate or split HTML itself. Cutting inside a tag or entity makes Telegram
 * reject the entire message ("can't parse entities").
 */

/** Telegram counts 4096 visible characters per message; chunks leave room for a header line. */
export const MESSAGE_LIMIT = 4096;
export const CHUNK_LIMIT = 3500;
export const MAX_CHUNKS = 4;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Inverse of the HTML we generate; used for the plain-text fallback when Telegram rejects markup. */
export function htmlToPlain(html) {
  return String(html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Slice that never splits a UTF-16 surrogate pair (half an emoji makes the request invalid). */
export function safeSlice(text, end) {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, end - 1) : text.slice(0, end);
}

export function truncate(value, max) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return safeSlice(text, Math.max(0, max - 1)) + "…";
}

/** Keeps the end of the text; the last lines of command output are usually the interesting ones. */
export function truncateStart(value, max) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  let start = text.length - Math.max(0, max - 1);
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return "…" + text.slice(start);
}

/**
 * Conservative Markdown -> Telegram HTML: fenced code blocks, inline code, **bold**,
 * headings, bullet lists, tables (as monospace) and http(s) links. Everything else is
 * escaped verbatim, so the output is always well-formed.
 */
export function markdownToHtml(markdown) {
  const source = String(markdown ?? "");
  const fence = /```([^\n`]*)\n?([\s\S]*?)(?:\n?```|$)/g;
  let html = "";
  let last = 0;
  for (const match of source.matchAll(fence)) {
    html += blockToHtml(source.slice(last, match.index));
    html += codeBlock(match[2], match[1]);
    last = match.index + match[0].length;
  }
  return html + blockToHtml(source.slice(last));
}

function codeBlock(body, info) {
  let language = info.trim();
  let code = body;
  // "```some text```" on one line: the "info string" is really code.
  if (language && !/^[\w+#.-]{1,24}$/.test(language)) {
    code = language + (code ? "\n" + code : "");
    language = "";
  }
  code = code.replace(/\n+$/, "");
  if (!code) return "";
  const inner = escapeHtml(code);
  return language ? `<pre><code class="language-${language}">${inner}</code></pre>` : `<pre>${inner}</pre>`;
}

function blockToHtml(text) {
  if (!text) return "";
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (isTableLine(lines[i]) && isTableLine(lines[i + 1] ?? "")) {
      const table = [];
      while (i < lines.length && isTableLine(lines[i])) table.push(lines[i++]);
      i--;
      out.push(`<pre>${escapeHtml(table.join("\n"))}</pre>`);
      continue;
    }
    out.push(lineToHtml(lines[i]));
  }
  return out.join("\n");
}

function isTableLine(line) {
  return /^\s*\|.*\|\s*$/.test(line);
}

function lineToHtml(line) {
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
  // Headings drop inner markup instead of nesting tags inside <b>.
  if (heading) return `<b>${escapeHtml(heading[1].replace(/[*`]/g, ""))}</b>`;
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inlineToHtml(bullet[2])}`;
  return inlineToHtml(line);
}

function inlineToHtml(text) {
  // Code spans are split out first so their content is never read as markup.
  return text
    .split(/(`[^`\n]+`)/g)
    .map((part, index) => {
      if (index % 2 === 1) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "<b>$1</b>")
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
    })
    .join("");
}

/**
 * Splits raw Markdown into chunks of at most `limit` characters, preferring paragraph,
 * then line, then word boundaries. A code fence cut by a split is closed at the end of
 * one chunk and reopened at the start of the next, so each chunk renders on its own.
 */
export function splitMarkdown(markdown, limit = CHUNK_LIMIT) {
  const text = String(markdown ?? "");
  if (text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  let openFence = null;
  while (rest.length > 0) {
    const prefix = openFence === null ? "" : "```" + openFence + "\n";
    const budget = Math.max(200, limit - prefix.length - 4);
    const { cut, skip } = rest.length <= budget ? { cut: rest.length, skip: 0 } : findBreak(rest, budget);
    let piece = prefix + rest.slice(0, cut);
    rest = rest.slice(cut + skip);
    openFence = unclosedFence(piece);
    if (openFence !== null && rest.length > 0) piece += "\n```";
    chunks.push(piece);
  }
  return chunks;
}

function findBreak(text, budget) {
  const window = safeSlice(text, budget);
  for (const separator of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(separator);
    if (at > budget * 0.5) return { cut: at, skip: separator.length };
  }
  return { cut: window.length, skip: 0 };
}

function unclosedFence(piece) {
  const fence = /```([^\n`]*)/g;
  let open = null;
  for (const match of piece.matchAll(fence)) open = open === null ? match[1].trim() : null;
  return open;
}

/**
 * Joins complete HTML lines while their visible length fits `budget`, then notes how
 * many were left out. Whole lines are dropped, never cut, so the markup stays valid.
 */
export function fitLines(lines, budget = 3600, separator = "\n") {
  const out = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const size = htmlToPlain(lines[i]).length + separator.length;
    if (used + size > budget) {
      out.push(`<i>… and ${lines.length - i} more</i>`);
      break;
    }
    out.push(lines[i]);
    used += size;
  }
  return out.join(separator);
}

export function projectName(directory) {
  if (!directory) return "unknown";
  const parts = String(directory).split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? String(directory);
}

/** Forum topic names are limited to 128 characters. */
export function topicName(project, title) {
  return truncate(`${project} — ${title?.trim() || "new session"}`, 128);
}

export function timeAgo(timestamp, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function formatDate(timestamp) {
  if (!Number.isFinite(timestamp)) return "?";
  return new Date(timestamp).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function formatCost(value) {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(value < 1 ? 4 : 2)}` : "?";
}

export function formatCount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}
