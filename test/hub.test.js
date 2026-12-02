import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlToPlain } from "../src/telegram/format.js";
import {
  CHAT_ID,
  USER_ID,
  buttonPress,
  clock,
  event,
  eventBus,
  fakeOpencode,
  fakeStorage,
  fakeTelegram,
  flush,
  setup,
  testConfig,
  textMessage,
  waitFor,
} from "./helpers.js";

const DIR = "C:\\work\\demo";

/** Pre-binds a session to topic `threadId`, as if an earlier run had created it. */
function bindTopic(storage, sessionID, threadId, extra = {}) {
  storage.map.set(`tg:topic:${sessionID}`, { threadId, name: `demo — ${sessionID}`, archived: false, createdAt: 1 });
  storage.map.set(`tg:thread:${threadId}`, sessionID);
  storage.map.set(`tg:session:${sessionID}`, { title: "Bound", directory: DIR, parentID: null, createdAt: 1, updatedAt: 1, ...extra });
}

function run(bus, sessionID, texts) {
  bus.emit(event("session.execution.started", { sessionID }));
  texts.forEach((text, i) => bus.emit(event("session.text.ended", { sessionID, assistantMessageID: `msg_${i}`, ordinal: 0, text })));
  bus.emit(event("session.execution.succeeded", { sessionID }));
}

test("a finished run posts the last reply into a new topic named after the session", async () => {
  const { telegram, oc, detach } = await setup();
  const sessionID = "ses_finish";
  oc.bus.emit(event("session.created", { sessionID, slug: "brave-otter", title: "Fix login", location: { directory: DIR } }));
  run(oc.bus, sessionID, ["Looking at the code", "All **done**."]);

  const sent = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("All <b>done</b>.")));
  assert.equal(telegram.of("createForumTopic")[0].name, "demo — Fix login");
  assert.equal(sent.message_thread_id, 500);
  assert.equal(sent.parse_mode, "HTML");
  assert.ok(!sent.text.includes("Looking at the code"), "only the final step's text is sent");
  await detach();
});

test("long replies are split into several messages", async () => {
  const { telegram, oc, detach } = await setup();
  const long = Array.from({ length: 200 }, (_, i) => `Paragraph ${i}: ${"words ".repeat(5)}`).join("\n\n");
  run(oc.bus, "ses_long", [long]);
  await waitFor(() => telegram.of("sendMessage").some((p) => p.text.includes("Paragraph 199:")));
  const parts = telegram.of("sendMessage");
  assert.ok(parts.length >= 3);
  assert.ok(parts.every((p) => p.text.length < 4096));
  assert.match(parts[0].text, /Paragraph 0:/);
  assert.equal(telegram.of("sendDocument").length, 0);
  await detach();
});

test("very long replies send the first part plus the full text as a file", async () => {
  const { telegram, oc, detach } = await setup();
  const long = Array.from({ length: 1000 }, (_, i) => `Paragraph ${i}: ${"words ".repeat(5)}`).join("\n\n");
  run(oc.bus, "ses_huge", [long]);
  const file = await waitFor(() => telegram.of("sendDocument")[0]);
  assert.equal(file.message_thread_id, "500");
  assert.match(file.document.name, /^reply-\d+\.md$/);
  assert.equal(telegram.of("sendMessage").length, 1);
  assert.match(telegram.of("sendMessage")[0].text, /full text \(\d+ characters\) is attached/);
  await detach();
});

test("permission prompt: allowed user approves once", async () => {
  const { telegram, oc, detach } = await setup();
  oc.sessions.set("ses_perm", { id: "ses_perm", title: "Deploy", location: { directory: DIR } });
  oc.bus.emit(
    event("permission.asked", {
      id: "per_1",
      sessionID: "ses_perm",
      action: "shell",
      resources: ["git push origin main"],
      save: ["git push *"],
    }),
  );
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  assert.match(prompt.text, /git push origin main/);
  assert.match(prompt.text, /“Always” allows <code>git push \*<\/code>/);
  const [once, always, reject] = prompt.reply_markup.inline_keyboard[0];
  assert.deepEqual([once.text, always.text, reject.text], ["✅ Once", "♾️ Always", "❌ Reject"]);

  telegram.push(buttonPress(once.callback_data));
  await waitFor(() => oc.calls.find(([name]) => name === "permissionReply"));
  assert.deepEqual(oc.calls.find(([name]) => name === "permissionReply")[1], {
    sessionID: "ses_perm",
    requestID: "per_1",
    decision: "once",
  });
  const edited = await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("Allowed once")));
  assert.equal(edited.reply_markup, undefined, "keyboard removed");
  await waitFor(() => telegram.of("answerCallbackQuery").find((p) => p.text === "Allowed once"));

  // The same button cannot be used twice.
  telegram.push(buttonPress(once.callback_data));
  await waitFor(() => telegram.of("answerCallbackQuery").find((p) => /expired/.test(p.text ?? "")));
  assert.equal(oc.calls.filter(([name]) => name === "permissionReply").length, 1);
  await detach();
});

