const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { eachLine, fromAgy } = require('./activity');

const AGY_BIN = process.env.AGY_BIN || 'agy';
const AGY_ROOT = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const CONV_DIR = path.join(AGY_ROOT, 'conversations');
const CALL_TIMEOUT_MS = Number(process.env.MEET_TIMEOUT_MS || 10 * 60 * 1000);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const READ_COMMANDS = 'Get-ChildItem|gci|ls|dir|Select-String|sls|rg|Get-Content|cat|type|findstr';
const READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: ['read_file(*)', `command(regex:^(${READ_COMMANDS})( [^;|&<>\`$(){}]*)?$)`],
    deny: ['write_file(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)'],
  },
});

const PROMPT_HINT = [
  '【agy 限制】你只能用 read_file 讀檔，執行指令只允許單獨一個 Get-ChildItem、Select-String、rg、Get-Content、findstr，',
  '不能用管線 |、分號 ;、重導向 >、$() 等串接；其他指令會被系統擋下並讓你這一輪直接結束、沒有回答。',
  '例：Get-ChildItem -Recurse -File、Select-String -Path src\\*.js -Pattern members、rg -n members。',
].join('');

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    throw new Error('帶入 agy 對話需要 Node.js 22.5 以上（內建 node:sqlite）');
  }
}

function available() {
  return spawnSync(AGY_BIN, ['--help'], { windowsHide: true, timeout: 10000 }).status !== null && fs.existsSync(CONV_DIR);
}

/**
 * @param {Buffer} buf
 */
function workspaceFromBlob(buf) {
  const marker = Buffer.from('file:///');
  const idx = buf.indexOf(marker);
  if (idx < 1) return null;
  const len = buf[idx - 1];
  const uri = buf.subarray(idx, idx + len).toString('utf8');
  if (!uri.startsWith('file:///')) return null;
  return decodeURIComponent(uri.slice('file:///'.length)).replace(/\//g, path.sep);
}

/**
 * @param {string} file
 */
function readWorkspace(file) {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('select data from trajectory_metadata_blob').get();
    return row ? workspaceFromBlob(Buffer.from(row.data)) : null;
  } finally {
    db.close();
  }
}

let titleCache = { key: '', titles: {} };
const workspaceCache = new Map();

/**
 * 讀 agy 對話標題；對話檔清單沒變就用上次的結果，避免每次都跑 agy conversations list
 * @param {string} key
 */
function cachedTitles(key) {
  if (titleCache.key !== key) titleCache = { key, titles: readTitles() };
  return titleCache.titles;
}

function readTitles() {
  const r = spawnSync(AGY_BIN, ['conversations', 'list'], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
  const titles = {};
  for (const line of String(r.stdout || '').split('\n')) {
    const m = line.match(/^([0-9a-f-]{36})\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/i);
    if (m) titles[m[1]] = m[2].trim();
  }
  return titles;
}

/**
 * @param {Set<string>} hideIds
 * @param {number} maxSessions
 */
function listProjects(hideIds = new Set(), maxSessions = 15) {
  if (!fs.existsSync(CONV_DIR)) return [];
  try { loadSqlite(); } catch { return []; }
  const dbs = fs.readdirSync(CONV_DIR).filter((f) => f.endsWith('.db')).map((f) => ({ f, st: fs.statSync(path.join(CONV_DIR, f)) }));
  const titles = cachedTitles(dbs.map(({ f, st }) => `${f}:${st.mtimeMs}`).sort().join('|'));
  const groups = new Map();
  for (const { f, st } of dbs) {
    const id = f.slice(0, -3);
    if (!UUID_RE.test(id) || hideIds.has(id)) continue;
    const full = path.join(CONV_DIR, f);
    let cwd = workspaceCache.get(id);
    if (cwd === undefined) {
      try { cwd = readWorkspace(full); } catch { cwd = null; }
      workspaceCache.set(id, cwd);
    }
    if (!cwd || !fs.existsSync(cwd)) continue;
    const key = cwd.toLowerCase();
    if (!groups.has(key)) groups.set(key, { cwd, sessions: [] });
    groups.get(key).sessions.push({ id, title: (titles[id] || '(無標題)').slice(0, 80), mtime: st.mtimeMs, size: st.size });
  }
  return [...groups.values()].map((g) => {
    g.sessions.sort((a, b) => b.mtime - a.mtime);
    return {
      engine: 'agy', slug: 'agy:' + g.cwd, cwd: g.cwd, name: path.basename(g.cwd),
      mtime: g.sessions[0].mtime, sessions: g.sessions.slice(0, maxSessions),
    };
  });
}

/**
 * @param {string} sourceId
 */
function forkConversation(sourceId) {
  if (!UUID_RE.test(sourceId)) throw new Error('agy 對話 id 格式不對');
  const src = path.join(CONV_DIR, sourceId + '.db');
  if (!fs.existsSync(src)) throw new Error(`找不到 agy 對話 ${sourceId}`);
  const { DatabaseSync } = loadSqlite();
  const newId = crypto.randomUUID();
  const dest = path.join(CONV_DIR, newId + '.db');
  const from = new DatabaseSync(src, { readOnly: true });
  try {
    from.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  } finally {
    from.close();
  }
  const to = new DatabaseSync(dest);
  try {
    to.prepare('update trajectory_meta set cascade_id = ?').run(newId);
  } finally {
    to.close();
  }
  return newId;
}

/**
 * @param {string} id
 */
function deleteConversation(id) {
  if (!UUID_RE.test(id)) return false;
  spawnSync(AGY_BIN, ['conversations', 'clean', '-y', id], { windowsHide: true, timeout: 20000 });
  const leftovers = [
    path.join(CONV_DIR, id + '.db'), path.join(CONV_DIR, id + '.db-wal'), path.join(CONV_DIR, id + '.db-shm'),
    path.join(AGY_ROOT, 'presence', id + '.lock'), path.join(AGY_ROOT, 'brain', id),
  ];
  const sweep = () => leftovers.forEach((p) => fs.rmSync(p, { recursive: true, force: true }));
  sweep();
  setTimeout(sweep, 5000).unref();
  return true;
}

/**
 * @param {number} pid
 */
function lowerPriority(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    return;
  }
}

