const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fakeProvider, openMeeting } = require('./helpers/fakes');
const { readAccept, readMarks, readTested, readTests, testsToRepeat, whyNoProof } = require('../lib/meeting/pair-test');
const { runPage, pageFiles } = require('../lib/infra/page-run');

const REST = ['沒資料｜不適用｜只有一支檔', '兩筆以上｜不適用｜只有一支檔', '亂填｜不適用｜沒有欄位', '沒權限｜不適用｜沒有登入', '手機寬度｜不適用｜沒有版面', '版面｜不適用｜沒有提案'];
const ACCEPT = ['一般｜開 a.html｜看到 v2｜目標', ...REST];
const next = (task) => `【下一步】${task}\n【做完的樣子】看得到 ${task}`;
const edit = (from, to) => `<<<EDIT a.html>>>\n${from}\n<<<TO>>>\n${to}\n<<<END>>>`;
const act = (id, job) => `<<<TEST ${id}>>>\n${JSON.stringify({ url: '/a.html', actions: [{ type: 'extract' }], ...job })}\n<<<END>>>`;
const SITE = 'http://localhost:8080/shop/';

/** 假的瀏覽器指令：每個動作都回 a.html 現在的內容，收到的操作記在 jobs.txt */
function browser(root, dir) {
  const file = path.join(root, 'browse.js');
  fs.writeFileSync(file, `const fs = require('fs');
if (process.argv.includes('--help')) { console.log('動作說明XYZ'); process.exit(0); }
const text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(path.join(root, 'jobs.txt'))}, text + '\\n');
const { url, actions } = JSON.parse(text);
const result = fs.readFileSync(${JSON.stringify(path.join(dir, 'a.html'))}, 'utf8').trim();
console.log(JSON.stringify({ page: { url, status: 200 }, results: actions.map((x) => ({ action: '[0] ' + x.type, ok: x.type !== 'bad', result })) }));`);
  return [process.execPath, file];
}

/**
 * 寫的人、檢查的人、測試的人各一位；d、n、q 依序是他們每次的回答
 */
