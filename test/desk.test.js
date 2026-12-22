const test = require('node:test');
const assert = require('node:assert/strict');
const { computeDesk, hostAction, unclearFrom } = require('../lib/meeting/desk');
const { collectNames, nameItems } = require('../public/js/item-names');
const { fakeProvider, openMeeting } = require('./helpers/fakes');

const ai = (text, from = 'a') => ({ id: text, from, kind: 'ai', time: 0, text });
const FACTS = '｜在哪裡：新增頁的日期欄｜現況：日期可以空白｜查過：需求沒寫';
const WHY = '｜選了會：沒填不能存｜理由：怕漏填｜代價：多填一格｜依據：「日期都要填」（主持人）';
const OTHER = '\n【另一種 D1】不用必填｜選了會：空白也能存｜代價：可能漏填';
const full = (question) => `【待決 D1】${question}${FACTS}\n【主張 D1】必填${WHY}${OTHER}`;
const OPT = { mode: 'direct', length: 'brief', rounds: 1, maxTurns: 8, roundTokens: 0, meetingTokens: 0 };

test('主張沒寫做法時，不會把依據當成做法，也不能同意', () => {
  const messages = [ai('【待決 D1】請求開始日要不要必填？' + FACTS + '\n【主張 D1】依據：「開始日」（規格）｜現在的程式：`_form.php:41,54`；沒有檢查｜代價：只在選固定請求時必填\n【另一種 D1】不用必填｜選了會：可以空白')];
  const [claim] = computeDesk(messages)[0].claims;
  assert.deepEqual([claim.title, claim.evidence, claim.code, claim.cost], ['', '「開始日」（規格）', '`_form.php:41,54`；沒有檢查', '只在選固定請求時必填']);
  assert.equal(claim.unclear, '沒有寫要怎麼做');
  assert.throws(() => hostAction(messages, { act: 'decide', id: 'D1', who: 'a' }), /不能直接同意/);
  assert.match(hostAction(messages, { act: 'decide', id: 'D1', text: '選固定請求才必填' }).line, /選固定請求才必填/);
});

test('題目看不懂時，做法寫得再清楚也不能同意', () => {
  const messages = [ai(full('R7 要修嗎？'))];
  assert.throws(() => hostAction(messages, { act: 'decide', id: 'D1', who: 'a' }), /R7/);
});

test('做法後面直接接依據與現在的程式，要分開；只有程式碼不算依據', () => {
  const [claim] = computeDesk([ai('【待決 D1】要改嗎？\n【主張 D1】改。選了會：看得到。現在的程式：05d25a6a L3133、L3191｜代價：多查一次')])[0].claims;
  assert.deepEqual([claim.title, claim.code, claim.cost], ['改', '05d25a6a L3133、L3191', '多查一次']);
  const why = (evidence) => computeDesk([ai(`【主張 D1】改｜選了會：好｜${evidence}`.replace(/^/, '【待決 D1】改嗎？\n'))])[0].claims[0].unclear;
  assert.match(why('依據：a.php:12'), /程式碼不算/);
  assert.match(why('理由：好'), /沒有引用/);
  assert.equal(why('依據：無，這是我的建議'), '');
  assert.equal(why('依據：「要能排序」（主持人 14:05）'), '');
});

test('題目有行號或對話代號就不給決定；一般的名稱、儲存格、網址不誤擋', () => {
  const status = (q) => computeDesk([ai(full(q))])[0].status;
  for (const q of ['要查 05d25a6a 是誰定的嗎？', '要改 L3191 那句嗎？', '_form.php:41 要必填嗎？', '照 app.js 的第 41 行做嗎？', 'R7 要現在修嗎？', '要照 B 節做嗎？', 'O5 要採納嗎？']) assert.equal(status(q), 'unclear', q);
  for (const q of ['預設值照 Excel C12 嗎？', '要用 PHP 8.4 嗎？', '測試機用 192.168.1.10:8080 嗎？', '金額 1234567 要加千分位嗎？', '要改 README.md 嗎？', '列表第 3 行要標紅嗎？', '顏色用 #1a2b3c 嗎？', '試算表 D12 要顯示小數嗎？', '列印用 A4 嗎？', '圖片放 R2D 嗎？']) assert.equal(status(q), 'wait', q);
});

test('說明、理由、代價有代號也算看不懂，依據與現在的程式不算', () => {
  const desk = (why, claim) => computeDesk([ai(`【待決 D1】要必填嗎？｜${why}${FACTS}\n【主張 D1】必填｜${claim}｜選了會：沒填不能存${OTHER}`)])[0];
  assert.equal(desk('違反 B 節', '理由：好').status, 'unclear');
  assert.match(desk('怕漏填', '代價：違反 B 節').claims[0].unclear, /B 節/);
  assert.equal(desk('怕漏填', '依據：「都要填」R7｜現在的程式：a.php:12').claims[0].unclear, '');
});

test('原作者重寫題目會換掉舊的；別人或定案後不能換', () => {
  const first = ai(full('要查 05d25a6a 嗎？').replace('｜在哪裡', '｜原因｜在哪裡'));
  const rewrite = ai('【待決 D1】預設值要留著嗎？');
  assert.deepEqual(computeDesk([first, rewrite]).map((x) => [x.question, x.why, x.status]), [['預設值要留著嗎？', '原因', 'wait']]);
  assert.match(computeDesk([first, { ...rewrite, from: 'b' }])[0].question, /05d25a6a/);
  const decided = { id: 'x', from: '主持人', kind: 'system', time: 0, text: '', desk: { act: 'decide', id: 'D1', text: '要' } };
  assert.match(computeDesk([first, decided, rewrite])[0].question, /05d25a6a/);
  assert.deepEqual(unclearFrom([first, decided], 'a'), []);
});

