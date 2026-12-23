const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fakeProvider, openMeeting, untilIdle } = require('./helpers/fakes');

const ASK = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 };

/**
 * 讓一位與會者講一句話，回傳會議與申請清單
 */
async function sayOnce(t, makeReply, laterReplies = []) {
  const replies = [];
  const ai = fakeProvider('fake', replies);
  const room = openMeeting(t, [ai]);
  const shop = room.dir('shop');
  const other = room.dir('other');
  replies.push(makeReply({ shop, other }), ...laterReplies);
  room.meeting.addParticipant({ dir: shop, engine: 'fake' });
  await room.meeting.send({ ...ASK, text: '開始' });
  return { ...room, ai, shop, other, pending: () => room.meeting.snapshot().pending };
}

test('申請讀取：允許這場會議後，會自動叫他接著答，也讀得到', async (t) => {
  const { meeting, ai, other, pending } = await sayOnce(t, ({ other }) => `要看別的\n<<<REQUEST_READ ${other}>>>`, ['看完了']);
  assert.equal(pending()[0].kind, 'read');
  assert.equal(meeting.isWaitingForAi(), false);
  meeting.decide(pending()[0].id, 'session');
  await untilIdle(meeting);
  assert.deepEqual(ai.calls[1].addDirs, [other]);
  assert.match(ai.calls[1].prompt, /主持人已允許你讀取/);
  assert.deepEqual(meeting.snapshot().access.granted, [other]);
});

test('申請讀取：只允許這次，只有下一次發言讀得到', async (t) => {
  const { meeting, ai, other, pending } = await sayOnce(t, ({ other }) => `<<<REQUEST_READ ${other}>>>`, ['看完了', '第三次']);
  meeting.decide(pending()[0].id, 'once');
  await untilIdle(meeting);
  await meeting.send({ ...ASK, text: '再來' });
  assert.deepEqual(ai.calls.map((c) => c.addDirs), [[], [other], []]);
});

test('申請寫入：會議室自己的資料夾直接寫，專案資料夾要主持人同意', async (t) => {
  const { meeting, shop, root, pending } = await sayOnce(t, ({ shop }) =>
    `<<<WRITE note.md>>>\n筆記\n<<<END>>>\n<<<WRITE ${path.join(shop, 'plan.md')}>>>\n規劃\n<<<END>>>`);
  const target = path.join(shop, 'plan.md');
  assert.equal(fs.readFileSync(path.join(root, 'meetings', 'shop', 'note.md'), 'utf8'), '筆記\n');
  assert.equal(fs.existsSync(target), false);
  meeting.decide(pending()[0].id, 'once');
  assert.equal(fs.readFileSync(target, 'utf8'), '規劃\n');
  assert.deepEqual(pending(), []);
});

test('申請寫入：拒絕就不寫，同一個申請不能處理兩次；非 .md 一律拒絕', async (t) => {
  const { meeting, shop, pending } = await sayOnce(t, ({ shop }) =>
    `<<<WRITE ${path.join(shop, 'plan.md')}>>>\n規劃\n<<<END>>>\n<<<WRITE run.js>>>\nx\n<<<END>>>`);
  assert.equal(pending().length, 1);
  const { id } = pending()[0];
  meeting.decide(id, 'deny');
  assert.equal(fs.existsSync(path.join(shop, 'plan.md')), false);
  assert.throws(() => meeting.decide(id, 'session'), /已經處理過/);
  assert.match(meeting.messages.find((m) => m.kind === 'ai').text, /寫入被拒：只能寫 \.md 檔/);
});

test('主持人貼路徑就開放，收回後就讀不到', async (t) => {
  const ai = fakeProvider('fake');
  const { meeting, dir } = openMeeting(t, [ai]);
  const extra = dir('extra');
  meeting.addParticipant({ dir: dir('shop'), engine: 'fake' });
  await meeting.send({ ...ASK, text: `參考 "${extra}"` });
  meeting.revokeGrant(extra);
  await meeting.send({ ...ASK, text: '再來' });
  assert.deepEqual(ai.calls.map((c) => c.addDirs), [[extra], []]);
});

test('主持的 AI 登記幾秒後處理：重複登記不重算，留給使用者決定的不再倒數', async (t) => {
  const { meeting, shop, pending } = await sayOnce(t, ({ shop }) =>
    `<<<WRITE ${path.join(shop, 'a.md')}>>>\n一\n<<<END>>>\n<<<WRITE ${path.join(shop, 'b.md')}>>>\n二\n<<<END>>>`);
  assert.deepEqual(pending().map((r) => r.hostAt), [0, 0]);
  const until = meeting.expectHost(40);
  assert.ok(until > Date.now() + 39000 && until <= Date.now() + 40000);
  assert.equal(meeting.expectHost(90), until);
  assert.deepEqual(pending().map((r) => r.hostAt), [until, until]);
  meeting.leaveToUser(pending()[0].id);
  assert.deepEqual(pending().map((r) => r.askUser), [true, false]);
  meeting.decide(pending()[1].id, 'deny');
  assert.equal(meeting.expectHost(40), null);
  assert.equal(fs.existsSync(path.join(shop, 'a.md')), false);
});