function room(t, { d = [], n = [], q = [] }) {
  const providers = [fakeProvider('d', d), fakeProvider('n', n), fakeProvider('q', q)];
  const r = openMeeting(t, providers);
  const dir = r.dir('shop');
  fs.writeFileSync(path.join(dir, 'a.html'), 'v0\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  ['甲', '乙', '丙'].forEach((name, i) => r.meeting.addParticipant({ dir, name, engine: providers[i].id, role: ['寫頁面', '檢查程式', '開頁面測'][i] }));
  const browse = browser(r.root, dir);
  const start = { goal: '改成 v2', driver: '甲', navigator: '乙', tester: '丙', accept: ACCEPT, browse, site: SITE };
  const jobs = () => fs.readFileSync(path.join(r.root, 'jobs.txt'), 'utf8').trim().split('\n').map((x) => JSON.parse(x));
  return { ...r, dir, start, jobs, nav: providers[1], qa: providers[2], pair: r.meeting.pair, last: () => r.meeting.messages.at(-1).text };
}

async function begin(r, opt = {}) {
  await r.pair.start({ ...r.start, ...opt });
  await r.pair.run();
  r.pair.agree(['a.html']);
  await r.pair.run();
}

const SCOPE = '【會改】a.html｜主頁';

test('AI 開始 Pair 前要寫好怎樣算過關、由誰測、怎麼開頁面；不開頁面要寫原因', async (t) => {
  const r = room(t, {});
  assert.throws(() => r.pair.assertPlanned({}), /accept：.*tester：.*site：/s);
  assert.throws(() => r.pair.assertPlanned({ noPage: '命令列工具' }), /accept：/);
  r.pair.assertPlanned({ noPage: '命令列工具', accept: ['一般｜跑一次｜印出 3｜目標'] });
  r.pair.assertPlanned(r.start);
  await assert.rejects(r.pair.start({ ...r.start, tester: '甲' }), /不能是 Driver 或 Navigator/);
  await assert.rejects(r.pair.start({ ...r.start, browse: [process.execPath, 'no-such-file.js'] }), /browse 的指令跑不起來/);
  await assert.rejects(r.pair.start({ ...r.start, site: 'shop' }), /site 要寫/);
  assert.equal(r.pair.active, false);
});

test('驗收表每一種情況都要想過，應該看到什麼不能寫「正常」', () => {
  assert.throws(() => readAccept(['一般｜開頁面｜看到 3 筆｜規格 2']), /還缺這些情況：沒資料、兩筆以上、亂填、沒權限、手機寬度、版面/);
  for (const x of ['正常顯示', '資料正常顯示出來', '沒有異常', '跟規格一致']) assert.throws(() => readAccept([`一般｜開頁面｜${x}｜規格 2`, ...REST]), new RegExp(`不能只寫「${x}」`));
  assert.deepEqual(readAccept(['一般｜選「A|B」按搜尋｜3 筆｜規格 2', ...REST])[0], { id: 'A1', kind: '一般', act: '選「A|B」按搜尋', expect: '3 筆', basis: '規格 2', skip: '' });
  assert.throws(() => readAccept(['一般｜開頁面｜看到 3 筆', ...REST]), /四格都要寫/);
  assert.throws(() => readAccept(['一般｜不適用｜懶得測', ...REST]), /「一般」不能寫不適用/);
  assert.throws(() => readAccept(['看看有沒有壞', ...REST]), /開頭要寫是哪一種情況/);
  assert.deepEqual(readAccept(ACCEPT).map((x) => x.id), ['A1', '', '', '', '', '', '']);
});

test('寫完自動換人測：不通過回去改，改完重跑上次的操作，每一條都通過才能結束', async (t) => {
  const r = room(t, {
    n: [SCOPE, next('改成 v1'), '【全部做完】好了', next('改成 v2'), '【全部做完】這次好了'],
    d: [edit('v0', 'v1'), edit('v1', 'v2')],
    q: [act('A1'), '【驗收 A1：不通過】應該看到 v2，實際看到「v1」', '【驗收 A1：通過】看到「v2」'],
  });
  await begin(r);
  assert.equal(r.pair.view().phase, 'finished');
  assert.deepEqual(r.pair.view().tests, [{ id: 'A1', kind: '一般', act: '開 a.html', expect: '看到 v2', basis: '目標', result: 'pass', saw: '看到「v2」' }]);
  assert.equal(r.jobs().length, 2);
  assert.equal(r.jobs()[0].url, 'http://localhost:8080/a.html');
  assert.match(r.qa.calls[0].prompt, /動作說明XYZ/);
  assert.match(r.qa.calls[0].prompt, /A1［一般］開 a\.html → 應該看到：看到 v2/);
  assert.doesNotMatch(r.qa.calls[0].prompt, /全部做完/);
  assert.match(r.nav.calls[3].prompt, /測試有不通過的：A1/);
  assert.match(r.qa.calls[2].prompt, /會議室照你上次的操作重跑了一次[\s\S]*"result":"v2"/);
  r.pair.assertReviewed({ checked: '沒有程式檔' });
  r.pair.finish();
  assert.match(r.last(), /驗收 1 條：通過 1、不通過 0、沒驗 0\n- 一般｜開 a\.html｜看到 v2｜目標｜通過｜看到「v2」（A1）\n- 沒資料｜不適用｜只有一支檔/);
  assert.doesNotMatch(r.last(), /測試要你自己跑/);
  assert.deepEqual(r.pair.segmentsBrief().map((x) => x.tests), ['驗收 1 條：通過 1、不通過 0、沒驗 0']);
});

test('沒操作過、或引用的字不在結果裡，說通過也只算沒驗；寫原因可以結束，但不會變成通過', async (t) => {
  const made = '【驗收 A1：通過】看到「v9」';
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了'], d: [edit('v0', 'v2')], q: ['【驗收 A1：通過】看到「v2」', act('A1'), made, made, made, made, made] });
  await begin(r);
  assert.match(r.qa.calls[1].prompt, /A1 的判定不算：還沒有成功操作過這一條/);
  assert.match(r.qa.calls[3].prompt, /A1 的判定不算：操作結果裡沒有「v9」/);
  assert.equal(r.pair.view().tests[0].result, 'none');
  assert.throws(() => r.pair.assertReviewed(), /1 條不是通過：A1 沒驗（說是通過，但操作結果裡沒有「v9」/);
  r.pair.assertReviewed({ reason: '使用者說先收' });
  r.pair.finish({ reason: '使用者說先收', summary: '全部通過' });
  assert.match(r.last(), /驗收 1 條：通過 0、不通過 0、沒驗 1/);
});

test('測完又改過檔，之前的結果就不算；用 test 再測一次', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了'], d: [edit('v0', 'v2')], q: [act('A1'), '【驗收 A1：通過】看到「v2」', '【驗收 A1：通過】看到「v2 新」'] });
  await begin(r);
  r.pair.assertReviewed();
  fs.writeFileSync(path.join(r.dir, 'a.html'), 'v2 新\n');
  assert.throws(() => r.pair.assertReviewed(), /測完又改過檔/);
  await assert.rejects(r.pair.test({ accept: ACCEPT }), /驗收表開工後不能改/);
  await r.pair.test();
  while (r.meeting.isRunning()) await new Promise((resolve) => setTimeout(resolve, 5));
  r.pair.assertReviewed();
});

