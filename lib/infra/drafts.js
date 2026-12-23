const nodeFs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { removeFile } = require('./remove');

const DRAFTS_DIR = path.join(DATA_DIR, 'drafts');
const SAVE_EVERY_MS = 500;

/**
 * 開著的會議隨時存一份，正常關閉就刪掉；開會議室時檔案還在，代表上次沒有正常關閉
 */
class Drafts {
  /**
   * @param {object} [deps]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.dir]
   */
  constructor({ fs = nodeFs, dir = DRAFTS_DIR } = {}) {
    this.fs = fs;
    this.dir = dir;
    this.timer = null;
  }

  /**
   * @param {number} port
   */
  file(port) {
    return path.join(this.dir, `${port}.json`);
  }

  /**
   * @param {number} port
   */
  has(port) {
    return this.fs.existsSync(this.file(port));
  }

  /**
   * 發言中每個動作都會通知一次，所以隔一段時間才存，存的是當下最新的內容
   * @param {number} port
   * @param {() => object|null} read 沒有東西要留時回 null
   */
  saveSoon(port, read) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        const draft = read();
        if (draft) this.save(port, draft);
        else this.remove(port);
      } catch (e) {
        // 存不進去不能連累正在開的會，下次有變動會再試
        console.error(`會議自動存檔失敗：${e.message}`);
      }
    }, SAVE_EVERY_MS);
  }

  /**
   * 先寫到旁邊再換過去，寫到一半當掉才不會連上一份都壞掉
   * @param {number} port
   * @param {object} draft
   */
  save(port, draft) {
    this.fs.mkdirSync(this.dir, { recursive: true });
    const temp = `${this.file(port)}.tmp`;
    this.fs.writeFileSync(temp, JSON.stringify(draft), 'utf8');
    this.fs.renameSync(temp, this.file(port));
  }

  /**
   * @param {number} port
   * @returns {object|null}
   */
  load(port) {
    return this.has(port) ? JSON.parse(this.fs.readFileSync(this.file(port), 'utf8')) : null;
  }

  /**
   * @param {number} port
   */
  remove(port) {
    clearTimeout(this.timer);
    this.timer = null;
    removeFile(this.file(port), this.fs);
  }
}

module.exports = { Drafts };
