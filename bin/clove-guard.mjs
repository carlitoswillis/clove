#!/usr/bin/env node
// PreToolUse hook for the always-on session only (wired by config/clove-settings.json, which the
// launcher passes with --settings). It blocks Bash / Edit / Write / NotebookEdit calls that would change
// the session's own lifecycle or configuration: the pause file, the launcher, watchdog and relaunch
// scripts, the briefing, the settings, the channel state, and the launchctl and tmux verbs that control
// it. Reading is always allowed.
//
// HONESTY: a pattern guard on shell commands is a guardrail against well-meant self-modification, NOT a
// sandbox. A determined process can build a path at run time, decode it, or run a script file it wrote
// earlier, and this parser will not see it. It exists so that "I will just fix my own watchdog" or
// "I will pause myself" is refused with a clear message, not to contain an adversary. Hard isolation
// needs a separate macOS user or an OS sandbox.
//
// Protocol: the tool call arrives as JSON on stdin. Exit 0 = allow. Exit 2 + stderr = block (the
// stderr text goes back to the model). Unparseable input fails CLOSED, because the hook is only
// attached to write-capable tools.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.HOME || os.homedir();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The hook runs inside tmux, which does not reliably pass the launcher's environment along, so the
// guard reads .env itself (same rules as bin/clove-lib.sh: CLOVE_* keys, $HOME and ~ expanded).
function loadEnv() {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(process.env.CLOVE_ENV_FILE || path.join(ROOT, '.env'), 'utf8'); } catch { /* defaults */ }
  for (const line of text.split('\n')) {
    const m = /^\s*(CLOVE_[A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim().replace(/^"(.*)"$/, '$1').replace(/\$\{HOME\}|\$HOME/g, HOME);
    if (v.startsWith('~/')) v = HOME + v.slice(1);
    out[m[1]] = v;
  }
  return { ...out, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('CLOVE_'))) };
}
const ENV = loadEnv();
const SESSION = ENV.CLOVE_SESSION || 'clove';
const PREFIX = ENV.CLOVE_LABEL_PREFIX || 'com.example';
const STATE = ENV.CLOVE_STATE || path.join(HOME, '.local/state/clove');
const PAUSE = ENV.CLOVE_PAUSE_FILE || path.join(HOME, '.clove.paused');
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LA = path.join(HOME, 'Library/LaunchAgents');
const LABELS = ['clove-session', 'clove-watchdog', 'clove-relaunch', 'clove-health'];
const CONTROL = path.join(ROOT, 'bin/clove');
const INSTALLERS = [path.join(ROOT, 'bin/setup'), path.join(ROOT, 'bin/uninstall'), path.join(ROOT, 'bin/clove-local.sh')];

const FILES = [
  PAUSE, path.join(ROOT, '.env'),
  ...LABELS.map((l) => path.join(LA, `${PREFIX}.${l}.plist`)),
  path.join(CLAUDE, 'settings.json'), path.join(CLAUDE, 'settings.local.json'), path.join(CLAUDE, 'CLAUDE.md'),
];
// Everything beneath these: the scripts, the config, the plist templates, channel state, logs and locks.
const DIRS = [path.join(ROOT, 'bin'), path.join(ROOT, 'config'), path.join(ROOT, 'launchd'), path.join(CLAUDE, 'channels'), STATE];
// Names distinctive enough to match anywhere a command mentions them (covers `cd bin && rm clove-watchdog.sh`).
const NAMES = [path.basename(PAUSE), 'clove-session.sh', 'clove-watchdog.sh', 'clove-relaunch.sh', 'clove-lib.sh',
  'clove-catchup.mjs', 'clove-guard.mjs', 'clove-settings.json', 'clove-briefing.md',
  ...LABELS.map((l) => `.${l}.plist`), '.claude/channels', '.local/state/clove'];

const real = (p) => { try { return fs.realpathSync(p); } catch { try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { return p; } } };
const PFILES = new Set(FILES.flatMap((f) => [f, real(f)]));
const PDIRS = DIRS.flatMap((d) => [d, real(d)]);

export function isProtectedPath(abs) {
  for (const c of [abs, real(abs)]) {
    if (PFILES.has(c)) return true;
    if (PDIRS.some((d) => c === d || c.startsWith(`${d}/`))) return true;
  }
  return false;
}
const isAncestor = (abs) => { const a = abs.replace(/\/$/, ''); return [...PFILES, ...PDIRS].some((p) => p.startsWith(`${a}/`)); };
const inRoot = (abs) => { const r = real(ROOT), a = real(abs); return a === r || a.startsWith(`${r}/`) || abs === ROOT || abs.startsWith(`${ROOT}/`); };

