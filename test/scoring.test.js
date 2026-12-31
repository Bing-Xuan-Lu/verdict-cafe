const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_SCORING,
  normalizeScoring,
  collectMatch,
  scoreStats,
  difficultyOf,
  sessionPr,
  powerRating,
  rankPlayers,
} = require('../lib/meeting/scoring');

let seq = 0;

/**
 * @param {string} from
 * @param {string} text
 * @param {'host'|'ai'|'system'|'error'} [kind]
 * @param {object} [extra]
 */
function msg(from, text, kind = 'ai', extra = {}) {
  return { id: `m${++seq}`, from, text, kind, time: 1700000000000 + seq * 1000, ...extra };
}

/**
 * @param {string} name
 * @param {object} [over]
 */
function seat(name, over = {}) {
  return {
    name,
    dir: 'D:\\Project\\demo',
    engine: 'claude',
    engineLabel: 'Claude',
    model: 'sonnet',
    modelLabel: 'Sonnet',
    role: '',
    usage: { context: 20000, output: 2000, cacheRead: 10000, costUsd: 0.02 },
    activeMs: 60000,
    deniedPermissions: 0,
    ...over,
  };
}

test('滿分場拿 100 分，沒有扣分', () => {
  const messages = [
    msg('主持人', '討論匯入流程', 'host'),
    msg('後端', [
      '【待決 D1】重複資料怎麼處理｜會影響舊資料',
      '【主張 D1】用 upsert 並備份舊值｜理由：可回滾｜證據：import.php:12｜代價：多一張備份表',
      '【待決 D2】失敗列是否中止｜影響承辦人體驗',
      '【主張 D2】跳過錯誤列並產出清單｜理由：不卡整批｜證據：import.php:45｜代價：需補匯',
      '【意見 O1 @前端】預覽應由後端回傳快照 ID',
      '【意見 O2 @前端】逾時要清暫存',
    ].join('\n')),
    msg('前端', [
      '【回應 O1：採納】改由後端回傳 preview_id',
      '【回應 O2：部分採納】逾時由後端清，前端提示重試',
      '【意見 O3 @後端】備份表需要加建立時間欄位',
    ].join('\n')),
    msg('後端', '【回應 O3：採納】會在 backup 表加 created_at 欄位'),
    msg('主持人', '決定 D1', 'system', { desk: { act: 'decide', id: 'D1', text: '用 upsert 並備份舊值', who: '後端' } }),
    msg('主持人', '決定 D2', 'system', { desk: { act: 'decide', id: 'D2', text: '跳過錯誤列並產出清單', who: '後端' } }),
  ];
  const match = collectMatch({
    messages,
    participants: [seat('後端'), seat('前端')],
    requirementCount: 1,
    topic: '匯入',
    startedAt: 1000,
    endedAt: 2000,
  });
  assert.equal(match.meeting.players, 2);
  assert.equal(match.meeting.decided, 2);
  assert.equal(match.meeting.objections, 3);

  const backend = match.players.find((p) => p.name === '後端');
  const res = scoreStats(backend.stats);
  assert.equal(res.score, 100);
  assert.equal(res.penalty, 0);
  assert.deepEqual(res.deductions, []);
});

test('三種回工扣分各算一次，且總分不會低於 0', () => {
  const messages = [
    msg('主持人', '開始', 'host'),
    msg('甲', '【待決 D1】方案一｜重要\n【主張 D1】做法一｜理由：快｜證據：無'),
    msg('主持人', '再吵', 'host', { desk: { act: 'argue', id: 'D1' } }),
    msg('甲', '【主張 D1】做法一改｜理由：補理由｜證據：a.js:1'),
    msg('主持人', '定案', 'system', { desk: { act: 'decide', id: 'D1', text: '做法一改', who: '甲' } }),
    msg('主持人', '撤回', 'system', { desk: { act: 'reopen', id: 'D1' } }),
    msg('主持人', '照我寫的定案', 'system', { desk: { act: 'decide', id: 'D1', text: '主持人自定', who: '' } }),
    msg('甲', '無補充'),
    msg('甲', '發言失敗：逾時', 'error'),
    msg('甲', '已停止', 'error'),
  ];
  const match = collectMatch({
    messages,
    participants: [seat('甲', { deniedPermissions: 2 })],
    startedAt: 100,
    endedAt: 200,
  });
  const stats = match.players[0].stats;
  assert.equal(stats.argued, 1);
  assert.equal(stats.reopened, 1);
  assert.equal(stats.overruled, 1);
  assert.equal(stats.echoTurns, 1);
  assert.equal(stats.errorTurns, 1);
  assert.equal(stats.deniedPermissions, 2);

  const res = scoreStats(stats);
  assert.equal(res.penalty, 5 + 8 + 4);
  assert.deepEqual(res.deductions, [{ key: 'argue', count: 1, points: 5 }, { key: 'reopen', count: 1, points: 8 }, { key: 'overrule', count: 1, points: 4 }]);

  const floored = scoreStats({ ...stats, argued: 10, reopened: 10, overruled: 10 });
  assert.equal(floored.score, 0);
});