test('看不懂的題目自動請原作者改寫一次，還是不行就停；手動可以再叫', async (t) => {
  const bad = full('要查 05d25a6a 嗎？');
  const a = fakeProvider('a', [bad.replaceAll(' D1', ''), bad, '【待決 D1】預設值要留著嗎？']);
  const { meeting, dir } = openMeeting(t, [a]);
  meeting.addParticipant({ dir: dir('a'), name: 'a', engine: 'a' });
  await meeting.send({ ...OPT, text: '現況' });
  assert.equal(a.calls.length, 2);
  assert.match(a.calls[1].prompt, /主持人看不懂.*D1「要查 05d25a6a 嗎？」/s);
  assert.equal(meeting.snapshot().desk[0].status, 'unclear');
  await meeting.rewrite('D1');
  assert.deepEqual(meeting.snapshot().desk.map((x) => [x.id, x.question, x.status]), [['D1', '預設值要留著嗎？', 'wait']]);
});

test('給人看的文字把編號換成那件事的內容；程式碼和試算表儲存格不動', () => {
  const names = collectNames([ai('【待決 D1】請求開始日要不要必填？｜怕漏填\n【意見 O1 @b】D1：沒看手機版')]);
  const show = (s) => nameItems(s, names);
  assert.equal(show('主持人決定 D1「請求開始日要不要必填？」：要'), '主持人決定 「請求開始日要不要必填？」：要');
  assert.equal(show('【主張 D1】要｜D1 先做'), '【主張】要｜「請求開始日要不要必填？」 先做');
  assert.equal(show('【回應 O1：採納】補測'), '【採納「沒看手機版」】補測');
  assert.equal(show('D1 決定了：照 Excel C12'), '「請求開始日要不要必填？」 決定了：照 Excel C12');
  for (const s of ['看 `D1`', '試算表 D1 要改', '看 D1 儲存格', '總表!D1', 'D9 沒這件', 'MD1 不算']) assert.equal(show(s), s);
});

test('題目少寫在哪裡、現況、查過，或只有一種做法，都退回改寫；主持人自己加的不擋', () => {
  const [item] = computeDesk([ai('【待決 D1】單次請求能不能也在這頁產出？\n【主張 D1】不能' + WHY)]);
  assert.equal(item.status, 'unclear');
  assert.match(item.unclear, /「在哪裡」「現況」「查過」.*兩種做法/);
  assert.deepEqual(unclearFrom([ai('【待決 D1】要嗎？')], 'a').map((x) => x.id), ['D1']);
  const added = hostAction([], { act: 'add', text: '要不要做？' });
  assert.equal(computeDesk([{ id: 'h', from: '主持人', kind: 'system', time: 0, text: added.line, desk: added.desk }])[0].status, 'wait');
});

test('可以選 AI 列的另一種做法；做法被改寫過就不能選舊的', () => {
  const messages = [ai(full('日期要必填嗎？'))];
  const { line, desk } = hostAction(messages, { act: 'decide', id: 'D1', who: 'a', option: '不用必填' });
  assert.match(line, /不用必填（採用 @a 的另一種做法）/);
  const [item] = computeDesk([...messages, { id: 'x', from: '主持人', kind: 'system', time: 0, text: line, desk }]);
  assert.deepEqual([item.status, item.decision.text, item.decision.who], ['done', '不用必填', 'a']);
  assert.throws(() => hostAction(messages, { act: 'decide', id: 'D1', who: 'a', option: '別的' }), /已經被改寫/);
});

test('主持人反問不會變成定案：退回原作者回答，重寫後回到等你決定', async (t) => {
  const a = fakeProvider('a', [full('日期要必填嗎？').replaceAll(' D1', ''), '規格 1-1 的日期欄。\n' + full('新增頁的日期要不要一定要填？')]);
  const b = fakeProvider('b');
  const { meeting, dir } = openMeeting(t, [a, b]);
  for (const p of [a, b]) meeting.addParticipant({ dir: dir(p.id), name: p.id, engine: p.id });
  await meeting.send({ ...OPT, text: '@a 現況' });
  await meeting.ask('D1', {}, '? 這是在講哪個部分');
  assert.match(a.calls[1].prompt, /還沒決定 D1.*這是在講哪個部分.*不是答案/s);
  assert.equal(b.calls.length, 0);
  const [item] = meeting.snapshot().desk;
  assert.deepEqual([item.decision, item.status, item.question], [null, 'wait', '新增頁的日期要不要一定要填？']);
});

test('重寫時沒寫編號也算原本那一件，不會一直開新題、一直自動改寫', async (t) => {
  const again = (q) => full(q).replaceAll(' D1', '');
  const a = fakeProvider('a', [again('日期要必填嗎？'), '【待決】R7 要嗎？' + FACTS + '\n【主張 D1】必填' + WHY, '【待決】R8 要嗎？' + FACTS, '不該輪到']);
  const { meeting, dir } = openMeeting(t, [a]);
  meeting.addParticipant({ dir: dir('a'), name: 'a', engine: 'a' });
  await meeting.send({ ...OPT, text: '現況' });
  await meeting.ask('D1', {}, '看不懂');
  assert.equal(a.calls.length, 3);
  assert.deepEqual(meeting.snapshot().desk.map((x) => [x.id, x.status]), [['D1', 'unclear']]);
});

test('句子中間提到別題的標記，不會變成新的一件', () => {
  assert.equal(computeDesk([ai('先前每次重開【待決 D7】都產生新編號')]).length, 0);
  assert.equal(computeDesk([ai('- ' + full('日期要必填嗎？'))]).length, 1);
});
