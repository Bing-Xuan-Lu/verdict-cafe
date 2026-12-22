const nodeFs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');

const ROLES_FILE = path.join(DATA_DIR, 'roles.json');
const TEMPLATE_FILE = path.join(__dirname, '..', '..', 'templates', 'roles.json');

/**
 * @param {string} a
 * @param {string} b
 */
const isSameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * 換行與連續空白併成一格；空的或太長就擋下
 * @param {any} value
 * @param {string} label
 * @param {number} max
 */
function requireText(value, label, max) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error(`${label}不能空白`);
  if (text.length > max) throw new Error(`${label}最多 ${max} 個字，現在有 ${text.length} 個字`);
  return text;
}

/**
 * 做事步驟一行一步；自己打的編號拿掉，給 AI 看時會統一編號
 * @param {string|string[]} value
 * @returns {string[]}
 */
function readSteps(value) {
  const lines = [].concat(value || []).join('\n').split(/\r?\n/)
    .map((s) => s.trim().replace(/^(?:\d+[.、)）]\s*|[①-⑳]\s*|[-*・]\s+)/, '').replace(/\s+/g, ' ')).filter(Boolean);
  const size = lines.join('').length;
  if (size > 2000) throw new Error(`做事步驟最多 2000 個字，現在有 ${size} 個字`);
  return lines;
}

/**
 * 這台電腦的角色名單與「這場要做什麼」；第一次使用時從範本複製一份到 data，之後只認 data 那份
 */
class Roles {
  /**
   * @param {object} [deps]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.file]
   * @param {string} [deps.template]
   */
  constructor({ fs = nodeFs, file = ROLES_FILE, template = TEMPLATE_FILE } = {}) {
    this.fs = fs;
    this.file = file;
    this.template = template;
  }

  /** @returns {{groups: {group: string, roles: object[]}[], scenes: {name: string, roles: string[]}[]}} */
  read() {
    if (!this.fs.existsSync(this.file)) this.write(JSON.parse(this.fs.readFileSync(this.template, 'utf8')));
    try {
      const { groups, scenes } = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
      if (groups.every((g) => g.group && g.roles.every((r) => r.name && r.role)) && scenes.every((s) => s.name && Array.isArray(s.roles))) return { groups, scenes };
    } catch {}
    // 自動換回範本的話，使用者自己加的角色會全部不見
    throw new Error(`角色名單檔案壞了，讀不出來：${this.file}。修好它，或把它移走，會議室會重新放一份範本`);
  }

  /**
   * @param {object} roster
   */
  write(roster) {
    this.fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    this.fs.writeFileSync(temp, JSON.stringify(roster, null, 2), 'utf8');
    this.fs.renameSync(temp, this.file);
  }

  /** @returns {object[]} */
  list() {
    return this.read().groups.flatMap((g) => g.roles);
  }

  /**
   * 新增或修改一個角色；改名時，「這場要做什麼」裡的名稱一起改
   * @param {object} input
   * @param {string} [input.old] 要改的角色原本的名稱，不給就是新增
   * @param {string} input.group 分類
   * @param {string} input.name
   * @param {string} input.tip 選角色時看的一句話
   * @param {string} input.role 給 AI 看的完整職責
   * @param {string|string[]} [input.steps] 做事步驟，一行一步；修改時沒給就保留原本的
   * @param {boolean} [input.muted] 先旁聽，被 @ 才發言
   * @param {boolean} [input.strong] 建議用較強的模型
   * @param {boolean} [input.forgetUsual] 不再記住平常由哪家 AI 擔任；沒給就保留原本的
   */
  saveRole({ old = '', group, name, tip, role, steps, muted, strong, forgetUsual }) {
    const roster = this.read();
    const all = roster.groups.flatMap((g) => g.roles);
    const before = all.find((r) => r.name === old);
    const kept = steps === undefined ? before?.steps || [] : readSteps(steps);
    const saved = {
      name: requireText(name, '角色名稱', 20), tip: requireText(tip, '一句話說明', 60),
      ...(strong ? { level: 'strong' } : {}), ...(muted ? { muted: true } : {}),
      role: requireText(role, '職責', 1000), ...(kept.length ? { steps: kept } : {}),
      ...(before?.usual && !forgetUsual ? { usual: before.usual } : {}),
    };
    // 角色名稱會接在與會名稱後面，有這些字就 @ 不到人
    if (/[\s@，。、；：,;:|<>()（）【】「」/\\]/.test(saved.name)) throw new Error('角色名稱不能有空格、@ 或標點符號');
    const groupName = requireText(group, '分類', 20);
    if (old && !before) throw new Error(`找不到「${old}」這個角色，可能已經刪掉了`);
    if (all.some((r) => r.name !== old && isSameName(r.name, saved.name))) throw new Error(`已經有「${saved.name}」這個角色了`);

    const from = roster.groups.find((g) => g.roles.some((r) => r.name === old));
    if (from?.group === groupName) {
      from.roles = from.roles.map((r) => (r.name === old ? saved : r));
    } else {
      if (from) from.roles = from.roles.filter((r) => r.name !== old);
      const to = roster.groups.find((g) => g.group === groupName);
      if (to) to.roles.push(saved);
      else roster.groups.push({ group: groupName, roles: [saved] });
    }
    if (old) for (const s of roster.scenes) s.roles = s.roles.map((n) => (n === old ? saved.name : n));
    this.write({ ...roster, groups: roster.groups.filter((g) => g.roles.length) });
    return saved;
  }

