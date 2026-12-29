const { billed, wan } = require('../ai/usage');

const RAW_OBJECTION = /【意見\s*@([^\s】]+)\s*】/g;
const TAGGED_OBJECTION = /【意見\s+(O\d+)\s+@([^\s】]+)】([^\n]*)/g;
const REPLY = /【回應\s*(O\d+)\s*[：:]\s*(採納|部分採納|不採納)\s*】([^\n]*)/g;
const STANCE = /【改立場】([^\n]*)/g;
const REVIEW_DAYS = 14;
const OWED_LIMIT = 600;

/**
 * 截短一行文字，放進統計表用
 * @param {string} text
 * @param {number} [max]
 */
function clip(text, max = 60) {
  const s = String(text || '').trim().replace(/\s+/g, ' ');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 把發言裡的「【意見 @名稱】」換成帶編號的「【意見 O3 @名稱】」，編號接著整場已用過的往下排；@ 後面不是與會者名稱的（例如格式範例「@作者名稱」）原樣保留
 * @param {{text: string}[]} messages 目前整場的發言
 * @param {string} text 這則發言
 * @param {string[]} names 目前與會者名稱
 */
function tagObjections(messages, text, names) {
  let max = 0;
  for (const m of messages) {
    for (const hit of String(m.text || '').matchAll(/【意見\s+O(\d+)/g)) max = Math.max(max, Number(hit[1]));
  }
  const known = new Set(names);
  return String(text || '').replace(RAW_OBJECTION, (raw, name) => {
    const target = name.replace(/^@/, '');
    return known.has(target) ? `【意見 O${++max} @${target}】` : raw;
  });
}

/**
 * 從整場發言統計審查意見、回應與改立場
 * @param {{from: string, kind: string, text: string}[]} messages
 */
function computeKpi(messages) {
  const objections = new Map();
  const stances = [];
  let reviewTurns = 0;
  let aiTurns = 0;
  for (const m of messages) {
    if (m.kind !== 'ai' && m.kind !== 'host' && !m.replies) continue;
    const text = String(m.text || '');
    if (m.kind === 'ai') aiTurns += 1;
    let marked = false;
    for (const [, id, to, rest] of text.matchAll(TAGGED_OBJECTION)) {
      if (!objections.has(id)) objections.set(id, { id, from: m.from, to, text: clip(rest), full: clip(rest, OWED_LIMIT), reply: null });
      marked = true;
    }
    for (const [, id, verdict, rest] of text.matchAll(REPLY)) {
      const o = objections.get(id);
      marked = true;
      if (!o) continue;
      if (m.kind === 'host' || m.replies || m.from === o.to) o.reply = { from: m.from, verdict, reason: rest.trim() };
    }
    if (m.kind === 'ai') {
      for (const [, rest] of text.matchAll(STANCE)) {
        stances.push({ from: m.from, text: clip(rest), evidenced: /依據[：:]\s*\S{4,}/.test(rest) });
      }
      if (marked) reviewTurns += 1;
    }
  }
  const list = [...objections.values()];
  const answered = (o) => o.reply && (o.reply.verdict === '採納' || o.reply.reason.replace(/[\s\p{P}]/gu, '').length >= 4);
  return {
    aiTurns,
    reviewTurns,
    objections: list,
    answered: list.filter(answered),
    unanswered: list.filter((o) => !answered(o)),
    stances,
  };
}

/**
 * 列出還沒回應、而且是衝著這位與會者來的意見編號
 * @param {{from: string, kind: string, text: string}[]} messages
 * @param {string} name
 */
function unansweredFor(messages, name) {
  return computeKpi(messages).unanswered.filter((o) => o.to === name).map((o) => o.id);
}

/**
 * 取出決議 Markdown 裡某一節（到下一個「## 」為止）的條列項目
 * @param {string} md
 * @param {string} title
 */
function sectionItems(md, title) {
  const lines = String(md || '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.replace(/\s+/g, '').startsWith('##' + title));
  if (start < 0) return [];
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const m = line.match(/^\s*-\s+(.*)$/);
    if (m) items.push(m[1].trim());
  }
  return items.filter((s) => !/^(\[[ xX]?\]\s*)?(無|…)([，,。（(\s]|$)/.test(s));
}

/**
 * 統計一份決議裡的未決事項有沒有寫負責人、待辦有幾項
 * @param {string} summary
 */
function docStats(summary) {
  const open = sectionItems(summary, '未決事項');
  const owned = open.filter((s) => /負責[：:]\s*(?!待指定)\S/.test(s));
  const todos = sectionItems(summary, '我的待辦').filter((s) => /^\[[ xX]\]/.test(s));
  return { open: open.length, owned: owned.length, unowned: open.filter((s) => !owned.includes(s)), todos: todos.length };
}

/**
 * 這場花了多少、換到幾件決定
 * @param {object} opt
 * @param {{kind: string, time: number, text: string}[]} opt.messages
 * @param {{decision: object|null}[]} opt.desk
 * @param {{context: number, output: number, cacheRead: number}} opt.usage
 * @param {(text: string) => number} opt.countWords
 * @returns {{spent: string, got: string}}
 */
function meetingCost({ messages, desk, usage, countWords }) {
  const talk = messages.filter((m) => m.kind === 'ai');
  const from = messages.find((m) => m.kind === 'host')?.time;
  const minutes = talk.length && from ? Math.max(1, Math.round((talk.at(-1).time - from) / 60000)) : 0;
  const words = talk.length ? Math.round(talk.reduce((n, m) => n + countWords(m.text), 0) / talk.length) : 0;
  const decided = desk.filter((x) => x.decision).length;
  return {
    spent: `${minutes} 分鐘、AI 發言 ${talk.length} 則、平均每則 ${words} 字、用量 ${wan(billed(usage))} token`,
    got: `你決定了 ${decided} 件，還有 ${desk.length - decided} 件沒決定`,
  };
}

/**
 * 組出決議檔開頭的「會議成效」一節
 * @param {ReturnType<typeof computeKpi>} k
 * @param {ReturnType<typeof docStats>|null} d 沒有請 AI 整理就沒有待辦可以統計，給 null
 * @param {Date} stamp 結案時間
 * @param {{spent: string, got: string}} cost
 */
function renderKpi(k, d, stamp, cost) {
  const due = new Date(stamp.getTime() + REVIEW_DAYS * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueText = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`;
  const count = (v) => k.answered.filter((o) => o.reply.verdict === v).length;
  const total = k.objections.length;
  const rows = [
    ['這場花費', cost.spent],
    ['要你決定的事', cost.got],
    ['交叉審查', k.reviewTurns
      ? `${k.reviewTurns} 則發言對別人的方案提意見或回覆（AI 共發言 ${k.aiTurns} 則）`
      : `0 則：沒有人用「【意見 @名稱】」挑別人方案的毛病，這場沒有互相審查（AI 共發言 ${k.aiTurns} 則）`],
    ['審查意見回應率', total
      ? `${k.answered.length}／${total}（採納 ${count('採納')}、部分採納 ${count('部分採納')}、不採納 ${count('不採納')}）${k.unanswered.length ? `；沒回應或沒寫理由 ${k.unanswered.length} 條，列在下面` : ''}`
      : '沒有提出任何意見'],
    ['改立場有附依據', k.stances.length ? `${k.stances.filter((s) => s.evidenced).length}／${k.stances.length}` : '沒有人改立場'],
    ...(d ? [['未決事項有負責人', d.open ? `${d.owned}／${d.open}` : '沒有未決事項'],
    ['待辦完成率', d.todos ? `待辦 ${d.todos} 項，${dueText} 回頭對照程式逐項打勾，在本檔最後補「## 兩週回顧」寫完成幾項` : '這份沒有待辦']] : []),
  ];
  const out = [
    '## 會議成效（會議室自動統計）',
    '| 指標 | 結果 |',
    '|---|---|',
    ...rows.map(([a, b]) => `| ${a} | ${b} |`),
  ];
  if (k.unanswered.length) {
    out.push('', '沒回應的審查意見：', ...k.unanswered.map((o) => `- @${o.from} 對 @${o.to}：${o.text}${o.reply ? `（回了「${o.reply.verdict}」但沒寫理由）` : ''}`));
  }
  if (d?.unowned.length) {
    out.push('', '沒寫負責人的未決事項：', ...d.unowned.map((s) => `- ${clip(s, 80)}`));
  }
  return out.join('\n');
}

/**
 * 還沒回應的意見附上原文；換過新對話的人看不到前面的發言，只給編號會答非所問
 * @param {{from: string, kind: string, text: string}[]} messages
 * @param {string} name
 */
function owedText(messages, name) {
  const ids = unansweredFor(messages, name);
  return computeKpi(messages).objections.filter((o) => ids.includes(o.id)).map((o) => `- ${o.id}（@${o.from} 提的）：${o.full}`).join('\n');
}

module.exports = { tagObjections, computeKpi, unansweredFor, owedText, docStats, meetingCost, renderKpi, REVIEW_DAYS };
