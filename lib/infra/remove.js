const nodeFs = require('fs');
const path = require('path');

/**
 * 刪一個檔，本來就沒有也算完成。
 * 不用 fs.rmSync：Windows 上的 Node 24.11.1 用它刪路徑含中文的檔會整個當掉，連錯誤都攔不到
 * @param {string} file
 * @param {typeof import('fs')} [fs]
 */
function removeFile(file, fs = nodeFs) {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

/**
 * 刪檔案或整個資料夾；遇到連結只刪連結，不會刪到它指向的內容
 * @param {string} target
 */
function removeTree(target) {
  const stat = nodeFs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    removeFile(target);
    return;
  }
  for (const name of nodeFs.readdirSync(target)) removeTree(path.join(target, name));
  nodeFs.rmdirSync(target);
}

module.exports = { removeFile, removeTree };
