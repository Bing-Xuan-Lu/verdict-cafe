const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { fakeProvider, openMeeting } = require('./helpers/fakes');
const { findBrowser } = require('../lib/infra/browser');
const { fatesText, readFates } = require('../lib/meeting/source');
const { NO_BASIS } = require('../lib/meeting/looks');
const { outcomeLine } = require('../lib/meeting/minutes');

const REST = ['沒資料｜不適用｜靜態頁', '兩筆以上｜不適用｜靜態頁', '亂填｜不適用｜沒有欄位', '沒權限｜不適用｜不用登入', '手機寬度｜不適用｜這次不做'];
const page = (nav) => `<!doctype html><meta charset="utf-8"><title>首頁</title><body style="margin:0"><nav style="${nav};background:#246;color:#fff">選單</nav><h1>公告 v1</h1></body>`;
const act = (id) => `<<<TEST ${id}>>>\n${JSON.stringify({ url: '/a.html', actions: [{ type: 'extract' }] })}\n<<<END>>>`;
const next = '【下一步】改成 v2\n【做完的樣子】看得到 v2';
const edit = '<<<EDIT a.html>>>\n公告 v1\n<<<TO>>>\n公告 v2\n<<<END>>>';
const SAME = '【驗收 A2：通過】選單都在左邊、標題都靠左、顏色一樣';

/**
 * 三位假的 AI、一個真的本機網站和兩張提案
 * @param {import('node:test').TestContext} t
 * @param {{d?: any[], n?: any[], q?: any[]}} replies
 */
async function room(t, { d = [], n = [], q = [] } = {}) {
  const providers = [fakeProvider('d', d), fakeProvider('n', n), fakeProvider('q', q)];
  const r = openMeeting(t, providers);
  const dir = r.dir('site');
  const design = r.dir('design');
  fs.writeFileSync(path.join(dir, 'a.html'), page('float:left;width:200px;height:300px'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const x of ['1.html', '2.html']) fs.writeFileSync(path.join(design, x), page('float:left;width:200px;height:300px'));
  const need = path.join(r.root, '需求.md');
  fs.writeFileSync(need, '# 需求\n\n選單要在**左邊**。\n首頁照提案做。\n');
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(fs.readFileSync(path.join(dir, 'a.html')));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  ['甲', '乙', '丙'].forEach((name, i) => r.meeting.addParticipant({ dir, name, engine: providers[i].id, role: ['寫頁面', '檢查程式', '開頁面測'][i] }));
  const looks = [path.join(design, '1.html'), path.join(design, '2.html')];
  const accept = (...bases) => ['一般｜開 a.html｜看到「公告 v2」｜使用者說的', ...bases.map((x) => `版面｜開 a.html｜選單在左邊，標題「公告」｜${x}`), ...REST];
  const start = { goal: '改成 v2', driver: '甲', navigator: '乙', tester: '丙', site: `http://127.0.0.1:${server.address().port}/`, accept: accept(looks[0]) };
  return { ...r, dir, need, looks, accept, start, pair: r.meeting.pair, qa: providers[2] };
}

test('開工：沒有使用者的原話不能開始，AI 寫的不能冒充，抄的字要對得上', async (t) => {
  const { meeting, need, looks, root } = await room(t);
  assert.throws(() => meeting.assertSource(), /還不能開始，少了使用者自己的要求/);
  assert.throws(() => meeting.setSource({ files: [need], asks: ['選單要在上面｜需求.md'] }), /在 需求\.md 裡找不到/);
  assert.throws(() => meeting.setSource({ asks: ['選單要在左邊｜別的.md'] }), /files 裡沒有這個檔/);
  assert.throws(() => meeting.setSource({ asks: ['選單要在左邊'] }), /要寫「原話｜對話」/);
  const report = path.join(root, 'meetings', 'site', '開工單.md');
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, '# 開工單\n只做一個版面');
  assert.throws(() => meeting.setSource({ files: [report], asks: ['只做一個版面｜開工單.md'] }), /不能當原始需求.*attachments/);
  meeting.setSource({ files: [need, ...looks], asks: ['選單要在左邊｜需求.md', '要五個版面｜對話'], attachments: [report] });
  meeting.assertSource();
  assert.deepEqual(meeting.asks.map((x) => x.id), ['R1', 'R2']);
  assert.equal(meeting.requirements.length, 3);
});

