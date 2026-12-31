const pairSend = (body) => api('/api/pair', { ...body, ...limitValues() });
const pairWho = (name) => (name ? `@${name}` : '你');

/**
 * @param {object} pair
 */
function pairStepName(pair) {
  return pair.step ? `Pair 第 ${pair.step.n} 步` : 'Pair';
}

/**
 * Pair 停著的時候，一句話講清楚在等誰、要做什麼
 * @param {object} pair
 */
function pairStatus(pair) {
  if (pair.paused) return pair.paused;
  if (pair.phase === 'agree') return '等你決定可以改哪些檔';
  if (pair.phase === 'host') return `${pairStepName(pair)}，輪到你改檔。改好存檔後按「我改好了」`;
  if (pair.phase === 'finished' && pair.tests.length) return pair.tests.every((x) => x.result === 'pass') ? '驗收表每一條都測過了，結果看卡片。沒問題就按「結束 Pair」；還要改就直接打字' : '測完了，還有不通過或沒驗的，看卡片。還要改就直接打字，或按「結束 Pair」';
  if (pair.phase === 'finished') return 'AI 說目標達成了。請你跑測試，沒問題就按「結束 Pair」；還要改就直接打字';
  return '準備中';
}

/**
 * @param {object} pair
 */
function pairScopeHtml(pair) {
  const why = pair.proposal.filter((x) => x.why).map((x) => `<li><code>${esc(x.path)}</code> ${esc(x.why)}</li>`).join('');
  const names = pair.proposal.filter((x) => x.nameNote).map((x) => `<li><code>${esc(x.path)}</code> ${esc(x.nameNote)}</li>`).join('');
  return `<h2>這次可以改哪些檔？</h2>
    ${names ? `<p><strong>這幾支新檔的名字請你看一下，不對就在下面的清單改：</strong></p><ul>${names}</ul>` : ''}
    <p>一行一個檔案或資料夾，可以自己增減；同一行寫好幾個要用頓號或逗號隔開，檔名有空白就用引號包起來。範圍外的檔要改時會再問你；密碼檔和 .git 一律不能改。</p>
    <textarea id="pairScope" rows="${Math.min(8, Math.max(3, pair.proposal.length + 1))}" aria-label="可以改的檔案或資料夾" spellcheck="false">${esc(pair.proposal.map((x) => x.path).join('\n'))}</textarea>
    ${why ? `<details><summary>AI 為什麼列這些</summary><ul>${why}</ul></details>` : ''}`;
}

/**
 * @param {object} step
 */
const pairStepTitle = (step) => step.name || step.task.split('\n')[0];

/**
 * 正在做的這一步，現在輪到誰
 * @param {object} pair
 */
function pairTurn({ step, phase }) {
  const driver = pairWho(step.driver);
  const navigator = pairWho(step.navigator);
  if (phase === 'review') return `${driver} 改好了，${navigator} 檢查`;
  return `${driver} ${step.rejects ? '照意見重改' : '改檔'}，${navigator} 等著檢查`;
}

/**
 * 並排圖在會議室網頁上的位置
 * @param {string} file
 */
const lookUrl = (file) => `/api/look?file=${encodeURIComponent(file.split(/[\\/]/).at(-1))}`;

/**
 * 要看哪一頁、看哪張圖、按了可以會怎樣
 * @param {object} look
 */
function lookBodyHtml(look) {
  const compared = look.pictures.length > 0;
  const alt = compared ? '左邊是現在的網站，右邊是你給的原稿' : '網站現在的樣子';
  const shown = compared ? look.pictures : [look.shot].filter(Boolean);
  const pictures = shown.map((x) => `<a href="${lookUrl(x)}" target="_blank"><img src="${lookUrl(x)}" alt="${alt}"></a>`).join('');
  const about = compared ? '左邊是現在的網站，右邊是你給的原稿，點圖可以放大。' : shown.length ? '這頁沒有原稿可以比，圖是網站現在的樣子，點圖可以放大。' : '這次沒有圖，請直接打開來看。';
  const alone = look.bases.includes('沒有原稿');
  return `<div class="look-body">${pictures}<div>
    <h2>${look.words ? `你說${esc(look.name)}不對，等 AI 改好再看` : `${esc(look.name)}做好了，請你看`}</h2>
    ${look.goal ? `<p>這次做的：${withCode(look.goal)}</p>` : ''}
    ${look.url ? `<p>打開來看：<a href="${esc(look.url)}" target="_blank" rel="noopener">${esc(look.url)}</a></p>` : look.files?.length ? `<p>改到的檔：${esc(look.files.join('、'))}</p>` : ''}
    <p>${about}${alone ? '你說可以只算這一頁；還沒說以前，AI 不能做別的畫面。' : '你說可以，AI 才會做同一組的其他頁。'}</p>
    ${look.words ? `<p>你說的：${esc(look.words)}</p>` : ''}
    <label for="lookWords">哪裡不對</label><textarea id="lookWords" rows="2" placeholder="例如：選單應該在左邊"></textarea>
    <div class="look-acts"><button type="button" class="primary" data-look="ok">${alone ? '這頁可以' : '可以，做其他頁'}</button><button type="button" data-look="no">不對，照我寫的改</button><span class="look-busy" hidden>AI 正在發言，講完就能按</span></div></div></div>`;
}

