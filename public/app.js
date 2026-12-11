const $ = (id) => document.getElementById(id);
let projects = [];
let state = { participants: [], messages: [], running: false, status: '', topic: '' };
let renderedCount = -1;

/**
 * @param {string} url
 * @param {object} [body]
 */
async function api(url, body) {
  const res = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/**
 * @param {Error} e
 */
function showError(e) {
  alert(e.message);
}

/**
 * @param {string} s
 */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const mermaidCache = new Map();
let mermaidSeq = 0;

if (window.mermaid) {
  window.mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', theme: 'neutral',
    fontFamily: getComputedStyle(document.body).fontFamily,
    flowchart: { htmlLabels: false, wrappingWidth: 220 },
  });
}

/**
 * @param {string} code
 */
function mermaidBox(code) {
  const src = code.trim();
  const cached = mermaidCache.get(src);
  if (cached) return `<div class="mermaid-box">${cached}</div>`;
  return `<div class="mermaid-box pending" data-src="${esc(src)}"><pre><code>${esc(src)}</code></pre></div>`;
}

async function drawMermaid() {
  if (!window.mermaid) return;
  const list = $('messages');
  const stickToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const pending = document.querySelectorAll('.mermaid-box.pending');
  for (const box of pending) {
    const src = box.dataset.src;
    box.classList.remove('pending');
    try {
      const { svg } = await window.mermaid.render(`mmd${++mermaidSeq}`, src);
      mermaidCache.set(src, svg);
      box.innerHTML = svg;
    } catch (e) {
      mermaidCache.set(src, `<pre><code>${esc(src)}</code></pre><div class="mermaid-err">流程圖語法有誤，顯示原始碼</div>`);
      box.innerHTML = mermaidCache.get(src);
    }
  }
  if (pending.length && stickToBottom) list.scrollTop = list.scrollHeight;
}

/**
 * @param {string} text
 */
