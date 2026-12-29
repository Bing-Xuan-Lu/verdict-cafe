const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTurnPrompt, closingNote, requirementsBlock } = require('../lib/meeting/prompt');
const { fakeProvider } = require('./helpers/fakes');

const person = (name, extra = {}) => ({ name, dir: `D:\\${name}`, role: '', mcp: [], seen: 0, reqSent: '', summary: '', ownIds: new Set(), ...extra });
const said = (id, from, text, kind = 'ai') => ({ id, from, text, kind, time: 0 });

/**
 * @param {object} p
 * @param {object} [extra]
 */
const ctx = (p, extra = {}) => ({
  p, provider: fakeProvider('fake'), participants: [p, person('beta')], messages: [], topic: '登入',
  requirements: [], readable: [], writable: ['D:\\out'], length: 'brief', ...extra,
});

test('第一次發言給完整規則，之後只給新的發言', () => {
  const p = person('alpha', { role: '後端' });
  const first = buildTurnPrompt(ctx(p)).prompt;
  assert.match(first, /你的角色：後端/);
  assert.match(first, /fake 的工具規則/);
  assert.match(first, /其他與會者：@beta/);
  assert.match(first, /現在輪到你發言。$/);

  Object.assign(p, { seen: 1, ownIds: new Set(['2']), accessKey: '>|d:\\out' });
  const messages = [said('1', '主持人', '舊的', 'host'), said('2', 'alpha', '我講的'), said('3', 'beta', '新的'), said('4', 'beta', '壞掉', 'error')];
  const next = buildTurnPrompt(ctx(p, { messages, calledBy: 'beta' })).prompt;
  assert.doesNotMatch(next, /規則：|舊的|我講的|壞掉/);
  assert.match(next, /\[@beta\] 新的/);
  assert.match(next, /@beta 點名你/);
});

test('until 之後的發言不給看', () => {
  const messages = [said('1', '主持人', '題目', 'host'), said('2', 'beta', '別人的答案')];
  assert.doesNotMatch(buildTurnPrompt(ctx(person('alpha'), { messages, until: 1 })).prompt, /別人的答案/);
});

test('太長的內容只留最後一段，長度上限由各家 AI 決定', () => {
  const messages = [said('1', 'beta', `被截掉的話${'字'.repeat(100)}結尾`)];
  const { prompt } = buildTurnPrompt(ctx(person('alpha'), { messages, provider: { ...fakeProvider('fake'), maxTranscript: 20 } }));
  assert.match(prompt, /較早的內容太長已省略/);
  assert.match(prompt, /結尾/);
  assert.doesNotMatch(prompt, /被截掉的話/);
});

test('原始需求沒變就不重複給，清除後會告知；組提問不改動與會者', () => {
  const p = person('alpha');
  const requirements = [{ path: 'D:\\req.md', text: '要能登入' }];
  const first = buildTurnPrompt(ctx(p, { requirements }));
  assert.match(first.prompt, /要能登入/);
  assert.equal(p.reqSent, '');
  p.reqSent = first.reqSent;
  assert.doesNotMatch(buildTurnPrompt(ctx(p, { requirements })).prompt, /要能登入/);
  assert.match(buildTurnPrompt(ctx(p)).prompt, /已清除原始需求檔/);
});

test('需求檔太大只列路徑，要 AI 自己讀', () => {
  const block = requirementsBlock([{ path: 'D:\\big.md', text: '字'.repeat(60001) }]);
  assert.match(block, /D:\\big\.md（60001 字）/);
  assert.ok(block.length < 1000);
});

test('有人提過意見還沒回，會點名要回', () => {
  const messages = [said('1', 'beta', '【意見 O1 @alpha】漏了登出')];
  assert.match(buildTurnPrompt(ctx(person('alpha'), { messages })).prompt, /你沒回.*\n- O1（@beta 提的）：漏了登出/);
});

test('結案說明：有原始需求才要求對照，沒回的意見與決議桌都會帶進去', () => {
  const base = { p: person('alpha'), unanswered: [], deskText: '' };
  assert.doesNotMatch(closingNote({ ...base, hasReq: false }), /原始需求對照/);
  const full = closingNote({ ...base, hasReq: true, unanswered: [{ id: 'O1', from: 'beta', to: 'alpha', text: '漏了登出' }], deskText: '### 主持人已定案' });
  assert.match(full, /## 原始需求對照/);
  assert.match(full, /O1（@beta → @alpha）漏了登出/);
  assert.match(full, /### 主持人已定案/);
});
