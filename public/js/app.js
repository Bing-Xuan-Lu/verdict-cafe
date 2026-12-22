let state = { participants: [], messages: [], running: false, status: '', topic: '' };
let renderedCount = -1;
let sending = false;

/**
 * @param {number} ms
 */
function timeOf(ms) {
  return new Date(ms).toLocaleTimeString('zh-TW', { hour12: false });
}

/**
 * @param {number} n
 */
function fmtTokens(n) {
  if (!n) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "k";
  return String(n);
}

/**
 * @param {object} u
 * @param {string} [whose] 整場合計只有 Claude 報得出金額，要標明才不會被當成全部 AI 的總和
 */
function fmtUsage(u, whose = "") {
  if (!u || (!u.context && !u.output)) return "";
  const cost = u.costUsd != null ? `｜${whose}約 US$${u.costUsd.toFixed(u.costUsd < 0.1 ? 3 : 2)}（照 API 價格估計）` : "";
  return `${fmtUsageShort(u)}${cost}`;
}

/**
 * 重複讀取的單價低很多，跟新讀的混成一個數字會看起來像燒了很多
 * @param {object} u
 */
function fmtUsageShort(u) {
  if (!u?.context && !u?.output) return '';
  const again = u.cacheRead ? `｜重複讀 ${fmtTokens(u.cacheRead)}` : '';
  return `新讀 ${fmtTokens(Math.max(0, u.context - (u.cacheRead || 0)))}｜輸出 ${fmtTokens(u.output)}${again}`;
}

/**
 * @param {number} ms
 */
function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return [h && `${h} 小時`, (h || m) && `${m} 分`, !h && `${s % 60} 秒`].filter(Boolean).join(' ');
}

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

