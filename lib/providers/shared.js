const fs = require('fs');
const path = require('path');
const { findBin, runAsync } = require('../infra/proc');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEETING_PROMPT_TOKENS = 3000;

/**
 * 包住一家 AI 的命令列工具：找指令、實際跑一次確認登入，並記住位置給之後發言用
 * @param {object} spec
 * @param {string} spec.command
 * @param {string[]} spec.authArgs
 * @param {string} spec.loginHint
 * @param {(r: {stdout: string, stderr: string}) => boolean} spec.loggedOut
 * @param {(r: {stdout: string, stderr: string}) => boolean} [spec.accountBlocked]
 * @param {string} [spec.blockedHint]
 */
function createCli({ command, authArgs, loginHint, loggedOut, accountBlocked, blockedHint }) {
  let found = null;
  let authOutput = '';

  async function check() {
    const cmdText = `${path.basename(found)} ${authArgs.join(' ')}`;
    const r = await runAsync(found, authArgs);
    if (r.error) {
      const why = r.error.code === 'ETIMEDOUT' ? `執行 ${cmdText} 超過 30 秒沒回應` : `無法執行（${r.error.code || r.error.message}）`;
      return { runnable: false, loggedIn: false, error: why };
    }
    const out = (r.stderr.trim() || r.stdout.trim()).slice(0, 200);
    if (accountBlocked?.(r)) {
      const reason = (out.split('\n').find((l) => /error/i.test(l)) || out.split('\n')[0]).trim();
      return { runnable: true, loggedIn: false, authLabel: '帳號未通過驗證', error: `已登入，但帳號還沒通過資格驗證，請${blockedHint}後重新啟動會議室（${cmdText} 回：${reason}）` };
    }
    if (loggedOut(r)) {
      return { runnable: true, loggedIn: false, authLabel: '沒登入', error: `沒登入，請${loginHint}後重新啟動會議室（${cmdText} 回：${out}）` };
    }
    if (r.status !== 0) return { runnable: false, loggedIn: false, error: `執行 ${cmdText} 失敗（結束碼 ${r.status}）：${out}` };
    authOutput = r.stdout;
    return { runnable: true, loggedIn: true, error: null };
  }

  return {
    /** 發言時要執行的指令；還沒檢查過就用設定的名稱 */
    bin: () => found || command,
    /** 確認登入那次指令的輸出 */
    authOutput: () => authOutput,
    async detect() {
      found = findBin(command);
      authOutput = '';
      const state = found ? await check() : { runnable: false, loggedIn: false, error: null };
      return { installed: Boolean(found), ...state, path: found };
    },
    /**
     * 執行並回傳 stdout；失敗回 null
     * @param {string[]} args
     */
    async text(args) {
      if (!found) return null;
      const r = await runAsync(found, args);
      return r.error || r.status !== 0 ? null : r.stdout;
    },
  };
}

/**
 * @param {string} dir
 * @param {(name: string) => boolean} match
 * @returns {string|null}
 */
function findFile(dir, match) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = findFile(full, match);
      if (hit) return hit;
    } else if (match(e.name)) {
      return full;
    }
  }
  return null;
}

/**
 * 對話檔（一行一個 JSON）逐行交給 onRecord，壞掉的行跳過
 * @param {string} file
 * @param {(record: any) => void} onRecord
 */
function eachRecord(file, onRecord) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    onRecord(record);
  }
}

/**
 * 有原對話實際用量就用實際的，沒有才用字數換算並加上該家的系統提示
 * @param {{tokens: number, measured: number|null}} counted
 * @param {number} systemOverhead
 */
function toEstimate({ tokens, measured }, systemOverhead) {
  if (measured) return { history: measured, perTurn: measured + MEETING_PROMPT_TOKENS, method: '依原對話最後一次實際用量' };
  return { history: tokens, perTurn: tokens + systemOverhead, method: '依對話內容字數換算' };
}

/**
 * 把會議室產生的對話編號附在錯誤上，呼叫端才清得掉
 * @param {string} message
 * @param {string|null} [sessionId]
 */
function turnError(message, sessionId) {
  return Object.assign(new Error(String(message).trim().slice(0, 500)), sessionId ? { sessionId } : {});
}

module.exports = { UUID_RE, MEETING_PROMPT_TOKENS, createCli, findFile, eachRecord, toEstimate, turnError };
