const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_ALIASES = [
  { value: 'opus', label: 'Opus（最新版）' },
  { value: 'sonnet', label: 'Sonnet（最新版）' },
  { value: 'haiku', label: 'Haiku（最新版）' },
];
const CLAUDE_ADVISORS = [
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'opus', label: 'Opus' },
  { value: 'fable', label: 'Fable' },
];

const KNOWN = [
  {
    id: 'claude', label: 'Claude Code', bin: process.env.CLAUDE_BIN || 'claude', supported: true,
    authArgs: ['auth', 'status'], loginHint: '在命令列執行 claude auth login',
    loggedOut: (r) => { try { return JSON.parse(r.stdout).loggedIn === false; } catch { return /not logged in/i.test(r.stdout + r.stderr); } },
  },
  {
    id: 'agy', label: 'agy', bin: process.env.AGY_BIN || 'agy', supported: true,
    authArgs: ['models'], loginHint: '在命令列直接執行 agy（不帶參數）登入',
    accountBlocked: (r) => /not eligible|verify your account/i.test(r.stdout + r.stderr),
    blockedHint: '在命令列執行 agy models，照它給的網址到瀏覽器驗證帳號（或改用其他 Google 帳號登入）',
    loggedOut: (r) => /sign in/i.test(r.stdout + r.stderr),
  },
  {
    id: 'codex', label: 'Codex', bin: process.env.CODEX_BIN || 'codex', supported: true,
    authArgs: ['login', 'status'], loginHint: '在命令列執行 codex login',
    loggedOut: (r) => /not logged in/i.test(r.stdout + r.stderr),
  },
];

let cache = null;

/**
 * @param {string} bin
 */
function findBin(bin) {
  if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, [bin], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) return null;
  const hits = String(r.stdout).split(/\r?\n/).filter(Boolean);
  if (process.platform !== 'win32') return hits[0] || null;
  return hits.find((p) => /\.exe$/i.test(p)) || hits.find((p) => /\.(cmd|bat)$/i.test(p)) || null;
}

/**
 * 組出實際要交給 spawn 的指令；Windows 的 .cmd/.bat 要經 cmd.exe，路徑與參數需自行加引號
 * @param {string} bin
 * @param {string[]} args
 */
function commandFor(bin, args) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { file: bin, args, shell: false };
  const quote = (s) => (/[\s"&|<>^()]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s);
  return { file: [`"${bin}"`, ...args.map(quote)].join(' '), args: [], shell: true };
}

/**
 * 啟動外部 CLI
 * @param {string} bin
 * @param {string[]} args
 * @param {import('child_process').SpawnOptions} opts
 */
function spawnBin(bin, args, opts) {
  const c = commandFor(bin, args);
  return spawn(c.file, c.args, { ...opts, shell: c.shell });
}

/**
 * 連同底下的子程序一起結束；Windows 的 .cmd 外面包了一層 cmd.exe，只砍外層的話 AI 會繼續跑、繼續花額度
 * @param {import('child_process').ChildProcess} child
 */
function killTree(child) {
  if (process.platform !== 'win32' || !child.pid) {
    child.kill();
    return;
  }
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
}

/**
 * 非同步執行 CLI，收齊輸出後回傳；逾時會砍掉程序
 * @param {string} bin
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{error: any, status: number|null, stdout: string, stderr: string}>}
 */
function runAsync(bin, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnBin(bin, args, { windowsHide: true });
    } catch (error) {
      resolve({ error, status: null, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let error = null;
    const timer = setTimeout(() => { error = { code: 'ETIMEDOUT' }; child.kill(); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { error = e; });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ error, status, stdout, stderr });
    });
  });
}

/**
 * 實際跑一次查登入狀態的指令，分出「跑不起來」與「沒登入」
 * @param {typeof KNOWN[number]} engine
 * @param {string} bin
 */
async function checkReady(engine, bin) {
  const cmdText = `${path.basename(bin)} ${engine.authArgs.join(' ')}`;
  const r = await runAsync(bin, engine.authArgs);
  if (r.error) {
    const why = r.error.code === 'ETIMEDOUT' ? `執行 ${cmdText} 超過 30 秒沒回應` : `無法執行（${r.error.code || r.error.message}）`;
    return { runnable: false, loggedIn: false, error: why };
  }
  const res = { status: r.status, stdout: r.stdout, stderr: r.stderr };
  const out = (res.stderr.trim() || res.stdout.trim()).slice(0, 200);
  if (engine.accountBlocked?.(res)) {
    return { runnable: true, loggedIn: false, authLabel: '帳號未通過驗證', error: `已登入，但帳號還沒通過資格驗證，請${engine.blockedHint}後重新啟動會議室（${cmdText} 回：${(out.split('\n').find((l) => /error/i.test(l)) || out.split('\n')[0]).trim()}）` };
  }
  if (engine.loggedOut(res)) {
    return { runnable: true, loggedIn: false, authLabel: '沒登入', error: `沒登入，請${engine.loginHint}後重新啟動會議室（${cmdText} 回：${out}）` };
  }
  if (r.status !== 0) {
    return { runnable: false, loggedIn: false, error: `執行 ${cmdText} 失敗（結束碼 ${r.status}）：${out}` };
  }
  return { runnable: true, loggedIn: true, error: null, authOutput: r.stdout };
}