test('開工：要求會給每位 AI 看，附件標明只能參考；開始後不能拿掉', async (t) => {
  const { meeting, need, qa, root } = await room(t);
  const plan = path.join(root, 'plan.md');
  fs.writeFileSync(plan, 'AI 的整理');
  meeting.setSource({ files: [need], asks: ['要五個版面｜對話'], attachments: [plan] });
  await meeting.send({ text: '@丙 說說看', mode: 'direct', length: 'brief', rounds: 1, maxTurns: 3 });
  assert.match(qa.calls[0].prompt, /照原話抄的[\s\S]*R1「要五個版面」（使用者在對話裡說的）[\s\S]*AI 整理的，只能參考[\s\S]*plan\.md/);
  assert.throws(() => meeting.setSource({ asks: ['做一個版面｜對話'] }), /只能加，不能拿掉或改寫：「要五個版面」/);
  meeting.setSource({ asks: ['要五個版面｜對話', '選單在左邊｜對話'] });
  assert.equal(meeting.toDraft().asks.length, 2);
});

test('驗收：版面的依據一定要是使用者給的畫面', async (t) => {
  const { meeting, need, looks, accept, start, pair } = await room(t);
  meeting.setSource({ files: [need, looks[0]], asks: ['首頁照提案做｜對話'] });
  await assert.rejects(pair.start({ ...start, accept: accept(looks[1]) }), /不在原始需求檔裡/);
  await assert.rejects(pair.start({ ...start, accept: accept(need) }), /不是畫面/);
  await assert.rejects(pair.start({ ...start, tester: '', noPage: '命令列' }), /不能跟 noPage 一起寫/);
  await assert.rejects(pair.start({ ...start, browse: [process.execPath, '-p', '"只會讀字"'] }), /browse 的指令不會截圖/);
  assert.equal(pair.active, false);
});

test('第一頁：真的開瀏覽器拼並排圖，使用者說可以才准做其他頁', { skip: findBrowser() ? false : '這台沒有 Chrome 或 Edge' }, async (t) => {
  const { meeting, records, need, looks, accept, start, pair, dir } = await room(t, {
    n: ['【會改】a.html｜主頁', next, '【全部做完】好了', '【全部做完】不用再改'], d: [edit],
    q: [`${act('A1')}\n${act('A2')}`, '【驗收 A1：通過】看到「公告 v2」\n【驗收 A2：通過】看到「公告」', SAME],
  });
  meeting.setSource({ files: [need, ...looks], asks: ['首頁照提案做｜對話'] });
  assert.throws(() => pair.assertPlanned({ ...start, accept: accept(...looks) }), /只能放一頁，現在有 2 條/);
  pair.assertPlanned(start);
  await pair.start(start);
  await pair.run();
  pair.agree(['a.html']);
  await pair.run();
  assert.equal(pair.view().phase, 'finished');
  const look = pair.view().tests.find((x) => x.kind === '版面');
  assert.equal(look.result, 'pass');
  assert.ok(fs.statSync(look.compare).size > 5000);
  assert.deepEqual(meeting.snapshot().look.pictures, [look.compare]);
  pair.assertReviewed();
  pair.finish();
  assert.match(meeting.messages.at(-1).text, /並排圖：.*_並排\.png/);

  const second = { ...start, accept: accept(looks[1]) };
  assert.throws(() => pair.assertPlanned(second), /「首頁」還在等使用者看/);
  pair.assertPlanned(start);
  pair.assertPlanned({ accept: ['一般｜跑一次｜印出 3｜目標'], noPage: '排程' });
  assert.throws(() => pair.answerLook({ ok: true }), /要在 words 附使用者說可以的原話/);
  const matchId = meeting.messages[0].time;
  assert.deepEqual(records.looksOf(matchId), { made: 1, ok: 0, no: 0 });
  pair.answerLook({ ok: false, words: '選單太窄' });
  pair.answerLook({ ok: false, words: '還沒改就再說一次' });
  assert.throws(() => pair.assertPlanned(second), /「首頁」還在等使用者看/);
  pair.answerLook({ ok: true, words: '可以' });
  assert.deepEqual(records.looksOf(matchId), { made: 1, ok: 1, no: 1 });
  pair.assertPlanned({ ...start, accept: accept(...looks) });
  assert.equal(pair.waitingLook(), null);
  assert.equal(meeting.looks.read(dir).seen[0].words, '可以');
});

