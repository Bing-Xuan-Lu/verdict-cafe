const { computeKpi } = require('./kpi');

const RAW_LINE = /【(待決|提議|主張)】/g;
const NUMBERED = /【(待決|提議|主張)\s*D(\d+)\s*】([^\n]*)/g;
const CONSENSUS_LIMIT = 800;
const CLAIM_PARTS = { 理由: 'reason', 證據: 'evidence', 代價: 'cost' };

const DESK_RULES = [
  '- 會議室有一張「決議桌」，把要主持人決定的事一件一件排出來。照下面格式寫，每一條單獨一行，會議室會自動編號成 D1、D2…：',
  '  【待決】要決定的問題，寫成一句問句｜為什麼需要主持人決定',
  '  【提議】原始需求沒寫、你想加的功能，寫成一句問句｜加了有什麼好處',
  '  【主張 D編號】你的做法，一句話｜理由：…｜證據：檔案:行號或實測結果｜代價：…',
  '- 剛提出【待決】或【提議】時還沒有編號，把自己的主張緊接著寫在下一行，開頭寫「【主張】」。',
  '- 別人已經提過的事不要重複提，直接用那個編號寫【主張 D編號】；換做法就再寫一次，會蓋掉你自己的舊主張。沒有證據就寫「證據：無」，不要編。',
  '- 只提會影響做法、範圍或成本的事，命名、排版這類小事不要放上決議桌。對某一件的主張提【意見 @名稱】時，內容開頭先寫 D編號。',
  '- 看到「主持人決定 D編號」就是定案，照著做，不要再爭；發現定案有嚴重問題才提，並附證據。',
].join('\n');

/**
 * 把發言裡沒有編號的【待決】【提議】【主張】補上編號；沒編號的主張算在同一則發言剛提出的那一件
 * @param {{text: string}[]} messages 目前整場的發言
 * @param {string} text 這則發言
 */
function tagItems(messages, text) {
  let max = 0;
  for (const m of messages) {
    for (const [, , n] of String(m.text || '').matchAll(NUMBERED)) max = Math.max(max, Number(n));
  }
  let current = 0;
  return String(text || '').replace(RAW_LINE, (raw, kind) => {
    if (kind !== '主張') current = ++max;
    return current ? `【${kind} D${current}】` : raw;
  });
}

/**
 * 把「做法｜理由：…｜證據：…」拆成欄位
 * @param {string} line
 */
function splitLine(line) {
  const [title, ...rest] = line.replace(/^[\s*：:]+|[\s*]+$/g, '').split(/\s*[｜|]\s*/);
  const parts = { title: title.trim(), reason: '', evidence: '', cost: '', note: '' };
  for (const piece of rest) {
    const m = piece.match(/^(理由|證據|代價)\s*[：:]\s*(.*)$/);
    if (m) parts[CLAIM_PARTS[m[1]]] = m[2].trim();
    else if (piece.trim()) parts.note = [parts.note, piece.trim()].filter(Boolean).join('｜');
  }
  return parts;
}

/**
 * 從整場發言排出決議桌；主持人的動作也存在發言裡（m.desk），所以清空、回放都不用另外處理
 * @param {{id: string, from: string, kind: string, text: string, time: number, desk?: object}[]} messages
 */
function computeDesk(messages) {
  const items = new Map();
  const merged = new Map();
  const find = (id) => {
    let key = id;
    while (merged.has(key)) key = merged.get(key);
    return items.get(key);
  };
  for (const m of messages) {
    if (m.desk) applyHostAction(m, find, merged, items);
    if (m.kind !== 'ai' && m.kind !== 'host' && m.desk?.act !== 'add') continue;
    for (const [, kind, n, rest] of String(m.text || '').matchAll(NUMBERED)) {
      const id = `D${n}`;
      const parts = splitLine(rest);
      if (!parts.title || /^…+$/.test(parts.title)) continue;
      if (kind !== '主張') {
        if (!items.has(id) && !merged.has(id)) {
          items.set(id, { id, question: parts.title, why: parts.note, from: m.from, proposal: kind === '提議', claims: [], decision: null, returned: false, log: [] });
        }
        continue;
      }
      const item = find(id);
      if (!item || item.decision) continue;
      const { title, reason, evidence, cost } = parts;
      item.claims = item.claims.filter((c) => c.who !== m.from);
      item.claims.push({ who: m.from, title, reason, evidence, cost });
      item.returned = false;
    }
  }
  const disputed = new Set(computeKpi(messages).unanswered.flatMap((o) => (o.text.match(/D\d+/g) || []).map((id) => find(id)?.id)));
  for (const item of items.values()) {
    item.status = item.decision ? 'done'
      : item.returned || disputed.has(item.id) ? 'argue'
        : item.proposal ? 'idea' : 'wait';
  }
  collectLog(messages, items, find);
  return [...items.values()];
}

/**
 * @param {{desk: {act: string, id?: string, into?: string, text?: string, who?: string}, time: number}} m
 * @param {(id: string) => object|undefined} find
 * @param {Map<string, string>} merged
 * @param {Map<string, object>} items
 */
function applyHostAction(m, find, merged, items) {
  const { act, id, into, text, who } = m.desk;
  const item = find(id);
  if (!item) return;
  if (act === 'decide') item.decision = { text, who: who || '', at: m.time };
  else if (act === 'reopen') item.decision = null;
  else if (act === 'argue') item.returned = true;
  else if (act === 'merge') {
    const target = find(into);
    if (!target || target === item) return;
    target.claims.push(...item.claims.filter((c) => !target.claims.some((t) => t.who === c.who)));
    items.delete(item.id);
    merged.set(item.id, target.id);
  }
}