/** 有一頁做好時請使用者看；之前的會議留下的收成一行，不跟現在的會議搶位置 */
function renderLook() {
  const { look } = state;
  const card = $('lookCard');
  card.hidden = !look;
  if (!look) return;
  const body = lookBodyHtml(look);
  keepOpen(card, () => setHtml(card, look.earlier
    ? `<details data-keep="look"><summary>之前的會議做好的${esc(look.name)}，你還沒說可不可以。跟這場會議無關，點開來看</summary>${body}</details>`
    : body));
  for (const button of card.querySelectorAll('[data-look]')) button.disabled = state.running;
  card.querySelector('.look-busy').hidden = !state.running;
}

/**
 * 驗收表：每一條測了沒、實際看到什麼
 * @param {object} pair
 */
function pairTestsHtml({ tests, tester }) {
  if (!tests.length) return '';
  const names = { pass: '通過', fail: '不通過', none: '沒驗' };
  const count = (result) => tests.filter((x) => x.result === result).length;
  return `<details class="pair-tests" data-keep="tests"><summary>怎樣算過關${tester ? `（@${esc(tester)} 測）` : ''}：通過 ${count('pass')}、不通過 ${count('fail')}、沒驗 ${count('none')}</summary>
    <ul>${tests.map((x) => `<li class="${x.result}"><b>${names[x.result]}</b> ${esc(x.kind)}：${withCode(x.act)}<br>應該看到：${withCode(x.expect)}${x.saw ? `<br>結果：${withCode(x.saw)}` : ''}${x.compare ? `<br><a href="${lookUrl(x.compare)}" target="_blank">看並排圖</a>` : ''}</li>`).join('')}</ul></details>`;
}

/**
 * @param {object} step
 */
function pairFilesHtml(step) {
  if (!step.names.length) return '';
  return `<button type="button" class="pair-files" data-files="${step.n}" title="${esc(step.names.join('\n'))}">改了 ${step.names.length} 個檔</button>`;
}

/**
 * 步驟清單：做完的、正在做的、還沒做的
 * @param {object} pair
 */
function pairPlanHtml(pair) {
  const { step, steps, plan } = pair;
  const total = steps.length + (step ? 1 : 0) + plan.length;
  if (!total) return '';
  const rejects = [...steps, step].reduce((sum, s) => sum + (s?.rejects || 0), 0);
  const row = (kind, mark, html) => `<li class="${kind}"><b aria-hidden="true">${mark}</b><div>${html}</div></li>`;
  const past = steps.map((s) => row('done', s.result === 'skip' ? '–' : '✓', `<span>${withCode(pairStepTitle(s))}${s.result === 'skip' ? '（跳過）' : ''}</span>${pairFilesHtml(s)}`));
  const now = step ? [row('now', '▶', `<strong>${withCode(pairStepTitle(step))}</strong><p>${esc(pairTurn(pair))}</p>
    ${step.rejects ? `<p class="pair-back">被退回 ${step.rejects} 次</p>` : ''}${pairFilesHtml(step)}
    ${step.done ? `<details data-keep="done"><summary>怎樣算做完</summary><p>${withCode(step.done)}</p></details>` : ''}`)] : [];
  return `<div class="pair-count"><span>做完 ${steps.length} 步，共 ${total} 步</span><span>${rejects ? `退回 ${rejects} 次` : steps.length ? '沒有退回' : ''}</span></div>
    <div class="pair-bar"><i style="width:${Math.round((steps.length / total) * 100)}%"></i></div>
    <ol class="pair-plan">${[...past, ...now, ...plan.map((x) => row('wait', '○', withCode(x)))].join('')}</ol>
    <button type="button" class="pair-more" data-all>看全部步驟</button>`;
}

const messageIndex = (id) => (id ? state.messages.findIndex((m) => m.id === id) : -1);
const messagesHtml = (from, to) => state.messages.slice(from, to).map(messageHtml).join('');