function renderMarkdown(text) {
  const names = state.participants.map((p) => p.name).sort((a, b) => b.length - a.length);
  const inline = (s) => {
    let out = esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    for (const n of names) {
      const re = new RegExp(`@${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');
      out = out.replace(re, (m) => `<span class="mention">${m}</span>`);
    }
    return out;
  };
  const blocks = String(text).split(/```/);
  return blocks.map((block, i) => {
    if (i % 2 === 1) {
      const lang = (block.match(/^(\w*)\n/) || [])[1];
      const code = block.replace(/^\w*\n/, '');
      if (lang === 'mermaid') return mermaidBox(code);
      return `<pre><code>${esc(code)}</code></pre>`;
    }
    let html = '';
    let inList = false;
    for (const raw of block.split('\n')) {
      const line = raw.trimEnd();
      const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)$/);
      if (li) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inline(li[1])}</li>`;
        continue;
      }
      if (inList) { html += '</ul>'; inList = false; }
      const hd = line.match(/^#{1,6}\s+(.*)$/);
      if (hd) html += `<h4>${inline(hd[1])}</h4>`;
      else if (line.trim()) html += `<p>${inline(line)}</p>`;
    }
    if (inList) html += '</ul>';
    return html;
  }).join('');
}

/**
 * @param {number} ms
 */
function timeOf(ms) {
  return new Date(ms).toLocaleTimeString('zh-TW', { hour12: false });
}

/**
 * @param {number} ms
 */
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return `${m} 分鐘前`;
  if (m < 1440) return `${Math.round(m / 60)} 小時前`;
  return `${Math.round(m / 1440)} 天前`;
}

async function loadEngines() {
  const engines = await api('/api/engines');
  const installed = engines.filter((e) => e.installed);
  const usable = installed.filter((e) => e.supported && e.runnable && e.loggedIn);
  const broken = installed.filter((e) => !e.runnable || !e.loggedIn);
  const optionOf = (e) => {
    if (!e.runnable) return `<option value="${e.id}" disabled title="${esc(e.error)}">${esc(e.label)}（找到了但無法執行）</option>`;
    if (!e.loggedIn) return `<option value="${e.id}" disabled title="${esc(e.error)}">${esc(e.label)}（${esc(e.authLabel || '沒登入')}：${esc(e.error.match(/請(.+?)後重新啟動/)?.[1] || '請先登入')}）</option>`;
    if (!e.supported) return `<option value="${e.id}" disabled>${esc(e.label)}（已安裝，會議室還不支援）</option>`;
    return `<option value="${e.id}">用 ${esc(e.label)} 參加</option>`;
  };
  $('engineSel').innerHTML = [...usable, ...installed.filter((e) => !usable.includes(e))].map(optionOf).join('');
  engineList = engines;
  syncModelsToEngine();
  if (!usable.length) {
    $('joinBtn').disabled = true;
    const brokenMsg = broken.map((e) => `${e.label}（${e.path}）：${e.error}`).join('\n');
    showError(new Error(brokenMsg
      ? `這台電腦的 AI 都還不能用，處理好再重新啟動會議室：\n${brokenMsg}`
      : '找不到 claude、agy 或 codex 指令。請先安裝並登入其中一個，再重新啟動會議室。'));
  }
}

async function loadProjects() {
  projects = await api('/api/projects');
  const sel = $('projectSel');
  sel.innerHTML = '<option value="">— 選擇最近用過的專案 —</option>' +
    projects.map((p, i) => `<option value="${i}">${p.engine === 'claude' ? '' : `[${p.engine === 'agy' ? 'agy' : 'Codex'}] `}${esc(p.name)}（${ago(p.mtime)}）</option>`).join('');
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
 */
function fmtUsage(u) {
  if (!u || (!u.context && !u.output)) return "";
  const cost = u.costUsd != null ? `｜約 US$${u.costUsd.toFixed(u.costUsd < 0.1 ? 3 : 2)}` : "";
  const cache = u.cacheRead ? `（cache ${fmtTokens(u.cacheRead)}）` : "";
  return `載入 ${fmtTokens(u.context)}${cache}｜輸出 ${fmtTokens(u.output)}${cost}`;
}

async function onSessionChange() {
  const p = projects[$("projectSel").value];
  const id = $("sessionSel").value;
  const box = $("estimate");
  box.className = "estimate";
  if (!id || !p) {
    box.textContent = id === "" && p ? "新 session 不帶舊對話，每次發言只載入會議內容和它自己讀的程式碼。" : "";
    return;
  }
  box.textContent = "估算中…";
  try {
    const est = await api("/api/estimate", { engine: p.engine, id });
    const heavy = est.perTurn >= 100000;
    box.className = "estimate" + (heavy ? " heavy" : "");
    box.textContent = `帶入這場對話，每次發言約載入 ${fmtTokens(est.perTurn)} token（${est.method}）。` +
      (heavy ? "對話很長，只是問現況時建議改用新 session。" : "");
  } catch (e) {
    box.textContent = "";
  }
}

function onProjectChange() {
  $('estimate').textContent = '';
  const p = projects[$('projectSel').value];
  const sel = $('sessionSel');
  sel.innerHTML = '<option value="">新 session（不帶對話上下文）</option>';
  if (!p) return;
  $('dirInput').value = p.cwd;
  if ([...$('engineSel').options].some((o) => o.value === p.engine && !o.disabled)) $('engineSel').value = p.engine;
  syncModelsToEngine();
  $('nameInput').placeholder = `與會名稱（預設 ${p.name}）`;
  sel.innerHTML += p.sessions.map((s) =>
    `<option value="${s.id}">${esc(s.title)}｜${ago(s.mtime)}｜${(s.size / 1048576).toFixed(1)}MB</option>`).join('');
  syncSessionsToEngine();
}

const ENGINE_LABEL = { claude: 'Claude', agy: 'agy', codex: 'Codex' };
let engineList = [];

/**
 * 模型與 Advisor 清單跟著參加方式換成那家 AI 提供的
 */
function syncModelsToEngine() {
  const engine = $('engineSel').value;
  const models = engineList.find((e) => e.id === engine)?.models;
  const mark = (value) => (models && value === models.recommended ? '（會議室建議）' : '');
  const keep = $('modelSel').value;
  $('modelSel').innerHTML = models
    ? `<option value="">${esc(models.defaultLabel)}${mark('')}</option>` + models.options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}${mark(o.value)}</option>`).join('')
    : '<option value="">預設</option>';
  const sameEngine = $('modelSel').dataset.engine === engine;
  $('modelSel').value = sameEngine && [...$('modelSel').options].some((o) => o.value === keep) ? keep : models?.recommended || '';
  $('modelSel').dataset.engine = engine;
  const advisors = models?.advisors || [];
  $('advisorSel').innerHTML = advisors.length
    ? '<option value="">Advisor：不用</option>' + advisors.map((o) => `<option value="${esc(o.value)}">Advisor：${esc(o.label)}</option>`).join('')
    : `<option value="">Advisor：只有 Claude 能用</option>`;
  $('advisorSel').disabled = !advisors.length;
}

/**
 * 舊對話只能由產生它的 AI 接續；參加方式跟專案的 AI 不同時，把舊對話鎖起來只留新 session
 */
function syncSessionsToEngine() {
  const p = projects[$('projectSel').value];
  const sel = $('sessionSel');
  if (!p) return;
  const mismatch = p.engine !== $('engineSel').value;
  [...sel.options].forEach((o) => { if (o.value) o.disabled = mismatch; });
  sel.options[0].text = mismatch
    ? `新 session（這些是 ${ENGINE_LABEL[p.engine]} 的對話，用 ${ENGINE_LABEL[$('engineSel').value] || $('engineSel').value} 參加只能開新的）`
    : '新 session（不帶對話上下文）';
  if (mismatch && sel.value) {
    sel.value = '';
    onSessionChange();
  }
}

async function join() {
  const dir = $('dirInput').value.trim();
  if (!dir) return showError(new Error('先選專案或輸入資料夾'));
  const sel = $('sessionSel');
  const sessionId = sel.value || null;
  const sessionTitle = sessionId ? sel.options[sel.selectedIndex].text.split('｜')[0] : '';
  const sessionEngine = sessionId ? projects[$('projectSel').value]?.engine || null : null;
  try {
    const modelSel = $('modelSel');
    await api('/api/participants', {
      dir, name: $('nameInput').value.trim(), sessionId, sessionTitle, sessionEngine, engine: $('engineSel').value,
      model: modelSel.value, modelLabel: modelSel.options[modelSel.selectedIndex]?.text || '', advisor: $('advisorSel').disabled ? '' : $('advisorSel').value,
    });
    $('nameInput').value = '';
    $('projectSel').value = '';
    $('dirInput').value = '';
    onProjectChange();
  } catch (e) { showError(e); }
}

function renderParticipants() {
  $('participants').innerHTML = state.participants.length
    ? state.participants.map((p) => `
      <div class="person ${p.busy ? 'busy' : ''}">
        ${makeAvatar(p.name)}
        <div class="info">
          <div class="name">@${esc(p.name)} <span class="engine ${p.engine}">${({ claude: 'Claude', agy: 'agy', codex: 'Codex' })[p.engine] || p.engine}</span></div>
          <div class="dir" title="${esc(p.dir)}">${esc(p.dir)}</div>
          <div class="src">${p.sourceSession ? '帶入：' + esc(p.sourceTitle || p.sourceSession) : '新 session'}${p.turns ? `｜發言 ${p.turns} 次` : ''}</div>
          <div class="src">模型：${esc(p.modelLabel || '預設')}${p.advisor ? `｜Advisor：${esc(p.advisor)}` : ''}</div>
          ${p.usage && p.usage.context ? `<div class="src">${fmtUsage(p.usage)}</div>` : ''}
        </div>
        <button class="x" data-remove="${p.id}" title="移出會議">✕</button>
      </div>`).join('')
    : '<div class="empty" style="margin-top:20px">還沒有人，從上面加入專案</div>';
  $('chips').innerHTML = state.participants.map((p) => `<button data-chip="${esc(p.name)}">@${esc(p.name)}</button>`).join('');
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (!state.messages.length) {
    box.innerHTML = '<div class="empty">1. 左邊選專案、加入會議<br>2. 上面設定議題<br>3. 下面輸入問題，用 @專案 指定問誰，沒指定就全員回答<br>4. 討論完按右上角「結束會議並寫入決議」</div>';
  } else {
    box.innerHTML = state.messages.map((m) => {
      if (m.kind === 'system') return `<div class="sys">${esc(m.text)}</div>`;
      const isHost = m.kind === 'host';
      const who = isHost ? '主持人' : m.from;
      return `<div class="msg ${m.kind}">
        ${makeAvatar(who, isHost)}
        <div><div class="meta"><b>${esc(who)}</b>${timeOf(m.time)}</div>
        <div class="bubble">${renderMarkdown(m.text)}</div>${m.usage ? `<div class="usage">${fmtUsage(m.usage)}</div>` : ''}</div></div>`;
    }).join('');
  }
  if (state.status) box.insertAdjacentHTML('beforeend', `<div class="typing">${esc(state.status)}</div>`);
  if (nearBottom || renderedCount !== state.messages.length) box.scrollTop = box.scrollHeight;
  renderedCount = state.messages.length;
  drawMermaid();
}

function render() {
  renderParticipants();
  renderMessages();
  $('totalUsage').textContent = state.usage && state.usage.context ? `本場 ${fmtUsage(state.usage)}` : '';
  $('status').textContent = state.running ? (state.status || '進行中…') : '';
  $('stopBtn').disabled = !state.running;
  $('sendBtn').disabled = state.running;
  $('endBtn').disabled = state.running;
  if (document.activeElement !== $('topicInput') && state.topic && !$('topicInput').value) $('topicInput').value = state.topic;
}

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    state = JSON.parse(ev.data);
    render();
  };
  es.onerror = () => {
    $('status').textContent = '跟會議室伺服器斷線，確認 start.bat 的視窗還開著';
  };
}

