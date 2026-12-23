const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { removeFile, removeTree } = require('./remove');
const { SECRET_GLOBS } = require('./code-edits');

const PAIR_DIR = path.join(DATA_DIR, 'pair');
const GIT_TIMEOUT_MS = 60000;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** 沒被 .gitignore 排除的機密檔，內容不能複製到會議室的資料夾，也不能拿給 AI 看 */
const SECRET_PATHS = SECRET_GLOBS.map((g) => `:(exclude,glob,icase)**/${g}`);

/** git 寫不進檔案，多半是別的程式剛好鎖住，過一下就好 */
const WRITE_BLOCKED_RE = /unable to (?:write (?:file|new index file|loose object file|sha1 file)|create temporary file)|insufficient permission for adding an object|failed to insert into database/i;
const WRITE_TRIES = 30;
/** 一直卡在同一個檔，再試也沒用 */
const SAME_BLOCK_LIMIT = 10;

/**
 * git 失敗的原因；換行符號之類的警告會有很多行，留著會把真正的錯誤擠掉
 * @param {string} stderr
 * @param {string} fallback git 什麼都沒說時用的
 */
function gitReason(stderr, fallback) {
  const lines = String(stderr || '').split(/\r?\n/).filter((x) => x.trim() && !/^(warning|hint):/i.test(x));
  return (lines.join('\n') || fallback).trim().slice(0, 300);
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {Buffer|null} content
 */
function fingerprint(content) {
  return content ? crypto.createHash('sha256').update(content).digest('hex') : '';
}

/**
 * @param {string} file
 * @returns {Buffer|null} 檔案不存在就是 null
 */
function readOrNull(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

/**
 * 記住每一步改了什麼：用 git 比對出改了哪幾行，另外留改之前的原檔供還原。
 * 所有資料都放在會議室自己的資料夾，不動專案的 .git 與暫存區
 */
class StepDiff {
  /**
   * @param {object} opt
   * @param {string} opt.dir 專案資料夾
   * @param {string} opt.id 這次 Pair 的編號
   * @param {string} [opt.root]
   * @param {(ms: number) => Promise<void>} [opt.wait] 寫檔被擋住時，隔多久再試
   */
  constructor({ dir, id, root = PAIR_DIR, wait = sleep }) {
    this.dir = dir;
    this.wait = wait;
    this.store = path.join(root, id);
  }

  /**
   * 執行 git；寫檔暫時被擋住就自己再試，其他錯誤馬上停
   * @param {string[]} args
   * @param {object} [env]
   * @returns {Promise<string>}
   */
  async git(args, env = {}) {
    let last = '';
    let same = 0;
    for (let tried = 1; ; tried++) {
      try {
        return await this.runGit(args, env);
      } catch (e) {
        const blocked = e.message.split('\n').find((x) => WRITE_BLOCKED_RE.test(x));
        if (!blocked) throw e;
        same = blocked === last ? same + 1 : 1;
        last = blocked;
        if (tried >= WRITE_TRIES || same >= SAME_BLOCK_LIMIT) {
          throw Object.assign(new Error(`存檔被擋住，自動試了 ${tried} 次還是不行。可能是防毒軟體或別的程式鎖住檔案；會議室沒有壞，專案的檔案也沒有受影響。過一下按「繼續」再試。git 的訊息：${blocked.trim()}`), { writeBlocked: true });
        }
        await this.wait(Math.min(250 * tried, 3000));
      }
    }
  }

  /**
   * @param {string[]} args
   * @param {object} env
   * @returns {Promise<string>}
   */
  runGit(args, env) {
    return new Promise((resolve, reject) => {
      execFile('git', ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], {
        cwd: this.dir, env: { ...process.env, ...env }, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: 'utf8',
      }, (e, stdout, stderr) => (e ? reject(new Error(`git 執行失敗：${gitReason(stderr, e.message)}`)) : resolve(stdout)));
    });
  }

  /** 沒有 git 就沒有退路，不開放改檔 */
  async assertReady() {
    try {
      this.gitDir = path.resolve(this.dir, (await this.git(['rev-parse', '--git-common-dir'])).trim());
      this.index = path.resolve(this.dir, (await this.git(['rev-parse', '--git-path', 'index'])).trim());
    } catch (e) {
      throw new Error(`這個專案不能 Pair：要有 git 才看得出每一步改了什麼。${e.message}`);
    }
  }

  /** 讀得到專案原本的內容，新產生的只寫進會議室自己的資料夾 */
  env() {
    const objects = path.join(this.store, 'objects');
    fs.mkdirSync(objects, { recursive: true });
    return { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(this.gitDir, 'objects') };
  }

  /**
   * 拍下專案現在的樣子
   * @returns {Promise<string>} 之後拿來比對的編號
   */
  async snap() {
    if (!this.gitDir) await this.assertReady();
    const env = { ...this.env(), GIT_INDEX_FILE: path.join(this.store, 'index') };
    removeFile(env.GIT_INDEX_FILE);
    if (fs.existsSync(this.index)) fs.copyFileSync(this.index, env.GIT_INDEX_FILE);
    await this.git(['add', '-A', '--', '.', ...SECRET_PATHS], env);
    return (await this.git(['write-tree'], env)).trim();
  }

  /**
   * 從 before 到現在改了什麼
   * @param {string} before
   * @param {string[]} [only] 只看這些檔（相對專案資料夾）；不給就看全部
   * @returns {Promise<{text: string, files: string[]}>}
   */
  async since(before, only) {
    const now = await this.snap();
    const paths = only ? only.map((f) => `:(literal)${f.replace(/\\/g, '/')}`) : ['.', ...SECRET_PATHS];
    const diff = (...opt) => this.git(['diff', '--no-ext-diff', '--no-textconv', '--relative', ...opt, before, now, '--', ...paths], this.env());
    const names = await diff('--name-only', '-z');
    return { text: await diff(), files: names.split('\0').filter(Boolean) };
  }

  /**
   * 改檔並留下這一步改之前的原檔
   * @param {{files: Record<string, {kept: string, after: string}>}} step kept 是原檔存放的檔名，空字串代表原本沒有這個檔
   * @param {string} rel
   * @param {Buffer|null} content null 是刪掉
   */
  write(step, rel, content) {
    const file = path.join(this.dir, rel);
    const known = step.files[rel];
    if (!known) {
      const original = readOrNull(file);
      const kept = original ? crypto.randomUUID() : '';
      if (kept) {
        fs.mkdirSync(this.store, { recursive: true });
        fs.writeFileSync(path.join(this.store, kept), original);
      }
      step.files[rel] = { kept, after: '' };
    }
    if (content) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    } else {
      removeFile(file);
    }
    step.files[rel].after = fingerprint(content);
  }

  /**
   * 把這一步改過的檔放回改之前的樣子；有人在那之後又改過就整步不動，免得蓋掉他的內容
   * @param {{files: Record<string, {kept: string, after: string}>}} step
   */
  restore(step) {
    const list = Object.entries(step.files).map(([rel, x]) => ({ rel, ...x, file: path.join(this.dir, rel) }));
    const touched = list.filter((x) => fingerprint(readOrNull(x.file)) !== x.after);
    if (touched.length) throw new Error(`沒有還原：${touched.map((x) => x.rel).join('、')} 在這一步之後又被改過，還原會蓋掉後來的內容。請自己用 git 或編輯器處理`);
    for (const x of list) {
      if (x.kept) {
        fs.mkdirSync(path.dirname(x.file), { recursive: true });
        fs.copyFileSync(path.join(this.store, x.kept), x.file);
      } else {
        removeFile(x.file);
      }
    }
    return list.map((x) => x.rel);
  }

  /** Pair 結束後，留著的原檔與比對資料都不需要了 */
  clean() {
    removeTree(this.store);
  }
}

module.exports = { StepDiff, gitReason };
