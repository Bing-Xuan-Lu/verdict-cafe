const fs = require('fs');
const path = require('path');
const os = require('os');
const { removeFile, removeTree } = require('../infra/remove');

const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');

/**
 * @param {string} file
 * @param {number} start
 * @param {number} length
 */
function readSlice(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} file
 * @param {number} bytes
 */
function readHead(file, bytes) {
  return readSlice(file, 0, Math.min(bytes, fs.statSync(file).size));
}

/**
 * @param {string} file
 * @param {number} bytes
 */
function readTail(file, bytes) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - bytes);
  return readSlice(file, start, size - start);
}

/**
 * @param {string} text
 */
function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try { out.push(JSON.parse(line)); } catch { continue; }
  }
  return out;
}

/**
 * @param {string} file
 */
function findCwd(file) {
  for (const j of parseLines(readHead(file, 512 * 1024))) {
    if (j.cwd) return j.cwd;
  }
  return null;
}

/**
 * @param {string|Array} content
 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const t = content.find((c) => c.type === 'text' && !c.text.startsWith('<'));
    return t ? t.text : '';
  }
  return '';
}

/**
 * @param {string} file
 */
function findTitle(file) {
  const tail = parseLines(readTail(file, 256 * 1024)).reverse();
  const custom = tail.find((j) => j.type === 'custom-title');
  if (custom) return custom.customTitle || custom.title;
  const ai = tail.find((j) => j.type === 'ai-title');
  if (ai && ai.aiTitle) return ai.aiTitle;
  const last = tail.find((j) => j.type === 'last-prompt');
  if (last && last.lastPrompt) return last.lastPrompt;
  for (const j of parseLines(readHead(file, 256 * 1024))) {
    if (j.type === 'user' && j.message) {
      const t = textOf(j.message.content).trim();
      if (t) return t;
    }
  }
  return '(無標題)';
}

const fileInfoCache = new Map();

/**
 * 讀對話檔的專案資料夾與標題；檔案沒變就用上次讀到的結果
 * @param {{file: string, mtime: number, size: number}} f
 * @param {'cwd'|'title'} key
 */
function fileInfo(f, key) {
  let hit = fileInfoCache.get(f.file);
  if (!hit || hit.mtime !== f.mtime || hit.size !== f.size) {
    hit = { mtime: f.mtime, size: f.size };
    fileInfoCache.set(f.file, hit);
  }
  if (!(key in hit)) {
    try {
      hit[key] = key === 'cwd' ? findCwd(f.file) : findTitle(f.file);
    } catch {
      hit[key] = key === 'cwd' ? null : '(讀不到)';
    }
  }
  return hit[key];
}

/**
 * @param {Set<string>} hideIds
 * @param {number} maxProjects
 * @param {number} maxSessions
 */
function listProjects(hideIds = new Set(), maxProjects = 30, maxSessions = 15) {
  if (!fs.existsSync(PROJECTS_ROOT)) return [];
  const projects = [];
  for (const slug of fs.readdirSync(PROJECTS_ROOT)) {
    const dir = path.join(PROJECTS_ROOT, slug);
    let files;
    try {
      files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl') && !hideIds.has(f.slice(0, -6)))
        .map((f) => {
          const full = path.join(dir, f);
          const st = fs.statSync(full);
          return { id: f.slice(0, -6), file: full, mtime: st.mtimeMs, size: st.size };
        })
        .filter((f) => f.size > 0)
        .sort((a, b) => b.mtime - a.mtime);
    } catch { continue; }
    if (!files.length) continue;
    const withCwd = files.find((f) => fileInfo(f, 'cwd'));
    const cwd = withCwd ? fileInfo(withCwd, 'cwd') : null;
    if (!cwd || !fs.existsSync(cwd)) continue;
    projects.push({ slug, cwd, mtime: files[0].mtime, files });
  }
  projects.sort((a, b) => b.mtime - a.mtime);
  return projects.slice(0, maxProjects).map((p) => ({
    slug: p.slug,
    cwd: p.cwd,
    name: path.basename(p.cwd),
    mtime: p.mtime,
    sessions: p.files.slice(0, maxSessions).map((f) => ({
      id: f.id, title: String(fileInfo(f, 'title')).replace(/\s+/g, ' ').slice(0, 80), mtime: f.mtime, size: f.size,
    })),
  }));
}

/**
 * @param {string} sessionId
 */
function deleteSession(sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !fs.existsSync(PROJECTS_ROOT)) return false;
  let removed = false;
  for (const slug of fs.readdirSync(PROJECTS_ROOT)) {
    const base = path.join(PROJECTS_ROOT, slug, sessionId);
    if (fs.existsSync(base + '.jsonl')) {
      removeFile(base + '.jsonl');
      removed = true;
    }
    if (fs.existsSync(base)) {
      removeTree(base);
      removed = true;
    }
  }
  return removed;
}

module.exports = { listProjects, deleteSession };
