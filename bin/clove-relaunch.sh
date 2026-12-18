#!/bin/zsh
# Daily fresh start. Runs from launchd (<prefix>.clove-relaunch) at CLOVE_RELAUNCH_HOUR, outside the session.
#
# It only ends the tmux session; the watchdog (within 60 s) launches a NEW conversation through
# clove-session.sh. It never types into the pane. It waits (up to MAX_WAIT_S) for the session to be
# quiet: transcript untouched for QUIET_S. Skips when paused or when no session exists.
# Log: $CLOVE_STATE/relaunch.log, one line per run.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
HERE="${0:A:h}"
source "$HERE/clove-lib.sh"
RLOG="$CLOVE_STATE/relaunch.log"
QUIET_S="${CLOVE_RELAUNCH_QUIET_S:-90}"; MAX_WAIT_S="${CLOVE_RELAUNCH_MAX_WAIT_S:-1800}"; POLL_S="${CLOVE_RELAUNCH_POLL_S:-30}"
mkdir -p "$CLOVE_STATE"
rlog() { echo "$(date +%Y-%m-%dT%H:%M:%S%z) $*" >> "$RLOG"; }

[[ -f "$PAUSE" ]] && { rlog "skipped (paused)"; exit 0; }
$TMUX_BIN has-session -t "$SESSION" 2>/dev/null || { rlog "skipped (no session; the watchdog handles it)"; exit 0; }

sid="$(tail -1 "$SESSIONS_LOG" 2>/dev/null | awk '{print $2}')"
tr="$(clove_transcript "$sid")"
quiet() {
  [[ -n "$tr" ]] && (( $(now_s) - $(stat -f %m "$tr") < QUIET_S )) && return 1
  return 0
}
t0=$(now_s)
until quiet; do
  (( $(now_s) - t0 >= MAX_WAIT_S )) && { rlog "skipped (busy for ${MAX_WAIT_S}s; will try tomorrow)"; exit 0; }
  sleep "$POLL_S"
done
rlog "relaunch: ending tmux session $SESSION (conversation ${sid:-unknown}); the watchdog starts a fresh one"
$TMUX_BIN kill-session -t "$SESSION" 2>/dev/null
exit 0
