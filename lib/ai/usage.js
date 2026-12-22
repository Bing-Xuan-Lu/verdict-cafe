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

/** 重複讀的單價約是新讀的一成；全額算進上限，多查幾次檔的會議會太早被暫停 */
const REPEAT_READ_WEIGHT = 0.1;

/**
 * 拿來跟用量上限比的數字：新讀＋輸出＋重複讀的一成
 * @param {{context?: number, output?: number, cacheRead?: number}} u
 */
function billed(u) {
  const repeat = u?.cacheRead || 0;
  return Math.round((u?.context || 0) - repeat + (u?.output || 0) + repeat * REPEAT_READ_WEIGHT);
}

/**
 * 給人看的數字
 * @param {number} n
 */
function wan(n) {
  return n < 10000 ? n.toLocaleString('en-US') : `${(n / 10000).toLocaleString('en-US', { maximumFractionDigits: n < 1000000 ? 1 : 0 })} 萬`;
}

const CONTEXT_WARN_RATIO = Number(process.env.MEET_CONTEXT_WARN_RATIO) || 0.6;

/**
 * 對話用到幾個 token 就算快滿了；還沒發言，或 AI 沒回報上限時是 null，不猜
 * @param {{lastContext?: number|null, contextWindow?: number|null}} p
 */
function contextWarnAt({ lastContext, contextWindow }) {
  return lastContext == null || !contextWindow ? null : Math.round(contextWindow * CONTEXT_WARN_RATIO);
}

module.exports = { tokensOf, flatten, normalize, add, billed, wan, contextWarnAt };
