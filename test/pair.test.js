const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fakeProvider, openMeeting, untilIdle } = require('./helpers/fakes');
const { readNavigator } = require('../lib/meeting/pair-prompt');
const { computeKpi } = require('../lib/meeting/kpi');

const next = (task) => `【下一步】${task}\n【做完的樣子】看得到 ${task}`;
const edit = (from, to, file = 'a.js') => `<<<EDIT ${file}>>>\n${from}\n<<<TO>>>\n${to}\n<<<END>>>`;
const SCOPE = '【會改】a.js｜主程式\n【會改】.env｜不該列\n【後面還有】第一版｜第二版';
const ASK = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8 };

/**
 * 兩位 AI 在同一個有 git 的專案；d、n 依序是他們每次的回答
 */
function room(t, { d = [], n = [] }) {
  const drv = fakeProvider('d', d);
  const nav = fakeProvider('n', n);
  const r = openMeeting(t, [drv, nav]);
  const dir = r.dir('shop');
  fs.writeFileSync(path.join(dir, 'a.js'), 'v0\n');
  fs.writeFileSync(path.join(dir, 'b.js'), 'b0\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  r.meeting.addParticipant({ dir, name: '甲', engine: 'd', role: '寫' });
  r.meeting.addParticipant({ dir, name: '乙', engine: 'n', role: '看' });
  const { meeting } = r;
  return { ...r, drv, nav, dir, makeDir: r.dir, pair: meeting.pair, read: (f = 'a.js') => fs.readFileSync(path.join(dir, f), 'utf8'), errors: () => meeting.messages.filter((m) => m.kind === 'error').map((m) => m.text) };
}

/**
 * 開始並同意範圍，跑到要等主持人為止
 */
async function begin(r, opt = {}) {
  await r.pair.start({ goal: '升到 v9', driver: '甲', navigator: '乙', ...opt });
  await r.pair.run();
  assert.equal(r.pair.view().phase, 'agree');
  r.pair.agree(['a.js']);
  await r.pair.run();
}

test('一步一步做完：範圍要先同意，Navigator 只收這一步的改動，結束後收回權限並留下紀錄', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), `【過】\n【記住】版本寫在 a.js\n${next('改成 v2')}`, '【全部做完】好了'],
    d: [`改好\n${edit('v0', 'v1')}`, edit('v1', 'v2')],
  });
  await r.pair.start({ goal: '升到 v9', driver: '甲', navigator: '乙' });
  await r.pair.run();
  assert.deepEqual(r.pair.view().proposal, [{ path: 'a.js', why: '主程式' }]);
  assert.equal(r.read(), 'v0\n');
  r.pair.agree(['a.js']);
  await r.pair.run();
  assert.equal(r.pair.view().phase, 'finished');
  assert.equal(r.read(), 'v2\n');
  assert.deepEqual(r.records.steps.map(({ n, engine, rejects, tokens }) => ({ n, engine, rejects, tokens })), [{ n: 1, engine: 'd', rejects: 0, tokens: 11 }, { n: 2, engine: 'd', rejects: 0, tokens: 11 }]);
  const review = r.nav.calls[3].prompt;
  assert.match(review, /-v1\n\+v2/);
  assert.doesNotMatch(review, /-v0/);
  assert.match(r.meeting.messages.find((m) => m.from === '甲').text, /改好\n（改了 a\.js）/);
  assert.match(r.meeting.messages.find((m) => m.from === '甲').diff, /\+v1/);
  r.pair.finish();
  assert.equal(r.meeting.permissions.code, null);
  assert.equal(r.meeting.snapshot().pair, null);
  assert.equal(fs.readdirSync(path.join(r.root, 'pair')).length, 0);
  const [{ file }] = await r.meeting.end(true, false);
  const doc = fs.readFileSync(file, 'utf8');
  assert.match(doc, /Pair：每一步改了什麼/);
  assert.match(doc, /1\. 改成 v1（通過）\n {3}- 改了：a\.js\n {3}- @甲 改，@乙 看/);
  assert.deepEqual(r.errors(), []);
});

