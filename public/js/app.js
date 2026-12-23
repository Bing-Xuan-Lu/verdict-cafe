let state = { participants: [], messages: [], running: false, status: '', topic: '' };

const STEPS = { waiting: '還沒開始', running: '進行中', paused: '暫停中', ended: '已結束', offline: '斷線了' };
let offline = false;
/** 使用者離開分頁時 AI 還在講 */
let awaited = false;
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
  if (pending.length) return ['paused', `等你同意：@${pending[0].name} 想${CHANGE_ASKS[pending[0].kind]?.verb || (pending[0].kind === 'read' ? '讀取' : '寫入')} ${pending[0].path}`];
  if (state.running) {
    const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
    const verb = (p) => (/整理決議中/.test(state.status) ? '正在寫決議' : p.activity ? `正在${p.activity}` : '正在想');
    const thinking = participants.filter((p) => since[p.id]).map((p) => `@${p.name}（${clock(Date.now() - since[p.id])}）${verb(p)}`).join('、');
    const queued = participants.filter((p) => p.queued).map((p) => `@${p.name}`).join('、');
    const doing = [thinking, queued && `${queued} 在排隊`].filter(Boolean).join('，');
    return ['running', `${state.pair ? pairStepName(state.pair) : `第 ${rounds} 輪`}，${doing || '正在換下一位'}`];
  }
  if (state.pair) return ['paused', pairStatus(state.pair)];
  if (state.concluded) return ['ended', '決議已寫好，會議室還開著，可以關掉了'];
  if (!rounds) return ['waiting', participants.length ? `${participants.length} 位 AI 已入座，等你問第一個問題` : '還沒有 AI 入座'];
  const minutes = Math.floor((Date.now() - last.time) / 60000);
  const how = last.text === '主持人停止了這一輪' ? '被按了停止' : last.kind === 'system' && /暫停|這一輪沒有開始/.test(last.text) ? '自動暫停了，原因寫在對話最下面' : '大家都講完了';
  return ['paused', `第 ${rounds} 輪${how}，停了${minutes < 1 ? '不到 1' : ` ${minutes}`} 分鐘。在下面提問就會繼續`];
}

function renderMeetingStatus() {
  const [step, text] = meetingStatus();
  const box = $('meetStatus');
  const calling = !offline && !state.running && (state.pending?.length || state.pair);
  box.className = `meet-status ${step}${calling ? ' calling' : ''}`;
  const html = `<b>${STEPS[step]}</b><p>${esc(text)}</p>`;
  if (box.innerHTML !== html) box.innerHTML = html;
}

/**
 * 使用者切到別的視窗時，用分頁標題告訴他輪到他了
 */
function renderTitle() {
  if (state.running) awaited = document.hidden;
  const over = document.hidden && awaited && !state.running;
  const call = state.pending?.length ? '等你決定' : over ? (state.pair ? '輪到你了' : '講完了') : '';
  document.title = `${call && `（${call}）`}${shopName()}`;
}

function render() {
  document.body.classList.toggle('talking', state.running);
  applyStage();
  renderMeetingStatus();
  renderParticipants();
  topicField.sync();
  reqField.sync();
  refreshJoin();
  syncLimits();
  renderAccess();
  renderPermission();
  renderPair();
  renderMessages();
  renderDeskView();
  const used = fmtUsage(state.usage);
  const cap = state.limits?.meetingTokens;
  $('totalUsage').textContent = used && `本場${used}${cap ? `／上限 ${fmtTokens(cap)}` : ''}`;
  $('totalUsage').title = fmtUsageDetail(state.usage, 'Claude 部分');
  $('usageTip').hidden = !used;
  $('stopBtn').disabled = !state.running;
  $('sendBtn').disabled = (state.running && !state.pair) || sending || !state.participants.length;
  $('endBtn').disabled = state.running;
  placeTip();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) awaited = state.running;
  renderTitle();
});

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

