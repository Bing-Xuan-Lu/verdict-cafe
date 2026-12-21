const DESK_GROUPS = [['wait', '等你決定'], ['argue', '還在爭'], ['idea', 'AI 提議（需求沒寫）'], ['done', '已定案']];
let deskPick = '';
let deskDrafts = {};

/**
 * @param {string} s
 */
const withCode = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

/**
 * @param {object[]} items
 */
function deskListHtml(items) {
  if (!items.length) return '<p class="desk-hint">還沒有要決定的事。AI 討論時會自己提上來，你也可以在下面自己加。</p>';
  return DESK_GROUPS.map(([key, label]) => {
    const rows = items.filter((x) => x.status === key);
    if (!rows.length && key !== 'wait') return '';
    return `<h3 class="${key}">${label}　${rows.length}</h3>` + rows.map((x) => `<button class="desk-item" data-pick="${x.id}" aria-current="${x.id === deskPick}"><b>${x.id}</b> ${withCode(x.question)}${x.decision ? `<small>${withCode(x.decision.text)}</small>` : ''}</button>`).join('');
  }).join('');
}

/**
 * @param {object} x
 * @param {object} c
 */
function claimHtml(x, c) {
  const won = x.decision && x.decision.who === c.who;
  const noProof = /^無?$/.test(c.evidence);
  const row = (label, value) => (value ? `<dt>${label}</dt><dd>${withCode(value)}</dd>` : '');
  return `<section class="claim ${won ? 'won' : ''}">
    <div class="who">${makeAvatar(c.who)}@${esc(c.who)}</div><h4>${withCode(c.title)}</h4>
    <dl>${row('理由', c.reason)}<dt>證據</dt><dd class="${noProof ? 'no-proof' : ''}">${noProof ? '沒有附證據' : withCode(c.evidence)}</dd>${row('代價', c.cost)}</dl>
    ${x.decision ? '' : `<button data-act="decide" data-who="${esc(c.who)}">同意這個做法</button>`}</section>`;
}

/**
 * @param {object[]} items
 */
function deskMainHtml(items) {
  const x = items.find((i) => i.id === deskPick);
  if (!x) return '<div class="empty">AI 把需要你決定的事提上來後，這裡會並排各方的做法、理由和證據。<br>你按「同意這個做法」就定案，決議檔照你按的結果寫。</div>';
  const others = items.filter((i) => i.id !== x.id && !i.decision);
  const canArgue = state.participants.length && !state.running;
  return `<article class="case">
    ${x.decision ? '<div class="seal">主持人<br>核定</div>' : ''}
    <h2>${withCode(x.question)}</h2>
    <p class="why">${x.id}，${esc(x.from)}提出${x.why ? `。${withCode(x.why)}` : ''}</p>
    ${x.decision ? `<p class="ruling">決定：${withCode(x.decision.text)}</p>` : ''}
    ${x.claims.length ? `<div class="claims">${x.claims.map((c) => claimHtml(x, c)).join('')}</div>` : '<p class="desk-hint">還沒有人提出做法。</p>'}
    ${x.decision ? '<div class="case-acts"><button data-act="reopen">撤回決定，重新討論</button></div>' : `
    <form class="case-own"><input id="ownInput" aria-label="自己寫決定" placeholder="都不滿意？自己寫決定" autocomplete="off"><button>照我寫的定案</button></form>
    <div class="case-acts">
      <button data-act="argue" ${canArgue ? '' : 'disabled'} title="${canArgue ? '會叫 AI 發言，會用到額度' : '要有 AI 在場，而且現在沒有人在發言'}">${x.claims.length > 1 ? '叫他們再吵一輪' : '叫 AI 各提一個做法'}</button>
      ${others.length ? `<select id="mergeSel" aria-label="併到另一件"><option value="">跟另一件重複，併過去…</option>${others.map((o) => `<option value="${o.id}">${o.id} ${esc(o.question)}</option>`).join('')}</select>` : ''}
    </div>`}
    <h3>討論經過</h3>
    <ol class="case-log">${x.log.map((l) => `<li><button data-jump="${l.message}" title="看原文">${timeOf(l.time)} ${esc(l.from)}</button><span>${withCode(l.text)}</span></li>`).join('')}</ol></article>`;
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
    document.querySelector(`[data-msg="${jump}"]`)?.scrollIntoView({ block: 'center' });
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const { act, who } = btn.dataset;
  if (act !== 'argue') return deskAct({ act, id: deskPick, who });
  flushSettings().then(() => api('/api/desk', { act, id: deskPick })).then(() => showView('talk')).catch(showError);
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
    tag: '併了就不能拆開', tone: 'danger', title: `把 ${from} 併到 ${into}？`, ok: '併過去',
    points: [{ label: from, text: question(from) }, { label: `併到 ${into}`, text: question(into) }],
  });
  if (!yes) {
    if ($('mergeSel')) $('mergeSel').value = '';
    return;
  }
  deskPick = into;
  deskAct({ act: 'merge', id: from, into });
});
$('deskMain').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('ownInput').value.trim();
  if (text) deskAct({ act: 'decide', id: deskPick, text });
});
