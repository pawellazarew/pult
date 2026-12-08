# Pult

**English** · [Russian](README.ru.md)

**Run several Claude Code, Codex and ZCode (GLM) agents in the background and answer all their permission questions in one place.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/en/hero-light.png">
  <img alt="Claude investigates a rounding issue with a subagent. Conversations are grouped by project in the sidebar." src="docs/images/en/hero-light.png" width="100%">
</picture>

**English and Russian are supported** in the window, notifications and CLI. Choose **Settings → General → Language**
to select English, Russian or the system default. Unsupported system languages use English. Click Save to apply a language change and reload the window;
conversations and saved drafts remain in place. Commands, flags and JSON fields keep their original names.

For a single CLI command, override the setting with `PULT_LANG=en pult --help` (`ru` and `auto` are also supported).
The saved setting is `language: "auto" | "ru" | "en"` in `~/.pult/config.json`. Changing the interface language preserves the original language of your messages and model replies.

The **CLI** button in the sidebar footer opens daemon controls, diagnostics, and Claude Code / Codex
install, update and sign-in actions. Local diagnostics also work while the daemon is stopped.
See the [controls contract](docs/20-CLI-CONTROLS.md).

Pult automatically checks for changed Claude Code / Codex installations while its window is visible and
when you return to it. An Inbox card offers **Connect update**; **Reconnect CLIs** is also available in the
CLI panel. Both use a confirmed daemon restart, without Terminal commands. Detection never interrupts
active turns. An executable change is not treated as proof of native protocol or shared-memory compatibility.

Your messages longer than 500 characters start collapsed. Use **Expand / Collapse** to read the full
message. Model replies show their full Markdown. Copy copies the complete original text, and search opens a matching message.

## Workflow editor

Select **Flows** in the Pult sidebar. The board opens in the main workspace beside your chats. Set the run input as JSON, select a node to configure input and output types, or select a connection to configure routing and field selection. Model nodes use the selected Pult session, including its history, permissions and model settings.

Import and save a Pult workflow JSON to make it available as a reusable node in another workflow. Each run records node attempts, transitions, nested steps and failures. Graphs live in `~/.pult/flows/library/` and execution history in `~/.pult/flows/runs/`. The daemon keeps the workflow running when you close the window. After a daemon restart, check the run history. If a model step has an uncertain outcome, the run shows **Needs reconciliation**. Inspect the session and turn before starting another run. Electron process failures are recorded in `~/.pult/logs/app-crashes.jsonl` and native crash dumps in `~/.pult/logs/crash-dumps/`. All paths respect `PULT_HOME`.

Open a run in history and select an attempt to inspect its input, output, error and transitions. Each parallel branch has its own entries. You can keep an earlier attempt open while a retry runs. New runs also save the graph and its referenced subflows as they were at launch. Older runs retain their original event logs.

Try the example with `{"failed": 0}` and then `{"failed": 1}` to exercise both branches. [Sample test-report workflow](docs/examples/check-test-report.json)

For a parallel run, save the [test check](docs/examples/check-test-report.json) and [build name](docs/examples/build-name.json) to the library, then import the [parent workflow](docs/examples/parallel-test-report.json). Run it with `{"build":"42","failed":0}`. Parallel branches receive the same input. The block can wait for all branches, the first completion, or the first success. Branch errors can take a dedicated error port or be included in the result. Change `failed` to 1 to exercise the example’s error handler.

Open the agent chat in the workflow editor and describe a change. For example, ask it to add an error branch after a model step. Review the proposed steps and connections on the canvas, then refine, apply or discard the proposal. Applying updates the current draft. Use **Save** to keep it in the library.

## Scheduled tasks

Choose the clock next to Inbox. Pick a folder, provider and access mode, then schedule a task once, daily or on selected weekdays. The background daemon opens a new chat for each run, even with the window closed. Run history shows missed runs and links to the chats. Schedules use the computer’s local time. You can pause a schedule or run the task immediately.

## Codex questions and mid-turn updates

Codex questions appear as forms with choices and a custom answer field. Draft answers survive switching
between a chat and Inbox; use Cmd/Ctrl+Enter to submit. Asynchronous questions stay available while Codex
continues working. Their replies update the active turn, or start the next turn if work has already finished.

For queued Codex messages, **Send now** delivers any selected message to the active turn without stopping
it; the remaining messages keep their order. Drag the **≡** handle to reorder, or focus it and press ↑/↓.

During a Codex turn, **Steer now** (Alt+Enter) adds a clarification to the current task. **Queue** (Enter)
saves the message for the next turn. Cmd/Ctrl+Enter interrupts the current turn and sends the message.
A rejected clarification returns to the input field.

## Workspace and conversations

Choose **Normal**, **Expanded** or **Focus** in the conversation menu or **Settings → Appearance**.
Normal is the default; Expanded adds attention groups and a conversation summary, while Focus uses a compact project rail.
Switching modes keeps the current conversation, draft and attachments. Appearance settings also include theme, fonts, text size and density.

**New chat** starts a saved conversation **without a project** in the Conversations group. Use a project’s **+** button,
or choose a folder in the draft header, to work in a project. Each conversation without a project has a separate managed
working directory; global CLI instructions and account settings still apply. These are ordinary saved chats, not temporary chats.

The sidebar footer contains Inbox, connection status, network guard, diagnostics, Help and Settings.
Shortcut reminders are kept in Help. Usage is in **Settings → Usage**; attachment retention is in **Settings → Files and storage**
(7, 30 or 90 days, or forever). Retention applies to Pult’s copies and leaves original files alone.

Attachments remain named cards in the conversation. Local files larger than 25 MiB are attached as **links**
to their originals, without copying their contents into Pult’s cache. Keep the original in place until the agent
has finished; a moved, removed or size-changed file must be attached again. Small files remain cached copies.
Large images use a file path rather than native image input. Smaller images are passed as native image input to Claude and Codex;
file context is separate from the visible message text. Codex’s lightning menu selects **Normal** or **Fast**;
availability and usage depend on the model and account.

Commands and tasks sent to the background appear alongside subagents. Open a task to see its state and any result reported by the provider.
Click a subagent card or the subagent counter to open its existing history in a read-only tab.
**Open parent** returns to the original conversation and draft. Archiving completed subagents hides them from the list;
it does not delete their history or stop running work. Provider icons identify chats; the blinking dot marks active work.

## Shared memory in the experimental Rust daemon

On Apple Silicon, update the Pult package and the desktop window, then run `pult rust ui`.
This opens the Rust preview with its own chats in `~/.pult-rust`. Run `pult rust daemon status --json`
to check the backend, or `pult rust daemon stop` to stop it. The main Node.js profile still provides
built-in Preview, settings, and workflows.

