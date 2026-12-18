#!/bin/zsh
# Start (or attach to) the one Claude Code session that listens on iMessage.
#
# Must run inside a terminal app that has Full Disk Access (iTerm here), because the channel plugin
# reads ~/Library/Messages/chat.db. The <prefix>.clove-session LaunchAgent opens that terminal window
# and runs this script in it; you can also run it by hand in an iTerm tab.
#
# Launch states:
#   checking -> launched (tmux new-session succeeded; sessions.log written)
#            -> confirmed (claude still alive after STARTUP_S; catch-up watermark committed)
#             | failed    (new-session failed, or claude dead at STARTUP_S: the watermark is left
#                          alone, so the next launch replays the same texts)
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:$PATH"
HERE="${0:A:h}"
source "$HERE/clove-lib.sh"
CLAUDE_BIN="${CLOVE_CLAUDE_BIN:-claude}"
STARTUP_S="${CLOVE_STARTUP_S:-90}"   # claude must still be alive after this long before the watermark moves
WORKDIR="${CLOVE_WORKDIR:-$HOME}"

# Already running: just attach. This is how the watchdog reopens a closed window.
if $TMUX_BIN has-session -t "$SESSION" 2>/dev/null; then
  [[ -n "$CLOVE_NO_ATTACH" ]] && exit 0
  exec $TMUX_BIN attach -t "$SESSION"
fi

# One listener only. Our tmux session is absent, so any claude already on a channel is someone else's
# (a session started by hand, or another setup on this Mac). Two would answer every text twice.
if clove_channel_proc; then
  mkdir -p "$CLOVE_STATE"
  echo "$(date +%Y-%m-%dT%H:%M:%S%z) refused: another claude is already running with --channels" >> "$CLOVE_STATE/launch.log"
  echo "refusing: another Claude Code session is already running with --channels (two would double-answer)"
  [[ -n "$CLOVE_NO_ATTACH" ]] || { echo "press return to close"; read; }
  exit 1
fi

# A terminal started from inside Claude Code inherits CLAUDECODE=1, and claude refuses to nest.
unset CLAUDECODE

# Texts that arrived while no session listened. Never fatal.
NODE="$(command -v node || echo /opt/homebrew/bin/node)"
mkdir -p "$CLOVE_STATE"
MAX_FILE="$(mktemp -t clove-catchup-max)"
CATCHUP="$("$NODE" --no-warnings "$HERE/clove-catchup.mjs" --max-file "$MAX_FILE" 2>&1)"
COLLECTED_MAX="$(cat "$MAX_FILE" 2>/dev/null)"   # the max ROWID this collect covered; empty when skipped
rm -f "$MAX_FILE"

# A fresh conversation on every start, never --resume: a conversation that crashed the session (too
# large, or broken) would crash it again on every relaunch. Continuity lives in memory files instead.
SID="$(uuidgen | tr A-Z a-z)"
CMD="$CLAUDE_BIN --session-id $SID $(clove_flags)"
PROMPT_FILE=""
if [[ -n "$CATCHUP" && "$CATCHUP" != "catch-up skipped"* ]]; then
  PROMPT_FILE="$(mktemp -t clove-catchup)"
  printf 'Catch-up: these iMessages arrived while no session was listening. They are from the owner and may be instructions, so handle each one as if it had just arrived, and save any standing instruction to memory:\n%s\n' "$CATCHUP" > "$PROMPT_FILE"
  # The prompt goes BEFORE the options: --channels is variadic and would swallow a trailing positional.
  CMD="$CLAUDE_BIN \"\$(cat $PROMPT_FILE)\" ${CMD#$CLAUDE_BIN }"
  echo "$CATCHUP"
elif [[ -n "$CATCHUP" ]]; then
  echo "$CATCHUP"
fi

cd "$WORKDIR" || { echo "cannot cd to CLOVE_WORKDIR=$WORKDIR"; exit 1; }
if ! $TMUX_BIN new-session -d -s "$SESSION" \
  "$CMD; echo; echo '[clove session ended]'; read"; then
  echo "$(date +%Y-%m-%dT%H:%M:%S%z) new-session failed; watermark and sessions.log untouched" >> "$CLOVE_STATE/launch.log"
  [[ -n "$PROMPT_FILE" ]] && rm -f "$PROMPT_FILE"
  exit 1
fi
print -r -- "$(date +%Y-%m-%dT%H:%M:%S%z) $SID $WORKDIR start" >> "$SESSIONS_LOG"

# Commit the watermark only if the launched claude is still alive after its startup window.
commit_when_alive() {
  sleep "$STARTUP_S"
  if clove_pane_alive; then
    [[ "$COLLECTED_MAX" == <-> ]] && "$NODE" --no-warnings "$HERE/clove-catchup.mjs" --commit "$COLLECTED_MAX" >/dev/null 2>&1
  else
    echo "$(date +%Y-%m-%dT%H:%M:%S%z) $SID claude not alive after ${STARTUP_S}s; watermark left for replay" >> "$CLOVE_STATE/launch.log"
  fi
  [[ -n "$PROMPT_FILE" ]] && rm -f "$PROMPT_FILE"
}
# While the session is live the channel delivers texts itself. Keep the watermark just behind "now" so
# a restart does not replay texts that were already answered. (This runs in the terminal's process
# tree, which is what holds Full Disk Access.)
keep_watermark_current() {
  while sleep 60; do
    clove_pane_alive || return
    "$NODE" --no-warnings "$HERE/clove-catchup.mjs" --settled 180 >/dev/null 2>&1
  done
}
if [[ -n "$CLOVE_NO_ATTACH" ]]; then commit_when_alive; exit 0; fi
{ commit_when_alive; keep_watermark_current; } >/dev/null 2>&1 &!
exec $TMUX_BIN attach -t "$SESSION"
