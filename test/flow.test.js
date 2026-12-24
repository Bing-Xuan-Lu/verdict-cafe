const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { fakeProvider, openMeeting } = require('./helpers/fakes');
const { Decisions } = require('../lib/infra/decisions');

const OPT = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 };
const GRAPH = '```mermaid\nflowchart TD\n  A["金額沒檢查"] --> B["先擋文字"]\n```';

test('流程圖另存一個檔、跟著那則發言走，不佔發言內容也不算報告', async (t) => {
  const provider = fakeProvider('a');
  const { meeting, dir } = openMeeting(t, [provider]);
  meeting.addParticipant({ dir: dir('a'), name: 'a', engine: 'a' });
  const file = meeting.flowFile(meeting.participants[0]);
  const run = provider.run;
  const answers = [`<<<WRITE ${file}>>>\n${GRAPH}\n<<<END>>>\n細節在這裡`, '無補充'];
  provider.run = async (opt) => ({ ...await run(opt), text: answers.shift() });

  await meeting.send({ ...OPT, text: '檢查' });
  await meeting.send({ ...OPT, text: '再問' });
  const [first, second] = meeting.messages.filter((m) => m.kind === 'ai');
  assert.equal(first.text, '細節在這裡');
  assert.deepEqual(first.flow, { file, text: GRAPH });
  assert.equal(second.flow, undefined);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), GRAPH);
  assert.deepEqual(meeting.reports, []);
  assert.ok(!meeting.messages.some((m) => m.text.includes('寫入了')));
  assert.match(meeting.toMarkdown(), /flowchart TD/);
  assert.deepEqual(new Decisions({ dir: meeting.meetingsDir }).list(), []);
});

test('點名好幾位時照訊息裡 @ 的先後發言；名字比較長的那位不會連短的一起叫到', async (t) => {
  const ai = fakeProvider('x', ['看 a.js', '看 b.js', '看 c.js']);
  const { meeting, dir } = openMeeting(t, [ai]);
  const shop = dir('shop');
  for (const name of ['店-架構', '店-架構師長', '店-查', '店-收斂的人']) meeting.addParticipant({ dir: shop, name, engine: 'x', role: name });
  const text = '@店-查 @店-架構師長 @店-收斂的人 照順序講';
  assert.deepEqual(meeting.speakingOrder(text), ['店-查', '店-架構師長', '店-收斂的人']);
  await meeting.send({ text, mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 });
  assert.deepEqual(meeting.messages.filter((m) => m.kind === 'ai').map((m) => m.from), ['店-查', '店-架構師長', '店-收斂的人']);
});