/** 機台上的「上下文 N 萬／視窗 M 萬」；還沒發言過就不顯示 */
function contextLine(p) {
  if (p.lastContext == null) return '';
  const wan = (n) => (n / 10000).toFixed(1);
  const window = p.contextWindow ? `視窗 ${wan(p.contextWindow)} 萬` : '視窗不明';
  const title = `上次發言帶進去的上下文；到 ${wan(p.contextWarnAt)} 萬就標紅`;
  return `<div class="${contextFull(p) ? 'context-hot' : ''}" title="${title}">上下文 ${wan(p.lastContext)} 萬／${window}${contextFull(p) ? '，快滿了' : ''}</div>`;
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
    <div class="person ${p.busy ? 'busy' : ''} ${contextFull(p) ? 'context-full' : ''} ${p.muted ? 'muted' : ''}">
      <div class="screen"><span class="seat-no">${String(i + 1).padStart(2, '0')}</span>${makeAvatar(p.name)}</div>
      <div class="info">
        <div class="name" title="${esc(p.dir)}">@${esc(p.name)}</div>
        <div class="state">${esc(seatState(p))}</div>
      </div>
      <div class="meter"><span data-clock="${p.id}"></span><span title="${esc(fmtUsage(p.usage))}">${fmtUsageShort(p.usage)}</span></div>
      <div class="more">
        <div>${esc(engineLabel(p.engine))}｜${esc((p.modelLabel || '預設').replace('（會議室建議）', ''))}</div>
        ${p.role ? `<div title="${esc(p.role)}">${esc(p.role)}</div>` : ''}
        ${p.sourceTitle ? `<div title="${esc(p.sourceTitle)}">帶入摘要：${esc(p.sourceTitle)}${source}</div>` : ''}
        ${p.handoff ? '<div>下次發言靠共識接續</div>' : ''}
        ${p.mcp?.length ? `<div>MCP：${esc(p.mcp.join('、'))}</div>` : ''}
        ${contextLine(p)}
      </div>
      <div class="acts">
        <button class="x" data-remove="${p.id}" aria-label="移出 @${esc(p.name)}">✕ 移出</button>
        <button class="x" data-card="${p.id}" title="存成會員卡，下次勾選就能入座" aria-label="存會員卡：@${esc(p.name)}">★ 存會員卡</button>
        <button class="x" data-mute="${p.id}" data-muted="${p.muted}" title="${p.muted ? '取消旁聽，全員發問時一起回答' : '改成旁聽：留在會議室，但你 @ 他才發言，比較省額度'}" aria-label="${p.muted ? '取消旁聽' : '改旁聽'}：@${esc(p.name)}">${p.muted ? '🔇 取消旁聽' : '🔊 改旁聽'}</button>
        ${p.turns && !p.handoff ? `<button class="x" data-fresh="${p.id}" title="換新對話：丟掉舊對話，下次發言只帶決議桌的共識和寫過的報告（上下文快滿時用）" aria-label="換新對話：@${esc(p.name)}">↻ 換新對話</button>` : ''}
      </div>
    </div>`;
}

function renderParticipants() {
  setHtml($('participants'), state.participants.map(seatHtml).join('') || '<div class="empty">還沒有 AI 上機。</div>');
  tickSeats();
  setHtml($('chips'), state.participants.map((p) => `<button data-chip="${esc(p.name)}">@${esc(p.name)}</button>`).join(''));
}

const START_CARD = `<div class="start-card">
  <h2>先拉一個專案進來</h2>
  <p>選一個最近用過的專案，它的 AI 就會入座，看著自己的程式碼回答你。</p>
  <button type="button" class="primary" data-start>選專案</button>
  <p class="start-next">入座後就能發問；想聽不同意見，再多拉幾個。</p></div>`;
const READY_CARD = `<div class="start-card ready">
  <h2>現在可以發問了</h2>
  <p>在下面輸入問題，全員都會回答；只想問一位，就先按他的名字。</p></div>`;

/**
 * 會議走到哪一步，決定畫面露出哪些東西：empty 還沒人入座、ready 有人但還沒開始談、talk 談過了
 * @returns {'empty'|'ready'|'talk'}
 */
function stageOf() {
  if (state.desk?.length || state.messages.some((m) => m.kind === 'host' || m.kind === 'ai')) return 'talk';
  return state.participants.length ? 'ready' : 'empty';
}

function applyStage() {
  const before = document.body.dataset.stage;
  const real = stageOf();
  // 引導要指給使用者看的東西，平常可能還沒出現
  const stage = tourIndex >= 0 ? 'talk' : real;
  document.body.dataset.stage = stage;
  if (stage !== 'talk' && !$('desk').hidden) showView('talk');
  const locked = !state.participants.length;
  $('textInput').disabled = locked;
  $('textInput').placeholder = locked ? '先按上面的「＋ 拉 AI 進來」，才能發問' : '輸入問題。按上面的名字指定問誰，沒指定就全員回答（Ctrl+Enter 送出）';
  if (before === 'empty' && real === 'ready' && joining) $('textInput').focus();
}

/**
 * @param {object} m
 */
function messageHtml(m) {
  if (m.kind === 'system') return `<div class="sys ${m.desk?.act === 'decide' ? 'ruling-note' : ''}" data-msg="${m.id}">${withCode(m.text)}${m.overLimit ? '<button type="button" class="primary raise" data-raise>調高上限</button>' : ''}</div>`;
  const isHost = m.kind === 'host';
  const who = isHost ? (m.pasted ? '主持人（貼上別的 AI 寫的）' : '主持人') : m.from;
  return `<div class="msg ${m.kind}${m.pasted ? ' pasted' : ''}" data-msg="${m.id}">
    ${makeAvatar(who, isHost)}
    <div><div class="meta"><b>${esc(who)}</b>${timeOf(m.time)}</div>
    <div class="bubble">${flowHtml(m.flow)}${renderMarkdown(m.text)}</div>${m.usage ? `<div class="usage">${fmtUsage(m.usage)}</div>` : ''}</div></div>`;
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const stage = stageOf();
  const html = (stage === 'empty' ? START_CARD : state.messages.map(messageHtml).join('') + (stage === 'ready' ? READY_CARD : ''))
    + (state.status ? `<div class="typing">${esc(state.status)}</div>` : '');
  if (!setHtml(box, html)) return;
  if (nearBottom || renderedCount !== state.messages.length) box.scrollTop = box.scrollHeight;
  renderedCount = state.messages.length;
  drawMermaid();
}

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

/**
 * 有 AI 申請讀寫時跳出權限框，一次處理一個
 */
function renderPermission() {
  const dlg = $('permDlg');
  const list = state.pending || [];
  const r = list[0];
  document.title = r ? `（等你決定）${shopName()}` : shopName();
  if (!r) {
    if (dlg.open) dlg.close();
    dlg.dataset.id = '';
    return;
  }
  if (dlg.open && dlg.dataset.id === r.id) return;
  dlg.dataset.id = r.id;
  const isWrite = r.kind === 'write';
  $('permTitle').textContent = isWrite ? `@${r.name} 想${r.exists ? '覆寫' : '新增'}這個檔案：` : `@${r.name} 想讀取這個資料夾：`;
  $('permPath').textContent = r.path;
  $('permContent').hidden = !isWrite;
  $('permContent').textContent = r.content || '';
  $('permSession').textContent = isWrite ? '允許，這場會議寫到這個資料夾都不再問' : '允許，這場會議都不再問';
  $('permMore').textContent = [
    isWrite && r.exists ? '覆寫前會把舊版備份到會議室的 data/backups。' : '',
    list.length > 1 ? `後面還有 ${list.length - 1} 個申請。` : '',
  ].filter(Boolean).join('');
  if (!dlg.open) dlg.showModal();
}

const STEPS = { waiting: '還沒開始', running: '進行中', paused: '暫停中', ended: '已結束', offline: '斷線了' };
let offline = false;
let thinkingSince = {};

/**
 * 會議現在在哪一步，以及一句話講清楚在等誰
 */
function meetingStatus() {
  const { messages, participants, pending = [] } = state;
  const last = messages[messages.length - 1];
  const rounds = messages.filter((m) => m.kind === 'host').length;
  const since = {};
  for (const p of participants) if (p.busy && !p.queued) since[p.id] = thinkingSince[p.id] || p.busySince || Date.now();
  thinkingSince = since;
  if (offline) return ['offline', '跟會議室斷線了，可能已經被關掉；雙擊 start.bat 可以重新打開'];
  if (pending.length) return ['paused', `等你同意：@${pending[0].name} 想${pending[0].kind === 'read' ? '讀取' : '寫入'} ${pending[0].path}`];
  if (state.running) {
    const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
    const verb = (p) => (/整理決議中/.test(state.status) ? '正在寫決議' : p.activity ? `正在${p.activity}` : '正在想');
    const thinking = participants.filter((p) => since[p.id]).map((p) => `@${p.name}（${clock(Date.now() - since[p.id])}）${verb(p)}`).join('、');
    const queued = participants.filter((p) => p.queued).map((p) => `@${p.name}`).join('、');
    const doing = [thinking, queued && `${queued} 在排隊`].filter(Boolean).join('，');
    return ['running', `第 ${rounds} 輪，${doing || '正在換下一位'}`];
  }
  if (/的決議已寫入/.test(last?.text || '')) return ['ended', '決議已寫好，會議室還開著，可以關掉了'];
  if (!rounds) return ['waiting', participants.length ? `${participants.length} 位 AI 已入座，等你問第一個問題` : '還沒有 AI 入座'];
  const minutes = Math.floor((Date.now() - last.time) / 60000);
  const how = last.text === '主持人停止了這一輪' ? '被按了停止' : last.kind === 'system' && /暫停|這一輪沒有開始/.test(last.text) ? '自動暫停了，原因寫在對話最下面' : '大家都講完了';
  return ['paused', `第 ${rounds} 輪${how}，停了 ${minutes < 1 ? '不到 1' : minutes} 分鐘。在下面提問就會繼續`];
}

function renderMeetingStatus() {
  const [step, text] = meetingStatus();
  const box = $('meetStatus');
  box.className = `meet-status ${step}`;
  const html = `<b>${STEPS[step]}</b><p>${esc(text)}</p>`;
  if (box.innerHTML !== html) box.innerHTML = html;
}

function render() {
  applyStage();
  renderMeetingStatus();
  renderParticipants();
  renderMembers();
  topicField.sync();
  reqField.sync();
  refreshJoin();
  syncLimits();
  renderAccess();
  renderPermission();
  renderMessages();
  renderDeskView();
  const used = fmtUsage(state.usage, 'Claude 部分');
  $('totalUsage').textContent = used && `本場 ${fmtUsageShort(state.usage)}`;
  $('totalUsage').title = used;
  $('usageTip').hidden = !used;
  $('status').textContent = state.running ? (state.status || '進行中…') : '';
  $('stopBtn').disabled = !state.running;
  $('sendBtn').disabled = state.running || sending || !state.participants.length;
  $('endBtn').disabled = state.running;
  placeTip();
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    state = JSON.parse(ev.data);
    offline = false;
    render();
  };
  es.addEventListener('closed', () => {
    es.close();
    clearInterval(statusTimer);
    document.body.innerHTML = '<p class="closed">會議室已關閉，可以關掉這個分頁。<br>要再開會，雙擊 start.bat，或請 AI 幫你開。</p>';
  });
  es.onerror = () => {
    offline = true;
    renderMeetingStatus();
  };
}

async function send() {
  const text = $('textInput').value.trim();
  if (!text || sending || state.running) return;
  sending = true;
  clampTurns();
  $('sendBtn').disabled = true;
  try {
    await flushSettings();
    await api('/api/send', {
      text,
      mode: $('modeSel').value,
      length: $('lengthSel').value,
      rounds: Number($('roundsInput').value) || 1,
      maxTurns: Number($('maxInput').value) || 8,
      ...limitValues(),
      lite: $('liteChk').checked,
      pasted: $('pastedChk').checked,
    });
    $('textInput').value = '';
    $('pastedChk').checked = false;
    for (const id of Object.keys(LIMIT_INPUTS)) delete $(id).dataset.dirty;
    renderSendMore();
  } catch (e) {
    showError(e);
  } finally {
    sending = false;
    render();
  }
}

const SAVED = ['modeSel', 'lengthSel', 'roundsInput', 'maxInput'];
const LIMIT_INPUTS = { roundTokensInput: 'roundTokens', meetingTokensInput: 'meetingTokens' };

/** 要送出的上限，以畫面上的數字為準 */
const limitValues = () => Object.fromEntries(Object.entries(LIMIT_INPUTS).map(([id, key]) => [key, tokensOf(id)]));

/**
 * 上限記在會議上，AI 主持也可能改過；使用者正在改、還沒送出的那一格不能蓋掉
 */
function syncLimits() {
  for (const [id, key] of Object.entries(LIMIT_INPUTS)) {
    const box = $(id);
    if (!state.limits || box.dataset.dirty) continue;
    box.value = state.limits[key] / 1000;
  }
  renderSendMore();
}

/** 打開「進階發言設定」，直接停在要改的那一格 */
function openLimits() {
  $('sendMore').hidden = false;
  $('sendMoreBtn').setAttribute('aria-expanded', 'true');
  const used = (state.usage?.context || 0) + (state.usage?.output || 0);
  const box = $(tokensOf('meetingTokensInput') && used >= tokensOf('meetingTokensInput') ? 'meetingTokensInput' : 'roundTokensInput');
  box.focus();
  box.select();
}

/**
 * 欄位以 k 為單位；清空時用預設值，不能當成 0，不然會變成不限
 * @param {string} id
 */
function tokensOf(id) {
  const box = $(id);
  return Math.max(0, Number(box.value === '' ? box.defaultValue : box.value) || 0) * 1000;
}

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

const TYPICAL_TURN_TOKENS = 300000;

/**
 * 把用量上限換算成大約夠幾則發言；這場還沒有人發言時用常見值估
 * @param {number} limit
 */
function turnsNote(limit) {
  if (!limit) return '，不限';
  const used = state.messages.filter((m) => m.kind === 'ai' && m.usage).map((m) => (m.usage.context || 0) + (m.usage.output || 0)).filter(Boolean);
  const perTurn = used.length ? used.reduce((sum, n) => sum + n, 0) / used.length : TYPICAL_TURN_TOKENS;
  const turns = Math.round(limit / perTurn);
  return turns ? `，約夠 ${turns} 則` : '，不到 1 則';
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

/**
 * 進階發言設定收起來時，標出哪幾項不是預設值；上次改過的會記住，不標使用者不會發現還在生效
 */
function renderSendMore() {
  const blind = $('modeSel').value === 'blind';
  const isDefault = (id) => $(id).value === $(id).defaultValue;
  const limitText = (id) => (tokensOf(id) ? `上限 ${tokensOf(id) / 1000}k` : '不限');
  $('roundsInput').disabled = blind;
  $('roundTokensNote').textContent = turnsNote(tokensOf('roundTokensInput'));
  $('meetingTokensNote').textContent = turnsNote(tokensOf('meetingTokensInput'));
  $('roundsNote').hidden = !blind;
  const changed = [
    !blind && !isDefault('roundsInput') && `每人答 ${$('roundsInput').value} 次`,
    !isDefault('maxInput') && `最多 ${$('maxInput').value} 則`,
    !isDefault('roundTokensInput') && `這次用量${limitText('roundTokensInput')}`,
    !isDefault('meetingTokensInput') && `整場用量${limitText('meetingTokensInput')}`,
    $('liteChk').checked && '只是問問題',
    $('pastedChk').checked && '貼上別的 AI 寫的',
  ].filter(Boolean);
  $('sendMoreState').textContent = changed.length ? `：${changed.join('、')}` : '';
  $('sendMoreBtn').classList.toggle('keep-visible', changed.length > 0);
}

/** 會議內容消失後還找得到什麼；只有 AI 發過言的會議才會留下紀錄 */
function replayNote() {
  return state.messages.some((m) => m.kind === 'ai')
    ? '整場發言會自動存進會議室的 data/replays/，保留 14 天後刪除。'
    : '還沒有 AI 發過言，這場不會留下紀錄。';
}

/** 結案前就清空或關閉，不會有決議檔 */
function decisionNote() {
  return meetingStatus()[0] === 'ended'
    ? '已經寫好的決議檔（data/meetings/）不受影響。'
    : '這場還沒按「結束會議」，不會有決議檔。';
}

async function clearMeeting() {
  if (state.running) return showError(new Error('會議進行中，先按停止再清空'));
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: '清空這場會議？', ok: '清空會議', offerExport: state.messages.length > 0,
    points: [
      { label: '會消失', tone: 'lose', text: '畫面上所有發言、決議桌上的每一件，還有 AI 在這場會議裡的記憶。' },
      { label: '會留下', tone: 'keep', text: '與會者、議題和原始需求檔。' },
      { label: '紀錄', text: `${replayNote()}${decisionNote()}` },
    ],
  });
  if (!yes) return;
  await api('/api/clear', {});
  toast('會議已清空，與會者還在');
}

async function closeRoom() {
  const empty = !state.messages.length && !state.participants.length;
  const yes = await askConfirm({
    tag: empty ? '沒有內容會不見' : '會消失，不能復原', tone: empty ? 'safe' : 'danger', title: '關閉會議室？', ok: '關閉會議室', offerExport: state.messages.length > 0,
    points: empty ? [{ label: '現在', text: '會議室是空的，可以放心關。要再開會，雙擊 start.bat。' }] : [
      { label: '會消失', tone: 'lose', text: `與會者、議題、畫面上所有發言和決議桌。${state.running ? '正在發言的 AI 也會停掉。' : ''}` },
      { label: '紀錄', text: `${replayNote()}${decisionNote()}` },
    ],
  });
  if (yes) await api('/api/shutdown', { force: true });
}

async function endMeeting() {
  if (!state.participants.length) return showError(new Error('還沒有與會者，沒有東西可以寫進決議'));
  const open = (state.desk || []).filter((x) => !x.decision).length;
  const decided = (state.desk || []).length - open;
  const picked = await askConfirm({
    tag: '會存檔，不會消失', tone: 'safe', title: '結束會議', ok: '直接結束，不用 AI', alt: '請 AI 整理後結束',
    points: [
      { label: '直接結束', tone: 'keep', text: decided ? `會議室把決議桌上你決定的 ${decided} 件寫成決議檔，馬上好，不用額度。` : '決議桌上還沒有你決定的事，決議檔只會有發言紀錄和戰績。不用額度。' },
      { label: '請 AI 整理', text: '每位 AI 各寫一份決議和待辦清單，要等幾分鐘，會用到額度。有重點沒排上決議桌，或想要待辦清單時才需要。' },
      { label: '兩種都會', text: '存進會議室的 data/meetings/、累計戰績。發言和與會者都還在，之後想繼續問也可以。' },
      ...(open ? [{ label: '提醒', tone: 'lose', text: `決議桌還有 ${open} 件沒決定，會列在「還沒決定」。` }] : []),
    ],
  });
  if (!picked) return;
  await flushSettings();
  await api('/api/end', { byAi: picked === 'alt' });
  toast(picked === 'alt' ? 'AI 開始整理決議，寫好會列在對話裡' : '決議檔的位置列在對話最下面', 'info');
  showView('talk');
}

$('manageMenu').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-uimode]');
  if (btn) applyUiMode(btn.dataset.uimode);
});
$('sendMoreBtn').addEventListener('click', () => {
  const open = $('sendMore').hidden;
  $('sendMore').hidden = !open;
  $('sendMoreBtn').setAttribute('aria-expanded', open);
});
document.querySelector('.composer').addEventListener('input', (e) => {
  if (e.target.id in LIMIT_INPUTS) e.target.dataset.dirty = '1';
  renderSendMore();
});
$('sendBtn').addEventListener('click', send);
$('stopBtn').addEventListener('click', () => api('/api/stop', {}).catch(showError));
$('clearBtn').addEventListener('click', () => clearMeeting().catch(showError));
$('shutdownBtn').addEventListener('click', () => closeRoom().catch(showError));
$('endBtn').addEventListener('click', () => endMeeting().catch(showError));
$('messages').addEventListener('click', (e) => {
  if (e.target.closest('[data-start]')) openJoin();
  if (e.target.closest('[data-raise]')) openLimits();
});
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
$('participants').addEventListener('click', (e) => {
  const fresh = e.target.closest('[data-fresh]')?.dataset.fresh;
  if (fresh) return api('/api/participants/fresh', { id: fresh }).catch(showError);
  const mute = e.target.closest('[data-mute]');
  if (mute) return api('/api/participants/mute', { id: mute.dataset.mute, muted: mute.dataset.muted !== 'true' }).catch(showError);
  const card = e.target.closest('[data-card]')?.dataset.card;
  if (card) return saveMember(card).catch(showError);
  const id = e.target.closest('[data-remove]')?.dataset.remove;
  if (id) api('/api/participants/remove', { id }).catch(showError);
});
$('chips').addEventListener('click', (e) => {
  const name = e.target.closest('[data-chip]')?.dataset.chip;
  if (!name) return;
  const ta = $('textInput');
  ta.value = `@${name} ${ta.value}`.trimEnd() + ' ';
  ta.focus();
});
$('textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
});
