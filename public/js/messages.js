let renderedCount = -1;

const START_CARD = `<div class="start-card">
  <h2>先拉一個專案進來</h2>
  <p>選一個最近用過的專案，它的 AI 就會入座，看著自己的程式碼回答你。</p>
  <button type="button" class="primary" data-start>選專案</button>
  <p class="start-next">入座後就能發問；想聽不同意見，再多拉幾個。</p></div>`;
const READY_CARD = `<div class="start-card ready">
  <h2>現在可以發問了</h2>
  <p>在下面輸入問題，全員都會回答；只想問一位，就先按他的名字。</p></div>`;

/**
 * 會議走到哪一步，決定畫面露出哪些東西：empty 還沒人入座、ready 有人但還沒開始談、talk 談過了
 * @returns {'empty'|'ready'|'talk'}
 */
function stageOf() {
  if (state.pair || state.desk?.length || state.messages.some((m) => m.kind === 'host' || m.kind === 'ai')) return 'talk';
  return state.participants.length ? 'ready' : 'empty';
}

function applyStage() {
  const before = document.body.dataset.stage;
  const real = stageOf();
  // 引導要指給使用者看的東西，平常可能還沒出現
  const stage = tourIndex >= 0 ? 'talk' : real;
  document.body.dataset.stage = stage;
  document.body.classList.toggle('pairing', Boolean(state.pair) && tourIndex < 0);
  if (stage !== 'talk' && !$('desk').hidden) showView('talk');
  const locked = !state.participants.length;
  $('textInput').disabled = locked;
  $('textInput').placeholder = locked ? '先按上面的「＋ 拉 AI 進來」，才能發問' : state.pair ? (state.running ? '有話要說就打在這裡，兩位都會看到' : '告訴他們要怎麼做，送出就會接著做') : '輸入問題。按上面的名字指定問誰，沒指定就全員回答（Ctrl+Enter 送出）';
  if (before === 'empty' && real === 'ready' && joining) $('textInput').focus();
}

/**
 * 只有最近一次停下來的那則能按；Pair 有自己的「繼續」
 * @param {object} m
 */
function canRaise(m) {
  return m.overLimit && !state.pair && state.messages.findLast((x) => x.overLimit || x.kind !== 'system') === m;
}

/**
 * @param {object} m
 */
function messageHtml(m) {
  if (m.kind === 'system') return `<div class="sys ${m.desk?.act === 'decide' ? 'ruling-note' : ''}" data-msg="${m.id}">${withCode(m.text)}${canRaise(m) ? '<button type="button" class="primary raise" data-raise>調高上限</button>' : ''}</div>`;
  const isHost = m.kind === 'host';
  const who = isHost ? (m.pasted ? '主持人（貼上別的 AI 寫的）' : '主持人') : m.from;
  return `<div class="msg ${m.kind}${m.pasted ? ' pasted' : ''}" data-msg="${m.id}"${isHost ? '' : ` data-from="${esc(m.from)}"`}>
    ${makeAvatar(who, isHost)}
    <div><div class="meta"><b>${esc(who)}</b>${timeOf(m.time)}</div>
    <div class="bubble">${flowHtml(m.flow)}${renderMarkdown(m.text)}${diffHtml(m.diff, m.id)}</div>${m.usage ? `<div class="usage" title="${esc(fmtUsageDetail(m.usage))}">${fmtUsage(m.usage)}</div>` : ''}</div></div>`;
}

/**
 * @param {string} [diff]
 * @param {string} id 哪一則發言的
 */
function diffHtml(diff, id) {
  if (!diff) return '';
  const tone = (l) => (/^(diff|index|---|\+\+\+|new file|deleted file|@@)/.test(l) ? 'at' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : '');
  const lines = diff.trimEnd().split('\n').map((l) => `<span class="${tone(l)}">${esc(l) || ' '}</span>`).join('');
  return `<details class="step-diff" data-keep="diff-${id}"><summary>看這一步改了哪幾行</summary><pre>${lines}</pre></details>`;
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const stage = stageOf();
  const html = (stage === 'empty' ? START_CARD : (state.pair ? pairTalkHtml(state.pair) : state.messages.map(messageHtml).join('')) + (stage === 'ready' ? READY_CARD : ''))
    + (state.status ? `<div class="typing">${esc(state.status)}<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span></div>` : '');
  if (!keepOpen(box, () => setHtml(box, html))) return;
  animateNew(box, 'data-msg');
  keepBeat(box);
  if (nearBottom || renderedCount !== state.messages.length) box.scrollTop = box.scrollHeight;
  renderedCount = state.messages.length;
  drawMermaid();
}

$('messages').addEventListener('click', (e) => {
  if (e.target.closest('[data-start]')) openJoin();
  if (!e.target.closest('[data-raise]')) return;
  raiseLimits();
  syncLimits();
  toast('已經再給一份額度，點名還沒講的人發問就會接著');
  $('textInput').focus();
});
