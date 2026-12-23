const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseChanges, projectFile, splitPaths, changedContent } = require('../lib/infra/code-edits');
const { StepDiff, gitReason } = require('../lib/infra/step-diff');
const { Permissions } = require('../lib/meeting/permissions');

/**
 * 開一個有 git 的暫存專案
 */
function project(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-code-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'shop');
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  return { root, dir, git, read, steps: new StepDiff({ dir, id: 'p1', root: path.join(root, 'pair') }) };
}

/**
 * 開放 scope 裡的檔給一位 Driver 改
 */
function opened(t, files, scope) {
  const p = project(t, files);
  const step = { files: {} };
  const said = [];
  const decided = [];
  const permissions = new Permissions({ meetingsDir: p.root, say: (x) => said.push(x), onWritten() {}, baseDirs: () => [] });
  permissions.openCode({ dir: p.dir, scope, write: (rel, content) => p.steps.write(step, rel, content), onDecided: (ok) => decided.push(ok) });
  return { ...p, step, said, decided, permissions, ai: { name: 'a' } };
}

const edit = (file, from, to) => `<<<EDIT ${file}>>>\n${from}\n<<<TO>>>\n${to}\n<<<END>>>`;

test('範圍內直接改，範圍外要問，允許這場之後就不再問', (t) => {
  const { permissions, ai, read, decided } = opened(t, { 'src/a.js': 'let a = 1;\n', 'b.js': 'let b = 1;\n' }, ['src']);
  const r = permissions.handleChanges(ai, `改好了\n${edit('src/a.js', 'let a = 1;', 'let a = 2;')}\n${edit('b.js', 'let b = 1;', 'let b = 2;')}`);
  assert.deepEqual(r.changed, ['src/a.js']);
  assert.equal(r.asked, 1);
  assert.equal(r.shown, '改好了\n（改了 src/a.js）\n（申請修改 b.js，等主持人同意）');
  assert.equal(read('src/a.js'), 'let a = 2;\n');
  assert.equal(read('b.js'), 'let b = 1;\n');
  permissions.decide(permissions.pending[0].id, 'session');
  assert.equal(read('b.js'), 'let b = 2;\n');
  assert.deepEqual(decided, [true]);
  assert.deepEqual(permissions.handleChanges(ai, edit('b.js', 'let b = 2;', 'let b = 3;')).changed, ['b.js']);
});

test('刪檔在範圍內也要問，拒絕就不刪', (t) => {
  const { permissions, ai, dir, decided } = opened(t, { 'a.js': 'x\n' }, ['']);
  assert.equal(permissions.handleChanges(ai, '<<<DELETE a.js>>>').asked, 1);
  permissions.decide(permissions.pending[0].id, 'deny');
  assert.ok(fs.existsSync(path.join(dir, 'a.js')));
  assert.deepEqual(decided, [false]);
  permissions.handleChanges(ai, '<<<DELETE a.js>>>');
  permissions.decide(permissions.pending[0].id, 'once');
  assert.equal(fs.existsSync(path.join(dir, 'a.js')), false);
});

test('機密檔、.git 與專案外面，開放整個專案也改不了', (t) => {
  const { dir, root } = project(t, { 'a.js': 'x\n' });
  for (const raw of ['.env', 'conf/.env.local', 'prod.env', 'credentials.json', 'cert/site.key', '.git/config', '.GIT/hooks/x', '.env.', 'a.js:hidden', '../other.js', 'C:/Windows/x.js']) {
    assert.throws(() => projectFile(raw, dir), undefined, raw);
  }
  fs.mkdirSync(path.join(root, 'outside'));
  fs.symlinkSync(path.join(root, 'outside'), path.join(dir, 'link'), 'junction');
  assert.throws(() => projectFile('link/x.js', dir), /連到專案外面/);
  assert.equal(projectFile('`src/new.js`', dir), 'src/new.js');
  assert.equal(projectFile('src/environment.js', dir), 'src/environment.js');
});