test('做錯會退回，Driver 收到意見；退回 3 次就停，等主持人', async (t) => {
  const no = '【要改】\n【意見 @甲】不是 v9';
  const r = room(t, { n: [SCOPE, next('改成 v9'), no, no, no, '【全部做完】'], d: [edit('v0', 'v1'), edit('v1', 'v2'), edit('v2', 'v3'), edit('v3', 'v9')] });
  await begin(r);
  assert.match(r.drv.calls[1].prompt, /【意見 O1 @甲】不是 v9/);
  assert.match(r.drv.calls[1].prompt, /還沒回應的意見.*\n- O1（@乙 提的）：/);
  assert.match(r.pair.view().paused, /退回 3 次/);
  assert.equal(r.read(), 'v3\n');
  await r.meeting.send({ ...ASK, text: '直接寫 v9' });
  await untilIdle(r.meeting);
  assert.match(r.drv.calls[3].prompt, /直接寫 v9/);
  assert.equal(r.pair.view().phase, 'finished');
  assert.deepEqual(r.pair.view().steps[0].rejects, 3);
});

test('每 3 步互換角色時對話留著，只換規則', async (t) => {
  const pass = (k) => `【過】\n${next(`改成 v${k + 1}`)}`;
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), pass(1), pass(2), pass(3), edit('v3', 'v4')],
    d: [edit('v0', 'v1'), edit('v1', 'v2'), edit('v2', 'v3'), '【全部做完】'],
  });
  await begin(r, { swap: true });
  assert.equal(r.read(), 'v4\n');
  assert.equal(r.pair.view().driver, '乙');
  assert.equal(r.nav.calls[5].resumeId, 'n-1');
  assert.match(r.nav.calls[5].prompt, /你現在是 Driver/);
  assert.doesNotMatch(r.nav.calls[5].prompt, /你沒有前面的對話/);
  assert.deepEqual([...r.nav.deleted, ...r.drv.deleted], []);
  assert.equal(r.pair.view().phase, 'finished');
});

test('對話太長才換，只換太長的那一位，新對話帶著目標、步驟、試過不行的和上一步的完整內容', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), `【過】\n【記住】規則1\n${next('改成 v2')}`, '【要改】\n【意見 @甲】少了註解', `【過】\n${next('改成 v3')}`, '【全部做完】'],
    d: [edit('v0', 'v1'), `先試這樣\n${edit('v1', 'vX')}`, { text: edit('vX', 'v2'), lastContext: 150000 }, edit('v2', 'v3')],
  });
  await r.pair.start({ goal: '升到 v9', driver: '甲', navigator: '乙' });
  await r.pair.run();
  r.meeting.addMessage('主持人', '註解用中文', 'host');
  r.pair.agree(['a.js']);
  await r.pair.run();
  assert.equal(r.read(), 'v3\n');
  assert.equal(r.drv.calls[2].resumeId, 'd-1');
  const fresh = r.drv.calls[3];
  assert.equal(fresh.resumeId, null);
  for (const kept of [/升到 v9/, /記住：規則1/, /試過不行，不要再犯：少了註解/, /註解用中文/, /先試這樣/, /-v1\n\+v2/, /第 3 步：改成 v3/]) assert.match(fresh.prompt, kept);
  assert.deepEqual(r.nav.deleted, []);
  assert.equal(r.pair.view().phase, 'finished');
});

test('下一段 Pair 帶著上一段做完的步驟和要記住的規則', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), '【過】\n【記住】版本寫在 a.js\n【全部做完】', SCOPE, next('改成 v2'), '【全部做完】'],
    d: [edit('v0', 'v1'), edit('v1', 'v2')],
  });
  await begin(r);
  r.pair.finish();
  await begin(r, { goal: '第二段' });
  for (const call of [r.nav.calls[3], r.drv.calls[1]]) {
    assert.equal(call.resumeId, null);
    assert.match(call.prompt, /前幾次 Pair 做過的[^]*「升到 v9」\n1\. 改成 v1[^]*記住：版本寫在 a\.js/);
  }
});

