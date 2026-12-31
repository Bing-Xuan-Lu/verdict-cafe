const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { runAsync } = require('./proc');

/** 沒有另外指定時，用會議室自己帶的開頁面指令，不靠任何外面的工具 */
const OWN_BROWSE = [process.execPath, path.join(__dirname, 'page-steps.js')];
const HELP_TIMEOUT_MS = 30000;
const RUN_TIMEOUT_MS = 120000;
const HELP_LIMIT = 4000;
const PAGE_FILE_RE = /\.(html?|phtml|tpl|twig|cshtml|razor|aspx|ascx|master|css|scss|less|vue|svelte|jsx|tsx)$/i;
const SITE_FILE_RE = /(\.(html?|phtml|tpl|twig|cshtml|razor|aspx|vue|svelte|jsx|tsx)|(^|\/)index\.php)$/i;
const SCRIPT_FILE_RE = /\.(php|inc|js|mjs|ts|cs|vb|ashx|asmx)$/i;
const NO_SCREEN_RE = /(^|\/)(cron|cli|tasks?|jobs?|bin|tests?|migrations?|scripts?|tools?)\//i;
const SKIP_DIR_RE = /^(\.|node_modules$|vendor$)/;
const SCAN_LIMIT = 20000;
const NOT_READING_RE = /\.(click|submit|requestSubmit|dispatchEvent)\s*\(|\.(value|checked|href)\s*=[^=]|\bfetch\s*\(|XMLHttpRequest|\$\.(ajax|post|get)\s*\(/;
const PAGE_CODE_RE = /<\/?(html|body|div|span|table|tr|td|form|input|select|button|a|p|ul|li|h[1-6]|script|style)[\s>]|\b(document|window)\.\w|\$\(/i;

/**
 * 開工時先問一次操作說明，指令壞掉當下就知道，不會等寫完才發現不能測
 * @param {string[]} command readCommand 的結果
 * @returns {Promise<string>} 給測試的人看的操作說明
 */
async function readHelp(command) {
  const { error, status, stdout, stderr } = await runAsync(command[0], [...command.slice(1), '--help'], HELP_TIMEOUT_MS);
  const text = stdout.trim();
  if (error || status !== 0 || !text) throw new Error(`browse 的指令跑不起來：${error?.message || error?.code || stderr.trim() || '--help 沒有印出操作說明'}`);
  return text.slice(0, HELP_LIMIT);
}

/**
 * 測試只能開這次指定的網站，免得操作到正式站或別人的網站
 * @param {string} url
 * @param {string} site
 * @returns {string} 完整網址
 */
function urlOnSite(url, site) {
  const full = new URL(String(url || ''), site);
  if (full.origin !== new URL(site).origin) throw new Error(`只能開 ${new URL(site).origin} 的頁面，不能開 ${full.href}`);
  return full.href;
}

/**
 * 有登入步驟時先登入再開要測的頁，登入那幾步的結果不交出去
 * @param {object} test
 * @param {string} site
 * @param {object} [login]
 * @param {string} [shot] 做完要把整頁截圖存到哪裡
 */
function readJob({ url, width, actions = [] }, site, login, shot) {
  if (!Array.isArray(actions)) throw new Error('actions 要是陣列');
  const wrong = actions.find((x) => NOT_READING_RE.test(String(x?.expression || '')));
  if (wrong) throw new Error(`evaluate 只能讀值，不能代替點按鈕、填欄位或送出請求：${String(wrong.expression).slice(0, 80)}`);
  const target = urlOnSite(url, site);
  const steps = actions.map((x) => (x?.type === 'navigate' ? { ...x, url: urlOnSite(x.url, site) } : x));
  const before = login?.actions?.length ? [...login.actions, { type: 'navigate', url: target }] : [];
  return {
    skipped: before.length,
    job: { url: before.length ? urlOnSite(login.url, site) : target, width: Number(width) || undefined, cookies: login?.cookies || [], actions: [...before, ...steps], ...(shot ? { shot } : {}) },
  };
}

/**
 * 在瀏覽器做一次操作
 * @param {string[]} command
 * @param {object} test 測試的人寫的一份操作：url、width、actions
 * @param {{site: string, login?: {url?: string, actions?: object[], cookies?: object[]}, shot?: string}} opt
 * @returns {Promise<{ok: boolean, error: string, page: object|null, results: object[]}>} error 有字代表整份沒有跑成
 */
async function runPage(command, test, { site, login, shot }) {
  const failed = (error) => ({ ok: false, error, page: null, results: [] });
  let plan;
  try {
    plan = readJob(test, site, login, shot);
  } catch (e) {
    return failed(e.message);
  }
  const { error, status, stdout, stderr } = await runAsync(command[0], command.slice(1), RUN_TIMEOUT_MS, JSON.stringify(plan.job));
  if (error || status !== 0) return failed(error?.code === 'ETIMEDOUT' ? `超過 ${RUN_TIMEOUT_MS / 60000} 分鐘沒有做完` : error?.message || stderr.trim() || `結束碼 ${status}`);
  try {
    const { page, results } = JSON.parse(stdout);
    const stuck = results.slice(0, plan.skipped).find((x) => !x.ok);
    if (stuck) return failed(`登入沒有成功：${stuck.error}`);
    if (shot && !fs.existsSync(shot)) return failed('browse 的指令沒有存下截圖。不帶 browse 就會用會議室自己的，它會截圖');
    const mine = results.slice(plan.skipped);
    return { ok: mine.every((x) => x.ok), error: '', page, results: mine };
  } catch {
    return failed(`browse 的指令沒有照格式回答：${stdout.slice(0, 300)}`);
  }
}

const isSiteFile = (name) => SITE_FILE_RE.test(name) && !NO_SCREEN_RE.test(name);

/**
 * 沒有用 git 的資料夾就直接翻，由外往內，找到一支網頁就停
 * @param {string} dir
 */
function scanForPage(dir) {
  const queue = [''];
  for (let at = 0, seen = 0; at < queue.length && seen < SCAN_LIMIT; at++) {
    let items = [];
    try {
      items = fs.readdirSync(path.join(dir, queue[at]), { withFileTypes: true });
    } catch {
      continue;
    }
    seen += items.length;
    if (items.some((x) => x.isFile() && isSiteFile(queue[at] + x.name))) return true;
    queue.push(...items.filter((x) => x.isDirectory() && !SKIP_DIR_RE.test(x.name)).map((x) => `${queue[at]}${x.name}/`));
  }
  return false;
}

/**
 * 這個專案有沒有網頁
 * @param {string} dir
 */
function hasPages(dir) {
  const { status, stdout } = spawnSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-co', '--exclude-standard'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return status === 0 && stdout.trim() ? stdout.split('\n').some(isSiteFile) : scanForPage(dir);
}

/**
 * 哪些檔改了，畫面的長相會變
 * @param {string} dir
 * @param {string[]} names
 */
function layoutFiles(dir, names) {
  const looksLikePage = (name) => {
    try {
      return PAGE_CODE_RE.test(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      return false;
    }
  };
  return names.filter((x) => PAGE_FILE_RE.test(x) || (SCRIPT_FILE_RE.test(x) && looksLikePage(x)));
}

/**
 * 哪些檔改了要開頁面測；有網頁的專案，查詢類別和存檔程式壞掉也是在畫面上才看得到
 * @param {string} dir
 * @param {string[]} names
 */
function pageFiles(dir, names) {
  const scripts = names.filter((x) => SCRIPT_FILE_RE.test(x));
  const site = scripts.length > 0 && hasPages(dir);
  const looks = layoutFiles(dir, names);
  return names.filter((x) => looks.includes(x) || (scripts.includes(x) && site && !NO_SCREEN_RE.test(x)));
}

module.exports = { OWN_BROWSE, readHelp, runPage, layoutFiles, pageFiles };
