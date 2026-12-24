/**
 * 畫「允許讀取的資料夾」：這場會議開放的可以收回，常駐白名單在使用者沒在編輯時才更新
 */
function renderAccess() {
  const acc = state.access || { base: [], granted: [] };
  const total = acc.base.length + acc.granted.length;
  $('accessCount').textContent = total ? `（${total}）` : '';
  const writable = acc.writable || [];
  $('accessBox')?.classList.toggle('keep-visible', total > 0 || writable.length > 0);
  const row = (d, tag) => `<div class="grant"><span title="${esc(d)}">${tag}${esc(d)}</span><button class="x" data-revoke="${esc(d)}" title="收回">✕</button></div>`;
  setHtml($('grantList'), acc.granted.length || writable.length
    ? '<div>已經開放：</div>' + acc.granted.map((d) => row(d, '讀｜')).join('') + writable.map((d) => row(d, '寫 md｜')).join('')
    : '<div>這場會議還沒開放其他資料夾。AI 只能把 .md 寫進會議室的 data/meetings/，要寫別的地方會先問你。</div>');
  const box = $('baseDirsInput');
  if (document.activeElement !== box && !box.dataset.dirty) box.value = acc.base.join('\n');
}

const OUTSIDE = '這個檔不在你同意的範圍裡。改了之後還能用「還原」退回去。';
const CHANGE_ASKS = {
  edit: { title: '改這個檔案', verb: '修改', note: OUTSIDE },
  create: { title: '新增這個檔案', verb: '新增', note: OUTSIDE },
  delete: { title: '刪掉這個檔案', verb: '刪除', note: '刪檔每次都會問你。刪了之後還能用「還原」救回來，Pair 結束就不行了。' },
};

const HOST_WILL = {
  read: '專案裡的資料夾它可以放行，其他的會在對話裡問你。',
  write: '要寫進專案的，它會先拒絕，請 AI 改寫到會議室的資料夾；你講過要寫進專案才放行。',
  change: '它不會自己放行，會在對話裡問你。',
  unattended: '這次說好放著跑，它會先拒絕，讓 AI 換個做法，結束時再告訴你。',
};

/**
 * 這個申請由誰處理、還剩多久、時間到會怎樣
 * @param {object} r
 * @returns {{left: number, text: string}} left 是剩下的毫秒數，0 代表沒有在倒數
 */
function permHandler(r) {
  if (r.askUser) return { left: 0, text: '這個要你決定，主持的 AI 不會代按。在這裡按，或在對話裡回答都可以。沒有時限，沒決定之前會停在這裡。' };
  if (!r.hostAt) return { left: 0, text: '等你按。沒有時限，不會自動放行，沒按之前會停在這裡。' };
  const left = Math.max(0, r.hostAt - Date.now());
  const will = HOST_WILL[r.kind] || (state.pair?.unattended ? HOST_WILL.unattended : HOST_WILL.change);
  if (left) return { left, text: `你可以現在按。時間到還沒按，換主持的 AI 來處理：${will}` };
  return { left, text: `時間到，換主持的 AI 處理：${will}你還是可以直接按。` };
}

/** 更新權限框上的倒數，每秒一次 */
function renderPermHandler() {
  const r = state.pending?.[0];
  if (!r) return;
  const { left, text } = permHandler(r);
  $('permClock').hidden = !left;
  $('permClock').textContent = left ? fmtClock(left + 999) : '';
  if ($('permWho').textContent !== text) $('permWho').textContent = text;
}

/**
 * 有 AI 申請讀寫時跳出權限框，一次處理一個
 */
function renderPermission() {
  const dlg = $('permDlg');
  const list = state.pending || [];
  const r = list[0];
  renderTitle();
  if (!r) {
    if (dlg.open) dlg.close();
    dlg.dataset.id = '';
    return;
  }
  renderPermHandler();
  if (dlg.open && dlg.dataset.id === r.id) return;
  dlg.dataset.id = r.id;
  const isWrite = r.kind === 'write';
  const change = CHANGE_ASKS[r.kind];
  $('permTitle').textContent = `@${r.name} 想${change ? change.title : isWrite ? `${r.exists ? '覆寫' : '新增'}這個檔案` : '讀取這個資料夾'}：`;
  $('permPath').textContent = r.path;
  $('permContent').hidden = !r.content;
  $('permContent').textContent = r.content || '';
  $('permSession').hidden = r.kind === 'delete';
  $('permSession').textContent = change ? '允許，這次 Pair 改這個檔都不再問' : isWrite ? '允許，這場會議寫到這個資料夾都不再問' : '允許，這場會議都不再問';
  $('permMore').textContent = [
    isWrite && r.exists ? '覆寫前會把舊版備份到會議室的 data/backups。' : '',
    r.nameNote ? `檔名沒有照舊單元取。${r.nameNote}。` : change?.note || '',
    list.length > 1 ? `後面還有 ${list.length - 1} 個申請。` : '',
  ].filter(Boolean).join('');
  if (!dlg.open) dlg.showModal();
}

$('permDlg').addEventListener('cancel', (e) => e.preventDefault());
$('permDlg').addEventListener('click', async (e) => {
  const decision = e.target.closest('[data-decision]')?.dataset.decision;
  if (!decision) return;
  const dlg = $('permDlg');
  try {
    await api('/api/permission', { id: dlg.dataset.id, decision });
    dlg.close();
    dlg.dataset.id = '';
    render();
  } catch (err) { showError(err); }
});
$('grantList').addEventListener('click', (e) => {
  const dir = e.target.closest('[data-revoke]')?.dataset.revoke;
  if (dir) api('/api/access/revoke', { dir }).catch(showError);
});
$('baseDirsInput').addEventListener('input', () => {
  $('baseDirsInput').dataset.dirty = '1';
  $('saveBaseBtn').textContent = '儲存（尚未儲存）';
});
$('saveBaseBtn').addEventListener('click', async () => {
  try {
    const { dirs } = await api('/api/access/base', { dirs: $('baseDirsInput').value });
    delete $('baseDirsInput').dataset.dirty;
    $('baseDirsInput').value = dirs.join('\n');
    $('saveBaseBtn').textContent = '儲存';
    toast('已儲存，之後每場會議都會開放');
  } catch (e) { showError(e); }
});
