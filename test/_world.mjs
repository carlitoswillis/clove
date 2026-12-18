// A throwaway world for the shell scripts: the real scripts run against fake tmux / pgrep / launchctl
// binaries, a temp HOME and a temp state folder. Nothing here touches a real session or launchd.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const bin = (name) => join(ROOT, 'bin', name);
export const now = () => Math.floor(Date.now() / 1000);

/**
 * exists: the tmux session exists · age: seconds since it was created · child: the pane has a claude
 * child · clients: a terminal is attached · chan: some claude runs with --channels · newSession: exit
 * code of `tmux new-session`
 */
export function world({ exists = true, age = 600, child = true, clients = false, chan = false, newSession = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'clove-test-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, 'fake'); mkdirSync(fake);
  const home = join(dir, 'home'); mkdirSync(join(home, '.Trash'), { recursive: true });
  const state = join(dir, 'state'); mkdirSync(state);
  const calls = join(dir, 'calls.log');
  const sh = (name, body) => writeFileSync(join(fake, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`, { mode: 0o755 });
  sh('tmux', `case "$1" in
  has-session) ${exists ? 'exit 0' : 'exit 1'};;
  display-message) echo ${now() - age};;
  list-panes) echo 4242;;
  list-clients) ${clients ? 'echo /dev/ttys001' : 'true'};;
  new-session) exit ${newSession};;
esac
exit 0`);
  sh('pgrep', `case "$1" in -P) ${child ? 'exit 0' : 'exit 1'};; *) ${chan ? 'exit 0' : 'exit 1'};; esac`);
  sh('launchctl', 'exit 0');
  sh('claude', 'exit 0');
  const env = {
    PATH: process.env.PATH, HOME: home, CLOVE_ENV_FILE: '/dev/null', CLOVE_STATE: state, CLOVE_PAUSE_FILE: join(home, '.clove.paused'),
    CLOVE_TMUX: join(fake, 'tmux'), CLOVE_PGREP: join(fake, 'pgrep'), CLOVE_LAUNCHCTL: join(fake, 'launchctl'),
    CLOVE_CLAUDE_BIN: join(fake, 'claude'), CLOVE_NO_ATTACH: '1', CLOVE_STARTUP_S: '0', CLOVE_WORKDIR: home,
    CLOVE_LABEL_PREFIX: 'test.invalid', CLOVE_SESSION: 'clove-test',
    IMESSAGE_CHAT_DB: join(dir, 'no-chat.db'), IMESSAGE_STATE_DIR: join(dir, 'channel'),
  };
  const run = (script, args = [], extra = {}) => spawnSync('/bin/zsh', [bin(script), ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
  const callLog = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '');
  const called = (what) => callLog().split('\n').some((l) => l.startsWith(what));
  const read = (f) => (existsSync(join(state, f)) ? readFileSync(join(state, f), 'utf8') : '');
  const freshLock = () => writeFileSync(join(state, 'launching'), '');
  const pause = () => writeFileSync(env.CLOVE_PAUSE_FILE, '');
  return { dir, home, state, env, run, called, callLog, read, freshLock, pause };
}
