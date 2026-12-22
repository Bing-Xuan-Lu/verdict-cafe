let historyDlg = null;
let historyItems = [];
let historyCache = new Map();
let historyMode = 'decisions';
let historyPick = '';
let finishedMeetings = [];
let replayIndex = 0;

/**
 * @param {number} ms
 */
function historyDate(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 建立歷史決議彈窗並掛到 body（不改 index.html）
 */
function ensureHistoryDialog() {
  if (historyDlg) return historyDlg;
  const dlg = document.createElement('dialog');
  dlg.id = 'historyDlg';
  dlg.className = 'box-dlg history-dlg';
  dlg.setAttribute('aria-labelledby', 'historyTitle');
  dlg.innerHTML = `
    <div class="history-head">
      <div>
        <h2 id="historyTitle">歷史決議與待辦</h2>
        <p class="history-sub">決議檔會一直留著，待辦請在檔案裡自行打勾；「開過的會議」可以逐則重看發言，保留 14 天。</p>
      </div>
      <div class="history-tabs" role="tablist" aria-label="檢視切換">
        <button type="button" role="tab" data-hmode="decisions" aria-selected="true">決議</button>
        <button type="button" role="tab" data-hmode="todos" aria-selected="false">還沒做的待辦<span id="historyTodoCount"></span></button>
        <button type="button" role="tab" data-hmode="finished" aria-selected="false">開過的會議</button>
      </div>
      <button type="button" class="history-close" data-hclose aria-label="關閉歷史決議">✕</button>
    </div>
    <div class="history-body">
      <div id="historyList" class="history-list" role="region" aria-label="決議清單"></div>
      <div id="historyMain" class="history-main" role="region" aria-label="決議內容" tabindex="0"></div>
    </div>`;
  document.body.append(dlg);

  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-hclose]')) {
      dlg.close();
      return;
    }
    const tab = e.target.closest('[data-hmode]');
    if (tab) {
      historyMode = tab.dataset.hmode;
      renderHistory();
      return;
    }
    const item = e.target.closest('[data-hid]');
    if (item) {
      selectHistory(item.dataset.hid).catch(showError);
      return;
    }
    const turn = e.target.closest('[data-hturn]');
    if (turn) {
      replayIndex = Number(turn.dataset.hturn);
      renderFinishedMeeting(historyPick);
      return;
    }
    if (e.target.closest('[data-hremove]')) {
      removeFinishedMeeting(historyPick).catch(showError);
      return;
    }
    const jump = e.target.closest('[data-hopen]');
    if (jump) {
      historyMode = 'decisions';
      historyPick = jump.dataset.hopen;
      renderHistory();
    }
  });

  historyDlg = dlg;
  return dlg;
}

/**
 * 依目前分頁篩出要顯示在左側的清單
 */
function visibleHistoryItems() {
  if (historyMode === 'finished') return finishedMeetings;
  return historyMode === 'todos' ? historyItems.filter((x) => x.openTodos > 0) : historyItems;
}

/**
 * @param {object} item
 */
function historyItemHtml(item) {
  const finished = historyMode === 'finished';
  const meta = (finished ? [historyDate(item.startedAt), `發言 ${item.turns} 次`] : [item.project, `@${item.name}`, historyDate(item.at)]).filter(Boolean).join('｜');
  const badge = finished ? (item.files.length ? '' : '<span class="history-badge">沒寫決議</span>') : item.openTodos > 0 ? `<span class="history-badge">待辦 ${item.openTodos}</span>` : '';
  return `<button type="button" class="history-item" data-hid="${esc(item.id)}" aria-current="${item.id === historyPick}">
    <span class="history-topic">${esc(item.topic || '（未設定議題）')}${badge}</span>
    <span class="history-meta">${esc(meta)}</span>
  </button>`;
}

/**
 * 畫出單份決議的右側內容
 * @param {object} doc
 */