test('說沒有頁面可以開、卻改到頁面：要補測才能結束', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了'], d: [edit('v0', '<p>v2</p>')], q: [act('A1'), '【驗收 A1：通過】看到「v2」'] });
  await begin(r, { tester: '', browse: undefined, site: '', noPage: '只改字' });
  assert.throws(() => r.pair.assertReviewed({ tested: ['A1｜通過｜看到「v2」｜node run.js'] }), /改到頁面了，但沒有人開頁面測：a\.html/);
  await r.pair.test({ tester: '丙', browse: r.start.browse, site: SITE });
  while (r.meeting.isRunning()) await new Promise((resolve) => setTimeout(resolve, 5));
  r.pair.assertReviewed();
});

test('登入資料不寫進會議檔也不給 AI 看；重開後要再給', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了'], d: [edit('v0', 'v2')], q: [act('A1', { as: '管理者' }), '【驗收 A1：通過】看到「v2」'] });
  const logins = { 管理者: { url: '/login', actions: [{ type: 'type', text: 'SECRET1' }] } };
  await begin(r, { logins });
  assert.equal(r.pair.view().tests[0].result, 'pass');
  assert.deepEqual(r.jobs()[0].actions.map((x) => x.type), ['type', 'navigate', 'extract']);
  assert.doesNotMatch(JSON.stringify(r.pair.toDraft()) + r.qa.calls.map((x) => x.prompt).join(''), /SECRET1/);
  r.pair.logins = {};
  await assert.rejects(r.pair.test(), /登入資料沒有留著：管理者/);
});

test('瀏覽器一直跑不起來就停下來，不當成測過', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了'], d: [edit('v0', 'v2')], q: [act('A1', { url: 'http://example.com/' }), act('A1', { as: '沒這人' })] });
  await begin(r);
  assert.match(r.pair.view().paused, /連續 2 次都沒有跑成：沒有「沒這人」這個登入身分/);
  assert.match(r.qa.calls[1].prompt, /只能開 http:\/\/localhost:8080 的頁面/);
  assert.equal(fs.existsSync(path.join(r.root, 'jobs.txt')), false);
});

test('讀操作和判定；重跑只留最近兩份，會寫入資料的不重跑', async () => {
  assert.deepEqual(readTests('先看\n<<<TEST A1>>>\n{"url":"/x"}\n<<<END>>>\n<<<TEST A2>>>\n{壞\n<<<END>>>').map((x) => [x.id, x.test?.url, Boolean(x.error)]), [['A1', '/x', false], ['A2', undefined, true]]);
  assert.deepEqual(readMarks('**【驗收 A2：不通過】少了「合計」'), [{ id: 'A2', result: 'fail', saw: '少了「合計」' }]);
  const old = (n, more) => ({ id: 'A1', test: { url: `/${n}`, ...more } });
  assert.deepEqual(testsToRepeat([old(1), old(2), old(1), old(3), old(4, { writes: true }), { id: 'A2', test: null }]).map((x) => x.test.url), ['/1', '/3']);
  assert.match((await runPage([process.execPath, '-e', 'process.exit(3)'], { url: '/x' }, { site: SITE })).error, /結束碼 3/);
  assert.match((await runPage([process.execPath], { url: '/x', actions: [{ type: 'evaluate', expression: "document.querySelector('#b').click()" }] }, { site: SITE })).error, /evaluate 只能讀值/);
});

