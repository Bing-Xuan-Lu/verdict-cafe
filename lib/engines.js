const { spawnSync } = require('child_process');

const KNOWN = [
  { id: 'claude', label: 'Claude Code', bin: process.env.CLAUDE_BIN || 'claude', supported: true },
  { id: 'agy', label: 'agy', bin: process.env.AGY_BIN || 'agy', supported: true },
  { id: 'codex', label: 'Codex', bin: process.env.CODEX_BIN || 'codex', supported: true },
];

let cache = null;

/**
 * @param {string} bin
 */
function findBin(bin) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, [bin], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) return null;
  return String(r.stdout).split(/\r?\n/).find(Boolean) || null;
}

/**
 * @param {boolean} [refresh]
 */
function detectEngines(refresh = false) {
  if (cache && !refresh) return cache;
  cache = KNOWN.map((e) => {
    const path = findBin(e.bin);
    return { id: e.id, label: e.label, supported: e.supported, installed: Boolean(path), path };
  });
  return cache;
}

/**
 * @param {string} id
 */
function isUsable(id) {
  return detectEngines().some((e) => e.id === id && e.installed && e.supported);
}

/**
 * @param {string} id
 */
function binPath(id) {
  return detectEngines().find((e) => e.id === id)?.path || null;
}

module.exports = { detectEngines, isUsable, binPath };
