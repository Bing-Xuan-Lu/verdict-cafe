const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Decisions } = require('../lib/infra/decisions');

/**
 * 建一個測試用暫存資料夾，測完自動刪掉
 */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-meet-decisions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {string} root
 * @param {string} rel
 * @param {string} content
 */
function put(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

test('資料夾不存在或為空時回傳空陣列', (t) => {
  const dir = tempDir(t);
  const empty = new Decisions({ dir });
  assert.deepEqual(empty.list(), []);

  const missing = new Decisions({ dir: path.join(dir, 'nope') });
  assert.deepEqual(missing.list(), []);
});

test('依時間由新到舊排序，且不列非決議檔', (t) => {
  const dir = tempDir(t);
  put(dir, 'proj-a/2026-12-20_0930_舊議題_後端.md', '# 會議決議：舊議題\n- 本專案身分：@後端\n\n## 我的待辦\n- [ ] 做 A\n');
  put(dir, 'proj-b/2026-12-21_1405_新議題_前端.md', '# 會議決議：新議題\n- 本專案身分：@前端\n\n## 我的待辦\n- [x] 已完成 B\n');
  put(dir, 'proj-a/spec.md', '# AI 代寫的規格檔\n');
  put(dir, 'proj-a/notes.txt', '不是 md');

  const list = new Decisions({ dir }).list();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'proj-b/2026-12-21_1405_新議題_前端.md');
  assert.equal(list[0].project, 'proj-b');
  assert.equal(list[0].topic, '新議題');
  assert.equal(list[0].name, '前端');
  assert.equal(list[0].openTodos, 0);
  assert.equal(list[0].doneTodos, 1);

  assert.equal(list[1].id, 'proj-a/2026-12-20_0930_舊議題_後端.md');
  assert.equal(list[1].openTodos, 1);
  assert.equal(list[1].doneTodos, 0);
});

test('待辦計數排除「無」與「…」，且會議全文裡的同名標題不算進去也不出現在 markdown', (t) => {
  const dir = tempDir(t);
  const content = [
    '# 會議決議：匯入功能',
    '- 本專案身分：@後端（角色：負責 API）',
    '',
    '## 我的待辦',
    '- [ ] 實作預覽端點',
    '- [x] 補單元測試',
    '- [ ] 無',
    '- [ ] …（沒有）',
    '',
    '## 未決事項',
    '- [ ] 這不在我的待辦裡',
    '',
    '---',
    '',
    '<details><summary>會議全文</summary>',
    '',
    '## 我的待辦',
    '- [ ] 會議全文裡提到的假待辦',
    '</details>',
    '',
  ].join('\n');
  const id = 'member-demo/2026-12-21_2107_匯入功能_後端.md';
  put(dir, id, content);

  const d = new Decisions({ dir });
  const [item] = d.list();
  assert.equal(item.openTodos, 1);
  assert.equal(item.doneTodos, 1);

  const doc = d.read(id);
  assert.equal(doc.project, 'member-demo');
  assert.equal(doc.topic, '匯入功能');
  assert.equal(doc.name, '後端');
  assert.deepEqual(doc.todos, [
    { text: '實作預覽端點', done: false },
    { text: '補單元測試', done: true },
  ]);
  assert.ok(!doc.markdown.includes('會議全文'));
  assert.ok(!doc.markdown.includes('假待辦'));
});

test('read 會擋住路徑跳脫、絕對路徑、磁碟代號與非 .md', (t) => {
  const dir = tempDir(t);
  const d = new Decisions({ dir });
  for (const bad of ['../secret.md', 'a/../../secret.md', '/etc/passwd.md', 'C:\\temp\\a.md', 'proj/2026-12-21_1000_a_b.txt', 'proj/notes.md']) {
    assert.throws(() => d.read(bad), /不合法|只能讀取|不是會議室/);
  }
});

test('單支檔讀不到時跳過，不影響其他決議檔', (t) => {
  const dir = tempDir(t);
  const good = put(dir, 'p/2026-12-21_1000_正常_甲.md', '# 會議決議：正常\n- 本專案身分：@甲\n');
  const bad = put(dir, 'p/2026-12-21_0900_壞掉_乙.md', '# 會議決議：壞掉\n');
  const fakeFs = {
    existsSync: (p) => fs.existsSync(p),
    readdirSync: (p, o) => fs.readdirSync(p, o),
    readFileSync: (p, enc) => {
      if (path.resolve(p) === path.resolve(bad)) throw new Error('EACCES');
      return fs.readFileSync(p, enc);
    },
  };
  const list = new Decisions({ fs: fakeFs, dir }).list();
  assert.equal(list.length, 1);
  assert.equal(path.basename(good), '2026-12-21_1000_正常_甲.md');
  assert.equal(list[0].topic, '正常');
});