test('中途被移出者照算，且沒發過言的人不收進 players', () => {
  const messages = [
    msg('已離開', '【待決 D1】快取策略｜效能\n【主張 D1】用 Map 快取｜理由：簡單｜證據：cache.js:3'),
    msg('主持人', '定案', 'system', { desk: { act: 'decide', id: 'D1', text: '用 Map 快取', who: '已離開' } }),
  ];
  const match = collectMatch({
    messages,
    participants: [seat('已離開', { usage: { context: 5000, output: 500, cacheRead: 0, costUsd: null } }), seat('旁觀者')],
    startedAt: 10,
    endedAt: 20,
  });
  assert.equal(match.meeting.players, 1);
  assert.equal(match.players.length, 1);
  assert.equal(match.players[0].name, '已離開');
  assert.equal(match.players[0].stats.adopted, 1);
  assert.equal(match.players[0].stats.costUsd, null);
});

test('reopen 後再定案：adopted 算最後有效定案，原得主仍記一次 reopened', () => {
  const messages = [
    msg('甲', '【待決 D1】選 DB｜核心\n【主張 D1】用 SQLite｜理由：零依賴｜證據：db.js:1'),
    msg('乙', '【主張 D1】用 JSONL｜理由：好讀｜證據：rooms.js:6'),
    msg('主持人', '先選甲', 'system', { desk: { act: 'decide', id: 'D1', text: '用 SQLite', who: '甲' } }),
    msg('主持人', '撤回', 'system', { desk: { act: 'reopen', id: 'D1' } }),
    msg('主持人', '改選乙', 'system', { desk: { act: 'decide', id: 'D1', text: '用 JSONL', who: '乙' } }),
  ];
  const match = collectMatch({ messages, participants: [seat('甲'), seat('乙')], startedAt: 1, endedAt: 2 });
  const a = match.players.find((p) => p.name === '甲').stats;
  const b = match.players.find((p) => p.name === '乙').stats;
  assert.equal(a.adopted, 0);
  assert.equal(a.reopened, 1);
  assert.equal(b.adopted, 1);
  assert.equal(b.reopened, 0);
});

test('併案後的主張與無證據判定皆正確計入', () => {
  const messages = [
    msg('甲', '【待決 D1】權限控管｜安全\n【主張 D1】白名單｜理由：安全｜證據：access.js:10'),
    msg('乙', '【待決 D2】資料夾權限｜重複\n【主張 D2】不限制｜理由：方便｜證據：無。'),
    msg('主持人', '併案', 'system', { desk: { act: 'merge', id: 'D2', into: 'D1' } }),
    msg('主持人', '定案', 'system', { desk: { act: 'decide', id: 'D1', text: '白名單', who: '甲' } }),
  ];
  const match = collectMatch({ messages, participants: [seat('甲'), seat('乙')], startedAt: 1, endedAt: 2 });
  const a = match.players.find((p) => p.name === '甲').stats;
  const b = match.players.find((p) => p.name === '乙').stats;
  assert.equal(a.claims, 1);
  assert.equal(a.evidencedClaims, 1);
  assert.equal(a.adopted, 1);
  assert.equal(b.claims, 1);
  assert.equal(b.evidencedClaims, 0);
});

test('difficultyOf、sessionPr 與 powerRating 排序衰減符合手算數字', () => {
  assert.equal(difficultyOf({ players: 1, requirementCount: 0, decided: 0, objections: 0 }), 0.8);
  assert.equal(difficultyOf({ players: 4, requirementCount: 1, decided: 2, objections: 1 }), 1.6);

  const pr1 = sessionPr(100, 1.2);
  const pr2 = sessionPr(80, 1.0);
  assert.ok(Math.abs(pr1 - 120) < 1e-9);
  assert.ok(Math.abs(pr2 - (100 * 1.0 * (0.8 ** 1.5))) < 1e-9);

  const expected = 120 * 1 + 80 * 0.95 + 60 * (0.95 ** 2) + 50 * (1 - (0.98 ** 3));
  assert.ok(Math.abs(powerRating([60, 120, 80]) - expected) < 1e-9);
  assert.equal(powerRating([]), 0);
});