test("permission answered in opencode updates the Telegram message", async () => {
  const { telegram, oc, detach } = await setup();
  oc.bus.emit(event("permission.asked", { id: "per_2", sessionID: "ses_p2", action: "edit", resources: ["a.txt"], save: ["*"] }));
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  assert.match(prompt.text, /“Always” allows every future <code>edit<\/code> request/);
  oc.bus.emit(event("permission.replied", { sessionID: "ses_p2", requestID: "per_2", reply: "reject" }));
  await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("Rejected") && p.text.includes("(in opencode)")));
  await detach();
});

test("edit permissions show the diff", async () => {
  const { telegram, oc, detach } = await setup();
  const patch = "--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-const a = 1 < 2;\n+const a = 2 > 1;";
  oc.bus.emit(
    event("permission.asked", {
      id: "per_3",
      sessionID: "ses_p3",
      action: "edit",
      resources: ["x.js"],
      metadata: { files: [{ file: "x.js", patch, additions: 1, deletions: 1, status: "modified" }] },
    }),
  );
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  assert.match(prompt.text, /<pre><code class="language-diff">[\s\S]*-const a = 1 &lt; 2;/);
  await detach();
});

test("inbound security: other chats, other users, bots and stale messages are ignored", async () => {
  const { telegram, oc, log, detach } = await setup();
  bindTopic(oc.storage, "ses_sec", 777);
  telegram.push(textMessage("from another chat", { threadId: 777, chatId: "-1009999999999" }));
  telegram.push(textMessage("from a stranger", { threadId: 777, userId: 999 }));
  const bot = textMessage("from a bot", { threadId: 777 });
  bot.message.from.is_bot = true;
  telegram.push(bot);
  telegram.push(textMessage("old", { threadId: 777, date: Math.floor(Date.now() / 1000) - 3600 }));
  telegram.push(buttonPress("p:abc:AAAAAAAA", { userId: 999 }));
  telegram.push(buttonPress("p:abc:AAAAAAAA", { chatId: "-1009999999999" }));
  // Sent last: once it is delivered, every update above has been handled.
  telegram.push(textMessage("legit", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name]) => name === "prompt"));
  assert.deepEqual(
    oc.calls.filter(([name]) => name === "prompt").map(([, input]) => input.text),
    ["legit"],
  );
  const answers = telegram.of("answerCallbackQuery");
  assert.equal(answers.length, 2);
  assert.match(answers[0].text, /not allowed/);
  assert.equal(answers[1].text, undefined, "foreign-chat button gets a silent answer");
  const messages = log.entries.map((e) => e.message);
  assert.ok(messages.some((m) => /chat other than telegram.chat_id/.test(m)));
  assert.equal(messages.filter((m) => /message from a user not in allowed_user_ids/.test(m)).length, 1);
  assert.ok(messages.some((m) => /button press from a user not in allowed_user_ids/.test(m)));
  assert.ok(messages.some((m) => /stale message/.test(m)));
  await detach();
});

test("text in a session topic is sent to that session", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_chat", 777);
  telegram.push(textMessage("please also run the tests", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name]) => name === "prompt"));
  assert.deepEqual(oc.calls.find(([name]) => name === "prompt")[1], { sessionID: "ses_chat", text: "please also run the tests" });
  await waitFor(() => telegram.of("setMessageReaction").length === 1);
  await detach();
});

test("replying to a bot message routes to its session when topics are unavailable", async () => {
  const { telegram, oc, detach } = await setup();
  telegram.failNext("createForumTopic", 400, "Bad Request: the chat is not a forum");
  run(oc.bus, "ses_general", ["Answer in General"]);
  const posted = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Answer in General")));
  assert.equal(posted.message_thread_id, undefined);
  const sentId = 100 + telegram.of("sendMessage").indexOf(posted);
  telegram.push(textMessage("follow-up", { replyTo: sentId }));
  await waitFor(() => oc.calls.find(([name, input]) => name === "prompt" && input.text === "follow-up"));
  await detach();
});

test("unknown /commands run the opencode command when it exists, else become prompts", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_cmd", 777);
  telegram.push(textMessage("/review focus on auth", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name]) => name === "command"));
  assert.deepEqual(oc.calls.find(([name]) => name === "command")[1], { sessionID: "ses_cmd", name: "review", text: "focus on auth" });
  telegram.push(textMessage("/unknownthing hi", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name, input]) => name === "prompt" && input.text === "/unknownthing hi"));
  await detach();
});

test("/stop interrupts the topic's session", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_stop", 777);
  telegram.push(textMessage("/stop", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name]) => name === "interrupt"));
  assert.deepEqual(oc.calls.find(([name]) => name === "interrupt")[1], { sessionID: "ses_stop" });
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Stopped")));
  await detach();
});

test("/new <project> <prompt> creates a session with a topic and starts it", async () => {
  const { telegram, oc, detach } = await setup();
  telegram.push(textMessage("/new demo write the release notes"));
  await waitFor(() => oc.calls.find(([name, input]) => name === "prompt" && input.text === "write the release notes"));
  assert.deepEqual(oc.calls.find(([name]) => name === "create")[1], { location: { directory: DIR } });
  assert.equal(telegram.of("createForumTopic")[0].name, "demo — new session");
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("open topic")));
  await detach();
});

