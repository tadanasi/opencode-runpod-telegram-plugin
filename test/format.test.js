import assert from "node:assert/strict";
import { test } from "node:test";
import {
  escapeHtml,
  htmlToPlain,
  markdownToHtml,
  projectName,
  safeSlice,
  splitMarkdown,
  topicName,
  truncate,
  truncateStart,
} from "../src/telegram/format.js";

/** Minimal well-formedness check: every opened tag is closed in order. */
function assertBalanced(html) {
  const stack = [];
  for (const match of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (match[1]) assert.equal(stack.pop(), match[2], `unbalanced </${match[2]}> in ${html}`);
    else stack.push(match[2]);
  }
  assert.deepEqual(stack, [], `unclosed tags in ${html}`);
}

test("escapeHtml escapes markup characters", () => {
  assert.equal(escapeHtml(`<b>"x" & y</b>`), "&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;");
  assert.equal(htmlToPlain(escapeHtml(`a < b && "c"`)), `a < b && "c"`);
});

test("truncation never splits a surrogate pair", () => {
  const text = "ab😀cd";
  assert.equal(safeSlice(text, 3), "ab");
  assert.equal(truncate("hello world", 6), "hello…");
  assert.equal(truncateStart("hello world", 6), "…world");
  assert.ok(!/[\ud800-\udbff]$/.test(truncate("x😀😀😀", 3).slice(0, -1)));
});

test("markdownToHtml converts code, bold, headings, lists and links safely", () => {
  const html = markdownToHtml(
    "# Title with `code`\n\nSome **bold** and `a<b>` text\n- item one\n* item two\n\n```js\nconst x = a < b && c;\n```\n[docs](https://example.com/a?b=1&c=2)",
  );
  assert.match(html, /<b>Title with code<\/b>/);
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<code>a&lt;b&gt;<\/code>/);
  assert.match(html, /• item one/);
  assert.match(html, /<pre><code class="language-js">const x = a &lt; b &amp;&amp; c;<\/code><\/pre>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1&amp;c=2">docs<\/a>/);
  assertBalanced(html);
});

test("markdownToHtml leaves raw HTML and odd markdown inert", () => {
  const html = markdownToHtml("<script>alert(1)</script> **unclosed and `tick\n```\nunclosed fence <b>");
  assert.ok(!html.includes("<script>"));
  assertBalanced(html);
  assert.match(html, /<pre>unclosed fence &lt;b&gt;<\/pre>/);
});

test("markdownToHtml renders tables as monospace", () => {
  const html = markdownToHtml("| a | b |\n|---|---|\n| 1 | 2 |");
  assert.equal(html, "<pre>| a | b |\n|---|---|\n| 1 | 2 |</pre>");
});

test("splitMarkdown keeps chunks under the limit and code fences balanced", () => {
  const code = Array.from({ length: 200 }, (_, i) => `line ${i} of some code`).join("\n");
  const text = `Intro paragraph.\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro.`;
  const chunks = splitMarkdown(text, 1000);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 1000, `chunk too long: ${chunk.length}`);
    assert.equal((chunk.match(/```/g) ?? []).length % 2, 0, "unbalanced fence");
    assertBalanced(markdownToHtml(chunk));
  }
  assert.ok(chunks[1].startsWith("```ts\n"));
  assert.equal(splitMarkdown("short", 1000).length, 1);
});

test("project and topic names", () => {
  assert.equal(projectName("C:\\Users\\me\\Work\\shop"), "shop");
  assert.equal(projectName("/home/me/shop/"), "shop");
  assert.equal(topicName("shop", ""), "shop — new session");
  assert.equal(topicName("shop", "x".repeat(300)).length, 128);
});
