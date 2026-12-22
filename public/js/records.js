let recordsDlg = null;
let recordsBy = 'role';
let recordsTab = 'pr';
let recordsData = { by: 'role', totalMatches: 0, items: [] };
let scoringData = null;
let scoringDefaults = null;
let scoringDraft = null;
let previewSeq = 0;

const SCORE_ITEMS = [
  ['adoption', '意見被採用', '他的做法被你選中越多次、選中比例越高，分數越高'],
  ['evidence', '講話有證據', '提出做法或表態時，有寫出檔案第幾行、實測結果這類依據'],
  ['review', '會互相挑錯', '挑出別人的問題而且對方接受；別人挑他的問題，他有回應'],
  ['discipline', '守規矩', '沒有空口附和、沒有發言失敗、沒有要求不該給的權限'],
  ['efficiency', '省用量、講得快', '每件被採用的意見，花的 token 和時間越少越高分'],
];
const SCORE_PRESETS = [
  ['都看一點', '預設，採用、證據、挑錯三項差不多重', null],
  ['意見要有用', '最看重做法有沒有被你採用', { adoption: 50, evidence: 15, review: 15, discipline: 10, efficiency: 10 }],
  ['講話要有證據', '最看重有沒有附依據，不要用猜的', { adoption: 20, evidence: 45, review: 15, discipline: 10, efficiency: 10 }],
  ['要會抓問題', '最看重挑出別人的錯、回應別人的質疑', { adoption: 20, evidence: 20, review: 40, discipline: 10, efficiency: 10 }],
  ['要省用量', '最看重花的 token 和時間少', { adoption: 25, evidence: 15, review: 15, discipline: 10, efficiency: 35 }],
];
const PENALTY_ITEMS = [
  ['argue', '再討論一輪', '你在決議桌要他們針對同一件事再談一次'],
  ['reopen', '撤回決定', '已經選了他的做法，後來又按「撤回決定，重新討論」'],
  ['overrule', '你自己決定', '大家提的做法都沒選，你自己寫了決定'],
];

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
  return `<b>${row.roleName ? '' : '@'}${esc(row.name)}</b><span class="rec-sub">${esc(sub)}</span>`;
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
      <button type="button" role="tab" data-rtab="scoring" aria-selected="false">怎麼計分</button>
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
    const preset = e.target.closest('[data-preset]');
    if (preset) {
      scoringDraft.weights = { ...(SCORE_PRESETS[preset.dataset.preset][2] || scoringDefaults.weights) };
      fillScoringForm();
      return;
    }
    if (e.target.closest('[data-rreset]')) {
      scoringDraft = structuredClone(scoringDefaults);
      fillScoringForm();
    }
  });

  dlg.addEventListener('input', (e) => {
    if (!e.target.closest('#scoringForm')) return;
    readScoringForm();
    showScoringDraft();
  });

  dlg.addEventListener('submit', (e) => {
    if (e.target.id === 'scoringForm') {
      e.preventDefault();
      saveScoringForm().catch(showError);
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
  const temporary = recordsData.temporaryCount
    ? `<p class="rec-note rec-temp">另有 ${recordsData.temporaryCount} 位臨時的 AI 沒列進來。用角色名單裡的角色，或存成會員卡，才會上榜；成績都有留著，存成會員卡後會補上。</p>`
    : '';
  if (!items.length) {
    return `<p class="rec-empty">${recordsData.totalMatches ? '還沒有常用角色的戰績' : '還沒有戰績，結束會議後才會累計'}</p>${temporary}`;
  }
  const summary = `<p class="rec-meta">累計 ${recordsData.totalMatches} 場正式結案會議</p>${temporary}`;

  if (recordsTab === 'pr') {
    const rows = items.map((r, i) => [
      String(i + 1),
      rowLabel(r),
      `<b>${esc(String(r.pr))}</b>`,
      `${r.sCount} / ${r.aCount}`,
      esc(String(r.avgScore)),
      String(r.matches),
    ]);
    return summary + '<p class="rec-note">平均分：每場滿分 100，算法看「怎麼計分」。總 PR：每場分數依會議難度加權後累加，開越多場越高。</p>'
      + recordsTable(['#', recordsBy === 'model' ? '模型' : '角色', '總 PR', 'S / A 次數', '平均分', '場次'], rows);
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
  if (!scoringDraft) return '<p class="rec-empty">讀取計分方式中…</p>';
  return `<form id="scoringForm" class="rec-form">
    <section>
      <h3>你最在意哪一點？</h3>
      <p class="rec-note">選一個，下面會馬上算出名次怎麼變。按「套用」才會存起來，隨時可以換。</p>
      <div class="rec-presets">${SCORE_PRESETS.map(([name, desc], i) => `<button type="button" data-preset="${i}" aria-pressed="false"><b>${name}</b><span>${desc}</span></button>`).join('')}</div>
      <p id="scoreCustom" class="rec-note" hidden>目前是你自己調的比重，跟上面五種都不一樣。</p>
    </section>
    <section>
      <h3>照這樣算，名次會變成</h3>
      <div id="scorePreview" aria-live="polite"></div>
    </section>
    <details class="rec-fine">
      <summary>自己微調</summary>
      <h4>五個項目各佔幾分</h4>
      <p class="rec-note">往右拉就是更看重。五項加起來固定 100 分，會自動換算。</p>
      ${SCORE_ITEMS.map(([key, name, desc]) => `<label class="rec-slide"><span><b>${name}</b><small>${desc}</small></span><input type="range" name="weights.${key}" min="0" max="100" step="5"><output data-share="${key}"></output></label>`).join('')}
      <p id="scoreZero" class="rec-warn" hidden>五項不能全部是 0，至少要看重一項。</p>
      <h4>發生這些事要扣分</h4>
      <p class="rec-note">每發生一次扣幾分，填 0 就是不扣。</p>
      ${PENALTY_ITEMS.map(([key, name, desc]) => `<label class="rec-slide"><span><b>${name}</b><small>${desc}</small></span><span class="rec-num">扣 <input type="number" name="penalties.${key}" min="0" max="100" required> 分</span></label>`).join('')}
      <h4>幾分算哪一級</h4>
      <p class="rec-note">每場結束依分數給等級，低於 C 就是 D。</p>
      <div class="rec-tiers">${['S', 'A', 'B', 'C'].map((t) => `<label><b>${t}</b><input type="number" name="tiers.${t}" min="0" max="100" required>分以上</label>`).join('')}</div>
      <p id="scoreTier" class="rec-warn" hidden>分數要由高到低：S 最高，再來 A、B、C。</p>
      <label class="check rec-cap"><input type="checkbox" name="flawCapEnabled">有明顯缺失就不能拿 S（沒附證據、別人質疑沒回應、決定後來被撤回）</label>
    </details>
    <div class="dlg-actions rec-save">
      <button type="button" data-rreset>全部恢復預設</button>
      <button type="submit" class="primary" id="scoreSave">套用</button>
    </div>
  </form>`;
}

/**
 * 五項比重換算成加起來剛好 100 分；除不盡的零頭給小數最大的項目
 * @param {Record<string, number>} weights
 */
function shareWeights(weights) {
  const total = Object.values(weights).reduce((n, x) => n + x, 0);
  if (!total) return null;
  const parts = Object.entries(weights).map(([key, x]) => ({ key, exact: x * 100 / total }));
  const shares = Object.fromEntries(parts.map((p) => [p.key, Math.floor(p.exact)]));
  const left = 100 - Object.values(shares).reduce((n, x) => n + x, 0);
  parts.sort((a, b) => (b.exact % 1) - (a.exact % 1)).slice(0, left).forEach((p) => { shares[p.key] += 1; });
  return shares;
}

/**
 * 把草稿填進表單
 */
function fillScoringForm() {
  const form = $('scoringForm');
  for (const group of ['weights', 'penalties', 'tiers']) {
    for (const [key, value] of Object.entries(scoringDraft[group])) form.elements[`${group}.${key}`].value = value;
  }
  form.elements.flawCapEnabled.checked = scoringDraft.flawCapEnabled;
  showScoringDraft();
}

/**
 * 把表單上的值收回草稿
 */
function readScoringForm() {
  const form = $('scoringForm');
  for (const group of ['weights', 'penalties', 'tiers']) {
    for (const key of Object.keys(scoringDraft[group])) scoringDraft[group][key] = Number(form.elements[`${group}.${key}`].value);
  }
  scoringDraft.flawCapEnabled = form.elements.flawCapEnabled.checked;
}

/**
 * 依草稿更新選中的卡片、各項佔分、錯誤提示與名次試算
 */
function showScoringDraft() {
  const form = $('scoringForm');
  const shares = shareWeights(scoringDraft.weights);
  const same = (a, b) => Boolean(a && b) && Object.keys(a).every((key) => a[key] === b[key]);
  const picked = SCORE_PRESETS.findIndex(([, , weights]) => same(shares, shareWeights(weights || scoringDefaults.weights)));
  for (const btn of form.querySelectorAll('[data-preset]')) btn.setAttribute('aria-pressed', String(Number(btn.dataset.preset) === picked));
  for (const out of form.querySelectorAll('[data-share]')) out.textContent = `佔 ${shares ? shares[out.dataset.share] : 0} 分`;
  const { S, A, B, C } = scoringDraft.tiers;
  const tiersOk = S > A && A > B && B > C;
  $('scoreCustom').hidden = picked >= 0;
  $('scoreZero').hidden = Boolean(shares);
  $('scoreTier').hidden = tiersOk;
  const next = shares && { ...scoringDraft, weights: shares };
  $('scoreSave').disabled = !next || !tiersOk || JSON.stringify(next) === JSON.stringify(scoringData);
  if (next && tiersOk) previewScoring(next).catch(showError);
}

/**
 * 用還沒存的計分方式試算，列出名次與平均分的前後差別
 * @param {object} scoring
 */
async function previewScoring(scoring) {
  const seq = ++previewSeq;
  const board = async (by) => ({ by, before: await api(`/api/records/leaderboard?by=${by}`), after: await api('/api/records/preview', { by, scoring }) });
  let result = await board(recordsBy);
  if (!result.before.items.length && recordsBy === 'role') result = await board('model');
  const box = $('scorePreview');
  if (seq !== previewSeq || !box) return;
  const { by, before, after } = result;
  if (!before.items.length) {
    box.innerHTML = '<p class="rec-note">還沒有戰績可以試算，開完第一場會就看得到。</p>';
    return;
  }
  const rows = after.items.map((x, i) => {
    const oldRank = before.items.findIndex((y) => y.key === x.key);
    const old = before.items[oldRank];
    const move = oldRank === i ? '不變' : oldRank > i ? `↑ 上升 ${oldRank - i} 名` : `↓ 下降 ${i - oldRank} 名`;
    const score = old.avgScore === x.avgScore ? String(x.avgScore) : `${old.avgScore} → <b>${x.avgScore}</b>`;
    return [String(i + 1), `<b>${esc(by === 'model' ? `${x.engineLabel} · ${x.name}` : x.name)}</b>`, move, score];
  });
  box.innerHTML = recordsTable(['#', by === 'model' ? '模型' : '角色', '名次', '平均分'], rows);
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
  if (recordsTab === 'scoring' && scoringDraft) fillScoringForm();
}

async function loadLeaderboard() {
  const dlg = ensureRecordsDialog();
  dlg.querySelector('#recordsBody').innerHTML = '<p class="rec-empty">載入戰績中…</p>';
  recordsData = await api(`/api/records/leaderboard?by=${encodeURIComponent(recordsBy)}`);
  renderRecords();
}

async function loadScoringForm() {
  const dlg = ensureRecordsDialog();
  dlg.querySelector('#recordsBody').innerHTML = '<p class="rec-empty">讀取計分方式中…</p>';
  const { scoring, defaults } = await api('/api/records/scoring');
  scoringData = scoring;
  scoringDefaults = defaults;
  scoringDraft = structuredClone(scoring);
  renderRecords();
}

/**
 * 存下草稿並重算戰績榜
 */
async function saveScoringForm() {
  scoringData = await api('/api/records/scoring', { ...scoringDraft, weights: shareWeights(scoringDraft.weights) });
  recordsData = await api(`/api/records/leaderboard?by=${encodeURIComponent(recordsBy)}`);
  scoringDraft = structuredClone(scoringData);
  fillScoringForm();
  toast('已套用，戰績榜照新的方式重算了');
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
