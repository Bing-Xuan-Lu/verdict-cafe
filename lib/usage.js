const fs = require('fs');
const os = require('os');
const path = require('path');

const CJK_RE = /[　-鿿가-힯＀-￯]/g;

/**
 * @param {string} text
 */
function tokensOf(text) {
  const s = String(text || '');
  const cjk = (s.match(CJK_RE) || []).length;
  return Math.round(cjk + (s.length - cjk) / 4);
}

/**
 * @param {any} content
 */
function flatten(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(flatten).join('\n');
  if (typeof content === 'object') {
    if (content.type === 'thinking' || content.type === 'redacted_thinking') return '';
    if (content.type === 'image') return '';
    if ('text' in content) return String(content.text || '');
    if ('content' in content) return flatten(content.content);
    if ('input' in content) return JSON.stringify(content.input);
    return '';
  }
  return String(content);
}

/**
 * @param {string} file
 */
function estimateClaudeFile(file) {
  let tokens = 0;
  let measured = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'system' && j.subtype === 'compact_boundary') { tokens = 0; measured = null; }
    if ((j.type === 'user' || j.type === 'assistant') && j.message) tokens += tokensOf(flatten(j.message.content));
    if (j.type === 'summary' && j.summary) tokens += tokensOf(j.summary);
    const u = j.type === 'assistant' && !j.isSidechain && j.message?.usage;
    if (u) measured = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
  }
  return { tokens, measured: measured || null };
}

/**
 * @param {string} file
 */
function estimateCodexFile(file) {
  let tokens = 0;
  let measured = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const p = j.payload || {};
    if (j.type === 'compacted') { tokens = tokensOf(p.message || ''); measured = null; }
    if (j.type === 'event_msg' && p.type === 'token_count' && p.info?.last_token_usage) {
      const t = p.info.last_token_usage;
      measured = (t.input_tokens || 0) + (t.output_tokens || 0);
    }
    if (j.type !== 'response_item') continue;
    if (p.type === 'message') tokens += tokensOf(flatten(p.content));
    else if (p.type === 'function_call') tokens += tokensOf(p.arguments);
    else if (p.type === 'function_call_output') tokens += tokensOf(typeof p.output === 'string' ? p.output : JSON.stringify(p.output));
  }
  return { tokens, measured: measured || null };
}

/**
 * @param {string} dir
 * @param {string} id
 */
function findFile(dir, id) {
  if (!fs.existsSync(dir)) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = findFile(full, id);
      if (hit) return hit;
    } else if (e.name === `${id}.jsonl` || (e.name.startsWith('rollout-') && e.name.endsWith(`${id}.jsonl`))) {
      return full;
    }
  }
  return null;
}

const SYSTEM_OVERHEAD = { claude: 20000, agy: 12000, codex: 10000 };
const MEETING_PROMPT = 3000;
const AGY_BYTES_PER_TOKEN = 3.7;

/**
 * @param {string} id
 */
function claudeFile(id) {
  return findFile(path.join(os.homedir(), '.claude', 'projects'), id);
}

/**
 * @param {string} engine
 * @param {string|null} id
 */
function sourceCostTotal(engine, id) {
  if (engine !== 'claude' || !id) return 0;
  const file = claudeFile(id);
  if (!file) return 0;
  let cost = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"cost-state"')) continue;
    try { cost = Number(JSON.parse(line).totalCostUSD) || cost; } catch { continue; }
  }
  return cost;
}

/**
 * @param {'claude'|'agy'|'codex'} engine
 * @param {string} id
 */
function estimateSession(engine, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw new Error('session id 格式不對');
  const home = os.homedir();
  let r;
  if (engine === 'claude') {
    const file = claudeFile(id);
    if (!file) throw new Error('找不到這場 Claude 對話');
    r = estimateClaudeFile(file);
  } else if (engine === 'codex') {
    const file = findFile(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions'), id);
    if (!file) throw new Error('找不到這場 Codex 對話');
    r = estimateCodexFile(file);
  } else if (engine === 'agy') {
    const file = path.join(home, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`);
    if (!fs.existsSync(file)) throw new Error('找不到這場 agy 對話');
    const tokens = Math.round(fs.statSync(file).size / AGY_BYTES_PER_TOKEN);
    return { engine, history: tokens, perTurn: tokens + MEETING_PROMPT, method: '依對話檔大小粗估' };
  } else {
    throw new Error(`不支援的 AI：${engine}`);
  }
  if (r.measured) return { engine, history: r.measured, perTurn: r.measured + MEETING_PROMPT, method: '依原對話最後一次實際用量' };
  return { engine, history: r.tokens, perTurn: r.tokens + SYSTEM_OVERHEAD[engine], method: '依對話內容字數換算' };
}

/**
 * @param {object} u
 */
function normalize(u) {
  const n = (v) => Number(v) || 0;
  return {
    context: n(u.context),
    output: n(u.output),
    cacheRead: n(u.cacheRead),
    costUsd: u.costUsd == null ? null : Number(u.costUsd),
  };
}

/**
 * @param {object} a
 * @param {object} b
 */
function add(a, b) {
  return {
    context: (a?.context || 0) + (b?.context || 0),
    output: (a?.output || 0) + (b?.output || 0),
    cacheRead: (a?.cacheRead || 0) + (b?.cacheRead || 0),
    costUsd: a?.costUsd == null && b?.costUsd == null ? null : (a?.costUsd || 0) + (b?.costUsd || 0),
  };
}

module.exports = { estimateSession, sourceCostTotal, normalize, add, tokensOf };
