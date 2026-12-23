/**
 * @typedef {object} QuotaWindow 一段額度
 * @property {string} label 例如「5 小時」
 * @property {number} left 剩下幾 %
 * @property {number|null} resetsAt 重置時間（毫秒）；沒回報是 null
 */

const NAMES = { five_hour: '5 小時', seven_day: '7 天', '5h': '5 小時', weekly: '7 天' };

const byEngine = new Map();
let listener = () => {};

/**
 * @param {number} fraction 剩下的比例 0～1
 */
function percent(fraction) {
  return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

/**
 * 額度是整個帳號的，跟哪一場會議無關，所以只記每一家最後一次回報的值
 * @param {string} engine
 * @param {QuotaWindow[]} windows 空的代表這次沒拿到，保留上次的
 */
function set(engine, windows) {
  if (!windows.length) return;
  byEngine.set(engine, { windows, at: Date.now() });
  listener();
}

/** @returns {Record<string, {windows: QuotaWindow[], at: number}>} */
function all() {
  return Object.fromEntries(byEngine);
}

/**
 * @param {() => void} fn
 */
function onChange(fn) {
  listener = fn;
}

/**
 * Claude Code 輸出裡 rate_limit_event 的內容；utilization 是用掉的比例
 * @param {any} info
 * @returns {QuotaWindow[]}
 */
function fromClaude(info) {
  return Object.entries(info?.unifiedWindows || {})
    .filter(([, w]) => typeof w.utilization === 'number')
    .map(([key, w]) => ({ label: NAMES[key] || key, left: percent(1 - w.utilization), resetsAt: w.resetsAt ? w.resetsAt * 1000 : null }));
}

/**
 * agy usage --output-format json 的結果
 * @param {any} json
 * @returns {QuotaWindow[]}
 */
function fromAgy(json) {
  return (json?.command?.data?.groups || []).flatMap((group) => (group.buckets || [])
    .filter((b) => typeof b.remaining_fraction === 'number')
    .map((b) => ({
      label: `${group.name.replace(/ models$/i, '')} ${NAMES[b.window] || b.window}`,
      left: percent(b.remaining_fraction),
      resetsAt: Date.parse(b.reset_time) || null,
    })));
}

/**
 * Codex 對話檔裡 token_count 事件的 rate_limits；used_percent 是用掉的百分比
 * @param {any} limits
 * @returns {QuotaWindow[]}
 */
function fromCodex(limits) {
  return [limits?.primary, limits?.secondary]
    .filter((w) => typeof w?.used_percent === 'number')
    .map((w) => {
      const hours = Math.round((w.window_minutes || 0) / 60);
      const label = !hours ? '額度' : hours < 24 ? `${hours} 小時` : `${Math.round(hours / 24)} 天`;
      return { label, left: percent(1 - w.used_percent / 100), resetsAt: w.resets_at ? w.resets_at * 1000 : null };
    });
}

module.exports = { set, all, onChange, fromClaude, fromAgy, fromCodex };