test('驗收：給過提案，改到畫面卻寫版面不適用，不能結束', async (t) => {
  const { meeting, looks, start, pair } = await room(t, { n: ['【會改】a.html｜主頁', next, '【全部做完】好了'], d: [edit] });
  meeting.setSource({ files: [looks[0]], asks: ['首頁照提案做｜對話'] });
  await pair.start({ ...start, tester: '', site: '', accept: ['一般｜開頁面｜看到「公告 v2」｜使用者說的', ...REST, '版面｜不適用｜只改字'] });
  await pair.run();
  pair.agree(['a.html']);
  await pair.run();
  assert.throws(() => pair.assertReviewed(), /改到畫面了（a\.html），但驗收表的「版面」寫不適用/);
});

test('第一頁：換了一場才回答，算回做那一頁的場次；不對只算最後改的那場', async (t) => {
  const { meeting, dir } = await room(t);
  const { looks } = meeting;
  const page1 = { bases: ['D:\\design\\1.html'], pictures: ['a.png'] };
  assert.deepEqual(looks.hold(dir, { ...page1, match: 1 }), { tell: true, joined: true });
  assert.deepEqual(looks.hold(dir, { ...page1, match: 1 }), { tell: false, joined: false });
  assert.deepEqual(looks.hold(dir, { ...page1, pictures: ['b.png'], match: 2 }), { tell: true, joined: true });
  assert.deepEqual(looks.answer(dir, { ok: false, words: '太窄' }), [2]);
  assert.deepEqual(looks.answer(dir, { ok: false, words: '還是太窄' }), []);
  assert.deepEqual(looks.answer(dir, { ok: true, words: '可以' }), [1, 2]);
  assert.deepEqual(looks.hold(dir, { ...page1, match: 3 }), { tell: false, joined: false });
});

test('第一頁：沒有原稿的，重做過要再請使用者看，第二次說不對也要算', async (t) => {
  const { meeting, dir } = await room(t);
  const { looks } = meeting;
  const plain = { bases: [NO_BASIS], pictures: [], match: 1, files: ['a.html'] };
  assert.equal(looks.hold(dir, { ...plain, version: 'v1' }).tell, true);
  assert.deepEqual(looks.answer(dir, { ok: false, words: '歪了' }), [1]);
  assert.equal(looks.hold(dir, { ...plain, version: 'v1' }).tell, false);
  assert.equal(looks.hold(dir, { ...plain, version: 'v2' }).tell, true);
  assert.deepEqual(looks.answer(dir, { ok: false, words: '還是歪' }), [1]);
});

test('第一頁：沒有原稿的，說一次可以只算那一頁，以前記的「沒有原稿」不能放行別頁', async (t) => {
  const { meeting, dir } = await room(t);
  const { looks } = meeting;
  const plain = { bases: [NO_BASIS], pictures: [], match: 1, version: 'v1' };
  looks.save(dir, { seen: [{ set: NO_BASIS, words: '可以', at: 1 }], waiting: null });
  assert.equal(looks.hold(dir, { ...plain, files: ['a.html'] }).tell, true);
  looks.answer(dir, { ok: true, words: '可以' });
  assert.equal(looks.hold(dir, { ...plain, files: ['a.html'], version: 'v2' }).tell, false);
  assert.equal(looks.hold(dir, { ...plain, files: ['a.html', 'b.html'] }).tell, true);
});

