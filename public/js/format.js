/**
 * @param {number} ms
 */
function timeOf(ms) {
  return new Date(ms).toLocaleTimeString('zh-TW', { hour12: false });
}

/**
 * 幾分幾秒，例如 1:05
 * @param {number} ms
 */
function fmtClock(ms) {
  return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
}

/**
 * @param {number} n
 */
function fmtTokens(n) {
  if (n >= 1e4) return `${Number((n / 1e4).toFixed(n >= 1e6 ? 0 : 1))} 萬`;
  return (n >= 1e3 ? Math.round(n / 100) * 100 : Math.round(n || 0)).toLocaleString('en-US');
}

/**
 * 跟用量上限比的數字，算法要和伺服器的 billed 一致，畫面上的「約夠幾則」才會準
 * @param {{context?: number, output?: number, cacheRead?: number}} [u]
 */
function billedTokens(u) {
  const repeat = u?.cacheRead || 0;
  return Math.round((u?.context || 0) - repeat + (u?.output || 0) + repeat * 0.1);
}

/**
 * 滑鼠停在用量上才看得到的明細
 * @param {object} u
 * @param {string} [whose] 整場合計只有 Claude 報得出金額，要標明才不會被當成全部 AI 的總和
 */
function fmtUsageDetail(u, whose = '') {
  if (!billedTokens(u)) return '';
  const repeat = u.cacheRead || 0;
  const cost = u.costUsd != null ? `。${whose}約 US$${u.costUsd.toFixed(u.costUsd < 0.1 ? 3 : 2)}（照 API 價格估計）` : '';
  return `新讀 ${fmtTokens(u.context - repeat)}、寫出 ${fmtTokens(u.output)}、重讀 ${fmtTokens(repeat)}（只算一成）${cost}`;
}

/**
 * 只給一個數字，算法跟用量上限相同，才能直接比
 * @param {object} u
 */
function fmtUsage(u) {
  return billedTokens(u) ? `用量 ${fmtTokens(billedTokens(u))}` : '';
}

/**
 * @param {number} ms
 */
function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return [h && `${h} 小時`, (h || m) && `${m} 分`, !h && `${s % 60} 秒`].filter(Boolean).join(' ');
}