test('結束時寫的摘要取代步驟清單帶給下一段，網頁拿得到每一段的頭尾', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), '【過】\n【記住】版本寫在 a.js\n【全部做完】', SCOPE, next('改成 v2'), '【全部做完】'],
    d: [edit('v0', 'v1'), edit('v1', 'v2')],
  });
  await begin(r);
  r.pair.finish({ summary: '版本升到 v1，測試通過' });
  const [seg] = r.meeting.snapshot().segments;
  const ids = r.meeting.messages.map((m) => m.id);
  assert.ok(ids.indexOf(seg.since) >= 0 && ids.indexOf(seg.to) === ids.length - 1);
  assert.equal(seg.steps[0].files, undefined);
  assert.deepEqual(r.meeting.summary().segments, [{ goal: '升到 v9', summary: '版本升到 v1，測試通過', steps: 1, files: ['a.js'] }]);
  await begin(r, { goal: '第二段' });
  for (const call of [r.nav.calls[3], r.drv.calls[1]]) {
    assert.match(call.prompt, /「升到 v9」\n版本升到 v1，測試通過\n {3}記住：版本寫在 a\.js/);
    assert.doesNotMatch(call.prompt, /1\. 改成 v1/);
  }
});

test('段數再多，帶給 AI 和主持人的字數也有上限；放不下的舊段只留名稱', async (t) => {
  const r = room(t, { n: [SCOPE], d: [] });
  const steps = [{ n: 1, task: 'x', memo: '', names: ['a.js'], reasons: [], rejects: 0, result: 'pass' }];
  r.pair.log = Array.from({ length: 20 }, (_, i) => ({ goal: `第${i + 1}段\n內容`, dir: r.dir, summary: `摘要${i + 1}：${'字'.repeat(390)}`, steps }));
  await r.pair.start({ goal: '接著做', driver: '甲', navigator: '乙' });
  await r.pair.run();
  const [{ prompt }] = r.nav.calls;
  assert.match(prompt, /摘要20：/);
  assert.doesNotMatch(prompt, /摘要5：/);
  assert.match(prompt, /更早做完的段落（細節去讀檔）：.*「第1段」/);
  assert.ok(prompt.length < 9000, `提問 ${prompt.length} 字`);
  const brief = r.meeting.summary().segments;
  assert.deepEqual(brief.map((x) => Boolean(x.summary)), [...Array(15).fill(false), ...Array(5).fill(true)]);
  assert.equal(brief[0].goal, '第1段');
});

test('無人看守做滿 10 步要求收尾，不是叫人按繼續', async (t) => {
  const steps = Array.from({ length: 11 }, (_, i) => i);
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), ...steps.slice(1).map((i) => `【過】\n${next(`改成 v${i + 1}`)}`)],
    d: steps.map((i) => edit(`v${i}`, `v${i + 1}`)),
  });
  await begin(r, { unattended: true });
  assert.equal(r.pair.view().steps.length, 10);
  assert.match(r.pair.view().paused, /做滿 10 步了，該收尾.*寫摘要結束這一段/);
});

test('改到範圍外要主持人決定：同意就接著審查，拒絕就請 Driver 想別的做法', async (t) => {
  const r = room(t, { n: [SCOPE, next('改 b'), `【過】\n${next('再改 b')}`, '【全部做完】'], d: [edit('b0', 'b1', 'b.js'), edit('b1', 'b2', 'b.js'), edit('v0', 'v1')] });
  await begin(r);
  assert.equal(r.read('b.js'), 'b0\n');
  assert.throws(() => r.pair.continue(), /等你決定/);
  r.meeting.decide(r.meeting.snapshot().pending[0].id, 'once');
  await untilIdle(r.meeting);
  assert.equal(r.read('b.js'), 'b1\n');
  r.meeting.decide(r.meeting.snapshot().pending[0].id, 'deny');
  await untilIdle(r.meeting);
  assert.equal(r.read('b.js'), 'b1\n');
  assert.match(r.drv.calls[2].prompt, /主持人拒絕 @甲 修改 b\.js/);
  assert.equal(r.read(), 'v1\n');
  assert.equal(r.pair.view().phase, 'finished');
});