test("/model menu switches the session model", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_model", 777);
  oc.sessions.set("ses_model", { id: "ses_model", location: { directory: DIR }, model: { providerID: "acme", id: "big-model" } });
  telegram.push(textMessage("/model", { threadId: 777 }));
  const menu = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  assert.match(menu.text, /acme\/big-model/);
  const providers = menu.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.deepEqual(providers, ["acme (2)", "runpod (1)"], "disabled models are hidden");

  telegram.push(buttonPress(menu.reply_markup.inline_keyboard[0][1].callback_data, { messageId: 100, threadId: 777 }));
  const models = await waitFor(() => telegram.of("editMessageText").find((p) => p.reply_markup));
  const pod = models.reply_markup.inline_keyboard.flat().find((b) => b.text === "Pod Model");
  telegram.push(buttonPress(pod.callback_data, { messageId: 100, threadId: 777 }));
  await waitFor(() => oc.calls.find(([name]) => name === "switchModel"));
  assert.deepEqual(oc.calls.find(([name]) => name === "switchModel")[1], {
    sessionID: "ses_model",
    model: { providerID: "runpod", id: "pod-model" },
  });

  telegram.push(textMessage("/model acme/small-model", { threadId: 777 }));
  await waitFor(() => oc.calls.filter(([name]) => name === "switchModel").length === 2);
  await detach();
});

function questionSetup() {
  const oc = fakeOpencode();
  const ui = { signal: null, resolve: null };
  oc.tools.set("question", {
    execute: (input, context) =>
      new Promise((resolve, reject) => {
        ui.signal = context.signal;
        ui.resolve = resolve;
        context.signal.addEventListener("abort", () => reject(new Error("interrupted")), { once: true });
      }),
  });
  oc.sessions.set("ses_q", { id: "ses_q", title: "Pick DB", location: { directory: DIR } });
  return { oc, ui };
}

const QUESTIONS = {
  questions: [
    { question: "Which database?", header: "Database", options: [{ label: "Postgres", description: "SQL" }, { label: "Mongo", description: "Docs" }] },
  ],
};

function formCreated(callID) {
  return event("form.created", {
    form: { id: "frm_1", sessionID: "ses_q", title: "Questions", metadata: { kind: "question", tool: { messageID: "msg_1", id: callID } }, fields: [] },
  });
}

