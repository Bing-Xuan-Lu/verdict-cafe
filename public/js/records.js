let recordsDlg = null;
let recordsBy = 'role';
let recordsTab = 'pr';
let recordsData = { by: 'role', totalMatches: 0, items: [] };
let scoringData = null;

/**
 * @param {number|null} rate
 */
function fmtPct(rate) {
  return rate == null ? '—' : `${Math.round(rate * 100)}%`;
}

/**
 * @param {number|null} n
 */
function fmtNum(n) {
  if (n == null) return '—';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(n);
}

/**
 * @param {object} row
 */
function rowLabel(row) {
  if (recordsBy === 'model') {
    return `<b>${esc(row.engineLabel || row.engine)} · ${esc(row.name)}</b>`;
  }
  const folder = row.dir ? row.dir.split(/[\\/]/).filter(Boolean).pop() : '';
  const sub = [folder, row.engineLabel || row.engine, row.modelLabel].filter(Boolean).join('｜');
  return `<b>@${esc(row.name)}</b><span class="rec-sub">${esc(sub)}</span>`;
}

/**
 * 建立戰績榜彈窗並掛到 body
 */
function ensureRecordsDialog() {
  if (recordsDlg) return recordsDlg;
  const dlg = document.createElement('dialog');
  dlg.id = 'recordsDlg';
  dlg.className = 'box-dlg records-dlg';
  dlg.setAttribute('aria-labelledby', 'recordsTitle');
  dlg.innerHTML = `
    <div class="rec-head">
      <div>
        <h2 id="recordsTitle">戰績榜（DPR）</h2>
        <p class="rec-disclaimer">數字由會議室照格式自動統計，AI 未照格式寫的主張不會計入，也不代表程式碼品質好壞。</p>
      </div>
      <div class="rec-by" role="group" aria-label="歸戶方式">
        <button type="button" data-rby="role" aria-pressed="true">看角色</button>
        <button type="button" data-rby="model" aria-pressed="false">看模型</button>
      </div>
      <button type="button" class="rec-close" data-rclose aria-label="關閉戰績榜">✕</button>
    </div>
    <div class="rec-tabs" role="tablist" aria-label="榜單分頁">
      <button type="button" role="tab" data-rtab="pr" aria-selected="true">綜合戰力榜（PR）</button>
      <button type="button" role="tab" data-rtab="adopted" aria-selected="false">最常被採用</button>
      <button type="button" role="tab" data-rtab="noEvidence" aria-selected="false">最常沒附證據</button>
      <button type="button" role="tab" data-rtab="efficiency" aria-selected="false">回工與效率榜</button>
      <button type="button" role="tab" data-rtab="scoring" aria-selected="false">評分標準設定</button>
    </div>
    <div id="recordsBody" class="rec-body" tabindex="0"></div>`;
  document.body.append(dlg);

  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-rclose]')) {
      dlg.close();
      return;
    }
    const byBtn = e.target.closest('[data-rby]');
    if (byBtn) {
      recordsBy = byBtn.dataset.rby;
      loadLeaderboard().catch(showError);
      return;
    }
    const tabBtn = e.target.closest('[data-rtab]');
    if (tabBtn) {
      recordsTab = tabBtn.dataset.rtab;
      if (recordsTab === 'scoring') loadScoringForm().catch(showError);
      else renderRecords();
      return;
    }
    if (e.target.closest('[data-rreset]')) {
      resetScoring().catch(showError);
    }
  });

  dlg.addEventListener('submit', (e) => {
    if (e.target.id === 'scoringForm') {
      e.preventDefault();
      saveScoringForm(e.target).catch(showError);
    }
  });

  recordsDlg = dlg;
  return dlg;
}

/**
 * @param {string[]} headers
 * @param {string[][]} rows
 */
