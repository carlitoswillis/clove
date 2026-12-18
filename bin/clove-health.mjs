#!/usr/bin/env node
// Health check, run every 2 minutes by its own LaunchAgent (<prefix>.clove-health), outside the session.
// It answers two questions the watchdog cannot:
//   1. Has the session been down or unhealthy for longer than a normal restart takes?
//   2. Did a reply that was handed to Messages fail to send?
// When the answer is yes it tells you ONCE, through a path that does not depend on the session
// (CLOVE_ALERT_CMD or CLOVE_ALERT_URL), and once more when things recover.
//
// It never alerts on a deliberate pause, and a normal or daily relaunch stays under the threshold.
// Alerts are one plain line: no message text, no phone numbers, no addresses.
//
// Health states:  ok | paused | down (absent or dead pane) | starting | tripped (crash-loop breaker)
//                 | watchdog-stale (launchd is not running the watchdog)
// Alert states:   quiet -> (unhealthy >= CLOVE_HEALTH_DOWN_S) -> alerted -> (ok) -> recovery notice -> quiet
//                 paused at any point -> quiet, silently
//
// Usage: clove-health.mjs [--dry-run] [--json]
//   --dry-run  observe and decide, print what would be sent, write nothing, send nothing
// Env (.env): CLOVE_ALERT_CMD, CLOVE_ALERT_URL, CLOVE_HEALTH_DOWN_S (300), CLOVE_HEALTH_COOLDOWN_S (1800),
//             CLOVE_HEALTH_UNSENT_S (120), CLOVE_HEALTH_REQUIRE_DELIVERED (0), CLOVE_HEALTH_NAME (Clove)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadEnv, readAllowFrom } from './clove-env.mjs';

const APPLE_EPOCH_MS = 978307200000;
const UNHEALTHY = new Set(['down', 'starting', 'tripped', 'watchdog-stale']);
const WHY = {
  down: 'the session is down and has not come back',
  starting: 'the session keeps starting without coming up',
  tripped: 'the crash-loop breaker tripped; relaunching has stopped',
  'watchdog-stale': 'the watchdog is not running',
};

export function config(raw = {}) {
  const n = (k, d) => (Number(raw[k]) >= 0 && raw[k] !== '' && raw[k] != null ? Number(raw[k]) : d);
  return {
    downS: n('CLOVE_HEALTH_DOWN_S', 300),
    cooldownS: n('CLOVE_HEALTH_COOLDOWN_S', 1800),
    unsentS: n('CLOVE_HEALTH_UNSENT_S', 120),
    requireDelivered: raw.CLOVE_HEALTH_REQUIRE_DELIVERED === '1',
    name: raw.CLOVE_HEALTH_NAME || raw.CLOVE_NAME || 'Clove',
  };
}

/**
 * Pure decision. prev = last saved state, obs = { health, failed: { count, maxRowid } | null }, now = epoch s.
 * Returns { state, alerts: [string] }. Never mutates prev.
 */
export function decide(prev, obs, now, cfg) {
  const s = { since: null, alerted: null, lastAlertAt: 0, lastFailedRowid: 0, ...prev, lastRun: now, health: obs.health };
  const alerts = [];
  const cooled = () => now - (s.lastAlertAt || 0) >= cfg.cooldownS;
  const mins = (from) => Math.max(1, Math.round((now - from) / 60));

  if (obs.health === 'paused') {
    // A deliberate pause is not an outage: forget any outage in progress, say nothing.
    s.since = null; s.alerted = null;
  } else if (UNHEALTHY.has(obs.health)) {
    if (s.since == null) s.since = now;
    // The breaker only trips after repeated failed launches, so it needs no extra waiting.
    const due = obs.health === 'tripped' || now - s.since >= cfg.downS;
    if (due && !s.alerted && cooled()) {
      alerts.push(`${cfg.name}: ${WHY[obs.health]} (${mins(s.since)} min). Check the Mac.`);
      s.alerted = obs.health; s.lastAlertAt = now;
    }
  } else { // ok
    if (s.alerted) alerts.push(`${cfg.name}: back up after about ${mins(s.since ?? now)} min.`);
    s.since = null; s.alerted = null;
  }

  // Delivery: only rows newer than the last batch already reported, one line per batch.
  if (obs.failed && obs.failed.count > 0 && obs.failed.maxRowid > (s.lastFailedRowid || 0)) {
    if (cooled() || alerts.length) {
      alerts.push(`${cfg.name}: ${obs.failed.count} ${obs.failed.count === 1 ? 'reply' : 'replies'} did not send. Check Messages on the Mac.`);
      s.lastFailedRowid = obs.failed.maxRowid; s.lastAlertAt = now;
    } // else: still inside the cooldown; the rows stay unreported and are picked up next time
  }
  return { state: s, alerts };
}

/** What the machine looks like right now. Everything here is read-only. */
export function observe(env, now, run = spawnSync) {
  const ok = (cmd, args) => run(cmd, args, { encoding: 'utf8' });
  if (fs.existsSync(env.pauseFile)) return 'paused';
  const age = (f) => { try { return now - Math.floor(fs.statSync(f).mtimeMs / 1000); } catch { return null; } };
  const has = ok(env.tmux, ['has-session', '-t', env.session]).status === 0;
  let live = false, created = 0;
  if (has) {
    const pane = (ok(env.tmux, ['list-panes', '-t', env.session, '-F', '#{pane_pid}']).stdout || '').split('\n')[0].trim();
    live = !!pane && ok(env.pgrep, ['-P', pane, '-f', 'claude']).status === 0;
    created = Number((ok(env.tmux, ['display-message', '-p', '-t', env.session, '#{session_created}']).stdout || '0').trim());
  }
  if (live) return 'ok'; // checked first: a stale breaker file must not outvote a session that is answering
  if (fs.existsSync(path.join(env.state, 'launches.tripped'))) return 'tripped';
  if (has) return now - created < 90 ? 'starting' : 'down';
  // Absent. If the watchdog itself has stopped beating, say that instead: it is the real cause.
  const beat = age(path.join(env.state, 'watchdog.beat'));
  if (beat == null || beat > 300) return 'watchdog-stale';
  return 'down';
}

