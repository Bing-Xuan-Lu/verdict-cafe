let recordsDlg = null;
let recordsBy = 'role';
let recordsTab = 'total';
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
  ['efficiency', '省用量、講得快', '每個有用的意見（做法被採用，或挑錯被接受），花的用量和時間越少越高分'],
];
/** 做 Pair 的人只看職責做得如何，取代開會的前三項 */
const DUTY_ITEMS = {
  write: ['改檔', '改檔品質', ({ pair }) => `改了 ${pair.steps} 步，被退回 ${pair.rejects} 次`],
  check: ['檢查', '意見有用', (s) => (s.objectionsMade ? `提了 ${s.objectionsMade} 條意見，被採納 ${s.objectionsAccepted} 條` : '這場沒有挑出問題')],
  test: ['測試', '測試有結果', ({ pair }) => `${pair.tested} 條要測，${pair.settled} 條有結果，抓到 ${pair.caught} 個問題`],
};
const MEETING_KEYS = ['adoption', 'evidence', 'review'];
const SCORE_PRESETS = [
  ['都看一點', '預設，採用、證據、挑錯三項差不多重', null],
  ['意見要有用', '最看重做法有沒有被你採用', { adoption: 50, evidence: 15, review: 15, discipline: 10, efficiency: 10 }],
  ['講話要有證據', '最看重有沒有附依據，不要用猜的', { adoption: 20, evidence: 45, review: 15, discipline: 10, efficiency: 10 }],
  ['要會抓問題', '最看重挑出別人的錯、回應別人的質疑', { adoption: 20, evidence: 20, review: 40, discipline: 10, efficiency: 10 }],
  ['要省用量', '最看重花的用量和時間少', { adoption: 25, evidence: 15, review: 15, discipline: 10, efficiency: 35 }],
];
const PENALTY_ITEMS = [
  ['argue', '再討論一輪', '你在決議桌要他們針對同一件事再談一次'],
  ['reopen', '撤回決定', '已經選了他的做法，後來又按「撤回決定，重新討論」'],
  ['overrule', '你自己決定', '大家提的做法都沒選，你自己寫了決定'],
  ['reject', '你說第一頁不對', '你看了第一頁說不對，改檔、檢查、測試的人都扣'],
  ['shrink', '沒問你就延後或縮小', '結束時有要求被延後或縮小，你沒有同意過，那場的每一位都扣'],
];
/** 不列入平均的場次，各是什麼原因 */
const SKIP_NAMES = {
  old: ['以前的算法', '這場是用以前的算法算的，沒有記錄你滿不滿意，分數只供參考，不列入排名。'],
  unseen: ['還沒給你看', '這場做了畫面，你還沒看過第一頁。看過說可以或不對之後，才列入排名。'],
  blank: ['沒挑出問題，看不出好壞', ''],
};

/** 每一項為什麼拿這個分數，用那一場實際發生的次數說明 */
const SCORE_FACTS = {
  adoption: (s) => (s.claims ? `提出 ${s.claims} 個做法，被你選中 ${s.adopted} 個` : '這場沒有提出做法'),
  evidence: (s) => (s.claims + s.stances ? `提出做法和表態共 ${s.claims + s.stances} 次，附依據 ${s.evidencedClaims + s.evidencedStances} 次` : '這場沒有提出做法，也沒有表態'),
  review: (s) => `挑錯被接受 ${s.objectionsAccepted} 次；${s.objectionsReceived ? `被別人挑錯 ${s.objectionsReceived} 次，回應 ${s.objectionsAnswered} 次` : '沒有人挑他的錯'}`,
  discipline: (s) => [[s.echoTurns, '空口附和'], [s.errorTurns, '發言失敗'], [s.deniedPermissions, '讀寫檔被你拒絕']].filter(([n]) => n).map(([n, what]) => `${what} ${n} 次`).join('，') || '沒有出狀況',
  efficiency: (s, duty) => {
    const done = { write: [s.pair?.steps, '步', '改了'], test: [s.pair?.settled, '條', '測出結果'] }[duty];
    if (done) return done[0] ? `${done[2]} ${done[0]} ${done[1]}，平均每${done[1]}花 ${fmtTokens(s.tokens / done[0])}` : '沒有測出結果';
    const useful = s.adopted + s.objectionsAccepted;
    return useful ? `有用的意見 ${useful} 個，平均每個花 ${fmtTokens(s.tokens / useful)}` : '沒有做法被採用，也沒有挑錯被接受';
  },
};

/**
 * @param {number|null} rate
 */