function renderHistoryDoc(doc) {
  const main = historyDlg.querySelector('#historyMain');
  if (historyMode === 'todos') {
    const open = (doc.todos || []).filter((t) => !t.done);
    const done = (doc.todos || []).filter((t) => t.done);
    main.innerHTML = `<article class="history-doc">
      <div class="history-doc-head">
        <h3>${esc(doc.topic || '（未設定議題）')}</h3>
        <button type="button" data-hopen="${esc(doc.id)}">看完整決議</button>
      </div>
      <p class="history-path">${esc(doc.file)}</p>
      <p class="history-note">待辦僅供查看，不能在這裡打勾；完成後請直接改這份決議檔。</p>
      ${open.length
        ? `<ul class="history-todos">${open.map((t) => `<li><span class="todo-box" aria-hidden="true">☐</span><span>${esc(t.text)}</span></li>`).join('')}</ul>`
        : '<p class="history-empty">這份決議沒有未完成的待辦。</p>'}
      ${done.length
        ? `<details class="history-done"><summary>已完成的待辦（${done.length}）</summary><ul class="history-todos done">${done.map((t) => `<li><span class="todo-box" aria-hidden="true">☑</span><span>${esc(t.text)}</span></li>`).join('')}</ul></details>`
        : ''}
    </article>`;
    return;
  }
  main.innerHTML = `<article class="history-doc">
    <p class="history-path">${esc(doc.file)}</p>
    <div class="history-md">${renderMarkdown(doc.markdown, new Map())}</div>
  </article>`;
  if (typeof drawMermaid === 'function') drawMermaid();
}

/**
 * 依輪次排好的發言按鈕；主持人每問一次算一輪
 * @param {{from: string, kind: string}[]} messages
 */
function replayRoundsHtml(messages) {
  const rounds = [];
  messages.forEach((m, i) => {
    if (m.kind === 'host' || !rounds.length) rounds.push([]);
    rounds.at(-1).push(`<button type="button" data-hturn="${i}" aria-current="${i === replayIndex}">${esc(m.from)}</button>`);
  });
  return rounds.map((buttons, i) => `<div class="replay-round"><span>第 ${i + 1} 輪</span>${buttons.join('')}</div>`).join('');
}

/**
 * 目前選到的那一則發言，加上輪次清單與上一則／下一則
 * @param {{from: string, kind: string, text: string, time: number}[]} messages
 */
function replayHtml(messages) {
  const m = messages[replayIndex];
  if (!m) return '<p class="history-empty">這場沒有發言內容。</p>';
  const last = messages.length - 1;
  return `<div class="replay-rounds">${replayRoundsHtml(messages)}</div>
    <h4 class="replay-who">${esc(m.from)}<small>${historyDate(m.time)}</small></h4>
    <div class="history-md">${flowHtml(m.flow, collectNames(messages))}${renderMarkdown(m.text, collectNames(messages))}</div>
    <nav class="replay-nav" aria-label="切換發言">
      <button type="button" data-hturn="${replayIndex - 1}" ${replayIndex <= 0 ? 'disabled' : ''}>上一則</button>
      <span>第 ${replayIndex + 1} 則，共 ${messages.length} 則</span>
      <button type="button" data-hturn="${replayIndex + 1}" ${replayIndex >= last ? 'disabled' : ''}>下一則</button>
    </nav>`;
}

/**
 * 畫出一場已結束會議的資料與發言
 * @param {string} id
 */
function renderFinishedMeeting(id) {
  const item = finishedMeetings.find((x) => x.id === id);
  const main = historyDlg.querySelector('#historyMain');
  main.innerHTML = `<article class="history-doc">
    <div class="history-doc-head">
      <h3>${esc(item.topic || '（未設定議題）')}</h3>
      <button type="button" class="history-remove" data-hremove>刪除這場會議</button>
    </div>
    <p class="history-note">${historyDate(item.startedAt)} ～ ${historyDate(item.endedAt)}｜${esc(item.participants.map((p) => `@${p.name}`).join('、'))}｜${item.files.length ? `有 ${item.files.length} 份決議檔` : `沒寫決議（${esc(item.how)}）`}</p>
    ${item.replay ? replayHtml(historyCache.get(id).messages) : '<p class="history-empty">這場沒有存下發言，不能重看。</p>'}
  </article>`;
  for (const tag of main.querySelectorAll('.desk-tag')) tag.disabled = true;
  main.scrollTop = 0;
  drawMermaid();
}

/**
 * 確認後刪掉一場已結束的會議
 * @param {string} id
 */