test('改權重後同一筆 match 重算結果不同，且 normalizeScoring 會擋掉壞值不改原物件', () => {
  const bad = { weights: { adoption: -10, evidence: NaN, review: 'bad' } };
  const norm = normalizeScoring(bad);
  assert.equal(norm.weights.adoption, DEFAULT_SCORING.weights.adoption);
  assert.equal(norm.weights.evidence, DEFAULT_SCORING.weights.evidence);
  assert.equal(norm.weights.review, DEFAULT_SCORING.weights.review);
  assert.equal(bad.weights.adoption, -10);

  const stats = {
    turns: 2, errorTurns: 0, echoTurns: 0, deniedPermissions: 0,
    claims: 2, evidencedClaims: 2, adopted: 0,
    argued: 0, reopened: 0, overruled: 0,
    objectionsMade: 0, objectionsAccepted: 0, objectionsReceived: 0, objectionsAnswered: 0,
    stances: 0, evidencedStances: 0,
    tokens: 10000, output: 1000, activeMs: 30000, costUsd: null,
  };
  const r1 = scoreStats(stats);
  const r2 = scoreStats(stats, { weights: { evidence: 60, adoption: 0 } });
  assert.notEqual(r1.score, r2.score);
  assert.ok(r2.score > r1.score);
});

test('rankPlayers 支援 role 與 model 兩種歸戶，比率分母 0 回 null', () => {
  const m1 = collectMatch({
    messages: [
      msg('後端', '【待決 D1】欄位｜核對\n【主張 D1】加索引｜理由：快｜證據：a.sql:5'),
      msg('主持人', '定案', 'system', { desk: { act: 'decide', id: 'D1', text: '加索引', who: '後端' } }),
    ],
    participants: [seat('後端', { dir: 'D:\\Project\\A', engine: 'claude', model: 'sonnet', modelLabel: 'Sonnet' })],
    startedAt: 100,
    endedAt: 200,
  });
  const m2 = collectMatch({
    messages: [msg('前端', '先查完現況，目前沒有異常')],
    participants: [seat('前端', { dir: 'd:\\project\\a', engine: 'claude', model: 'sonnet', modelLabel: 'Sonnet' })],
    startedAt: 300,
    endedAt: 400,
  });
  const m3 = collectMatch({
    messages: [msg('後端', '補查了另一個設定檔，確認無誤')],
    participants: [seat('後端', { dir: 'd:\\project\\a', engine: 'claude', model: 'sonnet', modelLabel: 'Sonnet' })],
    startedAt: 500,
    endedAt: 600,
  });

  const byRole = rankPlayers([m1, m2, m3], DEFAULT_SCORING, { by: 'role' });
  assert.equal(byRole.length, 2);
  assert.equal(byRole[0].name, '後端');
  assert.equal(byRole[0].matches, 2);
  assert.equal(byRole[0].adoptRate, 1);
  assert.equal(byRole[1].name, '前端');
  assert.equal(byRole[1].adoptRate, null);
  assert.equal(byRole[1].noEvidenceRate, null);
  assert.equal(byRole[1].tokensPerContribution, null);

  assert.deepEqual(byRole[0].sessions.map((s) => s.at), [500, 100]);
  assert.equal(byRole[0].sessions[1].stats.adopted, 1);
  assert.equal(byRole[0].avgScore, Math.round((byRole[0].sessions[0].score + byRole[0].sessions[1].score) * 5) / 10);

  const byModel = rankPlayers([m1, m2, m3], DEFAULT_SCORING, { by: 'model' });
  assert.equal(byModel.length, 1);
  assert.equal(byModel[0].matches, 3);
  assert.equal(byModel[0].claims, 1);
  assert.equal(byModel[0].adopted, 1);
});

test('無證據寫法變體不虛高，但有實質內容或檔案:行號算有證據', () => {
  const cases = [
    ['無，尚未驗證', false],
    ['無（推測）', false],
    ['尚無', false],
    ['目前沒有證據', false],
    ['無法登入的紀錄 log.js:3', true],
    ['無測試，但 a.js:12 有寫', true],
  ];
  const messages = cases.map(([ev], i) =>
    msg('甲', `【待決 D${i + 1}】題目 ${i + 1}｜說明\n【主張 D${i + 1}】做法｜理由：好｜證據：${ev}`));
  const match = collectMatch({ messages, participants: [seat('甲')], startedAt: 1, endedAt: 2 });
  const stats = match.players[0].stats;
  assert.equal(stats.claims, cases.length);
  assert.equal(stats.evidencedClaims, cases.filter(([, ok]) => ok).length);
});