/**
 * @param {{key: string, mark: string, title: string, note: string, body: string, extra?: string, kind?: string}} opt title、extra、body 是 HTML
 */
const foldHtml = ({ key, mark, title, note, body, extra = '', kind = '' }) => `<details class="step-fold${kind}" data-keep="${key}"><summary><b aria-hidden="true">${mark}</b><span>${title}${extra}</span><small>${note}</small></summary><div>${body}</div></details>`;

/**
 * 一段 Pair 的對話：做完的步驟各收成一行，只攤開正在做的這一步
 * @param {{since: string, steps: object[], step?: object}} pair
 * @param {number} end 這一段到第幾則為止
 * @param {string} [prefix] 收合紀錄的前綴，每一段的步驟編號都從 1 開始，不加會互相蓋到
 */
function pairTalkHtml(pair, end, prefix = '') {
  const after = (id) => messageIndex(id) + 1;
  const start = Math.max(0, messageIndex(pair.since));
  const marks = [...pair.steps, pair.step].filter((s) => s && after(s.from));
  if (!marks.length) return messagesHtml(start, end);
  const folds = [foldHtml({ key: `${prefix}before`, mark: '✓', title: '開始前', note: '找出要改的檔、分成幾步', body: messagesHtml(start, after(marks[0].from)) })];
  let rest = '';
  marks.forEach((s, i) => {
    const from = after(s.from);
    if (s === pair.step) {
      rest = `<div class="step-now" data-step="${s.n}"><h2>第 ${s.n} 步　${withCode(pairStepTitle(s))}</h2>${s.name ? `<p>${withCode(s.task)}</p>` : ''}</div>${messagesHtml(from, end)}`;
      return;
    }
    const to = marks[i + 1] ? after(marks[i + 1].from) : after(s.to) || end;
    const ending = { skip: '跳過', open: '沒做完' }[s.result] || (s.rejects ? `退回 ${s.rejects} 次` : '');
    const note = [s.names.length ? `改了 ${s.names.length} 個檔` : '沒有改檔', ending].filter(Boolean).join('，');
    folds.push(foldHtml({ key: `${prefix}step-${s.n}`, mark: s.result === 'pass' ? '✓' : '–', title: `第 ${s.n} 步　${withCode(pairStepTitle(s))}`, note, body: messagesHtml(from, to) }));
    if (i === marks.length - 1) rest = messagesHtml(to, end);
  });
  return `<div class="step-folds">${folds.join('')}</div>${rest}`;
}

/**
 * 現場對話：結束的每一段 Pair 收成一行，附上摘要，點開才看每一步
 */
function talkHtml() {
  const { pair, messages } = state;
  const parts = [];
  let at = 0;
  (state.segments || []).forEach((seg, i) => {
    const start = messageIndex(seg.since);
    const end = messageIndex(seg.to) + 1;
    if (start < at || !end) return;
    const files = new Set(seg.steps.flatMap((s) => s.names)).size;
    parts.push(messagesHtml(at, start), foldHtml({
      key: `seg-${i + 1}`, kind: ' segment', mark: seg.steps.every((s) => s.result !== 'open') ? '✓' : '–',
      title: `<strong>第 ${i + 1} 段　${withCode(seg.goal.split('\n')[0])}</strong>`, extra: seg.summary ? `<em>${withCode(seg.summary)}</em>` : '',
      note: `${seg.steps.length} 步，${files ? `改 ${files} 個檔` : '沒有改檔'}`, body: pairTalkHtml(seg, end, `seg-${i + 1}-`),
    }));
    at = end;
  });
  const begin = pair ? Math.max(at, messageIndex(pair.since)) : messages.length;
  parts.push(messagesHtml(at, begin), pair ? pairTalkHtml(pair, messages.length) : '');
  return parts.join('');
}

/**
 * 重畫後把使用者打開的段落再打開，AI 每講一句都會重畫
 * @param {HTMLElement} box
 * @param {() => boolean} draw
 */
function keepOpen(box, draw) {
  const open = [...box.querySelectorAll('details[data-keep][open]')].map((d) => d.dataset.keep);
  const changed = draw();
  if (changed) for (const d of box.querySelectorAll('details[data-keep]')) d.open = open.includes(d.dataset.keep);
  return changed;
}

/**
 * 打開某一步的對話，直接看改了哪幾行
 * @param {number} n
 */
