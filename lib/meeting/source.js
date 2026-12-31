const nodeFs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SAID = '對話';
const ASK_LIMIT = 300;
const URL_RE = /^https?:\/\/\S+$/i;
const PICTURE_RE = /\.(png|jpe?g|webp|gif)$/i;
const LOOK_RE = /\.(png|jpe?g|webp|gif|html?)$/i;
const FATES = ['做到', '有結論', '還沒做', '延後', '縮小'];
const NEEDS_USER = ['延後', '縮小'];
const HOW_ASKS = '在 POST requirements 帶 asks，一條要求一個字串：「使用者原話｜對話」，或「需求檔裡的原文｜檔名」；有需求檔、提案圖就一起放 files';

const squeeze = (text) => String(text).replace(/<[^>]+>/g, '').replace(/[\s「」『』"“”*`]/g, '');
const cells = (line) => String(line).split('｜').map((x) => x.trim());

/**
 * 讀一份原稿：文字檔讀內容，圖片和網址只記位置，讓與會者自己打開看
 * @param {string} raw 檔案路徑或網址
 * @param {typeof import('fs')} [fs]
 * @returns {{path: string, text: string, picture?: boolean}}
 */
function readOriginal(raw, fs = nodeFs) {
  if (URL_RE.test(raw)) return { path: raw, text: '', picture: true };
  const full = path.resolve(raw);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`找不到原始需求檔：${raw}`);
  return PICTURE_RE.test(full) ? { path: full, text: '', picture: true } : { path: full, text: fs.readFileSync(full, 'utf8') };
}

/**
 * 會議室裡 AI 寫的報告和決議檔不能當成使用者的原稿，不然錯一次，後面每一場都拿錯的來比
 * @param {{path: string, text: string}[]} files
 * @param {string} meetingsDir AI 的報告與決議檔都放這裡
 */
function assertNotByAi(files, meetingsDir) {
  const home = `${path.resolve(meetingsDir)}${path.sep}`.toLowerCase();
  const wrong = files.filter((x) => x.path.toLowerCase().startsWith(home) || /^# 會議(決議|紀錄)：/.test(x.text));
  if (wrong.length) throw new Error(`這些是 AI 在會議裡寫的，不能當原始需求：${wrong.map((x) => x.path).join('、')}。改放 attachments（附件，只能參考），files 只放使用者自己寫的，或他親口說要照著做的`);
}

/**
 * 逐條讀使用者的要求；寫出自哪個檔的，要真的在那個檔裡找得到
 * @param {unknown} list 一條一個字串：「原話｜對話」或「原文｜檔名」
 * @param {{path: string, text: string}[]} files
 * @returns {{id: string, text: string, from: string}[]}
 */
function readAsks(list, files) {
  if (!Array.isArray(list)) throw new Error(`asks 要寫成陣列。${HOW_ASKS}`);
  return list.map((line, i) => {
    const [text = '', from = ''] = cells(line);
    const at = `asks 第 ${i + 1} 條「${String(line).slice(0, 40)}」`;
    if (squeeze(text).length < 2 || !from) throw new Error(`${at}要寫「原話｜對話」或「原文｜檔名」`);
    if (text.length > ASK_LIMIT) throw new Error(`${at}太長了，一條只放一件要求，最多 ${ASK_LIMIT} 字`);
    if (from === SAID) return { id: `R${i + 1}`, text, from };
    const file = files.find((x) => x.path === from || path.basename(x.path) === path.basename(from));
    if (!file) throw new Error(`${at}說出自「${from}」，但 files 裡沒有這個檔；是使用者在對話裡講的就寫「${SAID}」`);
    if (file.picture) throw new Error(`${at}出自圖片或網址，會議室對不了字。改寫使用者講的那句話，後面寫「${SAID}」`);
    if (!squeeze(file.text).includes(squeeze(text))) throw new Error(`${at}在 ${path.basename(file.path)} 裡找不到。要照原文抄，不能改寫或摘要`);
    return { id: `R${i + 1}`, text, from: path.basename(file.path) };
  });
}

/**
 * 給 AI 看的要求清單
 * @param {{id: string, text: string, from: string}[]} asks
 */
function asksText(asks) {
  return asks.map((x) => `- ${x.id}「${x.text}」（${x.from === SAID ? '使用者在對話裡說的' : `出自 ${x.from}`}）`).join('\n');
}

/**
 * 使用者的要求和附件，接在提示詞裡；附件跟原話不一樣時以原話為準
 * @param {{asks?: object[], attachments?: string[]}} source
 */
function sourceNote({ asks = [], attachments = [] }) {
  return [
    asks.length ? `使用者的要求，照原話抄的，不能改範圍、不能延後，做不到就提出來讓他決定：\n${asksText(asks)}` : '',
    attachments.length ? `附件，AI 整理的，只能參考；跟使用者的要求或原始需求不一樣時，以使用者的為準，並把不一樣的地方講出來：${attachments.join('、')}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * 版面要對照的那一份；一定要是使用者給的原稿，拿 AI 寫的規格來比，做歪了也會說一樣
 * @param {string} basis 驗收表的依據
 * @param {{files: {path: string}[], dir: string}} opt dir 是專案資料夾，依據可以寫相對路徑
 * @returns {{basis: string, url: string}} url 是瀏覽器打得開的位置
 */
function lookOf(basis, { files, dir }) {
  const name = basis.replace(/（[^（）]*）$/, '').trim();
  const full = URL_RE.test(name) ? name : path.resolve(dir, name);
  const file = files.find((x) => x.path.toLowerCase() === full.toLowerCase());
  if (!file) throw new Error(`版面的依據「${name}」不在原始需求檔裡。依據要是使用者給的提案圖、畫面草稿或網址，先放進 POST requirements 的 files`);
  if (!URL_RE.test(name) && !LOOK_RE.test(name)) throw new Error(`版面的依據「${name}」不是畫面。要寫提案圖（png、jpg、webp、gif）、草稿網頁（html）或網址`);
  return { basis: file.path, url: URL_RE.test(name) ? name : pathToFileURL(file.path).href };
}

/**
 * 使用者給的原稿裡，可以拿來比版面的
 * @param {{path: string}[]} files
 */
function pictureFiles(files) {
  return files.map((x) => x.path).filter((x) => URL_RE.test(x) || LOOK_RE.test(x));
}

/**
 * 結案時每一條要求的下落；一條都不能少，AI 想延後或縮小的要附使用者同意的原話，沒有就列給他決定
 * @param {unknown} list 一條一個字串：「R1｜做到｜在哪裡看得到」「R2｜延後｜原因｜使用者：「原話」」
 * @param {{id: string, text: string}[]} asks
 * @returns {{id: string, state: string, note: string, ok: string}[]}
 */
function readFates(list, asks) {
  const fates = (Array.isArray(list) ? list : []).map((line) => {
    const [id = '', state = '', note = '', ok = ''] = cells(line);
    const at = `results 的「${String(line).slice(0, 60)}」`;
    if (!asks.some((x) => x.id === id)) throw new Error(`${at}找不到這條要求，開頭要寫 ${asks.map((x) => x.id).join('、') || '要求的編號'}`);
    if (!FATES.includes(state)) throw new Error(`${at}第二格要寫：${FATES.join('、')}`);
    if (squeeze(note).length < 4) throw new Error(`${at}第三格要寫清楚：做到的寫在哪裡看得到，有結論的寫結論，其他的寫原因`);
    return { id, state, note, ok: NEEDS_USER.includes(state) && /「[^」]{2,}」/.test(ok) ? ok : '' };
  });
  const missing = asks.filter((x) => !fates.some((y) => y.id === x.id));
  if (missing.length) throw new Error(`還不能結案，使用者的這些要求沒有寫下落：\n${missing.map((x) => `- ${x.id}「${x.text}」`).join('\n')}\n在 results 逐條寫「R1｜做到｜在哪裡看得到」。可以寫的有 ${FATES.join('、')}；延後或縮小，第四格要附使用者同意的原話`);
  return asks.map((x) => fates.findLast((y) => y.id === x.id));
}

/**
 * AI 想延後或縮小、使用者還沒同意的
 * @param {{state: string, ok: string}[]|null} fates null 代表結束時沒有逐條對
 */
function notAgreed(fates) {
  return (fates || []).filter((x) => NEEDS_USER.includes(x.state) && !x.ok);
}

/**
 * 決議檔最前面的「你的要求」：每一條做了沒，AI 想延後或縮小的單獨列出來
 * @param {{id: string, text: string}[]} asks
 * @param {ReturnType<typeof readFates>|null} fates null 代表結束時沒有逐條對
 */
function fatesText(asks, fates) {
  if (!asks.length) return '';
  const rows = asks.map((x) => ({ ...x, ...(fates?.find((y) => y.id === x.id) || { state: '沒有對過', note: '結束會議時沒有逐條核對', ok: '' }) }));
  const open = notAgreed(rows);
  return [
    '## 你的要求，每一條做了沒',
    ...rows.map((x) => `- ${x.state}：「${x.text}」。${x.note}${x.ok ? `（${x.ok}）` : ''}`),
    ...(open.length ? ['', '### AI 想延後或縮小，你還沒同意的', ...open.map((x) => `- 「${x.text}」：想${x.state}，原因是${x.note}`)] : []),
  ].join('\n');
}

module.exports = { HOW_ASKS, readOriginal, assertNotByAi, readAsks, sourceNote, lookOf, pictureFiles, readFates, notAgreed, fatesText };
