const crypto = require('crypto');
const nodeFs = require('fs');
const path = require('path');
const access = require('../infra/access');
const { checkNewFile } = require('../infra/unit-names');
const { parseChanges, projectFile, inScope, changedContent } = require('../infra/code-edits');

const CHANGE_NAMES = { edit: '修改', write: '新增', delete: '刪除' };

/**
 * 算出某個專案的決議檔要放在 meetings 資料夾底下哪一個
 * @param {string} meetingsDir
 * @param {string} dir 與會者的專案資料夾
 */
function projectOutputDir(meetingsDir, dir) {
  const name = path.basename(path.resolve(dir)).replace(/[\\/:*?"<>|\s]+/g, '_') || 'project';
  return path.join(meetingsDir, name);
}

/**
 * 一場會議的資料夾權限：開放了哪些、還有哪些在等主持人同意、代寫 .md 與 Pair 時改的專案檔
 */
class Permissions {
  /**
   * @param {object} opt
   * @param {string} opt.meetingsDir
   * @param {(text: string) => void} opt.say 在會議裡留一則系統訊息
   * @param {(p: object, file: string, content: string) => void} opt.onWritten 代寫完成
   * @param {() => string[]} [opt.baseDirs] 常駐白名單
   * @param {typeof import('fs')} [opt.fs]
   */
  constructor({ meetingsDir, say, onWritten, baseDirs = access.baseDirs, fs = nodeFs }) {
    this.meetingsDir = meetingsDir;
    this.say = say;
    this.onWritten = onWritten;
    this.baseDirs = baseDirs;
    this.fs = fs;
    this.grants = [];
    this.writeGrants = [];
    this.pending = [];
    this.code = null;
    this.namesOk = new Set();
    this.namesWarned = new Set();
  }

  snapshot() {
    return {
      access: { base: this.baseDirs(), granted: this.grants, writable: this.writeGrants },
      pending: this.pending.map((r) => ({
        id: r.id, name: r.p.name, kind: r.kind, path: r.path, exists: r.exists, hostAt: r.hostAt || 0, askUser: Boolean(r.askUser), nameNote: r.nameNote || '',
        content: r.content == null ? null : r.content.slice(0, 20000),
      })),
    };
  }

  pendingSummary() {
    return this.pending.map((r) => ({ name: r.p.name, kind: r.kind, path: r.path, ...(r.nameNote ? { nameNote: r.nameNote } : {}) }));
  }

  hasPending() {
    return this.pending.length > 0;
  }

  clearPending() {
    this.pending = [];
  }

  /**
   * 主持的 AI 說好幾秒後來處理，網頁才有得倒數；已經登記過的不重新算
   * @param {number} seconds
   * @returns {number|null} 最早要來處理的時間；沒有申請要它處理就是 null
   */
  expectHost(seconds) {
    const at = Date.now() + seconds * 1000;
    const waiting = this.pending.filter((r) => !r.askUser);
    for (const r of waiting) r.hostAt ||= at;
    return waiting.length ? Math.min(...waiting.map((r) => r.hostAt)) : null;
  }

  /**
   * 主持的 AI 看過，這個申請要使用者自己決定
   * @param {string} id
   */
  leaveToUser(id) {
    const r = this.pending.find((x) => x.id === id);
    if (!r) throw new Error('這個申請已經處理過了');
    r.askUser = true;
  }

  /**
   * @param {object} p
   */
  dropRequestsOf(p) {
    this.pending = this.pending.filter((r) => r.p !== p);
  }

  /**
   * 這位與會者除了自己的專案資料夾以外還能讀的資料夾：常駐白名單加上這場會議開放的
   * @param {object} p
   */
  readableDirs(p) {
    return [...this.baseDirs(), ...this.grants].filter((d, i, all) =>
      !access.isInside(d, p.dir) && all.findIndex((x) => x.toLowerCase() === d.toLowerCase()) === i);
  }

  /**
   * 不用問主持人就能代寫 .md 的資料夾：會議室自己替這個專案開的資料夾，加上這場會議允許過的；專案資料夾本身一律要問
   * @param {object} p
   */
  writableDirs(p) {
    return [projectOutputDir(this.meetingsDir, p.dir), ...this.writeGrants];
  }

  /**
   * 開放這些資料夾讀取，已經開放的不重複加；回傳真正新加的
   * @param {string[]} dirs
   */
  openForReading(dirs) {
    const covered = [...this.baseDirs(), ...this.grants];
    const added = dirs.filter((d) => !covered.some((c) => access.isInside(d, c)));
    this.grants.push(...added);
    return added;
  }

  /**
   * 主持人訊息裡貼的資料夾路徑自動開放給這場會議讀取
   * @param {string} text
   */
  grantFrom(text) {
    const { found, missing, roots } = access.pathsIn(text);
    const added = this.openForReading(found);
    const notes = [];
    if (added.length) notes.push(`已開放這場會議的與會者讀取：${added.join('、')}（只能讀，不能改）`);
    if (missing.length) notes.push(`找不到這些路徑，沒有開放：${missing.join('、')}`);
    if (roots.length) notes.push(`整顆磁碟不開放，請貼到資料夾層級：${roots.join('、')}`);
    if (notes.length) this.say(notes.join('\n'));
  }

  /**
   * 開放改專案裡的檔；範圍外的每次都要問
   * @param {object} code
   * @param {string} code.dir 專案資料夾
   * @param {string[]} code.scope 主持人同意的檔案或資料夾，這場都允許時會加進去
   * @param {(rel: string, content: Buffer|null) => void} code.write
   * @param {(ok: boolean) => void} code.onDecided 主持人對範圍外的修改按了決定
   */
  openCode(code) {
    this.code = code;
  }

  closeCode() {
    this.code = null;
    this.pending = this.pending.filter((r) => !r.change);
  }

  /**
   * 新檔案的名字沒照舊單元取時的說明；主持人同意過的名字不再問
   * @param {string} rel
   * @param {string} dir 專案資料夾
   */
  nameProblem(rel, dir) {
    const found = checkNewFile(rel, dir);
    return found && !this.namesOk.has(found.key) ? found : null;
  }

  /** 還有幾個改檔申請在等主持人 */
  pendingChanges() {
    return this.pending.filter((r) => r.change).length;
  }

  /**
   * @param {{raw: string}} change
   * @param {string} rel
   */
  applyChange(change, rel) {
    const file = path.join(this.code.dir, rel);
    this.code.write(rel, changedContent(this.fs.existsSync(file) ? this.fs.readFileSync(file) : null, change));
  }

  /**
   * 處理回答裡要改的專案檔：範圍內直接改，範圍外和刪檔排進待批准清單
   * @param {object} p
   * @param {string} text
   * @returns {{shown: string, changed: string[], failed: string[], asked: number}} shown 是要顯示在會議裡的文字
   */
  handleChanges(p, text) {
    const out = { shown: text, changed: [], failed: [], asked: 0 };
    for (const change of parseChanges(text)) {
      let note;
      try {
        const rel = projectFile(change.raw, this.code.dir);
        const name = change.kind === 'write' ? this.nameProblem(rel, this.code.dir) : null;
        // 取名走偏多半是沒看舊單元，先讓他自己改；真的是不同用途，他再寫一次才問主持人
        if (name?.near && !this.namesWarned.has(name.key)) {
          this.namesWarned.add(name.key);
          throw new Error(`檔名沒有照舊單元。${name.note}，請照用；真的是不同用途，說明原因再寫一次同樣的路徑，會問主持人`);
        }
        if (change.kind !== 'delete' && inScope(rel, this.code.scope) && !name) {
          this.applyChange(change, rel);
          out.changed.push(rel);
          note = `（${change.kind === 'write' ? '新增' : '改'}了 ${rel}）`;
        } else {
          this.askChange(p, change, rel, name);
          out.asked += 1;
          note = `（申請${CHANGE_NAMES[change.kind]} ${rel}，等主持人同意${name ? `。${name.note}` : ''}）`;
        }
      } catch (e) {
        out.failed.push(`${change.raw.trim()}：${e.message}`);
        note = `（沒有改 ${change.raw.trim()}：${e.message}）`;
      }
      out.shown = out.shown.replace(change.block, () => note);
    }
    out.changed = [...new Set(out.changed)];
    out.shown = out.shown.trim();
    return out;
  }

  /**
   * @param {object} p
   * @param {{kind: string, from?: string, to?: string}} change
   * @param {string} rel
   * @param {ReturnType<typeof checkNewFile>} [name] 檔名沒照舊單元取
   */
  askChange(p, change, rel, name = null) {
    const content = change.kind === 'edit' ? `原文：\n${change.from}\n\n改成：\n${change.to || '（刪掉這段）'}` : change.to ?? null;
    this.pending.push({ id: crypto.randomUUID(), p, kind: change.kind === 'write' ? 'create' : change.kind, path: path.join(this.code.dir, rel), content, exists: change.kind !== 'write', change, rel, nameKey: name?.key || '', nameNote: name?.note || '' });
  }

  /**
   * @param {object} r 改檔申請
   * @param {'session'|'once'|'deny'} decision
   */
  decideChange(r, decision) {
    const { p, change, rel } = r;
    const what = CHANGE_NAMES[change.kind];
    if (decision === 'deny') {
      p.deniedPermissions = (p.deniedPermissions || 0) + 1;
      this.say(`主持人拒絕 @${p.name} ${what} ${rel}`);
      this.code.onDecided(false);
      return;
    }
    if (r.nameKey) this.namesOk.add(r.nameKey);
    // 刪掉的檔救得回來，但主持人不一定會發現少了檔，所以刪檔每次都要問
    const always = decision === 'session' && change.kind !== 'delete';
    if (always) this.code.scope.push(rel);
    const same = always ? this.pending.filter((x) => x.change && x.rel === rel && x.change.kind !== 'delete') : [];
    this.pending = this.pending.filter((x) => !same.includes(x));
    let ok = true;
    for (const x of [r, ...same]) {
      try {
        this.applyChange(x.change, rel);
        this.say(`主持人同意，@${p.name} ${CHANGE_NAMES[x.change.kind]}了 ${rel}${always ? '，這次 Pair 再改這個檔都不再問' : ''}`);
      } catch (e) {
        ok = false;
        this.say(`主持人同意了，但 ${rel} 沒有改成：${e.message}`);
      }
    }
    this.code.onDecided(ok);
  }

  /**
   * @param {string} dir
   */
  revoke(dir) {
    const same = (d) => d.toLowerCase() === String(dir).toLowerCase();
    const before = this.grants.length + this.writeGrants.length;
    this.grants = this.grants.filter((d) => !same(d));
    this.writeGrants = this.writeGrants.filter((d) => !same(d));
    if (this.grants.length + this.writeGrants.length !== before) this.say(`已收回這場會議的權限：${dir}`);
  }

  /**
   * 處理 AI 回答裡的讀寫申請：能直接寫的就寫，其他的排進待批准清單；回傳要顯示在會議裡的文字
   * @param {object} p
   * @param {string} text
   * @param {string} [flowFile] 流程檔的圖會直接顯示在發言上面，不用再留一則「寫入了」
   */
  handleRequests(p, text, flowFile = '') {
    const { reads, writes } = access.parseRequests(text);
    let shown = text;
    // 用函式當取代內容，路徑裡的 $ 才不會被當成取代符號
    for (const w of writes) {
      const note = this.requestWrite(p, w, flowFile);
      shown = shown.replace(w.block, () => note);
    }
    for (const r of reads) {
      const note = this.requestRead(p, r.raw);
      shown = shown.replace(r.block, () => note);
    }
    return shown.trim();
  }

  /**
   * @param {object} p
   * @param {{raw: string, content: string}} w
   * @param {string} [flowFile]
   */
  requestWrite(p, { raw, content }, flowFile = '') {
    try {
      const file = access.resolveTarget(raw, projectOutputDir(this.meetingsDir, p.dir));
      if (!this.writableDirs(p).some((d) => access.isInside(file, d))) {
        this.pending.push({ id: crypto.randomUUID(), p, kind: 'write', path: file, content, exists: this.fs.existsSync(file) });
        return `（申請寫入 ${file}，等主持人同意）`;
      }
      access.writeMd(file, content);
      this.onWritten(p, file, content);
      if (file === flowFile) return '';
      this.say(`@${p.name} 寫入了 ${file}`);
      return `（已寫入 ${file}）`;
    } catch (e) {
      return `（寫入被拒：${e.message}）`;
    }
  }

  /**
   * @param {object} p
   * @param {string} raw
   */
  requestRead(p, raw) {
    const dir = access.resolveExistingDir(raw, p.dir);
    if (!dir) return `（申請讀取 ${raw}，但這個資料夾不存在）`;
    if ([p.dir, ...this.readableDirs(p)].some((d) => access.isInside(dir, d))) return `（${dir} 本來就能讀）`;
    if (!this.pending.some((x) => x.kind === 'read' && x.p === p && x.path.toLowerCase() === dir.toLowerCase())) {
      this.pending.push({ id: crypto.randomUUID(), p, kind: 'read', path: dir, content: null, exists: true });
    }
    return `（申請讀取 ${dir}，等主持人同意）`;
  }

  /**
   * 主持人在權限框按下的決定；允許讀取時回傳要請那位與會者接著做的話，其他情況回 null
   * @param {string} id
   * @param {'session'|'once'|'deny'} decision
   * @returns {{p: object, note: string}|null}
   */
  decide(id, decision) {
    const r = this.pending.find((x) => x.id === id);
    if (!r) throw new Error('這個申請已經處理過了');
    this.pending = this.pending.filter((x) => x !== r);
    if (r.change) {
      this.decideChange(r, decision);
      return null;
    }
    const { p, kind, path: target } = r;
    if (decision === 'deny') {
      p.deniedPermissions = (p.deniedPermissions || 0) + 1;
      this.say(`主持人拒絕 @${p.name} ${kind === 'read' ? '讀取' : '寫入'} ${target}`);
      return null;
    }
    if (kind === 'write') {
      const dir = path.dirname(target);
      if (decision === 'session') this.writeGrants.push(dir);
      access.writeMd(target, r.content);
      this.onWritten(p, target, r.content);
      this.say(`主持人同意，@${p.name} 寫入了 ${target}${decision === 'session' ? `，這場會議之後寫到 ${dir} 都不再問` : ''}`);
      return null;
    }
    if (decision === 'session') this.grants.push(target);
    else p.onceDirs = [...(p.onceDirs || []), target];
    this.say(`主持人允許 @${p.name} 讀取 ${target}${decision === 'session' ? '（這場會議都可以）' : '（只限下一次發言）'}`);
    return { p, note: `主持人已允許你讀取 ${target}，請讀取後接著完成剛才的回答。` };
  }
}

module.exports = { Permissions, projectOutputDir };
