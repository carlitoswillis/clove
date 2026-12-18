#!/bin/zsh
# Swap the real session for the local-model proof of concept (clove-local.mjs) until Ctrl-C.
# Run it from a terminal tab OUTSIDE tmux, in the app that holds Full Disk Access and the Messages
# Automation grant.
#   clove-local.sh                    pause the real session, run the bot in the foreground; on exit it comes back
#   clove-local.sh --dry-run          watch and print, send nothing; the real session is not touched
#   clove-local.sh --once "question"  one model round trip; the real session is not touched
#
# Why pause: both would read the same chat. They would each answer every text, and could answer
# each other.
# Pause  = the watchdog's own pause file + ending the tmux session.
# Resume = move the catch-up watermark to now (so the real session does not replay texts the bot
#          already answered), remove the pause file only if this run created it, nudge the watchdog.
# If this script is force-killed (kill -9, a closed laptop lid mid-run), the trap does not fire and
# the pause file stays: run `bin/clove resume`.
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
HERE="${0:A:h}"
source "$HERE/clove-lib.sh"
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
BOT=(${=CLOVE_LOCAL_CMD:-$NODE --no-warnings $HERE/clove-local.mjs})
[[ "$1" == --dry-run || "$1" == --once ]] && exec "${BOT[@]}" "$@"

[[ -n "$TMUX" ]] && { echo "refusing: run this in a plain terminal tab, not inside tmux"; exit 1; }
lock_fresh && { echo "refusing: a launch started in the last ${LOCK_S}s; try again in a couple of minutes"; exit 1; }

MADE_PAUSE=0
[[ -f "$PAUSE" ]] || { touch "$PAUSE"; MADE_PAUSE=1; }
restore() {
  trap - EXIT INT TERM HUP
  "$NODE" --no-warnings "$HERE/clove-catchup.mjs" --settled 0 >/dev/null 2>&1
  if (( MADE_PAUSE )); then
    rm -f "$PAUSE"
    $LAUNCHCTL kickstart "$(agent_target watchdog)" >/dev/null 2>&1
    echo "local mode stopped; pause lifted, the watchdog relaunches the real session within about a minute"
  else
    echo "local mode stopped; the pause file existed before this run, so it was left in place (still paused)"
  fi
}
trap restore EXIT
trap 'exit 130' INT TERM HUP

echo "pausing the real session (pause file + ending tmux session $SESSION)"
$TMUX_BIN kill-session -t "$SESSION" 2>/dev/null
for i in {1..10}; do clove_channel_proc || break; sleep 1; done
if $TMUX_BIN has-session -t "$SESSION" 2>/dev/null || clove_channel_proc; then
  echo "refusing: the real session is still running (a claude on a channel outside tmux?)"; exit 1
fi
"${BOT[@]}" "$@"
