#!/usr/bin/env node
// Print the owner's iMessages that arrived while no channel session was listening, so the launcher can
// hand them to the new session as its first prompt. The channel plugin itself has no replay.
//
// What counts as "from the owner" follows the iMessage channel plugin's conventions:
//  - self addresses = DISTINCT message.account where is_from_me = 1, minus the "E:" / "P:" prefix
//  - allowlisted handles = allowFrom in the plugin's access.json
//  - a row is collected when it is inbound (is_from_me = 0), in a one-to-one chat (style 45), on the
//    iMessage service, and its handle is a self address or an allowlisted handle
//  - text comes from message.text, else from the attributedBody blob
//  - message.date = nanoseconds since 2001-01-01 UTC
//
// Usage: clove-catchup.mjs [--max-file F | --commit N | --settled [S] | --dry-run]
//   default / --dry-run   print only
//   --max-file F          also write the max ROWID this collect covered into F
//   --commit N            write N as the watermark (it never moves backwards)
//   --settled [S]         move the watermark to the newest message older than S seconds (default 180)
//
// Watermark states: stale (messages waiting) -> collected (printed, max recorded) -> committed (only
// after the launched claude stayed alive; see clove-session.sh). A launch that dies leaves it stale,
// so the next one replays the same texts.
//
// Env: IMESSAGE_CHAT_DB, IMESSAGE_STATE_DIR (same names as the plugin), CLOVE_SIGNATURE,
//      CLOVE_CATCHUP_MAX_AGE_H (default 24). Exit code is always 0: catch-up must never block a launch.
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const argAfter = (argv, flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };

const APPLE_EPOCH_MS = 978307200000;
export const appleDate = (ns) => new Date(Number(ns) / 1e6 + APPLE_EPOCH_MS);
export const toAppleNs = (ms) => (ms - APPLE_EPOCH_MS) * 1e6;
const norm = (s) => (/^[A-Za-z]:/.test(s) ? s.slice(2) : s).toLowerCase();

// The text of a message whose `text` column is NULL lives in a typedstream blob. Its length prefix:
// values below 0x80 are the length itself; 0x81 / 0x82 / 0x83 are followed by a 2 / 4 / 8-byte
// little-endian integer. Reading 0x81 as "one byte follows" truncates every message over 127 bytes.
export function parseAttributedBody(blob) {
  if (!blob) return null;
  const buf = Buffer.from(blob);
  let i = buf.indexOf('NSString');
  if (i < 0) return null;
  i += 8;
  while (i < buf.length && buf[i] !== 0x2b) i++;
  if (i >= buf.length) return null;
  i++;
  let len;
  const b = buf[i++];
  if (b === 0x81) { len = buf.readUInt16LE(i); i += 2; }
  else if (b === 0x82) { len = buf.readUInt32LE(i); i += 4; }
  else if (b === 0x83) { len = Number(buf.readBigUInt64LE(i)); i += 8; }
  else len = b;
  if (i + len > buf.length) return null;
  return buf.toString('utf8', i, i + len);
}

const pad = (n) => String(n).padStart(2, '0');
const localTime = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function readWatermark(file) {
  try {
    const w = JSON.parse(readFileSync(file, 'utf8')).lastRowid;
    return Number.isInteger(w) ? w : null;
  } catch { return null; }
}

export function readAllowFrom(stateDir) {
  try {
    const a = JSON.parse(readFileSync(join(stateDir, 'access.json'), 'utf8')).allowFrom;
    return Array.isArray(a) ? a.map((h) => String(h).toLowerCase()) : [];
  } catch { return []; }
}

