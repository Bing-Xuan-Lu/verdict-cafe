/**
 * @typedef {object} Provider 一家 AI；會議流程只認這份介面，不看是哪一家
 * @property {string} id
 * @property {string} label 畫面與紀錄上的名稱
 * @property {string} productName 命令列工具的全名，選單與啟動檢查用
 * @property {string} toolRule 開場規則裡告訴它能用什麼工具
 * @property {boolean} [autoCompact] 對話太長時能不能自動壓縮
 * @property {number} maxTranscript 一次最多帶幾個字的會議內容，沒有限制就填 Infinity
 * @property {() => Promise<{installed: boolean, runnable: boolean, loggedIn: boolean, error: string|null, authLabel?: string, path: string|null}>} detect
 * @property {() => Promise<{defaultLabel: string, options: {value: string, label: string}[], recommended: string, strong?: string, source: string}>} listModels strong＝同一家裡更強的模型，沒有把握就不填
 * @property {(hideIds: Set<string>) => object[]} listProjects
 * @property {(opt: {cwd: string, prompt: string, resumeId?: string|null, forkFrom?: string|null, model?: string, addDirs?: string[], mcpArgs?: string[], autoCompact?: boolean, onSpawn?: (child: import('child_process').ChildProcess) => void, onActivity?: (text: string) => void}) => Promise<{text: string, sessionId: string, usage: object, compacted?: boolean}>} run 失敗時若已產生對話，錯誤要帶 sessionId；autoCompact＝對話太長就自動壓縮，compacted＝這次壓縮過
 * @property {(id: string) => boolean} deleteSession
 * @property {(id: string) => string|null} findSessionFile
 * @property {(id: string) => {history: number, perTurn: number, method: string, callsPerTurn?: [number, number]}} estimateSession
 * @property {(id: string|null) => number} sourceCostTotal
 * @property {{supported: boolean, listFor: (dir: string) => {name: string, detail: string}[], argsFor: (dir: string, names: string[]) => string[]}} mcp
 */

const SHAPE = {
  id: 'string', label: 'string', productName: 'string', toolRule: 'string', maxTranscript: 'number',
  detect: 'function', listModels: 'function', listProjects: 'function', run: 'function', deleteSession: 'function',
  findSessionFile: 'function', estimateSession: 'function', sourceCostTotal: 'function', mcp: 'object',
};

/**
 * 登記各家 AI；少實作一項就在啟動時擋下，不要等到開會才壞
 * @param {Provider[]} list
 */
function createRegistry(list) {
  const byId = new Map();
  for (const p of list) {
    const missing = Object.keys(SHAPE).filter((k) => typeof p[k] !== SHAPE[k]);
    if (p.mcp && (typeof p.mcp.supported !== 'boolean' || !p.mcp.listFor || !p.mcp.argsFor)) missing.push('mcp');
    if (missing.length) throw new Error(`${p.id || '（沒有 id）'} 沒有照介面實作：${missing.join('、')}`);
    if (byId.has(p.id)) throw new Error(`重複登記：${p.id}`);
    byId.set(p.id, p);
  }
  return {
    all: () => [...byId.values()],
    has: (id) => byId.has(id),
    /**
     * @param {string} id
     * @returns {Provider}
     */
    get(id) {
      const p = byId.get(id);
      if (!p) throw new Error(`不支援的 AI：${id}`);
      return p;
    },
  };
}

const providers = createRegistry([require('./claude'), require('./agy'), require('./codex')]);

module.exports = { providers, createRegistry };
