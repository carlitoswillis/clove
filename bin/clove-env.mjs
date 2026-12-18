// Configuration for the node scripts: the same rules as bin/clove-lib.sh. CLOVE_* keys are read from
// .env (KEY=value, $HOME and ~ expanded, never executed); values already in the environment win.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadEnv(env = process.env) {
  const home = env.HOME || os.homedir();
  const out = {};
  let text = '';
  try { text = fs.readFileSync(env.CLOVE_ENV_FILE || path.join(ROOT, '.env'), 'utf8'); } catch { /* defaults */ }
  for (const line of text.split('\n')) {
    const m = /^\s*(CLOVE_[A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim().replace(/^"(.*)"$/, '$1').replace(/\$\{HOME\}|\$HOME/g, home);
    if (v.startsWith('~/')) v = home + v.slice(1);
    out[m[1]] = v;
  }
  for (const [k, v] of Object.entries(env)) if (k.startsWith('CLOVE_')) out[k] = v;
  return {
    home,
    session: out.CLOVE_SESSION || 'clove',
    labelPrefix: out.CLOVE_LABEL_PREFIX || 'com.example',
    state: out.CLOVE_STATE || path.join(home, '.local/state/clove'),
    pauseFile: out.CLOVE_PAUSE_FILE || path.join(home, '.clove.paused'),
    signature: out.CLOVE_SIGNATURE ?? 'Sent by Claude',
    chatDb: env.IMESSAGE_CHAT_DB || path.join(home, 'Library/Messages/chat.db'),
    channelState: env.IMESSAGE_STATE_DIR || path.join(home, '.claude/channels/imessage'),
    tmux: out.CLOVE_TMUX || 'tmux',
    pgrep: out.CLOVE_PGREP || 'pgrep',
    raw: out,
  };
}

// Handles allowed to reach the session, from the channel plugin's access.json.
export function readAllowFrom(channelState) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(channelState, 'access.json'), 'utf8')).allowFrom;
    return Array.isArray(a) ? a.map(String) : [];
  } catch { return []; }
}
