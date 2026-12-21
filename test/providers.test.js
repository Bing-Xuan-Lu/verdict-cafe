const test = require('node:test');
const assert = require('node:assert/strict');
const { providers, createRegistry } = require('../lib/providers');
const mcp = require('../lib/ai/mcp');
const { fakeProvider, openMeeting } = require('../test-support/fakes');

test('內建三家都登記了，而且各自照介面實作', () => {
  assert.deepEqual(providers.all().map((p) => p.id), ['claude', 'agy', 'codex']);
  assert.ok(providers.all().every((p) => typeof p.mcp.supported === 'boolean'));
});

test('不認得的 AI 會丟出錯誤', () => {
  assert.equal(providers.has('nobody'), false);
  assert.throws(() => providers.get('nobody'), /不支援的 AI：nobody/);
});

test('少實作一項或重複登記，登記時就擋下', () => {
  const { run, ...broken } = fakeProvider('broken');
  assert.throws(() => createRegistry([broken]), /broken 沒有照介面實作：run/);
  assert.throws(() => createRegistry([fakeProvider('a'), fakeProvider('a')]), /重複登記/);
});

test('舊對話編號格式不對時，三家都不會去找檔案', () => {
  for (const p of providers.all()) {
    assert.equal(p.findSessionFile('../../secret'), null);
    assert.throws(() => p.estimateSession('../../secret'), /找不到/);
  }
});

test('不支援 MCP 的 AI 不能勾 MCP，支援的只收清單裡有的', () => {
  const plain = fakeProvider('plain');
  const rich = { ...fakeProvider('rich'), mcp: { supported: true, listFor: () => [{ name: 'db', detail: '' }], argsFor: () => [] } };
  assert.deepEqual(mcp.validate(plain, 'x', []), []);
  assert.throws(() => mcp.validate(plain, 'x', ['db']), /還沒支援/);
  assert.deepEqual(mcp.validate(rich, 'x', ['db', 'db']), ['db']);
  assert.throws(() => mcp.validate(rich, 'x', ['mail']), /沒有這些 MCP：mail/);
});

test('第四家 AI 只要登記就能開會、結案、清掉暫時對話', async (t) => {
  const fourth = fakeProvider('fourth', ['我的看法是先做登入', '## 決議\n- 先做登入']);
  const { meeting, history, dir } = openMeeting(t, [fourth]);
  meeting.addParticipant({ dir: dir('shop'), engine: 'fourth' });
  await meeting.send({ text: '先做什麼', mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 });
  assert.match(fourth.calls[0].prompt, /fourth 的工具規則/);
  const written = await meeting.end();
  assert.equal(written.length, 1);
  assert.equal(history.records[0].participants[0].engine, 'FOURTH');
  assert.deepEqual(fourth.deleted, ['fourth-1']);
});
