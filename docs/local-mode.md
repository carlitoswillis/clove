# Local-model mode

A proof of concept: answer your texts with a small local model while the real session is paused.
It shows that the transport (Messages database in, AppleScript out) does not care what produces the
answer. It is not an assistant.

## What it can and cannot do

- Chat only. No tools, no files, no calendar, no web.
- Memory is the last six turns, held in the process. Restart it and it has forgotten everything.
- Answers come from a small model (default `gemma2:2b`), capped at about 200 tokens.
- Every reply is prefixed `[local]` so you can tell which one is talking.
- Nothing leaves the Mac, provided `CLOVE_OLLAMA_URL` points at a local ollama.

## Requirements

[ollama](https://ollama.com) running, with the model pulled (`ollama pull gemma2:2b`). Exactly one
handle in the plugin's allowlist: that handle is treated as the owner, and replies always go to the
one-to-one chat with it.

## Running it

```sh
bin/clove-local.sh --once "what can you do?"   # model round trip only: no database, no Messages
bin/clove-local.sh --dry-run                   # watch the chat, print what it would send, send nothing
bin/clove-local.sh                             # the real thing, until Ctrl-C
```

Run it in a plain terminal tab (not inside tmux) in the app that has Full Disk Access; the first send
raises a Messages Automation prompt for that app.

## Why the real session has to be paused

Both read the same chat. If both ran, each would answer every text, and since each one's replies land
in that chat, they could start answering each other. So the wrapper:

1. creates the pause file (unless you had already paused),
2. ends the tmux session and waits for `claude` to exit, refusing to continue if it does not,
3. runs the bot in the foreground,
4. on exit: moves the catch-up watermark to now, so the real session does not replay texts the bot
   already answered; removes the pause file only if it created it; nudges the watchdog.

The bot also checks every ten seconds whether the real session has come back, and exits if so.

**Force-kill caveat:** if the wrapper is killed with `kill -9`, or the terminal app is force-quit,
step 4 never runs and the pause file stays. Run `bin/clove resume`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `CLOVE_LOCAL_MODEL` | `gemma2:2b` | Any chat model ollama serves |
| `CLOVE_OLLAMA_URL` | `http://127.0.0.1:11434` | ollama base URL |
| `CLOVE_LOCAL_PREFIX` | `[local] ` | Put in front of every reply |
| `CLOVE_LOCAL_EXTRA_CHATS` | empty | Chat GUIDs to also read from, never replied on |

`CLOVE_LOCAL_EXTRA_CHATS` is for setups where the texts you send land under a second chat
identifier, for example when the Mac sends from an email alias of your Apple ID (see "Which chat to
reply on" in [troubleshooting.md](troubleshooting.md)).

## Status

Tested: the model round trip (`--once`) against a local ollama, and the wrapper's pause, restore and
refusal paths (in `test/relaunch.test.mjs`, with a stub in place of the bot). Not yet exercised: a
live end-to-end run that sends a real reply.