function fmtPct(rate) {
  return rate == null ? '—' : `${Math.round(rate * 100)}%`;
}

/**
 * 總排名的順序：有 2 場以上計分的照平均分排，其他分開放、不排名次
 * @param {object[]} items
 * @returns {{ranked: object[], single: object[]}}
 */
function splitStandings(items) {
  const sorted = [...items].sort((a, b) => (b.avgScore ?? -1) - (a.avgScore ?? -1) || b.matches - a.matches);
  return { ranked: sorted.filter((x) => x.scored > 1), single: sorted.filter((x) => x.scored <= 1) };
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
        <h2 id="recordsTitle">戰績榜</h2>
        <p class="rec-disclaimer">看哪個角色做得好，下次知道該找誰。改檔的看被退回幾次，檢查的看意見被採納幾條，測試的看抓到幾個問題；你說做得不對，他們都扣分。會議室自動統計，AI 沒照格式寫的意見算不到。</p>
      </div>
      <div class="rec-by" role="group" aria-label="歸戶方式">
        <button type="button" data-rby="role" aria-pressed="true">看角色</button>
        <button type="button" data-rby="model" aria-pressed="false">看模型</button>
      </div>
      <button type="button" class="rec-close" data-rclose aria-label="關閉戰績榜">✕</button>
    </div>
    <div class="rec-tabs" role="tablist" aria-label="榜單分頁">
      <button type="button" role="tab" data-rtab="total" aria-selected="true">總排名</button>
      <button type="button" role="tab" data-rtab="adopted" aria-selected="false">最常被採用</button>
      <button type="button" role="tab" data-rtab="noEvidence" aria-selected="false">最常沒附證據</button>
      <button type="button" role="tab" data-rtab="efficiency" aria-selected="false">用量與退回</button>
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
    const openBtn = e.target.closest('[data-ropen]');
    if (openBtn) {
      const detail = openBtn.closest('tr').nextElementSibling;
      detail.hidden = !detail.hidden;
      openBtn.setAttribute('aria-expanded', String(!detail.hidden));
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

/**
 * 一場的分數：五項各拿幾分、為什麼，以及扣分
 * @param {object} session
 * @param {{weights: Record<string, number>}} scoring
 */
function sessionHtml(session, { weights }) {
  const duty = DUTY_ITEMS[session.duty];
  const items = duty
    ? [['work', duty[1], MEETING_KEYS.reduce((n, key) => n + weights[key], 0), duty[2]], ...SCORE_ITEMS.filter(([key]) => !MEETING_KEYS.includes(key)).map(([key, name]) => [key, name, weights[key], SCORE_FACTS[key]])]
    : SCORE_ITEMS.map(([key, name]) => [key, name, weights[key], SCORE_FACTS[key]]);
  const parts = items.map(([key, name, full, fact]) => {
    return `<li><b>${name}</b><span class="rec-bar" aria-hidden="true"><i style="width:${full ? Math.round(session.parts[key] * 100 / full) : 0}%"></i></span><span class="rec-got">${session.parts[key]} / ${full} 分</span><small>${fact(session.stats, session.duty)}</small></li>`;
  });
  const names = Object.fromEntries(PENALTY_ITEMS);
  const lost = session.deductions.map((x) => `${names[x.key]} ${x.count} 次，扣 ${x.points} 分`);
  const why = SKIP_NAMES[session.unranked]?.[1];
  return `<section class="rec-session"><h4>${esc(session.topic || '（未設定議題）')}</h4>
    <p>${new Date(session.at).toLocaleDateString('zh-TW')}${duty ? `｜${duty[0]}` : ''}｜這場 <b>${session.score === null ? '不計分' : `${session.score} 分`}</b></p>
    ${why ? `<p class="rec-note">${why}</p>` : ''}${session.score === null ? `<p class="rec-note">${duty[2](session.stats)}，看不出好壞，不計分</p>` : `<ul>${parts.join('')}</ul>`}${lost.length ? `<p class="rec-lost">扣分：${lost.join('；')}</p>` : ''}</section>`;
}

/**
 * 分數是憑什麼來的，把做過的事濃縮成一格
 * @param {object} row
 */
function workText({ work, claims, adopted }) {
  return [
    work.steps ? `改 ${work.steps} 步，退回 ${work.rejects} 次` : '',
    work.made ? `提 ${work.made} 條意見，採納 ${work.accepted} 條` : '',
    work.tested ? `測 ${work.tested} 條，抓到 ${work.caught} 個問題` : '',
    claims ? `提 ${claims} 個做法，你選了 ${adopted} 個` : '',
  ].filter(Boolean).join('<br>') || '有發言，但沒提做法，也沒挑出問題';
}

/**
 * 有幾場沒算進平均分、為什麼
 * @param {{old: number, unseen: number, blank: number}} skipped
 */
function skippedText(skipped) {
  return Object.entries(SKIP_NAMES).filter(([key]) => skipped[key]).map(([key, [name]]) => `<span class="rec-sub">${skipped[key]} 場${name}</span>`).join('');
}

/**
 * 總排名的表格，點名稱展開每一場
 * @param {object[]} items
 * @param {boolean} numbered 計分不到 2 場的不給名次
 */
function standingsTable(items, numbered) {
  const headers = [...(numbered ? ['名次'] : []), recordsBy === 'model' ? '模型' : '角色', '平均分（滿分 100）', '開過幾場', '做了什麼'];
  const { scoring } = recordsData;
  const body = items.map((r, i) => {
    const cells = [
      ...(numbered ? [String(i + 1)] : []),
      `<button type="button" class="rec-open" data-ropen aria-expanded="false">${rowLabel(r)}</button>`,
      `<b>${r.avgScore ?? '還沒有'}</b>${r.oldAvg === null ? '' : `<span class="rec-sub">以前的算法 ${r.oldAvg}</span>`}`,
      `${r.matches} 場${skippedText(r.skipped)}`,
      `<div class="rec-work">${workText(r)}</div>`,
    ];
    const detail = scoring && r.sessions ? r.sessions.map((s) => sessionHtml(s, scoring)).join('') : '<p class="rec-note">會議室關掉重開之後，這裡才會列出每一場的分數。</p>';
    return `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr><tr class="rec-detail" hidden><td colspan="${headers.length}">${detail}</td></tr>`;
  });
  return `<div class="table-box" tabindex="0"><table class="rec-table"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body.join('')}</tbody></table></div>`;
}

function renderLeaderboardTab() {
  const items = recordsData.items || [];
  const temporary = recordsData.temporaryCount
    ? `<p class="rec-note rec-temp">另有 ${recordsData.temporaryCount} 位沒有從角色名單選角色，沒列在這裡，成績只算進「看模型」。</p>`
    : '';
  if (!items.length) {
    return `<p class="rec-empty">${recordsData.totalMatches ? '還沒有常用角色的戰績' : '還沒有戰績，結束會議後才會累計'}</p>${temporary}`;
  }
  const summary = `<p class="rec-meta">統計 ${recordsData.totalMatches} 場按過「結束會議」的會議。${recordsBy === 'model' ? '同一個模型的成績合在一起，不管擔任什麼角色。' : '同一個角色、同一家 AI 的成績合在一起，換專案也算；換一家 AI 就另外算。'}</p>${temporary}`;

  if (recordsTab === 'total') {
    const { ranked, single } = splitStandings(items);
    return summary + '<p class="rec-note">每場會議給 0～100 分，照平均分排名次。你說第一頁不對、或 AI 沒問你就延後或縮小要求，那一場會扣分；做了畫面還沒給你看過的先不列入。以前的場次沒有記錄你滿不滿意，分數只供參考，名次從新的場次開始排。點名稱可以看每一場拿幾分、為什麼；想改算法，到「怎麼計分」。</p>'
      + (ranked.length ? standingsTable(ranked, true) : '')
      + (single.length ? `<h3 class="rec-single">場次太少，先參考</h3><p class="rec-note">用新算法計分的不到 2 場，還不準，所以不排名次。</p>${standingsTable(single, false)}` : '');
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
    return summary + '<p class="rec-note">你在決議桌按「選這個」選了他的做法，就算採用 1 次。採用比例是「採用次數」除以「提出的做法」。</p>'
      + recordsTable(['名次', recordsBy === 'model' ? '模型' : '角色', '採用次數', '提出的做法', '採用比例'], rows);
  }

  if (recordsTab === 'noEvidence') {
    const qualified = items
      .filter((r) => r.claims >= 5)
      .sort((a, b) => (b.noEvidenceRate ?? -1) - (a.noEvidenceRate ?? -1) || b.noEvidence - a.noEvidence);
    if (!qualified.length) {
      return summary + '<p class="rec-empty">還沒有人提出滿 5 個做法。滿 5 個才列出來，太少看不出習慣。</p>';
    }
    const rows = qualified.map((r, i) => [
      String(i + 1),
      rowLabel(r),
      `<b>${fmtPct(r.noEvidenceRate)}</b>`,
      `提出 ${r.claims} 個做法，${r.noEvidence} 個沒附`,
    ]);
    return summary + '<p class="rec-note">證據是指檔案第幾行、實測結果這類依據。比例越高，越要懷疑他是用猜的。提出滿 5 個做法才列出來，太少看不出習慣。</p>'
      + recordsTable(['名次', recordsBy === 'model' ? '模型' : '角色', '沒附證據的比例', '次數'], rows);
  }

  const effSorted = [...items].sort((a, b) => {
    const at = a.tokensPerContribution ?? Infinity;
    const bt = b.tokensPerContribution ?? Infinity;
    return at - bt || a.rework - b.rework || a.deniedPermissions - b.deniedPermissions;
  });
  const rows = effSorted.map((r, i) => [
    String(i + 1),
    rowLabel(r),
    r.tokensPerContribution == null ? '還沒有有用的意見' : `<b>${fmtTokens(r.tokensPerContribution)}</b>`,
    `${r.rework} 次`,
    `${r.deniedPermissions} 次`,
  ]);
  return summary + `<dl class="rec-terms">
    <dt>每個有用意見的用量</dt><dd>做法被你採用，或挑錯被對方接受，就算一個有用的意見。數字是平均花掉的用量（token），越小越省，名次照這個排。重讀的部分在這裡全額計算，所以會比主畫面的「用量」大。</dd>
    <dt>做法被退回</dt><dd>你叫他們再討論一輪、撤回選過的決定，或都不選、自己寫決定，各算 1 次。越少越好。</dd>
    <dt>讀寫檔被你拒絕</dt><dd>他要求讀取或修改檔案，你按「拒絕」的次數。</dd></dl>`
    + recordsTable(['名次', recordsBy === 'model' ? '模型' : '角色', '每個有用意見的用量', '做法被退回', '讀寫檔被你拒絕'], rows);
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
      <h3>寫程式的場次怎麼算</h3>
      <p class="rec-note">「意見被採用」「講話有證據」「會互相挑錯」這三項是看開會的。做 Pair 的人把這三項的分數合成一項，照職責看：</p>
      <dl class="rec-terms">
        <dt>改檔的人</dt><dd>被退回的次數越少越高分。</dd>
        <dt>檢查的人</dt><dd>意見被採納的比例越高、條數越多越高分，採納 2 條就滿。沒有挑出問題的場次不計分；但你看了說不對，就是他漏看，這一項算 0 分。</dd>
        <dt>測試的人</dt><dd>七成看驗收表有幾條測出結果，三成看抓到幾個問題，抓到 2 個就滿。</dd>
      </dl>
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
  for (const group of ['weights', 'penalties']) {
    for (const [key, value] of Object.entries(scoringDraft[group])) form.elements[`${group}.${key}`].value = value;
  }
  showScoringDraft();
}

/**
 * 把表單上的值收回草稿
 */
function readScoringForm() {
  const form = $('scoringForm');
  for (const group of ['weights', 'penalties']) {
    for (const key of Object.keys(scoringDraft[group])) scoringDraft[group][key] = Number(form.elements[`${group}.${key}`].value);
  }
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
  $('scoreCustom').hidden = picked >= 0;
  $('scoreZero').hidden = Boolean(shares);
  const next = shares && { ...scoringDraft, weights: shares };
  $('scoreSave').disabled = !next || JSON.stringify(next) === JSON.stringify(scoringData);
  if (next) previewScoring(next).catch(showError);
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
  const now = splitStandings(before.items);
  const next = splitStandings(after.items);
  const name = (x) => `<b>${esc(by === 'model' ? `${x.engineLabel} · ${x.name}` : x.name)}</b>${by === 'model' ? '' : `<span class="rec-sub">${esc(x.engineLabel)}</span>`}`;
  const score = (x) => {
    const old = before.items.find((y) => y.key === x.key);
    return old.avgScore === x.avgScore ? String(x.avgScore ?? '—') : `${old.avgScore} → <b>${x.avgScore}</b>`;
  };
  const rows = next.ranked.map((x, i) => {
    const oldRank = now.ranked.findIndex((y) => y.key === x.key);
    const move = oldRank === i ? '不變' : oldRank > i ? `↑ 上升 ${oldRank - i} 名` : `↓ 下降 ${i - oldRank} 名`;
    return [String(i + 1), name(x), move, score(x)];
  });
  box.innerHTML = recordsTable(['名次', by === 'model' ? '模型' : '角色', '名次變化', '平均分'], [...rows, ...next.single.map((x) => ['—', name(x), '計分不到 2 場，不排名次', score(x)])]);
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
