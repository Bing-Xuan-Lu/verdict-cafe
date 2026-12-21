const nodeFs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');

const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');
const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})_(.+)_([^_]+)\.md$/;
const FULL_TEXT_RE = /(?:\r?\n---\s*)?\r?\n<details>\s*<summary>\s*會議全文\s*<\/summary>[\s\S]*$/i;
const PLACEHOLDER_RE = /^(?:無|…)([，,。（(\s]|$)/;

/**
 * 從檔名解析決議時間與預設議題、名稱；不符合決議檔格式回 null
 * @param {string} filename
 */
function parseDecisionName(filename) {
  const m = String(filename || '').match(FILE_RE);
  if (!m) return null;
  const [, y, mo, d, h, mi, topic, name] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const at = new Date(year, month - 1, day, hour, minute).getTime();
  if (!Number.isFinite(at)) return null;
  return { at, topic, name };
}

/**
 * 去掉決議檔最後的「會議全文」折疊區，避免重算待辦時混進會議發言裡的同名標題
 * @param {string} raw
 */
function stripFullText(raw) {
  return String(raw || '').replace(FULL_TEXT_RE, '').trimEnd();
}

/**
 * 從決議檔標頭取出原本的議題與角色名稱
 * @param {string} markdown
 * @param {{topic: string, name: string}} fallback
 */
function parseHeader(markdown, fallback) {
  const topicMatch = markdown.match(/^#\s*會議決議[：:]\s*(.+)$/m);
  const nameMatch = markdown.match(/^-\s*本專案身分[：:]\s*@([^\s（(]+)/m);
  return {
    topic: topicMatch ? topicMatch[1].trim() : fallback.topic,
    name: nameMatch ? nameMatch[1].trim() : fallback.name,
  };
}

/**
 * 取出「## 我的待辦」那一節的待辦項目；排除「無」與「…」
 * @param {string} markdown 已去掉會議全文的決議內容
 * @returns {{text: string, done: boolean}[]}
 */
function extractTodos(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const start = lines.findIndex((l) => l.replace(/\s+/g, '').startsWith('##我的待辦'));
  if (start < 0) return [];
  const todos = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const m = line.match(/^\s*-\s+\[([ xX])\]\s*(.*)$/);
    if (!m) continue;
    const text = m[2].trim();
    if (!text || PLACEHOLDER_RE.test(text)) continue;
    todos.push({ text, done: m[1].toLowerCase() === 'x' });
  }
  return todos;
}

/**
 * 讀取會議室寫在 data/meetings/ 底下的歷史決議檔（唯讀）
 */
class Decisions {
  /**
   * @param {object} [deps]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.dir]
   */
  constructor({ fs = nodeFs, dir = MEETINGS_DIR } = {}) {
    this.fs = fs;
    this.dir = dir;
  }

  /**
   * 驗證並解析相對路徑，擋住跳出 dir 的路徑與非 .md 檔
   * @param {string} id
   */
  resolvePath(id) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('請指定決議檔');
    if (id.includes('\0') || /^[a-zA-Z]:/.test(id) || path.isAbsolute(id) || id.startsWith('/') || id.startsWith('\\')) {
      throw new Error('不合法的決議檔路徑');
    }
    const clean = id.replace(/\\/g, '/');
    if (clean.split('/').some((seg) => seg === '..' || seg === '.')) {
      throw new Error('不合法的決議檔路徑');
    }
    if (!/\.md$/i.test(clean)) throw new Error('只能讀取 .md 決議檔');
    const root = path.resolve(this.dir);
    const full = path.resolve(root, clean);
    if (!full.startsWith(root + path.sep)) throw new Error('不合法的決議檔路徑');
    return { clean, full };
  }

  /**
   * 列出所有符合決議檔格式的 .md，由新到舊
   */
  list() {
    if (!this.fs.existsSync(this.dir)) return [];
    const results = [];
    const walk = (current, relPrefix) => {
      let entries;
      try { entries = this.fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
          continue;
        }
        if (!entry.isFile()) continue;
        const parsed = parseDecisionName(entry.name);
        if (!parsed) continue;
        let raw;
        try { raw = this.fs.readFileSync(full, 'utf8'); } catch { continue; }
        const markdown = stripFullText(raw);
        const { topic, name } = parseHeader(markdown, parsed);
        const todos = extractTodos(markdown);
        const project = rel.includes('/') ? rel.split('/')[0] : '';
        results.push({
          id: rel,
          project,
          topic,
          name,
          at: parsed.at,
          openTodos: todos.filter((t) => !t.done).length,
          doneTodos: todos.filter((t) => t.done).length,
        });
      }
    };
    walk(this.dir, '');
    return results.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  }

  /**
   * 讀取單份決議檔（不含會議全文折疊區）與待辦清單
   * @param {string} id
   */
  read(id) {
    const { clean, full } = this.resolvePath(id);
    const parsed = parseDecisionName(path.basename(clean));
    if (!parsed) throw new Error('這不是會議室產出的決議檔');
    if (!this.fs.existsSync(full)) throw new Error('找不到這份決議檔，可能已經刪掉了');
    const raw = this.fs.readFileSync(full, 'utf8');
    const markdown = stripFullText(raw);
    const { topic, name } = parseHeader(markdown, parsed);
    const todos = extractTodos(markdown);
    const project = clean.includes('/') ? clean.split('/')[0] : '';
    return {
      id: clean,
      project,
      topic,
      name,
      at: parsed.at,
      file: full,
      markdown,
      todos,
    };
  }
}

module.exports = { Decisions };
