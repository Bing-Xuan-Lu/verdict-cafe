const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { removeFile, removeTree } = require('../lib/infra/remove');

/**
 * 開一個名稱含中文的暫存資料夾
 */
function chineseDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-remove-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '專案');
  fs.mkdirSync(dir);
  return dir;
}

test('刪得掉中文檔名，本來就沒有也不出錯；資料夾不會被當成檔案刪掉', (t) => {
  const dir = chineseDir(t);
  const file = path.join(dir, '說明.md');
  fs.writeFileSync(file, 'x');
  removeFile(file);
  assert.equal(fs.existsSync(file), false);
  removeFile(file);
  assert.throws(() => removeFile(dir));
  assert.ok(fs.existsSync(dir));
});

test('整個中文資料夾刪得掉，唯讀檔也刪；連結只刪連結，指向的內容還在', (t) => {
  const dir = chineseDir(t);
  const target = path.join(dir, '要刪的');
  const outside = path.join(dir, '外面');
  fs.mkdirSync(path.join(target, '裡面'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(target, '裡面', '唯讀.txt'), 'x', { mode: 0o444 });
  fs.writeFileSync(path.join(outside, '留著.txt'), 'x');
  fs.symlinkSync(outside, path.join(target, '連結'), 'junction');
  removeTree(target);
  assert.equal(fs.existsSync(target), false);
  assert.ok(fs.existsSync(path.join(outside, '留著.txt')));
  removeTree(target);
});