/**
 * Replies that did not go out: rows this Mac sent (is_from_me = 1) to an owner handle in the last
 * `windowS`, older than `unsentS`, that carry an error or were never marked sent. With
 * requireDelivered, sent-but-undelivered rows count too (off by default: a phone that is switched off
 * leaves rows undelivered for honest reasons). Owner handle = allowlisted or one of this Mac's own. Returns { count, maxRowid } or null when chat.db
 * cannot be read (no Full Disk Access for this process).
 */
export function scanDelivery(dbPath, handles, now, { unsentS = 120, windowS = 86400, requireDelivered = false, afterRowid = 0 } = {}) {
  let db;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { return null; }
  try {
    // Owner handles = the allowlist plus this Mac's own addresses (covers a plain self-chat setup).
    const self = db.prepare(`SELECT DISTINCT account AS a FROM message WHERE is_from_me = 1 AND account IS NOT NULL AND account != '' LIMIT 50`)
      .all().map((r) => (/^[A-Za-z]:/.test(r.a) ? r.a.slice(2) : r.a));
    handles = [...new Set([...handles, ...self].map((h) => h.toLowerCase()))];
    if (!handles.length) return { count: 0, maxRowid: 0 };
    const ns = (s) => BigInt((s * 1000 - APPLE_EPOCH_MS) * 1e6);
    const marks = handles.map(() => '?').join(',');
    const bad = requireDelivered ? '(m.error != 0 OR m.is_sent = 0 OR m.is_delivered = 0)' : '(m.error != 0 OR m.is_sent = 0)';
    const r = db.prepare(`
      SELECT COUNT(DISTINCT m.ROWID) AS n, MAX(m.ROWID) AS mx
      FROM message m
      JOIN chat_message_join j ON j.message_id = m.ROWID
      JOIN chat_handle_join ch ON ch.chat_id = j.chat_id
      JOIN handle h ON h.ROWID = ch.handle_id
      WHERE m.is_from_me = 1 AND m.ROWID > ? AND m.date > ? AND m.date < ?
        AND lower(h.id) IN (${marks}) AND ${bad}`)
      .get(afterRowid, ns(now - windowS), ns(now - unsentS), ...handles);
    return { count: Number(r.n ?? 0), maxRowid: Number(r.mx ?? 0) };
  } catch { return null; } finally { db.close(); }
}

/** Send one line through the configured path. Returns a short result word; never throws. */
export async function sendAlert(text, raw, run = spawnSync) {
  if (raw.CLOVE_ALERT_CMD) {
    // The command is yours, from .env. The line is passed as $1 and as CLOVE_ALERT_TEXT, never interpolated.
    const r = run('/bin/sh', ['-c', `${raw.CLOVE_ALERT_CMD} "$1"`, 'clove-alert', text], { env: { ...process.env, CLOVE_ALERT_TEXT: text }, timeout: 20000 });
    return r.status === 0 ? 'sent (cmd)' : `failed (cmd exit ${r.status})`;
  }
  if (raw.CLOVE_ALERT_URL) {
    try {
      const res = await fetch(raw.CLOVE_ALERT_URL, { method: 'POST', body: text, headers: { 'content-type': 'text/plain' }, signal: AbortSignal.timeout(15000) });
      return res.ok ? 'sent (url)' : `failed (url ${res.status})`;
    } catch { return 'failed (url unreachable)'; }
  }
  return 'not sent (no CLOVE_ALERT_CMD or CLOVE_ALERT_URL)';
}

export async function main(argv, procEnv = process.env, now = Math.floor(Date.now() / 1000)) {
  const dry = argv.includes('--dry-run');
  const env = loadEnv(procEnv);
  const cfg = config(env.raw);
  const stateFile = path.join(env.state, 'health.json');
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }

  const health = observe(env, now);
  const failed = scanDelivery(env.chatDb, readAllowFrom(env.channelState), now,
    { unsentS: cfg.unsentS, requireDelivered: cfg.requireDelivered, afterRowid: prev.lastFailedRowid || 0 });
  const { state, alerts } = decide(prev, { health, failed }, now, cfg);
  state.delivery = failed == null ? 'cannot read chat.db' : 'checked';

  const results = [];
  for (const a of alerts) results.push({ text: a, result: dry ? 'dry run: not sent' : await sendAlert(a, env.raw) });
  if (!dry) {
    fs.mkdirSync(env.state, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1) + '\n');
    const stamp = new Date(now * 1000).toISOString();
    for (const r of results) fs.appendFileSync(path.join(env.state, 'health.log'), `${stamp} ${r.result}: ${r.text}\n`);
  }
  return { health, delivery: state.delivery, failed: failed?.count ?? null, alerts: results, state };
}

const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const out = await main(process.argv.slice(2));
  if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 1));
  else {
    console.log(`session: ${out.health}   delivery: ${out.delivery}${out.failed != null ? ` (${out.failed} unsent)` : ''}`);
    for (const a of out.alerts) console.log(`alert [${a.result}]: ${a.text}`);
  }
  process.exit(0);
}