function showStepFiles(n) {
  const fold = $('messages').querySelector(`[data-keep="step-${n}"]`);
  if (fold) fold.open = true;
  const now = $('messages').querySelector('.step-now');
  const inside = fold ? [...fold.querySelectorAll('.step-diff')] : [...$('messages').querySelectorAll('.step-diff')].filter((d) => now?.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING);
  for (const d of inside) d.open = true;
  (inside[0] || fold || now)?.scrollIntoView({ block: 'start' });
}

/**
 * @param {object} pair
 */
function pairActsHtml(pair) {
  const off = state.running ? ' disabled title="AI 正在發言，要先按停止"' : '';
  const waiting = state.pending?.length;
  const button = (act, text, primary) => `<button type="button" data-pair="${act}"${primary ? ' class="primary"' : ''}${off}>${text}</button>`;
  return [
    pair.phase === 'agree' ? button('agree', '同意，開始', true) : '',
    pair.paused && !waiting ? button('continue', overMeeting() ? '再給一份額度，繼續' : '繼續', true) : '',
    pair.phase === 'host' && !pair.paused ? button('handOver', '我改好了', true) : '',
    pair.undo ? button('undo', `還原第 ${pair.undo} 步`) : '',
    pair.step ? button('skip', '跳過這一步') : '',
    pair.tester && pair.phase === 'finished' ? button('test', '重新測試') : '',
    button('finish', pair.phase === 'agree' ? '取消' : '結束 Pair', pair.phase === 'finished'),
  ].join('');
}

/**
 * 每顆會動到檔案的按鈕，按了檔案會怎樣
 * @param {object} pair
 */
function pairNotesHtml(pair) {
  const rows = [
    pair.undo ? [`還原第 ${pair.undo} 步`, 'AI 在這一步改的檔案回到改之前，再停下來等你說要怎麼改。'] : null,
    pair.step ? ['跳過這一步', '改到一半的檔案會留著，直接做下一步。'] : null,
    pair.phase === 'agree' ? ['取消', '不會改任何檔案。'] : ['結束 Pair', '改過的檔案都留著，之後不能再用「還原」。'],
  ].filter(Boolean);
  return `<ul class="pair-notes">${rows.map(([name, text]) => `<li><b>${name}</b>：${text}</li>`).join('')}</ul>`;
}

let pairDone = { id: '', count: 0, at: 0, was: 0 };

/**
 * 剛通過一步時播一次打勾；動畫還沒播完又重畫，就從頭補播
 * @param {object} pair
 */
function celebrateStep(pair) {
  const count = pair.steps.length;
  const total = Math.max(1, count + (pair.step ? 1 : 0) + pair.plan.length);
  if (pairDone.id === pair.since && count > pairDone.count) pairDone = { ...pairDone, count, at: Date.now(), was: Math.round((pairDone.count / total) * 100) };
  else if (pairDone.id !== pair.since || count < pairDone.count) pairDone = { id: pair.since, count, at: 0, was: 0 };
  if (Date.now() - pairDone.at > 900) return;
  const bar = $('pairCard').querySelector('.pair-bar');
  bar?.style.setProperty('--was', `${pairDone.was}%`);
  bar?.classList.add('grow');
  [...$('pairCard').querySelectorAll('.pair-plan .done')].at(-1)?.classList.add('just-done');
}

function renderPair() {
  const { pair } = state;
  const card = $('pairCard');
  $('pairBtn').hidden = tourIndex < 0 && (Boolean(pair) || !state.participants.length);
  $('pairBtn').disabled = state.running;
  $('pairTip').hidden = $('pairBtn').hidden;
  card.hidden = !pair || $('messages').hidden;
  if (!pair) return;
  const stage = { agree: '', finished: '做完了', scope: '正在找要改哪些檔', test: '正在開頁面測' }[pair.phase] ?? (pair.step ? '' : '正在想下一步');
  keepOpen(card, () => setHtml(card, `<div class="pair-main"><details class="pair-goal" data-keep="goal"><summary>${esc(pair.goal)}</summary></details>
    ${pair.phase === 'agree' ? pairScopeHtml(pair) : ''}${stage ? `<p class="pair-stage">${stage}</p>` : ''}
    ${pair.paused ? `<p class="pair-paused">${esc(pair.paused)}</p>` : ''}${pairPlanHtml(pair)}${pairTestsHtml(pair)}
    ${state.handover ? `<details class="pair-handover" data-keep="handover"><summary>交接單（${esc(state.handover.by)} 寫的，${timeOf(state.handover.time)}）</summary><p>${esc(state.handover.text)}</p></details>` : ''}</div>
    <div class="pair-acts">${pairActsHtml(pair)}${pairNotesHtml(pair)}</div>`)) && celebrateStep(pair);
}

