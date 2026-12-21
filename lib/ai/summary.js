const fs = require('fs');
const path = require('path');
const { withSlot } = require('../infra/slots');
const { DATA_DIR } = require('../infra/paths');

const CACHE_DIR = path.join(DATA_DIR, 'summaries');
const UUID_RE = /^[0-9a-f-]{36}$/i;

const SUMMARY_VERSION = 'v2';

const SUMMARY_PROMPT = [
  '【會議室準備步驟】這段對話要帶進一場會議，請把它整理成摘要，交給接手的 AI 當作工作脈絡。接手的 AI 只看得到這份摘要，漏寫的事它就不知道。',
  '不要讀檔、不要執行任何指令，只根據這段對話本身回答。用繁體中文，3000 字以內，照下面格式：',
  '## 目標',
  '## 使用者親口講定的事\n（照使用者原話摘錄，每條附原話；數字、間隔、範圍、命名、不准用的做法都要列。沒有就寫「無」）',
  '## 使用者明確說不要的\n（照原話摘錄；沒有就寫「無」）',
  '## AI 提議、使用者還沒同意的\n（沒有就寫「無」）',
  '## 使用者提供的需求來源\n（使用者給的檔案、網址、貼上的文字，寫完整路徑或網址，標明哪些是使用者自己寫的、哪些是別的 AI 寫的）',
  '## 做到哪裡',
  '## 還沒定的事\n（資料從哪來、限流、排程、範圍這類還沒定案的都列出來，不准用「無」帶過，真的沒有要寫你核對過哪些）',
  '## 關鍵檔案、資料表或指令',
].join('\n');

/**
 * 摘要快取檔路徑；舊對話檔有更新時路徑會變，舊摘要自然失效
 * @param {import('../providers').Provider} provider
 * @param {string} id
 */
function cachePath(provider, id) {
  const file = provider.findSessionFile(id);
  if (!file) throw new Error(`找不到這場 ${provider.id} 舊對話（${id}）`);
  const st = fs.statSync(file);
  return path.join(CACHE_DIR, `${provider.id}_${id}_${Math.round(st.mtimeMs)}_${st.size}_${SUMMARY_VERSION}.md`);
}

/**
 * 回傳已存在的摘要；沒有或已過期回 null
 * @param {import('../providers').Provider} provider
 * @param {string} id
 */
function cachedSummary(provider, id) {
  const file = cachePath(provider, id);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/**
 * 讓原本那家 AI 接續自己的舊對話寫摘要，寫完刪掉這次產生的對話複本，摘要存檔重用
 * @param {object} opt
 * @param {import('../providers').Provider} opt.provider
 * @param {string} opt.id
 * @param {string} opt.cwd
 * @param {string} [opt.model]
 */
async function summarize({ provider, id, cwd, model }) {
  if (!UUID_RE.test(String(id))) throw new Error('舊對話 id 格式不對');
  const cached = cachedSummary(provider, id);
  if (cached) return { text: cached, cached: true, usage: null };
  const file = cachePath(provider, id);
  let res;
  try {
    res = await withSlot(() => provider.run({ cwd, prompt: SUMMARY_PROMPT, resumeId: null, forkFrom: id, model }));
  } catch (e) {
    if (e.sessionId) provider.deleteSession(e.sessionId);
    throw new Error(`整理舊對話摘要失敗：${e.message}`);
  }
  if (res.sessionId) provider.deleteSession(res.sessionId);
  const text = String(res.text || '').trim();
  if (!text) throw new Error('整理舊對話摘要失敗：AI 沒有回傳內容');
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  for (const old of fs.readdirSync(CACHE_DIR)) {
    if (old.startsWith(`${provider.id}_${id}_`)) fs.unlinkSync(path.join(CACHE_DIR, old));
  }
  fs.writeFileSync(file, text, 'utf8');
  return { text, cached: false, usage: res.usage || null };
}

module.exports = { summarize, cachedSummary };