test("question: shown only after opencode created its form, answered from Telegram", async () => {
  const { oc, ui } = questionSetup();
  const { telegram, detach } = await setup({ opencode: oc });
  const wrapped = oc.tools.get("question").execute;
  const result = wrapped(QUESTIONS, { sessionID: "ses_q", id: "call_1", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  await flush();
  assert.equal(telegram.of("sendMessage").length, 0, "nothing is posted before the question permission passed");

  oc.bus.emit(formCreated("call_1"));
  const question = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  telegram.push(buttonPress(question.reply_markup.inline_keyboard[1][0].callback_data));
  const output = await result;
  assert.deepEqual(output.output, { answers: [["Mongo"]] });
  assert.match(output.content, /"Which database\?"="Mongo"/);
  assert.equal(ui.signal.aborted, true, "the opencode form is cancelled");
  await detach();
});

test("question: answered by typing an option number in the topic", async () => {
  const { oc } = questionSetup();
  const { telegram, detach } = await setup({ opencode: oc });
  const result = oc.tools.get("question").execute(QUESTIONS, { sessionID: "ses_q", id: "call_2", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  oc.bus.emit(formCreated("call_2"));
  const question = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  telegram.push(textMessage("1", { threadId: question.message_thread_id }));
  assert.deepEqual((await result).output, { answers: [["Postgres"]] });
  assert.equal(oc.calls.filter(([name]) => name === "prompt").length, 0, "the answer is not also sent as a prompt");
  await detach();
});

test("question: answered in opencode first", async () => {
  const { oc, ui } = questionSetup();
  const { telegram, detach } = await setup({ opencode: oc });
  const result = oc.tools.get("question").execute(QUESTIONS, { sessionID: "ses_q", id: "call_3", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  oc.bus.emit(formCreated("call_3"));
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  const fromUi = { output: { answers: [["Postgres"]] }, content: "ui" };
  ui.resolve(fromUi);
  assert.equal(await result, fromUi);
  await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("Answered in opencode")));
  await detach();
});

test("question: multi-select with toggles", async () => {
  const { oc } = questionSetup();
  const { telegram, detach } = await setup({ opencode: oc });
  const input = {
    questions: [{ question: "Which checks?", header: "Checks", multiple: true, options: [{ label: "lint", description: "" }, { label: "test", description: "" }, { label: "build", description: "" }] }],
  };
  const result = oc.tools.get("question").execute(input, { sessionID: "ses_q", id: "call_4", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  oc.bus.emit(formCreated("call_4"));
  const question = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which checks?")));
  const rows = question.reply_markup.inline_keyboard;
  telegram.push(buttonPress(rows[2][0].callback_data));
  telegram.push(buttonPress(rows[0][0].callback_data));
  await waitFor(() => telegram.of("editMessageReplyMarkup").length === 2);
  telegram.push(buttonPress(rows[3][0].callback_data));
  assert.deepEqual((await result).output, { answers: [["lint", "build"]] });
  await detach();
});

test("subagent permission goes to the parent's topic; subagent runs do not notify", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_parent", 777, { title: "Parent" });
  oc.bus.emit(event("session.created", { sessionID: "ses_child", parentID: "ses_parent", slug: "c", location: { directory: DIR } }));
  oc.bus.emit(event("permission.asked", { id: "per_c", sessionID: "ses_child", action: "shell", resources: ["ls"] }));
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  assert.equal(prompt.message_thread_id, 777);
  assert.match(prompt.text, /subagent/);
  run(oc.bus, "ses_child", ["child result"]);
  await flush();
  await flush();
  assert.ok(!telegram.of("sendMessage").some((p) => p.text.includes("child result")));
  await detach();
});

test("a topic deleted in Telegram is recreated", async () => {
  const { telegram, oc, detach } = await setup();
  bindTopic(oc.storage, "ses_gone", 777);
  telegram.failNext("sendMessage", 400, "Bad Request: message thread not found");
  run(oc.bus, "ses_gone", ["still here"]);
  const sent = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("still here") && p.message_thread_id === 500));
  assert.ok(sent);
  assert.equal(oc.storage.map.get("tg:thread:777"), undefined);
  assert.equal(oc.storage.map.get("tg:thread:500"), "ses_gone");
  await detach();
});

test("markup rejected by Telegram is resent as plain text", async () => {
  const { telegram, oc, detach } = await setup();
  telegram.failNext("sendMessage", 400, "Bad Request: can't parse entities: unexpected end tag");
  run(oc.bus, "ses_plain", ["a **b**"]);
  const plain = await waitFor(() => telegram.of("sendMessage").find((p) => p.parse_mode === undefined && p.text.includes("a b")));
  assert.ok(!plain.text.includes("<b>"));
  await detach();
});

test("/telegram-pause from opencode silences notifications", async () => {
  const { telegram, oc, hub, detach } = await setup();
  const pause = oc.registered.commands.find((c) => c.name === "telegram-pause");
  const resume = oc.registered.commands.find((c) => c.name === "telegram-resume");
  assert.ok(pause && resume);
  await pause.execute({ sessionID: "x", prompt: { text: "" }, delivery: "steer" });
  assert.equal(hub.paused, true);
  run(oc.bus, "ses_paused", ["should not be sent"]);
  oc.bus.emit(event("permission.asked", { id: "per_x", sessionID: "ses_paused", action: "shell", resources: ["ls"] }));
  await flush();
  await flush();
  assert.ok(!telegram.of("sendMessage").some((p) => p.text.includes("should not be sent") || p.reply_markup));
  await resume.execute({ sessionID: "x", prompt: { text: "" }, delivery: "steer" });
  assert.equal(hub.paused, false);
  await detach();
});

test("actions for a session run by another opencode process are relayed to it", async () => {
  const storage = fakeStorage();
  const telegram = fakeTelegram();
  const leaderOc = fakeOpencode({ storage, bus: eventBus() });
  const otherOc = fakeOpencode({ storage, bus: eventBus() });
  const leader = await setup({ pid: 1001, leader: true, telegram, opencode: leaderOc });
  const other = await setup({ pid: 2002, leader: false, telegram, opencode: otherOc });

  // The session runs in the other process, which posts its own notifications.
  otherOc.bus.emit(event("session.created", { sessionID: "ses_remote", slug: "r", title: "Remote", location: { directory: DIR } }));
  run(otherOc.bus, "ses_remote", ["remote reply"]);
  const posted = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("remote reply")));

  telegram.push(textMessage("continue there", { threadId: posted.message_thread_id }));
  await waitFor(() => [...storage.map.keys()].some((k) => k.startsWith("tg:inbox:2002:")));
  assert.equal(leaderOc.calls.filter(([name]) => name === "prompt").length, 0, "the poller does not run it itself");
  await other.hub.relay.poll();
  await waitFor(() => otherOc.calls.find(([name, input]) => name === "prompt" && input.text === "continue there"));

  // Buttons created by the other process are relayed back to it too.
  otherOc.bus.emit(event("permission.asked", { id: "per_r", sessionID: "ses_remote", action: "shell", resources: ["ls"] }));
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  telegram.push(buttonPress(prompt.reply_markup.inline_keyboard[0][2].callback_data));
  await waitFor(() => [...storage.map.keys()].some((k) => k.startsWith("tg:inbox:2002:")));
  await other.hub.relay.poll();
  await waitFor(() => otherOc.calls.find(([name, input]) => name === "permissionReply" && input.decision === "reject"));

  await leader.detach();
  await other.detach();
});

test("a failed event stream is resubscribed so notifications keep flowing", async () => {
  const oc = fakeOpencode();
  const subscribe = oc.ctx.event.subscribe;
  let subscriptions = 0;
  oc.ctx.event.subscribe = (options) => {
    subscriptions += 1;
    if (subscriptions > 1) return subscribe(options);
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new Error("event failed to encode");
        },
        return: async () => ({ done: true, value: undefined }),
      }),
    };
  };
  const { telegram, log, detach } = await setup({ opencode: oc });
  await waitFor(() => subscriptions >= 2);
  run(oc.bus, "ses_resubscribed", ["still notifying"]);
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("still notifying")));
  assert.ok(log.entries.some((e) => /resubscribing/.test(e.message)));
  await detach();
});

// --- regressions for the independent review -------------------------------------------