Open **Settings → Memory** to search project or global notes, inspect their source and revision history,
and create, edit, pin or forget a note. Edits require the revision you read and a reason. Conflicting
changes preserve your draft for an explicit comparison. Closing this dialog keeps its draft in the current window.

The screen requires the Rust daemon's memory APIs. The stable Node daemon shows an unavailable state.
Forgetting a note removes it from search and new-turn context while retaining its history. Browsing
deleted notes after a fresh window start and physical purge remain planned. See the [owner UI contract](docs/rust/M3-OWNER-MEMORY-UI.md).

## Temporary chats

Open the arrow beside **New chat → Temporary chat**. These text-only conversations have their own
**Temporary chats** group. They have no project, attachments, dictation, tools, or user extensions.
The conversation and draft stay in the Mac daemon’s memory when you switch chats, close the window,
or reconnect from another client. **End and delete**, or restarting the daemon, clears them.
A dead provider process is never resumed as a saved chat.

Currently available with the audited **Claude Code 2.1.317**, using your existing subscription login
and one live process for multiple messages. Project/user instructions and memory are disabled;
built-in provider security instructions and managed policy remain. Codex and ZCode are unavailable
until their complete privacy contract is verified. If the network route or its configuration changes,
start a new temporary chat: a live process keeps its original route.