test('步驟清單跟著 Navigator 更新，沒改檔就通過的不算一步，連續兩次就停', async (t) => {
  const named = (name, rest) => `${next(name)}\n【步驟名】${name}\n【後面還有】${rest}`;
  const r = room(t, {
    n: [SCOPE, named('第一版', '第二版｜說明'), `【過】\n${next('第二版')}`, `【過】\n${named('第二版', '說明')}`, `【過】\n${named('第二版', '說明')}`, `【過】\n${named('說明', '沒有')}`, '【全部做完】'],
    d: [edit('v0', 'v1'), '等主持人同意', '等主持人同意', edit('v1', 'v2'), edit('v2', 'v3')],
  });
  await r.pair.start({ goal: '升到 v9', driver: '甲', navigator: '乙' });
  await r.pair.run();
  assert.deepEqual(r.pair.view().plan, ['第一版', '第二版']);
  r.pair.agree(['a.js']);
  await r.pair.run();
  assert.match(r.pair.view().paused, /沒有改檔/);
  const { steps, step, plan } = r.pair.view();
  assert.deepEqual([steps.map((s) => s.name), step.n, step.name, plan], [['第一版'], 2, '第二版', ['說明']]);
  r.pair.continue();
  await untilIdle(r.meeting);
  assert.deepEqual(r.pair.view().steps.map((s) => s.name), ['第一版', '第二版', '說明']);
  assert.deepEqual(r.pair.view().plan, []);
  assert.equal(r.pair.view().phase, 'finished');
});

test('原文對不上就請 Driver 重寫沒改成的，連續 3 次才停', async (t) => {
  const r = room(t, { n: [SCOPE, next('改')], d: [edit('錯1', 'x'), edit('錯2', 'x'), edit('錯3', 'x')] });
  await begin(r);
  assert.match(r.drv.calls[1].prompt, /沒有改成[\s\S]*找不到這段原文/);
  assert.equal(r.drv.calls.length, 3);
  assert.match(r.pair.view().paused, /連續 3 次沒有改成/);
});

test('沒有回答就提醒再問一次，還是沒有才停', async (t) => {
  const silent = () => Object.assign(new Error('沒有回答'), { noAnswer: true, sessionId: 'd-old' });
  const r = room(t, { n: [SCOPE, next('改'), '【全部做完】'], d: [silent(), edit('v0', 'v1')] });
  await begin(r);
  assert.equal(r.drv.calls[1].resumeId, 'd-old');
  assert.match(r.drv.calls[1].prompt, /^你剛才沒有回答/);
  assert.equal(r.read(), 'v1\n');
  const bad = room(t, { n: [SCOPE, next('改')], d: [silent(), silent()] });
  await begin(bad);
  assert.match(bad.pair.view().paused, /沒有成功/);
});

test('要主持人決定的上決議桌，定案後自己接著做', async (t) => {
  const r = room(t, { n: [SCOPE, '【待決】要不要留舊版？\n【主張】留', next('改'), '【全部做完】'], d: [edit('v0', 'v1')] });
  await begin(r);
  assert.match(r.pair.view().paused, /決議桌/);
  assert.throws(() => r.pair.continue(), /先到決議桌/);
  r.meeting.deskAction({ act: 'decide', id: 'D1', text: '不留' });
  await untilIdle(r.meeting);
  assert.match(r.nav.calls[2].prompt, /主持人決定 D1「要不要留舊版？」：不留/);
  assert.equal(r.pair.view().phase, 'finished');
});

test('還原會回到那一步之前，已經通過的上一步也能還原', async (t) => {
  const r = room(t, { n: [SCOPE, next('一'), `【過】\n${next('二')}`, '看不懂', '還是看不懂'], d: [edit('v0', 'v1'), edit('v1', 'v2'), edit('v0', 'v5')] });
  await begin(r);
  assert.match(r.pair.view().paused, /看不出結論/);
  r.pair.undo();
  assert.equal(r.read(), 'v1\n');
  assert.equal(r.pair.view().undo, 1);
  r.pair.undo();
  assert.equal(r.read(), 'v0\n');
  assert.equal(r.pair.view().step.n, 1);
  assert.equal(r.pair.view().undo, 0);
  assert.throws(() => r.pair.undo(), /沒有可以還原/);
});