test('做 Pair 的人照職責計分：改檔看退回、檢查看採納、測試看結果', () => {
  const messages = [
    msg('主持人', '開始', 'host'),
    msg('寫', '改好了'),
    msg('看', '【意見 O1 @寫】少了檢查\n【意見 O2 @寫】名稱不對'),
    msg('寫', '【回應 O1：採納】補上\n【回應 O2：不採納】照舊單元的名稱'),
    msg('旁', '看過了，沒有問題'),
    msg('測', '測完了'),
  ];
  const row = (result) => ({ result });
  const segments = [{ steps: [{ driver: '寫', rejects: 1 }, { driver: '寫', rejects: 0 }, { driver: '寫', rejects: 0 }, { driver: '寫', rejects: 0 }], tests: [row('pass'), row('none')], tester: '測', caught: 1 }];
  const match = collectMatch({ messages, participants: ['寫', '看', '旁', '測'].map((x) => seat(x, { roleName: x })), startedAt: 1, endedAt: 2, segments });
  const rated = Object.fromEntries(match.players.map((p) => [p.name, scoreStats(p.stats)]));
  assert.deepEqual(['寫', '看', '旁', '測'].map((x) => rated[x].duty), ['write', 'check', 'check', 'test']);
  assert.equal(rated['寫'].parts.work, 60);
  assert.equal(rated['看'].parts.work, 40);
  assert.equal(rated['測'].parts.work, 40);
  assert.equal(rated['旁'].score, null);
  const ranked = rankPlayers([match]);
  const beside = ranked.find((x) => x.name === '旁');
  assert.deepEqual([beside.matches, beside.scored, beside.avgScore, beside.pr], [1, 0, null, 0]);
  assert.deepEqual(ranked.find((x) => x.name === '寫').work, { steps: 4, rejects: 1, made: 0, accepted: 0, tested: 0, settled: 0, caught: 0 });
});

test('使用者的反應算進分數：說不對扣做畫面的人，沒同意就縮小扣每一位；沒看過和舊場次不排名次', () => {
  const messages = [msg('主持人', '開始', 'host'), msg('寫', '改好了'), msg('看', '沒問題'), msg('旁', '沒問題'), msg('測', '測完了')];
  const segments = [{ steps: [{ driver: '寫', navigator: '看', rejects: 0 }], tests: [{ result: 'pass' }], tester: '測', caught: 0 }];
  const collect = (more) => collectMatch({ messages, participants: ['寫', '看', '旁', '測'].map((x) => seat(x, { roleName: x })), startedAt: 1, endedAt: 2, segments, ...more });
  const scoresOf = (match) => Object.fromEntries(rankPlayers([match]).map((x) => [x.name, x.avgScore]));
  const plain = scoresOf(collect());
  assert.deepEqual([plain['看'], plain['旁']], [null, null]);

  const rejected = scoresOf({ ...collect(), look: { made: 1, ok: 1, no: 2 } });
  assert.equal(rejected['寫'], plain['寫'] - 40);
  assert.equal(rejected['測'], Math.round((plain['測'] - 40) * 10) / 10);
  assert.deepEqual([rejected['看'], rejected['旁']], [0, 0]);
  assert.equal(scoresOf(collect({ shrunk: 2 }))['寫'], plain['寫'] - 20);

  const talk = collectMatch({ messages: [msg('甲', '【待決 D1】題目｜說明\n【主張 D1】做法｜理由：好｜證據：a.js:1')], participants: [seat('甲')], startedAt: 1, endedAt: 2 });
  assert.equal(scoresOf({ ...talk, look: { made: 1, ok: 0, no: 1 } })['甲'], scoresOf(talk)['甲']);

  const unseen = rankPlayers([{ ...collect(), look: { made: 1, ok: 0, no: 0 } }]).find((x) => x.name === '寫');
  assert.deepEqual([unseen.scored, unseen.avgScore, unseen.oldAvg, unseen.skipped.unseen, unseen.sessions[0].unranked], [0, null, null, 1, 'unseen']);
  const { rules, ...before } = collect();
  const old = rankPlayers([before]).find((x) => x.name === '寫');
  assert.ok(rules);
  assert.deepEqual([old.scored, old.avgScore, old.oldAvg, old.skipped.old], [0, null, plain['寫'], 1]);
});

test('沒有 Pair 的會議照原本的方式計分', () => {
  const match = collectMatch({ messages: [msg('主持人', '開始', 'host'), msg('後端', '好')], participants: [seat('後端')], startedAt: 1, endedAt: 2 });
  assert.equal(match.players[0].stats.pair, null);
  assert.equal(scoreStats(match.players[0].stats).duty, 'meet');
});