test('第一頁：沒有原稿時附網址和截圖；換一場會議看得出是之前留下的', { skip: findBrowser() ? false : '這台沒有 Chrome 或 Edge' }, async (t) => {
  const { meeting, start, pair, dir } = await room(t, {
    n: ['【會改】a.html｜主頁', next, '【全部做完】好了'], d: [edit], q: [act('A1'), '【驗收 A1：通過】看到「公告 v2」'],
  });
  await pair.start({ ...start, accept: ['一般｜開 a.html｜看到「公告 v2」｜使用者說的', ...REST, '版面｜不適用｜沒有提案'] });
  await pair.run();
  pair.agree(['a.html']);
  await pair.run();
  const { look } = meeting.snapshot();
  assert.deepEqual([look.name, look.url, look.goal, look.files, look.earlier], ['「首頁」', `${start.site}a.html`, '改成 v2', ['a.html'], false]);
  assert.ok(fs.statSync(look.shot).size > 1000);
  assert.deepEqual(pair.pictures(), [look.shot]);
  assert.match(meeting.messages.at(-1).text, /「首頁」做好了[\s\S]*a\.html[\s\S]*網站截圖/);

  const { waiting } = meeting.looks.read(dir);
  meeting.looks.save(dir, { seen: [], waiting: { ...waiting, matches: [1] } });
  assert.equal(pair.waitingLook().earlier, true);
  const before = meeting.messages.length;
  pair.answerLook({ ok: false, words: '太窄' });
  assert.equal(pair.view().phase, 'finished');
  assert.equal(meeting.messages.length, before + 1);
});

test('第一頁：等著看的並排圖不會被沒有原稿的工作蓋掉；不同網站不算同一組', async (t) => {
  const { meeting, dir } = await room(t);
  const { looks } = meeting;
  looks.hold(dir, { bases: ['https://a.example.com'], pictures: ['a.png'], match: 1 });
  assert.deepEqual(looks.hold(dir, { bases: [NO_BASIS], pictures: [], match: 1, version: 'v1' }), { tell: false, joined: false });
  assert.deepEqual(looks.read(dir).waiting.pictures, ['a.png']);
  looks.answer(dir, { ok: true, words: '可以' });
  assert.deepEqual(looks.unseen(dir, ['https://a.example.com/about', 'https://b.example.com']), ['https://b.example.com']);
});

test('結案：每條要求都要有下落，延後要有使用者的原話，沒有結論就直接講', async (t) => {
  const { meeting, records } = await room(t);
  await meeting.send({ text: '@丙 說說看', mode: 'direct', length: 'brief', rounds: 1, maxTurns: 3 });
  meeting.setSource({ asks: ['要五個版面｜對話', '選單在左邊｜對話'] });
  assert.throws(() => meeting.readResults(undefined), /沒有寫下落：\n- R1「要五個版面」\n- R2「選單在左邊」/);
  assert.throws(() => meeting.readResults(['R1｜完成｜都好了', 'R2｜做到｜首頁左邊']), /第二格要寫/);
  assert.throws(() => meeting.readResults(['R1｜做到｜好']), /第三格要寫清楚/);
  const fates = meeting.readResults(['R1｜縮小｜先做一個版面', 'R2｜做到｜首頁左邊看得到選單']);
  const [{ file }] = await meeting.end(true, false, fates);
  const doc = fs.readFileSync(file, 'utf8');
  assert.equal(records.saved[0].meeting.shrunk, 1);
  assert.match(doc, /@丙：.*主持人沒同意就延後或縮小要求 1 次，扣 10 分/);
  assert.match(doc, /這場沒有結論：沒有決定任何一件事/);
  assert.match(doc, /縮小：「要五個版面」[\s\S]*### AI 想延後或縮小，你還沒同意的\n- 「要五個版面」：想縮小，原因是先做一個版面/);
  const asks = [{ id: 'R1', text: '要五個版面' }];
  assert.doesNotMatch(fatesText(asks, readFates(['R1｜延後｜等資料來再做｜使用者：「下個月再做」'], asks)), /還沒同意/);
  assert.match(fatesText(asks, null), /沒有對過/);
  assert.equal(outcomeLine({ decided: 0, steps: 3 }), '這場沒有決定新的事，只有改程式，做了 3 步');
});
