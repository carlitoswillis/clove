#!/bin/zsh
# Shared by the launcher, the watchdog, the daily relaunch and the `clove` command. Source it; it only
# reads configuration and defines functions.
#
# Session states:
#   absent -> starting (tmux session < 90 s old) -> live (pane has a `claude` child)
#          -> dead-pane (claude exited, the shell waits at `read`) -> absent (killed)
#
# Test overrides: CLOVE_TMUX, CLOVE_PGREP, CLOVE_LAUNCHCTL, CLOVE_ENV_FILE.

CLOVE_ROOT="${CLOVE_ROOT:-${${(%):-%x}:A:h:h}}"

# Read KEY=value lines from .env. Values already in the environment win. Only CLOVE_* keys are read,
# and only $HOME / ~ are expanded, so the file is never executed.
clove_load_env() {
  local f="${CLOVE_ENV_FILE:-$CLOVE_ROOT/.env}" line k v
  [[ -r "$f" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ '^[[:space:]]*(CLOVE_[A-Z0-9_]+)=(.*)$' ]] || continue
    k="$match[1]"; v="$match[2]"
    v="${v%\"}"; v="${v#\"}"
    v="${v//\$\{HOME\}/$HOME}"; v="${v//\$HOME/$HOME}"
    [[ "$v" == "~/"* ]] && v="$HOME/${v#\~/}"
    (( ${+parameters[$k]} )) || typeset -gx "$k=$v"
  done < "$f"
}
clove_load_env

LABEL_PREFIX="${CLOVE_LABEL_PREFIX:-com.example}"
SESSION="${CLOVE_SESSION:-clove}"
CLOVE_STATE="${CLOVE_STATE:-$HOME/.local/state/clove}"
PAUSE="${CLOVE_PAUSE_FILE:-$HOME/.clove.paused}"
TMUX_BIN="${CLOVE_TMUX:-tmux}"
PGREP="${CLOVE_PGREP:-pgrep}"
LAUNCHCTL="${CLOVE_LAUNCHCTL:-launchctl}"
LOCK="$CLOVE_STATE/launching"          # touched at every launch; fresh for LOCK_S seconds
WLOG="$CLOVE_STATE/watchdog.log"
LAUNCHES="$CLOVE_STATE/launches"       # one epoch stamp per watchdog launch, for the crash backoff
SESSIONS_LOG="$CLOVE_STATE/sessions.log"
LOCK_S=120
STARTING_S=90

now_s() { date +%s; }
log_w() { mkdir -p "$CLOVE_STATE"; echo "$(date '+%F %T') $*" >> "$WLOG"; }
lock_fresh() { [[ -f "$LOCK" ]] && (( $(now_s) - $(stat -f %m "$LOCK") < LOCK_S )); }
agent_target() { print -r -- "gui/$(id -u)/$LABEL_PREFIX.clove-$1"; }

# Alive = the pane's shell has a `claude` child. The pane's own process is `sh -c "claude ...; read"`,
# which stays up after claude exits, so the shell itself must never count as the claude.
clove_pane_alive() {
  local p
  p="$($TMUX_BIN list-panes -t "$SESSION" -F '#{pane_pid}' 2>/dev/null | head -1)"
  [[ -n "$p" ]] && $PGREP -P "$p" -f claude >/dev/null 2>&1
}

# Any claude process that was started with --channels, wherever it runs (argv starts with `claude`; a
# pane's `sh -c "claude ...; read"` wrapper starts with sh and does not match, the claude under it does).
clove_channel_proc() { $PGREP -f "^claude .*--channels " >/dev/null 2>&1; }

# One word for the tmux side (the pause file is separate).
clove_state() {
  $TMUX_BIN has-session -t "$SESSION" 2>/dev/null || { echo absent; return; }
  local created
  created="$($TMUX_BIN display-message -p -t "$SESSION" '#{session_created}' 2>/dev/null || echo 0)"
  if clove_pane_alive; then echo live
  elif (( $(now_s) - created < STARTING_S )); then echo starting
  else echo dead-pane; fi
}

# Crash backoff: every launch the watchdog performs is stamped in $LAUNCHES. CLOVE_MAX_LAUNCHES (5)
# within CLOVE_LAUNCH_WINDOW_S (1800) trips it; relaunching stops until the oldest stamp ages out.
launches_in_window() {
  local win="${CLOVE_LAUNCH_WINDOW_S:-1800}" cut n=0 t
  cut=$(( $(now_s) - win ))
  [[ -f "$LAUNCHES" ]] || { echo 0; return; }
  while read -r t; do [[ "$t" == <-> ]] && (( t >= cut )) && n=$(( n + 1 )); done < "$LAUNCHES"
  echo $n
}
backoff_tripped() { (( $(launches_in_window) >= ${CLOVE_MAX_LAUNCHES:-5} )); }
stamp_launch() {
  local win="${CLOVE_LAUNCH_WINDOW_S:-1800}" cut t
  cut=$(( $(now_s) - win ))
  mkdir -p "$CLOVE_STATE"
  { [[ -f "$LAUNCHES" ]] && while read -r t; do [[ "$t" == <-> ]] && (( t >= cut )) && echo "$t"; done < "$LAUNCHES"; now_s; } > "$LAUNCHES.tmp"
  mv "$LAUNCHES.tmp" "$LAUNCHES"
}

# Transcript file of a conversation id, if Claude Code has written one.
clove_transcript() {
  setopt local_options null_glob
  local f
  for f in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$1".jsonl; do [[ -s "$f" ]] && { print -r -- "$f"; return 0; }; done
  return 1
}

# Flags common to every launch.
#  --system-prompt-snapshot off  the briefing is re-read on every start, so edits reach the next session
#  --channels                    is variadic: it goes LAST and no positional argument may follow it
clove_flags() {
  local settings="${CLOVE_SETTINGS:-$CLOVE_ROOT/config/clove-settings.json}"
  local briefing="${CLOVE_BRIEFING:-$CLOVE_ROOT/config/clove-briefing.md}"
  local name="${CLOVE_NAME-Clove}" f=""
  [[ -n "$name" ]] && f+="--remote-control $name "
  f+="--permission-mode ${CLOVE_PERMISSION_MODE:-auto} --system-prompt-snapshot off"
  [[ -f "$settings" ]] && f+=" --settings $settings"
  [[ -f "$briefing" ]] && f+=" --append-system-prompt-file $briefing"
  [[ -n "$CLOVE_EXTRA_FLAGS" ]] && f+=" $CLOVE_EXTRA_FLAGS"
  f+=" --channels ${CLOVE_CHANNEL:-plugin:imessage@claude-plugins-official}"
  print -r -- "$f"
}
