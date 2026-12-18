const fs = require('fs');
const os = require('os');
const path = require('path');
const { withSlot } = require('./slots');

const CACHE_DIR = path.join(__dirname, '..', 'data', 'summaries');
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
 * 找出舊對話檔的位置，用來判斷摘要是否過期
 * @param {'claude'|'codex'|'agy'} engine
 * @param {string} id
 */
function sourceFile(engine, id) {
  const home = os.homedir();
  const find = (dir, match) => {
    if (!fs.existsSync(dir)) return null;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const hit = find(full, match);
        if (hit) return hit;
      } else if (match(e.name)) return full;
    }
    return null;
  };
  if (engine === 'claude') return find(path.join(home, '.claude', 'projects'), (n) => n === `${id}.jsonl`);
  if (engine === 'codex') return find(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions'), (n) => n.startsWith('rollout-') && n.endsWith(`${id}.jsonl`));
  if (engine === 'agy') {
    const f = path.join(home, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`);
    return fs.existsSync(f) ? f : null;
  }
  return null;
}

/**
 * 摘要快取檔路徑；舊對話檔有更新時路徑會變，舊摘要自然失效
 * @param {'claude'|'codex'|'agy'} engine
 * @param {string} id
 */
function cachePath(engine, id) {
  const file = sourceFile(engine, id);
  if (!file) throw new Error(`找不到這場 ${engine} 舊對話（${id}）`);
  const st = fs.statSync(file);
  return path.join(CACHE_DIR, `${engine}_${id}_${Math.round(st.mtimeMs)}_${st.size}_${SUMMARY_VERSION}.md`);
}

/**
 * 回傳已存在的摘要；沒有或已過期回 null
 * @param {'claude'|'codex'|'agy'} engine
 * @param {string} id
 */
function cachedSummary(engine, id) {
  const file = cachePath(engine, id);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/**
 * 讓原本那家 AI 接續自己的舊對話寫摘要，寫完刪掉這次產生的對話複本，摘要存檔重用
 * @param {object} opt
 * @param {'claude'|'codex'|'agy'} opt.engine
 * @param {string} opt.id
 * @param {string} opt.cwd
 * @param {{run: Function, remove: Function}} opt.runner
 * @param {string} [opt.model]
 */
async function summarize({ engine, id, cwd, runner, model }) {
  if (!UUID_RE.test(String(id))) throw new Error('舊對話 id 格式不對');
  const cached = cachedSummary(engine, id);
  if (cached) return { text: cached, cached: true, usage: null };
  const file = cachePath(engine, id);
  let res;
  try {
    res = await withSlot(() => runner.run({ cwd, prompt: SUMMARY_PROMPT, resumeId: null, forkFrom: id, model }));
  } catch (e) {
    if (e.sessionId) runner.remove(e.sessionId);
    throw new Error(`整理舊對話摘要失敗：${e.message}`);
  }
  if (res.sessionId) runner.remove(res.sessionId);
  const text = String(res.text || '').trim();
  if (!text) throw new Error('整理舊對話摘要失敗：AI 沒有回傳內容');
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  for (const old of fs.readdirSync(CACHE_DIR)) {
    if (old.startsWith(`${engine}_${id}_`)) fs.unlinkSync(path.join(CACHE_DIR, old));
  }
  fs.writeFileSync(file, text, 'utf8');
  return { text, cached: false, usage: res.usage || null };
}

module.exports = { summarize, cachedSummary };
