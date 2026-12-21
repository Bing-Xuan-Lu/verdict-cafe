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
    if (est.cached) {
      box.textContent = "這場對話已經整理過摘要，直接帶入摘要，不用再讀一次舊對話。";
      return;
    }
    const heavy = est.perTurn >= 100000;
    box.className = "estimate" + (heavy ? " heavy" : "");
    const codexNote = p.engine === 'codex' ? `Codex 回答一次內部會呼叫模型好幾次，實際可能是 ${fmtTokens(est.perTurn * 2)}～${fmtTokens(est.perTurn * 4)}；` : '';
    box.textContent = `帶入時會先讓 ${ENGINE_LABEL[p.engine]} 讀一次這場對話整理成摘要，約用 ${fmtTokens(est.perTurn)} token（${est.method}），${codexNote}只在第一次付；之後開會每次發言只多帶摘要，約 1～2k token。`;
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
 * 依參加方式與專案資料夾抓這位與會者可以用的 MCP；切換時保留還在清單裡的勾選
 */
async function loadMcp() {
  const box = $('mcpBox');
  const engine = $('engineSel').value;
  const dir = $('dirInput').value.trim();
  const checked = new Set(selectedMcp());
  let r;
  try { r = await api('/api/mcp', { engine, dir }); } catch { box.innerHTML = ''; return; }
  if (engine !== $('engineSel').value || dir !== $('dirInput').value.trim()) return;
  if (!r.supported) { box.innerHTML = '<div>可用 MCP：agy 會議室還沒支援</div>'; return; }
  if (!r.servers.length) { box.innerHTML = `<div>可用 MCP：${dir ? '這個專案沒有設定 MCP' : '先選專案'}</div>`; return; }
  box.innerHTML = '<div>可用 MCP（預設不開，開了會多用額度）：</div>' + r.servers.map((s) =>
    `<label title="${esc(s.detail)}"><input type="checkbox" value="${esc(s.name)}" ${checked.has(s.name) ? 'checked' : ''}>${esc(s.name)}<span class="detail">${esc(s.detail)}</span></label>`).join('')
    + '<div class="warn" id="mcpWarn" hidden>MCP 工具由 AI 直接呼叫，會議室擋不住會改東西的工具（寫資料庫、上傳、部署），也不會跳權限框。只開你信任的。</div>';
  syncMcpWarn();
}

function selectedMcp() {
  return [...document.querySelectorAll('#mcpBox input:checked')].map((i) => i.value);
}

function syncMcpWarn() {
  const w = $('mcpWarn');
  if (w) w.hidden = !selectedMcp().length;
}