test('哪些情況說通過不算數', () => {
  const row = { kind: '一般', act: '在搜尋欄輸入「王」按搜尋', expect: '剩 3 筆「王小明」' };
  const type = { type: 'type', selector: '[name=q]', text: '王' };
  const item = ({ test = {}, page = {}, results, ok = true } = {}) => {
    const actions = test.actions || [type, { type: 'extract' }];
    return { test: { url: '/list', ...test, actions }, run: { ok, error: '', page, results: results || [{ action: 'type', ok: true }, { action: 'extract "table"', ok: true, data: { text: '共 3 筆 王小明' } }] } };
  };
  const pass = (saw, runs, r = row) => whyNoProof(r, { result: 'pass', saw }, runs);
  assert.equal(pass('看到「共 3 筆」', [item()]), '');
  assert.match(pass('「extract」', [item()]), /沒有「extract」/);
  const fake = item({ test: { actions: [type, { type: 'evaluate', expression: "'共 3 筆'" }] }, results: [{ ok: true }, { ok: true, result: '共 3 筆' }] });
  assert.match(pass('「共 3 筆」', [fake]), /沒有「共3筆」/);
  const joined = item({ test: { actions: [type, { type: 'evaluate', expression: "['共','3','筆'].join(' ')" }] }, results: [{ ok: true }, { ok: true, result: '共 3 筆' }] });
  assert.match(pass('「共 3 筆」', [joined]), /沒有「共3筆」/);
  const read = item({ test: { actions: [type, { type: 'evaluate', expression: "document.querySelector('.total').innerText" }] }, results: [{ ok: true }, { ok: true, result: '共 3 筆' }] });
  assert.equal(pass('「共 3 筆」', [read]), '');
  assert.match(pass('「名單」', [item({ page: { title: '名單' } })]), /沒有「名單」/);
  assert.match(pass('「共 3 筆」', [item({ test: { actions: [{ type: 'extract' }] } })]), /要在畫面上操作/);
  assert.match(pass('「部門」', [item({ results: [{ ok: true }, { ok: true, data: '部門' }] })]), /看不到驗收表寫的「王小明」「3」/);
  const kw = { page: { unknownParams: ['kw'] } };
  assert.match(pass('「共 3 筆」', [item({ ...kw, test: { url: '/list?kw=王' } })]), /自己加的 kw/);
  assert.equal(pass('「共 3 筆」', [item(kw)]), '');
  assert.match(pass('「共 3 筆」', [item({ page: { status: 500 } })]), /頁面回 500/);
  assert.match(pass('「共 3 筆」', [item({ ok: false }), item({ results: [{ ok: true }, { ok: true, data: '' }] })]), /沒有「共3筆」/);
  const phone = { kind: '手機寬度', act: '寬 390 開列表', expect: '看得到「搜尋」' };
  const small = (page, width = 390) => [item({ test: { width }, page, results: [{ ok: true, data: '搜尋' }] })];
  assert.match(pass('「搜尋」', small({}, 0), phone), /480 以下/);
  assert.match(pass('「搜尋」', small({ overflowX: 200 }), phone), /左右超出 200/);
  assert.equal(pass('「搜尋」', small({ overflowX: 0 }), phone), '');
  const denied = { kind: '沒權限', act: '用一般帳號開 /admin', expect: '出現「請先登入」' };
  const as = (name) => [item({ test: { as: name }, page: { status: 403 }, results: [{ ok: true, data: '請先登入' }] })];
  assert.match(pass('「請先登入」', as('管理者'), denied), /沒有說要用「管理者」/);
  assert.equal(pass('「請先登入」', as('一般帳號'), denied), '');
  assert.equal(whyNoProof(row, { result: 'fail', saw: '應該看到「查無資料」，實際看到「共 3 筆」' }, [item()]), '');
  assert.match(whyNoProof(row, { result: 'fail', saw: '實際看到「共 9 筆」' }, [item()]), /至少要引用一段/);
});

