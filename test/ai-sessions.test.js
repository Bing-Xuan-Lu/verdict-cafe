const test = require('node:test');
const assert = require('node:assert');
const { AiSessions } = require('../lib/meeting/ai-sessions');
const { createRegistry } = require('../lib/providers');
const { fakeProvider } = require('../test-support/fakes');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OPT = { readable: [], isCancelled: () => false, onChange: () => {} };
const person = () => ({ engine: 'a', dir: '.', mcp: [], ownIds: new Set(), usage: {} });

function openSessions(run, slots = { withSlot: (job) => job() }) {
  return new AiSessions({ providers: createRegistry([{ ...fakeProvider('a'), run }]), slots });
}

test('排隊的時間不算進作答時間', async () => {
  const p = person();
  let whileQueued = null;
  const slots = { withSlot: async (job) => { await sleep(200); whileQueued = p.activeSince || 0; return job(); } };
  await openSessions(async () => { await sleep(30); return { text: '好', sessionId: 's1', usage: {} }; }, slots).call(p, '問', OPT);
  assert.strictEqual(whileQueued, 0);
  assert.ok(p.activeMs >= 25 && p.activeMs < 180, `${p.activeMs}`);
  assert.strictEqual(p.activeSince, 0);
});

test('作答失敗也算時間，碼表要停；多次發言會累加', async () => {
  const p = person();
  const sessions = openSessions(async () => { await sleep(30); throw new Error('壞了'); });
  await assert.rejects(sessions.call(p, '問', OPT), /壞了/);
  const first = p.activeMs;
  assert.ok(first >= 25);
  assert.strictEqual(p.activeSince, 0);
  await assert.rejects(sessions.call(p, '問', OPT));
  assert.ok(p.activeMs >= first + 25);
});

test('沒有回報金額的 AI，金額是 null 不是 0', async () => {
  const p = person();
  await openSessions(async () => ({ text: '好', sessionId: 's1', usage: { context: 10, output: 1 } })).call(p, '問', OPT);
  assert.strictEqual(p.usage.costUsd, null);
});
