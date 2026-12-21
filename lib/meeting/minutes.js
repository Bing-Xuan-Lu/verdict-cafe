const kpi = require('./kpi');
const deskLib = require('./desk');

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
      return m.kind === 'system' ? `> ${t} ${m.text}` : `### ${speakerLabel(m)}（${t}）\n\n${m.text}`;
    })
    .join('\n\n');
  const reqs = requirements.length ? `\n\n## 原始需求檔\n\n${requirements.map((r) => `- ${r.path}`).join('\n')}` : '';
  const deskText = deskLib.renderDesk(deskLib.computeDesk(messages));
  const deskPart = deskText ? `\n\n## 決議桌\n\n${deskText}` : '';
  return `# 會議紀錄：${topic || '（未設定議題）'}\n\n時間：${when}\n\n## 與會者\n\n${people}${reqs}${deskPart}\n\n## 發言\n\n${body}\n`;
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
 * @param {object|null|undefined} rating
 */
function ratingBlock(rating) {
  if (!rating) return '\n- 單場評分（DPR）：這場沒有發言，不計分';
  const parts = [
    `${rating.score} 分（${rating.tier} 級）`,
    `PR 貢獻 ${rating.pr}`,
    `作答時間 ${formatActiveMs(rating.activeMs)}`,
    rating.flaws?.length ? `硬傷：${rating.flaws.join('、')}` : '',
  ].filter(Boolean);
  return `\n- 單場評分（DPR）：${parts.join('｜')}`;
}

/**
 * 一位與會者的決議檔全文
 * @param {object} opt
 * @param {object} opt.p
 * @param {string} opt.topic
 * @param {object[]} opt.participants
 * @param {{path: string}[]} opt.requirements
 * @param {Date} opt.at
 * @param {string} opt.deskText
 * @param {ReturnType<typeof kpi.computeKpi>} opt.stats
 * @param {string} opt.summary AI 整理的內容
 * @param {string} opt.fullText 會議全文
 * @param {object|null} [opt.rating]
 */
function decisionDoc({ p, topic, participants, requirements, at, deskText, stats, summary, fullText, rating = null }) {
  return [
    `# 會議決議：${topic || '（未設定議題）'}`,
    `- 時間：${at.toLocaleString('zh-TW', { hour12: false })}`,
    `- 專案資料夾：${p.dir}`,
    `- 本專案身分：@${p.name}${p.role ? `（角色：${p.role}）` : ''}`,
    `- 與會者：${participants.map((x) => '@' + x.name).join('、')}`,
    requirements.length ? `- 原始需求檔：${requirements.map((r) => r.path).join('、')}` : '- 原始需求檔：這場會議沒有指定，決議沒有跟原始需求逐條對過',
    '- 狀態：草稿。主持人讀過、確認決議與未決事項之前，這份不是需求；「AI 提議」一節在主持人點頭前不准實作',
    '',
    deskText ? `## 決議桌（會議室照主持人按的結果記錄，跟下面 AI 整理的不一樣時以這裡為準）\n\n${deskText}\n` : '',
    kpi.renderKpi(stats, kpi.docStats(summary), at) + ratingBlock(rating),
    '',
    summary,
    '',
    '---',
    '',
    '<details><summary>會議全文</summary>',
    '',
    fullText.replace(/^# /m, '## '),
    '</details>',
    '',
  ].join('\n');
}

module.exports = { HOST, PASTED_LABEL, speakerLabel, transcript, decisionFileName, decisionDoc };
