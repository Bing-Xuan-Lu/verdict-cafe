const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { removeFile } = require('./remove');

const SLOTS_DIR = path.join(DATA_DIR, 'slots');
const MAX_SPEAKING = Math.max(1, Number(process.env.MEET_MAX_SPEAKING) || 5);
const STALE_MS = Number(process.env.MEET_TIMEOUT_MS || 10 * 60 * 1000) + 5 * 60 * 1000;
const RETRY_MS = 400;

/**
 * 名額檔的主人已經不在，或占用時間超過一次發言的上限
 * @param {string} file
 */
function isStale(file) {
  try {
    const { pid, at } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() - at > STALE_MS) return true;
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

/**
 * 搶一個名額檔；全滿回 null
 */
function tryAcquire() {
  fs.mkdirSync(SLOTS_DIR, { recursive: true });
  for (let i = 0; i < MAX_SPEAKING; i++) {
    const file = path.join(SLOTS_DIR, `${i}.json`);
    if (fs.existsSync(file) && isStale(file)) removeFile(file);
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return file;
    } catch (e) {
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e.code)) throw e;
    }
  }
  return null;
}

/**
 * 拿到發言名額才執行；名額由這台電腦上所有會議室共用，滿了就等
 * @param {() => Promise<any>} job
 * @param {{onQueue?: (waiting: boolean) => void, isCancelled?: () => boolean}} [opt]
 */
async function withSlot(job, { onQueue, isCancelled } = {}) {
  let file = tryAcquire();
  if (!file) {
    onQueue?.(true);
    try {
      while (!file) {
        if (isCancelled?.()) throw new Error('已停止');
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        file = tryAcquire();
      }
    } finally {
      onQueue?.(false);
    }
  }
  try {
    return await job();
  } finally {
    removeFile(file);
  }
}

module.exports = { withSlot, MAX_SPEAKING };