test("a pid reused by another program does not swallow messages (heartbeat, not bare pid)", async () => {
  const { telegram, oc, detach } = await setup({ isPidAlive: () => true });
  bindTopic(oc.storage, "ses_old", 777, { pid: 31337 });
  telegram.push(textMessage("still there?", { threadId: 777 }));
  await waitFor(() => oc.calls.find(([name, input]) => name === "prompt" && input.text === "still there?"));
  assert.ok(![...oc.storage.map.keys()].some((key) => key.startsWith("tg:inbox:")), "nothing relayed to a dead inbox");
  await detach();
});

test("question: only the form of this exact tool call is mirrored", async () => {
  const { oc } = questionSetup();
  const { telegram, detach } = await setup({ opencode: oc });
  oc.tools.get("question").execute(QUESTIONS, { sessionID: "ses_q", id: "call_0", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  // Each lookalike differs in exactly one field; none may show (or answer) this question.
  const lookalikes = [
    { sessionID: "ses_other", metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_0" } } },
    { sessionID: "ses_q", metadata: { kind: "question", tool: { messageID: "msg_9", id: "call_0" } } },
    { sessionID: "ses_q", metadata: { kind: "elicitation", tool: { messageID: "msg_1", id: "call_0" } } },
  ];
  for (const form of lookalikes) oc.bus.emit(event("form.created", { form: { id: "frm_x", title: "Q", fields: [], ...form } }));
  await flush();
  await flush();
  assert.equal(telegram.of("sendMessage").length, 0);
  oc.bus.emit(formCreated("call_0"));
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  await detach();
});

test("a permission prompt closes when its run ends without a reply", async () => {
  const { telegram, oc, detach } = await setup();
  oc.bus.emit(event("permission.asked", { id: "per_end", sessionID: "ses_end", action: "shell", resources: ["rm -rf build"] }));
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  oc.bus.emit(event("session.execution.interrupted", { sessionID: "ses_end", reason: "user" }));
  await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("the run ended")));
  telegram.push(buttonPress(prompt.reply_markup.inline_keyboard[0][0].callback_data));
  await waitFor(() => telegram.of("answerCallbackQuery").find((p) => /expired/.test(p.text ?? "")));
  assert.equal(oc.calls.filter(([name]) => name === "permissionReply").length, 0);
  await detach();
});

test("long lists stay under Telegram's message limit", async () => {
  const oc = fakeOpencode();
  oc.ctx.skill.list = async () => ({
    data: Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, name: `skill-${i}`, description: "x".repeat(150) })),
  });
  const { telegram, detach } = await setup({ opencode: oc });
  telegram.push(textMessage("/skills"));
  const reply = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Skills")));
  assert.ok(htmlToPlain(reply.text).length < 4096, `too long: ${htmlToPlain(reply.text).length}`);
  assert.match(reply.text, /… and \d+ more/);
  await detach();
});

test("the update offset is saved before handling and a restart resumes from it", async () => {
  const storage = fakeStorage();
  const telegram = fakeTelegram();
  const first = await setup({ telegram, opencode: fakeOpencode({ storage }) });
  bindTopic(storage, "ses_off", 777);
  telegram.push(textMessage("one", { threadId: 777 }));
  await waitFor(() => first.oc.calls.find(([name]) => name === "prompt"));
  const saved = storage.map.get("tg:offset:123456789");
  assert.ok(Number.isInteger(saved?.offset), "offset stored per bot id");
  await first.detach();

  const second = await setup({ telegram, opencode: fakeOpencode({ storage }) });
  await waitFor(() => telegram.of("getUpdates").filter((p) => p.offset === saved.offset).length >= 2);
  assert.equal(telegram.of("getUpdates").filter((p) => p.offset === -1).length, 1, "no backlog skip on a quick restart");
  await second.detach();
});

test("relayed actions from users outside the allowlist are dropped", async () => {
  const storage = fakeStorage();
  const oc = fakeOpencode({ storage });
  const { hub, detach } = await setup({ pid: 2002, leader: false, opencode: oc });
  bindTopic(storage, "ses_relay", 777);
  await hub.store.put("tg:inbox:2002:x", {
    kind: "inbound",
    at: Date.now(),
    inbound: { text: "injected", threadId: 777, userId: 999, rootID: "ses_relay" },
  });
  await hub.relay.poll();
  await flush();
  assert.equal(oc.calls.filter(([name]) => name === "prompt").length, 0);
  await detach();
});

test("events from projects the plugin is not attached to are ignored", async () => {
  const { telegram, oc, detach } = await setup();
  oc.bus.emit(event("permission.asked", { id: "per_far", sessionID: "ses_far", action: "shell", resources: ["ls"] }, { directory: "C:\\work\\other" }));
  await flush();
  await flush();
  assert.equal(telegram.of("sendMessage").length, 0);
  oc.bus.emit(event("permission.asked", { id: "per_near", sessionID: "ses_near", action: "shell", resources: ["ls"] }, { directory: DIR }));
  await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  await detach();
});

test("start_paused mutes notifications but keeps the bridge running", async () => {
  const { hub, detach } = await setup({ config: testConfig({ startPaused: true }) });
  assert.equal(hub.paused, true);
  assert.equal(hub.isLeader, true);
  await detach();
});

// --- decision timeout: the user is away ---------------------------------------------------

