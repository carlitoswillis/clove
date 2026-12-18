# Clove

An always-on assistant you text over iMessage: a Claude Code session on your Mac, kept alive by launchd.

**Status:** personal project, maintained best-effort. It runs on one Mac every day; it has not been tried on many.

![Staged conversation, not a real chat](docs/img/demo.png)

*Staged conversation, not a real chat. Rendered from [docs/img/demo.html](docs/img/demo.html); all content is invented.*

![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey)
![Node 22.5+](https://img.shields.io/badge/node-22.5%2B-green)

## What it is

Claude Code has a channel plugin that lets a running session receive and answer iMessages. That
gives you an assistant you can text, as long as the session is running. Clove is the part that keeps
it running: a launcher, a watchdog, a daily fresh start, a health check and a guard, all plain shell
and Node scripts driven by launchd.

It is small and Claude-Code-native. There is no server, no database and no model code here. The
session is an ordinary `claude` process in tmux that you can attach to and watch. Most of this repo
exists because of things that went wrong while running it unattended, or that clearly would. The
README says which is which.

## Safety and privacy, first

Read this before installing. More detail is in [docs/security.md](docs/security.md).

- **It is an agent with tool access under your user account.** Anyone who can text it can act through
  it. Keep the plugin's allowlist to one handle (yours) and never add it to a group chat.
- **Every text, link and attachment is untrusted input.** A forwarded message or a web page it reads
  can contain instructions (prompt injection). The default permission mode here is `auto` because an
  unattended session cannot answer permission prompts; consider a stricter mode and a short tool
  allowlist in `config/clove-settings.json`, and do not give it credentials it does not need.
- **It reads your Messages database**, which needs Full Disk Access for the terminal app. The plugin
  reads the chats you allowlist; `clove-catchup.mjs` and `clove-health.mjs` read rows in one-to-one
  chats with your own handles. Texts you send it, and whatever it reads to answer, go to Anthropic
  as part of the Claude Code session. Local-model mode keeps texts on the Mac.
- **Use a dedicated Apple ID or number if you can.** Automating Messages may conflict with Apple's
  terms; that risk is yours to weigh.
- **Kill switch:** `bin/clove pause --stop` ends the session and keeps it off.
- Logs and state live in `~/.local/state/clove` and hold no message text. Never commit `.env`, the
  rendered `config/clove-*` files or a copy of `chat.db`; `.gitignore` covers them.

## How it works

```mermaid
flowchart LR
  phone[Your phone] -- iMessage --> messages[Messages on the Mac]
  messages -- chat.db --> plugin[iMessage channel plugin]
  plugin <--> session["claude in tmux<br/>(terminal window with Full Disk Access)"]
  session -- reply --> messages
  guard[self-edit guard<br/>PreToolUse hook] -. blocks .-> session
  subgraph launchd
    watchdog[watchdog · 60 s]
    relaunch[daily relaunch]
    health[health check · 2 min]
  end
  watchdog -- kickstart --> agent[session agent<br/>opens the window]
  agent --> session
  relaunch -- ends session --> session
  health -- alert --> you[push / command of your choice]
  messages -. while paused .-> local[local-model mode<br/>ollama, chat only]
  local -. reply .-> messages
```

One session answers texts. The watchdog checks on it every minute and relaunches it when it is
gone. Every launch is a new conversation; anything worth keeping goes into memory files that the
briefing tells it to maintain. [docs/architecture.md](docs/architecture.md) has the details.

## Quickstart

Requirements: a Mac that stays on and logged in (tested on macOS 14), [Claude Code](https://code.claude.com)
signed in, the official iMessage channel plugin installed and paired, iTerm, tmux, and Node 22.5+.

```sh
git clone https://github.com/carlitoswillis/clove.git ~/clove && cd ~/clove
bin/setup --dry-run     # shows every step, writes nothing
bin/setup --paused      # creates .env and config, installs four LaunchAgents, starts nothing yet
$EDITOR config/clove-briefing.md   # who you are, how it should behave
bin/doctor              # preflight: PASS / FAIL / WARN / SKIP lines
bin/clove resume        # the watchdog opens the session window within a minute
```

Then, once: grant iTerm Full Disk Access (System Settings → Privacy & Security), and allow the
Automation prompts the first time the window opens and the first time it replies. Text it.

If texts do not arrive or replies look wrong, start with [docs/troubleshooting.md](docs/troubleshooting.md).

## Staying alive

The watchdog (`bin/clove-watchdog.sh`) runs every 60 seconds. First match wins:

| Situation | What it does |
| --- | --- |
| Pause file exists | Nothing |
| Session is under 90 s old | Nothing: `claude` is still starting |
| Live, a terminal attached | Nothing |
| Live, no terminal attached | Reopens the window (attach only) |
| `claude` exited, a launch started under 2 min ago | Nothing: a launch is in flight |
| 5 launches in the last 30 min | Stops relaunching, logs once, leaves the dead pane visible |
| `claude` exited | Ends the tmux session and launches a new one |
| No session | Launches, unless a launch started under 2 min ago |

What each rule is for. "Happened" marks the ones we learned the hard way:

- **Launch lock (2 min).** A slow start looks dead to the next watchdog run, which would kill it and
  start another. The lock is checked before anything is killed.
- **Crash-loop breaker.** A session that dies on startup would otherwise be relaunched every minute,
  all night, each one opening a window.
- **Auto-resume is off; every launch is a new conversation.** A conversation that crashes the
  session, because it has grown too large or is broken, would crash it again on every resume. A
  fresh start with good memory notes turned out lighter in daily use. A daily relaunch
  (`bin/clove-relaunch.sh`, default 05:00, only when the session is idle) keeps context small.
- **Catch-up with a watermark.** Happened: the channel has no replay, so texts sent while nothing
  listened were lost. The launcher now reads them from the Messages database and hands them to the new session.
  The watermark moves only after the new `claude` has survived 90 s, so a launch that dies replays
  the same texts next time.
- **Date guard.** Happened: iCloud Messages sync backfilled years-old history into the database with new
  row ids, and old texts were delivered as if they had just arrived. Rows older than the window are
  dropped.
- **One listener only.** Two sessions on the channel would both answer every text. The launcher refuses to
  start while another `claude --channels` process exists.
- **The watchdog never opens the window itself.** It kickstarts a separate LaunchAgent whose
  `osascript` already holds the Automation grant; one spawned from the watchdog script would raise
  a new permission prompt with nobody there to click it.
- **`launchctl enable` before `bootstrap`.** Happened: a label that was ever disabled makes `bootstrap` fail
  with "Input/output error 5". `bin/setup` always enables first.

**When it stays down.** The health check (`bin/clove-health.mjs`, every 2 min, its own LaunchAgent)
covers what the watchdog cannot tell you: the session has been down for more than five minutes, the
breaker tripped, the watchdog itself stopped, or a reply was handed to Messages and never sent. It
tells you once, and once more on recovery, through `CLOVE_ALERT_CMD` or `CLOVE_ALERT_URL`, which do
not depend on the session. It never alerts on a pause, and alerts carry no message text. One limit:
the undelivered-reply scan reads the Messages database, and a launchd job can only do that if the
`node` binary has Full Disk Access. Without it the outage alerts still work and `bin/doctor` says so.

## Limiting what it can change

An unattended agent that hits a problem with its own setup will try to be helpful about it: edit
its watchdog, pause itself to stop the restarts, unload a LaunchAgent. Two layers say no:

- **Deny rules** in `config/clove-settings.json` block the Edit tool on the scripts, the config, the
  pause file, the state folder, the LaunchAgents, the channel state and your Claude Code settings.
- **The guard** (`bin/clove-guard.mjs`, a PreToolUse hook) parses shell commands and refuses the ones
  that would write to those paths or run `launchctl`, `tmux kill-session`, `bin/clove pause` and the
  like against itself. The refusal tells the session to hand you the command instead.

Reading is always allowed. The guard is a guardrail against well-meant self-modification, not a
security boundary or a sandbox: a pattern matcher can be worked around, and anyone who can text the
session can act through it. Real isolation needs a separate
macOS user. `test/guard.test.mjs` shows what is and is not caught.

## Local-model mode

`bin/clove-local.sh` swaps the session for a small local model through [ollama](https://ollama.com)
until you press Ctrl-C. It is a proof of concept with real limits: chat only, no tools, no files, no
memory beyond the last six turns, and a 2B model's answers. Replies are prefixed `[local]`.

The real session must be paused while it runs, because both read the same chat: each would answer
every text, and they could answer each other. The wrapper does that for you and brings the session
back on exit. If it is force-killed the pause file stays; run `bin/clove resume`.

```sh
bin/clove-local.sh --once "hello"   # one model round trip; touches nothing else
bin/clove-local.sh --dry-run        # watches and prints what it would send; sends nothing
bin/clove-local.sh                  # pause the session, answer with the local model, restore on exit
```

Status: the model round trip and the pause/restore logic are tested. A live end-to-end send has not
been exercised yet. See [docs/local-mode.md](docs/local-mode.md).

## Commands

| Command | What it does |
| --- | --- |
| `bin/clove status` | Paused or not, session state, agents, last watchdog lines |
| `bin/clove pause [--stop]` | Stop relaunching; `--stop` also ends the session |
| `bin/clove resume` | Lift the pause and clear the breaker |
| `bin/clove restart` | End the session; a fresh one starts within a minute |
| `bin/clove attach` | Attach your terminal to the session |
| `bin/clove logs` | Follow the watchdog log |
| `bin/clove health` | Run the health check as a dry run |
| `bin/doctor` | Preflight and health report; exits 1 on any FAIL |
| `bin/setup [--dry-run]` | Install or update; safe to re-run |
| `bin/uninstall` | Unload the agents and move their plists to the Trash |
| `npm test` | Run the tests (no dependencies) |

## Configuration

Everything is in `.env` (see [.env.example](.env.example)); all values have defaults.

| Key | Default | Meaning |
| --- | --- | --- |
| `CLOVE_LABEL_PREFIX` | `com.example` | Prefix of the LaunchAgent labels |
| `CLOVE_SESSION` | `clove` | tmux session name |
| `CLOVE_NAME` | `Clove` | Remote Control name; empty turns Remote Control off |
| `CLOVE_WORKDIR` | `$HOME` | Directory the session starts in |
| `CLOVE_CHANNEL` | the official iMessage plugin | Passed to `--channels` |
| `CLOVE_PERMISSION_MODE` | `auto` | Claude Code permission mode |
| `CLOVE_EXTRA_FLAGS` | empty | Extra `claude` flags, e.g. a model |
| `CLOVE_RELAUNCH_HOUR` | `5` | Hour of the daily fresh start |
| `CLOVE_STATE` | `~/.local/state/clove` | Logs, lock, launch stamps, health state |
| `CLOVE_PAUSE_FILE` | `~/.clove.paused` | The pause switch |
| `CLOVE_ALERT_CMD` / `CLOVE_ALERT_URL` | empty | Where health alerts go |
| `CLOVE_HEALTH_DOWN_S` | `300` | Seconds down before an alert |
| `CLOVE_HEALTH_COOLDOWN_S` | `1800` | Minimum seconds between alerts |
| `CLOVE_LOCAL_MODEL` / `CLOVE_OLLAMA_URL` | `gemma2:2b`, local | Local-model mode |

## Limitations

- macOS only, and it needs a Mac that stays awake and logged in with a GUI session.
- It depends on the Claude Code channel feature and a plugin that are still changing. The flags used
  here worked on Claude Code 2.1; an update can break them.
- iMessage has quirks that no script fixes: tapbacks, edits and threads are not supported, and file
  attachments did not send in testing (macOS 14). Some behaviours needed local changes to the plugin, which
  are described, not shipped, in [docs/troubleshooting.md](docs/troubleshooting.md).
- iTerm is the only terminal wired up. Another one works if you change one plist.
- Not affiliated with or endorsed by Anthropic or Apple.

## FAQ

**Why not just use Remote Control in the Claude app?** If opening an app is fine, do that; it needs
none of this. Clove is for texting a contact and getting an answer, with nothing to open. The
launcher turns Remote Control on as well, so you get both.

**Why iMessage and not Telegram or Discord?** It is the app already open on the phone. The launcher
does not care: `CLOVE_CHANNEL` takes any channel plugin, though catch-up and the delivery scan are
iMessage-specific.

**Does it remember things?** Not in the conversation; that restarts daily. The briefing tells it to
keep a short carry-over note in Claude Code's memory folder and to save standing instructions the
moment they are given.

**What does it cost?** It uses your Claude Code plan like any other session. An idle session uses nothing.

**Can it run without the window?** tmux does not need one, but the process tree has to start inside
an app with Full Disk Access, and a visible window makes it obvious what the agent is doing.

## More

- [docs/architecture.md](docs/architecture.md): files, states and the launch sequence
- [docs/troubleshooting.md](docs/troubleshooting.md): symptoms, causes, fixes, iMessage quirks
- [docs/local-mode.md](docs/local-mode.md): the ollama stand-in
- [docs/security.md](docs/security.md): threat model and hardening

## License

[MIT](LICENSE)