export function collect(dbPath, watermark, { now = Date.now(), allow = [], signature = 'Sent by Claude', maxAgeH = 24 } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const owner = new Set([
      ...db.prepare(`SELECT DISTINCT account AS a FROM message WHERE is_from_me = 1 AND account IS NOT NULL AND account != '' LIMIT 50`)
        .all().map((r) => norm(r.a)),
      ...allow,
    ]);
    const max = db.prepare('SELECT MAX(ROWID) AS m FROM message').get().m ?? 0;
    const oldest = now - maxAgeH * 3600 * 1000;
    // No watermark yet (first run): fall back to the age window alone.
    const rows = db.prepare(`
      SELECT m.ROWID AS rowid, m.text, m.attributedBody, m.date / 1000 AS dateus, m.cache_has_attachments AS att,
             h.id AS handle, c.style AS style, m.service
      FROM message m
      JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      JOIN chat c ON c.ROWID = cmj.chat_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.ROWID > ? AND m.ROWID <= ? AND m.is_from_me = 0
      ORDER BY m.ROWID ASC`).all(watermark ?? 0, max); // <= max: what is printed is exactly what max covers
    const out = [];
    for (const r of rows) {
      if (r.style !== 45 || r.service !== 'iMessage' || !r.handle || !owner.has(r.handle.toLowerCase())) continue;
      const at = appleDate(r.dateus * 1000);
      // Date guard: iCloud Messages sync can backfill years-old history into chat.db with NEW ROWIDs,
      // so a ROWID watermark alone would replay old texts as if they had just arrived.
      if (at.getTime() < oldest) continue;
      const text = (r.text ?? parseAttributedBody(r.attributedBody) ?? '').trim();
      // The session's own replies can echo into a self-chat; they carry the signature.
      if (signature && text.endsWith(signature)) continue;
      if (!text && !r.att) continue;
      const body = [text.replace(/\s*\n\s*/g, ' / '), r.att ? '[attachment]' : ''].filter(Boolean).join(' ');
      out.push({ rowid: r.rowid, line: `${localTime(at)}  ${body}` });
    }
    return { max, messages: out };
  } finally { db.close(); }
}

function writeWatermark(stateDir, wmFile, rowid, now) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if ((readWatermark(wmFile) ?? -1) < rowid) {
    writeFileSync(wmFile, JSON.stringify({ lastRowid: rowid, updatedAt: new Date(now).toISOString() }) + '\n');
  }
}

export function main(argv, env = process.env, now = Date.now()) {
  const stateDir = env.IMESSAGE_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'imessage');
  const dbPath = env.IMESSAGE_CHAT_DB ?? join(homedir(), 'Library', 'Messages', 'chat.db');
  const wmFile = join(stateDir, 'catchup.json');
  const num = (flag) => (/^\d+$/.test(argAfter(argv, flag) ?? '') ? Number(argAfter(argv, flag)) : null);

  if (argv.includes('--commit')) {
    const n = num('--commit');
    if (n == null) return { lines: ['catch-up: --commit needs a ROWID'] };
    try { writeWatermark(stateDir, wmFile, n, now); } catch { return { lines: ['catch-up: could not write watermark'] }; }
    return { lines: [], committed: true };
  }
  if (argv.includes('--settled')) {
    const secs = num('--settled') ?? 180;
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      let m;
      try { m = db.prepare('SELECT MAX(ROWID) AS m FROM message WHERE date <= ?').get(BigInt(toAppleNs(now - secs * 1000))).m; } finally { db.close(); }
      if (m != null) writeWatermark(stateDir, wmFile, Number(m), now);
    } catch { /* no Full Disk Access: leave the watermark */ }
    return { lines: [], committed: true };
  }

  let result;
  try {
    result = collect(dbPath, readWatermark(wmFile), {
      now, allow: readAllowFrom(stateDir),
      signature: env.CLOVE_SIGNATURE ?? 'Sent by Claude',
      maxAgeH: Number(env.CLOVE_CATCHUP_MAX_AGE_H) > 0 ? Number(env.CLOVE_CATCHUP_MAX_AGE_H) : 24,
    });
  } catch (e) {
    if (env.IMESSAGE_DEBUG) console.error(e);
    return { lines: ['catch-up skipped: cannot read chat.db (no Full Disk Access?)'], skipped: true };
  }
  const maxFile = argAfter(argv, '--max-file');
  if (maxFile) { try { writeFileSync(maxFile, `${result.max}\n`); } catch { /* no max recorded: the launcher will not commit */ } }
  return { lines: result.messages.map((m) => m.line), ...result };
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try {
    const { lines } = main(process.argv.slice(2));
    if (lines.length) console.log(lines.join('\n'));
  } catch { console.log('catch-up skipped: unexpected error'); }
  process.exit(0);
}
