const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Records } = require('../lib/infra/records');
const { DEFAULT_SCORING, collectMatch } = require('../lib/meeting/scoring');
const { fakeProvider, openMeeting } = require('./helpers/fakes');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-meet-records-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sampleMatch(matchId, topic = '測試', adopted = 1) {
  return {
    matchId,
    topic,
    startedAt: matchId,
    endedAt: matchId + 1000,
    meeting: { players: 1, requirementCount: 0, decided: adopted, objections: 0 },
    players: [{
      name: '後端',
      dir: 'D:\\Project\\demo',
      engine: 'claude',
      engineLabel: 'Claude',
      model: 'sonnet',
      modelLabel: 'Sonnet',
      role: '後端',
      stats: {
        turns: 2, errorTurns: 0, echoTurns: 0, deniedPermissions: 0,
        claims: 1, evidencedClaims: 1, adopted,
        argued: 0, reopened: 0, overruled: 0,
        objectionsMade: 0, objectionsAccepted: 0, objectionsReceived: 0, objectionsAnswered: 0,
        stances: 0, evidencedStances: 0,
        tokens: 20000, output: 2000, activeMs: 30000, costUsd: null,
      },
    }],
  };
}

test('matches.jsonl 同 matchId 覆蓋不重複，壞掉的行原樣保留且不影響其他場', (t) => {
  const dir = tempDir(t);
  const rec = new Records({ dir });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(rec.matchesFile, '{壞掉的json\n', 'utf8');

  rec.saveMatch(sampleMatch(100, '第一版', 0));
  rec.saveMatch(sampleMatch(100, '更新版', 1));
  rec.saveMatch(sampleMatch(200, '第二場', 1));

  const list = rec.listMatches();
  assert.equal(list.length, 2);
  assert.equal(list.find((m) => m.matchId === 100).topic, '更新版');

  const raw = fs.readFileSync(rec.matchesFile, 'utf8');
  assert.ok(raw.includes('{壞掉的json'));

  assert.equal(rec.removeMatch(100), true);
  assert.equal(rec.listMatches().length, 1);
  assert.ok(fs.readFileSync(rec.matchesFile, 'utf8').includes('{壞掉的json'));
});

test('scoring.json 不存在回預設，壞掉丟錯不默默蓋掉，存檔會過 normalizeScoring', (t) => {
  const dir = tempDir(t);
  const rec = new Records({ dir });
  assert.deepEqual(rec.readScoring(), DEFAULT_SCORING);

  const saved = rec.saveScoring({ weights: { adoption: 40, evidence: -5 } });
  assert.equal(saved.weights.adoption, 40);
  assert.equal(saved.weights.evidence, DEFAULT_SCORING.weights.evidence);
  assert.equal(rec.readScoring().weights.adoption, 40);

  fs.writeFileSync(rec.scoringFile, '{not json', 'utf8');
  assert.throws(() => rec.readScoring(), /壞了/);
  assert.equal(fs.readFileSync(rec.scoringFile, 'utf8'), '{not json');
});

test('leaderboard 支援 role 與 model 切換，改標準後即時重算', (t) => {
  const dir = tempDir(t);
  const rec = new Records({ dir });
  rec.saveMatch(sampleMatch(100, '一場', 1));
  const before = rec.leaderboard('role');
  assert.equal(before.totalMatches, 1);
  assert.equal(before.items.length, 1);

  rec.saveScoring({ weights: { adoption: 0, evidence: 0, review: 0, discipline: 0, efficiency: 0 } });
  const after = rec.leaderboard('model');
  assert.equal(after.by, 'model');
  assert.equal(after.items[0].avgScore, 0);
});

test('Meeting 結案寫入戰績與決議檔評分：含移出者、同名重入合併、權限被拒、未發言者與寫入容錯', async (t) => {
  const p = fakeProvider('alpha', [
    '【待決 D1】介面｜確認\n【主張 D1】用 JSON｜理由：簡單｜證據：a.js:1\n<<<WRITE C:\\blocked\\out.md>>>\nhi\n<<<END>>>',
    '【回應】先離開前補一句',
    '重入後再補一句',
    '## 決議\n- 用 JSON\n## 我的待辦\n- [ ] 做 API\n## 未決事項\n- 無',
    '## 決議\n- 無\n## 我的待辦\n- 無\n## 未決事項\n- 無',
  ]);
  const { meeting, records, dir } = openMeeting(t, [p]);
  const projA = dir('proj-a');
  const projB = dir('proj-b');
  meeting.addParticipant({ dir: projA, name: '後端', engine: 'alpha', role: '後端' });
  meeting.addParticipant({ dir: projB, name: '旁聽者', engine: 'alpha', muted: true });

  await meeting.send({ text: '@後端 提出方案', mode: 'direct', length: 'normal', rounds: 1, maxTurns: 4 });
  const pendingId = meeting.snapshot().pending[0].id;
  meeting.decide(pendingId, 'deny');
  meeting.deskAction({ act: 'decide', id: 'D1', who: '後端' });

  // 移出後再同名加入，確認累計合併
  const firstId = meeting.participants.find((x) => x.name === '後端').id;
  await meeting.send({ text: '@後端 補一句', mode: 'direct', length: 'normal', rounds: 1, maxTurns: 4 });
  meeting.removeParticipant(firstId);
  meeting.addParticipant({ dir: projA, name: '後端', engine: 'alpha', role: '後端' });
  await meeting.send({ text: '@後端 重入後再講', mode: 'direct', length: 'normal', rounds: 1, maxTurns: 4 });

  const written = await meeting.end(true);
  assert.equal(written.length, 2);
  assert.equal(records.saved.length, 1);
  const savedPlayer = records.saved[0].players.find((x) => x.name === '後端');
  assert.equal(savedPlayer.stats.deniedPermissions, 1);
  assert.equal(savedPlayer.stats.adopted, 1);
  assert.equal(savedPlayer.stats.turns, 3);

  const backendDoc = fs.readFileSync(written.find((w) => w.name === '後端').file, 'utf8');
  const silentDoc = fs.readFileSync(written.find((w) => w.name === '旁聽者').file, 'utf8');
  assert.match(backendDoc, /單場評分（DPR）：\d+(\.\d+)? 分（[SABCD] 級）/);
  assert.match(silentDoc, /這場沒有發言，不計分/);
});

test('戰績寫入失敗時只在會議提醒，不影響決議檔寫出', async (t) => {
  const p = fakeProvider('alpha', ['先查過檔案沒問題', '## 決議\n- 確認\n## 我的待辦\n- 無\n## 未決事項\n- 無']);
  const { meeting, records, dir } = openMeeting(t, [p]);
  records.saveMatch = () => { throw new Error('磁碟滿了'); };
  meeting.addParticipant({ dir: dir('proj'), name: '甲', engine: 'alpha' });
  await meeting.send({ text: '檢查', mode: 'direct', length: 'normal', rounds: 1, maxTurns: 4 });
  const written = await meeting.end(true);
  assert.equal(written.length, 1);
  assert.ok(fs.existsSync(written[0].file));
  assert.ok(meeting.messages.some((m) => m.kind === 'system' && m.text.includes('戰績寫入失敗')));
});
