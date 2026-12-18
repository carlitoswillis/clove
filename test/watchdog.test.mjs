// The watchdog's decision table, one test per row. See the header of bin/clove-watchdog.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world, now } from './_world.mjs';

const KICK = 'launchctl kickstart -k gui/';
const KILL = 'tmux kill-session';

test('paused: does nothing, but still writes its heartbeat', () => {
  const w = world({ exists: false }); w.pause();
  assert.equal(w.run('clove-watchdog.sh').status, 0);
  assert.ok(!w.called(KICK));
  assert.ok(existsSync(join(w.state, 'watchdog.beat')));
});

test('starting (session under 90 s old): does nothing even with no claude yet', () => {
  const w = world({ age: 20, child: false });
  w.run('clove-watchdog.sh');
  assert.ok(!w.called(KICK) && !w.called(KILL));
});

test('live with a terminal attached: does nothing', () => {
  const w = world({ clients: true });
  w.run('clove-watchdog.sh');
  assert.ok(!w.called(KICK) && !w.called(KILL));
});

test('live with no terminal: reopens the window without killing or stamping a launch', () => {
  const w = world({ clients: false });
  w.run('clove-watchdog.sh');
  assert.ok(w.called(`${KICK}`) && w.callLog().includes('test.invalid.clove-session'));
  assert.ok(!w.called(KILL));
  assert.equal(w.read('launches'), '');
  assert.match(w.read('watchdog.log'), /no terminal attached/);
});

test('live with no terminal, lock fresh: waits', () => {
  const w = world({ clients: false }); w.freshLock();
  w.run('clove-watchdog.sh');
  assert.ok(!w.called(KICK));
});

test('dead pane, lock fresh: a launch is in flight, so nothing is killed', () => {
  const w = world({ child: false }); w.freshLock();
  w.run('clove-watchdog.sh');
  assert.ok(!w.called(KILL) && !w.called(KICK));
});

test('dead pane: recycles the session and launches', () => {
  const w = world({ child: false });
  w.run('clove-watchdog.sh');
  assert.ok(w.called(KILL) && w.called(KICK));
  assert.equal(w.read('launches').trim().split('\n').length, 1);
  assert.ok(existsSync(join(w.state, 'launching')));
});

test('absent: launches and stamps it', () => {
  const w = world({ exists: false });
  w.run('clove-watchdog.sh');
  assert.ok(w.called(KICK));
  assert.match(w.read('watchdog.log'), /relaunching/);
});

test('absent, lock fresh: waits for the launch in flight', () => {
  const w = world({ exists: false }); w.freshLock();
  w.run('clove-watchdog.sh');
  assert.ok(!w.called(KICK));
});

test('crash loop (5 launches in 30 min): stops relaunching, keeps the dead pane, logs once', () => {
  const w = world({ child: false });
  writeFileSync(join(w.state, 'launches'), Array.from({ length: 5 }, (_, i) => now() - 60 * (i + 1)).join('\n') + '\n');
  w.run('clove-watchdog.sh'); w.run('clove-watchdog.sh');
  assert.ok(!w.called(KICK) && !w.called(KILL));
  assert.ok(existsSync(join(w.state, 'launches.tripped')));
  assert.equal(w.read('watchdog.log').match(/crash loop/g).length, 1);
});

test('crash loop clears once the stamps age out of the window', () => {
  const w = world({ exists: false });
  writeFileSync(join(w.state, 'launches'), Array.from({ length: 5 }, () => now() - 3600).join('\n') + '\n');
  writeFileSync(join(w.state, 'launches.tripped'), '');
  w.run('clove-watchdog.sh');
  assert.ok(w.called(KICK));
  assert.ok(!existsSync(join(w.state, 'launches.tripped')));
  assert.equal(w.read('launches').trim().split('\n').length, 1, 'old stamps are pruned');
});
