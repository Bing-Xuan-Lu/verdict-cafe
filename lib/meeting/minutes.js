const kpi = require('./kpi');
const deskLib = require('./desk');
const { collectNames, nameItems } = require('../../public/js/item-names');

const HOST = '主持人';
const PASTED_LABEL = '主持人貼上的內容（別的 AI 起草，不是主持人親口講的需求）';

/**
 * 發言者在逐字稿裡的標示；主持人貼上別的 AI 寫的內容另外標明
 * @param {{from: string, pasted?: boolean}} m
 */
function speakerLabel(m) {
  if (m.from !== HOST) return '@' + m.from;
  return m.pasted ? PASTED_LABEL : HOST;
}

/**
 * 整場會議的逐字紀錄
 * @param {object} meeting
 * @param {string} meeting.topic
 * @param {object[]} meeting.participants 每位要帶 engineLabel
 * @param {{path: string}[]} meeting.requirements
 * @param {object[]} meeting.messages
 */
function transcript({ topic, participants, requirements, messages }) {
  const when = new Date().toLocaleString('zh-TW', { hour12: false });
  const people = participants.map((p) => `- @${p.name}（${p.engineLabel}，模型：${p.modelLabel}${p.role ? `，角色：${p.role}` : ''}）：${p.dir}`).join('\n');
  const body = messages
    .filter((m) => m.kind !== 'error')
    .map((m) => {
      const t = new Date(m.time).toLocaleTimeString('zh-TW', { hour12: false });
      return m.kind === 'system' ? `> ${t} ${m.text}` : `### ${speakerLabel(m)}（${t}）\n\n${m.flow ? `${m.flow.text}\n\n` : ''}${m.text}`;
    })
    .join('\n\n');
  const reqs = requirements.length ? `\n\n## 原始需求檔\n\n${requirements.map((r) => `- ${r.path}`).join('\n')}` : '';
  const deskText = deskLib.renderDesk(deskLib.computeDesk(messages));
  const names = collectNames(messages);
  const deskPart = deskText ? `\n\n## 決議桌\n\n${deskText}` : '';
  return nameItems(`# 會議紀錄：${topic || '（未設定議題）'}\n\n時間：${when}\n\n## 與會者\n\n${people}${reqs}${deskPart}\n\n## 發言\n\n${body}\n`, names);
}

/**
 * 決議檔的檔名：日期_議題_名稱.md
 * @param {Date} at
 * @param {string} topic
 * @param {string} name
 */
function decisionFileName(at, topic, name) {
  const pad = (n) => String(n).padStart(2, '0');
  const safe = (s) => s.replace(/[\\/:*?"<>|\s]+/g, '_');
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `${day}_${safe(topic || '會議').slice(0, 40)}_${safe(name)}.md`;
}

/**
 * 流程檔的檔名；開頭跟決議檔不同，歷史決議才不會把它當成決議
 * @param {Date} at 會議開始時間
 * @param {string} name
 */
function flowFileName(at, name) {
  return `流程_${decisionFileName(at, '', name)}`;
}

/**
 * @param {number} ms
 */
function formatActiveMs(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return min ? `${min} 分 ${rem} 秒` : `${rem} 秒`;
}

/**
 * 決議檔裡的單場 DPR 評分摘要
 * @param {{name: string, rating: object|null}} one
 * @param {boolean} named 一份檔有好幾位時要寫名字
 */
function ratingBlock({ name, rating }, named) {
  const title = `\n- 單場評分（DPR）${named ? ` @${name}` : ''}：`;
  if (!rating) return `${title}這場沒有發言，不計分`;
  const parts = [
    `${rating.score} 分（${rating.tier} 級）`,
    `PR 貢獻 ${rating.pr}`,
    `作答時間 ${formatActiveMs(rating.activeMs)}`,
    rating.flaws?.length ? `硬傷：${rating.flaws.join('、')}` : '',
  ].filter(Boolean);
  return `${title}${parts.join('｜')}`;
}

/**
 * 決議檔全文；請 AI 整理時一位一份，直接結束時一個專案資料夾一份
 * @param {object} opt
 * @param {object[]} opt.people 這份檔是哪幾位的，同一個專案資料夾
 * @param {boolean} opt.byAi summary 是不是 AI 整理的
 * @param {string} opt.topic
 * @param {object[]} opt.participants
 * @param {{path: string}[]} opt.requirements
 * @param {Date} opt.at
 * @param {string} opt.deskText
 * @param {ReturnType<typeof kpi.computeKpi>} opt.stats
 * @param {{spent: string, got: string}} opt.cost
 * @param {string} opt.summary 決議內容
 * @param {string} [opt.pairText] Pair 每一步的紀錄
 * @param {string} opt.fullText 會議全文
 * @param {object[]} opt.messages 用來把編號換成那件事的內容
 * @param {Map<string, object>} opt.ratings 名稱對到單場評分
 */
function decisionDoc({ people, byAi, pairText = '', topic, participants, requirements, at, deskText, stats, cost, summary, fullText, messages, ratings }) {
  return nameItems([
    `# 會議決議：${topic || '（未設定議題）'}`,
    `- 時間：${at.toLocaleString('zh-TW', { hour12: false })}`,
    `- 專案資料夾：${people[0].dir}`,
    `- 本專案身分：${people.map((p) => `@${p.name}${p.role ? `（角色：${p.role}）` : ''}`).join('、')}`,
    `- 與會者：${participants.map((x) => '@' + x.name).join('、')}`,
    requirements.length ? `- 原始需求檔：${requirements.map((r) => r.path).join('、')}` : '- 原始需求檔：這場會議沒有指定，決議沒有跟原始需求逐條對過',
    byAi ? '- 狀態：草稿。主持人讀過、確認決議與未決事項之前，這份不是需求；「AI 提議」一節在主持人點頭前不准實作' : '- 狀態：「決議」都是主持人在決議桌上按過的，可以照做；「還沒決定」和「AI 提議」不准做',
    '',
    deskText ? `## 決議桌（會議室照主持人按的結果記錄${byAi ? '，跟下面 AI 整理的不一樣時以這裡為準' : ''}）\n\n${deskText}\n` : '',
    kpi.renderKpi(stats, byAi ? kpi.docStats(summary) : null, at, cost) + people.map((p) => ratingBlock({ name: p.name, rating: ratings.get(p.name) || null }, people.length > 1)).join(''),
    '',
    summary,
    ...(pairText ? ['', pairText] : []),
    '',
    '---',
    '',
    '<details><summary>會議全文</summary>',
    '',
    fullText.replace(/^# /m, '## '),
    '</details>',
    '',
  ].join('\n'), collectNames(messages));
}

module.exports = { HOST, PASTED_LABEL, speakerLabel, transcript, decisionFileName, flowFileName, decisionDoc };