const MINUTE = 60_000;
const replies = (oc) => oc.calls.filter(([name]) => name === "permissionReply").map(([, input]) => input);
const prompts = (oc) => oc.calls.filter(([name]) => name === "prompt").map(([, input]) => input);
/** Questions still open; a settled one is removed at once, before its tool call returns. */
const waiting = (hub) => hub.questions.requests.size;

/** The result of a tool call that should be over by now; fails instead of hanging the run when it is not. */
function returned(result) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the question tool call did not return")), 2000)));
  return Promise.race([result, late]).finally(() => clearTimeout(timer));
}

/** Like opencode: `permission.replied` is published for the settled requests before reply() returns. */
function publishReplies(oc, requestIDs) {
  const reply = oc.ctx.permission.reply;
  oc.ctx.permission.reply = async (input) => {
    for (const requestID of requestIDs) oc.bus.emit(event("permission.replied", { sessionID: input.sessionID, requestID, reply: input.decision }));
    await flush();
    return reply(input);
  };
}

function ask(oc, callID, input = QUESTIONS) {
  const result = oc.tools.get("question").execute(input, { sessionID: "ses_q", id: callID, messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  oc.bus.emit(formCreated(callID));
  return result;
}

test("decision timeout: an unanswered permission is declined and the agent is told to go on", async () => {
  const time = clock(Date.now());
  const { telegram, oc, hub, detach } = await setup({ now: time.fn });
  oc.sessions.set("ses_afk", { id: "ses_afk", title: "Deploy", location: { directory: DIR } });
  publishReplies(oc, ["per_afk"]);
  oc.bus.emit(event("permission.asked", { id: "per_afk", sessionID: "ses_afk", action: "shell", resources: ["git push origin main"] }));
  const prompt = await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));

  time.advance(10 * MINUTE - 1);
  await hub.expireDecisions();
  assert.equal(replies(oc).length, 0, "still waiting just before the timeout");

  time.advance(1);
  await hub.expireDecisions();
  assert.equal(replies(oc).length, 1);
  const { message, ...reply } = replies(oc)[0];
  assert.deepEqual(reply, { sessionID: "ses_afk", requestID: "per_afk", decision: "reject" });
  // A rejection without a message would stop the run instead of letting the agent go on.
  assert.match(message, /user is away and did not answer within 10 min/);
  assert.match(message, /declined: shell: git push origin main\./);
  assert.match(message, /do not ask again/);
  assert.deepEqual(prompts(oc), [{ sessionID: "ses_afk", text: message }], "the note also reaches the agent as a message");

  const edited = await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("Declined automatically")));
  assert.match(edited.text, /no answer for 10 min/);
  assert.equal(edited.reply_markup, undefined, "keyboard removed");
  telegram.push(buttonPress(prompt.reply_markup.inline_keyboard[0][0].callback_data));
  await waitFor(() => telegram.of("answerCallbackQuery").find((p) => /expired/.test(p.text ?? "")));

  time.advance(60 * MINUTE);
  await hub.expireDecisions();
  assert.equal(replies(oc).length, 1, "declined once");
  assert.equal(prompts(oc).length, 1);
  await detach();
});

test("decision timeout: the session's other pending requests go with the declined one", async () => {
  const time = clock(Date.now());
  const { telegram, oc, hub, detach } = await setup({ now: time.fn });
  publishReplies(oc, ["per_a", "per_c", "per_b"]);
  oc.bus.emit(event("permission.asked", { id: "per_a", sessionID: "ses_two", action: "shell", resources: ["npm publish"] }));
  oc.bus.emit(event("permission.asked", { id: "per_c", sessionID: "ses_two", action: "webfetch", resources: [] }));
  await waitFor(() => telegram.of("sendMessage").filter((p) => p.reply_markup).length === 2);
  time.advance(4 * MINUTE);
  oc.bus.emit(event("permission.asked", { id: "per_b", sessionID: "ses_two", action: "edit", resources: ["a.txt", "b.txt"] }));
  oc.bus.emit(event("permission.asked", { id: "per_else", sessionID: "ses_else", action: "shell", resources: ["ls"] }));
  await waitFor(() => telegram.of("sendMessage").filter((p) => p.reply_markup).length === 4);

  time.advance(7 * MINUTE); // per_a and per_c waited 11 minutes, the others 7
  await hub.expireDecisions();
  // opencode cancels a session's other requests with the first rejection (and stops its run).
  assert.deepEqual(replies(oc).map((reply) => reply.requestID), ["per_a"]);
  assert.equal(prompts(oc).length, 1);
  assert.equal(prompts(oc)[0].sessionID, "ses_two");
  assert.match(prompts(oc)[0].text, /declined: shell: npm publish; webfetch; edit: a\.txt, b\.txt\./);
  await waitFor(() => telegram.of("editMessageText").filter((p) => p.text.includes("Declined automatically")).length === 3);
  assert.ok(!telegram.of("editMessageText").some((p) => p.text.includes("(in opencode)")));
  assert.deepEqual([...hub.permissions.keys()], ["per_else"], "another session's request keeps waiting");
  await detach();
});

