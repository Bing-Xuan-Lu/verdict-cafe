const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CALL_TIMEOUT_MS = Number(process.env.MEET_TIMEOUT_MS || 10 * 60 * 1000);

/**
 * @param {string} bin
 */
function findBin(bin) {
  if (path.isAbsolute(bin)) return fs.existsSync(bin) ? bin : null;
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, [bin], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) return null;
  const hits = String(r.stdout).split(/\r?\n/).filter(Boolean);
  if (process.platform !== 'win32') return hits[0] || null;
  return hits.find((p) => /\.exe$/i.test(p)) || hits.find((p) => /\.(cmd|bat)$/i.test(p)) || null;
}

/**
 * 這個指令在 Windows 上要不要經過 cmd.exe 才跑得起來
 * @param {string} bin
 */
function needsShell(bin) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
}

/**
 * 組出實際要交給 spawn 的指令；Windows 的 .cmd/.bat 要經 cmd.exe，路徑與參數需自行加引號
 * @param {string} bin
 * @param {string[]} args
 */
function commandFor(bin, args) {
  if (!needsShell(bin)) return { file: bin, args, shell: false };
  const quote = (s) => (/[\s"&|<>^()]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s);
  return { file: [`"${bin}"`, ...args.map(quote)].join(' '), args: [], shell: true };
}

/**
 * 啟動外部 CLI
 * @param {string} bin
 * @param {string[]} args
 * @param {import('child_process').SpawnOptions} opts
 */
function spawnBin(bin, args, opts) {
  const c = commandFor(bin, args);
  return spawn(c.file, c.args, { ...opts, shell: c.shell });
}

/**
 * 連同底下的子程序一起結束；Windows 的 .cmd 外面包了一層 cmd.exe，只砍外層的話 AI 會繼續跑、繼續花額度
 * @param {import('child_process').ChildProcess} child
 */
function killTree(child) {
  if (process.platform !== 'win32' || !child.pid) {
    child.kill();
    return;
  }
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
}

/**
 * @param {number} pid
 */
function lowerPriority(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    return;
  }
}

/**
 * 非同步執行 CLI，收齊輸出後回傳；逾時會砍掉程序
 * @param {string} bin
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @param {string} [input] 從標準輸入送進去的內容
 * @returns {Promise<{error: any, status: number|null, stdout: string, stderr: string}>}
 */
function runAsync(bin, args, timeoutMs = 30000, input = '') {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnBin(bin, args, { windowsHide: true });
    } catch (error) {
      resolve({ error, status: null, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let error = null;
    const timer = setTimeout(() => { error = { code: 'ETIMEDOUT' }; killTree(child); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { error = e; });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ error, status, stdout, stderr });
    });
    if (input) {
      // 指令可能還沒讀完就先結束，那時寫入會失敗；真正的原因看結束碼和錯誤輸出
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * 每讀到一行就交給 onLine，同時把整段輸出留著給結束時解析
 * @param {import('stream').Readable} stream
 * @param {(line: string) => void} onLine
 */
function eachLine(stream, onLine) {
  let rest = '';
  stream.on('data', (chunk) => {
    rest += chunk;
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const line of lines) if (line.trim()) onLine(line);
  });
  stream.on('end', () => { if (rest.trim()) onLine(rest); });
}

/**
 * 跑一次 AI 發言：用較低優先權啟動，逐行回報輸出，結束後交回結束狀態
 * @param {object} opt
 * @param {string} opt.name 錯誤訊息裡的指令名稱
 * @param {string} opt.bin
 * @param {string[]} opt.args
 * @param {string} opt.cwd
 * @param {string} [opt.input] 從標準輸入送進去的內容；不給就不碰標準輸入
 * @param {(line: string) => void} opt.onLine
 * @param {(child: import('child_process').ChildProcess) => void} [opt.onSpawn]
 * @returns {Promise<{code: number|null, stopReason: string, stderr: string}>} stopReason 是被中斷的原因，正常結束是空字串
 */
function runTurn({ name, bin, args, cwd, input, onLine, onSpawn }) {
  return new Promise((resolve, reject) => {
    const child = spawnBin(bin, args, { cwd, windowsHide: true, env: process.env });
    lowerPriority(child.pid);
    onSpawn?.(child);
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, CALL_TIMEOUT_MS);
    eachLine(child.stdout, onLine);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `找不到 ${name} 指令，請確認命令列能執行 ${name}` : e.message));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stopReason = timedOut ? `超過 ${Math.round(CALL_TIMEOUT_MS / 60000)} 分鐘還沒講完，已中斷` : signal ? '已停止' : '';
      resolve({ code, stopReason, stderr });
    });
    if (input !== undefined) {
      // 程序提早結束時管線會先斷，真正的原因由 close 的結束碼與 stderr 說明
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

module.exports = { findBin, needsShell, spawnBin, killTree, runAsync, runTurn };
