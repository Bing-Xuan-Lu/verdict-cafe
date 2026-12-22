const test = require('node:test');
const assert = require('node:assert/strict');
const { Runner, isEchoOnly } = require('../lib/meeting/runner');

/**
 * 只有排程、沒有會議的環境；answers 是每個人依序的回答，回答裡的 @名稱 就是點名
 * @param {Record<string, string[]>} answers
 */
function stage(answers) {
  const people = Object.keys(answers).map((name) => ({ name }));
  const spoken = [];
  const notes = [];
  const runner = new Runner({
    isPresent: (p) => people.includes(p),
    speak: async (p, turn) => {
      spoken.push({ name: p.name, ...turn });
      const reply = answers[p.name].shift() ?? '沒有準備好的實質回答內容';
      return typeof reply === 'function' ? reply(p) : reply;
    },
    mentionsIn: (text, except) => people.filter((p) => p.name !== except && text.includes('@' + p.name)),
    messageCount: () => 7,
    hasSpoken: () => spoken.length > 0,
    tokensUsed: () => 0,
    say: (text) => notes.push(text),
    fail: (e) => notes.push(e.message),
    emit: () => {},
  });
  return { runner, people, spoken, notes, order: () => spoken.map((s) => s.name).join('') };
}

const OPT = { mode: 'direct', length: 'brief', maxTurns: 8 };

test('附和偵測：只有客套話才算，有內容就不算', () => {
  for (const text of ['無補充', '同意，沒有其他意見。', '@alpha 好的，收到，謝謝', '同意結案，請主持人結案']) assert.equal(isEchoOnly(text), true, text);
  for (const text of ['', '同意，但登出要一起做', '改用 session 存放']) assert.equal(isEchoOnly(text), false, text);
});

test('依序發言並照輪數重複', async () => {
  const { runner, people, order } = stage({ a: [], b: [] });
  await runner.ask(people, { ...OPT, rounds: 2 });
  assert.equal(order(), 'abab');
  assert.equal(runner.running, false);
});

test('接力模式會轉問被 @ 的人，其他模式不會', async () => {
  const relay = stage({ a: ['這題 @b 比較清楚'], b: [] });
  await relay.runner.ask([relay.people[0]], { ...OPT, mode: 'relay' });
  assert.equal(relay.order(), 'ab');
  assert.equal(relay.spoken[1].calledBy, 'a');

  const direct = stage({ a: ['這題 @b 比較清楚'], b: [] });
  await direct.runner.ask([direct.people[0]], OPT);
  assert.equal(direct.order(), 'a');
});

test('互相點名不會停不下來，到發言上限就停', async () => {
  const { runner, people, order, notes } = stage({ a: Array(9).fill('看 a.js:1，換 @b 說明細節'), b: Array(9).fill('看 b.js:1，換 @a 說明細節') });
  await runner.ask([people[0]], { ...OPT, mode: 'relay', maxTurns: 3 });
  assert.equal(order(), 'aba');
  assert.match(notes[0], /發言上限 3 次/);
});

test('連續兩則附和就提早停', async () => {
  const { runner, people, order, notes } = stage({ a: ['無補充'], b: ['同意'], c: [] });
  await runner.ask(people, OPT);
  assert.equal(order(), 'ab');
  assert.match(notes[0], /只是附和/);
});

test('同時作答：大家都只看到發問為止，超過上限的不叫', async () => {
  const { runner, people, spoken, notes } = stage({ a: [], b: [], c: [] });
  await runner.ask(people, { ...OPT, mode: 'blind', maxTurns: 2 });
  assert.deepEqual(spoken.map((s) => [s.name, s.until]), [['a', 7], ['b', 7]]);
  assert.match(spoken[0].note, /同時作答/);
  assert.match(notes[0], /沒有叫到：@c/);
});

test('發言途中批准權限，那個人排到最前面接著做', async () => {
  const { runner, people, spoken, order } = stage({ a: [(p) => { runner.followUp(p, '接著答'); return '先講到這裡，等權限'; }], b: [] });
  await runner.ask(people, OPT);
  assert.equal(order(), 'aab');
  assert.equal(spoken[1].note, '接著答');
});

test('按停止後不再叫下一位；進行中不能再開一輪', async () => {
  const { runner, people, order, notes } = stage({ a: [() => { runner.stopRequested = true; return null; }], b: [] });
  const first = runner.ask(people, OPT);
  await assert.rejects(runner.ask(people, OPT), /還在進行/);
  await first;
  assert.equal(order(), 'a');
  assert.equal(notes.at(-1), '主持人停止了這一輪');
  assert.equal(runner.running, false);
});

test('互相討論的第一題：先各自作答，再看過彼此只談不同；之後的題目照平常轉問', async () => {
  const { runner, people, spoken, order } = stage({ a: [], b: [] });
  await runner.ask(people, { ...OPT, mode: 'relay' });
  assert.equal(order(), 'abab');
  assert.deepEqual(spoken.map((s) => s.until), [7, 7, undefined, undefined]);
  assert.match(spoken[0].note, /同時作答.*先不要寫【待決】/s);
  assert.match(spoken[2].note, /共識/);
  assert.equal(runner.running, false);
  await runner.ask(people, { ...OPT, mode: 'relay' });
  assert.equal(order(), 'ababab');
});

test('第一題兩段合起來不超過發言上限', async () => {
  const { runner, people, order, notes } = stage({ a: [], b: [] });
  await runner.ask(people, { ...OPT, mode: 'relay', maxTurns: 3 });
  assert.equal(order(), 'aba');
  assert.match(notes[0], /發言上限 3 次/);
});