test("decision timeout: answered requests are left alone, and 0 turns the timeout off", async () => {
  const time = clock(Date.now());
  const answered = await setup({ now: time.fn });
  answered.oc.bus.emit(event("permission.asked", { id: "per_ok", sessionID: "ses_ok", action: "shell", resources: ["ls"] }));
  await waitFor(() => answered.telegram.of("sendMessage").find((p) => p.reply_markup));
  answered.oc.bus.emit(event("permission.replied", { sessionID: "ses_ok", requestID: "per_ok", reply: "once" }));
  await waitFor(() => answered.telegram.of("editMessageText").find((p) => p.text.includes("Allowed once")));
  time.advance(11 * MINUTE);
  await answered.hub.expireDecisions();
  assert.equal(replies(answered.oc).length, 0);
  assert.equal(prompts(answered.oc).length, 0);
  await answered.detach();

  const { oc, ui } = questionSetup();
  const off = await setup({ opencode: oc, now: time.fn, config: testConfig({ decisionTimeoutMinutes: 0 }) });
  oc.bus.emit(event("permission.asked", { id: "per_off", sessionID: "ses_off", action: "shell", resources: ["ls"] }));
  ask(oc, "call_off");
  await waitFor(() => off.telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  await waitFor(() => off.telegram.of("sendMessage").find((p) => p.text.includes("Permission")));
  time.advance(24 * 60 * MINUTE);
  await off.hub.expireDecisions();
  assert.equal(replies(oc).length, 0);
  assert.equal(waiting(off.hub), 1, "the question keeps waiting");
  assert.equal(ui.signal.aborted, false);
  await off.detach();
});

test("decision timeout: a request opencode no longer knows is just closed", async () => {
  const time = clock(Date.now());
  const { telegram, oc, hub, log, detach } = await setup({ now: time.fn });
  const reply = oc.ctx.permission.reply;
  oc.ctx.permission.reply = async (input) => {
    if (input.requestID === "per_gone") throw new Error("Permission request not found: per_gone");
    return reply(input);
  };
  oc.bus.emit(event("permission.asked", { id: "per_gone", sessionID: "ses_gone", action: "shell", resources: ["ls"] }));
  await waitFor(() => telegram.of("sendMessage").find((p) => p.reply_markup));
  time.advance(11 * MINUTE);
  await hub.expireDecisions();
  await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("No longer pending")));
  assert.equal(prompts(oc).length, 0, "the agent is not told about a rejection that did not happen");
  assert.equal(hub.permissions.size, 0);
  assert.ok(log.entries.some((entry) => /automatic permission rejection failed/.test(entry.message)));

  // The session's other requests are not given up with it.
  oc.bus.emit(event("permission.asked", { id: "per_gone", sessionID: "ses_gone", action: "shell", resources: ["ls"] }));
  oc.bus.emit(event("permission.asked", { id: "per_here", sessionID: "ses_gone", action: "shell", resources: ["pwd"] }));
  await waitFor(() => hub.permissions.size === 2);
  time.advance(11 * MINUTE);
  await hub.expireDecisions();
  assert.deepEqual(replies(oc).map((input) => input.requestID), ["per_here"]);
  assert.match(prompts(oc)[0].text, /declined: shell: pwd\./);
  await detach();
});

test("decision timeout: an unanswered question tells the agent to decide and log it in DECISIONS.md", async () => {
  const { oc, ui } = questionSetup();
  const time = clock(Date.now());
  const { telegram, hub, detach } = await setup({ opencode: oc, now: time.fn });
  const result = ask(oc, "call_t");
  await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  time.advance(5 * MINUTE);
  // Another tool call of the same step asks for a permission; the question does not wait for it.
  oc.bus.emit(event("permission.asked", { id: "per_later", sessionID: "ses_q", action: "shell", resources: ["ls"] }));
  await waitFor(() => hub.permissions.has("per_later"));

  time.advance(5 * MINUTE - 1);
  await hub.expireDecisions();
  assert.equal(waiting(hub), 1, "still waiting just before the timeout");

  time.advance(1);
  await hub.expireDecisions();
  assert.equal(replies(oc).length, 0, "the permission request has only waited 5 minutes");
  const output = await returned(result);
  assert.deepEqual(output.output, { answers: [[]] });
  assert.deepEqual(output.metadata, { answers: [[]] });
  assert.match(output.content, /user is away and did not answer within 10 min/);
  assert.match(output.content, /do not ask again/);
  assert.match(output.content, /Unanswered: "Which database\?"\./);
  assert.match(output.content, /go with the option you recommended/);
  assert.match(output.content, /Record each of these decisions in DECISIONS\.md/);
  assert.ok(!output.content.includes("The user answered"));
  assert.equal(ui.signal.aborted, true, "the opencode form is cancelled");
  const edited = await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("No answer for 10 min")));
  assert.match(edited.text, /DECISIONS\.md/);
  assert.equal(edited.reply_markup, undefined, "keyboard removed");
  assert.equal(hub.questions.requests.size, 0);
  await detach();
});