  /**
   * 記住這個角色平常由哪家 AI、哪個模型擔任，下次選到就直接帶入
   * @param {string} name
   * @param {{engine: string, model?: string, modelLabel?: string}} usual
   */
  saveUsual(name, { engine, model = '', modelLabel = '' }) {
    const roster = this.read();
    const role = roster.groups.flatMap((g) => g.roles).find((r) => r.name === name);
    if (!role) throw new Error(`角色名單裡沒有「${name}」，先把它加進名單才能記住`);
    role.usual = { engine, model, modelLabel };
    this.write(roster);
    return role;
  }

  /**
   * 刪掉角色，也從「這場要做什麼」的建議裡拿掉
   * @param {string} name
   */
  removeRole(name) {
    const { groups, scenes } = this.read();
    if (!groups.some((g) => g.roles.some((r) => r.name === name))) throw new Error(`找不到「${name}」這個角色，可能已經刪掉了`);
    const only = scenes.filter((s) => s.roles.length === 1 && s.roles[0] === name);
    if (only.length) throw new Error(`「${only.map((s) => s.name).join('」「')}」只建議了「${name}」，刪掉就沒有人可以選。先改那個按鈕，或把那個按鈕刪掉`);
    this.write({
      groups: groups.map((g) => ({ ...g, roles: g.roles.filter((r) => r.name !== name) })).filter((g) => g.roles.length),
      scenes: scenes.map((s) => ({ ...s, roles: s.roles.filter((n) => n !== name) })),
    });
  }

  /**
   * 新增或修改一個「這場要做什麼」
   * @param {object} input
   * @param {string} [input.old] 要改的那一個原本的名稱，不給就是新增
   * @param {string} input.name
   * @param {string[]} input.roles 建議的角色名稱
   */
  saveScene({ old = '', name, roles }) {
    const roster = this.read();
    const known = new Set(roster.groups.flatMap((g) => g.roles).map((r) => r.name));
    const saved = { name: requireText(name, '按鈕名稱', 20), roles: [...new Set([].concat(roles || []))] };
    if (!saved.roles.length) throw new Error('至少選一個角色');
    const unknown = saved.roles.filter((n) => !known.has(n));
    if (unknown.length) throw new Error(`角色名單裡沒有「${unknown.join('」「')}」`);
    if (old && !roster.scenes.some((s) => s.name === old)) throw new Error(`找不到「${old}」這個按鈕，可能已經刪掉了`);
    if (roster.scenes.some((s) => s.name !== old && isSameName(s.name, saved.name))) throw new Error(`已經有「${saved.name}」這個按鈕了`);
    this.write({ ...roster, scenes: old ? roster.scenes.map((s) => (s.name === old ? saved : s)) : [...roster.scenes, saved] });
    return saved;
  }

  /**
   * @param {string} name
   */
  removeScene(name) {
    const roster = this.read();
    if (!roster.scenes.some((s) => s.name === name)) throw new Error(`找不到「${name}」這個按鈕，可能已經刪掉了`);
    this.write({ ...roster, scenes: roster.scenes.filter((s) => s.name !== name) });
  }
}

module.exports = { Roles };
