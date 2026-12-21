let historyDlg = null;
let historyItems = [];
let historyCache = new Map();
let historyMode = 'decisions';
let historyPick = '';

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
        <p class="history-sub">這裡顯示存在會議室 data/meetings/ 的決議檔；待辦僅供查看，請在檔案裡自行打勾維護。</p>
      </div>
      <div class="history-tabs" role="tablist" aria-label="檢視切換">
        <button type="button" role="tab" data-hmode="decisions" aria-selected="true">決議</button>
        <button type="button" role="tab" data-hmode="todos" aria-selected="false">還沒做的待辦<span id="historyTodoCount"></span></button>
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
  return historyMode === 'todos' ? historyItems.filter((x) => x.openTodos > 0) : historyItems;
}

/**
 * @param {object} item
 */
function historyItemHtml(item) {
  const meta = [item.project, `@${item.name}`, historyDate(item.at)].filter(Boolean).join('｜');
  const badge = item.openTodos > 0 ? `<span class="history-badge">待辦 ${item.openTodos}</span>` : '';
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
    <div class="history-md">${renderMarkdown(doc.markdown)}</div>
  </article>`;
  if (typeof drawMermaid === 'function') drawMermaid();
}

/**
 * @param {string} id
 */
async function selectHistory(id) {
  historyPick = id;
  renderHistoryList();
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
  if (!historyItems.length) {
    box.innerHTML = '';
    return;
  }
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
  if (!historyItems.length) {
    dlg.querySelector('#historyList').innerHTML = '';
    main.innerHTML = '<p class="history-empty">還沒有決議檔，按『結束會議並寫入決議』後會出現在這裡</p>';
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
  historyCache.clear();
  if (!dlg.open) dlg.showModal();
  dlg.querySelector('#historyList').innerHTML = '';
  dlg.querySelector('#historyMain').innerHTML = '<p class="history-empty">載入歷史決議中…</p>';
  try {
    historyItems = await api('/api/meetings');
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
