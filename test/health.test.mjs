// The health check: when it alerts, when it stays quiet, and what counts as an undelivered reply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { chatDb } from './_chatdb.mjs';
import { world } from './_world.mjs';
import { decide, config, scanDelivery, observe, sendAlert, main } from '../bin/clove-health.mjs';
import { loadEnv } from '../bin/clove-env.mjs';

const cfg = config({});
const T = 1_800_000_000;
const none = { count: 0, maxRowid: 0 };
const step = (prev, health, at, failed = none) => decide(prev, { health, failed }, at, cfg);

test('a normal restart (down for a minute or two) never alerts', () => {
  let r = step({}, 'ok', T);
  r = step(r.state, 'down', T + 120); assert.deepEqual(r.alerts, []);
  r = step(r.state, 'starting', T + 240); assert.deepEqual(r.alerts, []);
  r = step(r.state, 'ok', T + 360); assert.deepEqual(r.alerts, [], 'and no recovery notice either');
  assert.equal(r.state.since, null);
});

test('down past the threshold: one alert, then silence, then one recovery notice', () => {
  let r = step({}, 'down', T);
  r = step(r.state, 'down', T + 120); assert.equal(r.alerts.length, 0);
  r = step(r.state, 'down', T + 300); assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /^Clove: the session is down and has not come back \(5 min\)/);
  for (const dt of [420, 540, 4000, 9000]) { r = step(r.state, 'down', T + dt); assert.deepEqual(r.alerts, [], `no repeat at +${dt}s`); }
  r = step(r.state, 'ok', T + 9120);
  assert.deepEqual(r.alerts, ['Clove: back up after about 152 min.']);
  r = step(r.state, 'ok', T + 9240); assert.deepEqual(r.alerts, []);
});

test('a deliberate pause is never an outage, even in the middle of one', () => {
  let r = step({}, 'paused', T);
  for (let i = 1; i < 20; i++) { r = step(r.state, 'paused', T + i * 600); assert.deepEqual(r.alerts, []); }
  r = step({}, 'down', T); r = step(r.state, 'down', T + 600); assert.equal(r.alerts.length, 1);
  r = step(r.state, 'paused', T + 720); assert.deepEqual(r.alerts, []);
  r = step(r.state, 'ok', T + 840); assert.deepEqual(r.alerts, [], 'no recovery notice for an outage the owner took over');
});

test('breaker tripped: alerts at once; stuck starting and a dead watchdog wait for the threshold', () => {
  assert.match(step({}, 'tripped', T).alerts[0], /crash-loop breaker tripped/);
  let r = step({}, 'starting', T); assert.deepEqual(r.alerts, []);
  r = step(r.state, 'starting', T + 360); assert.match(r.alerts[0], /keeps starting/);
  r = step({}, 'watchdog-stale', T); r = step(r.state, 'watchdog-stale', T + 360);
  assert.match(r.alerts[0], /watchdog is not running/);
});

test('cooldown: a second outage soon after the first waits, then alerts once', () => {
  let r = step({}, 'tripped', T); assert.equal(r.alerts.length, 1);
  r = step(r.state, 'ok', T + 120); assert.equal(r.alerts.length, 1, 'recovery');
  r = step(r.state, 'tripped', T + 240); assert.deepEqual(r.alerts, [], 'inside the 30 min cooldown');
  r = step(r.state, 'tripped', T + 1700); assert.deepEqual(r.alerts, []);
  r = step(r.state, 'tripped', T + 1900); assert.equal(r.alerts.length, 1);
  r = step(r.state, 'tripped', T + 2020); assert.deepEqual(r.alerts, []);
});

test('undelivered replies: one line per new batch, counts only', () => {
  let r = step({}, 'ok', T, { count: 2, maxRowid: 40 });
  assert.deepEqual(r.alerts, ['Clove: 2 replies did not send. Check Messages on the Mac.']);
  r = step(r.state, 'ok', T + 120, { count: 2, maxRowid: 40 }); assert.deepEqual(r.alerts, [], 'same batch is not repeated');
  r = step(r.state, 'ok', T + 240, { count: 1, maxRowid: 41 }); assert.deepEqual(r.alerts, [], 'new failure inside the cooldown waits');
  assert.equal(r.state.lastFailedRowid, 40);
  r = step(r.state, 'ok', T + 2000, { count: 1, maxRowid: 41 });
  assert.deepEqual(r.alerts, ['Clove: 1 reply did not send. Check Messages on the Mac.']);
  r = step(r.state, 'ok', T + 2120, null); assert.deepEqual(r.alerts, [], 'an unreadable database is not a failure');
});

test('alerts never carry message text, handles or digits beyond the counts', () => {
  const lines = [...step({}, 'tripped', T, { count: 3, maxRowid: 9 }).alerts, ...step({ alerted: 'down', since: T - 600 }, 'ok', T).alerts];
  assert.equal(lines.length, 3);
  for (const l of lines) { assert.ok(!l.includes('\n') && l.length < 120); assert.doesNotMatch(l, /\d{4,}|@|\+\d/); }
});

