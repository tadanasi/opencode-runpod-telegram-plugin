# opencode-js-plugin

A personal plugin for **opencode v2**, written in plain JavaScript with **zero
dependencies**, so that every line that runs is a line you can read. No build step:
opencode loads `index.js` directly.

Two features, each optional:

- **Telegram bridge** (below): follow and drive opencode sessions from your phone.
- **RunPod control** ([further down](#runpod)): start a GPU pod when you need it,
  point opencode at it automatically, and stop it when you don't, so it doesn't eat
  money.

## Why a rewrite

The existing `opencode-telegram` plugin was written for opencode v1 and cannot load
on opencode v2:

- v2 only loads `export default { id, setup }`. The old plugin exports a v1 hooks
  function, which the v2 loader rejects.
- v2 plugins get no HTTP `client`. The old plugin calls `client.session.*`,
  `client._client.post(...)` and undocumented `/api/...` routes.
- The events it listens for (`session.idle`, `question.asked`, `session.error`) are
  never delivered to v2 plugins.
- It also reads, and for `/archive` **writes**, opencode's internal SQLite database
  directly.

This version is built from the v2.0.18 source: the Promise plugin API
(`packages/plugin/src/promise`), the event schemas (`packages/schema`) and the loader
(`packages/core/src/plugin`).

## What you get in Telegram

One **forum topic per opencode session**, named `project — session title`
(renamed when opencode generates the title). Subagent sessions report into
their parent's topic.

| opencode | Telegram |
|---|---|
| A run finishes | The agent's final reply, rendered from Markdown. Long replies are split; very long ones are attached as `.md`. |
| A run fails, or stops on an inactivity timeout | The error message |
| Permission request | The command, files or diff, plus what **"Always"** would allow. Buttons: ✅ Once · ♾️ Always · ❌ Reject. If you answer in opencode instead, the message updates. |
| Agent asks a question (question tool) | The question with option buttons (multi-select uses toggles and **Done**), or reply with text or option numbers. Whichever side answers first wins; the other is closed. |

| You in Telegram | opencode |
|---|---|
| Message in a session topic | Sent to that session. If it is busy, the message steers the current run, like typing in the TUI. A 👀 reaction confirms delivery. |
| Reply to a bot message | Same, for when topics can't be used |
| `/review …` or any other opencode command | Runs that opencode command in the topic's session |
| Voice message | Placeholder text (Telegram gives bots no transcription) |

### When you don't answer

A permission request or question that gets no answer for `decision_timeout_minutes`
(default 10) stops waiting, so an agent isn't stuck until you're back:

- **Permission request**: declined. The agent is told that you're away, not to retry
  or ask again, and to finish what it can without it. Nothing is ever approved
  automatically.
- **Question**: the agent is told to go with the options it recommended, and to write
  each of those decisions (question, options, choice, reason) to `DECISIONS.md` in the
  project root, for you to read later. Answers you already gave are kept.

The Telegram message is edited to say what happened; an edit doesn't ping you.
Answering before the timeout, in Telegram or in opencode, works as usual, and each
answer to a multi-part question restarts the clock. The timeout also applies while
notifications are paused or turned off. `0` means wait forever.

Good to know:

- The note reaches the agent as a message in the session, marked
  `[Automatic message]`. opencode 2.0.18 accepts a reason with a rejection but doesn't
  pass it on to the model.
- If several permission requests of one session are waiting, opencode cancels the
  others together with the declined one and stops the run. The note then starts the
  session again.
- Writing `DECISIONS.md` is an ordinary file edit. If your permission rules ask before
  edits, that request waits for the timeout too and is then declined; the agent lists
  its decisions in its final reply instead.
- Each new request waits the full timeout again. An agent that keeps asking is slowed
  down, not stopped.

### Commands

| Command | |
|---|---|
| `/help` | List commands |
| `/status` | Notifications on/off, loaded projects, running sessions |
| `/sessions [filter] [--limit N] [--all]` | Recent sessions, with links to their topics |
| `/session <slug>` | Details: model, agent, cost, tokens, status |
| `/new [project] [first prompt]` | Start a session (in a topic: same project) and optionally a first prompt |
| `/peek [slug]` | What the agent is doing now: thoughts, current tool, output tail |
| `/stop [slug]` | Interrupt the running agent |
| `/model [provider/model]` | Model picker (buttons), or switch directly |
| `/agents`, `/mcps`, `/skills` | Lists for the project |
| `/archive [slug]`, `/archive --list`, `/resume [slug]` | Close or reopen a session's topic. Telegram only: opencode v2 gives plugins no archive API. The topic also reopens by itself when the session runs again. |

In the opencode TUI: `/telegram-pause` and `/telegram-resume` stop and restart
notifications at runtime. Telegram → opencode control keeps working while paused.

## Setup

1. **Bot**: talk to [@BotFather](https://t.me/BotFather), run `/newbot`, keep the token.
2. **Group**: create a Telegram group, then Group settings → **Topics** → on. This makes
   it a forum supergroup.
3. Add the bot to the group and make it an **admin** with the **Manage Topics** right.
   Admin also means it sees normal messages, not just commands.
4. Back in BotFather: `/setjoingroups` → your bot → **Disable**, so nobody else can
   add your bot to their groups.
5. **IDs**: post any message in the group, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser. Do this before
   opencode is running the plugin, because the plugin consumes updates.
   - `message.chat.id` is the chat id, like `-1001234567890`
   - `message.from.id` is your user id
6. **Config**: create `~/.config/opencode/opencode-js-plugin.jsonc` (on Windows:
   `C:\Users\<you>\.config\opencode\opencode-js-plugin.jsonc`):

   ```jsonc
   {
     "telegram": {
       "bot_token": "123456789:AA...",
       "chat_id": "-1001234567890",
       "allowed_user_ids": [123456789]
     }
   }
   ```

   See `opencode-js-plugin.example.jsonc` for every option.
7. **Register the plugin** in the global opencode config
   `~/.config/opencode/opencode.jsonc` (create it if missing). Configured local
   plugins must be a **directory** path:

   ```jsonc
   {
     "plugins": ["C:/Users/Tadanasi/Desktop/Work/ai-slop/opencode-plugins/opencode-js-plugin"]
   }
   ```

   Register it once, globally. Listing it again in a project config fails with a
   duplicate plugin id. Alternatively, put or symlink the folder into
   `~/.config/opencode/plugins/`, which opencode scans automatically.
8. Restart opencode's background service, which loads plugins: `opencode service restart`.
9. Check: send `/status` in the group. The log is at
   `~/.local/share/opencode-js-plugin/plugin.log`. If the config file can't be read, or
   nothing configured is usable, opencode reports the plugin as failed, with the
   reason. An error in one section only turns that feature off (see the log).

## Configuration

`~/.config/opencode/opencode-js-plugin.jsonc` accepts JSON with comments. Values can
also come from plugin options in `opencode.jsonc`
(`{ "package": "<dir>", "options": { ... } }`) or from environment variables. Priority:
env > options > file.

| Key | Env | |
|---|---|---|
| `telegram.bot_token` | `OPENCODE_TELEGRAM_BOT_TOKEN` | required |
| `telegram.chat_id` | `OPENCODE_TELEGRAM_CHAT_ID` | required, forum supergroup id `-100…` |
| `telegram.allowed_user_ids` | `OPENCODE_TELEGRAM_ALLOWED_USER_IDS` (comma-separated) | required: who may control opencode |
| `telegram.enabled` | `OPENCODE_TELEGRAM_ENABLED` | `false` is a **kill switch**: no polling, no notifications, no remote control |
| `telegram.start_paused` | `OPENCODE_TELEGRAM_START_PAUSED` | `true` mutes notifications until `/telegram-resume`; remote control still works |
| `telegram.notify.{finished,errors,permissions,questions}` | | turn individual notification kinds off |
| `telegram.decision_timeout_minutes` | | minutes a permission request or question waits for you, default `10`; then see [When you don't answer](#when-you-dont-answer). `0` = wait forever |
| `log_level` | `OPENCODE_JS_PLUGIN_LOG_LEVEL` | `debug` \| `info` (default) \| `warn` \| `error` |
| `data_dir` | `OPENCODE_JS_PLUGIN_DATA_DIR` | default `~/.local/share/opencode-js-plugin` |
| | `OPENCODE_JS_PLUGIN_CONFIG` | use a different config file path |

The env names are deliberately plugin-specific. Generic names like
`TELEGRAM_BOT_TOKEN` are often set for other tools, and must never silently point
this plugin at someone else's bot or chat. A warning is logged whenever an env var
overrides a configured value.

## Security model

What the plugin **does**:

- **Network**: only three kinds of address, all hard-coded:
  - `https://api.telegram.org` (`src/telegram/api.js`)
  - `https://api.runpod.io/v2`, the RunPod REST API v2 (`src/runpod/api.js`)
  - `https://<podId>-<port>.proxy.runpod.net`, your own pods' model servers, for
    health checks. The pod id is validated before it goes into the host name.

  Only opencode's own requests to your model provider are redirected to that last
  address; the plugin never sends them itself.
- **Inbound control** requires both:
  - the configured `chat_id`, and
  - a sender in `allowed_user_ids`

  This applies to messages and to button presses. Bots are ignored. Messages older
  than 10 minutes, for example queued while opencode was down, are never executed.
- **Buttons**: each button carries a random, single-purpose token. The action itself
  is kept in memory in opencode, so crafted callback data can't trigger anything. A
  permission button works once.
- **Questions**: a question is mirrored to Telegram only after opencode created its own
  form, matched by session, message and tool call. That means the `question`
  permission has already passed, so answering from Telegram can't skip it.
- **Acting on its own**: after `decision_timeout_minutes` without an answer the plugin
  declines a permission request, or closes a question as unanswered, and tells the
  agent so. It never approves a request or picks an answer by itself.
- **Scope**: only sessions of projects where the plugin is loaded are forwarded.
  opencode delivers every project's events to every plugin, so a plugin enabled for
  one project must not leak the others.
- **Files written**: the plugin log (token redacted, message contents never logged)
  and a small poller lock file, both in its data dir. Bridge state (topic bindings,
  known sessions) and each RunPod profile's pod id and last-use time live in
  opencode's own plugin storage (`ctx.storage`), under this plugin's namespace.
- **Token check**: the bot token must match Telegram's exact format, because it is
  part of the API URL path.
- **Secrets**: the bot token, the RunPod API key and the model server key are
  redacted from every log line.

What it **does not** do: no dependencies, no `eval`, no child processes, no reading of
opencode's database or of other files, no telemetry.

**What goes to Telegram:** agent replies, commands and diffs in permission requests,
questions, error messages. Bot chats are **not end-to-end encrypted**, so Telegram
can read them. Don't use it for work you wouldn't put in a Telegram chat.

**Quick audit:**

```bash
grep -rn "fetch(\|child_process\|eval(\|new Function\|import(" index.js src
grep -rn "writeFile\|appendFile\|rmSync\|renameSync" index.js src
```

<a id="runpod"></a>

## RunPod

Start a GPU pod when you need it, and opencode uses it right away. The plugin stops
it when it sits idle, so it doesn't eat money.

**How opencode finds the pod.** Every new pod gets a new id and therefore a new URL
(`https://<podId>-8000.proxy.runpod.net/v1`). Nothing in your opencode config has to
change: the plugin hooks into opencode's model requests. While a profile has a pod,
every request made with that profile's provider (e.g. `runpod`) goes to that pod.
Without a managed pod, requests go to the URL in your opencode config, as before.

### Commands

| Telegram | opencode TUI | |
|---|---|---|
| `/pods` | | Your profiles and all pods, with status, $/hr and cost so far. Buttons to start, stop or terminate. |
| `/pod_start [profile] [--new]` | `/pod-start [profile] [--new]` | Use the profile's pod if it already runs; otherwise resume its stopped pod (same id, same URL, disk kept), or rent a new one if it has none. `--new` rents a new pod instead of resuming. Then wait until the model server answers. |
| `/pod_stop [profile\|pod id]` | `/pod-stop [profile]` | Stop the pod: the GPU is released, the disk is kept for resuming |
| `/pod_terminate [profile\|pod id]` | | Delete the pod and its disk (asks for confirmation) |
| `/pod_use <pod id> [profile]` | | Let a profile manage a pod you created in the RunPod console |
| `/pod_templates` | | Your RunPod templates and their ids, for the config |

**While a pod starts**, one Telegram message tracks it: pod id, GPU, $/hr, then
✅ **ready** once the model server answers `GET /health`. Started from a session's
topic (or with `/pod-start` in opencode), it offers **🧠 Use in this session**, or
switches that session's model automatically.

**A model server that never comes up** would bill forever, so after
`ready_timeout_minutes` (default 20) without an answer you get a warning with
**⏳ Keep waiting 30m**, **⏹ Stop** and **🗑 Terminate**. If it still doesn't answer,
the pod is stopped `idle_stop_minutes` after that timeout.

**Idle auto-stop.** After `idle_stop_minutes` (default 30) without any model request
to the pod, it is stopped (or terminated, see `idle_action`). You get a warning
5 minutes before, with **▶️ Keep running 1h**, and those 5 minutes are kept even when
the computer wakes up from sleep long after. A session that is still running on the
pod keeps it alive, including a long build or test run between model calls. If a stop
fails (RunPod down), it is retried with increasing pauses; you're told once, then
reminded hourly while the pod still bills.

Both clocks count from the pod's own start and last use, so restarting opencode (or a
plugin reload) doesn't give an idle or broken pod extra time.

This only works while opencode runs: if you shut opencode down, stop the pod first (or
from the RunPod console / app). RunPod messages are sent even while Telegram
notifications are paused, because they're about money.

**Pod status** comes from RunPod's actual state: a pod that is provisioning, starting,
running or in `ERROR` counts as up (it may bill), `EXITED` as stopped. A pod that turns
`ERROR` is reported once, with stop and terminate buttons; auto-stop still covers it.

**Pod names.** Pods rented from this computer are named
`opencode-<profile>-<computer id>` (`/pods` shows the id). If you run the plugin on
two computers, each one only manages its own pods: the other computer's pods are just
listed under "Other pods", because their idle time can't be seen from here.

**Safety:**
- RunPod is asked, not the plugin's memory. Before renting, the plugin looks up the
  profile's pods: a running one is used, a stopped one resumed. So a restart, a lost
  response, a double click or a second opencode process on this computer never rents
  a second pod. A rent request is never retried; if its answer got lost but the pod
  was created, the pod is found and watched.
- If a stopped pod can't be resumed, you choose: **🆕 Rent a new pod** or
  **🗑 Terminate the stopped pod**. A replacement is never rented on its own.
- If RunPod can't be reached when opencode starts, nothing is rented or stopped until
  it can. The plugin keeps retrying and tells you if it takes a while.
- Every 10 minutes the plugin looks for running pods of this computer that it isn't
  watching (e.g. rented by a request whose answer got lost) and watches them too. A
  second running one is reported as a duplicate, with stop and terminate buttons.
- A stopped pod that is started from the RunPod console is noticed within 5 minutes,
  and auto-stop covers it again.
- Terminating always asks first, and the confirmation deletes exactly the pod it
  names, never a newer one.
- The plugin only ever manages pods it rented from this computer or pods you adopted
  with `/pod_use`. Adopted pods are only ever **stopped** automatically, never
  terminated, even with `idle_action: "terminate"`. Other pods are only listed, with a
  manual stop button.

**Stop or terminate?**
- A **stopped** pod costs only its disk storage. Resuming keeps the same URL and the
  downloaded model, but can fail if its machine's GPU is taken meanwhile; you're then
  asked whether to rent a new pod.
- A **terminated** pod costs nothing, but the next one downloads the model again.
- Tip: put the model on a RunPod **network volume** (`"mounts": { "network": [{ "volumeId": "...", "path": "/workspace" }] }`,
  with a matching `dataCenterIds`) so even new pods start fast. Without `mounts` (in the
  profile or the template) a pod has no volume disk at all: RunPod API v2 no longer
  adds a 20 GB `/workspace` volume by default.

### Setup

1. Create a RunPod API key: RunPod console → Settings → API Keys (read/write).
2. Describe the pod to rent. The easiest way is a RunPod **template**: in the console,
   Pods → Templates → New, with your llama.cpp image, start command, env, disk
   sizes, and HTTP port `8000` exposed. `/pod_templates` shows its id. Alternatively,
   put `image`, `cmd` (or `args`), `env`, `disk` etc. directly in the profile's `pod`
   settings; they are RunPod's own v2
   [create-pod fields](https://docs.runpod.io/api-reference-v2/pods/create-a-pod).
   With a template (your own, an official or a public one), RunPod applies it to each
   new pod: the profile's own `pod` settings win, and `env` is merged per variable.
   The plugin reads the template only for its ports, because it always sends `ports`
   (the model port must be exposed as HTTP) and that replaces the template's list; the
   template's other ports are kept. If the template can't be read, nothing is rented.
   `gpu.id` takes one GPU type, or a list that is tried in order: RunPod v2 places one
   type per request, so when a type has no capacity (or your account can't use it)
   the plugin asks for the next one. Any other refusal ends the attempt, and a request
   is never repeated. GPU type ids are RunPod's full names, such as `NVIDIA L40S`
   (see [GPU types](https://docs.runpod.io/references/gpu-types)).
3. Move the `runpod` provider block from your project's `opencode.json` to the global
   `~/.config/opencode/opencode.jsonc`. It then works in every project, and its
   `apiKey` no longer sits in a project repository. Its `baseURL` becomes a fallback
   that the plugin overrides while a pod runs.
4. Add a `runpod` section to `~/.config/opencode/opencode-js-plugin.jsonc`:

   ```jsonc
   "runpod": {
     "api_key": "rpa_...",            // or env OPENCODE_RUNPOD_API_KEY
     "profiles": {
       "qwen": {
         "provider_id": "runpod",      // the provider in opencode's config
         "model_id": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
         "port": 8000,
         "pod": {
           "templateId": "abcd1234",
           "gpu": { "id": ["NVIDIA L40S", "NVIDIA RTX A6000"], "count": 1 },
           "cloud": "SECURE"
         }
       }
     }
   }
   ```

5. Restart opencode's service. Then either `/pod_use <your current pod id>` to adopt
   the pod you already run, or `/pod_start`.

### RunPod configuration

| Key | Default | |
|---|---|---|
| `api_key` | required | RunPod API key (`OPENCODE_RUNPOD_API_KEY` overrides it, but doesn't create a `runpod` section by itself) |
| `enabled` | `true` | `false` turns the RunPod part off (the rest of the section is then not checked) |
| `idle_stop_minutes` | `30` | minutes without use before auto-stop; `0` disables it |
| `idle_action` | `"stop"` | `"stop"` keeps the disk (resumable); `"terminate"` deletes the pod (never an adopted one) |
| `ready_timeout_minutes` | `20` | warn if the model server isn't up by then; it is stopped `idle_stop_minutes` later |
| `default_profile` | first profile | used when a command names no profile |
| `profiles.<name>.provider_id` | required | opencode provider whose requests go to the pod |
| `profiles.<name>.model_id` | | model to switch sessions to ("Use in this session") |
| `profiles.<name>.port` | `8000` | the model server's HTTP port inside the pod |
| `profiles.<name>.base_path` | `"/v1"` | appended to the pod URL for opencode |
| `profiles.<name>.health_path` | `"/health"` | readiness check (llama.cpp, vLLM and TGI serve `/health`) |
| `profiles.<name>.server_api_key` | | model server key, sent with health checks |
| `profiles.<name>.server_api_key_env` | | also pass `server_api_key` to new pods under this env name (e.g. `LLAMA_API_KEY`) |
| `profiles.<name>.pod` | required | RunPod API v2 create-pod fields: `templateId` or `image`; exactly one of `gpu` (`id`, `count`, `allowedCudaVersions`, `minCudaVersion`, `minRamPerGpu`, `minVcpuCountPerGpu`) or `cpu` (`id`, `vcpuCount`); and `cloud`, `dataCenterIds`, `disk`, `mounts`, `env`, `ports`, `args`, `cmd`, `entrypoint`, `registry`, `globalNetworking`, `startSsh`, `startJupyter`. `gpu.id` may be a list (tried in order). |

Unknown `pod` fields are **errors**, not warnings: a typo in a money-relevant setting
would otherwise silently rent something else (RunPod v2 would refuse it too, but only
when you start a pod). `name` is set by the plugin, and `queue` is refused because a
queued pod would be created later without the plugin watching it.

**Migrating from RunPod API v1.** RunPod retired its v1 REST API (`rest.runpod.io`) on
2026-11-15; this plugin uses v2. A `pod` section written for v1 is refused with what
replaced each field. The common ones (all of them in RunPod's
[migration guide](https://docs.runpod.io/api-reference-v2/migrate-from-v1)):

| v1 | v2 |
|---|---|
| `imageName` | `image` |
| `gpuTypeIds`, `gpuCount` | `gpu: { id, count }` (`id` may be a list) |
| `cloudType` | `cloud` |
| `containerDiskInGb` | `disk` |
| `volumeInGb`, `volumeMountPath` | `mounts: { persistent: { size, path } }` |
| `networkVolumeId` | `mounts: { network: [{ volumeId, path }] }` |
| `dockerStartCmd`, `dockerEntrypoint` | `cmd` (list) or `args` (string), `entrypoint` |
| `containerRegistryAuthId` | `registry` |
| `allowedCudaVersions`, `minRAMPerGPU`, `minVCPUPerGPU` | `gpu.allowedCudaVersions`, `gpu.minRamPerGpu`, `gpu.minVcpuCountPerGpu` |
| `countryCodes` | `dataCenterIds` |
| `interruptible`, `*Priority`, `minDownloadMbps`, `minUploadMbps`, `minDiskBandwidthMBps`, `supportPublicIp` | gone |

An error in the `runpod` section only switches RunPod off: Telegram keeps working and
tells you what to fix (and the log has it). Likewise a broken `telegram` section
doesn't stop RunPod, so running pods keep their auto-stop.

## Compared with the original plugin

**Same:**
- topic per session
- finished, error, permission and question notifications
- chatting with sessions, voice placeholder
- `/help /status /sessions /session /peek /model /new /agents /mcps /skills /archive /resume`
- `/telegram-pause` and `/telegram-resume`
- multi-process support

**New:**
- `/stop`
- opencode commands (`/review` …) from Telegram
- diffs in permission prompts, and what "Always" allows
- rendered Markdown
- model menu edits one message instead of posting new ones
- deleted topics are recreated automatically
- plain-text fallback when Telegram rejects formatting
- stale-message protection
- reply-to routing when topics can't be created

**Fixed** (security and robustness bugs in the original):
- It accepted updates from **any chat**, despite its README. Someone could add the bot
  to their own forum and post into a topic whose thread id matches one of yours,
  prompting your agent. It also had no user allowlist.
- It awaited the whole agent run (a blocking `session.prompt`) inside the Telegram
  poll loop. While that run waited for a permission button, the button press could
  never be received, a deadlock unless you answered in the TUI.
- It wrote to opencode's database for `/archive`, and matched project names with `/`
  paths, which breaks on Windows.

**Dropped**, because opencode v2 has no plugin API for them:
- `/todos` (v2 has no todo tool)
- `/fork`, `/undo`, `/compact`
- archiving the session inside opencode

They could be added by calling opencode's local HTTP server with the service
password, which this plugin deliberately avoids.

## Multiple opencode processes

opencode v2 normally runs everything in one background service. If a second process
exists (e.g. `opencode --standalone`), a lock file makes sure only one polls Telegram.
Actions for sessions running in the other process are handed over through opencode's
shared storage within a couple of seconds.

Hand-over only targets processes with a fresh heartbeat. A bare pid check is not
enough, because Windows reuses pids quickly.

For RunPod, processes on one computer share the profile's pod record and its last-use
time through the same storage, so they agree on which pod to use and when it is idle.
Each one watches the pod, so an idle warning may arrive twice.

## Reliability notes

- The Telegram update offset is saved **before** each update is handled. After a
  crash, a command runs at most once rather than twice. After a restart or hot reload
  within the hour, the plugin resumes where it stopped, so messages sent meanwhile are
  not lost.
- If opencode's event stream ends, the plugin resubscribes. When a run ends, any
  permission prompts still waiting for it are closed.
- List replies (`/skills`, `/sessions --limit 50`, …) are trimmed to fit Telegram's
  4096-character limit.

## Development

```bash
npm test        # node --test, no dependencies; fakes for opencode, Telegram and RunPod
```

- `index.js`: entry point, `{ id, setup }`
- `src/shared`
  - `config.js`: config (JSONC)
  - `log.js`: logger
  - `events.js`: event subscription
  - `version.js`: hot-reload detection
- `src/runpod`
  - `manager.js`: one per process. Pod lifecycle, readiness, request routing, idle
    auto-stop.
  - `api.js`: RunPod REST API v2 client and pod health check
  - `telegram.js`: `/pods` and friends, buttons
- `src/telegram`
  - `hub.js`: one per process. Events, routing, polling, security checks.
  - `api.js`: Bot API
  - `notify.js`: outbound messages
  - `questions.js`: question tool bridge
  - `commands.js`: Telegram commands; other features can register more
  - `model-menu.js`: `/model` picker
  - `store.js`: persistent state
  - `tracker.js`: live session state from events
  - `relay.js`: cross-process handover
  - `lock.js`: poller election
  - `format.js`: HTML and Markdown helpers

opencode hot-reloads the plugin when its files change. The process-wide Telegram hub
and RunPod manager detect the new code and hand over to fresh instances.
