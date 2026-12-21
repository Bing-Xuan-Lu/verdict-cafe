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

module.exports = { tokensOf, flatten, normalize, add };
