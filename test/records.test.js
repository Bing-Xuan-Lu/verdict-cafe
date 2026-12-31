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
    rules: 2,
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
  const before = rec.leaderboard('model');
  assert.equal(before.totalMatches, 1);
  assert.equal(before.items.length, 1);

  rec.saveScoring({ weights: { adoption: 0, evidence: 0, review: 0, discipline: 0, efficiency: 0 } });
  const after = rec.leaderboard('model');
  assert.equal(after.by, 'model');
  assert.equal(after.items[0].avgScore, 0);
});

test('看角色時不列臨時的人；用角色名單才上榜，看模型照算', (t) => {
  const rec = new Records({ dir: tempDir(t) });
  const match = sampleMatch(100);
  const [temporary] = match.players;
  match.players.push({ ...temporary, name: '名單角色', roleName: '審查' });
  rec.saveMatch(match);

  assert.equal(rec.leaderboard().by, 'role');
  const board = rec.leaderboard('role');
  assert.deepEqual(board.items.map((x) => x.name), ['審查']);
  assert.equal(board.temporaryCount, 1);

  assert.equal(rec.leaderboard('model').items[0].matches, 2);
});

test('Meeting 結案寫入戰績與決議檔評分：含移出者、同名重入合併、權限被拒、未發言者與寫入容錯', async (t) => {
  const p = fakeProvider('alpha', [
    '【待決 D1】介面｜在哪裡：匯出頁｜現況：沒有匯出｜查過：需求沒寫\n【主張 D1】用 JSON｜選了會：下載一個檔｜理由：簡單｜依據：「要能匯出」（需求）\n【另一種 D1】用 CSV｜選了會：用試算表開\n<<<WRITE C:\\blocked\\out.md>>>\nhi\n<<<END>>>',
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
  assert.match(backendDoc, /這場的分數（滿分 100.*\n {2}- @後端：\d+(\.\d+)? 分/);
  assert.match(silentDoc, /這場沒有發言，不計分/);
  assert.match(backendDoc, /\| 這場花費 \| \d+ 分鐘、AI 發言 3 則.*\|\n\| 要你決定的事 \| 你決定了 1 件，還有 0 件沒決定 \|/);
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

test('直接結束：不叫 AI，同一個專案只寫一份決議檔，戰績照記', async (t) => {
  const p = fakeProvider('alpha', ['【待決】要匯出嗎？｜在哪裡：匯出頁｜現況：沒有匯出｜查過：需求沒寫\n【主張】用 JSON｜選了會：下載一個檔｜理由：簡單｜依據：「要能匯出」（需求）\n【另一種】用 CSV｜選了會：用試算表開｜代價：中文要處理']);
  const { meeting, records, dir } = openMeeting(t, [p]);
  meeting.addParticipant({ dir: dir('proj'), name: '甲', engine: 'alpha', role: '後端' });
  meeting.addParticipant({ dir: dir('proj'), name: '乙', engine: 'alpha', role: '查證' });
  meeting.addParticipant({ dir: dir('other'), name: '丙', engine: 'alpha' });
  await meeting.send({ text: '@甲 怎麼做', mode: 'direct', length: 'normal', rounds: 1, maxTurns: 4 });
  meeting.deskAction({ act: 'decide', id: 'D1', who: '甲', option: '用 CSV' });
  const calls = p.calls.length;
  const written = await meeting.end(true, false);
  assert.equal(p.calls.length, calls);
  assert.equal(written.length, 2);
  assert.equal(records.saved.length, 1);
  const doc = fs.readFileSync(written[0].file, 'utf8');
  assert.match(doc, /## 決議\n\n### 要匯出嗎？\n- 決定：用 CSV\n- 在哪裡：匯出頁\n- 原本的狀況：沒有匯出\n- 改完會：用試算表開/);
  assert.match(doc, / {2}- @甲：\d+(\.\d+)? 分\n {2}- @乙：這場沒有發言/);
  assert.doesNotMatch(doc, /未決事項有負責人|待辦完成率/);
});

test('Pair 改檔紀錄：還原重做只算最後一次，模型換版後從新版重新算', (t) => {
  const records = new Records({ dir: tempDir(t) });
  const step = { pair: 'x', engine: 'claude', asked: 'sonnet', model: 'sonnet-1', rejects: 0, tokens: 100 };
  assert.deepEqual(records.pairStats(), []);
  records.savePairStep({ ...step, n: 1, at: 1, rejects: 3 });
  records.savePairStep({ ...step, n: 1, at: 2 });
  records.savePairStep({ ...step, n: 2, at: 3, rejects: 1 });
  assert.deepEqual(records.pairStats(), [{ engine: 'claude', asked: 'sonnet', model: 'sonnet-1', steps: 2, rejects: 1, tokens: 200 }]);
  records.savePairStep({ ...step, pair: 'y', n: 1, at: 4, model: 'sonnet-2' });
  assert.deepEqual(records.pairStats(), [{ engine: 'claude', asked: 'sonnet', model: 'sonnet-2', steps: 1, rejects: 0, tokens: 100 }]);
});
