# Troubleshooting

Start with `bin/doctor`, then `bin/clove status`, then the logs in `~/.local/state/clove`.

## Setup and launchd

**`Bootstrap failed: 5: Input/output error`.** The label is in launchd's disabled list (it was
disabled once, by you or by a tool). `launchctl enable gui/$(id -u)/<label>` first, then bootstrap.
`bin/setup` does both in that order.

**A LaunchAgent changed but nothing is different.** launchd keeps the old definition until the agent
is booted out and bootstrapped again. Re-run `bin/setup`.

**The window opens and closes, or opens every minute.** Read `launch.log` and the last lines in the
dead pane (`bin/clove attach`). After five launches in thirty minutes the breaker stops relaunching;
fix the cause, then `bin/clove resume` clears it.

**`refusing: another Claude Code session is already running with --channels`.** Some other `claude`
is on a channel (one you started by hand, or a different setup). Two listeners would answer every
text twice, so the launcher will not start a second.

**`claude` refuses to start, saying it is nested.** The terminal app was opened from inside a Claude
Code shell and inherited `CLAUDECODE=1`. Quit that terminal app and let launchd open it.

**A permission prompt appears at night and nobody clicks it.** Automation grants are per calling
program. Open the window once by hand with `launchctl kickstart gui/$(id -u)/<prefix>.clove-session`
and approve the prompts while you are there.

## Texts do not arrive

**Nothing arrives at all.** The terminal app needs Full Disk Access, and the grant only applies to
processes started after it was given: restart the app. The plugin's server also only loads at session
start, so `bin/clove restart` after any plugin change.

**Texts from your phone are ignored.** Check the plugin's allowlist (its `/imessage:access` skill).
Only allowlisted handles and your own self-chat get through.

**Old messages arrive as if new.** iCloud Messages sync can backfill history into the database with
new row ids. Catch-up drops rows older than `CLOVE_CATCHUP_MAX_AGE_H` (24). Some plugin versions have no
such guard; see "History backfill date guard" below.

**Texts sent while it was down were never answered.** Catch-up only replays rows newer than its
watermark and newer than 24 hours, from allowlisted handles and your self-chat. Run
`node bin/clove-catchup.mjs --dry-run` to see what it would replay.

**The same text is answered twice after a restart.** The watermark trails "now" by three minutes on
purpose, so a text answered in the last three minutes before a crash can be replayed. That is the
trade for never losing one.

## Replies look wrong

### Which chat to reply on

There are three common ways a phone and the Mac can be talking. Which one you are in decides where
replies have to go:

1. **Self-chat.** You text your own address. It works, but every reply shows up as your own bubble,
   on the same side as what you typed, so it reads as talking to yourself.
2. **A number or alias that belongs to the same Apple ID as the Mac.** For example, the phone sends
   from its number and the Mac starts conversations from an email alias of the same Apple ID (Messages
   → Settings → iMessage → "Start new conversations from"), saved on the phone as a contact. The thread
   then looks like a conversation with someone else. The catch: the Mac sees these texts in a chat
   identified by one of its *own* addresses, and a reply addressed to that chat id goes out as you, to
   yourself. Replies must go to the one-to-one chat with the sending number or address instead,
   whatever chat id the inbound text carried. Say so in the briefing, and see "Alias redirect" below.
3. **A separate Apple ID on the Mac.** The cleanest: a normal two-party thread and nothing to
   redirect.

**A reply arrived as my own bubble.** You are in case 1, or in case 2 and the reply went to the chat
named after one of the Mac's own addresses. Check which address the Mac starts conversations from,
and tell the session (in the briefing) to always reply on the one-to-one chat with your phone.

**Long texts arrive cut off in the session.** Some plugin versions misread the length prefix of
messages stored only as an attributed-body blob, so anything over 127 bytes was truncated. See
"Length prefix" below.

**Attachments never arrive.** On some macOS versions (seen on macOS 14) a scripted file send creates
a message row that stays unsent, and later sends in that chat stall too. Text is fine. Sending a path
in a shared folder instead avoids it. The health check reports rows stuck this way.

**Tapbacks, edits and threaded replies do nothing.** AppleScript cannot produce them.

## Health alerts

**No alerts at all.** Set `CLOVE_ALERT_CMD` or `CLOVE_ALERT_URL` in `.env`; without one, alerts only
go to `health.log`. `bin/clove health` shows what the check sees right now and what it would send,
without sending. A pause is never an outage, so nothing is reported while paused.

**`delivery: cannot read chat.db`.** The health check runs from launchd, which has no Full Disk
Access. Grant it to the `node` binary named in the health plist (System Settings → Privacy &
Security → Full Disk Access → add the binary), or accept outage alerts only. `bin/doctor` reports
which case you are in.

**An alert said replies did not send, but they did arrive.** With `CLOVE_HEALTH_REQUIRE_DELIVERED=1`
a phone that was off or out of coverage counts as undelivered. Leave it at 0 unless you want that.

## Plugin behaviours you may need to change (tested on iMessage channel plugin 0.2.0)

These are changes to an installed copy of the plugin's `server.ts`. They are described here rather
than shipped: the plugin is a separate project, newer versions may have fixed them, and **a plugin
update overwrites local edits**. Check each against your version before changing anything.

1. **Self-chat rows.** Texts typed into a self-chat can exist only as `is_from_me = 1` rows. If your
   version drops every such row, let them through for self-chats (the echo filter still removes the
   session's own sends).
2. **Send retries.** Messages' AppleScript sometimes cannot find a one-to-one chat by id ("Can't get
   chat id") even though it exists in the database. On that error, retry with
   `send ... to participant <handle> of (first account whose service type is iMessage)`.
3. **Length prefix.** In the attributed-body blob, `0x81`, `0x82` and `0x83` introduce 2-, 4- and
   8-byte little-endian lengths. Reading `0x81` as a 1-byte length truncates long texts.
   `bin/clove-catchup.mjs` has the corrected parser and a test for it.
4. **More self addresses.** Count the addresses the Mac was recently reached at
   (`destination_caller_id`) as "self", so texts sent to an alias (case 2 above) are delivered.
5. **History backfill date guard.** iCloud Messages sync can backfill old history with new row ids.
   Drop rows whose message date is more than a few minutes old so they are not answered as new.
6. **Alias redirect.** Rewrite a chat whose identifier is one of the Mac's own addresses to the
   allowlisted one-to-one chat with your phone, for inbound tags and for every send.

A running session only picks up a plugin change after a restart.