const expand = (w, cwd) => {
  let s = w.replace(/\$\{HOME\}|\$HOME/g, HOME);
  if (s === '~' || s.startsWith('~/')) s = HOME + s.slice(1);
  return path.isAbsolute(s) ? path.normalize(s) : path.resolve(cwd, s);
};
const globRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);

// ---- shell scanning ---------------------------------------------------------------------------
// Heredoc bodies are cut out first (they are data, or interpreter input, never shell commands).
export function splitHeredocs(cmd) {
  const lines = cmd.split('\n');
  const out = []; const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const m = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))/);
    if (m) {
      const delim = m[1] ?? m[2] ?? m[3];
      let body = ''; i++;
      while (i < lines.length && lines[i].trim() !== delim) { body += `${lines[i]}\n`; i++; }
      bodies.push(body);
    }
  }
  return { code: out.join('\n'), bodies };
}

// Segments split on ; & | newline. Quotes stripped. $(...) and `...` bodies go to `inner` for recursive analysis.
export function scan(s) {
  const segs = [];
  let cur = { words: [], redirects: [], inner: [] };
  let w = null, q = null, redirNext = false;
  const push = () => { if (w !== null) { (redirNext ? cur.redirects : cur.words).push(w); redirNext = false; w = null; } };
  const end = () => { push(); if (cur.words.length || cur.redirects.length || cur.inner.length) segs.push(cur); cur = { words: [], redirects: [], inner: [] }; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === '\\' && i + 1 < s.length) w += s[++i];
      else if (q === '"' && c === '$' && s[i + 1] === '(') { const j = matchParen(s, i + 2); cur.inner.push(s.slice(i + 2, j - 1)); w += s.slice(i, j); i = j - 1; }
      else w += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; if (w === null) w = ''; continue; }
    if (c === '\\' && i + 1 < s.length) { if (w === null) w = ''; w += s[++i]; continue; }
    if (c === '$' && s[i + 1] === '(') { const j = matchParen(s, i + 2); cur.inner.push(s.slice(i + 2, j - 1)); if (w === null) w = ''; w += s.slice(i, j); i = j - 1; continue; }
    if (c === '`') { const j = s.indexOf('`', i + 1); const e = j < 0 ? s.length : j; cur.inner.push(s.slice(i + 1, e)); if (w === null) w = ''; w += s.slice(i, e + 1); i = e; continue; }
    if (c === '>') {
      if (/^\d+$/.test(w ?? '')) w = null; else push();
      if (s[i + 1] === '>' || s[i + 1] === '|') i++;
      if (s[i + 1] === '&') { i++; while (/[\d-]/.test(s[i + 1] ?? '')) i++; continue; }
      redirNext = true; continue;
    }
    if (c === '<') { push(); if (s[i + 1] === '<') i++; continue; }
    if (c === '&' && s[i + 1] === '>') { push(); i++; if (s[i + 1] === '>') i++; redirNext = true; continue; }
    if (c === ';' || c === '|' || c === '\n' || c === '&') { end(); continue; }
    if (c === '(' || c === ')' || c === '{' || c === '}') { if (w === null || w === '') continue; }
    if (/\s/.test(c)) { push(); continue; }
    if (w === null) w = '';
    w += c;
  }
  end();
  return segs;
}
function matchParen(s, from) { let d = 1, j = from; for (; j < s.length && d; j++) { if (s[j] === '(') d++; else if (s[j] === ')') d--; } return j; }

