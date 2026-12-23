const DESK_GROUPS = [['wait', '等你決定'], ['argue', 'AI 還在回答或爭論'], ['unclear', '還沒寫清楚，等 AI 改寫'], ['idea', 'AI 提議（需求沒寫）'], ['done', '已定案']];
let deskPick = '';
let deskDrafts = {};
const LOOKS_LIKE_QUESTION = /[?？]|為何|為什麼|為甚麼|看不懂|聽不懂|什麼意思|甚麼意思|在講[什甚]麼|在哪裡?|嗎\s*$/;

/**
 * @param {string} s
 */
const withCode = (s) => esc(nameItems(s, itemNames())).replace(/`([^`]+)`/g, '<code>$1</code>');

/**
 * @param {object[]} items
 */
function deskListHtml(items) {
  if (!items.length) return '<p class="desk-hint">還沒有要決定的事。AI 討論時會自己提上來，你也可以在下面自己加。</p>';
  return DESK_GROUPS.map(([key, label]) => {
    const rows = items.filter((x) => x.status === key);
    if (!rows.length && key !== 'wait') return '';
    return `<h3 class="${key}">${label}　${rows.length}</h3>` + rows.map((x) => `<button class="desk-item" data-pick="${x.id}" aria-current="${x.id === deskPick}">${withCode(x.question)}${x.decision ? `<small>${withCode(x.decision.text)}</small>` : ''}</button>`).join('');
  }).join('');
}

/**
 * 欄位名稱和內容；沒寫的不佔位置
 * @param {string} label
 * @param {string} value
 */
const deskRow = (label, value) => (value ? `<dt>${label}</dt><dd>${withCode(value)}</dd>` : '');

/**
 * 依據要是主持人或規格的原文；只有程式碼位置的另外標出來
 * @param {string} evidence
 */
function sourceHtml(evidence) {
  if (/「[^」]{2,}」|『[^』]{2,}』/.test(evidence)) return deskRow('依據（你的原話或規格原文）', evidence);
  return '<dt>依據</dt><dd class="no-proof">沒有你的原話或規格原文，這只是 AI 的建議</dd>';
}

/**
 * 一位 AI 的建議，和他列的其他選項，一個選項一張卡
 * @param {object} x
 * @param {object} c
 */
function claimHtml(x, c) {
  const code = [c.code, /「/.test(c.evidence) || /^無/.test(c.evidence) ? '' : c.evidence].filter(Boolean).join('；');
  const card = (choice, option) => {
    const won = x.decision && x.decision.who === c.who && x.decision.text === choice.title;
    return `<section class="claim ${won ? 'won' : ''}">
    <div class="who">${makeAvatar(c.who)}<b>${option ? '另一種做法' : 'AI 建議'}</b>@${esc(c.who)}</div><h4>${withCode(choice.title || '（沒有寫做法）')}</h4>
    <dl>${deskRow('選了會', choice.result)}${deskRow('理由', choice.reason)}${deskRow('代價', choice.cost)}${option ? '' : sourceHtml(c.evidence)}</dl>
    ${!option && code ? `<details><summary>現在的程式怎麼寫（只是現況，不代表對）</summary><p>${withCode(code)}</p></details>` : ''}
    ${x.decision || x.unclear ? '' : c.unclear ? `<p class="no-proof">${option ? '' : `${esc(c.unclear)}。`}改寫後才能選。</p>` : `<button data-act="decide" data-who="${esc(c.who)}"${option ? ` data-option="${esc(choice.title)}"` : ''}>選這個</button>`}</section>`;
  };
  return card(c, false) + (c.options || []).map((o) => card(o, true)).join('');
}

/**
 * 按鈕按下去，提過做法的 AI 在戰績榜上會怎樣
 * @param {object} x
 */
function deskScoreNote(x) {
  if (x.decision) return `按了會回到「等你決定」，可以重選，不用額度。${x.decision.who ? `@${esc(x.decision.who)} 在戰績榜會被扣分。` : ''}`;
  if (!x.claims.length) return '';
  const several = x.claims.length > 1;
  return `${several ? '再討論一輪會用到額度。' : ''}按「照我寫的定案」${several ? '或「叫他們再討論一輪」' : ''}，提過做法的 AI 在戰績榜會被扣分；按「選這個」不會。`;
}

/**
 * @param {object[]} items
 */
function deskMainHtml(items) {
  const x = items.find((i) => i.id === deskPick);
  if (!x) return '<div class="empty">AI 把需要你決定的事提上來後，這裡會寫清楚是哪一頁、現在怎樣，並排每個選項。<br>你按「選這個」就定案，決議檔照你按的結果寫。</div>';
  const others = items.filter((i) => i.id !== x.id && !i.decision);
  const canArgue = state.participants.length && !state.running;
  // 還在跑舊版後端的會議沒有這個欄位，也還不會處理反問
  const canAsk = x.place !== undefined;
  const unclear = !x.decision && (x.unclear || x.claims.some((c) => c.unclear));
  return `<article class="case">
    ${x.decision ? '<div class="seal">主持人<br>核定</div>' : ''}
    <h2>${withCode(x.question)}</h2>
    <p class="why">${esc(x.from)} 提出${x.why ? `。${withCode(x.why)}` : ''}</p>
    <dl class="case-facts">${deskRow('在哪裡', x.place)}${deskRow('現在的狀況', x.now)}${deskRow('AI 查過哪裡', x.checked)}</dl>
    ${x.decision ? `<p class="ruling">決定：${withCode(x.decision.text)}</p>` : ''}
    ${unclear ? `<div class="unclear-note"><p>${x.unclear ? `這一題${withCode(x.unclear)}。` : '有人的做法寫得不清楚。'}改寫好才能選。改寫會用到額度；你已經知道要怎麼做，也可以直接在下面自己寫決定。</p><button data-act="rewrite" ${canArgue ? '' : 'disabled'}>叫他改寫</button></div>` : ''}
    ${x.claims.length ? `<div class="claims">${x.claims.map((c) => claimHtml(x, c)).join('')}</div>` : '<p class="desk-hint">還沒有人提出做法。</p>'}
    ${x.decision ? '<div class="case-acts"><button data-act="reopen">撤回決定，重新討論</button></div>' + `<p class="desk-hint">${deskScoreNote(x)}</p>` : `
    <form class="case-own"><input id="ownInput" aria-label="自己寫決定，或打你的疑問" placeholder="都不合適就自己寫決定；看不懂就打你的疑問" autocomplete="off"><button>照我寫的定案</button>
    ${canAsk ? `<button type="button" data-act="ask" ${canArgue ? '' : 'disabled'}>看不懂，問 AI</button>` : ''}</form>
    ${canAsk ? `<p class="desk-hint">「看不懂，問 AI」不會定案：AI 會回答你，再把這一題重寫一次，會用到額度。不打字直接按，就是整題看不懂。${canArgue ? '' : '（現在有 AI 在發言，或沒有 AI 在場，等一下才能按）'}</p>` : ''}
    <div class="case-acts">
      ${x.claims.length > 1 ? `<button data-act="argue" ${canArgue ? '' : 'disabled'} title="叫提過做法的人再討論一輪，會用到額度">意見不同，叫他們再討論一輪</button>` : ''}
      ${others.length ? `<details class="case-merge"><summary>這題跟別題重複了？</summary><label for="mergeSel">併到哪一題</label><select id="mergeSel"><option value="">選一題…</option>${others.map((o) => `<option value="${o.id}">${esc(o.question)}</option>`).join('')}</select></details>` : ''}
    </div>
    ${deskScoreNote(x) ? `<p class="desk-hint">${deskScoreNote(x)}</p>` : ''}`}
    <details class="case-history"><summary>討論經過（${x.log.length} 則）</summary>
    <ol class="case-log">${x.log.map((l) => `<li><button data-jump="${l.message}" title="看原文">${timeOf(l.time)} ${esc(l.from)}</button><span>${withCode(l.text)}</span></li>`).join('')}</ol></details></article>`;
}

/** 上次畫的是哪一題、定案了沒，用來分辨「剛剛定案」和「打開早就定案的」 */
let drawnCase = { id: '', decided: true };

/**
 * 剛定案的那一題把章蓋下去；章在最上面，先捲回去才看得到
 * @param {object[]} items
 */
function stampIfDecided(items) {
  const decided = Boolean(items.find((x) => x.id === deskPick)?.decision);
  const just = decided && !drawnCase.decided && drawnCase.id === deskPick;
  drawnCase = { id: deskPick, decided };
  if (!just) return;
  $('deskMain').scrollTop = 0;
  $('deskMain').querySelector('.case').classList.add('stamping');
}

/**
 * 內容沒變就不重畫，重畫時留住正在打的字
 */
function renderDeskView() {
  const items = state.desk || [];
  if (!items.some((x) => x.id === deskPick)) {
    deskPick = (items.find((x) => x.status === 'wait') || items.find((x) => !x.decision) || items[0])?.id || '';
  }
  $('deskCount').textContent = items.filter((x) => !x.decision).length || '';
  setHtml($('deskList'), deskListHtml(items));
  const typing = document.activeElement?.id === 'ownInput';
  if (!setHtml($('deskMain'), deskMainHtml(items))) return;
  stampIfDecided(items);
  const own = $('ownInput');
  if (!own) return;
  own.value = deskDrafts[deskPick] || '';
  if (typing) own.focus();
}

/**
 * @param {'talk'|'desk'} view
 */
function showView(view) {
  $('viewTalk').setAttribute('aria-selected', view === 'talk');
  $('viewDesk').setAttribute('aria-selected', view === 'desk');
  $('messages').hidden = view !== 'talk';
  $('desk').hidden = view !== 'desk';
  document.querySelector('.composer').hidden = view === 'desk';
  renderPair();
  if (view === 'talk') $('messages').scrollTop = $('messages').scrollHeight;
}

const deskAct = (body) => api('/api/desk', body).catch(showError);

$('viewTalk').addEventListener('click', () => showView('talk'));
$('viewDesk').addEventListener('click', () => showView('desk'));
$('messages').addEventListener('click', (e) => {
  const id = e.target.closest('[data-desk]')?.dataset.desk;
  if (!id) return;
  if (state.desk.some((x) => x.id === id)) deskPick = id;
  renderDeskView();
  showView('desk');
});
$('deskList').addEventListener('click', (e) => {
  const id = e.target.closest('[data-pick]')?.dataset.pick;
  if (!id) return;
  deskPick = id;
  renderDeskView();
  $('deskMain').scrollTop = 0;
});
$('deskAdd').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('deskNew').value.trim();
  if (!text) return;
  try {
    await api('/api/desk', { act: 'add', text });
    $('deskNew').value = '';
  } catch (err) { showError(err); }
});
$('deskMain').addEventListener('click', (e) => {
  const jump = e.target.closest('[data-jump]')?.dataset.jump;
  if (jump) {
    showView('talk');
    const target = document.querySelector(`[data-msg="${jump}"]`);
    // 收合的段落裡面還有收合的步驟，每一層都要打開才捲得到
    for (let d = target?.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
    target?.scrollIntoView({ block: 'center' });
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const { act, who, option } = btn.dataset;
  if (!['argue', 'rewrite', 'ask'].includes(act)) return deskAct({ act, id: deskPick, who, option });
  const id = deskPick;
  const text = act === 'ask' ? $('ownInput').value.trim() : '';
  flushSettings().then(() => api('/api/desk', { act, id, text, ...limitValues() })).then(() => {
    if (act === 'ask') delete deskDrafts[id];
    showView('talk');
  }).catch(showError);
});
$('deskMain').addEventListener('input', (e) => {
  if (e.target.id === 'ownInput') deskDrafts[deskPick] = e.target.value;
});
$('deskMain').addEventListener('change', async (e) => {
  if (e.target.id !== 'mergeSel' || !e.target.value) return;
  const from = deskPick;
  const into = e.target.value;
  const question = (id) => state.desk.find((x) => x.id === id)?.question || '';
  const yes = await askConfirm({
    tag: '併了就不能拆開', tone: 'danger', title: '把這兩件併成一件？', ok: '併過去',
    points: [{ label: '這一件', text: question(from) }, { label: '併到', text: question(into) }],
  });
  if (!yes) {
    if ($('mergeSel')) $('mergeSel').value = '';
    return;
  }
  deskPick = into;
  deskAct({ act: 'merge', id: from, into });
});
$('deskMain').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('ownInput').value.trim();
  if (!text) return;
  const id = deskPick;
  if (LOOKS_LIKE_QUESTION.test(text)) {
    const yes = await askConfirm({
      tag: '這句像在問問題', tone: 'danger', title: '真的要當成決定嗎？', ok: '當成決定',
      points: [{ label: '你寫的', text }, { label: '定案後', text: 'AI 會照這句去做，不會回答你。要它回答，請按取消，再按「看不懂，問 AI」。' }],
    });
    if (!yes) return;
  }
  deskAct({ act: 'decide', id, text });
});