test('原文要剛好一處：找不到、兩處、非 UTF-8 都退回，檔案不動', (t) => {
  const { permissions, ai, read } = opened(t, { 'a.js': 'x = 1;\nx = 1;\n' }, ['']);
  const r = permissions.handleChanges(ai, `${edit('a.js', 'x = 1;', 'x = 2;')}\n${edit('a.js', 'y', 'z')}`);
  assert.equal(r.failed.length, 2);
  assert.match(r.failed[0], /不只一次/);
  assert.match(r.failed[1], /找不到/);
  assert.equal(read('a.js'), 'x = 1;\nx = 1;\n');
  assert.throws(() => changedContent(Buffer.from([0xa4, 0xa4]), { kind: 'edit', from: 'a', to: 'b' }), /UTF-8/);
  assert.throws(() => changedContent(Buffer.from('x'), { kind: 'write', to: 'b' }), /已經有了/);
});

test('改檔保留原本的換行，整行刪掉不留空行，$ 不會被當成取代符號', () => {
  const run = (text, from, to) => changedContent(Buffer.from(text), { kind: 'edit', from, to }).toString();
  assert.equal(run('a\r\nb\r\nc\r\n', 'a\nb', 'a\n$&\nb'), 'a\r\n$&\r\nb\r\nc\r\n');
  assert.equal(run('a\nb\nc\n', 'b', ''), 'a\nc\n');
  assert.equal(run('a\r\nb\nc\r\n', 'c', 'd'), 'a\r\nb\nd\r\n');
  const [del, big] = parseChanges('<<<EDIT a.js>>>\nold\n<<<TO>>>\n<<<END>>>\n<<<WRITE b.md>>>\n<<<DELETE a.js>>>\n<<<END>>>');
  assert.equal(del.to, '');
  assert.equal(big.kind, 'write');
});

test('只看得到這一步改的，不動暫存區，還原後一個位元組都不差', async (t) => {
  const { dir, git, steps, read } = project(t, { 'a.js': 'one\r\ntwo\r\n', '.gitignore': 'log\n' });
  fs.writeFileSync(path.join(dir, 'before.js'), '開始前就有的改動\n');
  fs.writeFileSync(path.join(dir, '.env'), 'KEY=1\n');
  const status = git('status', '--porcelain');
  const objects = git('count-objects');
  const before = await steps.snap();
  const step = { files: {} };
  steps.write(step, 'a.js', Buffer.from('one\r\n2\r\n'));
  steps.write(step, 'a.js', Buffer.from('one\r\n3\r\n'));
  steps.write(step, 'new/中文.js', Buffer.from('new\n'));
  fs.writeFileSync(path.join(dir, '.env'), 'KEY=2\n');
  const all = await steps.since(before);
  assert.deepEqual(all.files, ['a.js', 'new/中文.js']);
  assert.match(all.text, /\+3/);
  assert.doesNotMatch(all.text, /KEY|開始前/);
  assert.deepEqual((await steps.since(before, ['a.js'])).files, ['a.js']);
  steps.restore(step);
  assert.equal(read('a.js'), 'one\r\ntwo\r\n');
  assert.equal(fs.existsSync(path.join(dir, 'new/中文.js')), false);
  assert.equal(git('status', '--porcelain'), status);
  assert.equal(git('count-objects'), objects);
});

test('這一步之後又被別人改過，就不還原', (t) => {
  const { dir, steps, read } = project(t, { 'a.js': '1\n' });
  const step = { files: {} };
  steps.write(step, 'a.js', Buffer.from('2\n'));
  fs.writeFileSync(path.join(dir, 'a.js'), '主持人自己改的\n');
  assert.throws(() => steps.restore(step), /沒有還原/);
  assert.equal(read('a.js'), '主持人自己改的\n');
});

const blockedAt = (file) => new Error(`git 執行失敗：error: unable to write file D:\\x\\objects/${file}: Permission denied\nfatal: git-write-tree: error building trees`);

/**
 * 讓 git 前幾次照指定的錯誤失敗，之後照常執行
 */
function failing(t, errors) {
  const { dir, root } = project(t, { 'a.js': '1\n' });
  const waits = [];
  const steps = new StepDiff({ dir, id: 'p2', root: path.join(root, 'pair'), wait: async (ms) => { waits.push(ms); } });
  const run = steps.runGit.bind(steps);
  let writes = 0;
  steps.runGit = (args, env) => {
    if (args[0] !== 'write-tree') return run(args, env);
    writes += 1;
    const e = errors(writes);
    return e ? Promise.reject(e) : run(args, env);
  };
  return { steps, waits, writes: () => writes };
}