function recordsTable(headers, rows) {
  return `<div class="table-box" tabindex="0"><table class="rec-table">
    <thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

function renderLeaderboardTab() {
  const items = recordsData.items || [];
  if (!items.length) {
    return '<p class="rec-empty">還沒有戰績，結束會議並寫入決議後才會累計</p>';
  }
  const summary = `<p class="rec-meta">累計 ${recordsData.totalMatches} 場正式結案會議</p>`;

  if (recordsTab === 'pr') {
    const rows = items.map((r, i) => [
      String(i + 1),
      rowLabel(r),
      `<b>${esc(String(r.pr))}</b>`,
      `${r.sCount} / ${r.aCount}`,
      esc(String(r.avgScore)),
      String(r.matches),
    ]);
    return summary + recordsTable(['#', recordsBy === 'model' ? '模型' : '角色', '總 PR', 'S / A 次數', '平均分', '場次'], rows);
  }

  if (recordsTab === 'adopted') {
    const sorted = [...items].sort((a, b) => b.adopted - a.adopted || (b.adoptRate ?? -1) - (a.adoptRate ?? -1));
    const rows = sorted.map((r, i) => [
      String(i + 1),
      rowLabel(r),
      `<b>${r.adopted}</b>`,
      String(r.claims),
      fmtPct(r.adoptRate),
    ]);
    return summary + recordsTable(['#', recordsBy === 'model' ? '模型' : '角色', '採用次數', '總主張', '採納率'], rows);
  }

  if (recordsTab === 'noEvidence') {
    const qualified = items
      .filter((r) => r.claims >= 5)
      .sort((a, b) => (b.noEvidenceRate ?? -1) - (a.noEvidenceRate ?? -1) || b.noEvidence - a.noEvidence);
    if (!qualified.length) {
      return summary + '<p class="rec-empty">目前還沒有滿 5 件主張的紀錄（滿 5 件主張才上榜）。</p>';
    }
    const rows = qualified.map((r, i) => [
      String(i + 1),
      rowLabel(r),
      `<b>${fmtPct(r.noEvidenceRate)}</b>`,
      `${r.noEvidence} / ${r.claims}`,
    ]);
    return summary + '<p class="rec-note">只統計滿 5 件主張的紀錄，避免樣本太少失真。</p>'
      + recordsTable(['#', recordsBy === 'model' ? '模型' : '角色', '沒附證據比例', '沒附證據 / 總主張'], rows);
  }

  const effSorted = [...items].sort((a, b) => {
    const at = a.tokensPerContribution ?? Infinity;
    const bt = b.tokensPerContribution ?? Infinity;
    return at - bt || a.rework - b.rework || a.deniedPermissions - b.deniedPermissions;
  });
  const rows = effSorted.map((r, i) => [
    String(i + 1),
    rowLabel(r),
    `<b>${fmtNum(r.tokensPerContribution)}</b>`,
    String(r.rework),
    String(r.deniedPermissions),
  ]);
  return summary + recordsTable(['#', recordsBy === 'model' ? '模型' : '角色', '每件有效貢獻 Token', '回工次數', '權限被拒'], rows);
}

function renderScoringTab() {
  if (!scoringData) return '<p class="rec-empty">讀取評分標準中…</p>';
  const s = scoringData;
  const num = (name, label, value, step = '1') => `<label class="rec-field"><span>${label}</span><input type="number" name="${name}" value="${value}" min="0" step="${step}" required></label>`;
  return `<form id="scoringForm" class="rec-form">
    <p class="rec-note">調整後會套用到所有歷史場次，重新計算排行榜分數與 PR。</p>
    <fieldset><legend>正向配分（建議總和 100）</legend>
      <div class="rec-grid">
        ${num('weights.adoption', '決議採納', s.weights.adoption)}
        ${num('weights.evidence', '證據紮實度', s.weights.evidence)}
        ${num('weights.review', '交叉審查', s.weights.review)}
        ${num('weights.discipline', '討論紀律與合規', s.weights.discipline)}
        ${num('weights.efficiency', '單位有效決議效率', s.weights.efficiency)}
      </div>
    </fieldset>
    <fieldset><legend>隱性回工扣分（每次）</legend>
      <div class="rec-grid">
        ${num('penalties.argue', '再吵一輪（argue）', s.penalties.argue)}
        ${num('penalties.reopen', '撤回重議（reopen）', s.penalties.reopen)}
        ${num('penalties.overrule', '主持人自定（overrule）', s.penalties.overrule)}
      </div>
    </fieldset>
    <fieldset><legend>單場評級門檻（Tier）</legend>
      <div class="rec-grid">
        ${num('tiers.S', 'S 級最低分', s.tiers.S)}
        ${num('tiers.A', 'A 級最低分', s.tiers.A)}
        ${num('tiers.B', 'B 級最低分', s.tiers.B)}
        ${num('tiers.C', 'C 級最低分', s.tiers.C)}
      </div>
      <label class="check rec-cap"><input type="checkbox" name="flawCapEnabled" ${s.flawCapEnabled ? 'checked' : ''}>有硬傷（無證據主張、未回應意見、定案被撤回）時，最高鎖頂在 A 級</label>
    </fieldset>
    <div class="dlg-actions">
      <button type="button" data-rreset>恢復預設</button>
      <button type="submit" class="primary">儲存標準</button>
    </div>
  </form>`;
}

function renderRecords() {
  const dlg = ensureRecordsDialog();
  for (const b of dlg.querySelectorAll('[data-rby]')) {
    b.setAttribute('aria-pressed', String(b.dataset.rby === recordsBy));
    b.hidden = recordsTab === 'scoring';
  }
  for (const t of dlg.querySelectorAll('[data-rtab]')) {
    t.setAttribute('aria-selected', String(t.dataset.rtab === recordsTab));
  }
  dlg.querySelector('#recordsBody').innerHTML = recordsTab === 'scoring' ? renderScoringTab() : renderLeaderboardTab();
}

async function loadLeaderboard() {
  const dlg = ensureRecordsDialog();
  dlg.querySelector('#recordsBody').innerHTML = '<p class="rec-empty">載入戰績中…</p>';
  recordsData = await api(`/api/records/leaderboard?by=${encodeURIComponent(recordsBy)}`);
  renderRecords();
}

async function loadScoringForm() {
  const dlg = ensureRecordsDialog();
  dlg.querySelector('#recordsBody').innerHTML = '<p class="rec-empty">讀取評分標準中…</p>';
  scoringData = await api('/api/records/scoring');
  renderRecords();
}

/**
 * @param {HTMLFormElement} form
 */
async function saveScoringForm(form) {
  const yes = await askConfirm({
    tag: '會重算所有歷史戰績',
    tone: 'safe',
    title: '儲存新的評分標準？',
    ok: '儲存並重算',
    points: [
      { label: '影響範圍', text: '所有已累計的歷史場次分數、評級與 PR 都會照新標準重新計算。' },
      { label: '原始紀錄', tone: 'keep', text: '各場的原始統計件數不會改變，隨時可以再調回來或恢復預設。' },
    ],
  });
  if (!yes) return;
  const fd = new FormData(form);
  const next = JSON.parse(JSON.stringify(scoringData || {}));
  for (const [key, val] of fd.entries()) {
    if (key === 'flawCapEnabled') continue;
    const [group, field] = key.split('.');
    if (!next[group]) next[group] = {};
    next[group][field] = Number(val);
  }
  next.flawCapEnabled = Boolean(form.querySelector('[name="flawCapEnabled"]')?.checked);
  scoringData = await api('/api/records/scoring', next);
  recordsData = await api(`/api/records/leaderboard?by=${encodeURIComponent(recordsBy)}`);
  renderRecords();
  toast('已儲存評分標準並重算排行榜');
}

async function resetScoring() {
  const yes = await askConfirm({
    tag: '會重算所有歷史戰績',
    tone: 'safe',
    title: '把評分標準恢復成預設值？',
    ok: '恢復預設',
    points: [
      { label: '影響範圍', text: '配分、回工扣分、門檻與鎖頂開關都會回到預設，所有歷史戰績立即重算。' },
    ],
  });
  if (!yes) return;
  scoringData = await api('/api/records/scoring', { reset: true });
  recordsData = await api(`/api/records/leaderboard?by=${encodeURIComponent(recordsBy)}`);
  renderRecords();
  toast('已恢復預設評分標準');
}

/**
 * 打開戰績榜視窗
 */
async function openRecords() {
  const dlg = ensureRecordsDialog();
  if (!dlg.open) dlg.showModal();
  try {
    if (recordsTab === 'scoring') await loadScoringForm();
    else await loadLeaderboard();
  } catch (e) {
    dlg.querySelector('#recordsBody').innerHTML = '<p class="rec-empty">讀取戰績失敗，請稍後再試。</p>';
    showError(e);
  }
}

$('recordsBtn')?.addEventListener('click', () => {
  $('manageMenu')?.hidePopover?.();
  openRecords();
});
