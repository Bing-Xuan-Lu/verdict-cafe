const SAVED = ['modeSel', 'lengthSel', 'roundsInput', 'maxInput'];
const UI_MODE_KEY = 'meet.uiMode';

/**
 * 切換精簡／完整介面；精簡模式只藏起進階開關，非預設設定會自動露出讓使用者看得到
 * @param {'simple'|'full'} mode
 */
function applyUiMode(mode) {
  const m = mode === 'full' ? 'full' : 'simple';
  document.body.dataset.ui = m;
  localStorage.setItem(UI_MODE_KEY, m);
  $('uiModeNote').textContent = m === 'full' ? '所有設定都會顯示。' : '少用的設定先收起來，不影響 AI 回答。';
  for (const b of document.querySelectorAll('[data-uimode]')) {
    b.setAttribute('aria-pressed', String(b.dataset.uimode === m));
  }
  if (m === 'simple' && !$('sendMoreBtn').classList.contains('keep-visible')) {
    $('sendMore').hidden = true;
    $('sendMoreBtn').setAttribute('aria-expanded', 'false');
  }
}

function restoreControls() {
  for (const id of SAVED) {
    const v = localStorage.getItem('meet.' + id);
    if (v !== null && !(Number(v) > Number($(id).max))) $(id).value = v;
    $(id).addEventListener('change', () => {
      clampTurns();
      localStorage.setItem('meet.' + id, $(id).value);
    });
  }
  clampTurns();
  renderSendMore();
  applyUiMode(localStorage.getItem(UI_MODE_KEY) || 'simple');
}

/**
 * 次數超過欄位允許的範圍就拉回上下限，免得多打一個 0 讓 AI 講上百則
 */
function clampTurns() {
  for (const id of ['roundsInput', 'maxInput']) {
    const box = $(id);
    if (box.value !== '') box.value = Math.min(Number(box.max), Math.max(Number(box.min), Math.round(Number(box.value)) || 1));
  }
}

$('manageMenu').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-uimode]');
  if (btn) applyUiMode(btn.dataset.uimode);
});
