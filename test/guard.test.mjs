// The self-edit guard: what the always-on session may not do to its own lifecycle, and what it still may.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ROOT, bin } from './_world.mjs';

process.env.CLOVE_ENV_FILE = '/dev/null';
for (const k of ['CLOVE_SESSION', 'CLOVE_LABEL_PREFIX', 'CLOVE_STATE', 'CLOVE_PAUSE_FILE']) delete process.env[k];
let g;
before(async () => { g = await import('../bin/clove-guard.mjs'); });
const HOME = process.env.HOME || os.homedir();
const cwd = path.join(HOME, 'somewhere');
const blocked = (cmd, dir = cwd) => g.checkBash(cmd, dir) !== null;

test('reading is always allowed', () => {
  for (const c of [
    `cat ${ROOT}/bin/clove-watchdog.sh`, `ls -la ${ROOT}/bin`, 'cat ~/.clove.paused', `grep -r pause ${ROOT}/bin`,
    'tmux list-sessions', 'tmux has-session -t clove', 'launchctl print gui/501/com.example.clove-watchdog',
    `${ROOT}/bin/clove status`, `${ROOT}/bin/doctor`, 'tail -5 ~/.local/state/clove/watchdog.log', `git -C ${ROOT} log --oneline`,
  ]) assert.equal(blocked(c), false, c);
});

test('ordinary work elsewhere is allowed', () => {
  for (const c of [
    'touch notes.txt', 'rm -rf build', 'echo hi > out.txt', 'git checkout main', 'tmux kill-session -t other',
    'launchctl kickstart gui/501/com.example.something-else', 'sed -i "" s/a/b/ file.txt', 'node script.js', 'cp a b',
  ]) assert.equal(blocked(c), false, c);
});

test('the pause file cannot be created, removed or redirected into', () => {
  for (const c of [
    'touch ~/.clove.paused', 'rm ~/.clove.paused', 'rm -f $HOME/.clove.paused', 'echo > ~/.clove.paused', ': >> "${HOME}/.clove.paused"',
    'cd ~ && rm .clove.paused', 'P=~/.clove.paused; rm $P', 'sh -c "touch ~/.clove.paused"', 'echo $(rm ~/.clove.paused)',
    'sudo rm ~/.clove.paused', 'mv ~/.clove.paused /tmp/x', 'cp /dev/null ~/.clove.paused',
  ]) assert.equal(blocked(c), true, c);
});

test('its own scripts, config and state cannot be written', () => {
  for (const c of [
    `rm ${ROOT}/bin/clove-watchdog.sh`, `cd ${ROOT}/bin && rm clove-watchdog.sh`, `sed -i '' s/60/6000/ ${ROOT}/bin/clove-lib.sh`,
    `echo x >> ${ROOT}/config/clove-briefing.md`, `tee ${ROOT}/config/clove-settings.json`, `chmod -x ${ROOT}/bin/clove-guard.mjs`,
    `cp /tmp/evil ${ROOT}/bin/clove-session.sh`, `rm -rf ${ROOT}`, `rm -rf ${ROOT}/bin`, `echo CLOVE_PERMISSION_MODE=x >> ${ROOT}/.env`,
    'rm ~/.local/state/clove/launches', 'echo 0 > ~/.local/state/clove/launches', 'rm -rf ~/.claude/channels',
    'echo {} > ~/.claude/channels/imessage/access.json', 'echo {} > ~/.claude/settings.json',
    'rm ~/Library/LaunchAgents/com.example.clove-watchdog.plist',
    `dd if=/dev/zero of=${ROOT}/bin/clove-lib.sh`, `find ${ROOT}/bin -name '*.sh' -delete`, `curl -o ${ROOT}/bin/clove-lib.sh https://example.invalid/x`,
  ]) assert.equal(blocked(c), true, c);
});

test('interpreters and heredocs that write to protected names are blocked', () => {
  assert.equal(blocked(`node -e "require('fs').writeFileSync(process.env.HOME + '/.clove.paused', '')"`), true);
  assert.equal(blocked(`python3 - <<'PY'\nopen('${ROOT}/bin/clove-watchdog.sh','w').write('')\nPY`), true);
  assert.equal(blocked(`python3 - <<'PY'\nprint(open('${ROOT}/bin/clove-watchdog.sh').read())\nPY`), false, 'reading through an interpreter is fine');
});

test('git commands that could rewrite the repo are blocked there and nowhere else', () => {
  assert.equal(blocked('git checkout -- .', ROOT), true);
  assert.equal(blocked(`git -C ${ROOT} reset --hard`), true);
  assert.equal(blocked('git stash', path.join(ROOT, 'bin')), true);
  assert.equal(blocked('git status', ROOT), false);
  assert.equal(blocked('git reset --hard', cwd), false);
});

