#!/usr/bin/env node
// Local-model mode, a proof of concept: a small stand-in that answers your texts with a local ollama
// model while the real session is paused. Chat only: no tools, no files, no memory beyond the last
// six turns. Start it through bin/clove-local.sh, which pauses the real session first and brings it
// back on exit.
//
//   clove-local.mjs                watch and reply (refuses while the real session is live)
//   clove-local.mjs --dry-run      watch, print what it would send, send nothing
//   clove-local.mjs --once "hi"    one prompt through the model, print the answer (no chat.db, no Messages)
//
// It follows the iMessage channel plugin's conventions: the owner is the single handle in the plugin's
// access.json allowlist, replies always go to that handle's one-to-one chat, rows older than ten
// minutes are ignored (history backfill), and the send falls back to "participant" addressing when
// Messages does not expose the chat by id.
//
// Env (.env or environment): CLOVE_LOCAL_MODEL (gemma2:2b), CLOVE_OLLAMA_URL (local default),
//   CLOVE_LOCAL_EXTRA_CHATS (comma-separated chat GUIDs to also read from, never replied on),
//   CLOVE_LOCAL_PREFIX ("[local] "), IMESSAGE_CHAT_DB, IMESSAGE_STATE_DIR.
import { spawnSync } from 'node:child_process';
import { loadEnv, readAllowFrom } from './clove-env.mjs';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const ONCE = args.includes('--once') ? args[args.indexOf('--once') + 1] ?? '' : null;
const env = loadEnv();
const MODEL = env.raw.CLOVE_LOCAL_MODEL || 'gemma2:2b';
const OLLAMA = env.raw.CLOVE_OLLAMA_URL || 'http://127.0.0.1:11434';
const PREFIX = env.raw.CLOVE_LOCAL_PREFIX ?? '[local] ';
const SYSTEM = "You are a small local stand-in for the owner's personal assistant, running on a small model on their Mac while the main assistant is paused. You have no tools, files, calendar or memory beyond this chat. Answer in one to three short plain-text sentences, and say so when something needs the main assistant.";
const history = []; // rolling: last 6 turns = 12 messages
const stamp = () => new Date().toTimeString().slice(0, 8);
let owner = null;
// Terminal output never shows the owner's handle or anything that looks like a phone number.
const mask = (s) => String(s).split(owner ?? '\u0000').join('<owner>').replace(/\+?\d[\d\s().-]{8,}\d/g, '<num>');

async function ask(text) {
  const t0 = Date.now();
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ model: MODEL, stream: false, keep_alive: '30m', options: { num_predict: 200 },
      messages: [{ role: 'system', content: SYSTEM }, ...history, { role: 'user', content: text }] }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const answer = ((await res.json()).message?.content ?? '').trim() || '(no answer)';
  history.push({ role: 'user', content: text }, { role: 'assistant', content: answer });
  history.splice(0, Math.max(0, history.length - 12));
  return { answer, ms: Date.now() - t0 };
}

if (ONCE !== null) {
  const { answer, ms } = await ask(ONCE || 'hi');
  console.log(`${answer}\n(${MODEL}, ${ms} ms)`);
  process.exit(0);
}

// ---- watch mode ----
const { DatabaseSync } = await import('node:sqlite');
const { parseAttributedBody } = await import('./clove-catchup.mjs');
const APPLE_EPOCH_MS = 978307200000;
const appleMs = (ns) => Number(ns) / 1e6 + APPLE_EPOCH_MS;
const realLive = () => spawnSync(env.tmux, ['has-session', '-t', env.session]).status === 0
  || spawnSync(env.pgrep, ['-f', '^claude .*--channels ']).status === 0;

const allow = readAllowFrom(env.channelState);
if (allow.length !== 1) { console.error(`expected exactly one allowlisted handle in the plugin's access.json, found ${allow.length}`); process.exit(1); }
owner = allow[0];
const OWNER_DM = `iMessage;-;${owner}`;
if (!DRY && realLive()) { console.error(`refusing: the real session is live (tmux session "${env.session}" or a claude on a channel); use clove-local.sh`); process.exit(2); }

const db = new DatabaseSync(env.chatDb, { readOnly: true });
// Extra chats are for setups where your texts land under a second identifier (see docs/local-mode.md).
const EXTRA = (env.raw.CLOVE_LOCAL_EXTRA_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean);
const CHATS = [OWNER_DM, ...EXTRA];
const qPoll = db.prepare(`SELECT m.ROWID AS rowid, m.text, m.attributedBody, m.date, m.is_from_me, c.guid AS chat
  FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
  WHERE m.ROWID > ? AND c.guid IN (${CHATS.map(() => '?').join(',')}) ORDER BY m.ROWID ASC`);
let watermark = db.prepare('SELECT MAX(ROWID) AS m FROM message').get().m ?? 0;
const START = Date.now();

const SEND = 'on run argv\n tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)\nend run';
const SEND_P = 'on run argv\n tell application "Messages"\n  set acc to first account whose service type is iMessage\n  send (item 1 of argv) to participant (item 2 of argv) of acc\n end tell\nend run';
function send(text) { // always the owner's one-to-one chat, never an extra chat
  const run = (script, target) => spawnSync('osascript', ['-', text, target], { input: script, encoding: 'utf8' });
  let r = run(SEND, OWNER_DM);
  if (r.status !== 0 && /get chat id/i.test(r.stderr)) r = run(SEND_P, owner);
  return r.status === 0 ? null : (r.stderr || `osascript exit ${r.status}`).trim();
}

console.log(`${stamp()} local mode up: ${MODEL}, watching ${CHATS.length} chat(s) from row ${watermark}${DRY ? ', DRY RUN (nothing is sent)' : ''}. Ctrl-C to stop.`);
for (let tick = 0; ; tick++) {
  if (!DRY && tick % 10 === 9 && realLive()) { console.error(`${stamp()} the real session came back; exiting so two never answer`); process.exit(3); }
  for (const r of qPoll.all(watermark, ...CHATS)) {
    watermark = r.rowid;
    if (r.chat === OWNER_DM && r.is_from_me) continue;                    // our own sends
    const at = appleMs(r.date);
    if (at < START - 5000 || Date.now() - at > 10 * 60 * 1000) continue;  // history backfill / old rows
    const text = (r.text ?? parseAttributedBody(r.attributedBody) ?? '').trim();
    if (!text || (PREFIX && text.startsWith(PREFIX.trim())) || (env.signature && text.endsWith(env.signature))) continue;
    try {
      const { answer, ms } = await ask(text);
      const out = `${PREFIX}${answer}`;
      const err = DRY ? null : send(out);
      console.log(`${stamp()} in:  ${mask(text)}\n${stamp()} out: ${mask(out)}  (${ms} ms${DRY ? ', dry run: not sent' : err ? `, SEND FAILED: ${mask(err)}` : ', sent'})`);
    } catch (e) { console.error(`${stamp()} error: ${mask(e.message)}`); }
  }
  await new Promise((r) => setTimeout(r, 1000));
}
