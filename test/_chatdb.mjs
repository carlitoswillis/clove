// A synthetic Messages database with just the columns the scripts read. All content is invented.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APPLE_EPOCH_MS = 978307200000;
export const appleNs = (ms) => BigInt((ms - APPLE_EPOCH_MS) * 1e6);

export function chatDb() {
  const dir = mkdtempSync(join(tmpdir(), 'clove-db-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'chat.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER,
      handle_id INTEGER, account TEXT, service TEXT, cache_has_attachments INTEGER DEFAULT 0, error INTEGER DEFAULT 0,
      is_sent INTEGER DEFAULT 1, is_delivered INTEGER DEFAULT 1);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);`);
  const handles = new Map(); const chats = new Map();
  const handle = (id) => { if (!handles.has(id)) { handles.set(id, handles.size + 1); db.prepare('INSERT INTO handle VALUES (?, ?)').run(handles.get(id), id); } return handles.get(id); };
  /** One-to-one chat with `id` unless style says otherwise (43 = group). */
  const chat = (id, style = 45) => {
    const key = `${id}/${style}`;
    if (!chats.has(key)) {
      chats.set(key, chats.size + 1);
      db.prepare('INSERT INTO chat VALUES (?, ?, ?)').run(chats.get(key), `iMessage;-;${id}`, style);
      db.prepare('INSERT INTO chat_handle_join VALUES (?, ?)').run(chats.get(key), handle(id));
    }
    return chats.get(key);
  };
  let rowid = 0;
  /** Add a message; returns its ROWID. */
  const msg = ({ with: peer, at, text = 'hello', fromMe = false, style = 45, service = 'iMessage', account = 'E:mac-own-address', body = null, error = 0, sent = 1, delivered = 1, att = 0 }) => {
    rowid++;
    db.prepare('INSERT INTO message (ROWID, text, attributedBody, date, is_from_me, handle_id, account, service, cache_has_attachments, error, is_sent, is_delivered) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(rowid, body ? null : text, body, appleNs(at), fromMe ? 1 : 0, handle(peer), account, service, att, error, sent, delivered);
    db.prepare('INSERT INTO chat_message_join VALUES (?, ?)').run(chat(peer, style), rowid);
    return rowid;
  };
  return { file, dir, msg, close: () => db.close() };
}

/** A typedstream-like blob carrying `text`, with the length prefix the Messages app uses. */
export function attributedBody(text) {
  const t = Buffer.from(text, 'utf8');
  let len;
  if (t.length < 0x80) len = Buffer.from([t.length]);
  else if (t.length <= 0xffff) { len = Buffer.alloc(3); len[0] = 0x81; len.writeUInt16LE(t.length, 1); }
  else { len = Buffer.alloc(5); len[0] = 0x82; len.writeUInt32LE(t.length, 1); }
  return Buffer.concat([Buffer.from('streamtyped junk NSString'), Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]), len, t, Buffer.from([0x86, 0x84])]);
}