// ---- analysis ---------------------------------------------------------------------------------
const WRAP = new Set(['sudo', 'env', 'command', 'nohup', 'exec', 'time', 'nice', 'xargs', 'builtin', 'noglob', 'caffeinate']);
const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh'];
const ANY = new Set(['rm', 'rmdir', 'unlink', 'trash', 'shred', 'touch', 'truncate', 'chmod', 'chown', 'chflags', 'xattr', 'tee', 'patch', 'ed', 'ex', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'sponge', 'mv']);
const DEST_LAST = new Set(['cp', 'install', 'rsync', 'ln', 'scp']);
const INTERP = /^(python[\d.]*|node|bun|deno|ruby|perl|php|osascript|lua|awk|gawk)$/;
const WRITEY = /(open\([^)]*['"][wax+]|writeFile|appendFile|writeSync|createWriteStream|unlink|rmSync|rename|copyFile|\.write\(|write_text|write_bytes|os\.(remove|rename|replace|unlink|chmod|system)|shutil|subprocess|spawn|exec|system\(|\brm\b|\bmv\b|\btouch\b|\bcp\b|\btee\b|\bchmod\b|\bln\b|truncate|>\s*['"]?[~$/\w.]|launchctl|do shell script|File\.(write|open|delete)|utimes|chmodSync|symlink)/;
const GIT_REWRITE = new Set(['checkout', 'restore', 'apply', 'stash', 'reset', 'clean', 'rm', 'mv', 'merge', 'rebase', 'pull', 'am', 'cherry-pick', 'revert', 'switch', 'update-index']);
const LC_VERBS = new Set(['bootstrap', 'bootout', 'load', 'unload', 'disable', 'enable', 'kickstart', 'remove', 'kill', 'stop', 'start']);
const CONTROL_VERBS = new Set(['pause', 'resume', 'restart']);
const hit = (why, what) => ({ why, what });

function analyze(cmd, cwd, taint, depth = 0) {
  if (depth > 4) return null;
  const { code, bodies } = splitHeredocs(cmd);
  const bodyText = bodies.join('\n');
  let dir = cwd;
  const mentions = (word) => {
    if (!word) return false;
    const vars = word.match(/\$\{?\w+\}?/g) || [];
    if (vars.some((v) => taint.has(v.replace(/[${}]/g, '')))) return true;
    if (NAMES.some((n) => word.includes(n))) return true;
    const abs = expand(word, dir);
    if (isProtectedPath(abs)) return true;
    if (/[*?[]/.test(word)) {
      const re = globRe(abs);
      if ([...PFILES].some((p) => re.test(p))) return true;
    }
    return false;
  };
  let sawInterpreter = false;
  for (const seg of scan(code)) {
    for (const sub of seg.inner) { const r = analyze(sub, dir, taint, depth + 1); if (r) return r; }
    const words = [...seg.words];
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) { // VAR=value taints VAR when the value names a protected thing
      const [k, ...v] = words.shift().split('=');
      if (mentions(v.join('='))) taint.add(k);
    }
    for (const r of seg.redirects) {
      if (/^\/dev\/(null|stdout|stderr|tty)$/.test(r)) continue;
      if (mentions(r)) return hit('redirect into', r);
    }
    while (words.length && WRAP.has(path.basename(words[0]))) words.shift();
    if (!words.length) continue;
    // The control command, setup, uninstall and the local-mode wrapper change the lifecycle by design.
    // `clove status`, `attach` and `logs` are fine; the rest is the owner's to run. Also catches `zsh bin/clove pause`.
    const prog = SHELLS.includes(path.basename(words[0])) ? words.slice(1).find((a) => !a.startsWith('-')) : words[0];
    if (prog) {
      const abs = real(expand(prog, dir));
      const isControl = abs === real(CONTROL) || prog === 'clove';
      const verb = words.find((a) => CONTROL_VERBS.has(a));
      if (isControl && verb) return hit('running', `clove ${verb}`);
      if (INSTALLERS.some((f) => abs === real(f))) return hit('running', path.basename(abs));
    }
    const name = path.basename(words[0]);
    const args = words.slice(1);
    const argHit = args.find((a) => (a.startsWith('-') ? /^[\w-]+=/.test(a) && mentions(a.replace(/^[\w-]+=/, '')) : mentions(a)));
    if (name === 'cd' || name === 'pushd') { if (args[0]) dir = expand(args[0], dir); continue; }
    if (SHELLS.includes(name)) {
      const ci = args.findIndex((a) => /^-\w*c\w*$/.test(a));
      if (ci >= 0 && args[ci + 1]) { const r = analyze(args[ci + 1], dir, taint, depth + 1); if (r) return r; }
      else if (bodyText) { const r = analyze(bodyText, dir, taint, depth + 1); if (r) return r; }
      continue;
    }
    if (name === 'eval') { const r = analyze(args.join(' '), dir, taint, depth + 1); if (r) return r; continue; }
    if (ANY.has(name)) {
      if (['rm', 'mv', 'rmdir', 'unlink', 'trash', 'shred'].includes(name)) {
        const anc = args.find((a) => !a.startsWith('-') && isAncestor(expand(a, dir)));
        if (anc) return hit(`${name} would remove a directory that contains protected files:`, anc);
      }
      if (argHit) return hit(`${name} on`, argHit);
      continue;
    }
    if (DEST_LAST.has(name)) {
      const plain = args.filter((a) => !a.startsWith('-'));
      const ti = args.indexOf('-t');
      const t = ti >= 0 ? args[ti + 1] : plain[plain.length - 1];
      if (t && mentions(t)) return hit(`${name} onto`, t);
      continue;
    }
    if (name === 'dd') { const of = args.find((a) => a.startsWith('of=')); if (of && mentions(of.slice(3))) return hit('dd onto', of.slice(3)); continue; }
    if ((name === 'sed' || name === 'perl' || name === 'ruby') && args.some((a) => /^-\w*i/.test(a) || a.startsWith('--in-place'))) {
      if (argHit) return hit(`${name} -i on`, argHit);
    }
    if (name === 'find' && args.some((a) => ['-delete', '-exec', '-execdir', '-ok'].includes(a)) && argHit) return hit('find -delete/-exec on', argHit);
    if ((name === 'curl' && args.some((a) => a === '--output' || (/^-\w*[oO]/.test(a) && !a.startsWith('--')))) || (name === 'wget' && args.some((a) => /^-\w*O/.test(a)))) {
      if (argHit) return hit(`${name} output to`, argHit);
    }
    if (name === 'git') {
      let i = 0, repo = dir;
      while (i < args.length && args[i].startsWith('-')) { if (args[i] === '-C') { repo = expand(args[i + 1] ?? '.', dir); i += 2; } else i++; }
      const sub = args[i];
      if (GIT_REWRITE.has(sub) && (inRoot(repo) || args.some((a) => !a.startsWith('-') && mentions(a)))) return hit(`git ${sub} could rewrite`, 'files in the clove repo');
      continue;
    }
    if (name === 'launchctl') {
      const verb = args.find((a) => LC_VERBS.has(a));
      if (verb && args.some((a) => LABELS.some((l) => a.includes(l)) || mentions(a))) return hit(`launchctl ${verb} on`, 'a clove LaunchAgent');
      continue;
    }
    if (name === 'tmux') {
      const sub = args.find((a) => !a.startsWith('-'));
      if (sub === 'kill-server') return hit('tmux', 'kill-server');
      if (sub === 'kill-session' || sub === 'rename-session') {
        const ti = args.findIndex((a) => a === '-t' || /^-t./.test(a));
        const target = ti < 0 ? null : (args[ti] === '-t' ? args[ti + 1] : args[ti].slice(2));
        if (target == null || target.replace(/^=/, '').split(':')[0] === SESSION) return hit(`tmux ${sub} on`, `the ${SESSION} session`);
      }
      continue;
    }
    if (INTERP.test(name)) {
      sawInterpreter = true;
      const text = `${args.join(' ')}\n${bodyText}`;
      if ((NAMES.some((n) => text.includes(n)) || args.some(mentions)) && WRITEY.test(text)) return hit(`${name} script that writes to`, 'a protected path');
    }
  }
  if (!sawInterpreter && bodies.length && /\b(python[\d.]*|node|bun|deno|ruby|perl|osascript|php)\b/.test(code)) {
    if (NAMES.some((n) => bodyText.includes(n)) && WRITEY.test(bodyText)) return hit('interpreter script (heredoc) that writes to', 'a protected path');
  }
  return null;
}

export const checkBash = (command, cwd = process.cwd()) => analyze(String(command), cwd, new Set());

export function checkPath(p, cwd = process.cwd()) {
  if (typeof p !== 'string' || !p) return hit('cannot tell which file this edits:', String(p));
  const abs = expand(p, cwd);
  return isProtectedPath(abs) ? hit('editing', abs) : null;
}

/** input: JSON string or object. Returns { block: string|null }. Fails closed on unparseable input. */
export function decide(input) {
  let j;
  try { j = typeof input === 'string' ? JSON.parse(input) : input; } catch { return { block: 'Blocked by the clove guard: unparseable hook input. Ask the owner.' }; }
  if (!j || typeof j !== 'object') return { block: 'Blocked by the clove guard: unparseable hook input. Ask the owner.' };
  const tool = j.tool_name; const ti = j.tool_input ?? {};
  const cwd = typeof j.cwd === 'string' && j.cwd ? j.cwd : process.cwd();
  let h, shown;
  if (tool === 'Bash') {
    if (typeof ti.command !== 'string') return { block: 'Blocked by the clove guard: Bash call without a readable command.' };
    h = checkBash(ti.command, cwd); shown = ti.command;
  } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const p = ti.file_path ?? ti.notebook_path;
    h = checkPath(p, cwd); shown = `edit ${p} yourself`;
  } else return { block: null };
  if (!h) return { block: null };
  return { block: `Blocked by the clove guard: ${h.why} ${h.what}. This session cannot change its own launcher, watchdog, pause file, briefing, settings, state or LaunchAgents. Do not retry or work around it. Tell the owner in one line and ask them to do it. For the owner to run in their own terminal: ${shown.trim().slice(0, 400)}` };
}

const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    let d;
    try { d = decide(buf); } catch (e) { d = { block: `Blocked by the clove guard: guard error (${e.message}).` }; }
    if (d.block) { process.stderr.write(`${d.block}\n`); process.exit(2); }
    process.exit(0);
  });
}
