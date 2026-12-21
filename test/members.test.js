const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Members, checkCard } = require('../lib/infra/members');

const CARD = { name: '後端', dir: 'D:\\proj', engine: 'claude', model: 'opus', modelLabel: 'Opus', role: '後端', mcp: ['db', 'gone'] };
const ENV = {
  dirExists: () => true,
  engineProblem: () => '',
  modelsOf: () => ({ options: [{ value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }], recommended: 'sonnet', defaultLabel: '預設' }),
  mcpOf: () => ['db', 'gone'],
};

function openStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-members-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new Members({ file: path.join(root, 'sub', 'members.json') });
}

test('存卡後重開讀得回來，不留舊對話', (t) => {
  const store = openStore(t);
  assert.deepStrictEqual(store.list(), []);
  store.save({ ...CARD, sourceTitle: '舊對話', summary: '摘要' });
  const [card] = new Members({ file: store.file }).list();
  assert.strictEqual(card.name, '後端');
  assert.deepStrictEqual(card.mcp, ['db', 'gone']);
  assert.ok(!('summary' in card) && !('sourceTitle' in card));
});

test('同專案同名稱要明講覆蓋才會蓋掉，而且只留一張', (t) => {
  const store = openStore(t);
  const first = store.save(CARD);
  assert.throws(() => store.save({ ...CARD, dir: 'd:\\PROJ\\' }), /已經有/);
  const next = store.save({ ...CARD, role: '改過' }, true);
  assert.strictEqual(next.id, first.id);
  assert.deepStrictEqual(store.list().map((c) => c.role), ['改過']);
  store.save({ ...CARD, dir: 'D:\\other' });
  assert.strictEqual(store.list().length, 2);
});

test('刪卡只刪那一張；刪不存在的會講清楚', (t) => {
  const store = openStore(t);
  const a = store.save(CARD);
  store.save({ ...CARD, name: '前端' });
  store.remove(a.id);
  assert.deepStrictEqual(store.list().map((c) => c.name), ['前端']);
  assert.throws(() => store.remove(a.id), /找不到這張會員卡/);
});

test('檔案壞掉時不准當成沒有卡片，否則下次存卡會蓋掉全部', (t) => {
  const store = openStore(t);
  store.save(CARD);
  fs.writeFileSync(store.file, '{壞掉');
  assert.throws(() => store.save({ ...CARD, name: '前端' }), /會員卡檔案壞了/);
  assert.strictEqual(fs.readFileSync(store.file, 'utf8'), '{壞掉');
});

test('資料夾不見或 AI 不能用就擋下', () => {
  assert.strictEqual(checkCard(CARD, { ...ENV, dirExists: () => false }).blocked, '找不到資料夾');
  assert.strictEqual(checkCard(CARD, { ...ENV, engineProblem: () => '沒登入' }).blocked, '沒登入');
  assert.strictEqual(checkCard(CARD, ENV).blocked, '');
});

test('模型下架改用建議模型，MCP 移除就不帶，兩件都要說', () => {
  const r = checkCard({ ...CARD, model: 'old', modelLabel: 'Old' }, { ...ENV, mcpOf: () => ['db'] });
  assert.strictEqual(r.blocked, '');
  assert.strictEqual(r.card.model, 'sonnet');
  assert.deepStrictEqual(r.card.mcp, ['db']);
  assert.strictEqual(r.notes.length, 2);
  assert.deepStrictEqual(checkCard(CARD, ENV).notes, []);
});