test("decision timeout: every answer restarts the clock, and answers given so far are kept", async () => {
  const { oc, ui } = questionSetup();
  const time = clock(Date.now());
  const { telegram, hub, detach } = await setup({ opencode: oc, now: time.fn });
  const input = {
    questions: [
      ...QUESTIONS.questions,
      { question: "Which checks?", header: "Checks", multiple: true, options: [{ label: "lint (Recommended)" }, { label: "test" }] },
    ],
  };
  const result = ask(oc, "call_two", input);
  const first = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which database?")));
  time.advance(9 * MINUTE);
  telegram.push(textMessage("2", { threadId: first.message_thread_id, date: Math.floor(time.now / 1000) }));
  const second = await waitFor(() => telegram.of("sendMessage").find((p) => p.text.includes("Which checks?")));

  time.advance(9 * MINUTE);
  await hub.expireDecisions();
  assert.equal(waiting(hub), 1, "18 minutes after the form appeared, but only 9 after the answer");

  telegram.push(buttonPress(second.reply_markup.inline_keyboard[0][0].callback_data));
  await waitFor(() => telegram.of("editMessageReplyMarkup").length === 1);
  time.advance(9 * MINUTE);
  await hub.expireDecisions();
  assert.equal(waiting(hub), 1, "9 minutes after an option was ticked");

  time.advance(MINUTE);
  await hub.expireDecisions();
  const output = await returned(result);
  assert.deepEqual(output.output, { answers: [["Mongo"], []] }, "ticked options are not an answer before Done");
  assert.match(output.content, /The user answered: "Which database\?"="Mongo"\./);
  assert.match(output.content, /Unanswered: "Which checks\?"\./);
  assert.equal(ui.signal.aborted, true);
  await waitFor(() => telegram.of("editMessageText").find((p) => p.text.includes("Which checks?") && p.text.includes("No answer for 10 min")));
  await detach();
});

test("decision timeout: the clock starts when the form appears; before that the question's own permission decides", async () => {
  const { oc, ui } = questionSetup();
  const time = clock(Date.now());
  const { hub, detach } = await setup({ opencode: oc, now: time.fn });
  // opencode asks for the "question" permission before it creates the form.
  const result = oc.tools.get("question").execute(QUESTIONS, { sessionID: "ses_q", id: "call_perm", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  time.advance(6 * MINUTE);
  oc.bus.emit(event("permission.asked", { id: "per_q", sessionID: "ses_q", action: "question", resources: ["*"] }));
  await waitFor(() => hub.permissions.has("per_q"));

  time.advance(6 * MINUTE);
  await hub.expireDecisions();
  assert.equal(waiting(hub), 1, "the question is 12 minutes old, but its permission has only waited 6");
  assert.equal(replies(oc).length, 0);

  oc.bus.emit(event("permission.replied", { sessionID: "ses_q", requestID: "per_q", reply: "once" }));
  oc.bus.emit(formCreated("call_perm"));
  await waitFor(() => [...hub.questions.requests.values()][0]?.shown);
  time.advance(9 * MINUTE);
  await hub.expireDecisions();
  assert.equal(waiting(hub), 1, "9 minutes after the form appeared");
  time.advance(MINUTE);
  await hub.expireDecisions();
  assert.match((await returned(result)).content, /user is away/);
  assert.equal(ui.signal.aborted, true);
  await detach();
});

test("decision timeout: a question whose form event was missed still stops waiting", async () => {
  const { oc } = questionSetup();
  const time = clock(Date.now());
  const { telegram, hub, detach } = await setup({ opencode: oc, now: time.fn });
  const result = oc.tools.get("question").execute(QUESTIONS, { sessionID: "ses_q", id: "call_lost", messageID: "msg_1", agent: "build", signal: new AbortController().signal });
  time.advance(10 * MINUTE);
  await hub.expireDecisions();
  assert.match((await returned(result)).content, /DECISIONS\.md/);
  assert.equal(telegram.of("sendMessage").length, 0);
  await detach();
});

test("decision timeout: applies while Telegram notifications are paused", async () => {
  const { oc, ui } = questionSetup();
  const time = clock(Date.now());
  const { telegram, hub, detach } = await setup({ opencode: oc, now: time.fn, config: testConfig({ startPaused: true }) });
  oc.bus.emit(event("permission.asked", { id: "per_quiet", sessionID: "ses_quiet", action: "shell", resources: ["ls"] }));
  const result = ask(oc, "call_quiet");
  await waitFor(() => hub.permissions.has("per_quiet") && [...hub.questions.requests.values()][0]?.shown);

  time.advance(10 * MINUTE);
  await hub.expireDecisions();
  assert.deepEqual(replies(oc).map((reply) => [reply.requestID, reply.decision]), [["per_quiet", "reject"]]);
  assert.equal(prompts(oc).length, 1);
  assert.match((await returned(result)).content, /DECISIONS\.md/);
  assert.equal(ui.signal.aborted, true);
  assert.equal(telegram.of("sendMessage").length, 0, "nothing was posted while paused");
  assert.equal(telegram.of("editMessageText").length, 0);
  await detach();
});

test("decision timeout: checked by a timer while the bridge runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const time = clock(Date.now());
  const { oc, hub, detach } = await setup({ now: time.fn });
  oc.bus.emit(event("permission.asked", { id: "per_tick", sessionID: "ses_tick", action: "shell", resources: ["ls"] }));
  await waitFor(() => hub.permissions.has("per_tick"));
  time.advance(10 * MINUTE);
  t.mock.timers.tick(15_000);
  await waitFor(() => replies(oc).length === 1);
  await detach();
});

test("sanity: fixtures use the configured chat and user", () => {
  assert.equal(textMessage("x").message.chat.id, Number(CHAT_ID));
  assert.equal(textMessage("x").message.from.id, USER_ID);
});
