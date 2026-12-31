const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { shootPage } = require('../infra/browser');

const FOLDER = '並排截圖';
const STATE_FILE = '看過的版面.json';
const SIDE_WIDTH = 700;
/** 使用者沒有給提案或草稿時，沒有東西可以並排，還是要給他看過第一頁 */
const NO_BASIS = '沒有原稿';

/**
 * 同一組提案放在同一個資料夾或同一個網址底下；看過其中一頁，其他頁就可以接著做
 * @param {string} basis
 */
function setOf(basis) {
  if (/^https?:/i.test(basis)) return new URL('.', basis).href.toLowerCase();
  return basis.replace(/[\\/][^\\/]*$/, '').toLowerCase();
}

/**
 * 使用者說一次可以算到哪裡：有原稿的算整組提案；沒有原稿的彼此長相無關，只算這次改到的檔
 * @param {{bases: string[], files?: string[]}} page
 */
function keysOf({ bases, files = [] }) {
  return [...new Set(bases.flatMap((x) => (x === NO_BASIS ? files.map((name) => `${NO_BASIS}｜${name}`) : [setOf(x)])))];
}

/**
 * 跟使用者講是哪一頁時用的名稱
 * @param {{title?: string, files?: string[]}} page
 */
function lookName({ title = '', files = [] }) {
  return title ? `「${title}」` : files.join('、') || '第一頁';
}

/**
 * 左邊是網站現在的樣子，右邊是使用者的原稿，拼成一張圖
 * @param {{shot: string, basis: string, file: string}} opt
 */
async function joinPictures({ shot, basis, file }) {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'meet-look-'));
  const page = path.join(dir, 'look.html');
  const side = (title, src) => `<figure><figcaption>${title}</figcaption><img src="${src}"></figure>`;
  nodeFs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>body{margin:0;display:flex;gap:20px;padding:20px;background:#fff;align-items:flex-start;font:bold 24px sans-serif}figure{margin:0;width:${SIDE_WIDTH}px}figcaption{padding:8px 0}img{width:100%;border:1px solid #999}</style>${side('網站現在的樣子', pathToFileURL(shot).href)}${side('你給的原稿', basis)}`);
  try {
    await shootPage({ url: pathToFileURL(page).href, width: SIDE_WIDTH * 2 + 60, file });
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 版面的並排截圖，以及使用者看過哪一組；存成檔案，重開一間會議室也算數 */
class Looks {
  /**
   * @param {{homeOf: (dir: string) => string}} opt homeOf 是這個專案在會議室裡放檔的資料夾
   */
  constructor({ homeOf }) {
    this.homeOf = homeOf;
  }

  /**
   * 這個專案的截圖放哪裡
   * @param {string} dir 專案資料夾
   */
  folder(dir) {
    return path.join(this.homeOf(dir), FOLDER);
  }

  /**
   * @param {string} dir
   * @returns {{seen: {set: string, words: string, at: number}[], waiting: {bases: string[], pictures: string[], version: string, words: string, matches: number[], files?: string[], url?: string, title?: string, goal?: string, shot?: string}|null}}
   */
  read(dir) {
    const file = path.join(this.folder(dir), STATE_FILE);
    return nodeFs.existsSync(file) ? JSON.parse(nodeFs.readFileSync(file, 'utf8')) : { seen: [], waiting: null };
  }

  /**
   * @param {string} dir
   * @param {object} state
   */
  save(dir, state) {
    nodeFs.mkdirSync(this.folder(dir), { recursive: true });
    const file = path.join(this.folder(dir), STATE_FILE);
    nodeFs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 1), 'utf8');
    nodeFs.renameSync(`${file}.tmp`, file);
  }

  /**
   * 拼好一條版面的並排圖
   * @param {{dir: string, name: string, shot: string, look: {url: string}, width?: number}} opt
   * @returns {Promise<string>} 並排圖的位置
   */
  async compare({ dir, name, shot, look, width }) {
    const file = path.join(this.folder(dir), `${name}_並排.png`);
    let basis = look.url;
    if (!/\.(png|jpe?g|webp|gif)$/i.test(look.url)) {
      const own = path.join(this.folder(dir), `${name}_原稿.png`);
      await shootPage({ url: look.url, width, file: own });
      basis = pathToFileURL(own).href;
    }
    await joinPictures({ shot, basis, file });
    return file;
  }

  /**
   * 這幾份原稿裡，使用者還沒看過成品的
   * @param {string} dir
   * @param {string[]} bases
   */
  unseen(dir, bases) {
    const { seen } = this.read(dir);
    return bases.filter((x) => !seen.some((y) => y.set === setOf(x)));
  }

  /**
   * 第一頁做好了，等使用者看；同一組已經看過、或已經在等同一張圖，就不用再講一次
   * @param {string} dir
   * @param {{bases: string[], pictures: string[], match?: number, version?: string, files?: string[], url?: string, title?: string, goal?: string, shot?: string}} page match 是哪一場做的，使用者換了一場才回答也算得回去；version 是檔案內容的記號，沒有並排圖時靠它知道重做過了；files 之後的是讓使用者認得出是哪一頁：改到畫面的檔、網址、頁面標題、這次的目標、沒有原稿時的網站截圖
   * @returns {{tell: boolean, joined: boolean}} tell 要不要告訴使用者來看，joined 這一場是不是第一次交出這一頁
   */
  hold(dir, { bases, pictures, match, version = '', files = [], url = '', title = '', goal = '', shot = '' }) {
    const state = this.read(dir);
    const old = state.waiting;
    const hidesPicture = Boolean(old) && bases.includes(NO_BASIS) && !old.bases.includes(NO_BASIS);
    const seen = new Set(state.seen.map((x) => x.set));
    if (hidesPicture || keysOf({ bases, files }).every((x) => seen.has(x))) return { tell: false, joined: false };
    const same = Boolean(old) && String(old.bases) === String(bases) && String(old.pictures) === String(pictures) && old.version === version;
    const matches = old?.matches || [];
    const joined = Boolean(match) && !matches.includes(match);
    if (!same || joined) this.save(dir, { ...state, waiting: { bases, pictures, version, files, url, title, goal, shot, words: same ? old.words : '', matches: joined ? [...matches, match] : matches } });
    return { tell: !same, joined };
  }

  /**
   * 使用者看完說可以或不對
   * @param {string} dir
   * @param {{ok: boolean, words: string}} answer
   * @returns {number[]} 這個回答算在哪幾場：可以算每一場做過這頁的；不對只算最後改的那場，還沒重做又說一次不重複算
   */
  answer(dir, { ok, words }) {
    const { seen, waiting } = this.read(dir);
    if (!waiting) throw new Error('現在沒有等使用者看的版面');
    const added = keysOf(waiting).map((set) => ({ set, words, at: Date.now() }));
    this.save(dir, ok ? { seen: [...seen, ...added], waiting: null } : { seen, waiting: { ...waiting, words } });
    const matches = waiting.matches || [];
    if (ok) return matches;
    return waiting.words ? [] : matches.slice(-1);
  }
}

module.exports = { Looks, NO_BASIS, lookName };