test('驗收表說看不到的字，操作後畫面上還有就不能通過', () => {
  const extract = { type: 'extract' };
  const judge = (expect, saw, texts, actions = texts.map(() => extract)) => whyNoProof({ kind: '一般', act: '開列表', expect }, { result: 'pass', saw }, [{ test: { url: '/list', actions }, run: { ok: true, error: '', page: {}, results: texts.map((data) => ({ ok: true, data })) } }]);
  for (const expect of ['沒有「刪除」按鈕', '看不到「刪除」', '不會出現「新增」、「刪除」', '「刪除」按鈕消失', '列出「檢視」，看不到「刪除」']) {
    assert.match(judge(expect, '「檢視」', ['檢視 刪除']), /還有「刪除」/, expect);
    assert.equal(judge(expect, '只有「檢視」，沒有「刪除」', ['檢視 匯出']), '', expect);
  }
  assert.match(judge('看不到「刪除」', '沒有「刪除」', ['檢視']), /還要用「」引用一段/);
  assert.match(judge('出現「請先登入」，看不到「刪除」', '「檢視」', ['檢視']), /看不到驗收表寫的「請先登入」/);
  assert.equal(judge('沒有資料時顯示「查無資料」', '「查無資料」', ['查無資料']), '');
  assert.equal(judge('「一般帳號」看不到「刪除」', '「一般帳號」', ['一般帳號 檢視']), '');
  const click = { type: 'click', selector: '.del' };
  assert.equal(judge('列表看不到「王小明」', '刪除前「王小明」，刪除後「共 2 筆」', ['王小明 共 3 筆', '', '共 2 筆'], [extract, click, extract]), '');
  assert.match(judge('列表看不到「王小明」', '「共 3 筆」', ['共 3 筆', ''], [extract, click]), /要再讀一次畫面/);
});

test('判過不通過，沒有重新操作就不能改成通過', async (t) => {
  const r = room(t, { n: [SCOPE, next('改成 v2'), '【全部做完】好了', '【全部做完】程式沒錯'], d: [edit('v0', 'v2')], q: [act('A1') + '\n' + act('A2'), '【驗收 A1：不通過】應該有「合計」，實際「v2」', '【驗收 A1：通過】看到「v2」\n【驗收 A2：通過】看到「v2」'] });
  await begin(r, { accept: ['一般｜開 a.html｜看到 v2 和「合計」｜目標', ...ACCEPT] });
  assert.deepEqual(r.pair.view().tests.map((x) => x.result), ['fail', 'pass']);
  assert.match(r.nav.calls[3].prompt, /測試有不通過的：A1/);
  assert.match(r.last(), /他認為不是程式的錯/);
});

test('有網頁的專案，改到類別和存檔程式也要開頁面測；自己測的要附跑了什麼', (t) => {
  const r = openMeeting(t, [fakeProvider('d')]);
  const dir = r.dir('p');
  const names = ['cls/order.class.php', 'ajax/save.php', 'cron/fetch.php', 'c.css', 'd.sql', 'gone.php'];
  for (const x of names.slice(0, 5)) {
    fs.mkdirSync(path.dirname(path.join(dir, x)), { recursive: true });
    fs.writeFileSync(path.join(dir, x), '<?php\nclass A {}\n');
  }
  fs.mkdirSync(path.join(dir, 'vendor/kit'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'vendor/kit/demo.html'), '');
  assert.deepEqual(pageFiles(dir, names), ['c.css']);
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web/index.php'), '<?php\n');
  assert.deepEqual(pageFiles(dir, names), ['cls/order.class.php', 'ajax/save.php', 'c.css', 'gone.php']);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  assert.deepEqual(pageFiles(dir, names), ['cls/order.class.php', 'ajax/save.php', 'c.css', 'gone.php']);
  assert.throws(() => readTested(['A1｜通過｜看過程式']), /看過程式、只查語法不算/);
  assert.throws(() => readTested(['A1｜通過｜「沒有錯」｜php -l a.php']), /只查語法不算/);
  assert.equal(readTested(['A1｜通過｜印出「3」｜node run.js']).A1.result, 'pass');
});
