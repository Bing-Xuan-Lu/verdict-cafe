const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTurn } = require('../infra/proc');
const { fromClaude } = require('../ai/activity');
const { tokensOf, flatten } = require('../ai/usage');
const sessions = require('./claude-sessions');
const quota = require('../ai/quota');
const { UUID_RE, createCli, findFile, eachRecord, toEstimate, turnError } = require('./shared');

const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const SYSTEM_OVERHEAD = 20000;
/** Claude Code 會在設定值前約 3.3 萬就壓縮，而且設定值最少要 10 萬 */
const COMPACT_MARGIN = 33000;
const MIN_COMPACT_WINDOW = 100000;
const COMPACT_AT = Number(process.env.MEET_COMPACT_AT) || 120000;
const ALIASES = [
  { value: 'opus', label: 'Opus（最新版）' },
  { value: 'sonnet', label: 'Sonnet（最新版）' },
  { value: 'haiku', label: 'Haiku（最新版）' },
];
const READ_ONLY_ARGS = [
  '--tools', 'Read,Grep,Glob',
  '--strict-mcp-config',
  '--settings', JSON.stringify({ disableAllHooks: true }),
  '--effort', 'medium',
];

const cli = createCli({
  command: process.env.CLAUDE_BIN || 'claude',
  authArgs: ['auth', 'status'],
  loginHint: '在命令列執行 claude auth login',
  loggedOut: (r) => { try { return JSON.parse(r.stdout).loggedIn === false; } catch { return /not logged in/i.test(r.stdout + r.stderr); } },
});

/**
 * @param {string} file
 */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * Claude Code 不指定 --model 時採用的設定值；讀不到代表用帳號預設
 */
function configuredModel() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return readJson(path.join(dir, 'settings.json'))?.model || null;
}

/**
 * @param {any} u
 */
function inputTokens(u) {
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

/**
 * 最後一次模型呼叫帶進去的上下文；usage.iterations 只列最後那則回覆的呼叫，取其中最大的一筆
 * @param {any[]} iterations
 */
function lastCallContext(iterations) {
  const calls = iterations.filter((x) => !x.type || x.type === 'message');
  return Math.max(0, ...(calls.length ? calls : iterations).map(inputTokens));
}

/**
 * @param {any} json
 */
function usageOf(json) {
  const u = json.usage || {};
  const hasSteps = Array.isArray(u.iterations) && u.iterations.length > 0;
  const steps = hasSteps ? u.iterations : [u];
  const sum = (k) => steps.reduce((s, x) => s + (x[k] || 0), 0);
  const window = (k) => (k.inputTokens || 0) + (k.cacheReadInputTokens || 0) + (k.cacheCreationInputTokens || 0);
  const [model, main] = Object.entries(json.modelUsage || {}).sort(([, a], [, b]) => window(b) - window(a))[0] || [];
  return {
    context: steps.reduce((s, x) => s + inputTokens(x), 0),
    output: sum('output_tokens'),
    cacheRead: sum('cache_read_input_tokens'),
    costTotal: json.total_cost_usd ?? null,
    lastContext: hasSteps ? lastCallContext(u.iterations) : null,
    contextWindow: main?.contextWindow || null,
    // 選單上的「Sonnet（最新版）」會跟著改版，要記實際用的是哪一版
    model: model || '',
  };
}

/** @type {import('./index').Provider['run']} */
async function run({ cwd, prompt, resumeId, forkFrom, model, addDirs = [], mcpArgs = [], autoCompact = false, onSpawn, onActivity }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', ...READ_ONLY_ARGS];
  if (autoCompact) args.push('--autocompact', String(Math.max(MIN_COMPACT_WINDOW, COMPACT_AT + COMPACT_MARGIN)));
  if (model) args.push('--model', model);
  for (const d of addDirs) args.push('--add-dir', d);
  args.push(...mcpArgs);
  if (resumeId) args.push('--resume', resumeId);
  else if (forkFrom) args.push('--resume', forkFrom, '--fork-session');
  const newId = resumeId ? null : crypto.randomUUID();
  if (newId) args.push('--session-id', newId);

  let json = null;
  let tail = '';
  let compacted = false;
  const { code, stopReason, stderr } = await runTurn({
    name: 'claude', bin: cli.bin(), args, cwd, input: prompt, onSpawn,
    onLine: (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { tail = (tail + '\n' + line).slice(-2000); return; }
      if (ev.type === 'result') json = ev;
      if (ev.type === 'rate_limit_event') quota.set('claude', quota.fromClaude(ev.rate_limit_info));
      if (ev.type === 'system' && ev.subtype === 'compact_boundary') compacted = true;
      const doing = fromClaude(ev);
      if (doing) onActivity?.(doing);
    },
  });
  if (stopReason || !json) {
    if (newId) sessions.deleteSession(newId);
    throw turnError(stopReason || stderr || tail || `claude 結束碼 ${code}`);
  }
  if (json.is_error || json.subtype !== 'success') throw turnError(json.result || json.subtype || '執行失敗', json.session_id);
  return { text: String(json.result || '').trim(), sessionId: json.session_id, usage: usageOf(json), compacted };
}

/**
 * @param {string} id
 */
function findSessionFile(id) {
  return UUID_RE.test(String(id)) ? findFile(PROJECTS_ROOT, (n) => n === `${id}.jsonl`) : null;
}

/**
 * @param {string} id
 */
function estimateSession(id) {
  const file = findSessionFile(id);
  if (!file) throw new Error('找不到這場 Claude 對話');
  let tokens = 0;
  let measured = null;
  eachRecord(file, (j) => {
    if (j.type === 'system' && j.subtype === 'compact_boundary') { tokens = 0; measured = null; }
    if ((j.type === 'user' || j.type === 'assistant') && j.message) tokens += tokensOf(flatten(j.message.content));
    if (j.type === 'summary' && j.summary) tokens += tokensOf(j.summary);
    const u = j.type === 'assistant' && !j.isSidechain && j.message?.usage;
    if (u) measured = inputTokens(u) + (u.output_tokens || 0);
  });
  return toEstimate({ tokens, measured }, SYSTEM_OVERHEAD);
}

/**
 * 舊對話本來就累計的花費；接續它的發言回報的是累計值，要扣掉這一段
 * @param {string|null} id
 */
function sourceCostTotal(id) {
  const file = id && findSessionFile(id);
  if (!file) return 0;
  let cost = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"cost-state"')) continue;
    try { cost = Number(JSON.parse(line).totalCostUSD) || cost; } catch { continue; }
  }
  return cost;
}

