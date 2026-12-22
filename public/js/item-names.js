/** 試算表儲存格長得跟編號一樣，緊跟在試算表後面、或後面寫著儲存格的不換 */
const ITEM_ID = /(?<![A-Za-z0-9_!])(?<!(?:Excel|試算表|儲存格|工作表|Sheet)[^，。；]{0,6})[DO]\d+(?![A-Za-z0-9_:]|\s*(?:儲存)?格)/gi;
const NAME_MAX = 24;

/**
 * 從發言裡找出每個編號指的是哪件事：D 是決議桌的題目，O 是審查意見
 * @param {{text: string}[]} messages
 * @returns {Map<string, string>}
 */
function collectNames(messages) {
  const names = new Map();
  const keep = (id, text) => {
    const name = String(text).split(/[｜|]/)[0].replace(/[*`「」]/g, '').trim();
    if (name) names.set(id, name.length > NAME_MAX ? `${name.slice(0, NAME_MAX)}…` : name);
  };
  for (const m of messages) {
    const text = String(m.text || '');
    for (const [, id, rest] of text.matchAll(/【(?:待決|提議)\s*(D\d+)\s*】([^\n]*)/g)) keep(id, rest);
    for (const [, id, rest] of text.matchAll(/【意見\s+(O\d+)\s+@[^\s】]+】([^\n]*)/g)) if (!names.has(id)) keep(id, rest.replace(/^\s*D\d+\s*[：:，,]?\s*/, ''));
  }
  return names;
}

/**
 * 把編號換成那件事的內容，看的人不用去查編號；程式碼裡的不動
 * @param {string} text
 * @param {Map<string, string>} names
 */
function nameItems(text, names) {
  if (!names.size) return String(text);
  return String(text).split('\n').map((line) => line.split(/(`[^`]*`)/).map((part, i) => {
    if (i % 2) return part;
    return part
      .replace(/【(待決|提議|主張|另一種)\s*D\d+\s*】/g, '【$1】')
      .replace(/【意見\s+O\d+\s+@/g, '【意見 @')
      .replace(/【回應\s*(O\d+)\s*[：:]\s*([^】]+)】/g, (raw, id, verdict) => (names.has(id) ? `【${verdict.trim()}「${names.get(id)}」】` : raw))
      .replace(/(?<![A-Za-z0-9_])D\d+\s*(?=「)/g, '')
      .replace(ITEM_ID, (id) => (names.has(id) ? `「${names.get(id)}」` : id));
  }).join('')).join('\n');
}

if (typeof module !== 'undefined') module.exports = { collectNames, nameItems };
