const fs = require('fs');
const { spawnBin, killTree } = require('./engines');
const { eachLine, fromCodex } = require('./activity');
const os = require('os');
const path = require('path');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const CALL_TIMEOUT_MS = Number(process.env.MEET_TIMEOUT_MS || 10 * 60 * 1000);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INJECTED_RE = /^\s*(# AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>|<user_instructions>|<external_codex_apps_open_page>)/;
const MAX_FILES = 300;

const READ_ONLY_ARGS = ['--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config'];
const WINDOWS_SANDBOX_ARGS = process.platform === 'win32' ? ['-c', 'windows.sandbox=unelevated'] : [];

/**
 * @param {string} dir
 * @param {string[]} out
 */
function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/^rollout-.*\.jsonl$/.test(e.name)) out.push(full);
  }
  return out;
}

/**
 * @param {string} file
 * @param {number} bytes
 */
function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(bytes, fs.fstatSync(fd).size));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {any} content
 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((p) => ['input_text', 'text'].includes(p?.type)).map((p) => p.text || '').join('\n');
}

/**
 * @param {string} file
 */
function readMeta(file) {
  let meta = null;
  let title = '';
  for (const line of readHead(file, 256 * 1024).split('\n')) {
    if (!line.startsWith('{')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const p = rec.payload || {};
    if (rec.type === 'session_meta' && !meta) meta = p;
    if (!title && rec.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const t = textOf(p.content).trim();
      if (t && !INJECTED_RE.test(t)) title = t;
    }
    if (meta && title) break;
  }
  return { meta, title };
}

/**
 * @param {Set<string>} hideIds
 * @param {number} maxSessions
 */
function listProjects(hideIds = new Set(), maxSessions = 15) {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  const files = walk(SESSIONS_DIR, [])
    .map((f) => ({ f, mtime: fs.statSync(f).mtimeMs, size: fs.statSync(f).size }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_FILES);
  const groups = new Map();
  for (const { f, mtime, size } of files) {
    let info;
    try { info = readMeta(f); } catch { continue; }
    const { meta, title } = info;
    if (!meta || !meta.id || !meta.cwd || hideIds.has(meta.id)) continue;
    if (meta.source?.subagent?.other === 'guardian') continue;
    if (!fs.existsSync(meta.cwd)) continue;
    const key = meta.cwd.toLowerCase();
    if (!groups.has(key)) groups.set(key, { cwd: meta.cwd, sessions: [] });
    const g = groups.get(key);
    if (g.sessions.length < maxSessions) {
      g.sessions.push({ id: meta.id, title: (title || '(無標題)').replace(/\s+/g, ' ').slice(0, 80), mtime, size });
    }
  }
  return [...groups.values()].map((g) => ({
    engine: 'codex', slug: 'codex:' + g.cwd, cwd: g.cwd, name: path.basename(g.cwd),
    mtime: g.sessions[0].mtime, sessions: g.sessions,
  }));
}

/**
 * @param {string} id
 */
function deleteSession(id) {
  if (!UUID_RE.test(id) || !fs.existsSync(SESSIONS_DIR)) return false;
  let removed = false;
  for (const f of walk(SESSIONS_DIR, [])) {
    if (f.endsWith(`${id}.jsonl`)) {
      fs.rmSync(f, { force: true });
      removed = true;
    }
  }
  return removed;
}

/**
 * 找這場 Codex 對話的 rollout 檔，先找今天和昨天的資料夾，找不到才整個掃
 * @param {string} id
 */
function rolloutFile(id) {
  const suffix = `${id}.jsonl`;
  const pad = (n) => String(n).padStart(2, '0');
  for (const back of [0, 1]) {
    const d = new Date(Date.now() - back * 86400000);
    const dir = path.join(SESSIONS_DIR, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    const hit = names.find((n) => n.startsWith('rollout-') && n.endsWith(suffix));
    if (hit) return path.join(dir, hit);
  }
  return walk(SESSIONS_DIR, []).find((f) => f.endsWith(suffix)) || null;
}

/**
 * codex exec 的 turn.completed 給的是整個對話的累計用量，所以改從 rollout 把這次執行期間每次模型呼叫的 last_token_usage 加總；lastContext 是最後一次呼叫的輸入量
 * @param {string} id
 * @param {number} sinceMs
 */
function usageSince(id, sinceMs) {
  const file = id && rolloutFile(id);
  if (!file) return null;
  const usage = { context: 0, output: 0, cacheRead: 0, costUsd: null, lastContext: null, contextWindow: null };
  let calls = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"token_count"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const t = rec.payload?.info?.last_token_usage;
    if (!t || Date.parse(rec.timestamp) < sinceMs) continue;
    usage.lastContext = t.input_tokens || 0;
    usage.contextWindow = rec.payload.info.model_context_window || usage.contextWindow;
    usage.context += t.input_tokens || 0;
    usage.output += (t.output_tokens || 0) + (t.reasoning_output_tokens || 0);
    usage.cacheRead += t.cached_input_tokens || 0;
    calls += 1;
  }
  return calls ? usage : null;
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
 * @param {string} stdout
 */
function parseEvents(stdout) {
  let threadId = null;
  let text = '';
  let error = '';
  const usage = { context: 0, output: 0, cacheRead: 0, costUsd: null };
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id;
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) text = ev.item.text;
    if (ev.type === 'turn.completed' && ev.usage) {
      usage.context += ev.usage.input_tokens || 0;
      usage.output += (ev.usage.output_tokens || 0) + (ev.usage.reasoning_output_tokens || 0);
      usage.cacheRead += ev.usage.cached_input_tokens || 0;
    }
    if (ev.type === 'turn.failed') error = ev.error?.message || JSON.stringify(ev.error || ev);
    if (ev.type === 'error') error = ev.message || JSON.stringify(ev);
  }
  return { threadId, text: text.trim(), error, usage };
}

/**
 * @param {object} opt
 * @param {string} opt.cwd
 * @param {string} opt.prompt
 * @param {string|null} opt.resumeId
 * @param {string|null} opt.forkFrom
 * @param {string} [opt.bin]
 * @param {string} [opt.model]
 * @param {string[]} [opt.addDirs]
 * @param {string[]} [opt.mcpArgs]
 * @param {(child: import('child_process').ChildProcess) => void} [opt.onSpawn]
 * @param {(text: string) => void} [opt.onActivity] 每換一個動作（執行指令、寫回答）就呼叫一次
 */
function runCodex({ cwd, prompt, resumeId, forkFrom, bin, model, addDirs = [], mcpArgs = [], onSpawn, onActivity }) {
  const exe = bin || process.env.CODEX_BIN || 'codex';
  const args = ['exec', ...READ_ONLY_ARGS, ...WINDOWS_SANDBOX_ARGS];
  if (model) args.push('--model', model);
  for (const d of addDirs) args.push('--add-dir', d);
  args.push(...mcpArgs);
  const startedAt = Date.now() - 2000;
  if (resumeId) args.push('resume', resumeId, '-');
  else if (forkFrom) args.push('fork', forkFrom, '-');
  else args.push('-');

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnBin(exe, args, { cwd, windowsHide: true, env: process.env });
    } catch (e) {
      reject(e);
      return;
    }
    lowerPriority(child.pid);
    if (onSpawn) onSpawn(child);
    let out = '';
    let err = '';
    const timer = setTimeout(() => killTree(child), CALL_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    eachLine(child.stdout, (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      const doing = fromCodex(ev);
      if (doing && onActivity) onActivity(doing);
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? '找不到 codex 指令，請確認命令列能執行 codex' : e.message));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const { threadId, text, error, usage } = parseEvents(out);
      const created = resumeId ? null : threadId;
      if (signal) return reject(Object.assign(new Error('已停止'), { sessionId: created }));
      if (error || !text) {
        const msg = error || (err.trim().split('\n').slice(-3).join(' ') || `codex 結束碼 ${code}`);
        return reject(Object.assign(new Error(msg.slice(0, 500)), { sessionId: created }));
      }
      resolve({ text, sessionId: threadId || resumeId, usage: usageSince(threadId || resumeId, startedAt) || usage });
    });
    child.stdin.end(prompt);
  });
}

module.exports = { runCodex, listProjects, deleteSession, parseEvents };