test('decide does not mutate the previous state', () => {
  const prev = Object.freeze({ since: T - 600, alerted: null, lastAlertAt: 0, lastFailedRowid: 0 });
  assert.equal(step(prev, 'down', T).alerts.length, 1);
});

const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0); const NOW = NOW_MS / 1000;
const ago = (s) => NOW_MS - s * 1000;
const OWNER = 'owner-phone-handle';

test('delivery scan: errored and never-sent replies count once they are old enough', () => {
  const db = chatDb();
  db.msg({ with: OWNER, at: ago(600), fromMe: true });                         // fine
  db.msg({ with: OWNER, at: ago(500), fromMe: true, error: 22 });              // failed
  db.msg({ with: OWNER, at: ago(400), fromMe: true, sent: 0, delivered: 0 });  // stuck
  db.msg({ with: OWNER, at: ago(30), fromMe: true, sent: 0, delivered: 0 });   // still in flight
  db.msg({ with: OWNER, at: ago(300), fromMe: false, sent: 0, delivered: 0 }); // inbound: not ours
  db.msg({ with: 'someone-else', at: ago(300), fromMe: true, error: 1, account: null }); // not the owner's thread
  db.msg({ with: OWNER, at: ago(3 * 86400), fromMe: true, error: 1 });         // outside the window
  assert.deepEqual(scanDelivery(db.file, [OWNER], NOW), { count: 2, maxRowid: 3 });
  assert.deepEqual(scanDelivery(db.file, [OWNER], NOW, { afterRowid: 3 }), { count: 0, maxRowid: 0 });
});

test('delivery scan: sent-but-undelivered only counts when asked for', () => {
  const db = chatDb();
  db.msg({ with: OWNER, at: ago(600), fromMe: true, sent: 1, delivered: 0 });
  assert.equal(scanDelivery(db.file, [OWNER], NOW).count, 0);
  assert.equal(scanDelivery(db.file, [OWNER], NOW, { requireDelivered: true }).count, 1);
});

test('delivery scan: no Full Disk Access (unreadable database) returns null, not zero', () => {
  assert.equal(scanDelivery('/nonexistent/chat.db', [OWNER], NOW), null);
});

test('observe: reads pause, breaker, tmux and the watchdog heartbeat', () => {
  const at = Math.floor(Date.now() / 1000);
  const see = (w) => observe(loadEnv(w.env), at);
  let w = world({ exists: true, child: true }); assert.equal(see(w), 'ok');
  writeFileSync(join(w.state, 'launches.tripped'), ''); assert.equal(see(w), 'ok', 'a stale breaker file does not outvote a live session');
  w.pause(); assert.equal(see(w), 'paused');
  w = world({ exists: true, child: false, age: 20 }); assert.equal(see(w), 'starting');
  w = world({ exists: true, child: false, age: 600 }); assert.equal(see(w), 'down');
  writeFileSync(join(w.state, 'launches.tripped'), ''); assert.equal(see(w), 'tripped');
  w = world({ exists: false }); assert.equal(see(w), 'watchdog-stale', 'no heartbeat at all');
  writeFileSync(join(w.state, 'watchdog.beat'), ''); assert.equal(see(w), 'down');
  const old = new Date(Date.now() - 900e3); utimesSync(join(w.state, 'watchdog.beat'), old, old);
  assert.equal(see(w), 'watchdog-stale');
});

test('sendAlert: the line reaches the command as one argument, never as shell text', async () => {
  const w = world();
  const out = join(w.dir, 'alert.txt');
  const line = 'Clove: test $(touch /tmp/should-not-exist-clove) `x` "q"';
  assert.equal(await sendAlert(line, { CLOVE_ALERT_CMD: `tee ${out} <<<` }), 'sent (cmd)');
  assert.equal(readFileSync(out, 'utf8').trim(), line);
  assert.match(await sendAlert('x', {}), /^not sent/);
  assert.match(await sendAlert('x', { CLOVE_ALERT_CMD: 'false' }), /^failed/);
});

test('main --dry-run writes nothing; a real run saves state and logs the alert once', async () => {
  const w = world({ exists: true, child: false, age: 600 });
  const at = Math.floor(Date.now() / 1000);
  const env = { ...w.env, CLOVE_HEALTH_DOWN_S: '0', CLOVE_ALERT_CMD: `cat >> ${join(w.dir, 'sent.txt')} <<<` };
  const dry = await main(['--dry-run'], env, at);
  assert.equal(dry.health, 'down'); assert.equal(dry.alerts[0].result, 'dry run: not sent');
  assert.ok(!existsSync(join(w.state, 'health.json')) && !existsSync(join(w.dir, 'sent.txt')));
  await main([], env, at); await main([], env, at + 120);
  assert.equal(readFileSync(join(w.dir, 'sent.txt'), 'utf8').trim().split('\n').length, 1, 'de-duplicated through health.json');
  assert.equal(JSON.parse(readFileSync(join(w.state, 'health.json'), 'utf8')).alerted, 'down');
  assert.match(readFileSync(join(w.state, 'health.log'), 'utf8'), /sent \(cmd\)/);
});
