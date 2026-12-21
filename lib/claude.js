const os = require('os');
const crypto = require('crypto');
const { binPath, spawnBin, killTree } = require('./engines');
const { deleteSession } = require('./sessions');
const { eachLine, fromClaude } = require('./activity');

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CALL_TIMEOUT_MS = Number(process.env.MEET_TIMEOUT_MS || 10 * 60 * 1000);

const READ_ONLY_ARGS = [
  '--tools', 'Read,Grep,Glob',
  '--strict-mcp-config',
  '--settings', JSON.stringify({ disableAllHooks: true }),
  '--effort', 'medium',
];

/**
 * @param {any} json
 */
function usageOf(json) {
  const u = json.usage || {};
  const steps = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : [u];
  const sum = (k) => steps.reduce((s, x) => s + (x[k] || 0), 0);
  const window = (k) => (k.inputTokens || 0) + (k.cacheReadInputTokens || 0) + (k.cacheCreationInputTokens || 0);
  const main = Object.values(json.modelUsage || {}).sort((a, b) => window(b) - window(a))[0];
  return {
    context: sum('input_tokens') + sum('cache_read_input_tokens') + sum('cache_creation_input_tokens'),
    output: sum('output_tokens'),
    cacheRead: sum('cache_read_input_tokens'),
    costTotal: json.total_cost_usd ?? null,
    lastContext: Array.isArray(u.iterations) && u.iterations.length ? lastCallContext(u.iterations) : null,
    contextWindow: main?.contextWindow || null,
  };
}

/**
 * 最後一次模型呼叫帶進去的上下文；usage.iterations 只列最後那則回覆的呼叫，取其中最大的一筆
 * @param {any[]} iterations
 */
function lastCallContext(iterations) {
  const calls = iterations.filter((x) => !x.type || x.type === 'message');
  return Math.max(0, ...(calls.length ? calls : iterations).map((x) => (x.input_tokens || 0) + (x.cache_read_input_tokens || 0) + (x.cache_creation_input_tokens || 0)));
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
 * @param {object} opt
 * @param {string} opt.cwd
 * @param {string} opt.prompt
 * @param {string|null} opt.resumeId
 * @param {string|null} opt.forkFrom
 * @param {string} [opt.model]
 * @param {string} [opt.advisor]
 * @param {string[]} [opt.addDirs]
 * @param {string[]} [opt.mcpArgs]
 * @param {(child: import('child_process').ChildProcess) => void} [opt.onSpawn]
 * @param {(text: string) => void} [opt.onActivity] 每換一個動作（讀檔、搜尋、寫回答）就呼叫一次
 */
function runClaude({ cwd, prompt, resumeId, forkFrom, model, advisor, addDirs = [], mcpArgs = [], onSpawn, onActivity }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', ...READ_ONLY_ARGS];
  if (model) args.push('--model', model);
  for (const d of addDirs) args.push('--add-dir', d);
  args.push(...mcpArgs);
  if (advisor) args.push('--advisor', advisor);
  if (resumeId) args.push('--resume', resumeId);
  else if (forkFrom) args.push('--resume', forkFrom, '--fork-session');
  const newId = resumeId ? null : crypto.randomUUID();
  if (newId) args.push('--session-id', newId);
  const dropUnfinished = () => { if (newId) deleteSession(newId); };

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnBin(binPath('claude') || CLAUDE_BIN, args, { cwd, windowsHide: true, env: process.env });
    } catch (e) {
      reject(e);
      return;
    }
    lowerPriority(child.pid);
    if (onSpawn) onSpawn(child);

    let json = null;
    let tail = '';
    let err = '';
    const timer = setTimeout(() => killTree(child), CALL_TIMEOUT_MS);
    eachLine(child.stdout, (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { tail = (tail + '\n' + line).slice(-2000); return; }
      if (ev.type === 'result') json = ev;
      const doing = fromClaude(ev);
      if (doing && onActivity) onActivity(doing);
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? '找不到 claude 指令，請確認命令列能執行 claude' : e.message));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) {
        dropUnfinished();
        reject(new Error('已停止'));
        return;
      }
      if (!json) {
        dropUnfinished();
        reject(new Error((err || tail || `claude 結束碼 ${code}`).trim().slice(0, 500)));
        return;
      }
      if (json.is_error || json.subtype !== 'success') {
        reject(Object.assign(new Error(String(json.result || json.subtype || '執行失敗').slice(0, 500)), { sessionId: json.session_id }));
        return;
      }
      resolve({ text: String(json.result || '').trim(), sessionId: json.session_id, usage: usageOf(json) });
    });
    child.stdin.end(prompt);
  });
}

module.exports = { runClaude };
