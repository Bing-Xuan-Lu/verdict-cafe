/** 每秒只改碼表的字，不重畫整張機台，鍵盤焦點才不會跳掉 */
function tickSeats() {
  for (const el of document.querySelectorAll('[data-clock]')) {
    const p = state.participants.find((x) => x.id === el.dataset.clock);
    if (!p) continue;
    const ms = p.activeMs + (p.activeSince && !offline ? Math.max(0, Date.now() - p.activeSince) : 0);
    el.textContent = ms >= 1000 ? `作答 ${fmtDuration(ms)}` : '';
  }
}

/** 最近一次發言的上下文已經到警告門檻 */
function contextFull(p) {
  return p.lastContext != null && p.contextWarnAt != null && p.lastContext >= p.contextWarnAt;
}

/** 對話越長，每次發言越貴；快滿了才講該怎麼辦，平常只給長度 */
function contextLine(p) {
  if (p.lastContext == null) return '';
  const limit = p.autoCompact ? '太長時會自動壓縮，不用自己換新對話' : p.contextWindow ? `這個模型最多 ${fmtTokens(p.contextWindow)}，到 ${fmtTokens(p.contextWarnAt)} 會標紅` : `${engineLabel(p.engine)} 沒有回報最多能多長，所以不會標紅`;
  return `<div class="${contextFull(p) ? 'context-hot' : ''}" title="AI 每次發言都要重讀整段對話，越長越貴。${esc(limit)}">對話長度 ${fmtTokens(p.lastContext)}${contextFull(p) ? '，快滿了' : ''}</div>`;
}

/**
 * @param {object} p
 */
function seatState(p) {
  if (p.muted && !p.busy) return '旁聽中，你 @ 他才發言';
  if (p.queued) return '排隊中';
  if (p.busy) return p.activity ? `正在${p.activity}` : '正在想';
  return p.turns ? `待機，講過 ${p.turns} 次` : '剛開機，等你提問';
}

/**
 * @param {object} p
 * @param {number} i
 */
function seatHtml(p, i) {
  const source = p.sourceEngine && p.sourceEngine !== p.engine ? `（${engineLabel(p.sourceEngine)} 的對話）` : '';
  return `
    <div class="person ${p.busy ? 'busy' : ''} ${contextFull(p) ? 'context-full' : ''} ${p.muted ? 'muted' : ''}" data-seat="${p.id}" data-seat-name="${esc(p.name)}">
      <div class="screen"><span class="seat-no">${String(i + 1).padStart(2, '0')}</span>${makeAvatar(p.name)}</div>
      <div class="info">
        <div class="name" title="${esc(p.dir)}">@${esc(p.name)}</div>
        <div class="state">${esc(seatState(p))}</div>
      </div>
      <div class="meter"><span data-clock="${p.id}"></span><span title="${esc(fmtUsageDetail(p.usage))}">${fmtUsage(p.usage)}</span></div>
      <div class="more">
        <div>${esc(engineLabel(p.engine))}｜${esc((p.modelLabel || '預設').replace('（會議室建議）', ''))}</div>
        ${p.role ? `<div title="${esc(p.role)}">${esc(p.role)}</div>` : ''}
        ${p.sourceTitle ? `<div title="${esc(p.sourceTitle)}">帶入摘要：${esc(p.sourceTitle)}${source}</div>` : ''}
        ${p.handoff ? '<div class="wrap">已換新對話，下次發言只帶決議桌的結論和寫過的報告</div>' : ''}
        ${p.mcp?.length ? `<div>MCP：${esc(p.mcp.join('、'))}</div>` : ''}
        ${contextLine(p)}
      </div>
      <div class="acts">
        <button class="x" data-remove="${p.id}" aria-label="移出 @${esc(p.name)}">✕ 移出</button>
        ${usualButtonHtml(p)}
        <button class="x" data-mute="${p.id}" data-muted="${p.muted}" title="${p.muted ? '取消旁聽，全員發問時一起回答' : '改成旁聽：留在會議室，但你 @ 他才發言，比較省額度'}" aria-label="${p.muted ? '取消旁聽' : '改旁聽'}：@${esc(p.name)}">${p.muted ? '🔇 取消旁聽' : '🔊 改旁聽'}</button>
        ${p.turns && !p.handoff ? `<button class="x" data-fresh="${p.id}" title="換新對話：丟掉舊對話，下次發言只帶決議桌的共識和寫過的報告（對話快滿時用）" aria-label="換新對話：@${esc(p.name)}">↻ 換新對話</button>` : ''}
      </div>
    </div>`;
}

function renderParticipants() {
  const box = $('participants');
  if (setHtml(box, state.participants.map(seatHtml).join('') || '<div class="empty">還沒有 AI 上機。</div>')) {
    animateNew(box, 'data-seat');
    keepBeat(box);
    lightSeat();
  }
  tickSeats();
  setHtml($('chips'), state.participants.map((p) => `<button data-chip="${esc(p.name)}">@${esc(p.name)}</button>`).join(''));
}

/**
 * 先說清楚會失去什麼再移出；正在發言或 Pair 的人本來就不能移出，直接講原因
 * @param {string} id
 */
async function removeSeat(id) {
  const p = state.participants.find((x) => x.id === id);
  if (!p) return;
  if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
  if (state.pair && [state.pair.driver, state.pair.navigator].includes(p.name)) throw new Error(`@${p.name} 正在 Pair，先按「結束 Pair」`);
  const yes = await askConfirm({
    tag: '他在這場的記憶會消失', tone: 'danger', title: `把 @${p.name} 移出會議？`, ok: '移出',
    points: [
      { label: '會消失', tone: 'lose', text: '他對這場會議的記憶。再拉他進來，要從頭讀這場的發言，會多用額度。' },
      { label: '會留下', tone: 'keep', text: '他講過的話、決議桌上的做法，結束會議時一樣算戰績。' },
      { label: '只是想省額度', text: '可以按取消，改用「改旁聽」，他會留在會議室但不主動發言。' },
    ],
  });
  if (yes) await api('/api/participants/remove', { id });
}

$('participants').addEventListener('click', (e) => {
  const fresh = e.target.closest('[data-fresh]')?.dataset.fresh;
  if (fresh) return api('/api/participants/fresh', { id: fresh }).catch(showError);
  const mute = e.target.closest('[data-mute]');
  if (mute) return api('/api/participants/mute', { id: mute.dataset.mute, muted: mute.dataset.muted !== 'true' }).catch(showError);
  const usual = e.target.closest('[data-usual]')?.dataset.usual;
  if (usual) return saveUsual(usual).catch(showError);
  const id = e.target.closest('[data-remove]')?.dataset.remove;
  if (id) removeSeat(id).catch(showError);
});
