const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');

const BASE_FILE = path.join(DATA_DIR, 'allowed-dirs.json');
const QUOTED_RE = /["'「『]([A-Za-z]:[\\/][^"'」』\r\n]*)["'」』]/g;
const BARE_RE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|*?，。；、！？（）「」『』【】]*/g;
const TRAILING_RE = /[^\x00-\x7F]+$|[.,;:!?)\]}>]+$/;

/**
 * 路徑統一成絕對路徑、拿掉結尾斜線，比對時不分大小寫
 * @param {string} p
 */
function tidy(p) {
  const r = path.resolve(String(p).trim());
  return r.length > 3 ? r.replace(/[\\/]+$/, '') : r;
}

/**
 * @param {string} child
 * @param {string} parent
 */
function isInside(child, parent) {
  const c = child.toLowerCase();
  const p = parent.toLowerCase().replace(/[\\/]+$/, '');
  return c === p || c.startsWith(p + path.sep);
}

/**
 * 讀常駐白名單：data/allowed-dirs.json 加上環境變數 MEET_ALLOWED_DIRS（分號分隔）
 */
function baseDirs() {
  let saved = [];
  try { saved = JSON.parse(fs.readFileSync(BASE_FILE, 'utf8')).dirs || []; } catch { saved = []; }
  const fromEnv = String(process.env.MEET_ALLOWED_DIRS || '').split(';').filter(Boolean);
  return dedupe([...fromEnv, ...saved].map(tidy));
}

/**
 * 存常駐白名單，不存在的資料夾或整顆磁碟會被拒絕
 * @param {string[]} dirs
 */
function saveBaseDirs(dirs) {
  const clean = [];
  for (const raw of dirs.map((d) => String(d).trim()).filter(Boolean)) {
    const d = tidy(raw);
    if (isDriveRoot(d)) throw new Error(`不能把整顆磁碟加進白名單：${raw}`);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error(`資料夾不存在：${raw}`);
    clean.push(d);
  }
  fs.mkdirSync(path.dirname(BASE_FILE), { recursive: true });
  fs.writeFileSync(BASE_FILE, JSON.stringify({ dirs: dedupe(clean) }, null, 2), 'utf8');
  return baseDirs();
}

/**
 * @param {string} d
 */
function isDriveRoot(d) {
  return /^[A-Za-z]:[\\/]?$/.test(d);
}

/**
 * @param {string[]} dirs
 */
function dedupe(dirs) {
  const seen = new Set();
  return dirs.filter((d) => {
    const k = d.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 路徑後面黏著中文或標點時（例如「D:\a\docs裡面」）逐段去掉再試；檔案就授權它所在的資料夾
 * @param {string} raw
 */
function resolveExisting(raw) {
  let p = raw;
  for (let i = 0; i < 3 && p; i++) {
    const d = tidy(p);
    if (fs.existsSync(d)) return fs.statSync(d).isDirectory() ? d : path.dirname(d);
    const next = p.replace(TRAILING_RE, '');
    if (next === p) break;
    p = next;
  }
  return null;
}

/**
 * 從主持人的訊息抓出 Windows 絕對路徑，分成找得到的資料夾、找不到的、整顆磁碟（不授權）
 * @param {string} text
 */
function pathsIn(text) {
  const raws = [];
  const s = String(text || '');
  for (const m of s.matchAll(QUOTED_RE)) raws.push(m[1]);
  const unquoted = s.replace(QUOTED_RE, ' ');
  for (const m of unquoted.matchAll(BARE_RE)) raws.push(m[0]);
  const found = [];
  const missing = [];
  const roots = [];
  for (const raw of raws) {
    if (isDriveRoot(raw.replace(TRAILING_RE, ''))) { roots.push(raw); continue; }
    const d = resolveExisting(raw);
    if (d) found.push(d);
    else if (!fs.existsSync(path.dirname(tidy(raw.replace(TRAILING_RE, ''))))) missing.push(raw);
  }
  return { found: dedupe(found), missing: [...new Set(missing)], roots: [...new Set(roots)] };
}

const READ_REQ_RE = /^[ \t]*<<<REQUEST_READ[ \t]+(.+?)>>>[ \t]*$/gm;
const WRITE_RE = /^[ \t]*<<<WRITE[ \t]+(.+?)>>>[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*<<<END>>>[ \t]*$/gm;
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

/**
 * 從 AI 回答抓出讀取申請與代寫區塊；block 是原文，用來在顯示時換成處理結果
 * @param {string} text
 */
function parseRequests(text) {
  const s = String(text || '');
  const writes = [...s.matchAll(WRITE_RE)].map((m) => ({ block: m[0], raw: m[1].trim(), content: m[2] }));
  const reads = [...s.matchAll(READ_REQ_RE)].map((m) => ({ block: m[0], raw: m[1].trim() }));
  return { reads, writes };
}

/**
 * @param {string} raw
 */
function unquote(raw) {
  return String(raw).trim().replace(/^["'`「]+|["'`」]+$/g, '');
}

/**
 * 代寫的目標檔：相對路徑以與會者的專案資料夾為準，只收 .md
 * @param {string} raw
 * @param {string} baseDir
 */
function resolveTarget(raw, baseDir) {
  const file = path.resolve(baseDir, unquote(raw));
  if (!/\.md$/i.test(file)) throw new Error(`只能寫 .md 檔：${file}`);
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) throw new Error(`這是資料夾不是檔案：${file}`);
  return file;
}

/**
 * 讀取申請的目標資料夾；給檔案就換成它所在的資料夾，不存在或整顆磁碟回 null
 * @param {string} raw
 * @param {string} baseDir
 */
function resolveExistingDir(raw, baseDir) {
  const d = tidy(path.resolve(baseDir, unquote(raw)));
  if (isDriveRoot(d) || !fs.existsSync(d)) return null;
  return fs.statSync(d).isDirectory() ? d : path.dirname(d);
}

/**
 * 代寫 .md；檔案已存在先把舊版備份到 data/backups
 * @param {string} file
 * @param {string} content
 */
function writeMd(file, content) {
  if (fs.existsSync(file)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const t = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
    const name = `${stamp}_${file.replace(/[\\/:]+/g, '_')}`;
    fs.copyFileSync(file, path.join(BACKUP_DIR, name));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content.endsWith('\n') ? content : content + '\n', 'utf8');
}

module.exports = { WRITE_RE, unquote, baseDirs, saveBaseDirs, pathsIn, isInside, tidy, parseRequests, resolveTarget, resolveExistingDir, writeMd };
