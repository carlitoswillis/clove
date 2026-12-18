#!/bin/zsh
# Keep exactly one session alive, with a terminal window attached so you can watch it.
# Runs from launchd every 60 s (<prefix>.clove-watchdog).
#
# It never opens the terminal itself. It kicks the <prefix>.clove-session LaunchAgent, whose
# /usr/bin/osascript already holds the Automation grant for the terminal app; an osascript spawned
# from this script would raise a new permission prompt.
#
# Decision table (first match wins; the lock is checked before anything is killed):
#   paused                                  -> nothing
#   starting (< 90 s old)                   -> nothing
#   live, a client attached                 -> nothing
#   live, no client, lock fresh             -> nothing;  else kickstart to reopen the window
#   dead-pane, lock fresh                   -> nothing (a launch is in flight; do not kill)
#   dead-pane / absent, crash loop tripped  -> nothing, logged once (5 launches in 30 min)
#   dead-pane                               -> kill-session, then launch
#   absent, lock fresh                      -> nothing;  else launch
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
HERE="${0:A:h}"
source "$HERE/clove-lib.sh"

# Heartbeat first, even when paused: `bin/doctor` and the health check use it to tell "launchd is
# running the watchdog" apart from "the watchdog is not installed".
mkdir -p "$CLOVE_STATE"; touch "$CLOVE_STATE/watchdog.beat"
[[ -f "$PAUSE" ]] && exit 0

launch() {
  if backoff_tripped; then
    [[ -f "$LAUNCHES.tripped" ]] || log_w "crash loop: $(launches_in_window) launches in ${CLOVE_LAUNCH_WINDOW_S:-1800}s; not relaunching until it clears (touch $PAUSE to stop all)"
    touch "$LAUNCHES.tripped"; return
  fi
  rm -f "$LAUNCHES.tripped"
  touch "$LOCK"; stamp_launch
  log_w "relaunching"
  $LAUNCHCTL kickstart -k "$(agent_target session)"
}

if $TMUX_BIN has-session -t "$SESSION" 2>/dev/null; then
  # Starting up? claude takes a few seconds to appear under the pane shell.
  created="$($TMUX_BIN display-message -p -t "$SESSION" '#{session_created}' 2>/dev/null || echo 0)"
  (( $(now_s) - created < STARTING_S )) && exit 0
  if clove_pane_alive; then
    # Alive, and someone is watching: nothing to do.
    [[ -n "$($TMUX_BIN list-clients -t "$SESSION" 2>/dev/null)" ]] && exit 0
    # Alive but no terminal attached (window closed or detached). Reopen the window: the session
    # script attaches to an existing session instead of starting one.
    lock_fresh && exit 0
    touch "$LOCK"
    log_w "no terminal attached; reopening the window"
    $LAUNCHCTL kickstart -k "$(agent_target session)"
    exit 0
  fi
  # Dead pane. A launch inside the last 2 minutes is still settling: leave the session alone.
  lock_fresh && exit 0
  backoff_tripped && { launch; exit 0; }   # tripped: log once, keep the dead pane visible, do not kill
  log_w "claude exited inside tmux; recycling"
  $TMUX_BIN kill-session -t "$SESSION" 2>/dev/null
  launch
  exit 0
fi

# Absent. Another launch in the last 2 minutes? Give it time.
lock_fresh && exit 0
launch
