const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTurn } = require('../infra/proc');
const { removeFile } = require('../infra/remove');
const { fromCodex } = require('../ai/activity');
const { tokensOf, flatten } = require('../ai/usage');
const { UUID_RE, createCli, findFile, eachRecord, toEstimate, turnError } = require('./shared');
const quota = require('../ai/quota');

const SESSIONS_DIR = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
const SYSTEM_OVERHEAD = 10000;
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
      removeFile(f);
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
    if (Date.parse(rec.timestamp) < sinceMs) continue;
    quota.set('codex', quota.fromCodex(rec.payload?.rate_limits));
    const t = rec.payload?.info?.last_token_usage;
    if (!t) continue;
    usage.lastContext = t.input_tokens || 0;
    usage.contextWindow = rec.payload.info.model_context_window || usage.contextWindow;
    usage.context += t.input_tokens || 0;
    usage.output += (t.output_tokens || 0) + (t.reasoning_output_tokens || 0);
    usage.cacheRead += t.cached_input_tokens || 0;
    calls += 1;
  }
  return calls ? usage : null;
}

const cli = createCli({
  command: process.env.CODEX_BIN || 'codex',
  authArgs: ['login', 'status'],
  loginHint: '在命令列執行 codex login',
  loggedOut: (r) => /not logged in/i.test(r.stdout + r.stderr),
});

let mcpServers = [];

/**
 * 讀 Codex 已啟用的 MCP 設定
 */
async function readMcpServers() {
  let list = [];
  try { list = JSON.parse(await cli.text(['mcp', 'list', '--json'])) || []; } catch { list = []; }
  return list.filter((s) => s.enabled && s.transport).map((s) => ({
    name: s.name, def: s, detail: s.transport.url || [s.transport.command, ...(s.transport.args || [])].join(' '),
  }));
}

/**
 * @param {any} v
 */
function toToml(v) {
  if (Array.isArray(v)) return `[${v.map(toToml).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}=${toToml(x)}`).join(',')}}`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v));
}

/**
 * 把一個 MCP 伺服器寫成 -c 設定；exec 的核准方式是 never，不設成自動核准會全部被拒
 * @param {{name: string, def: any}} s
 */
function mcpConfig(s) {
  const isEmptyObject = (v) => typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length;
  const t = Object.fromEntries(Object.entries(s.def.transport).filter(([k, v]) => k !== 'type' && v != null && !isEmptyObject(v)));
  if (s.def.startup_timeout_sec) t.startup_timeout_sec = s.def.startup_timeout_sec;
  if (s.def.tool_timeout_sec) t.tool_timeout_sec = s.def.tool_timeout_sec;
  t.default_tools_approval_mode = 'approve';
  const key = /^[\w-]+$/.test(s.name) ? s.name : JSON.stringify(s.name);
  return `mcp_servers.${key}=${toToml(t)}`;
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

/** @type {import('./index').Provider['run']} */
async function run({ cwd, prompt, resumeId, forkFrom, model, addDirs = [], mcpArgs = [], onSpawn, onActivity }) {
  const args = ['exec', ...READ_ONLY_ARGS, ...WINDOWS_SANDBOX_ARGS];
  if (model) args.push('--model', model);
  for (const d of addDirs) args.push('--add-dir', d);
  args.push(...mcpArgs);
  if (resumeId) args.push('resume', resumeId, '-');
  else if (forkFrom) args.push('fork', forkFrom, '-');
  else args.push('-');

  const startedAt = Date.now() - 2000;
  const lines = [];
  const { code, stopReason, stderr } = await runTurn({
    name: 'codex', bin: cli.bin(), args, cwd, input: prompt, onSpawn,
    onLine: (line) => {
      lines.push(line);
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      const doing = fromCodex(ev);
      if (doing) onActivity?.(doing);
    },
  });
  const { threadId, text, error, usage } = parseEvents(lines.join('\n'));
  const created = resumeId ? null : threadId;
  if (stopReason) throw turnError(stopReason, created);
  if (error || !text) throw turnError(error || stderr.trim().split('\n').slice(-3).join(' ') || `codex 結束碼 ${code}`, created);
  const id = threadId || resumeId;
  return { text, sessionId: id, usage: usageSince(id, startedAt) || usage };
}

/**
 * @param {string} id
 */
function findSessionFile(id) {
  return UUID_RE.test(String(id)) ? findFile(SESSIONS_DIR, (n) => n.startsWith('rollout-') && n.endsWith(`${id}.jsonl`)) : null;
}

/**
 * @param {string} id
 */
function estimateSession(id) {
  const file = findSessionFile(id);
  if (!file) throw new Error('找不到這場 Codex 對話');
  let tokens = 0;
  let measured = null;
  eachRecord(file, (j) => {
    const p = j.payload || {};
    if (j.type === 'compacted') { tokens = tokensOf(p.message || ''); measured = null; }
    if (j.type === 'event_msg' && p.type === 'token_count' && p.info?.last_token_usage) {
      const t = p.info.last_token_usage;
      measured = (t.input_tokens || 0) + (t.output_tokens || 0);
    }
    if (j.type !== 'response_item') return;
    if (p.type === 'message') tokens += tokensOf(flatten(p.content));
    else if (p.type === 'function_call') tokens += tokensOf(p.arguments);
    else if (p.type === 'function_call_output') tokens += tokensOf(typeof p.output === 'string' ? p.output : JSON.stringify(p.output));
  });
  // Codex 回答一次內部會呼叫模型好幾次，實際用量是單次的好幾倍
  return { ...toEstimate({ tokens, measured }, SYSTEM_OVERHEAD), callsPerTurn: [2, 4] };
}

module.exports = {
  id: 'codex',
  label: 'Codex',
  productName: 'Codex',
  toolRule: '- 會議中你在唯讀沙箱裡，只能讀檔和執行不會改東西的指令，不能改檔；需要改的寫成待辦。',
  maxTranscript: Infinity,
  async detect() {
    const state = await cli.detect();
    mcpServers = state.runnable && state.loggedIn ? await readMcpServers() : [];
    return state;
  },
  async listModels() {
    let list = [];
    try {
      list = (JSON.parse(await cli.text(['debug', 'models'])).models || []).filter((m) => m.visibility === 'list').sort((a, b) => a.priority - b.priority);
    } catch {
      list = [];
    }
    return {
      defaultLabel: list.length ? `預設（${list[0].slug}）` : '預設（Codex 內建預設）',
      options: list.map((m) => ({ value: m.slug, label: m.display_name || m.slug })),
      recommended: '', source: list.length ? 'codex debug models' : 'codex debug models 讀取失敗，只能用預設',
    };
  },
  listProjects: (hideIds) => listProjects(hideIds),
  run,
  deleteSession,
  findSessionFile,
  estimateSession,
  sourceCostTotal: () => 0,
  mcp: {
    supported: true,
    listFor: () => mcpServers,
    argsFor: (dir, names) => mcpServers.filter((s) => names?.includes(s.name)).flatMap((s) => ['-c', mcpConfig(s)]),
  },
};
