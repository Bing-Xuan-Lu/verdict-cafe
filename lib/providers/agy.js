const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { needsShell, runTurn } = require('../infra/proc');
const { removeTree } = require('../infra/remove');
const { fromAgy } = require('../ai/activity');
const { UUID_RE, MEETING_PROMPT_TOKENS, createCli, turnError } = require('./shared');
const quota = require('../ai/quota');

const AGY_ROOT = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const CONV_DIR = path.join(AGY_ROOT, 'conversations');
const BYTES_PER_TOKEN = 3.7;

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

const cli = createCli({
  command: process.env.AGY_BIN || 'agy',
  authArgs: ['models'],
  loginHint: '在命令列直接執行 agy（不帶參數）登入',
  loggedOut: (r) => /sign in/i.test(r.stdout + r.stderr),
  accountBlocked: (r) => /not eligible|verify your account/i.test(r.stdout + r.stderr),
  blockedHint: '在命令列執行 agy models，照它給的網址到瀏覽器驗證帳號（或改用其他 Google 帳號登入）',
});

/** 查剩餘額度不會呼叫模型；查不到就留著上次的 */
async function refreshQuota() {
  try {
    quota.set('agy', quota.fromAgy(JSON.parse(await cli.text(['usage', '--output-format', 'json']))));
  } catch {
    return;
  }
}

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch {
    throw new Error('帶入 agy 對話需要 Node.js 22.5 以上（內建 node:sqlite）');
  }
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
  const r = spawnSync(cli.bin(), ['conversations', 'list'], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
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
  spawnSync(cli.bin(), ['conversations', 'clean', '-y', id], { windowsHide: true, timeout: 20000 });
  const leftovers = [
    path.join(CONV_DIR, id + '.db'), path.join(CONV_DIR, id + '.db-wal'), path.join(CONV_DIR, id + '.db-shm'),
    path.join(AGY_ROOT, 'presence', id + '.lock'), path.join(AGY_ROOT, 'brain', id),
  ];
  const sweep = () => leftovers.forEach((p) => removeTree(p));
  sweep();
  setTimeout(sweep, 5000).unref();
  return true;
}

/**
 * 這次發言的用量。最後 result 給的是整段對話的累計，直接用會把前幾次重複算進來，所以加總這次每一步的；
 * output_tokens 已經包含 thinking_tokens，不能再加一次
 * @param {object[]} steps 這次每一步 step_update 的 usage
 */
function usageOf(steps) {
  const sum = (k) => steps.reduce((total, u) => total + (u[k] || 0), 0);
  const last = steps.at(-1);
  return {
    context: sum('input_tokens') + sum('cache_read_tokens'),
    output: sum('output_tokens'),
    cacheRead: sum('cache_read_tokens'),
    costUsd: null,
    lastContext: last ? (last.input_tokens || 0) + (last.cache_read_tokens || 0) : null,
    contextWindow: null,
  };
}

/** @type {import('./index').Provider['run']} */
async function run({ cwd, prompt, resumeId, forkFrom, model, addDirs = [], onSpawn, onActivity }) {
  // 權限設定是命令列上的一段 JSON，經過 cmd.exe 時裡面的引號和 & 會被拆壞
  if (needsShell(cli.bin())) throw new Error('agy 要用 agy.exe 才能開會，現在找到的是 .cmd／.bat；請用環境變數 AGY_BIN 指定 agy.exe 的路徑');
  const created = !resumeId && forkFrom ? forkConversation(forkFrom) : null;
  const convId = resumeId || created;
  const args = ['--output-format', 'stream-json', '--input-format', 'stream-json', '--settings', READ_ONLY_SETTINGS];
  if (convId) args.push('--conversation', convId);
  if (model) args.push('--model', model);
  for (const d of addDirs) args.push('--add-dir', d);
  // 提問走標準輸入：Windows 整行指令最多約 3.2 萬字元，長會議放在參數裡會開不起來
  const input = `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;

  let json = null;
  const steps = new Map();
  let tail = '';
  let end;
  try {
    end = await runTurn({
      name: 'agy', bin: cli.bin(), args, cwd, input, onSpawn,
      onLine: (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { tail = (tail + '\n' + line).slice(-2000); return; }
        if (ev.event === 'result') json = ev.result || {};
        const step = ev.step_update;
        if (step?.usage) steps.set(step.step_index, step.usage);
        const doing = fromAgy(ev);
        if (doing) onActivity?.(doing);
      },
    });
  } catch (e) {
    throw turnError(e.message, created);
  }
  if (end.stopReason || !json) throw turnError(end.stopReason || end.stderr || tail || `agy 結束碼 ${end.code}`, created);
  refreshQuota();
  const id = json.conversation_id || convId;
  if (json.status !== 'SUCCESS') throw turnError(json.response || json.error || json.status, created || id);
  const text = String(json.response || '').trim();
  if (!text) throw Object.assign(turnError('agy 這一輪沒有回答，多半是想執行白名單以外的指令被擋下，可以換個問法再問一次', created || id), { noAnswer: true });
  return { text, sessionId: id, usage: usageOf([...steps.values()]) };
}

/**
 * @param {string} id
 */
function findSessionFile(id) {
  const file = path.join(CONV_DIR, `${id}.db`);
  return UUID_RE.test(String(id)) && fs.existsSync(file) ? file : null;
}

/**
 * @param {string} id
 */
function estimateSession(id) {
  const file = findSessionFile(id);
  if (!file) throw new Error('找不到這場 agy 對話');
  const tokens = Math.round(fs.statSync(file).size / BYTES_PER_TOKEN);
  return { history: tokens, perTurn: tokens + MEETING_PROMPT_TOKENS, method: '依對話檔大小粗估' };
}

module.exports = {
  id: 'agy',
  label: 'agy',
  productName: 'agy',
  toolRule: `- 會議中只能讀程式碼來回答，不能改檔；需要改的寫成待辦。\n- ${PROMPT_HINT}`,
  maxTranscript: 120000,
  async detect() {
    const state = await cli.detect();
    if (state.runnable && state.loggedIn) refreshQuota();
    return state;
  },
  async listModels() {
    const out = cli.authOutput() || (await cli.text(['models'])) || '';
    const rows = out.split(/\r?\n/).map((l) => l.trim().split('\t'))
      .filter(([id]) => id && /^[\w.:/-]+$/.test(id) && !/^(fetching|available|error|models?:?)$/i.test(id));
    const options = [...new Map(rows.map(([id, name]) => [id, { value: id, label: (name || id).trim() }])).values()];
    const recommended = options.find((o) => /-medium$/i.test(o.value))?.value || '';
    const strong = recommended.replace(/-medium$/i, '-high');
    return {
      defaultLabel: '預設（agy 自己的設定）',
      options, recommended, strong: options.some((o) => o.value === strong) ? strong : '',
      source: options.length ? 'agy models' : 'agy models 讀不到清單，只能用預設',
    };
  },
  listProjects: (hideIds) => listProjects(hideIds),
  run,
  usageOf,
  deleteSession: deleteConversation,
  findSessionFile,
  estimateSession,
  sourceCostTotal: () => 0,
  mcp: { supported: false, listFor: () => [], argsFor: () => [] },
};
