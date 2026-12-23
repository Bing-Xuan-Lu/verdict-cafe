const fs = require('fs');
const path = require('path');
const { isInside, tidy, unquote, WRITE_RE } = require('./access');

const EDIT_RE = /^[ \t]*<<<EDIT[ \t]+(.+?)>>>[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*<<<TO>>>[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?[ \t]*<<<END>>>[ \t]*$/gm;
const DELETE_RE = /^[ \t]*<<<DELETE[ \t]+(.+?)>>>[ \t]*$/gm;
/** 放密碼或金鑰的檔名，* 代表任意字 */
const SECRET_GLOBS = ['.env*', '*.env', 'credentials', 'credentials*.json', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '*.pem', '*.key', '*.pfx', '*.p12', '*.ppk', '*.jks', '*.keystore', '.npmrc', '.netrc', '.git-credentials', '.pgpass'];
const SECRET_NAMES = SECRET_GLOBS.map((g) => new RegExp(`^${g.replace(/\./g, '\\.').replace(/\*/g, '.*')}$`, 'i'));

/**
 * 抓出回答裡要改專案檔案的內容，照寫的先後排；同一個檔可能前一段改過，下一段才接著改
 * @param {string} text
 * @returns {{block: string, raw: string, kind: 'edit'|'write'|'delete', from?: string, to?: string}[]}
 */
function parseChanges(text) {
  const s = String(text || '');
  const found = [
    ...[...s.matchAll(EDIT_RE)].map((m) => ({ at: m.index, block: m[0], raw: m[1], kind: 'edit', from: m[2], to: m[3] })),
    ...[...s.matchAll(WRITE_RE)].map((m) => ({ at: m.index, block: m[0], raw: m[1], kind: 'write', to: m[2] })),
    ...[...s.matchAll(DELETE_RE)].map((m) => ({ at: m.index, block: m[0], raw: m[1], kind: 'delete' })),
  ].sort((a, b) => a.at - b.at);
  // 要寫進檔案的內容裡剛好有另一種標記時，外面那一段才算數
  let end = 0;
  return found.filter((x) => {
    if (x.at < end) return false;
    end = x.at + x.block.length;
    return true;
  });
}

/**
 * 這個檔能不能讓 AI 改；不能就丟出原因
 * @param {string} raw
 * @param {string} dir 專案資料夾
 * @returns {string} 相對專案資料夾的路徑，一律用 /；專案資料夾本身是空字串
 */
function projectFile(raw, dir) {
  const file = path.resolve(dir, unquote(raw));
  if (!isInside(file, tidy(dir))) throw new Error(`只能改這個專案裡的檔：${file}`);
  // 連結會把看起來在專案裡的路徑帶到外面，所以要看實際位置
  let real = file;
  while (!fs.existsSync(real)) real = path.dirname(real);
  if (!isInside(fs.realpathSync.native(real), fs.realpathSync.native(dir))) throw new Error(`這個路徑其實連到專案外面，不能改：${file}`);
  const rel = path.relative(dir, file).split(path.sep).join('/');
  const parts = rel.split('/');
  // Windows 會忽略結尾的點和空白，冒號是附加資料流，~1 是短檔名，都能繞過下面的檔名檢查
  if (parts.some((x) => /:|[. ]$|~\d/.test(x))) throw new Error(`不接受這種檔名：${rel}`);
  if (parts.some((x) => x.toLowerCase() === '.git')) throw new Error(`不能改 .git 裡的東西：${rel}`);
  if (parts.some((x) => SECRET_NAMES.some((re) => re.test(x)))) throw new Error(`這是放密碼或金鑰的檔，不能改：${rel}`);
  return rel;
}

const LISTED_RE = /(?:`[^`]+`|"[^"]+"|「[^」]+」|[^、，,；;])+/g;
const WORD_RE = /`[^`]+`|"[^"]+"|「[^」]+」|\S+/g;
const QUOTE_RE = /[`"「]/;
const FILE_EXT_RE = /\.[a-z]\w*$/i;

/**
 * 用空白隔開的幾個檔名拆開；空白也可能是檔名的一部分，看不出來就請主持人分行，不猜
 * @param {string} chunk
 * @param {(p: string) => boolean} there 專案裡有沒有這個檔案或資料夾
 */
function splitWords(chunk, there) {
  const whole = unquote(chunk);
  if (!whole) return [];
  const words = chunk.match(WORD_RE);
  if (words.length === 1 || there(whole)) return [whole];
  if (QUOTE_RE.test(chunk)) return words.map(unquote);
  if (words.every(there) || words.every((w) => FILE_EXT_RE.test(w))) return words;
  if (words.some(there)) throw new Error(`看不出「${whole}」是一個檔還是好幾個。一行寫一個，或把有空白的檔名用引號包起來`);
  return [whole];
}

/**
 * 把一行拆成一個個檔案或資料夾；「a/b.php、c.php」的 c.php 省略了資料夾，算在 a 底下
 * @param {string} line
 * @param {string} dir 專案資料夾
 * @returns {string[]}
 */
function splitPaths(line, dir) {
  const there = (p) => fs.existsSync(path.resolve(dir, p));
  const whole = unquote(line);
  if (there(whole)) return [whole];
  let folder = '';
  return (String(line).match(LISTED_RE) || []).flatMap((chunk) => splitWords(chunk, there)).map((part) => {
    if (/[\\/]/.test(part)) {
      folder = /[\\/]$/.test(part) ? part : path.dirname(part);
      return part;
    }
    if (!folder) return part;
    const beside = path.join(folder, part);
    if (!there(part)) return beside;
    if (there(beside)) throw new Error(`「${part}」有兩個：專案最外層和 ${folder} 裡都有。請寫完整路徑`);
    return part;
  });
}

/**
 * @param {string} rel
 * @param {string[]} scope 檔案或資料夾，相對專案資料夾；空字串代表整個專案
 */
function inScope(rel, scope) {
  const target = rel.toLowerCase();
  return scope.some((s) => !s || target === s.toLowerCase() || target.startsWith(`${s.toLowerCase()}/`));
}

/**
 * @param {string} text
 */
function lf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

/**
 * 換行統一之後的位置，換算回原始內容的位置
 * @param {string} raw
 * @param {number} at
 */
function rawOffset(raw, at) {
  let i = 0;
  for (let n = 0; n < at; n++) i += raw[i] === '\r' && raw[i + 1] === '\n' ? 2 : 1;
  return i;
}

/**
 * 算出改完的內容；原文一定要剛好出現一次，找不到或有好幾處都不猜
 * @param {Buffer|null} current 檔案現在的內容，沒有這個檔是 null
 * @param {{kind: string, from?: string, to?: string}} change
 * @returns {Buffer|null} null 是刪掉
 */
function changedContent(current, { kind, from, to }) {
  if (kind === 'write') {
    if (current) throw new Error('這個檔已經有了，要用 <<<EDIT>>> 只改需要的那一段');
    const body = lf(to);
    return Buffer.from(body.endsWith('\n') ? body : `${body}\n`, 'utf8');
  }
  if (!current) throw new Error('沒有這個檔；要新增檔案用 <<<WRITE>>>');
  if (kind === 'delete') return null;
  const raw = current.toString('utf8');
  if (!Buffer.from(raw, 'utf8').equals(current)) throw new Error('這個檔不是 UTF-8 文字檔，會議室改了會變亂碼，請主持人自己改');
  const text = lf(raw);
  const target = lf(from);
  if (!target.trim()) throw new Error('沒有寫原文，不知道要改哪裡');
  const start = text.indexOf(target);
  if (start < 0) throw new Error('找不到這段原文，要跟檔案裡一字不差');
  if (text.indexOf(target, start + 1) >= 0) throw new Error('這段原文出現不只一次，請多抄前後幾行，讓它只找得到一處');
  const wholeLines = (start === 0 || text[start - 1] === '\n') && text[start + target.length] === '\n';
  const end = start + target.length + (!to && wholeLines ? 1 : 0);
  const next = raw.includes('\r\n') ? lf(to).replace(/\n/g, '\r\n') : lf(to);
  return Buffer.from(raw.slice(0, rawOffset(raw, start)) + next + raw.slice(rawOffset(raw, end)), 'utf8');
}

module.exports = { SECRET_GLOBS, parseChanges, projectFile, splitPaths, inScope, changedContent };