/**
 * 這個模型以前改檔改得怎樣，給使用者挑 Driver 時參考
 * @param {object} p
 * @param {object[]} stats
 */
function pairRecord(p, stats) {
  const own = stats.find((x) => x.engine === p.engine && x.asked === p.model);
  if (!own) return '還沒有改檔紀錄';
  return `改過 ${own.steps} 步，被退回 ${own.rejects} 次，平均每步 ${fmtTokens(Math.round(own.tokens / own.steps))} token`;
}

/**
 * 先挑同一個專案、不同家 AI 的兩位，比較容易看出對方漏掉的地方
 */
async function openPair() {
  const stats = await api('/api/pair/stats');
  const people = state.participants;
  const same = (a, b) => a !== b && a.dir.toLowerCase() === b.dir.toLowerCase();
  const pairs = people.flatMap((a) => people.filter((b) => same(a, b)).map((b) => [a, b]));
  const [driver, navigator] = pairs.find(([a, b]) => a.engine !== b.engine) || pairs[0] || [null, people[0]];
  const option = (p, more = '') => `<option value="${esc(p.name)}">@${esc(p.name)}（${esc(engineLabel(p.engine))}）${more}</option>`;
  $('pairDriver').innerHTML = `${people.map((p) => option(p)).join('')}<option value="">我自己改</option>`;
  $('pairNavigator').innerHTML = people.map((p) => option(p)).join('');
  $('pairStats').innerHTML = people.map((p) => {
    const version = stats.find((x) => x.engine === p.engine && x.asked === p.model)?.model || p.modelLabel;
    return `<li>@${esc(p.name)}（${esc(engineLabel(p.engine))}，${esc(version)}）：${esc(pairRecord(p, stats))}</li>`;
  }).join('');
  $('pairDriver').value = driver?.name || '';
  $('pairNavigator').value = navigator.name;
  if (!$('pairGoal').value) $('pairGoal').value = state.topic;
  notePairWho();
  $('pairDlg').showModal();
}

/** 選好的兩位能不能 Pair，不能就先講，不等送出才報錯 */
function notePairWho() {
  const find = (id) => state.participants.find((p) => p.name === $(id).value);
  const driver = find('pairDriver');
  const navigator = find('pairNavigator');
  const wrong = driver && driver === navigator ? '兩邊要選不同人。'
    : driver && driver.dir.toLowerCase() !== navigator.dir.toLowerCase() ? '這兩位在不同的專案，不能 Pair。先把另一位也拉進同一個專案。' : '';
  $('pairSwapRow').hidden = !driver;
  $('pairSwapNote').hidden = !driver;
  $('pairWho').classList.toggle('warn', Boolean(wrong));
  $('pairWho').textContent = wrong || (!driver ? '你在自己的編輯器改檔，AI 說下一步，改好再幫你看。'
    : driver.engine === navigator.engine ? '這兩位是同一家 AI，看法容易一樣；換成不同家比較容易抓到錯。' : '');
  $('pairForm').querySelector('.primary').disabled = Boolean(wrong);
}

$('lookCard').addEventListener('click', (e) => {
  const answer = e.target.closest('[data-look]')?.dataset.look;
  if (answer) api('/api/pair', { act: 'look', by: 'user', ok: answer === 'ok', words: $('lookWords').value }).catch(showError);
});
$('pairBtn').addEventListener('click', () => openPair().catch(showError));
$('pairDriver').addEventListener('change', notePairWho);
$('pairNavigator').addEventListener('change', notePairWho);
$('pairForm').querySelector('[data-close]').addEventListener('click', () => $('pairDlg').close());
$('pairForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await flushSettings();
    await pairSend({ act: 'start', by: 'user', goal: $('pairGoal').value, driver: $('pairDriver').value, navigator: $('pairNavigator').value, swap: $('pairSwap').checked });
    $('pairDlg').close();
    $('pairGoal').value = '';
    showView('talk');
  } catch (err) { showError(err); }
});
$('pairCard').addEventListener('click', async (e) => {
  const files = e.target.closest('[data-files]')?.dataset.files;
  if (files) showStepFiles(Number(files));
  if (e.target.closest('[data-all]')) $('pairCard').classList.toggle('all');
  const act = e.target.closest('[data-pair]')?.dataset.pair;
  if (!act) return;
  const scope = act === 'agree' ? $('pairScope').value.split('\n') : undefined;
  try {
    if (act === 'continue' && overMeeting()) raiseLimits();
    await pairSend({ act, scope, by: 'user' });
    pickedLimits = null;
  } catch (err) { showError(err); }
});
