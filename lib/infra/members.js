const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./paths');

const MEMBERS_FILE = path.join(DATA_DIR, 'members.json');

/**
 * @param {{name: string, dir: string}} a
 * @param {{name: string, dir: string}} b
 */
function isSameCard(a, b) {
  const key = (c) => `${path.resolve(c.dir)}|${c.name}`.toLowerCase();
  return key(a) === key(b);
}

/**
 * 會員卡：把常用的 AI 設定存成檔案。不記舊對話，因為舊對話一直在變，帶入還要花額度整理
 */
class Members {
  /**
   * @param {object} [deps]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.file]
   */
  constructor({ fs = nodeFs, file = MEMBERS_FILE } = {}) {
    this.fs = fs;
    this.file = file;
  }

  /** @returns {object[]} */
  list() {
    if (!this.fs.existsSync(this.file)) return [];
    try {
      const { members } = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(members)) return members;
    } catch {}
    // 當成空清單的話，下一次存卡會把使用者原本的卡片全部蓋掉
    throw new Error(`會員卡檔案壞了，讀不出來：${this.file}`);
  }

  /**
   * @param {object[]} members
   */
  write(members) {
    this.fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    this.fs.writeFileSync(temp, JSON.stringify({ members }, null, 2), 'utf8');
    this.fs.renameSync(temp, this.file);
  }

  /**
   * @param {string} id
   */
  get(id) {
    const card = this.list().find((c) => c.id === id);
    if (!card) throw new Error('找不到這張會員卡，可能已經刪掉了');
    return card;
  }

  /**
   * 同一個專案、同一個名稱只留一張
   * @param {object} p 要存成卡片的與會者
   * @param {boolean} [overwrite]
   */
  save({ name, dir, engine, model, modelLabel, role, roleName, mcp, muted }, overwrite = false) {
    const members = this.list();
    const old = members.find((c) => isSameCard(c, { name, dir }));
    if (old && !overwrite) throw new Error(`已經有 @${name} 的會員卡了`);
    const card = { id: old?.id || crypto.randomUUID(), name, dir, engine, model: model || '', modelLabel: modelLabel || '', role: role || '', roleName: roleName || '', mcp: mcp || [], muted: Boolean(muted) };
    this.write(old ? members.map((c) => (c === old ? card : c)) : [...members, card]);
    return card;
  }

  /**
   * @param {string} id
   */
  remove(id) {
    const card = this.get(id);
    this.write(this.list().filter((c) => c.id !== id));
    return card;
  }
}

/**
 * 卡片存下來之後，資料夾、AI、模型、MCP 都可能變了；先查出不能入座的原因與會自動調整的地方
 * @param {object} card
 * @param {object} env
 * @param {(dir: string) => boolean} env.dirExists
 * @param {(engine: string) => string} env.engineProblem 能用就回空字串
 * @param {(engine: string) => {options: {value: string, label: string}[], recommended: string, defaultLabel: string}|null|undefined} env.modelsOf
 * @param {(engine: string, dir: string) => string[]} env.mcpOf
 * @returns {{card: object, blocked: string, notes: string[]}} card 是調整後可以直接入座的設定
 */
function checkCard(card, { dirExists, engineProblem, modelsOf, mcpOf }) {
  if (!dirExists(card.dir)) return { card, blocked: '找不到資料夾', notes: [] };
  const problem = engineProblem(card.engine);
  if (problem) return { card, blocked: problem, notes: [] };

  const fixed = { ...card };
  const notes = [];
  const models = modelsOf(card.engine);
  if (card.model && models && !models.options.some((o) => o.value === card.model)) {
    fixed.model = models.recommended || '';
    fixed.modelLabel = models.options.find((o) => o.value === fixed.model)?.label || models.defaultLabel;
    notes.push(`模型 ${card.modelLabel || card.model} 已經沒有了，改用 ${fixed.modelLabel}`);
  }
  if (card.mcp.length) {
    const have = mcpOf(card.engine, card.dir);
    const gone = card.mcp.filter((n) => !have.includes(n));
    fixed.mcp = card.mcp.filter((n) => have.includes(n));
    if (gone.length) notes.push(`MCP ${gone.join('、')} 已經移除，這次不帶`);
  }
  return { card: fixed, blocked: '', notes };
}

module.exports = { Members, checkCard, isSameCard };