Pult and the local CLI do not save this conversation to history. The provider’s own data-retention
policy still applies; this does not promise removal of operating-system copies, crash dumps, or text
you explicitly copy elsewhere. Memory limits are 8 open chats, 512 KiB per chat snapshot and 4 MiB total;
exceeding a limit returns an error without falling back to disk. See [the developer contract](docs/DEV.md#%D0%B2%D1%80%D0%B5%D0%BC%D0%B5%D0%BD%D0%BD%D1%8B%D0%B5-%D1%87%D0%B0%D1%82%D1%8B-%D0%BE%D1%82%D0%B4%D0%B5%D0%BB%D1%8C%D0%BD%D1%8B%D0%B9-%D0%BA%D0%BE%D0%BD%D1%82%D1%83%D1%80-%D0%B2-%D0%BF%D0%B0%D0%BC%D1%8F%D1%82%D0%B8).

## New in 0.3.22

- Fixed-size browser pages with a thumbnail and a large Fit/100% view.
- Skills in new-chat drafts, safer Escape handling and a more compact sidebar.
- Daemon, diagnostic and provider CLI controls in the window.
- Foldable long messages, aligned composer icons and more responsive large histories.
- Large local files attached by reference, without an extra cached copy.
- An update indicator opens in-app release notes and shows download percentages.
- ZCode app resource discovery and qualified arm64 packaging.

See the [release notes](docs/releases/0.3.22.md). The desktop uses the Node backend; Rust remains an isolated opt-in experimental core.
This stable update includes no Rust binary; Rust development and acceptance continue separately.

## New in 0.3.21

- **Skills from the composer.** Type `/` in an existing chat to choose provider skills and commands. Claude uses `/name`, Codex uses `$name`.
- **Queue layout.** Rows stay inside the input width, long text truncates, and action buttons keep their size.
- **Shared status indicator.** Working is blue throughout the interface; background Claude agents stay working until completion.

See the [release notes](docs/releases/0.3.21.md) for details and current limitations. Update with `pult update` or the update button in the window.

## What it does

- **Agents keep working when you walk away.** Start a Claude Code or Codex agent in a project folder; it keeps
  working after you close the terminal or the window, and its conversation survives a reboot (a turn that was running
  at that moment is interrupted).
- **One Inbox for every question.** Whenever any agent wants to run a command or edit a file it asks about, the
  question lands in one list. Answer from the window or from the terminal.
- **Your own CLIs and subscriptions.** Pult starts the `claude` and `codex` you already installed and logged into.
  It has no account and no server, and it never reads your tokens.
- **A window and a CLI over the same saved agents.** Start and control them from the window or with `pult …`.

## How it works

```
you ──▶ pult (CLI) or Pult.app (window) ──▶ pultd (background daemon) ──▶ your own claude / codex processes
```

`pultd` is a small background process that starts the agents, keeps their conversations and collects their questions.
Saved conversations use an event journal in `~/.pult`, so the CLI and the window show the same state.
Temporary conversations stay in memory and do not enter that journal.

### Words used below

| term | meaning |
|---|---|
| **session** (also *agent*) | one conversation with Claude or Codex, tied to a folder. `pult session …` and `pult agent …` are the same command. |
| **turn** | one message from you and everything the agent does until it answers. |
| **daemon** | `pultd`, the background process. Any command starts it when needed. |
| **Inbox** | the list of questions waiting for your decision. |
| **approval mode** | how much a session may do without asking you (table [below](#inbox-and-approval-modes)). |
| **model / effort** | which model the CLI uses and how hard it thinks (`low` … `max`); passed to the CLI as is. |
| **warm** | `--warm` keeps the `claude` process alive between messages (1–2 s faster per message). |
| **worktree** | a separate git working copy on its own branch, so two agents don't edit the same files. |

## Preview and devices

Since 0.3.18, **Preview** opens a shared browser page, iOS Simulator or Android Emulator beside the chat. The browser uses Electron's existing Chromium. Mobile SDKs and system images are not bundled.

The browser page defaults to **1280 × 800** regardless of panel width. The read-only thumbnail opens a larger in-app view with **Fit / 100%** (100% requires enough space). Expanding or folding keeps the same page, forms, scroll and login; it does not take control. Use **Take control** for native input and **Esc** to fold. Large local observer frames have their own bounded quality budget; model screenshot limits remain unchanged.

Connect an installed device, watch screen updates about once a second, and select **Take control** to cancel queued agent input. Return control when ready; an already-running operation may finish during takeover. Claude and Codex share the `pult_runtime` MCP tools, including in full-access sessions. This is separate from the existing external Playwright browser.

Xcode and an iOS runtime are required for iOS; Android needs its SDK, Emulator and an AVD. iOS input also needs AXe, reused from an existing installation or Homebrew XcodeBuildMCP when available. Missing AXe can be installed from the displayed setup proposal. **Installing an add-on requires explicit consent even in full access.** Missing Xcode and Android SDK components use guided manual setup. This does not sandbox an agent with full shell access.

The built-in browser requires an open Pult window. Only virtual devices are supported. Model-requested screenshots are sent to the selected provider. Text-only models can use UI trees but cannot visually evaluate screenshots. iOS text input uses the simulator clipboard and supports Unicode; Android input currently supports ASCII only.

## Disk space warning

Pult checks the drive containing its data once a minute and shows a warning below 6 GB free.
**Start cleanup** opens a new general chat with a prepared prompt; you review and send it yourself.
In **Settings → Files and storage**, change the threshold and cleanup prompt. The default prompt follows
English/Russian interface language; custom text stays unchanged. Clear the field to restore the default.
Disk figures use decimal GB. If disk statistics are unavailable, Settings shows that status.
HTML and HTM files open as websites beside the chat, with a source toggle. Inline CSS and JavaScript and HTTPS resources are supported. Relative local assets require a web server. Truncated files remain in source view.

## Dictation and settings

Settings (`⌘,`) opens a separate workspace with sections for new chats, providers, dictation,
network guard, persistent permissions, keyboard shortcuts and updates. Draft changes survive
navigation between sections. Speech language and microphone preferences save immediately.
The sidebar has one project/chat list without a duplicate Recents area.

Click the microphone to start and finish dictation, or hold `Ctrl+Shift+Space` in the Pult window.
A preview appears under the message field as you speak, after pauses or about every five seconds
of continuous speech. Finish dictation to append the text, including the last phrase, to the draft.
Escape, switching chats or leaving the window discards the current dictation. You send the message
yourself. Recordings are limited to two minutes.

Choose and download a Whisper model in Settings → Dictation. Base (148 MB) is the default,
with tiny (78 MB) and small (488 MB) also available. Recognition runs locally after download.
Optionally choose an installed local Ollama model to proofread the transcript after recording.
If analysis fails, Pult adds the original transcript to the draft. Select Russian, English or automatic language detection, a preferred
microphone and excluded device names (AirPods by default). If no eligible device is connected,
recording does not start; an explicitly preferred connected device takes precedence over exclusions.
macOS asks for microphone access. Temporary audio is removed after transcription or cancellation.

## Requirements

- **macOS on Apple Silicon** (daemon, CLI and window) **or Linux** (daemon and CLI; there is no window on Linux).
- `git`.
- At least one CLI installed **and logged in**: `claude` (Claude Code; log in with `claude /login`) or `codex`
  (Codex CLI; `codex login`). You don't need both. Pult never shows a login form: you always log in yourself, in a
  terminal.
- Node.js is optional: if there is no `node` 22 or newer in `PATH`, the installer downloads the official nodejs.org
  build pinned in the package, checks its sha256 and keeps it inside `~/.pult/runtime`.

## Install

The installer lists the five most recent stable releases. Type a number, press Enter for the newest,
or type `q` to exit. Without a terminal, the installer picks the newest release.

```sh
curl -q --proto '=https' -fsSLO https://raw.githubusercontent.com/pawellazarew/pult/main/install.sh
less install.sh
sh install.sh
```

It installs the CLI and daemon into `~/.pult` (change with `--home`), links `~/.local/bin/pult` (`--bin-dir`), installs a user service
(launchd on macOS, `systemd --user` on Linux; skip it with `--no-service`) and runs `pult doctor --no-net`. It does not
use sudo, does not install Node system-wide and does not edit your shell profile.

**`pult: command not found`?** `~/.local/bin` is not in your `PATH`. Add it and open a new terminal:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc     # bash: ~/.bashrc
```

**What a good result looks like.** The last line of `pult doctor` counts the checks, for example
`total: ok 18 · warn 3 · fail 0`. A few `[warn]` lines are normal on a fresh install, e.g.
`[warn] pultd daemon: Not responding (normal: daemon starts on demand)`. A line that needs action is followed by `fix:` and the exact command to run.

**The app on Apple Silicon.** The installer places `Pult.app` from the selected release in `/Applications`.
If the folder is not writable, run `sh install.sh --app-dir ~/Applications`. Quit Pult (⌘Q) before replacing it.
After installation, open it from Applications or run `pult ui`.

To install just the CLI and daemon, pass a local tarball or a
[link to pult.tgz](https://github.com/pawellazarew/pult/releases/latest/download/pult.tgz) with `--from`.
On Linux, the menu requires Node.js 22 or newer. With `--from`, the installer can download Node.js itself.

**If macOS refuses to open it.** `Pult.app` is ad-hoc signed and **not notarized** (there is no Apple Developer
certificate behind it). A zip downloaded with `curl` usually opens without a prompt, because curl does not mark files as
downloaded from the internet; a browser download does, and macOS may block the first launch ("Apple could not
verify…"). In that case:

1. Try to open `Pult.app` once and close the warning.
2. Open **System Settings → Privacy & Security**, scroll down to the message about Pult and click **Open Anyway**
   (the button only appears after a blocked attempt), then confirm.

You may have to do this again for each new window version.

### From source

```sh
git clone https://github.com/pawellazarew/pult.git && cd pult
npm ci && npm run build
node dist/cli/main.js doctor                 # the CLI from this checkout
cd shell && npm ci && npm start              # the window from this checkout (macOS)
```

How Pult is built and tested: [`docs/DEV.md`](docs/DEV.md) (in Russian).

## Quick start

Pick a project folder — a git repository is recommended, so you can review and undo what the agent changed. It can't
be `PULT_HOME` (`~/.pult`) or a folder above it such as `~`: an agent that edits files without asking would be able to
rewrite Pult's own `config.json`. If your `PULT_HOME` lives elsewhere and you pick your home folder anyway, Pult warns
you: the agent could change `~/.claude`, `~/.codex`, `~/.zshrc` and the like without asking.

```sh
pult doctor                                                   # everything in place?
pult agent start w --kind claude --cwd ~/code/app             # a session named "w"; --kind codex for Codex
pult agent prompt w "fix the failing test" --wait             # send a message and wait until the turn ends
pult agent read w                                             # what the agent said
```

Session names are short Latin keys (`w`, `fix-login`); a human-readable title can be set later with
`pult agent rename w "Fix the login test"`.

**When the agent needs you.** `--wait` exits with code **3** when the turn stops at a question (for example, the agent
wants to run a command outside its folder). Then:

```sh
pult perm list                                                # id, session, tool and what exactly it wants to do
pult perm approve <id>                                        # or: pult perm deny <id> --reason "not on prod"
pult agent wait w                                             # wait for the rest of the turn
```

**Same session in the window.** Run `pult ui`: the session shows up under its project folder on the left, with the
whole conversation. Closing the window does not stop the agent. While a turn runs, one live line under your last message says what
it is doing right now, with a seconds counter — starting, thinking, writing, running `Bash npm test`, or waiting for
you (with a link to the Inbox card); reasoning text, when the provider streams it, sits under a collapsed
**Thinking** section. The line is never written to the event journal.

The sidebar groups chats inside expandable projects. Click a project to open its conversations; project order
stays fixed. A chat moves to the top once, when you send it a message (from the window, the queue or the CLI), and
then stays put while the turn runs, after it ends and while background tasks report in. Long lists have a “Show more” button, keeping the selected
and busy chats visible. “Working” and “Waiting” filters narrow the project tree. Collapsed projects show activity
and attention counts; each project has its own new-chat button and menu.
Recent conversations remain below the projects. Drag their separator, use its arrow keys, or double-click to
reset the size; the split and collapsed projects survive reopening the window. Search matches chat titles,
projects and providers. Selecting an old conversation from Recent reveals it inside its project.
⌘1…9 selects the first nine conversations in the visible list. Technical connection details are under the
connection indicator. ⌘K focuses conversation search; ⌘B hides or shows the sidebar. Model, effort and
approval mode sit in the composer. Context, subscription usage and session details open from its info button.
When reading older messages, **Jump to latest** returns to the latest reply. Drag the project sidebar, right panel,
file-tree and composer boundaries to resize them. Diagnostics has adjustable width and height. Arrow keys resize,
double-click resets, and sizes persist. Narrow windows retain room for the conversation.

Errors explain the failure and suggest a next step; original output remains under Technical details. Exit code 1
is a generic failure, not a specific diagnosis. Explicit login, network, quota and access errors get their own
explanations. A `grep`/`rg` search returning code 1 is explained as no matches.

Local PNG, JPEG, GIF and WebP references appear as previews. Click to zoom, save a copy or open the file.
New MCP screenshots and Codex image-generation results are stored separately from the journal and survive
restarts. Images are limited to 20 MB and read only from the project, Codex generation folder or this session's
image store. Remote images stay links. Older screenshot blobs already discarded by previous versions cannot
be recovered. Routine tool calls collapse into groups; errors, permission requests and images stay visible.

**Files beside the conversation.** Click **Files** or press **Cmd+P** for the project tree and file tabs.
Read code, Markdown, images and PDFs inside Pult; PDFs support page navigation, zoom and selectable text.
On narrow windows the viewer fills the workspace; Esc returns to the conversation and keeps your draft.
Codex output-file citations and local Markdown links open the same viewer. Files outside the project are
available only when explicitly linked in the conversation. Use the toolbar to open externally or reveal in Finder.
Unsupported formats have an explicit fallback; missing files show an error. Older windows retain external opening.

More: `pult agent list`, `pult agent stop w` (stop the current turn), `pult agent rm w`, `pult usage` (your 5-hour and
7-day subscription windows), `pult --help` for everything.

## Inbox and approval modes

Every question from every session goes to the Inbox (⌘I in the window, `pult perm list` in the terminal).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/inbox-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/en/inbox-light.png">
  <img alt="Inbox shows two requests: Codex wants to run a command and Claude wants to edit a file." src="docs/images/en/inbox-light.png" width="720">
</picture>

**Answering a question** (`pult perm approve <id> [--session | --rule]`, or the buttons on the card):

- **Once** — the default. **Allow**, ⌘Enter in the window and a bare `pult perm approve` allow exactly this
  one action.
- **In this session** (`--session`) — only when Codex offers it for this request: it won't ask about the same kind of
  action until the session ends.
- **Always** (`--rule`) — only when Codex offers it. "Always: commands starting with `<prefix>`" adds a Codex rule:
  that command, with any arguments, then runs **outside the sandbox and without a question in all Codex sessions**, not
  only Pult's. The same works for network access to a host. These rules are written to `~/.codex/rules/default.rules`.
  Pult marks the line it caused with a `# pult: rule=…` comment; marked rules are listed (date, source session) in
  Settings → **Always rules** and by `pult perm rules`, and can be revoked there or with `pult perm rules revoke <id>` —
  only the marker and that line are removed, a running turn is not interrupted. Codex reads rules only at start-up, so
  after a revoke Pult restarts its Codex: at once if it is idle, otherwise when turns, background work and questions
  finish (until then the rule still applies there); conversations resume where they were, but "this session" approvals
  of every Codex session are reset. A codex running outside Pult (terminal, IDE) keeps the rule until it restarts. On
  Linux the file is edited without codex's lock (on macOS under it). Pult also tells you if other lines still
  allow the same thing. Unmarked lines are never touched.
- **Claude** doesn't offer reusable rules to Pult today, so Claude cards only offer "once".
- **A card says when it shows less than will run.** The secret filter masks tokens and URL credentials on
  the card (`<token>`, `<redacted>`), and Codex fields are clipped; the ORIGINAL command still runs.
  Email addresses remain readable. Previously masked history is unchanged. Such a card is marked “Some content is hidden” and `pult perm list` prints `WARNING: not everything is shown`; if unsure, deny. ⌘Enter only approves a card you can
  see: the open session's own request or one in the open Inbox. Pressed in a session's reply box, it only approves that
  session's own request — never a card of another session.
- **A dead agent's question goes away.** If the `claude` process that asked dies, its card leaves the Inbox as "deny".
- **Silence is a no.** Nobody answered within 10 minutes, the daemon went away, the agent was stopped — the answer is
  "deny".

## Starting a chat

There is no "New session" dialog. **⌘N**, the **New chat** button or **+** next to a project opens an empty
**draft** right away, with the cursor in the input: type the task and press **↵** — the chat is created and gets
the message in one step. Choose the project in the header. Below the input are **provider and model · effort · access · ⋯**
(a separate worktree branch, the agent browser). Each menu opens next to its chip; ⌘⇧I, ⌘⇧E and ⌘⇧M open the model,
effort and access menus, ⌘⇧O the folder menu and ⌘O the system folder picker.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/new-chat-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/en/new-chat-light.png">
  <img alt="An empty chat for landing-copy with the project selector in the header and the message field below." src="docs/images/en/new-chat-light.png" width="720">
</picture>

- **Folder.** **New chat** opens a draft with **No project** selected. To start in a particular folder, click **+** next to
  its project in the sidebar, choose it in the draft header, or drop the folder onto the draft.
- **Model and effort** come from Settings (⌘,) → New chat defaults. The draft does not reuse the "last choice" any more.
  `pult agent start` takes access only from `--approval` (otherwise **Ask**), never from the window's defaults.
- **Access is remembered per folder.** The level you pick when sending, or change later in that chat, becomes the
  folder's access, **Read only** included; the next chat you start in that folder uses it. A new folder starts with
  **Edit workspace without asking** or the default from Settings. **This chat only** in the
  access menu keeps the folder's memory untouched, and an abandoned draft never writes it. The key is the real folder
  (`realpath` plus device and inode): a symlink is the same folder, a replaced folder loses its memory, a worktree
  writes to its main repository, and parent or nested folders inherit nothing. Memory lives in `~/.pult/folders.json`.
- **Full access** is never turned on by itself: without a valid consent a remembered `full` becomes **Ask**
  with **Turn on again**, and a draft from a `pult://new` link always starts at **Ask** with
  **Turn on for this chat** — that click is not remembered for the folder.
- **Drafts.** An empty draft disappears when you leave it (or press Esc). A draft with text stays in the sidebar and is
  kept by the daemon (`~/.pult/drafts/`), so it survives a window restart. Sending is idempotent: if the reply is lost,
  **Retry** uses the same request and never creates a second chat or sends the message twice.
- **Readiness.** The draft opens at once and checks the provider in the background; only "not signed in" and "CLI does
  not start" block sending, with the fix command and **Check**.

**Approval mode** of a new chat is the access chip (`--approval` in the CLI):

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/new-chat-access-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/en/new-chat-access-light.png">
  <img alt="The access menu for a new Claude chat, with folder edits selected and a switch to apply the choice to this chat only." src="docs/images/en/new-chat-access-light.png" width="720">
</picture>

**Attachments in the composer** (window 0.1.21). Drop files, paste files copied in Finder, paste a screenshot,
or use the **＋** button. Cards show names, sizes, remove buttons and PNG/JPEG thumbnails; your text stays in
the input. You can send an attachment without text. A screenshot without a disk file needs no manual saving.

Pult saves copies of files up to 25 MiB under `~/.pult/attachments/<session>/<date>/`, so deleting their original
temporary file does not break the attachment. Larger local files are explicitly labelled references: their contents
are not copied and the original must stay available. Limits: 20 attachments per message and 1 GB of cached copies
per day. Copies expire after 30 days; originals remain unchanged. Removing a card only removes it from the draft, keeping copies used by
messages. Draft attachments survive reopening; saved files are checked before sending. In a new chat draft you can
attach files before the chat has a name; sending moves cached copies into the final session's folder and keeps references pointed at their originals. Directories remain
explicitly labelled references rather than recursive copies. Dropping a folder outside the input selects the
chat folder. Pasting text from Office still pastes text.

Older windows retain path insertion. Update the window (Settings → Updates → Restart and update) for cards and memory-backed files. Cached attachments are scoped to their session. Linked originals keep the provider’s normal file-access and sandbox rules; a link does not grant access to their parent directory.

| mode (window label) | Claude | Codex |
|---|---|---|
| `read-only` (Read only) | no edits; every command asks | `read-only` sandbox; anything wider asks |
| `ask` (**Ask**) | explicit `--permission-mode manual`: edits and commands ask, your allow rules still apply | `workspace-write` sandbox; anything wider asks |
| `workspace` (Edit workspace without asking, default for a new folder) | `acceptEdits` | `workspace-write`, no questions |
| `full` (Full access) | `bypassPermissions` | `danger-full-access`, no questions |
| `inherit` (As in Claude settings, Claude only) | no flag: your `defaultMode` applies; `bypassPermissions` there counts as `full` | — |

Every turn includes an explanation of the selected mode, including after a live mode change. For Codex,
`workspace` rejects requests to leave the sandbox; switch the session to `ask` and repeat the request when that access
is needed. Nested CLIs inherit the sandbox, so `Not logged in` there alone does not establish that the terminal login
has expired. Claude's `acceptEdits` follows its own permission rules for other tools.

`full` means no sandbox and no questions: the agent can do anything your user can. The window asks once, for all
providers (Claude, Codex, ZCode), and stores the consent in `PULT_HOME/consent.json`; after that `full` switches without a dialog and the chat is
marked red (header, composer, sidebar). The daemon checks the consent itself at every start, mode change and turn:
revoke it in Settings → Access and the next turn of every `full` session runs in explicit `ask`. The CLI keeps a one-off
grant per session (`--yes`), which neither writes nor needs the consent. The red mark follows the mode the provider
actually reports (Claude `system/init`, Codex `thread/start`; ZCode does not report its mode — `--mode yolo`
is shown as “unconfirmed”), and stays on until a full-access process has finished.
Claude sessions created before this version in `ask` keep their behaviour as `inherit`.

## Changing a session later

Model, effort and approval mode of a live session can be changed at any time: select the corresponding control below the
message field, or run `pult agent set <name> [--model M] [--effort E] [--approval A] [--yes]`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en/settings-menu-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/en/settings-menu-light.png">
  <img alt="The model menu above the message field in a running Claude session, with Sonnet selected." src="docs/images/en/settings-menu-light.png" width="720">
</picture>

- The change applies from the next turn; the running turn and pending Inbox questions are untouched.
- The first turn after a model change costs more: each model has its own prompt cache.
- Changing access in a live chat from the window also becomes the folder's access for the next ⌘N.
- Defaults for new chats live in Settings (⌘,). `pult agent start` uses the same resolver as the window but only the
  defaults of the provider given by `--kind` (`config.json` → `newSession.defaults`), never folder memory, so scripts
  stay predictable.

## Updates

**In the window: the update indicator in the sidebar footer, or Settings (⌘,) → Updates.**
The indicator opens **What's new** with the release version, date and changes. Pult and its window share one version number; the update action
updates both. The Settings
section shows the installed version (“Pult 0.3.16”; the window's own number only when it differs), the channel status
and when the channel was last checked; **Check now** starts a check immediately. The toggle **Check for updates automatically** is `updates.check` in `config.json`.

How an update goes:

1. A check (every 6 hours, when the window comes back after an hour, or **Check now**) finds a newer signed
   release, and Pult downloads and verifies it in the background right away: the package into `PULT_HOME/versions/<v>`
   without switching to it, the window (macOS, Apple Silicon) into `PULT_HOME/apps/ready-<v>`. This happens only with
   automatic checks on or after you pressed **Check now**. The indicator and What's new window show download
   percentages from actual bytes, separately for the package and desktop app. Verification and preparation have their own status;
   closing the window leaves the download running. A failed download is retried later; the button
   downloads it anyway.
2. When everything is ready, the update window says that Pult X is ready. Release notes come from the signed update
   manifest; older channels without inline notes keep a link to the release page.
3. **Restart** waits for running turns to finish. Choose **Now** to restart immediately.
   While Pult is updating, new messages stay in the input field so you can send them after the restart. Then the daemon switches to the new version and restarts, and the new daemon closes the
   window, swaps `Pult.app` and opens the new window. The update status says “Restarting…”. Agents keep their
   sessions; unsent text in the message box survives.
4. A failure is shown with **Retry**. A daemon that fails its start-up check is rolled back, a window that
   does not come up within 60 seconds is put back, and a window replaced while it was closed can be put back with
   **Restore** followed by the version number if its first start fails.

If the channel already has an even newer version when you press the button, that one is installed, and Pult says so.

**Updating from 0.3.15 (window 0.1.21): one extra click, once.** 0.3.15 updates itself to 0.3.16 the old way, and the
window keeps showing the 0.3.15 interface. After the restart that window offers **Update window** for version 0.3.16 in the banner and in Settings — press it once. From then on the single
button does both.

In the terminal:

```sh
pult update              # check, download, verify, install, restart the daemon
pult update --check      # only check: exit 0 — up to date, 10 — an update is available
pult update --stage      # download and prepare the new version without switching (the daemon does this itself)
pult update --list       # versions on disk
pult update --to <ver>   # switch back to a version from `pult update --list`
pult update --app        # update only the window (Pult.app, macOS) from the same channel
pult update --app --rollback   # put the previous window back if the new one failed on its first start
```

- `pult update` from the terminal updates the package only. The window then offers **Restart** for the prepared version,
  which replaces or restarts the window; `pult update --app` does the same from the terminal.
- `pult update` (also `--from`, `--to`) restarts the daemon, so it refuses while turns are running. Using `--force` interrupts them. If the daemon is preparing an
  update in the background at that moment, `pult update` waits for it (up to 10 minutes) instead of refusing.
- `latest.json` of the latest GitHub release is signed with Ed25519 (the public key is built into Pult); the package
  and the window zip must match the size and sha256 in the signed manifest. Anything else is refused and nothing is
  installed. A version prepared in the background is not downloaded again; without network, `pult update` can still
  switch to the version the window asked for if it was prepared earlier.
- The daemon checks a minute after start, then every 6 hours, and when the window comes back to the screen if the last
  check is older than an hour (at most once per 10 minutes). Running turns are not cut off, and a version that fails
  its start-up check is rolled back automatically.
- **The window (macOS, Apple Silicon).** The daemon checks the window zip's size and sha256 against the signed manifest,
  then the bundle id, version, architecture and code signature, puts the new bundle next to the old one, closes the
  window, swaps `Pult.app` in place with two renames and opens the new one. If the new window is not up and working
  within 60 seconds, the old one is put back and reopened, and that version is not offered again
  (`pult update --app --force` retries it). If the daemon is stopped mid-swap, the next start finishes or rolls back.
  If the window was closed during the update, the previous window is kept until the new one has started once. Another
  open window (a second copy of `Pult.app`, a development window) has to be closed first; Settings says which. If the
  window folder is not writable (for example, a non-admin user and `/Applications`), the bundle is not touched and
  Settings tells you how to replace the window by hand (download `Pult-arm64.zip` as in
  [Install](#install)); the button still restarts the window so it shows the new interface.

## Network & privacy

Pult has no telemetry. Pult starts Claude Code sessions with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` to turn
off Claude Code telemetry, error reporting and automatic updates. The Provider settings still offer manual updates.
Pult generates session titles locally from the first words of your message. Set `"autoTitle": false` in
`config.json` to turn off automatic titles.

Besides your agents' own traffic, Pult makes these requests:

- **Exit-country check.** Providers don't serve some regions, and a request from there can put your account at risk.
  So before an agent's first turn, and before any turn after more than 60 s of idle time, Pult checks the exit country
  using the configured route via `https://cloudflare.com/cdn-cgi/trace`. Cloudflare sees the exit IP. If the country is unknown or in the guard list (`RU, BY, CN, IR, KP, SY, CU`
  — Pult's own conservative list, not an official one), it refuses to start the turn (exit code 4) rather than risk
  your account. See [Network guard](#network-guard) to change the list or allow only chosen countries.
- **Update check.** One `GET` of `latest.json` from github.com every 6 hours (and when the window returns after an hour
  or more, at most once per 10 minutes), with the header `user-agent: pult/<version>` and no identifiers. Turn it off in
  Settings (⌘,) → Updates or with `{ "updates": { "check": false } }`; **Check now** still works. A newer
  package and window are downloaded right after a check finds them (only with automatic checks on, or after **Check now**) and installed only when you press the button.

After editing `~/.pult/config.json`, run `pult daemon stop`; the next command starts the daemon with the new settings.

### Network guard

The common rule decides which exit countries may run turns when there is no model or provider override.
Change it in Settings (⌘,) → Network guard, with `pult net guard`, or in `config.json`:

- **Deny** (default) — refuse a turn when the exit country is in the list: **Block listed countries**.
- **Allow** — refuse unless the exit country is in the list: **Allow only listed countries**. An empty list is not
  accepted.
- An unknown exit country is refused in both modes.

```sh
pult net guard                    # show the rule
pult net guard --allow DE,FI      # only these exit countries (ISO 3166-1 codes)
pult net guard --deny RU,BY       # every exit country except these
```

```json
{ "network": { "guard": { "mode": "allow", "countries": ["DE", "FI"] } } }
```

The countries above are only examples. The window shows each provider's last known exit country and whether the new rule
would let it through; **Check network** checks again. A change made in the window or with `pult net guard` applies from
the next turn of every session, without restarting the daemon; a running turn is not interrupted. The old top-level
`guardCountries` list still works as a deny list; if `network.guard` is present, it wins, and saving the rule from the
window or `pult net guard` removes the old key. `pult doctor` shows the rule. If `config.json` has allow mode with no
valid country, or a `network.guard` Pult cannot read, every turn is refused until you fix it. Deny mode with an empty
list turns the guard off (doctor warns).

In Settings → Network guard, a model can use its own country rule. In `config.json`,
put the rule under `network.modelGuards` using the provider and exact, case-sensitive
model ID. A `"*"` entry applies to the whole provider when no exact rule matches.
Sessions without either rule inherit the common guard. ZCode chooses its model
inside the provider, so its provider-wide rule applies when the model ID is unknown.

```json
{
  "network": {
    "modelGuards": {
      "codex": { "gpt-5.4": { "mode": "allow", "countries": ["DE", "FI"] } },
      "zcode": { "*": { "mode": "allow", "countries": ["FI"] } }
    }
  }
}
```

With a model or provider-wide override, `auto` checks the configured proxy first
and tries the direct route if the proxy exit fails the rule. `required` keeps the
proxy mandatory. The daemon checks the actual exit country on either route.

**Proxy.** By default there is none: agents and the country check go out directly. To send a provider through a local
proxy, set `network.<provider>.proxy` (the address below is only an example):

```json
{
  "version": 1,
  "network": {
    "claude": { "mode": "auto", "proxy": "http://127.0.0.1:10808" },
    "codex":  { "mode": "auto", "proxy": "http://127.0.0.1:10808" }
  }
}
```

- `auto` tries the proxy with a real request and goes direct if it is dead (the country check still applies);
  `required` blocks the turn if the proxy is unavailable or missing. Pult checks and configures the route before a turn.
  Blocking direct connections from the agent and its tools requires an OS or VPN rule. `off` (the default) uses a direct route.
- The agent gets the proxy as `HTTPS_PROXY` (Codex also `ALL_PROXY`), with `NO_PROXY` for localhost.
- Services that must bypass the proxy (say, a work tracker behind a company VPN) go to `network.<provider>.noProxy`:
  `"noProxy": [".corp.example", "10.0.0.0/8"]`. Write domains as `.domain`.
- `pult doctor` shows the chosen path per provider.

## Security

Pult runs agents as your user. Its daemon listens on a unix socket in `~/.pult/run` (mode 0600), and whoever holds the
token in `~/.pult/run/token` controls every session. What Pult does about that, and what it can't do:

**What Pult protects**

- **A sandboxed Codex can't reach the daemon.** Codex `workspace-write` and `read-only` without network block even the
  connection to the socket (not in `full`, which has no sandbox). `pult doctor` warns when your Codex config opens it:
  `sandbox_workspace_write.network_access = true` (also in the selected `profile`), or a permission profile that allows
  unix sockets.
- **Ask keys instead of the token.** The permission helper of each `claude` process (`pult mcp-ask`) gets its own key,
  bound to one session and revoked when that process exits. With it, the helper can only ask questions for its session;
  it never reads the token file. The token can't ask questions on an agent's behalf.
- **Claude's Read and Edit tools are denied for Pult's run folder.** Every Claude session gets `deny` rules for `Read` and
  `Edit` on `~/.pult/run`; Claude applies deny before your own allow rules, and it also refuses simple Bash reads of that
  folder such as `cat ~/.pult/run/token`. **Bash is not covered as a whole:** an allowed interpreter
  (`Bash(python3:*)`) or an allowed recursive search over a parent folder (`grep -r ~/.pult`) can still read the token.
  In `read-only`, every Bash command asks, even if your settings allow it.
- **An approval can't swap the command.** Approving a card runs exactly the request the agent made; `perm.resolve`
  refuses a replaced input. The journal records which client answered (`shell#3`, `cli#7`).
- **Cards say when they hide something** (masked secrets, clipped fields), and ⌘Enter approves only a card you can see.
- **Session folders can't cover `~/.pult`**, so an agent with write access to its folder can't rewrite Pult's config.
- **Pasted images live outside the run folder.** `~/.pult/attachments` is a sibling of `~/.pult/run`, not inside it:
  `--add-dir` opens to each Claude session only the images pasted into that session, and the deny rules on the run folder
  stay as they are.
- **Network guard.** Turns don't start from refused exit countries (see [Network guard](#network-guard)).

**What Pult doesn't protect**

- **Code running as your user can do anything Pult can:** read the token, connect to the socket, or edit `~/.pult`
  directly. Any command an agent runs outside a sandbox is such code.
- **One approved escalation is full control.** Approving a command outside the sandbox (or a Claude Bash command) gives
  the agent everything your user has, including Pult. Read commands before approving them.
- **Don't allow interpreters or recursive readers in Claude allow rules** (`Bash(python3:*)`, `Bash(node:*)`,
  `Bash(sh:*)`, `Bash(grep:*)`, `Bash(find:*)`): in `ask` and `workspace` they run without a question and can read the token.
- **Keep Codex network off** in the sandbox unless you need it.
- **`--yes` / `confirm: true` for `full` guards against typos, not against an attacker.** It is not a second factor.

## Where data lives

Everything Pult keeps is in `~/.pult` (or `PULT_HOME`), readable only by you:

| path | what |
|---|---|
| `events/` | the event journal: every message, answer, tool call and question |
| `sessions.json`, `projects.json` | your sessions and the project folders in the window |
| `folders.json`, `drafts/`, `start/` | folder history and remembered access, unsent drafts, the start journal (kept 7 days) |
| `config.json` | settings (network, updates, defaults for new sessions) |
| `versions/`, `current` | installed Pult versions and the active one |
| `runtime/` | Pult's own Node.js, if the installer downloaded it |
| `worktrees/` | git worktrees created with `--worktree` |
| `exports/` | conversations exported to Markdown |
| `logs/` | daemon logs (`pult daemon logs`) |
| `browser/`, `mcp/` | the optional browser for agents: per-session profile and the Playwright MCP server |

Your conversations with Claude and Codex are also stored by those CLIs themselves, as usual.
To try Pult without touching your real state: `PULT_HOME=$(mktemp -d) pult …`.

## Uninstall

```sh
pult daemon stop
pult daemon uninstall          # remove the launchd / systemd service
rm ~/.local/bin/pult
rm -rf ~/.pult                 # all sessions, journals, settings and installed versions
rm -rf /Applications/Pult.app
```

Codex "always" rules you allowed stay in `~/.codex/rules/default.rules`. Revoke the ones Pult marked first
(`pult perm rules`, then `pult perm rules revoke <id>`); remove unmarked lines by hand.

## FAQ

**Does it work with my Claude Pro / Max / Team subscription?** Yes: Pult uses whatever `claude` and `codex` are
logged into. `pult doctor` shows exactly which subscription Pult's agents will spend, under
`Claude subscription` or `Codex subscription`. To switch, log the terminal CLI into another account (`claude /logout`, `claude /login`).

**Does it cost anything extra?** No. Pult is free; agent turns count against your existing subscription limits
(`pult usage` shows them).

**Do I need both `claude` and `codex`?** No, one is enough.

**Can I use it without the window?** Yes. Everything works from the CLI, and on Linux the CLI is the only interface.

**Windows? Intel Mac?** No. Windows is not supported; the window is built for Apple Silicon only, and the daemon and
CLI are tested on Apple Silicon Macs and Linux.

**What happens on reboot or when the laptop sleeps?** The service starts the daemon again, and every conversation
resumes on your next message. A turn that was running when the machine went down is interrupted; send the message
again (the window offers "retry").

**Is it safe?** By default (`ask`), anything outside the agent's own settings or sandbox waits for your answer, and an
unanswered question is a "no". `workspace` lets the agent edit files in its folder without asking; `full` removes the
sandbox and all questions and requires an explicit confirmation. Pult runs everything locally, as your user.

## Known limits

- No `opencode` adapter yet; it comes in a later release.
- The exit-country check runs **before** a turn. If your VPN drops mid-turn, traffic may go direct until the next
  check; a kill switch in the VPN client prevents that.
- "In this session" and "always" answers exist only for Codex, and only when Codex offers them.
- Claude Code's auto-memory (`~/.claude/projects/…/memory/`) is written by the CLI itself and does not go through the
  Inbox.
- Codex sandbox-widening requests, model questions to a human and MCP elicitation are not handled yet: they get an
  error, and the turn usually still finishes.
- The event journal is not rotated.
- The window updates itself only on macOS with Apple Silicon; on Linux the window runs from a working copy.
- The Linux service is checked against the unit file only; it has not been run under a real systemd in CI.

## Troubleshooting

Start with **`pult doctor`** (`--json` for scripts, `--no-net` to skip network checks). It checks Node, where `claude`,
`codex` and `git` live, whether you are logged in, which subscription will be spent, the network and exit country per
provider, permissions of `~/.pult`, the daemon, the active version and the service — and prints a fix command under
every `[fail]`.

- **Not logged in** (`Claude login` / `Codex login` is red). Run `claude /login` or `codex login` in a terminal, then
  `pult doctor` again.
- **Exit code 4 (network guard blocked the turn).** Your exit country is unknown or refused
  by the guard rule (see [Network guard](#network-guard)). Connect a VPN or proxy and send the message again;
  `pult doctor` shows the detected country per provider.
- **The window says the daemon is not running** (“daemon unavailable”). Click **Start** in the banner, or
  run `pult daemon stop && pult daemon start`. The reason is in `pult daemon logs`.
- **Permission questions don't appear.** Check the session's approval mode in the composer: in `workspace`
  and `full` there are no questions by design. In `ask`, Claude follows your own Claude settings, so actions those
  settings already allow won't ask. `pult perm list` shows what is waiting right now.
- **macOS asks "“node” would like to access files in your Desktop folder".** Click "Allow": the agent works in a folder
  inside `~/Desktop`, `~/Documents` or `~/Downloads`.
- **Linux: the daemon stops when you log out.** `systemd --user` needs lingering: `pult daemon install` enables it, or
  prints `sudo loginctl enable-linger <user>` if it can't.

**Exit codes** (`pult agent prompt --wait` and other commands):

| code | meaning |
|---|---|
| 0 | done |
| 1 | error |
| 2 | timeout |
| 3 | waiting for you — see `pult perm list` |
| 4 | network blocked by the exit-country guard |
| 5 | provider unavailable or subscription limit reached |
| 10 | an update is available (`pult update --check` only) |

More cases (VPN and tunnels, Codex moving after a ChatGPT.app update, service messages) are in the Russian manual,
section [Troubleshooting](README.ru.md#%D0%BD%D0%B5%D0%BF%D0%BE%D0%BB%D0%B0%D0%B4%D0%BA%D0%B8).

## Terms & providers

*As of Oct 2026. This is not legal advice.*

- Pult runs **your own, unmodified** `claude` and `codex`, logged into **your own** accounts, on **your own** machine.
  It never reads or stores your tokens and proxies nothing.
- Whether many agents in parallel still count as "ordinary, individual usage" is not defined by the providers; if a
  provider decides otherwise, enforcement would hit **your** account. You are responsible for following their terms.
- Pult is not affiliated with or endorsed by Anthropic or OpenAI.

<details>
<summary>The exact provider terms and how Pult fits them</summary>

**Anthropic.** The [Claude Code legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) prohibits
third-party developers from offering Claude.ai login in their products, from routing requests through Free, Pro or Max
plan credentials on behalf of their users, and from collecting or storing users' tokens. The same page draws an explicit
line: «Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude
subscription». It also says that Pro and Max limits «assume ordinary, individual usage», and that Anthropic «may
[enforce] without prior notice». And on products built around Claude Code: «Unless we've mutually agreed otherwise,
preinstalling or running Claude Code in your products or services (e.g. in hosted sandboxes or other agent
infrastructure) requires agreeing to our Commercial Terms of Service…». That point is about products that host or ship
Claude Code for their customers. Pult hosts nothing and neither preinstalls nor downloads Claude Code: it launches the
copy you installed and logged into, on your own machine.

**How Pult fits.**

- It runs your own, unmodified `claude` and `codex` binaries, which you installed and logged into yourself. Pult does
  not download Claude Code for you.
- It never reads `~/.claude/.credentials.json`, the macOS keychain or `~/.codex/auth.json`. From `claude auth status` it
  takes only the plan type and login method; your email and organization never reach its reports or logs.
- No proxying of requests, no server, no accounts: everything runs on your machine, as your user.
- Pult has its own name and logo. Provider names and icons identify the CLIs used by each conversation;
  [asset notices](ui/assets/providers/NOTICE.txt) accompany the icons.

**The honest risk.** Whether many agents running in parallel still count as «ordinary, individual usage» is not defined
anywhere. If a provider decides it is not, enforcement would hit **your** account, not Pult. You are responsible for
complying with your provider's terms. Pult is not affiliated with or endorsed by Anthropic or OpenAI.

**OpenAI.** We found no specific terms about third-party apps driving `codex app-server` with a ChatGPT login. The
ChatGPT Terms of Use apply to your login.

</details>

## Contributing & issues

- **Bugs and ideas:** [GitHub Issues](https://github.com/pawellazarew/pult/issues). Please include the output of
  `pult doctor` and what you expected to happen. Credential secrets are filtered, but the output may contain
  email addresses, organization names and local paths. Review it and remove private details before sharing.
- **Security issues:** please don't open a public issue — use private vulnerability reporting on the
  [Security tab](https://github.com/pawellazarew/pult/security) ("Report a vulnerability").
- **Code:** the one check for every change is `./scripts/ci-check.sh` (the same as CI). Architecture and tests are
  described in [`docs/DEV.md`](docs/DEV.md) (in Russian).

## License

Pult is [MIT](LICENSE)-licensed. The window bundles third-party parts under their own MIT-compatible licenses: the
Geologica, Onest and JetBrains Mono fonts (SIL OFL 1.1, see [`ui/fonts/LICENSES.md`](ui/fonts/LICENSES.md)); React,
react-dom and scheduler (MIT); Electron (MIT, with the Chromium licenses that electron-builder ships inside the app).

### Codex model capacity

For `Selected model is at capacity`, Pult makes at most three attempts in total, waiting 2 and 5 seconds before
retries. The conversation shows the attempt number; Stop cancels the wait. Automatic replay is limited to turns
with no response text or tool activity. Subscription limits, permission failures and unknown errors are not retried.
After exhaustion, the error card explains model capacity and suggests waiting or choosing another model.
