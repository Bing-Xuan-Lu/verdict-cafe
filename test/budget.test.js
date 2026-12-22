const test = require('node:test');
const assert = require('node:assert/strict');
const { hasProgress } = require('../lib/meeting/runner');
const { buildTurnPrompt } = require('../lib/meeting/prompt');
const { renderConsensus, computeDesk } = require('../lib/meeting/desk');
const { fakeProvider, openMeeting } = require('./helpers/fakes');

const OPT = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 };

/**
 * 每則發言用 11 token 的會議；replies 是每一位依序的回答
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string[]>} replies
 */
function seat(t, replies) {
  const list = Object.entries(replies).map(([name, r]) => fakeProvider(name, r));
  const room = openMeeting(t, list);
  for (const p of list) room.meeting.addParticipant({ dir: room.dir(p.id), name: p.id, engine: p.id });
  const spoke = () => room.meeting.messages.filter((m) => m.kind === 'ai').map((m) => m.from).join('');
  const said = () => room.meeting.messages.filter((m) => m.kind === 'system').map((m) => m.text).join('\n');
  return { ...room, list, spoke, said };
}

test('單輪到上限就暫停，下一次發問重新算', async (t) => {
  const { meeting, spoke, said } = seat(t, { a: ['看 a.js:1'], b: ['看 b.js:1'], c: ['看 c.js:1'] });
  await meeting.send({ ...OPT, text: '現況', roundTokens: 20, meetingTokens: 0 });
  assert.equal(spoke(), 'ab');
  assert.match(said(), /已到這次用量上限.*還沒輪到的：@c/s);
  await meeting.send({ ...OPT, text: '@c 換你', roundTokens: 20, meetingTokens: 0 });
  assert.equal(spoke(), 'abc');
});

test('整場到上限後，每次發問只回一位；同時作答直接不開始', async (t) => {
  const { meeting, spoke, said } = seat(t, { a: [], b: [] });
  await meeting.send({ ...OPT, text: '現況', roundTokens: 0, meetingTokens: 10 });
  assert.equal(spoke(), 'a');
  await meeting.send({ ...OPT, text: '再問', mode: 'blind', roundTokens: 0, meetingTokens: 10 });
  assert.equal(spoke(), 'a');
  assert.match(said(), /這一輪沒有開始/);
});

test('對話壓縮過，下次發言重給一次完整規則，再下次就不用', async (t) => {
  const { meeting, list, said } = seat(t, { a: ['一', { text: '二', compacted: true }] });
  for (const text of ['第一題', '第二題', '第三題', '第四題']) await meeting.send({ ...OPT, text });
  assert.deepEqual(list[0].calls.map((c) => c.prompt.includes('以 @a 的身分參加會議')), [true, false, true, false]);
  assert.ok(list[0].calls.every((c) => c.autoCompact));
  assert.match(said(), /@a 的對話太長，已自動壓縮/);
});

test('0 是不限；剛好是最後一位時不用說暫停', async (t) => {
  const { meeting, spoke, said } = seat(t, { a: ['看 a.js:1'], b: ['看 b.js:1'] });
  await meeting.send({ ...OPT, text: '現況', roundTokens: 0, meetingTokens: 0 });
  await meeting.send({ ...OPT, text: '再問', roundTokens: 22, meetingTokens: 0 });
  assert.equal(spoke(), 'abab');
  assert.doesNotMatch(said(), /暫停/);
});

test('有沒有推進：主張、意見、檔案依據、寫檔才算', () => {
  for (const s of ['【主張 D1】改用 session', '看 lib/a.js:12', '（已寫入 D:\\x\\a.md）', '【回應 O1：採納】會改']) assert.equal(hasProgress(s), true, s);
  for (const s of ['你說得很有道理，我們方向一致', '這個想法很棒，期待後續']) assert.equal(hasProgress(s), false, s);
});

test('AI 互相轉問連續兩則沒推進就停；主持人點名的每一位都答得到', async (t) => {
  const talk = seat(t, { a: ['請 @b 說說看法', '你講得真好，@b 覺得呢'], b: ['這方向很棒，@a 你看呢', '不該輪到'] });
  await talk.meeting.send({ ...OPT, text: '@a 開始', mode: 'relay' });
  assert.equal(talk.spoke(), 'aba');
  assert.match(talk.said(), /空轉/);

  const all = seat(t, { a: ['方向很棒'], b: ['我覺得很有意思'], c: ['值得繼續聊'] });
  await all.meeting.send({ ...OPT, text: '各位看法' });
  assert.equal(all.spoke(), 'abc');
});

test('旁聽：全員發問與 AI 轉問都不叫，主持人 @ 才答', async (t) => {
  const { meeting, spoke, said } = seat(t, { a: ['看 a.js:1，@b 怎麼看'], b: ['看 b.js:1'] });
  meeting.setMuted('b', true);
  await meeting.send({ ...OPT, text: '現況', mode: 'relay' });
  assert.equal(spoke(), 'a');
  assert.match(said(), /@b 正在旁聽，沒有轉問/);
  await meeting.send({ ...OPT, text: '@b 你說' });
  assert.equal(spoke(), 'ab');
});

