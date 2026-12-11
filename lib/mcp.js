const fs = require('fs');
const os = require('os');
const path = require('path');

let codexServers = [];

/**
 * @param {string} file
 */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * @param {string} p
 */
function sameDir(p) {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Claude 在這個資料夾能用的 MCP：全使用者設定、~/.claude.json 裡這個專案的設定、專案的 .mcp.json，後者蓋前者；claude.ai 帳號連接器沒辦法用 --mcp-config 帶入，不列
 * @param {string} dir
 */
function claudeServers(dir) {
  const home = readJson(path.join(os.homedir(), '.claude.json')) || {};
  const merged = { ...(home.mcpServers || {}) };
  const key = Object.keys(home.projects || {}).find((k) => sameDir(k) === sameDir(dir));
  Object.assign(merged, key ? home.projects[key].mcpServers || {} : {});
  Object.assign(merged, (readJson(path.join(dir, '.mcp.json')) || {}).mcpServers || {});
  return Object.entries(merged).map(([name, def]) => ({
    name, def, detail: def.url || [def.command, ...(def.args || [])].join(' '),
  }));
}

/**
 * 讀 Codex 已啟用的 MCP 設定，會議室啟動或重新檢查時呼叫一次
 * @param {(bin: string, args: string[], timeoutMs: number) => Promise<{status: number|null, stdout: string}>} runAsync
 * @param {string|null} bin
 */
async function refreshCodex(runAsync, bin) {
  codexServers = [];
  if (!bin) return;
  const r = await runAsync(bin, ['mcp', 'list', '--json'], 30000);
  let list = [];
  try { list = JSON.parse(r.stdout); } catch { return; }
  codexServers = list.filter((s) => s.enabled && s.transport).map((s) => ({
    name: s.name, def: s, detail: s.transport.url || [s.transport.command, ...(s.transport.args || [])].join(' '),
  }));
}

/**
 * 這位與會者可以勾的 MCP 清單；agy 會議室還沒支援
 * @param {string} engine
 * @param {string} dir
 */
function listFor(engine, dir) {
  if (engine === 'claude') return dir && fs.existsSync(dir) ? claudeServers(dir) : [];
  if (engine === 'codex') return codexServers;
  return [];
}

/**
 * 勾選的名稱要在清單裡才算數，回傳整理過的名稱
 * @param {string} engine
 * @param {string} dir
 * @param {string[]} names
 */
function validate(engine, dir, names) {
  const wanted = [...new Set((names || []).map(String).filter(Boolean))];
  if (!wanted.length) return [];
  if (engine === 'agy') throw new Error('agy 的 MCP 會議室還沒支援');
  const have = listFor(engine, dir).map((s) => s.name);
  const missing = wanted.filter((n) => !have.includes(n));
  if (missing.length) throw new Error(`這位與會者沒有這些 MCP：${missing.join('、')}（可用：${have.join('、') || '無'}）`);
  return wanted;
}

/**
 * @param {any} v
 */
function toToml(v) {
  if (Array.isArray(v)) return `[${v.map(toToml).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}=${toToml(x)}`).join(',')}}`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v));
}

/**
 * 只帶勾選的伺服器；Claude 用 --mcp-config 加 --allowedTools 放行，Codex 用 -c 寫入設定並設成自動核准（exec 的核准方式是 never，不設會全部被拒）
 * @param {string} engine
 * @param {string} dir
 * @param {string[]} names
 */
function argsFor(engine, dir, names) {
  if (!names || !names.length) return [];
  const pick = listFor(engine, dir).filter((s) => names.includes(s.name));
  if (engine === 'claude') {
    const mcpServers = Object.fromEntries(pick.map((s) => [s.name, s.def]));
    return ['--mcp-config', JSON.stringify({ mcpServers }), '--allowedTools', pick.map((s) => `mcp__${s.name}`).join(',')];
  }
  if (engine === 'codex') {
    const args = [];
    for (const s of pick) {
      const t = Object.fromEntries(Object.entries(s.def.transport).filter(([k, v]) => k !== 'type' && v != null && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)));
      if (s.def.startup_timeout_sec) t.startup_timeout_sec = s.def.startup_timeout_sec;
      if (s.def.tool_timeout_sec) t.tool_timeout_sec = s.def.tool_timeout_sec;
      t.default_tools_approval_mode = 'approve';
      const key = /^[\w-]+$/.test(s.name) ? s.name : JSON.stringify(s.name);
      args.push('-c', `mcp_servers.${key}=${toToml(t)}`);
    }
    return args;
  }
  return [];
}

module.exports = { refreshCodex, listFor, validate, argsFor };