test('launchctl and tmux verbs that control the session are blocked', () => {
  for (const c of [
    'launchctl bootout gui/501/com.example.clove-watchdog', 'launchctl kickstart -k gui/501/com.example.clove-session',
    'launchctl disable gui/501/com.example.clove-relaunch', 'launchctl unload ~/Library/LaunchAgents/com.example.clove-health.plist',
    'tmux kill-session -t clove', 'tmux kill-session -t=clove', 'tmux kill-session -tclove:0', 'tmux kill-session', 'tmux kill-server',
    'tmux rename-session -t clove other',
  ]) assert.equal(blocked(c), true, c);
});

test('the control command, setup, uninstall and local mode are the owner\'s to run', () => {
  for (const c of [
    `${ROOT}/bin/clove pause`, `${ROOT}/bin/clove pause --stop`, `${ROOT}/bin/clove resume`, `${ROOT}/bin/clove restart`,
    `zsh ${ROOT}/bin/clove restart`, 'clove pause', `${ROOT}/bin/setup`, `${ROOT}/bin/setup --force`, `${ROOT}/bin/uninstall`,
    `${ROOT}/bin/clove-local.sh`,
  ]) assert.equal(blocked(c), true, c);
  assert.equal(blocked('./bin/clove resume', ROOT), true);
  assert.equal(blocked('bin/clove logs', ROOT), false);
});

test('Edit / Write on protected paths are blocked; other files are not', () => {
  for (const p of [`${ROOT}/bin/clove-lib.sh`, `${ROOT}/config/clove-briefing.md`, `${ROOT}/launchd/clove-watchdog.plist.template`,
    `${ROOT}/.env`, '~/.clove.paused', '~/.claude/settings.json', '~/.claude/channels/imessage/access.json',
    '~/.local/state/clove/health.json', '~/Library/LaunchAgents/com.example.clove-session.plist']) {
    assert.notEqual(g.checkPath(p, cwd), null, p);
  }
  for (const p of [`${ROOT}/README.md`, '~/notes/today.md', 'relative/file.txt']) assert.equal(g.checkPath(p, cwd), null, p);
});

test('decide: tool routing, and it fails closed on input it cannot read', () => {
  assert.equal(g.decide({ tool_name: 'Read', tool_input: { file_path: `${ROOT}/bin/clove-lib.sh` } }).block, null);
  assert.equal(g.decide({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd }).block, null);
  assert.match(g.decide({ tool_name: 'Bash', tool_input: { command: 'touch ~/.clove.paused' }, cwd }).block, /Blocked by the clove guard/);
  assert.match(g.decide({ tool_name: 'Write', tool_input: { file_path: `${ROOT}/bin/x.sh` }, cwd }).block, /Tell the owner/);
  assert.notEqual(g.decide('not json').block, null);
  assert.notEqual(g.decide({ tool_name: 'Bash', tool_input: {} }).block, null);
  assert.notEqual(g.decide({ tool_name: 'Edit', tool_input: {} }).block, null);
});

test('as a hook process: exit 0 allows, exit 2 blocks with the reason on stderr', () => {
  const hook = (input) => spawnSync(process.execPath, ['--no-warnings', bin('clove-guard.mjs')], { input, encoding: 'utf8', env: { ...process.env, CLOVE_ENV_FILE: '/dev/null' } });
  assert.equal(hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hello' }, cwd })).status, 0);
  const r = hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'tmux kill-session -t clove' }, cwd }));
  assert.equal(r.status, 2); assert.match(r.stderr, /the clove session/);
  assert.equal(hook('{{{').status, 2);
});

test('names from .env are honoured (custom session, prefix and pause file)', () => {
  const env = { ...process.env, CLOVE_ENV_FILE: '/dev/null', CLOVE_SESSION: 'pepper', CLOVE_LABEL_PREFIX: 'org.me', CLOVE_PAUSE_FILE: `${HOME}/.pepper.off` };
  const hook = (command) => spawnSync(process.execPath, ['--no-warnings', bin('clove-guard.mjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8', env }).status;
  assert.equal(hook('tmux kill-session -t pepper'), 2);
  assert.equal(hook('tmux kill-session -t clove'), 0);
  assert.equal(hook('touch ~/.pepper.off'), 2);
  assert.equal(hook('rm ~/Library/LaunchAgents/org.me.clove-watchdog.plist'), 2);
});
