const QUOTA_LOW = 10;
const QUOTA_ENGINES = { claude: 'Claude', agy: 'agy', codex: 'Codex' };

/**
 * 今天只寫幾點，隔天以後加上日期
 * @param {number} ms
 */
function quotaTime(ms) {
  const at = new Date(ms);
  const time = at.toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? time : `${at.getMonth() + 1}/${at.getDate()} ${time}`;
}

/**
 * @param {{label: string, left: number, resetsAt: number|null}} w
 */
function quotaLine(w) {
  if (w.resetsAt && w.resetsAt <= Date.now()) return `<p>${esc(w.label)}：已經重置，下次發言後更新</p>`;
  return `<p class="${w.left < QUOTA_LOW ? 'low' : ''}">${esc(w.label)}剩 <b>${w.left}%</b>${w.resetsAt ? `，${quotaTime(w.resetsAt)} 重置` : ''}</p>`;
}

/** 左側機台下方；還沒有任何一家回報時整塊不顯示 */
function renderQuota() {
  const list = Object.entries(state.quota || {});
  const box = $('quota');
  box.hidden = !list.length;
  setHtml(box, list.length ? `<h3>剩餘額度</h3>${list.map(([engine, q]) => `<div><h4>${esc(QUOTA_ENGINES[engine] || engine)} <small>${quotaTime(q.at)} 查的</small></h4>${q.windows.map(quotaLine).join('')}</div>`).join('')}` : '');
}
