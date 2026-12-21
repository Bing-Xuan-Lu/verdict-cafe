const { providers } = require('../providers');

let cache = [];

/**
 * 各家 AI 同時檢查（找指令、確認登入、讀模型清單），結果存起來給 detectEngines 用
 */
async function refreshEngines() {
  cache = await Promise.all(providers.all().map(async (p) => {
    const state = await p.detect();
    const models = state.runnable && state.loggedIn ? await p.listModels() : null;
    return { id: p.id, label: p.productName, shortLabel: p.label, supported: true, ...state, models };
  }));
  return cache;
}

/**
 * 回傳最近一次檢查結果；還沒檢查完時回空陣列
 */
function detectEngines() {
  return cache;
}

/**
 * @param {string} id
 */
function engineOf(id) {
  return cache.find((e) => e.id === id);
}

/**
 * 檢查與會者選的模型是不是這家 AI 目前提供的
 * @param {string} id
 * @param {string} [model]
 */
function validateModel(id, model) {
  const m = engineOf(id)?.models;
  if (!m) return;
  if (model && !m.options.some((o) => o.value === model)) {
    throw new Error(`${id} 目前沒有「${model}」這個模型（清單來源：${m.source}），請重新整理頁面再選`);
  }
}

/**
 * @param {string} id
 */
function isUsable(id) {
  const e = engineOf(id);
  return Boolean(e && e.runnable && e.loggedIn);
}

/**
 * 這家 AI 不能用的原因，給錯誤訊息用
 * @param {string} id
 */
function unusableReason(id) {
  const e = engineOf(id);
  return !e ? '會議室不支援' : !e.installed ? '沒安裝' : e.error || '會議室還不支援';
}

/**
 * 這家 AI 的會議室建議模型（用來整理舊對話摘要）
 * @param {string} id
 */
function recommendedModel(id) {
  return engineOf(id)?.models?.recommended || '';
}

module.exports = { refreshEngines, detectEngines, isUsable, unusableReason, validateModel, recommendedModel };