async function removeFinishedMeeting(id) {
  const item = finishedMeetings.find((x) => x.id === id);
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: '刪除這場會議？', ok: '刪除會議',
    points: [
      { label: '議題', text: item.topic || '（未設定議題）' },
      { label: '會消失', tone: 'lose', text: `整場發言、會議紀錄、戰績榜上這一場的成績${item.files.length ? `，還有 ${item.files.length} 份決議檔和裡面的待辦` : ''}。` },
    ],
  });
  if (!yes) return;
  await api('/api/finished/remove', { startedAt: item.startedAt });
  toast('這場會議已刪除');
  await loadHistory();
}

/**
 * @param {string} id
 */
async function selectHistory(id) {
  if (historyPick !== id) replayIndex = 0;
  historyPick = id;
  renderHistoryList();
  if (historyMode === 'finished') {
    const item = finishedMeetings.find((x) => x.id === id);
    if (item.replay && !historyCache.has(id)) {
      historyDlg.querySelector('#historyMain').innerHTML = '<p class="history-empty">讀取發言中…</p>';
      historyCache.set(id, await api(`/api/finished/replay?t=${id}`));
    }
    if (historyPick === id) renderFinishedMeeting(id);
    return;
  }
  const main = historyDlg.querySelector('#historyMain');
  if (historyCache.has(id)) {
    renderHistoryDoc(historyCache.get(id));
    return;
  }
  main.innerHTML = '<p class="history-empty">讀取決議中…</p>';
  try {
    const doc = await api('/api/meetings/read', { id });
    historyCache.set(id, doc);
    if (historyPick === id) renderHistoryDoc(doc);
  } catch (e) {
    if (historyPick === id) main.innerHTML = '<p class="history-empty">讀取這份決議失敗，請稍後再試。</p>';
    throw e;
  }
}

function renderHistoryList() {
  const list = visibleHistoryItems();
  const box = historyDlg.querySelector('#historyList');
  if (!list.length) {
    box.innerHTML = '<p class="history-empty">目前沒有未完成的待辦。</p>';
    return;
  }
  box.innerHTML = list.map(historyItemHtml).join('');
}

function renderHistory() {
  const dlg = ensureHistoryDialog();
  const totalOpen = historyItems.reduce((n, x) => n + (x.openTodos || 0), 0);
  dlg.querySelector('#historyTodoCount').textContent = totalOpen ? ` ${totalOpen}` : '';
  for (const tab of dlg.querySelectorAll('[data-hmode]')) {
    tab.setAttribute('aria-selected', String(tab.dataset.hmode === historyMode));
  }
  const main = dlg.querySelector('#historyMain');
  if (historyMode === 'finished' && !finishedMeetings.length) {
    dlg.querySelector('#historyList').innerHTML = '';
    main.innerHTML = '<p class="history-empty">最近 14 天沒有結束的會議。</p>';
    return;
  }
  if (historyMode !== 'finished' && !historyItems.length) {
    dlg.querySelector('#historyList').innerHTML = '';
    main.innerHTML = '<p class="history-empty">還沒有決議檔，按『結束會議』後會出現在這裡</p>';
    return;
  }
  const list = visibleHistoryItems();
  renderHistoryList();
  if (!list.length) {
    main.innerHTML = '<p class="history-empty">所有決議檔的待辦都完成了。</p>';
    return;
  }
  if (!list.some((x) => x.id === historyPick)) historyPick = list[0].id;
  selectHistory(historyPick).catch(showError);
}

/**
 * 打開歷史決議與待辦視窗
 */
async function openHistory() {
  const dlg = ensureHistoryDialog();
  if (!dlg.open) dlg.showModal();
  await loadHistory();
}

/**
 * 重新讀取決議檔與已結束的會議，再畫出目前的分頁
 */
async function loadHistory() {
  const dlg = historyDlg;
  historyCache.clear();
  dlg.querySelector('#historyList').innerHTML = '';
  dlg.querySelector('#historyMain').innerHTML = '<p class="history-empty">載入歷史決議中…</p>';
  try {
    const [decisions, finished] = await Promise.all([api('/api/meetings'), api('/api/finished')]);
    historyItems = decisions;
    finishedMeetings = finished.map((x) => ({ ...x, id: String(x.startedAt) }));
    renderHistory();
  } catch (e) {
    dlg.querySelector('#historyMain').innerHTML = '<p class="history-empty">讀取失敗，請稍後再試。</p>';
    showError(e);
  }
}

$('historyBtn')?.addEventListener('click', () => {
  $('manageMenu')?.hidePopover?.();
  openHistory();
});
