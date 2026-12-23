const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fakeProvider, openMeeting } = require('./helpers/fakes');
const { Drafts } = require('../lib/infra/drafts');

const OPT = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 };

test('沒有正常關閉的會議可以接回：發言、決議與 AI 對話都還在，權限要重新問', async (t) => {
  const before = openMeeting(t, [fakeProvider('a', ['【待決】要不要備份？', '好'])]);
  before.meeting.addParticipant({ dir: before.dir('a'), name: 'a', engine: 'a' });
  before.meeting.setTopic('匯入');
  await before.meeting.send({ ...OPT, text: '怎麼做', meetingTokens: 777000 });
  before.meeting.deskAction({ act: 'decide', id: 'D1', text: '要備份' });
  before.meeting.permissions.grants.push(before.dir('other'));

  const provider = fakeProvider('a', ['記得']);
  const after = openMeeting(t, [provider]).meeting;
  after.restoreDraft(JSON.parse(JSON.stringify(before.meeting.toDraft())));

  assert.equal(after.topic, '匯入');
  assert.equal(after.snapshot().desk[0].decision.text, '要備份');
  assert.equal(after.runner.limits.meetingTokens, 777000);
  assert.deepEqual(after.permissions.grants, []);
  assert.match(after.messages.at(-1).text, /沒有正常關閉/);

  const session = before.meeting.participants[0].meetingSession;
  assert.ok(after.hiddenSessionIds().has(session));
  await after.send({ ...OPT, text: '繼續' });
  assert.equal(provider.calls[0].resumeId, session);
  assert.doesNotMatch(provider.calls[0].prompt, /怎麼做/);
  after.cleanupAll();
  assert.ok(provider.deleted.includes(session));
});

test('接回時點名當時還沒講完的人，並讓他可以再發言', async (t) => {
  const { meeting, dir } = openMeeting(t, [fakeProvider('a')]);
  meeting.addParticipant({ dir: dir('a'), name: 'a', engine: 'a' });
  meeting.participants[0].busy = true;
  const after = openMeeting(t, [fakeProvider('a')]).meeting;
  after.restoreDraft(JSON.parse(JSON.stringify(meeting.toDraft())));
  assert.match(after.messages.at(-1).text, /@a 還沒講完/);
  assert.equal(after.participants[0].busy, false);
});

test('結案後畫面拿得到已結束的狀態，再發問就恢復進行', async (t) => {
  const { meeting, dir } = openMeeting(t, [fakeProvider('a')]);
  meeting.addParticipant({ dir: dir('a'), name: 'a', engine: 'a' });
  await meeting.send({ ...OPT, text: '問' });
  assert.equal(meeting.snapshot().concluded, false);
  await meeting.end(true, false);
  assert.equal(meeting.snapshot().concluded, true);
  await meeting.send({ ...OPT, text: '再問' });
  assert.equal(meeting.snapshot().concluded, false);
});

test('自動存檔：存最新的內容，沒東西或正常關閉就不留檔', async (t) => {
  const { root } = openMeeting(t, []);
  const drafts = new Drafts({ dir: path.join(root, 'drafts') });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 650));
  let now = { n: 1 };
  drafts.saveSoon(1, () => now);
  now = { n: 2 };
  await wait();
  assert.deepEqual(drafts.load(1), { n: 2 });
  assert.deepEqual(fs.readdirSync(drafts.dir), ['1.json']);

  now = null;
  drafts.saveSoon(1, () => now);
  await wait();
  assert.equal(drafts.has(1), false);

  drafts.saveSoon(1, () => ({ n: 3 }));
  drafts.remove(1);
  await wait();
  assert.equal(drafts.load(1), null);
});

test('交接單跟著會議接回；換主持要明講，被換下來的那位不能再寫', (t) => {
  const before = openMeeting(t, [fakeProvider('d', [])]);
  before.meeting.addMessage('主持人', '開始', 'host');
  before.meeting.setHandover({ by: '甲主持', text: '第 1 段 資料表\n第 2 段 畫面' });
  const after = openMeeting(t, [fakeProvider('d', [])]).meeting;
  after.restoreDraft(JSON.parse(JSON.stringify(before.meeting.toDraft())));
  assert.equal(after.summary().handover.by, '甲主持');
  assert.throws(() => after.setHandover({ by: '乙主持', text: '我來' }), /現在由「甲主持」主持/);
  after.setHandover({ by: '乙主持', text: '接手，做第 2 段', takeOver: true });
  assert.throws(() => after.setHandover({ by: '甲主持', text: '更新' }), /被換下來的那位就停手/);
  after.setHandover({ by: '乙主持', text: '第 2 段做完' });
  assert.throws(() => after.setHandover({ by: '乙主持', text: '字'.repeat(2001) }), /最多 2000 字/);
  assert.ok(!after.messages.some((m) => m.text.includes('接手，做第 2 段')));
  after.clear();
  assert.equal(after.summary().handover, null);
});