async function send() {
  const text = $('textInput').value.trim();
  if (!text) return;
  try {
    await api('/api/send', {
      text,
      mode: $('modeSel').value,
      length: $('lengthSel').value,
      rounds: Number($('roundsInput').value) || 1,
      maxTurns: Number($('maxInput').value) || 8,
    });
    $('textInput').value = '';
  } catch (e) { showError(e); }
}

const SAVED = ['modeSel', 'lengthSel', 'roundsInput', 'maxInput'];

function restoreControls() {
  for (const id of SAVED) {
    const v = localStorage.getItem('meet.' + id);
    if (v !== null) $(id).value = v;
    $(id).addEventListener('change', () => localStorage.setItem('meet.' + id, $(id).value));
  }
}

$('projectSel').addEventListener('change', () => { onProjectChange(); onSessionChange(); });
$('sessionSel').addEventListener('change', onSessionChange);
$('engineSel').addEventListener('change', () => { syncSessionsToEngine(); syncModelsToEngine(); });
$('joinBtn').addEventListener('click', join);
$('sendBtn').addEventListener('click', send);
$('stopBtn').addEventListener('click', () => api('/api/stop', {}).catch(showError));
$('topicBtn').addEventListener('click', () => {
  const topic = $('topicInput').value.trim();
  if (topic) api('/api/topic', { topic }).catch(showError);
});
$('clearBtn').addEventListener('click', () => {
  if (confirm('清空所有發言？與會者會保留，但他們在會議裡的記憶也會一起重來。')) api('/api/clear', {}).catch(showError);
});
$('endBtn').addEventListener('click', () => {
  if (!state.participants.length) return showError(new Error('沒有與會者'));
  if (confirm('結束會議？每個專案會整理自己的決議與待辦，寫入該專案的 docs/meetings/。')) {
    api('/api/end', {}).catch(showError);
  }
});
$('participants').addEventListener('click', (e) => {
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

const TOUR_KEY = 'meet.tourSeen';
const TOUR_STEPS = [
  { target: 'joinBtn', text: '先在上面選一個最近用過的專案，再選要帶入哪一場對話（或用新 session），按這裡加入會議。可以加好幾個專案，下拉選單只會列出這台電腦有裝的 AI。' },
  { target: 'topicInput', text: '在這裡寫這場會議要討論什麼，按「設定」。每個與會者發言前都會看到議題。' },
  { target: 'textInput', text: '輸入問題。用 @專案名稱 指定問誰，沒指定就全員回答；AI 回答裡 @ 到別人時，系統會自動轉問。Ctrl+Enter 送出。' },
  { target: 'endBtn', text: '討論完按這裡。每個專案會整理自己的決議和待辦，寫進該專案的 docs/meetings/，再回 VS Code 叫它照著做。' },
];
let tourIndex = -1;

function endTour() {
  document.querySelector('.tour-mask')?.remove();
  document.querySelector('.tour-tip')?.remove();
  document.querySelector('.tour-focus')?.classList.remove('tour-focus');
  window.removeEventListener('resize', placeTip);
  tourIndex = -1;
  localStorage.setItem(TOUR_KEY, '1');
}

function placeTip() {
  const step = TOUR_STEPS[tourIndex];
  const tip = document.querySelector('.tour-tip');
  if (!step || !tip) return;
  const rect = $(step.target).getBoundingClientRect();
  const gap = 12;
  const below = rect.bottom + gap + tip.offsetHeight < window.innerHeight;
  const top = below ? rect.bottom + gap : rect.top - gap - tip.offsetHeight;
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - tip.offsetWidth - 8);
  tip.style.top = `${Math.max(8, top)}px`;
  tip.style.left = `${left}px`;
}

/**
 * @param {number} i
 */
function showTourStep(i) {
  if (i >= TOUR_STEPS.length) return endTour();
  tourIndex = i;
  document.querySelector('.tour-focus')?.classList.remove('tour-focus');
  const step = TOUR_STEPS[i];
  const el = $(step.target);
  el.scrollIntoView({ block: 'nearest' });
  el.classList.add('tour-focus');
  const tip = document.querySelector('.tour-tip');
  const last = i === TOUR_STEPS.length - 1;
  tip.innerHTML = `<p>${esc(step.text)}</p>
    <div class="tour-actions"><span class="tour-step">${i + 1} / ${TOUR_STEPS.length}</span>
    <button class="tour-skip">略過</button><button class="primary tour-next">${last ? '開始使用' : '下一步'}</button></div>`;
  tip.querySelector('.tour-skip').onclick = endTour;
  tip.querySelector('.tour-next').onclick = () => showTourStep(i + 1);
  placeTip();
}

function startTour() {
  if (tourIndex >= 0) return;
  const mask = document.createElement('div');
  mask.className = 'tour-mask';
  const tip = document.createElement('div');
  tip.className = 'tour-tip';
  document.body.append(mask, tip);
  window.addEventListener('resize', placeTip);
  showTourStep(0);
}

const tourBtn = document.createElement('button');
tourBtn.id = 'tourBtn';
tourBtn.textContent = '重看新手引導';
tourBtn.addEventListener('click', startTour);
document.querySelector('.side-bottom').prepend(tourBtn);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tourIndex >= 0) endTour();
});

restoreControls();
connect();
loadEngines().then(loadProjects).catch(showError);
if (!localStorage.getItem(TOUR_KEY)) startTour();