/**
 * 執行 CLI 並回傳 stdout；失敗回 null
 * @param {string} bin
 * @param {string[]} args
 */
async function runText(bin, args) {
  const r = await runAsync(bin, args);
  return r.error || r.status !== 0 ? null : r.stdout;
}

/**
 * Claude Code 不指定 --model 時採用的設定值；讀不到代表用帳號預設
 */
function claudeConfiguredModel() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).model || null;
  } catch {
    return null;
  }
}

/**
 * 從各家 CLI 讀出目前可選的模型，CLI 更新後清單會跟著變
 * @param {string} id
 * @param {string} bin
 * @param {string} [authOutput]
 */
async function listModels(id, bin, authOutput) {
  if (id === 'claude') {
    const configured = claudeConfiguredModel();
    return {
      defaultLabel: configured ? `預設（Claude Code 設定：${configured}）` : '預設（帳號預設模型）',
      options: CLAUDE_ALIASES, advisors: CLAUDE_ADVISORS, recommended: 'sonnet', source: 'Claude 模型別名，會自動對應到最新版',
    };
  }
  if (id === 'codex') {
    const out = await runText(bin, ['debug', 'models']);
    let list = [];
    try {
      list = (JSON.parse(out).models || []).filter((m) => m.visibility === 'list').sort((a, b) => a.priority - b.priority);
    } catch {
      list = [];
    }
    return {
      defaultLabel: list.length ? `預設（${list[0].slug}）` : '預設（Codex 內建預設）',
      options: list.map((m) => ({ value: m.slug, label: m.display_name || m.slug })),
      advisors: [], recommended: '', source: list.length ? 'codex debug models' : 'codex debug models 讀取失敗，只能用預設',
    };
  }
  if (id === 'agy') {
    const out = authOutput || (await runText(bin, ['models'])) || '';
    const rows = out.split(/\r?\n/).map((l) => l.trim().split('\t'))
      .filter(([id]) => id && /^[\w.:/-]+$/.test(id) && !/^(fetching|available|error|models?:?)$/i.test(id));
    const options = [...new Map(rows.map(([id, name]) => [id, { value: id, label: (name || id).trim() }])).values()];
    return {
      defaultLabel: '預設（agy 自己的設定）',
      options, advisors: [], recommended: options.find((o) => /-medium$/i.test(o.value))?.value || '',
      source: options.length ? 'agy models' : 'agy models 讀不到清單，只能用預設',
    };
  }
  return { defaultLabel: '預設', options: [], advisors: [], recommended: '', source: '' };
}

/**
 * 三家 AI 同時檢查（找指令、確認登入、讀模型清單），結果存起來給 detectEngines 用
 */
async function refreshEngines() {
  cache = await Promise.all(KNOWN.map(async (e) => {
    const bin = findBin(e.bin);
    const { authOutput, ...state } = bin ? await checkReady(e, bin) : { runnable: false, loggedIn: false, error: null };
    const models = state.runnable && state.loggedIn ? await listModels(e.id, bin, authOutput) : null;
    return { id: e.id, label: e.label, supported: e.supported, installed: Boolean(bin), ...state, path: bin, models };
  }));
  const codex = cache.find((e) => e.id === 'codex');
  await require('./mcp').refreshCodex(runAsync, codex && codex.runnable && codex.loggedIn ? codex.path : null);
  return cache;
}

/**
 * 回傳最近一次檢查結果；還沒檢查完時回空陣列
 */
function detectEngines() {
  return cache || [];
}

/**
 * 檢查與會者選的模型與 Advisor 是不是這家 AI 目前提供的
 * @param {string} id
 * @param {string} [model]
 * @param {string} [advisor]
 */
function validateModel(id, model, advisor) {
  const m = detectEngines().find((e) => e.id === id)?.models;
  if (!m) return;
  if (model && !m.options.some((o) => o.value === model)) {
    throw new Error(`${id} 目前沒有「${model}」這個模型（清單來源：${m.source}），請重新整理頁面再選`);
  }
  if (advisor && !m.advisors.some((o) => o.value === advisor)) {
    throw new Error(m.advisors.length
      ? `Advisor 只能選 ${m.advisors.map((o) => o.value).join('、')}，沒有「${advisor}」`
      : `${id} 不支援 Advisor，只有 Claude 能設`);
  }
}

/**
 * @param {string} id
 */
function isUsable(id) {
  return detectEngines().some((e) => e.id === id && e.runnable && e.loggedIn && e.supported);
}

/**
 * @param {string} id
 */
function binPath(id) {
  return detectEngines().find((e) => e.id === id)?.path || null;
}

/**
 * 這家 AI 的會議室建議模型（用來整理舊對話摘要）
 * @param {string} id
 */
function recommendedModel(id) {
  return detectEngines().find((e) => e.id === id)?.models?.recommended || '';
}

module.exports = { refreshEngines, detectEngines, isUsable, binPath, spawnBin, killTree, validateModel, recommendedModel };