test('全部都在旁聽又沒點名，要在送出前擋下，不留一則沒人回的提問', async (t) => {
  const { meeting } = seat(t, { a: [] });
  meeting.setMuted('a', true);
  const before = meeting.messages.length;
  assert.throws(() => meeting.assertCanAsk('有人嗎'), /都在旁聽/);
  await assert.rejects(meeting.send({ ...OPT, text: '有人嗎' }), /都在旁聽/);
  assert.equal(meeting.messages.length, before);
});

test('沒有報告檔，決議桌有東西就能換新對話；兩樣都沒有才擋', async (t) => {
  const { meeting, list } = seat(t, { a: ['看 a.js:1', '接上了'] });
  await meeting.send({ ...OPT, text: '很長的前情提要' });
  assert.throws(() => meeting.freshSession('a'), /完全不記得/);
  meeting.deskAction({ act: 'add', text: '登入用哪種方式？' });
  meeting.deskAction({ act: 'decide', id: 'D1', text: '用 session' });
  meeting.freshSession('a');
  assert.equal(meeting.snapshot().participants[0].handoff, true);
  await meeting.send({ ...OPT, text: '接下來呢' });
  const { prompt, resumeId } = list[0].calls[1];
  assert.equal(resumeId, null);
  assert.match(prompt, /登入用哪種方式？」→ 用 session/);
  assert.doesNotMatch(prompt, /很長的前情提要|報告檔接上/);
});

test('共識太長會截短，已定案的留著', () => {
  const messages = Array.from({ length: 40 }, (_, i) => ({ id: String(i), from: 'a', kind: 'ai', time: 0, text: `【待決 D${i + 1}】第 ${i + 1} 件要不要做這個功能而且寫得很長很長？` }));
  messages.push({ id: 'x', from: '主持人', kind: 'system', time: 0, text: '', desk: { act: 'decide', id: 'D40', text: '要做' } });
  const text = renderConsensus(computeDesk(messages));
  assert.ok(text.length < 850, String(text.length));
  assert.match(text, /D40「.*→ 要做/);
  assert.match(text, /後面還有/);
});

test('只是問問題時開場比較短；取消勾選會補上完整規則，只補一次', () => {
  const p = { name: 'a', dir: 'D:\\a', role: '', mcp: [], seen: 0, reqSent: '', summary: '', ownIds: new Set() };
  const make = (lite) => buildTurnPrompt({ p, provider: fakeProvider('a'), participants: [p], messages: [], topic: '', requirements: [], readable: [], writable: ['D:\\out'], length: 'brief', lite });
  const full = make(false);
  const lite = make(true);
  assert.ok(lite.prompt.length < full.prompt.length / 3);
  assert.doesNotMatch(lite.prompt, /WRITE|決議桌|mermaid/);
  Object.assign(p, { seen: 1, rules: lite.rules, accessKey: lite.accessKey });
  assert.doesNotMatch(make(true).prompt, /規則：/);
  const back = make(false);
  assert.match(back.prompt, /<<<WRITE 檔案/);
  p.rules = back.rules;
  assert.doesNotMatch(make(false).prompt, /<<<WRITE 檔案/);
  assert.equal(make(true).rules, 'full');
});

test('同意過的上限記在會議上：之後沒帶就沿用，只改一項不動另一項，清空才回預設', async (t) => {
  const { meeting, spoke } = seat(t, { a: [], b: [] });
  const limits = () => meeting.snapshot().limits;
  assert.deepEqual(limits(), { roundTokens: 1500000, meetingTokens: 5000000 });
  await meeting.send({ ...OPT, text: '現況', roundTokens: 0, meetingTokens: 2000000 });
  await meeting.send({ ...OPT, text: '再問' });
  assert.deepEqual(limits(), { roundTokens: 0, meetingTokens: 2000000 });
  await meeting.send({ ...OPT, text: '再問', meetingTokens: 50 });
  assert.deepEqual(limits(), { roundTokens: 0, meetingTokens: 50 });
  assert.equal(spoke(), 'ababa');
  assert.equal(meeting.messages.at(-1).overLimit, true);
  meeting.clear();
  assert.deepEqual(limits(), { roundTokens: 1500000, meetingTokens: 5000000 });
});

test('上次講太長，下次會看到自己的字數；決議桌那幾行不算', () => {
  const p = { name: 'a', dir: 'D:\\a', role: '', mcp: [], seen: 1, rules: 'full', reqSent: '', summary: '', ownIds: new Set() };
  const make = (text) => buildTurnPrompt({ p, provider: fakeProvider('a'), participants: [p], messages: [{ id: '1', from: 'a', kind: 'ai', text }], topic: '', requirements: [], readable: [], writable: [], length: 'brief' }).prompt;
  assert.match(make('字'.repeat(900)), /上次發言 900 字，超過 200 字/);
  assert.doesNotMatch(make('結論\n【主張 D1】' + '字'.repeat(900)), /上次發言/);
});