async function join() {
  const dir = $('dirInput').value.trim();
  if (!dir) return showError(new Error('先選專案或輸入資料夾'));
  const sel = $('sessionSel');
  const project = projects[$('projectSel').value];
  const sessionId = sel.value || null;
  const sessionTitle = sessionId ? sel.options[sel.selectedIndex].text.split('｜')[0] : '';
  const btn = $('joinBtn');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = sessionId ? '整理舊對話摘要中…（第一次約 1～2 分鐘）' : '加入中…';
  try {
    const modelSel = $('modelSel');
    await api('/api/participants', {
      dir, name: $('nameInput').value.trim(), sessionId, sessionTitle,
      sessionEngine: sessionId ? project?.engine || null : null, sourceDir: sessionId ? project?.cwd || null : null,
      engine: $('engineSel').value,
      model: modelSel.value, modelLabel: modelSel.options[modelSel.selectedIndex]?.text || '', advisor: $('advisorSel').disabled ? '' : $('advisorSel').value,
      mcp: selectedMcp(),
      role: $('roleInput').value.trim(),
    });
    $('nameInput').value = '';
    $('roleInput').value = '';
  } catch (e) {
    showError(e);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** 最近一次發言的上下文已經到警告門檻 */
function contextFull(p) {
  return p.lastContext != null && p.contextWarnAt != null && p.lastContext >= p.contextWarnAt;
}

/** 名牌上的「上下文 N 萬／視窗 M 萬」；還沒發言過就不顯示 */
function contextLine(p) {
  if (p.lastContext == null) return '';
  const wan = (n) => (n / 10000).toFixed(1);
  const window = p.contextWindow ? `視窗 ${wan(p.contextWindow)} 萬` : '視窗不明';
  const title = `上次發言帶進去的上下文；到 ${wan(p.contextWarnAt)} 萬就標紅`;
  return `<div class="src context" title="${title}">上下文 ${wan(p.lastContext)} 萬／${window}${contextFull(p) ? '，快滿了' : ''}</div>`;
}

function renderParticipants() {
  $('participants').innerHTML = state.participants.length
    ? state.participants.map((p) => `
      <div class="person ${p.busy ? 'busy' : ''} ${contextFull(p) ? 'context-full' : ''}">
        ${makeAvatar(p.name)}
        <div class="info">
          <div class="name">@${esc(p.name)} <span class="engine ${p.engine}">${({ claude: 'Claude', agy: 'agy', codex: 'Codex' })[p.engine] || p.engine}</span></div>
          ${p.role ? `<div class="role" title="${esc(p.role)}">角色：${esc(p.role)}</div>` : ''}
          <div class="dir" title="${esc(p.dir)}">${esc(p.dir)}</div>
          <div class="src">${p.sourceTitle ? `帶入摘要：${esc(p.sourceTitle)}${p.sourceEngine && p.sourceEngine !== p.engine ? `（${ENGINE_LABEL[p.sourceEngine]} 的對話）` : ''}` : '新 session'}${p.turns ? `｜發言 ${p.turns} 次` : ''}${p.handoff ? '｜下次發言讀報告接續' : ''}</div>
          <div class="src">模型：${esc(p.modelLabel || '預設')}${p.advisor ? `｜Advisor：${esc(p.advisor)}` : ''}${p.mcp && p.mcp.length ? `｜MCP：${esc(p.mcp.join('、'))}` : ''}</div>
          ${p.usage && p.usage.context ? `<div class="src">${fmtUsage(p.usage)}</div>` : ''}
          ${p.busy && p.activity ? `<div class="src doing" title="${esc(p.activity)}">正在${esc(p.activity)}</div>` : ''}
          ${contextLine(p)}
        </div>
        <div class="acts">
          ${p.turns && !p.handoff ? `<button class="x" data-fresh="${p.id}" title="換新對話：丟掉舊對話，下次發言改讀這場寫過的報告接續（上下文快滿時用）">↻</button>` : ''}
          <button class="x" data-remove="${p.id}" title="移出會議">✕</button>
        </div>
      </div>`).join('')
    : '<div class="empty" style="margin-top:20px">還沒有人，從上面加入專案</div>';
  $('chips').innerHTML = state.participants.map((p) => `<button data-chip="${esc(p.name)}">@${esc(p.name)}</button>`).join('');
}

function renderMessages() {
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (!state.messages.length) {
    box.innerHTML = '<div class="empty">1. 左邊選專案、加入會議（同一個專案要分角色，就各寫角色職責）<br>2. 上面設定議題；要做規劃就填「原始需求檔」<br>3. 下面輸入問題，用 @專案 指定問誰，沒指定就全員回答<br>4. 討論完按右上角「結束會議並寫入決議」</div>';
  } else {
    box.innerHTML = state.messages.map((m) => {
      if (m.kind === 'system') return `<div class="sys">${esc(m.text)}</div>`;
      const isHost = m.kind === 'host';
      const who = isHost ? (m.pasted ? '主持人（貼上別的 AI 寫的）' : '主持人') : m.from;
      return `<div class="msg ${m.kind}${m.pasted ? ' pasted' : ''}">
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

/**
 * 畫「允許讀取的資料夾」：這場會議開放的可以收回，常駐白名單在使用者沒在編輯時才更新
 */
function renderAccess() {
  const acc = state.access || { base: [], granted: [] };
  const total = acc.base.length + acc.granted.length;
  $('accessCount').textContent = total ? `（${total}）` : '';
  const writable = acc.writable || [];
  const row = (d, tag) => `<div class="grant"><span title="${esc(d)}">${tag}${esc(d)}</span><button class="x" data-revoke="${esc(d)}" title="收回">✕</button></div>`;
  $('grantList').innerHTML = acc.granted.length || writable.length
    ? '<div>這場會議開放的：</div>' + acc.granted.map((d) => row(d, '讀｜')).join('') + writable.map((d) => row(d, '寫 md｜')).join('')
    : '<div>這場會議還沒開放其他資料夾。各專案的 docs 資料夾本來就能寫 md。</div>';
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
  document.title = r ? `（等你決定）AI 會議室` : 'AI 會議室';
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

/**
 * 顯示目前設定的原始需求檔；沒設定時提醒決議不會跟原始需求對照
 */
function renderRequirements() {
  const reqs = state.requirements || [];
  const box = $('reqState');
  box.className = 'req-state' + (reqs.length ? '' : ' missing');
  box.textContent = reqs.length ? `已設定 ${reqs.length} 份` : '還沒設定：決議不會跟你的需求逐條對照';
  box.title = reqs.map((r) => `${r.path}（${r.size} 字）`).join('\n');
  const input = $('reqInput');
  if (document.activeElement !== input && !input.dataset.dirty) input.value = reqs.map((r) => r.path).join('\n');
}

const STEPS = { waiting: '還沒開始', running: '進行中', paused: '暫停中', ended: '已結束' };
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
  if (!rounds) return ['waiting', participants.length ? `${participants.length} 位 AI 已入座，等你問第一個問題` : '還沒有 AI 入座，先從左邊加入'];
  const minutes = Math.floor((Date.now() - last.time) / 60000);
  return ['paused', `第 ${rounds} 輪${last.text === '主持人停止了這一輪' ? '被按了停止' : '大家都講完了'}，現在沒有人在講，已經停了 ${minutes < 1 ? '不到 1' : minutes} 分鐘。在下面提問就會繼續`];
}

function renderMeetingStatus() {
  const [step, text] = meetingStatus();
  const box = $('meetStatus');
  box.className = `meet-status ${step}`;
  const html = `<ol>${Object.entries(STEPS).map(([key, label]) => `<li${key === step ? ' aria-current="step"' : ''}>${label}</li>`).join('')}</ol><p>${esc(text)}</p>`;
  if (box.innerHTML !== html) box.innerHTML = html;
}

function render() {
  renderMeetingStatus();
  renderParticipants();
  renderRequirements();
  renderAccess();
  renderPermission();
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
  es.addEventListener('closed', () => {
    es.close();
    clearInterval(statusTimer);
    document.body.innerHTML = '<p style="padding:40px;text-align:center;font-size:18px">會議室已關閉，可以關掉這個分頁。<br>要再開會，雙擊 start.bat，或請 AI 幫你開。</p>';
  });
  es.onerror = () => {
    $('status').textContent = '跟會議室斷線了，可能已經被關掉；雙擊 start.bat 可以重新打開';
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
      pasted: $('pastedChk').checked,
    });
    $('textInput').value = '';
    $('pastedChk').checked = false;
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

$('projectSel').addEventListener('change', () => { onProjectChange(); onSessionChange(); loadMcp(); });
$('sessionSel').addEventListener('change', onSessionChange);
$('engineSel').addEventListener('change', () => { syncModelsToEngine(); loadMcp(); });
$('dirInput').addEventListener('change', loadMcp);
$('mcpBox').addEventListener('change', syncMcpWarn);
$('joinBtn').addEventListener('click', join);
$('sendBtn').addEventListener('click', send);
$('stopBtn').addEventListener('click', () => api('/api/stop', {}).catch(showError));
$('topicBtn').addEventListener('click', () => {
  const topic = $('topicInput').value.trim();
  if (topic) api('/api/topic', { topic }).catch(showError);
});
$('reqInput').addEventListener('input', () => { $('reqInput').dataset.dirty = '1'; });
$('reqBtn').addEventListener('click', async () => {
  try {
    await api('/api/requirements', { files: $('reqInput').value });
    delete $('reqInput').dataset.dirty;
  } catch (e) { showError(e); }
});
$('clearBtn').addEventListener('click', () => {
  if (confirm('清空所有發言？與會者會保留，但他們在會議裡的記憶也會一起重來。')) api('/api/clear', {}).catch(showError);
});
$('shutdownBtn').addEventListener('click', () => {
  if (confirm('關閉會議室？會議內容會消失，要留的請先按「匯出會議紀錄」。正在發言的 AI 也會停掉。')) api('/api/shutdown', { force: true }).catch(showError);
});
$('endBtn').addEventListener('click', () => {
  if (!state.participants.length) return showError(new Error('沒有與會者'));
  if (confirm('結束會議？每個專案會整理自己的決議與待辦，集中存進會議室的 data/meetings/。')) {
    api('/api/end', {}).catch(showError);
  }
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
$('baseDirsInput').addEventListener('input', () => { $('baseDirsInput').dataset.dirty = '1'; });
$('saveBaseBtn').addEventListener('click', async () => {
  try {
    const { dirs } = await api('/api/access/base', { dirs: $('baseDirsInput').value });
    delete $('baseDirsInput').dataset.dirty;
    $('baseDirsInput').value = dirs.join('\n');
  } catch (e) { showError(e); }
});
$('participants').addEventListener('click', (e) => {
  const fresh = e.target.closest('[data-fresh]')?.dataset.fresh;
  if (fresh) return api('/api/participants/fresh', { id: fresh }).catch(showError);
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
  { target: 'reqInput', text: '要做規劃就先填你自己寫的需求檔。與會者會逐條讀完，散會時每一條都要寫出下落；原始需求沒寫的功能只會列成「AI 提議」，不會混進決議。' },
  { target: 'textInput', text: '輸入問題。用 @專案名稱 指定問誰，沒指定就全員回答；AI 回答裡 @ 到別人時，系統會自動轉問。Ctrl+Enter 送出。' },
  { target: 'endBtn', text: '討論完按這裡。每個專案會整理自己的決議和待辦，集中存進會議室的 data/meetings/，回 VS Code 開那個專案時會提示決議在哪，叫它照著做。' },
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

const statusTimer = setInterval(renderMeetingStatus, 1000);
restoreControls();
connect();
Promise.all([loadEngines(), loadProjects()]).then(loadMcp).catch(showError);
if (!localStorage.getItem(TOUR_KEY)) startTour();