/**
 * Claude 在這個資料夾能用的 MCP：全使用者設定、~/.claude.json 裡這個專案的設定、專案的 .mcp.json，後者蓋前者；claude.ai 帳號連接器沒辦法用 --mcp-config 帶入，不列
 * @param {string} dir
 */
function mcpServers(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const same = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const home = readJson(path.join(os.homedir(), '.claude.json')) || {};
  const key = Object.keys(home.projects || {}).find((k) => same(k) === same(dir));
  const merged = {
    ...home.mcpServers,
    ...(key ? home.projects[key].mcpServers : {}),
    ...readJson(path.join(dir, '.mcp.json'))?.mcpServers,
  };
  return Object.entries(merged).map(([name, def]) => ({
    name, def, detail: def.url || [def.command, ...(def.args || [])].join(' '),
  }));
}

module.exports = {
  id: 'claude',
  label: 'Claude',
  autoCompact: true,
  productName: 'Claude Code',
  toolRule: '- 會議中只能用 Read／Grep／Glob 讀程式碼來回答，不能改檔、不能執行指令；需要改的寫成待辦。',
  maxTranscript: Infinity,
  detect: cli.detect,
  async listModels() {
    const configured = configuredModel();
    return {
      defaultLabel: configured ? `預設（Claude Code 設定：${configured}）` : '預設（帳號預設模型）',
      options: ALIASES, recommended: 'sonnet', strong: 'opus', source: 'Claude 模型別名，會自動對應到最新版',
    };
  },
  listProjects: (hideIds) => sessions.listProjects(hideIds),
  run,
  deleteSession: sessions.deleteSession,
  findSessionFile,
  estimateSession,
  sourceCostTotal,
  mcp: {
    supported: true,
    listFor: mcpServers,
    argsFor(dir, names) {
      if (!names?.length) return [];
      const pick = mcpServers(dir).filter((s) => names.includes(s.name));
      return [
        '--mcp-config', JSON.stringify({ mcpServers: Object.fromEntries(pick.map((s) => [s.name, s.def])) }),
        '--allowedTools', pick.map((s) => `mcp__${s.name}`).join(','),
      ];
    },
  },
};
