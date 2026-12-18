# Architecture

One Claude Code session answers texts. Everything else exists to start it, keep it alive, keep it
from changing itself, and tell you when that fails.

## Pieces

| File | Runs | Job |
| --- | --- | --- |
| `bin/clove-session.sh` | in a terminal window, started by the session agent | Collect missed texts, start `claude` in tmux with the right flags, commit the catch-up watermark once it is stable |
| `bin/clove-watchdog.sh` | launchd, every 60 s | Decide whether to do nothing, reopen the window, or relaunch |
| `bin/clove-relaunch.sh` | launchd, once a day | End an idle session so the watchdog starts a fresh conversation |
| `bin/clove-health.mjs` | launchd, every 2 min | Alert on long outages and on replies that did not send |
| `bin/clove-catchup.mjs` | called by the launcher | Read texts that arrived while nothing listened |
| `bin/clove-guard.mjs` | PreToolUse hook inside the session | Refuse changes to the session's own lifecycle |
| `bin/clove-lib.sh`, `bin/clove-env.mjs` | sourced / imported | Configuration and shared helpers |
| `bin/clove` | you | status, pause, resume, restart, attach, logs, health, doctor |
| `bin/setup`, `bin/doctor`, `bin/uninstall` | you | Install, check, remove |
| `bin/clove-local.sh`, `bin/clove-local.mjs` | you | Optional local-model stand-in |

Four LaunchAgents, rendered from `launchd/*.template` by `bin/setup`:

- `<prefix>.clove-session`: an `osascript` that opens an iTerm window running the launcher. `RunAtLoad`
  is false; only the watchdog (or you) starts it.
- `<prefix>.clove-watchdog`: at login and every 60 s.
- `<prefix>.clove-relaunch`: daily at `CLOVE_RELAUNCH_HOUR`.
- `<prefix>.clove-health`: every 120 s.

## Why a terminal window at all

The channel plugin reads `~/Library/Messages/chat.db`. macOS only allows that for processes whose
responsible app has Full Disk Access, and launchd jobs do not inherit it. So the session has to be
started from inside an app that has it. The session agent asks iTerm to open a window running the
launcher; tmux inside that window owns the `claude` process, and the window can be closed and
reopened without ending the session.

Two more consequences:

- The Automation grant ("osascript wants to control iTerm") belongs to the session agent's own
  `osascript`. The watchdog therefore never runs `osascript`; it runs `launchctl kickstart` on the
  session agent.
- Never open the terminal app from inside a Claude Code shell. The app inherits `CLAUDECODE=1` and
  every `claude` started in it refuses to run as a nested session. The launcher unsets the variable,
  but letting launchd open the window avoids the problem.

To use another terminal, change the AppleScript in `launchd/clove-session.plist.template` so it
opens a window running `bin/clove-session.sh`, grant that app Full Disk Access, and re-run `bin/setup`.

## Session states

```
absent -> starting (tmux session under 90 s old)
       -> live      (the pane's shell has a `claude` child)
       -> dead-pane (claude exited; the shell waits at `read` so the last output stays readable)
       -> absent    (the watchdog ends the tmux session)
```

"Live" is deliberately strict. The pane runs `sh -c "claude ...; read"`, and that shell stays up after
`claude` exits, so checking that the pane exists is not enough; the check is for a `claude` child.

## Launch sequence

1. Watchdog sees `absent` (or recycles a dead pane), touches the lock, stamps the launch, kickstarts
   the session agent.
2. The session agent opens a window that runs `clove-session.sh`.
3. The launcher refuses if any `claude --channels` process already exists.
4. `clove-catchup.mjs` prints the owner's texts newer than the watermark (and newer than 24 h).
5. `claude` starts in a new tmux session with a new `--session-id`. If there were missed texts they
   are the first prompt. The prompt is placed before the options, because `--channels` is variadic
   and swallows a trailing positional argument.
6. After 90 s, if `claude` is still alive, the watermark is committed to what step 4 covered. If not,
   it is left alone and the next launch replays the same texts.
7. While the session lives, a background loop keeps the watermark about three minutes behind "now",
   so a restart replays only what arrived just before it.

Flags passed to `claude` (see `clove_flags` in `bin/clove-lib.sh`): `--remote-control <name>`,
`--permission-mode`, `--system-prompt-snapshot off` (so the briefing is re-read on every start),
`--settings` (deny rules and the guard hook), `--append-system-prompt-file` (the briefing), and
`--channels` last.

## State on disk

`$CLOVE_STATE` (default `~/.local/state/clove`):

| File | Written by | Holds |
| --- | --- | --- |
| `launching` | watchdog | Launch lock; fresh for 2 min |
| `launches`, `launches.tripped` | watchdog | Launch stamps for the breaker; marker while tripped |
| `watchdog.beat` | watchdog | Heartbeat, touched every run, paused or not |
| `watchdog.log`, `launch.log`, `relaunch.log`, `health.log` | each script | One line per event |
| `sessions.log` | launcher | Time, conversation id, directory of each launch |
| `health.json` | health check | Outage start, what was alerted, last reported row id |

The catch-up watermark is `catchup.json` in the plugin's state folder (`~/.claude/channels/imessage`).
None of these hold message text.

## Health check

`decide()` in `bin/clove-health.mjs` is a pure function of the previous state, the observed health
and the clock, which is what the tests exercise:

```
quiet --(down / starting / watchdog-stale for CLOVE_HEALTH_DOWN_S, or breaker tripped)--> alerted
alerted --(ok)--> one recovery notice --> quiet
any --(paused)--> quiet, silently
```

A normal restart or the daily relaunch takes about a minute and stays under the threshold. A cooldown
(`CLOVE_HEALTH_COOLDOWN_S`) spaces alerts out when the session flaps. Undelivered replies are reported
once per batch by remembering the highest row id already reported.

## Tests

`npm test` runs everything with Node's built-in runner and no dependencies. The shell scripts run for
real against fake `tmux`, `pgrep`, `launchctl` and `claude` binaries in a temp folder; the database
code runs against a synthetic Messages database. No test touches a real session, launchd or Messages.
