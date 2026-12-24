const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PAGE_RE = /\.(php|aspx|cshtml)$/i;
const SKIP_RE = /^(vendor|node_modules|libs?|plugins?|uploads?|\..*|.*(_bk|_bak|oldver.*))$/i;
/** 這些資料夾放共用檔，不是一個單元，檔名本來就各取各的 */
const SHARED_RE = /^(includes?|api|ajax|common|shared|css|js|images?|img|fonts?|lang|config|cls|models?|tools?|cron|tests?)$/i;
/** 這幾天內才提交的檔不算慣例，不然第一支取錯名，後面照抄就會被當成正確的 */
const BASELINE_DAYS = 3;
const MIN_UNITS = 4;
const MIN_COMMON_NAMES = 3;
const MAX_ODD_RATIO = 0.35;
const SAME_USE = [
  ['del', 'delete', 'remove', 'destroy'],
  ['change_order', 'order', 'sort', 'reorder', 'swap', 'change_sort', 'update_order', 'update_sort'],
  ['add', 'create', 'insert', 'new'],
  ['edit', 'modify'],
  ['update', 'save', 'store'],
  ['list', 'index'],
];

/**
 * 不在 git 裡或指令失敗就回空字串，等於沒有慣例可比
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: dir, encoding: 'utf8', timeout: 8000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/**
 * 檔名裡的單元名稱換成同一個記號，member_list.php 和 order_list.php 才算同一種寫法
 * @param {string} name
 * @param {string} unit 單元資料夾的名稱
 */
function genericName(name, unit) {
  return unit.length < 3 ? name.toLowerCase() : name.toLowerCase().split(unit.toLowerCase()).join('{單元}');
}

/**
 * 同一層的其他單元，每種檔名各有幾個單元在用
 * @param {string} dir 專案資料夾
 * @param {string} parent 單元的上一層，相對專案資料夾
 * @param {string} ext
 * @returns {{units: number, counts: Map<string, number>}}
 */
function usedNames(dir, parent, ext) {
  const units = new Map();
  const rev = git(dir, ['rev-list', '-1', `--before=${BASELINE_DAYS}.days.ago`, 'HEAD']);
  const files = rev ? git(path.join(dir, parent), ['ls-tree', '-r', '--name-only', rev, '.']).split('\n') : [];
  for (const parts of files.map((x) => x.split('/'))) {
    const [unit, name] = parts;
    if (parts.length !== 2 || SHARED_RE.test(unit) || name.startsWith('_') || !name.toLowerCase().endsWith(ext)) continue;
    units.set(unit, (units.get(unit) || new Set()).add(genericName(name, unit)));
  }
  const counts = new Map();
  for (const names of units.values()) for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
  return { units: units.size, counts };
}

/**
 * 檔名多半各取各的就不算有慣例，不拿來要求新檔
 * @param {{units: number, counts: Map<string, number>}} used
 */
function hasConvention({ units, counts }) {
  const values = [...counts.values()];
  const odd = values.filter((n) => n === 1).length;
  const total = values.reduce((sum, n) => sum + n, 0);
  return units >= MIN_UNITS && values.filter((n) => n >= 3).length >= MIN_COMMON_NAMES && odd / total <= MAX_ODD_RATIO;
}

/**
 * 兩個檔名是不是同一種用途：只差底線、只差一個字母，或意思相同
 * @param {string} name
 * @param {string} known
 */
function sameUse(name, known) {
  const [a, b] = [name, known].map((x) => x.replace(/\.\w+$/, '').replace('{單元}', '').replace(/^[_-]+|[_-]+$/g, ''));
  if (!a || !b) return false;
  return a.replace(/[_-]/g, '') === b.replace(/[_-]/g, '') || oneLetterApart(a, b) || SAME_USE.some((g) => g.includes(a) && g.includes(b));
}

/**
 * @param {string} a
 * @param {string} b
 */
function oneLetterApart(a, b) {
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1 || /\d/.test(a + b)) return false;
  let head = 0;
  while (head < a.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < Math.min(a.length, b.length) - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  return Math.max(a.length, b.length) - head - tail <= 1;
}

/**
 * 新檔案的名字有沒有照同一層的舊單元取
 * @param {string} rel 相對專案資料夾的路徑，用 / 隔開
 * @param {string} dir 專案資料夾
 * @returns {{key: string, near: boolean, note: string}|null} 照舊的取、或沒有慣例可比就回 null；near 代表同一種用途已經有既有名字
 */
function checkNewFile(rel, dir) {
  const parts = rel.split('/');
  const [unit, file] = parts.slice(-2);
  const parent = parts.slice(0, -2).join('/');
  if (!parent || !PAGE_RE.test(file) || file.startsWith('_') || SHARED_RE.test(unit)) return null;
  if (parts.slice(0, -1).some((x) => SKIP_RE.test(x)) || fs.existsSync(path.join(dir, rel))) return null;
  const used = usedNames(dir, parent, path.extname(file).toLowerCase());
  const name = genericName(file, unit);
  if (!hasConvention(used) || used.counts.has(name)) return null;
  const known = [...used.counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  const near = known.filter(([x]) => sameUse(name, x));
  const list = (near.length ? near.slice(0, 4) : known.slice(0, 8)).map(([x, n]) => `${x.replace('{單元}', unit)}（${n} 個單元）`).join('、');
  return {
    key: `${parent}/${name}`.toLowerCase(), near: near.length > 0,
    note: near.length ? `${parent} 底下的其他單元，同一種用途的檔叫 ${list}` : `${parent} 底下沒有單元用過 ${file} 這個名字，常用的是 ${list}`,
  };
}

module.exports = { checkNewFile };