test('跳過留著改動往下走；Pair 中不能結束會議、移出、換對話', async (t) => {
  const r = room(t, { n: [SCOPE, next('一'), '？', '？', '【全部做完】'], d: [edit('v0', 'v1')] });
  await begin(r);
  await assert.rejects(r.meeting.end(), /還在 Pair/);
  assert.throws(() => r.meeting.removeParticipant(r.meeting.participants[0].id), /正在 Pair/);
  r.pair.skip();
  await untilIdle(r.meeting);
  assert.equal(r.read(), 'v1\n');
  assert.equal(r.pair.view().steps[0].result, 'skip');
  assert.equal(r.pair.view().phase, 'finished');
});

test('強制關閉後接回同一步：範圍還在，Driver 拿得到做到一半的改動，也還原得了', async (t) => {
  const r = room(t, { n: [SCOPE, next('改')], d: [`${edit('v0', 'v1')}\n${edit('錯', 'x')}`, new Error('當掉')] });
  await begin(r);
  const again = room(t, { d: [edit('v1', 'v2')], n: ['【全部做完】'] });
  fs.cpSync(path.join(r.root, 'pair'), path.join(again.root, 'pair'), { recursive: true });
  const { meeting, pair } = again;
  const draft = JSON.parse(JSON.stringify(r.meeting.toDraft()));
  meeting.restoreDraft(draft);
  assert.match(pair.view().paused, /重新打開/);
  assert.equal(pair.view().step.n, 1);
  assert.deepEqual(meeting.permissions.code.scope, ['a.js']);
  pair.continue();
  await untilIdle(meeting);
  assert.match(again.drv.calls[0].prompt, /到目前為止改了這幾行[\s\S]*\+v1/);
  assert.equal(r.read(), 'v2\n');
  assert.equal(pair.view().phase, 'finished');
  pair.undo();
  assert.equal(r.read(), 'v0\n');
});

test('主持人自己改檔：改好才審查，問 Navigator 也會回答', async (t) => {
  const r = room(t, { n: [SCOPE, next('改'), '在 a.js', '【過】\n【全部做完】'] });
  await begin(r, { driver: '' });
  assert.equal(r.pair.view().phase, 'host');
  await assert.rejects(r.pair.handOver(), /還沒有看到/);
  await r.meeting.send({ ...ASK, text: '改哪裡？' });
  await untilIdle(r.meeting);
  assert.equal(r.pair.view().phase, 'host');
  fs.writeFileSync(path.join(r.dir, 'a.js'), '我改的\n');
  await r.pair.handOver();
  await untilIdle(r.meeting);
  assert.match(r.nav.calls[3].prompt, /\+我改的/);
  assert.equal(r.pair.view().phase, 'finished');
  assert.equal(r.pair.view().undo, 0);
});

test('用量到了就停，不同資料夾或沒有 git 不能開始', async (t) => {
  const r = room(t, { n: [SCOPE, next('改')] });
  r.meeting.runner.setLimits({ roundTokens: 1 });
  await begin(r);
  assert.match(r.pair.view().paused, /用量上限.*再給一份/);
  assert.equal(r.meeting.messages.at(-1).overLimit, true);
  const other = room(t, {});
  other.meeting.addParticipant({ dir: other.makeDir('x'), name: '丙', engine: 'n' });
  await assert.rejects(other.pair.start({ goal: 'g', driver: '丙', navigator: '甲' }), /同一個專案資料夾/);
  await assert.rejects(other.pair.start({ goal: 'g', navigator: '丙' }), /要有 git/);
  assert.equal(other.pair.active, false);
});

test('讀結論：標記要在行首，過和要改同時出現當成要改', () => {
  assert.equal(readNavigator('還不能寫【過】').verdict, '');
  assert.equal(readNavigator('**【過】**\n**【下一步】** 改 a\n第二行\n**【做完的樣子】** 好').next, '改 a\n第二行');
  assert.equal(readNavigator('【過】\n【意見 O1 @甲】少了').verdict, 'reject');
  assert.deepEqual(readNavigator('【要改】\n少了一行').reasons, ['少了一行']);
});

