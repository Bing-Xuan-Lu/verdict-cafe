const fs = require('fs');
const path = require('path');
const { findBin, needsShell, runAsync } = require('./proc');

const TIMEOUT_MS = 180000;
const SHOWN_LIMIT = 6000;
const SYNTAX_ONLY_RE = /php\s+-l|只查了?語法|語法檢查/i;
const CODE_RE = /\.(php|phtml|inc|jsx?|tsx?|mjs|cjs|vue|py|cs|cshtml|aspx|java|go|rb)$/i;

/**
 * 檢查指令要寫成陣列、直接執行，不經過命令列解析：檔名是 AI 取的，裡面的符號不能被當成指令
 * @param {unknown} command 例如 ["node", "D:/tools/check.js"]
 * @param {string} [name] 錯誤訊息裡的參數名稱
 * @returns {string[]}
 */
function readCommand(command, name = 'check') {
  if (command == null || (Array.isArray(command) && !command.length)) return [];
  if (!Array.isArray(command) || command.some((x) => typeof x !== 'string' || !x)) throw new Error(`${name} 要寫成陣列，例如 ["node", "D:/tools/${name}.js"]`);
  const bin = findBin(command[0]);
  if (!bin) throw new Error(`找不到 ${name} 的指令 ${command[0]}`);
  if (needsShell(bin)) throw new Error(`${name} 的指令不能是 .cmd 或 .bat：${bin}`);
  return [bin, ...command.slice(1)];
}

/**
 * 對這一步改到的檔跑檢查
 * @param {string[]} command readCommand 的結果
 * @param {string} dir 專案資料夾
 * @param {string[]} names 相對專案資料夾的檔
 * @returns {Promise<{ok: boolean|null, text: string}|null>} ok 是 null 代表沒有跑成；沒有程式檔要查回 null
 */
async function checkFiles(command, dir, names) {
  const files = names.filter((x) => CODE_RE.test(x)).map((x) => path.join(dir, x)).filter((x) => fs.existsSync(x));
  if (!command.length || !files.length) return null;
  const { error, status, stdout, stderr } = await runAsync(command[0], [...command.slice(1), ...files], TIMEOUT_MS);
  const text = `${stdout}\n${stderr}`.trim();
  if (error || status === null) return { ok: null, text: `檢查沒有跑成：${error?.code === 'ETIMEDOUT' ? `超過 ${TIMEOUT_MS / 60000} 分鐘` : error?.message || text || '沒有結束碼'}` };
  return { ok: status === 0, text: text.length > SHOWN_LIMIT ? `${text.slice(0, SHOWN_LIMIT)}\n（太長，後面省略）` : text || `結束碼 ${status}` };
}

/**
 * @param {string} name
 */
function isCode(name) {
  return CODE_RE.test(name);
}

/**
 * 主持人寫的檢查結果算不算數；只查語法抓不到未定義的變數和函式，不能當成檢查過
 * @param {string} [said]
 */
function isRealCheck(said = '') {
  return Boolean(said.trim()) && !SYNTAX_ONLY_RE.test(said);
}

module.exports = { readCommand, checkFiles, isCode, isRealCheck };