/**
 * 每一件附上提到它的發言，畫面上可以點回原文
 * @param {{id: string, from: string, text: string, time: number}[]} messages
 * @param {Map<string, object>} items
 * @param {(id: string) => object|undefined} find
 */
function collectLog(messages, items, find) {
  for (const m of messages) {
    const seen = new Set();
    for (const line of String(m.text || '').split('\n')) {
      for (const [id] of line.matchAll(/D\d+(?!\w)/g)) {
        const item = find(id);
        if (!item || seen.has(item)) continue;
        seen.add(item);
        const text = line.trim();
        item.log.push({ message: m.id, from: m.from, time: m.time, text: text.length > 160 ? text.slice(0, 160) + '…' : text });
      }
    }
  }
}

/**
 * 列出決議桌目前的狀況，給換了新對話的與會者接續、給結案整理決議用
 * @param {ReturnType<typeof computeDesk>} items
 */
function renderDesk(items) {
  if (!items.length) return '';
  const line = (x) => (x.decision
    ? `- ${x.id} ${x.question} → ${x.decision.text}${x.decision.who ? `（採用 @${x.decision.who} 的做法）` : ''}（主持人 ${new Date(x.decision.at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })}）`
    : `- ${x.id} ${x.question}${x.claims.length ? `（${x.claims.map((c) => `@${c.who}：${c.title}`).join('；')}）` : ''}`);
  const section = (title, list) => `### ${title}\n${list.length ? list.map(line).join('\n') : '- 無'}`;
  return [
    section('主持人已定案', items.filter((x) => x.decision)),
    section('還沒決定', items.filter((x) => !x.decision && !x.proposal)),
    section('AI 提議，主持人還沒同意，不准實作', items.filter((x) => !x.decision && x.proposal)),
  ].join('\n\n');
}

/**
 * 給換新對話的與會者接續用的精簡共識；太長就從後面截，已定案的排在最前面所以會留下
 * @param {ReturnType<typeof computeDesk>} items
 */
function renderConsensus(items) {
  const text = renderDesk(items);
  if (text.length <= CONSENSUS_LIMIT) return text;
  const kept = text.slice(0, CONSENSUS_LIMIT);
  return `${kept.slice(0, kept.lastIndexOf('\n'))}\n（後面還有，太長沒有列出；需要時問主持人）`;
}

/**
 * 主持人在決議桌上按了什麼，換成要寫進會議的一則發言
 * @param {object[]} messages
 * @param {{act: 'add'|'decide'|'reopen'|'merge', id?: string, into?: string, text?: string, who?: string}} opt
 * @returns {{line: string, desk: object}}
 */
function hostAction(messages, { act, id, into, text, who }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (act === 'add') {
    if (!clean) throw new Error('請寫要決定什麼');
    return { line: tagItems(messages, `【待決】${clean}`), desk: { act } };
  }
  const items = computeDesk(messages);
  const item = items.find((x) => x.id === id);
  if (!item) throw new Error(`決議桌上沒有 ${id}`);
  if (act === 'decide') {
    const claim = who ? item.claims.find((c) => c.who === who) : null;
    if (who && !claim) throw new Error(`@${who} 對 ${id} 沒有主張`);
    const result = claim ? claim.title : clean;
    if (!result) throw new Error('請寫你的決定');
    return {
      line: `主持人決定 ${id}「${item.question}」：${result}${claim ? `（採用 @${who} 的做法）` : ''}`,
      desk: { act, id, text: result, who: claim ? who : '' },
    };
  }
  if (act === 'reopen') {
    if (!item.decision) throw new Error(`${id} 還沒定案，不用撤回`);
    return { line: `主持人撤回 ${id}「${item.question}」的決定，重新討論`, desk: { act, id } };
  }
  if (act === 'merge') {
    const target = items.find((x) => x.id === into);
    if (!target || target === item) throw new Error('請選要併到哪一件');
    return { line: `主持人把 ${id}「${item.question}」併到 ${into}「${target.question}」，之後都用 ${into}`, desk: { act, id, into } };
  }
  throw new Error('不認得的動作');
}

/**
 * 把一件待決的事退回去再討論一輪的提問；已經有兩個人以上主張就只叫他們，不然叫全員
 * @param {object[]} messages
 * @param {string} id
 * @param {string[]} present 還在場的與會者名稱
 */
function arguePrompt(messages, id, present) {
  const item = computeDesk(messages).find((x) => x.id === id);
  if (!item) throw new Error(`決議桌上沒有 ${id}`);
  if (item.decision) throw new Error(`${id} 已經定案，要再討論先撤回決定`);
  const names = item.claims.filter((c) => present.includes(c.who)).map((c) => `@${c.who}`);
  const call = names.length > 1 ? `${names.join(' ')} ` : '';
  return `${call}請針對 ${id}「${item.question}」再討論一輪：看完別人的主張，指出哪裡站不住腳，補上證據，最後照決議桌的格式各自重寫一次 ${id} 的主張。被說服了就改成對方的做法。`;
}

module.exports = { DESK_RULES, tagItems, computeDesk, renderDesk, renderConsensus, hostAction, arguePrompt };
