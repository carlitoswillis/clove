// The daily fresh start and the owner's control command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { world } from './_world.mjs';

const KILL = 'tmux kill-session';

test('relaunch: skipped while paused', () => {
  const w = world(); w.pause();
  w.run('clove-relaunch.sh');
  assert.ok(!w.called(KILL));
  assert.match(w.read('relaunch.log'), /skipped \(paused\)/);
});

test('relaunch: skipped when there is no session (the watchdog owns that case)', () => {
  const w = world({ exists: false });
  w.run('clove-relaunch.sh');
  assert.ok(!w.called(KILL));
  assert.match(w.read('relaunch.log'), /no session/);
});

test('relaunch: quiet session is ended; it never launches or types into the pane itself', () => {
  const w = world();
  w.run('clove-relaunch.sh');
  assert.ok(w.called(KILL));
  assert.ok(!w.called('launchctl') && !w.called('tmux send-keys') && !w.called('tmux new-session'));
});

test('relaunch: a busy transcript postpones it to tomorrow', () => {
  const w = world();
  const id = '00000000-0000-4000-8000-000000000001';
  writeFileSync(join(w.state, 'sessions.log'), `2026-01-01T00:00:00+0000 ${id} /tmp start\n`);
  const proj = join(w.home, '.claude', 'projects', 'p'); mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, `${id}.jsonl`), '{}\n'); // just written = busy
  const r = w.run('clove-relaunch.sh', [], { CLOVE_RELAUNCH_QUIET_S: '90', CLOVE_RELAUNCH_MAX_WAIT_S: '0', CLOVE_RELAUNCH_POLL_S: '0' });
  assert.equal(r.status, 0);
  assert.ok(!w.called(KILL));
  assert.match(w.read('relaunch.log'), /busy/);
  // Same transcript, untouched for ten minutes: now it goes ahead.
  const old = new Date(Date.now() - 600e3); utimesSync(join(proj, `${id}.jsonl`), old, old);
  w.run('clove-relaunch.sh');
  assert.ok(w.called(KILL));
});

test('clove pause: creates the pause file and leaves the session running', () => {
  const w = world();
  w.run('clove', ['pause']);
  assert.ok(existsSync(w.env.CLOVE_PAUSE_FILE));
  assert.ok(!w.called(KILL));
});

test('clove pause --stop: also ends the session', () => {
  const w = world();
  w.run('clove', ['pause', '--stop']);
  assert.ok(existsSync(w.env.CLOVE_PAUSE_FILE) && w.called(KILL));
});

test('clove resume: removes the pause file, clears the breaker, nudges the watchdog', () => {
  const w = world({ exists: false }); w.pause();
  writeFileSync(join(w.state, 'launches.tripped'), '');
  w.run('clove', ['resume']);
  assert.ok(!existsSync(w.env.CLOVE_PAUSE_FILE) && !existsSync(join(w.state, 'launches.tripped')));
  assert.ok(w.callLog().includes('launchctl kickstart gui/') && w.callLog().includes('test.invalid.clove-watchdog'));
});

test('clove status: reports state without changing anything', () => {
  const w = world({ child: false }); w.pause();
  const r = w.run('clove', ['status']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /watchdog: PAUSED/);
  assert.match(r.stdout, /session: +dead-pane/);
  assert.ok(!w.called(KILL) && !w.called('launchctl kickstart'));
});

test('local mode wrapper: pauses, runs the bot, then lifts only the pause it created', () => {
  const w = world({ exists: false });
  const r = w.run('clove-local.sh', [], { CLOVE_LOCAL_CMD: '/usr/bin/true', TMUX: '' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(w.called(KILL), 'ends the real session first');
  assert.ok(!existsSync(w.env.CLOVE_PAUSE_FILE), 'pause lifted on exit');
  assert.ok(w.callLog().includes('test.invalid.clove-watchdog'), 'watchdog nudged');
});

test('local mode wrapper: a pause that existed before is left in place', () => {
  const w = world({ exists: false }); w.pause();
  const r = w.run('clove-local.sh', [], { CLOVE_LOCAL_CMD: '/usr/bin/true', TMUX: '' });
  assert.equal(r.status, 0);
  assert.ok(existsSync(w.env.CLOVE_PAUSE_FILE));
  assert.ok(!w.called('launchctl kickstart'));
});

test('local mode wrapper: refuses while the real session will not stop, and never starts the bot', () => {
  const w = world({ exists: true });
  const marker = join(w.dir, 'bot-ran');
  const r = w.run('clove-local.sh', [], { CLOVE_LOCAL_CMD: `/usr/bin/touch ${marker}`, TMUX: '' });
  assert.equal(r.status, 1);
  assert.ok(!existsSync(marker));
  assert.ok(!existsSync(w.env.CLOVE_PAUSE_FILE), 'its own pause is cleaned up');
});

test('local mode wrapper: refuses inside tmux and during a launch in flight', () => {
  const w = world({ exists: false });
  assert.equal(w.run('clove-local.sh', [], { CLOVE_LOCAL_CMD: '/usr/bin/true', TMUX: '/tmp/x,1,0' }).status, 1);
  w.freshLock();
  assert.equal(w.run('clove-local.sh', [], { CLOVE_LOCAL_CMD: '/usr/bin/true', TMUX: '' }).status, 1);
  assert.ok(!existsSync(w.env.CLOVE_PAUSE_FILE));
});
