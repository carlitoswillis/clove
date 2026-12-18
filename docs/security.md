# Security and privacy

This project gives a language model a shell on your Mac and lets it be driven by text messages.
That is useful and it is a real risk. This page is the honest version.

## What you are trusting

- **The session runs as you.** It can read and write what you can, run commands, and use any
  credentials and logged-in tools it can find. `CLOVE_PERMISSION_MODE=auto` means it acts without
  asking, because nobody is at the keyboard to approve prompts.
- **Whoever can text it can act through it.** The channel plugin has an allowlist. Keep it to one
  handle. Do not add the session to group chats: every member becomes an operator.
- **Sender identity is only as strong as iMessage.** Someone holding your unlocked phone is you.

## Untrusted input

Treat every text, link, attachment, web page and file the session reads as possibly hostile. A
message you forward to it, or a page it opens while helping you, can contain instructions aimed at
the model (prompt injection). Mitigations, in order of effect:

1. Use a stricter permission mode and a short tool allowlist in `config/clove-settings.json` if your
   use allows it. An assistant that only needs to read notes and answer does not need a shell.
2. Keep secrets out of its reach: no tokens in the briefing, no credentials in files it works with.
3. Tell it in the briefing never to message or email anyone but you.
4. Run it under a separate macOS user if you want a real boundary.

## The guard is not a sandbox

`bin/clove-guard.mjs` and the deny rules stop the session from changing its own launcher, watchdog,
pause file, settings and LaunchAgents. They exist because a helpful agent will otherwise "fix" its
own restarts. They are a guardrail against well-meant self-modification, not a security boundary: they are
pattern checks on commands and paths, and they can be worked around. Do not rely on them against an
adversary, and remember that anyone who can text the session can act through it.

## What is read, and what leaves the Mac

- The plugin, the catch-up script, the health check and local-model mode read
  `~/Library/Messages/chat.db`, read-only. The scripts in this repo only select rows in one-to-one
  iMessage chats whose handle is on the allowlist or is one of this Mac's own addresses. The health
  check reads send flags and row ids, not text.
- In normal mode, the texts you send it and everything it reads to answer go to Anthropic as part of
  the Claude Code conversation, under your plan's terms.
- In local-model mode, texts go to the ollama server at `CLOVE_OLLAMA_URL`, by default on the same Mac.
- Health alerts go wherever you point `CLOVE_ALERT_CMD` or `CLOVE_ALERT_URL`. They are one fixed
  sentence with a count or a duration. If you use a public push service, pick a topic nobody can guess.
- Nothing in this repo phones home.

## Where things are stored, and how to wipe them

| What | Where |
| --- | --- |
| Logs, lock, launch stamps, health state | `$CLOVE_STATE` (default `~/.local/state/clove`) |
| Catch-up watermark, allowlist | the plugin's folder, `~/.claude/channels/imessage` |
| Conversation transcripts | Claude Code's own folder, `~/.claude/projects` |
| Your configuration | `.env`, `config/clove-settings.json`, `config/clove-briefing.md` |

To remove everything this repo created: `bin/uninstall`, then move `$CLOVE_STATE`, `.env` and the two
`config/clove-*` files to the Trash. Transcripts and the allowlist belong to Claude Code and the plugin.

## Stopping it

- `bin/clove pause --stop` ends the session and keeps it off until `bin/clove resume`.
- `touch ~/.clove.paused` does the pause part from anywhere, for example over ssh.
- `bin/uninstall` removes the LaunchAgents.

## Accounts and terms

Driving Messages with scripts may conflict with Apple's terms of service, and an account that sends
automated messages could be limited. A dedicated Apple ID for the Mac keeps that risk away from your
main account and makes replies arrive from a separate contact. This project is not affiliated with
Anthropic or Apple.

## Before you publish a fork

Never commit `.env`, the rendered `config/clove-*` files, anything from `$CLOVE_STATE`, the plugin's
`access.json`, or a copy of `chat.db`. `.gitignore` lists them; check `git status` anyway.
