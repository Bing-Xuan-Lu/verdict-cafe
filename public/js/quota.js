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
 * @param {string} name 例如「5 小時」
 * @param {{left: number, resetsAt: number|null}} w
 */
function quotaLine(name, w) {
  if (w.resetsAt && w.resetsAt <= Date.now()) return `<p>${esc(name)}：已經重置，下次發言後更新</p>`;
  return `<p class="${w.left < QUOTA_LOW ? 'low' : ''}">${esc(name)}剩 <b>${w.left}%</b>${w.resetsAt ? `，${quotaTime(w.resetsAt)} 重置` : ''}</p>`;
}

/**
 * agy 的額度分成幾組，同一組還沒用到的收成一行；還沒用到時它回報的重置時間只是查詢當下加 5 小時，不顯示
 * @param {{label: string, left: number, resetsAt: number|null}[]} windows
 */
function quotaLines(windows) {
  const lines = [];
  const unused = new Map();
  for (const w of windows) {
    const [, group, span] = w.label.match(/^(.+?) (\d+ (?:小時|天))$/) || [];
    if (!group) lines.push(quotaLine(w.label, w));
    else {
      const name = group === 'Claude and GPT' ? 'agy 裡的 Claude 和 GPT' : group;
      if (w.left < 100) lines.push(quotaLine(`${name}：${span}`, w));
      else unused.set(name, [...(unused.get(name) || []), span]);
    }
  }
  for (const [name, spans] of unused) lines.push(`<p>${esc(name)}：${esc(spans.join('、'))}${spans.length > 1 ? '都' : ''}還沒用到</p>`);
  return lines.join('');
}

/** 左側機台下方；還沒有任何一家回報時整塊不顯示 */
function renderQuota() {
  const list = Object.entries(state.quota || {});
  const box = $('quota');
  box.hidden = !list.length;
  setHtml(box, list.length ? `<h3>剩餘額度</h3>${list.map(([engine, q]) => `<div><h4>${esc(QUOTA_ENGINES[engine] || engine)} <small>${quotaTime(q.at)} 查的</small></h4>${quotaLines(q.windows)}</div>`).join('')}` : '');
}