/**
 * @param {object} opt
 * @param {string} opt.cwd
 * @param {string} opt.prompt
 * @param {string|null} opt.resumeId
 * @param {string|null} opt.forkFrom
 * @param {string} [opt.model]
 * @param {(child: import('child_process').ChildProcess) => void} [opt.onSpawn]
 * @param {(text: string) => void} [opt.onActivity] 每換一個動作（讀檔、執行指令、寫回答）就呼叫一次
 */
function runAgy({ cwd, prompt, resumeId, forkFrom, model, addDirs = [], onSpawn, onActivity }) {
  return new Promise((resolve, reject) => {
    let convId = resumeId;
    let created = null;
    try {
      if (!convId && forkFrom) {
        convId = forkConversation(forkFrom);
        created = convId;
      }
    } catch (e) {
      reject(e);
      return;
    }
    const args = ['--output-format', 'stream-json', '--settings', READ_ONLY_SETTINGS];
    if (convId) args.push('--conversation', convId);
    if (model) args.push('--model', model);
    for (const d of addDirs) args.push('--add-dir', d);
    args.push('-p', prompt);

    const fail = (msg) => reject(Object.assign(new Error(msg), { sessionId: created }));
    let child;
    try {
      child = spawn(AGY_BIN, args, { cwd, windowsHide: true, env: process.env });
    } catch (e) {
      fail(e.message);
      return;
    }
    lowerPriority(child.pid);
    if (onSpawn) onSpawn(child);
    let json = null;
    let lastCall = null;
    let tail = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), CALL_TIMEOUT_MS);
    eachLine(child.stdout, (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { tail = (tail + '\n' + line).slice(-2000); return; }
      if (ev.event === 'result') json = ev.result || {};
      const u = ev.step_update?.usage;
      if (u) lastCall = (u.input_tokens || 0) + (u.cache_read_tokens || 0);
      const doing = fromAgy(ev);
      if (doing && onActivity) onActivity(doing);
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(e.code === 'ENOENT' ? '找不到 agy 指令，請確認命令列能執行 agy' : e.message);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) return fail('已停止');
      if (!json) return fail((err || tail || `agy 結束碼 ${code}`).trim().slice(0, 500));
      const id = json.conversation_id || convId;
      if (json.status !== 'SUCCESS') {
        return reject(Object.assign(new Error(String(json.response || json.error || json.status).slice(0, 500)), { sessionId: created || id }));
      }
      const text = String(json.response || '').trim();
      if (!text) {
        return reject(Object.assign(new Error('agy 這一輪沒有回答，多半是想執行白名單以外的指令被擋下，可以換個問法再問一次'), { sessionId: created || id }));
      }
      const u = json.usage || {};
      resolve({
        text, sessionId: id,
        usage: { context: (u.input_tokens || 0) + (u.cache_read_tokens || 0), output: (u.output_tokens || 0) + (u.thinking_tokens || 0), cacheRead: u.cache_read_tokens || 0, costUsd: null, lastContext: lastCall, contextWindow: null },
      });
    });
  });
}

module.exports = { runAgy, listProjects, deleteConversation, available, PROMPT_HINT };