test('同意範圍時一行寫好幾個檔，改到後面那幾個不會再問', async (t) => {
  const r = room(t, {
    n: ['【會改】`a.js`、`b.js`｜一起改\n【會改】a.js new.js｜重複的不列兩次', next('改 b'), '【全部做完】好了'],
    d: [edit('b0', 'b1', 'b.js')],
  });
  await r.pair.start({ goal: '升到 v9', driver: '甲', navigator: '乙' });
  await r.pair.run();
  assert.deepEqual(r.pair.view().proposal.map((x) => x.path), ['a.js', 'b.js', 'new.js']);
  r.pair.agree(['a.js、b.js']);
  await r.pair.run();
  assert.deepEqual(r.pair.view().scope, ['a.js', 'b.js']);
  assert.deepEqual(r.meeting.snapshot().pending, []);
  assert.equal(r.read('b.js'), 'b1\n');
  assert.equal(r.pair.view().phase, 'finished');
});

/** 每次被叫到就照檔案內容決定對錯的檢查程式 */
function checker(r) {
  const file = path.join(r.root, 'check.js');
  fs.writeFileSync(file, "const bad = process.argv.slice(2).filter((f) => require('fs').readFileSync(f, 'utf8').includes('壞'));\nconsole.log(bad.length ? '第 1 行 用了沒定義的變數' : '0 條');\nprocess.exit(bad.length ? 1 : 0);\n");
  return [process.execPath, file];
}