test('存檔暫時被擋住會自己再試，成功就接著做', async (t) => {
  const { steps, waits, writes } = failing(t, (n) => (n <= 3 ? blockedAt(`7f/${n}`) : null));
  assert.match(await steps.snap(), /^[0-9a-f]{40}$/);
  assert.equal(writes(), 4);
  assert.deepEqual(waits, [250, 500, 750]);
});

test('存檔一直被擋住才停，用白話寫原因；卡在同一個檔就提早停', async (t) => {
  const same = failing(t, () => blockedAt('7f/49'));
  await assert.rejects(same.steps.snap(), (e) => e.writeBlocked && /存檔被擋住，自動試了 10 次/.test(e.message) && /7f\/49/.test(e.message));
  assert.equal(same.writes(), 10);
  const moving = failing(t, (n) => blockedAt(`7f/${n}`));
  await assert.rejects(moving.steps.snap(), /自動試了 30 次/);
});

test('警告再多行也看得到真正的錯誤', () => {
  const warnings = Array.from({ length: 50 }, (_, i) => `warning: in the working copy of 'f${i}.php', LF will be replaced by CRLF the next time Git touches it`).join('\n');
  assert.equal(gitReason(`${warnings}\nerror: unable to write file objects/7f/49: Permission denied\n`, 'x'), 'error: unable to write file objects/7f/49: Permission denied');
  assert.equal(gitReason(warnings, 'Command failed'), 'Command failed');
});

test('不是存檔被擋住的錯誤不重試', async (t) => {
  const { steps, waits, writes } = failing(t, () => new Error('git 執行失敗：fatal: not a git repository'));
  await assert.rejects(steps.snap(), /not a git repository/);
  assert.equal(writes(), 1);
  assert.deepEqual(waits, []);
});

test('沒有 git 的專案不能 Pair', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-nogit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(new StepDiff({ dir, id: 'x', root: path.join(dir, 'pair') }).assertReady(), /要有 git/);
});

test('一行寫好幾個檔會拆開，省略的資料夾照前一個補上', (t) => {
  const { dir } = project(t, { 'admin/dict/list.php': '1', 'admin/menu.php': '1', 'readme.md': '1', 'docs/a b.md': '1', 'docs/x、y.md': '1', 'cronjobs/run': '1' });
  const paths = (line) => splitPaths(line, dir).map((x) => projectFile(x, dir));
  assert.deepEqual(paths('admin/dict/list.php、_modal.php、add_.php'), ['admin/dict/list.php', 'admin/dict/_modal.php', 'admin/dict/add_.php']);
  assert.deepEqual(paths('admin/menu.php, readme.md；cronjobs'), ['admin/menu.php', 'readme.md', 'cronjobs']);
  assert.deepEqual(paths('a.js b.js　c.js'), ['a.js', 'b.js', 'c.js']);
  assert.deepEqual(paths('admin/、x.php'), ['admin', 'admin/x.php']);
  assert.deepEqual(paths('`new.js`、`src/other.js`'), ['new.js', 'src/other.js']);
  assert.deepEqual(paths('.'), ['']);
});

test('檔名本身有空白或頓號不會被拆壞，看不出來就請主持人分行', (t) => {
  const { dir } = project(t, { 'docs/a b.md': '1', 'docs/x、y.md': '1', 'src/index.js': '1', 'admin/config.php': '1', 'config.php': '1' });
  const paths = (line) => splitPaths(line, dir).map((x) => projectFile(x, dir));
  assert.deepEqual(paths('docs/a b.md'), ['docs/a b.md']);
  assert.deepEqual(paths('docs/x、y.md'), ['docs/x、y.md']);
  assert.deepEqual(paths('docs/會議 記錄.md'), ['docs/會議 記錄.md']);
  assert.deepEqual(paths('"docs/new 1.md"、src/index.js'), ['docs/new 1.md', 'src/index.js']);
  assert.throws(() => paths('docs 2/x.md'), /看不出/);
  assert.throws(() => paths('admin/a.php、config.php'), /有兩個/);
  assert.throws(() => paths('src/index.js、.env'), /密碼或金鑰/);
});
