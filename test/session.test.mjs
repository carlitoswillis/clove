// The launcher, against a fake tmux and a fake claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { world } from './_world.mjs';

test('session exists: attaches instead of launching a second one', () => {
  const w = world({ exists: true });
  assert.equal(w.run('clove-session.sh').status, 0);
  assert.ok(!w.called('tmux new-session'));
});

test('fresh launch: new conversation id, flags in the right order, session logged', () => {
  const w = world({ exists: false });
  const r = w.run('clove-session.sh', [], { CLOVE_NAME: 'Tester', CLOVE_EXTRA_FLAGS: '--model sonnet' });
  assert.equal(r.status, 0, r.stderr);
  const line = w.callLog().split('\n').find((l) => l.startsWith('tmux new-session'));
  assert.match(line, /new-session -d -s clove-test /);
  assert.match(line, /--session-id [0-9a-f-]{36} --remote-control Tester --permission-mode auto --system-prompt-snapshot off/);
  assert.match(line, /--model sonnet --channels plugin:imessage@claude-plugins-official; echo/, '--channels is last');
  assert.ok(!line.includes('--resume'), 'never resumes');
  const [, id, , kind] = w.read('sessions.log').trim().split(' ');
  assert.match(id, /^[0-9a-f-]{36}$/); assert.equal(kind, 'start');
  assert.match(r.stdout, /catch-up skipped/, 'an unreadable chat.db never blocks the launch');
});

test('settings and briefing are passed only when the files exist', () => {
  const w = world({ exists: false });
  const cfg = join(w.dir, 'cfg'); mkdirSync(cfg);
  writeFileSync(join(cfg, 's.json'), '{}');
  w.run('clove-session.sh', [], { CLOVE_SETTINGS: join(cfg, 's.json'), CLOVE_BRIEFING: join(cfg, 'missing.md') });
  const line = w.callLog().split('\n').find((l) => l.startsWith('tmux new-session'));
  assert.ok(line.includes(`--settings ${join(cfg, 's.json')}`));
  assert.ok(!line.includes('--append-system-prompt-file'));
});

test('empty CLOVE_NAME starts without remote control', () => {
  const w = world({ exists: false });
  w.run('clove-session.sh', [], { CLOVE_NAME: '' });
  assert.ok(!w.callLog().includes('--remote-control'));
});

test('another claude already on a channel: refuses, so two never answer the same text', () => {
  const w = world({ exists: false, chan: true });
  const r = w.run('clove-session.sh');
  assert.equal(r.status, 1);
  assert.ok(!w.called('tmux new-session'));
  assert.match(w.read('launch.log'), /refused/);
});

test('tmux new-session fails: exit 1, no session logged, watermark untouched', () => {
  const w = world({ exists: false, newSession: 1 });
  assert.equal(w.run('clove-session.sh').status, 1);
  assert.equal(w.read('sessions.log'), '');
  assert.match(w.read('launch.log'), /new-session failed/);
  assert.ok(!existsSync(join(w.dir, 'channel', 'catchup.json')));
});

test('claude dead after the startup window: watermark is left for replay', () => {
  const w = world({ exists: false, child: false });
  w.run('clove-session.sh');
  assert.match(w.read('launch.log'), /watermark left for replay/);
});