test('每一步改完跑靜態檢查：結果給 Navigator 看，有錯就不能過，逐條說明是誤報才放行', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), `【過】\n${next('改成 v2')}`, `【過】\n${next('改成 v2')}`, '【過】\n【誤報】a.js 第 1 行，那是字串\n【全部做完】好了'],
    d: [edit('v0', '壞1'), edit('壞1', 'v1'), edit('v1', '壞2')],
  });
  await begin(r, { check: checker(r) });
  assert.equal(r.pair.view().phase, 'finished');
  assert.match(r.nav.calls[2].prompt, /靜態檢查：有錯\n```\n第 1 行 用了沒定義的變數/);
  assert.match(r.nav.calls[3].prompt, /靜態檢查：沒有錯/);
  assert.deepEqual(r.pair.view().steps.map((s) => [s.rejects, s.checked]), [[1, true], [0, false]]);
});

test('檢查指令要寫成陣列，找不到就不開始', async (t) => {
  const r = room(t, {});
  await assert.rejects(r.pair.start({ goal: 'x', driver: '甲', navigator: '乙', check: 'node a.js' }), /要寫成陣列/);
  await assert.rejects(r.pair.start({ goal: 'x', driver: '甲', navigator: '乙', check: ['no-such-tool-x'] }), /找不到 check 的指令/);
  assert.equal(r.pair.active, false);
});

test('AI 收尾前要有靜態檢查結果、旁邊的人也看過；缺了要寫原因', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v1'), '【全部做完】好了'], d: [edit('v0', 'v1'), '【意見 @甲】少了說明'] });
  r.meeting.addParticipant({ dir: r.dir, name: '丙', engine: 'd', role: '查', muted: true });
  await begin(r);
  assert.throws(() => r.pair.assertReviewed(), /沒有靜態檢查的結果：a\.js.*@丙 這一段都沒有看過/s);
  assert.throws(() => r.pair.assertReviewed({ checked: 'php -l 查 1 支' }), /沒有靜態檢查/);
  r.pair.assertReviewed({ reason: '額度用完' });
  assert.deepEqual(r.meeting.speakingOrder('@丙 看一下 a.js'), ['丙']);
  await r.meeting.send({ ...ASK, text: '@丙 看一下 a.js' });
  assert.equal(r.pair.view().phase, 'finished');
  const checked = 'eslint 查 1 支，0 條';
  assert.throws(() => r.pair.assertReviewed({ checked }), /還沒有結果：\n- O1（@丙 對 @甲）：少了說明/);
  assert.throws(() => r.pair.assertReviewed({ checked, reason: '額度用完' }), /不能用 reason 跳過/);
  assert.throws(() => r.pair.assertReviewed({ checked, replies: ['O1｜不採納｜不用'] }), /要寫理由/);
  assert.throws(() => r.pair.assertReviewed({ checked, replies: ['O9｜採納｜已經補上說明'] }), /找不到這條意見/);
  const replies = ['O1｜不採納｜這支檔不用寫說明'];
  r.pair.assertReviewed({ checked, replies });
  r.pair.finish({ checked, replies });
  assert.match(r.meeting.messages.at(-1).text, /靜態檢查：eslint 查 1 支，0 條/);
  assert.equal(computeKpi(r.meeting.messages).unanswered.length, 0);
});

test('新檔名沒照舊單元：先退回並列出既有名字，再寫一次才問主持人；清單上也標出來', async (t) => {
  const write = (file) => `<<<WRITE ${file}>>>\n<?php\n<<<END>>>`;
  const r = room(t, {
    n: ['【會改】admin/swap/del_.php｜刪除，照 admin/news/del.php\n【會改】admin/swap/list.php｜照 admin/news/list.php\n【會改】admin/swap｜整個單元', next('做刪除'), `【過】\n${next('再一個')}`],
    d: [write('admin/swap/del_.php'), write('admin/swap/del_.php'), write('admin/swap/list.php')],
  });
  for (const unit of ['news', 'member', 'order', 'client']) {
    fs.mkdirSync(path.join(r.dir, 'admin', unit), { recursive: true });
    for (const f of ['list.php', 'del.php', 'add.php']) fs.writeFileSync(path.join(r.dir, 'admin', unit, f), '<?php\n');
  }
  const old = '2020-01-01T00:00:00';
  execFileSync('git', ['add', '-A'], { cwd: r.dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'x'], { cwd: r.dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old } });
  await r.pair.start({ goal: 'x', driver: '甲', navigator: '乙' });
  await r.pair.run();
  assert.deepEqual(r.pair.view().proposal.map((x) => x.nameNote), ['admin 底下的其他單元，同一種用途的檔叫 del.php（4 個單元）', undefined, undefined]);
  r.pair.agree(['admin/swap']);
  await r.pair.run();
  assert.match(r.drv.calls[1].prompt, /檔名沒有照舊單元。admin 底下的其他單元，同一種用途的檔叫 del\.php/);
  assert.equal(fs.existsSync(path.join(r.dir, 'admin/swap/del_.php')), false);
  const [ask] = r.meeting.snapshot().pending;
  assert.match(ask.nameNote, /del\.php（4 個單元）/);
  r.meeting.decide(ask.id, 'once');
  await untilIdle(r.meeting);
  assert.equal(fs.existsSync(path.join(r.dir, 'admin/swap/del_.php')), true);
  assert.equal(fs.existsSync(path.join(r.dir, 'admin/swap/list.php')), true);
});

test('旁邊的人可以個別留到後面看，其他檢查照樣要做；用原因跳過時會列出沒做的', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v1'), '【全部做完】好了'], d: [edit('v0', 'v1')] });
  r.meeting.addParticipant({ dir: r.dir, name: '丙', engine: 'd', role: '查', muted: true });
  await begin(r);
  const later = ['@丙｜整件的最後一段'];
  assert.throws(() => r.pair.assertReviewed({ later }), (e) => /沒有靜態檢查的結果/.test(e.message) && !/@丙/.test(e.message));
  assert.throws(() => r.pair.assertReviewed({ later: ['@乙｜最後'] }), /不是在旁邊看的人/);
  assert.throws(() => r.pair.assertReviewed({ later: ['@丙'] }), /要寫留到哪一段看/);
  r.pair.assertReviewed({ later, checked: 'eslint 查 1 支，0 條' });
  r.pair.finish({ later, reason: '額度用完' });
  const said = r.meeting.messages.at(-1).text;
  assert.match(said, /還沒看的人：@丙，留到整件的最後一段/);
  assert.match(said, /因此沒做的：\n- 這些檔沒有靜態檢查的結果：a\.js/);
});
