let projects = [];
let engineList = [];
let joining = false;
let roleProblem = '';

/**
 * @param {string} id
 */
const engineLabel = (id) => engineList.find((e) => e.id === id)?.shortLabel || id;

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
    return `<option value="${e.id}">${esc(e.label)}</option>`;
  };
  $('engineSel').innerHTML = [...usable, ...installed.filter((e) => !usable.includes(e))].map(optionOf).join('');
  engineList = engines;
  syncModelsToEngine();
  renderParticipants();
  renderMembers();
  if (!usable.length) {
    $('joinBtn').disabled = true;
    const brokenMsg = broken.map((e) => `${e.label}（${e.path}）：${e.error}`).join('\n');
    toast(brokenMsg
      ? `這台電腦的 AI 都還不能用，處理好再重新啟動會議室：\n${brokenMsg}`
      : '找不到 claude、agy 或 codex 指令。請先安裝並登入其中一個，再重新啟動會議室。', 'error', { sticky: true });
  }
}

async function loadProjects() {
  projects = await api('/api/projects');
}

function renderProjectOptions() {
  $('projectSel').innerHTML = '<option value="">— 選擇最近用過的專案 —</option>'
    + projects.map((p, i) => `<option value="${i}">${esc(p.name)}（${esc(engineLabel(p.engine))}，${ago(p.mtime)}）</option>`).join('');
  if (!projects.length) $('joinMore').open = true;
}

/**
 * @param {string} dir
 */
const sameFolderKey = (dir) => String(dir).trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * 同一個專案加第二位時，在按下加入之前就講清楚缺什麼
 */
function renderRoleNeed() {
  if (joining) return;
  const key = sameFolderKey($('dirInput').value);
  const mates = key ? state.participants.filter((p) => sameFolderKey(p.dir) === key) : [];
  const names = (list) => list.map((p) => `@${p.name}`).join('、');
  const unclear = mates.filter((p) => !p.role);
  const problem = unclear.length ? 'mate' : mates.length ? 'self' : '';
  $('roleAlert').textContent = {
    '': '',
    mate: `這個專案已經有 ${names(unclear)}，但沒寫角色職責，現在還不能加第二位。先按他機台上的 ✕ 移出，寫好角色再加回來，這樣才分得出誰負責什麼。`,
    self: `這個專案已經有 ${names(mates)}。再加一位，要在進階設定寫「角色職責」，跟現有的人分工。`,
  }[problem];
  $('roleAlert').hidden = !problem;
  const missing = problem === 'self' && !$('roleInput').value.trim();
  $('roleField').classList.toggle('need', missing);
  $('roleInput').setAttribute('aria-invalid', missing);
  $('roleMust').hidden = problem !== 'self';
  if (problem === 'self' && roleProblem !== 'self') $('joinMore').open = true;
  roleProblem = problem;
}

/**
 * 進階設定收起來時，標出哪幾項不是預設值
 */
function renderJoinMore() {
  const p = projects[$('projectSel').value];
  const models = engineList.find((e) => e.id === $('engineSel').value)?.models;
  const mcp = selectedMcp().length;
  const dir = $('dirInput').value.trim();
  const changed = [
    $('roleInput').value.trim() && '角色',
    $('nameInput').value.trim() && '名稱',
    $('sessionSel').value && '帶舊對話',
    $('modelSel').value !== (models?.recommended || '') && '模型',
    $('mutedChk').checked && '先旁聽',
    mcp && `MCP ${mcp} 個`,
    dir && (!p || sameFolderKey(dir) !== sameFolderKey(p.cwd)) && '資料夾路徑',
  ].filter(Boolean);
  $('joinMoreState').textContent = changed.length ? `已設定：${changed.join('、')}` : '';
  $('mcpField')?.classList.toggle('keep-visible', mcp > 0);
}

function refreshJoin() {
  renderRoleNeed();
  renderJoinMore();
}

async function onSessionChange() {
  const p = projects[$('projectSel').value];
  const id = $('sessionSel').value;
  const box = $('estimate');
  box.className = 'estimate';
  if (!id || !p) { box.textContent = ''; return; }
  box.textContent = '估算中…';
  let text = '';
  let heavy = false;
  try {
    const est = await api('/api/estimate', { engine: p.engine, id });
    if (est.cached) {
      text = '這場對話已經整理過摘要，直接帶入，不用再讀一次。';
    } else {
      heavy = est.perTurn >= 100000;
      const [min, max] = est.callsPerTurn || [];
      const many = max ? `它回答一次會呼叫模型好幾次，實際可能是 ${fmtTokens(est.perTurn * min)}～${fmtTokens(est.perTurn * max)}。` : '';
      text = `會先讓 ${engineLabel(p.engine)} 讀一次這場對話整理成摘要，約用 ${fmtTokens(est.perTurn)} token（${est.method}）。${many}只有第一次要付，之後每次發言只多帶約 1～2k token 的摘要。`;
    }
  } catch { text = '估不出這場對話的用量，還是可以帶入。'; }
  if (id !== $('sessionSel').value || p !== projects[$('projectSel').value]) return;
  box.className = `estimate${heavy ? ' heavy' : ''}`;
  box.textContent = text;
}

function onProjectChange() {
  $('estimate').textContent = '';
  const p = projects[$('projectSel').value];
  const sel = $('sessionSel');
  sel.innerHTML = '<option value="">全新對話（最省額度）</option>';
  $('dirInput').value = p ? p.cwd : '';
  $('nameInput').placeholder = p ? `不填就用「${p.name}」` : '不填就用資料夾名稱';
  if (!p) return;
  if ([...$('engineSel').options].some((o) => o.value === p.engine && !o.disabled)) $('engineSel').value = p.engine;
  syncModelsToEngine();
  sel.innerHTML += p.sessions.map((s) =>
    `<option value="${s.id}">${esc(s.title)}｜${ago(s.mtime)}｜${(s.size / 1048576).toFixed(1)}MB</option>`).join('');
}

/**
 * 模型清單跟著參加方式換成那家 AI 提供的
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
}

/**
 * 依參加方式與專案資料夾抓這位與會者可以用的 MCP；切換時保留還在清單裡的勾選
 */
async function loadMcp() {
  const box = $('mcpBox');
  const engine = $('engineSel').value;
  const dir = $('dirInput').value.trim();
  if (!engine) return;
  const checked = new Set(selectedMcp());
  let r;
  try { r = await api('/api/mcp', { engine, dir }); } catch { box.innerHTML = ''; renderJoinMore(); return; }
  if (engine !== $('engineSel').value || dir !== $('dirInput').value.trim()) return;
  if (!r.supported) box.innerHTML = `<p>${esc(engineLabel(engine))} 在會議室還不能用 MCP。</p>`;
  else if (!r.servers.length) box.innerHTML = `<p>${dir ? '這個專案沒有設定 MCP。' : '選好專案才會列出來。'}</p>`;
  else {
    box.innerHTML = r.servers.map((s) =>
      `<label title="${esc(s.detail)}"><input type="checkbox" value="${esc(s.name)}" ${checked.has(s.name) ? 'checked' : ''}>${esc(s.name)}<span class="detail">${esc(s.detail)}</span></label>`).join('')
      + '<p class="warn" id="mcpWarn" hidden>會議室擋不住 MCP 改東西（寫資料庫、上傳、部署），也不會跳權限框。只開你信任的。</p>';
  }
  syncMcpWarn();
  renderJoinMore();
}

function selectedMcp() {
  return [...document.querySelectorAll('#mcpBox input:checked')].map((i) => i.value);
}

function syncMcpWarn() {
  const w = $('mcpWarn');
  if (w) w.hidden = !selectedMcp().length;
}

/**
 * 加入成功後回到一開始的樣子，不然同一個專案還選著，會馬上被當成要加第二位
 */
function resetJoinForm() {
  $('projectSel').value = '';
  onProjectChange();
  $('nameInput').value = '';
  $('roleInput').value = '';
  $('roleTemplate').value = '';
  $('mutedChk').checked = false;
  $('mcpBox').innerHTML = '';
  $('joinMore').open = false;
  $('joinBox').open = false;
  loadMcp();
}

async function join() {
  const dir = $('dirInput').value.trim();
  if (!dir) {
    $('projectSel').focus();
    return showError(new Error('先選專案。清單裡沒有的，打開「進階設定」輸入資料夾路徑'));
  }
  if (roleProblem === 'mate') return showError(new Error($('roleAlert').textContent));
  if (roleProblem === 'self' && !$('roleInput').value.trim()) {
    $('joinMore').open = true;
    $('roleInput').focus();
    return showError(new Error('同一個專案加第二位，要先寫「角色職責」'));
  }
  const sel = $('sessionSel');
  const project = projects[$('projectSel').value];
  const sessionId = sel.value || null;
  const sessionTitle = sessionId ? sel.options[sel.selectedIndex].text.split('｜')[0] : '';
  const btn = $('joinBtn');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = sessionId ? '整理舊對話摘要中…（第一次約 1～2 分鐘）' : '加入中…';
  joining = true;
  try {
    const modelSel = $('modelSel');
    await api('/api/participants', {
      dir, name: $('nameInput').value.trim(), sessionId, sessionTitle,
      sessionEngine: sessionId ? project?.engine || null : null, sourceDir: sessionId ? project?.cwd || null : null,
      engine: $('engineSel').value,
      model: modelSel.value, modelLabel: modelSel.options[modelSel.selectedIndex]?.text || '',
      mcp: selectedMcp(),
      role: $('roleInput').value.trim(),
      muted: $('mutedChk').checked,
    });
    resetJoinForm();
    toast('已經入座，可以在下面提問了');
  } catch (e) {
    showError(e);
  } finally {
    joining = false;
    btn.disabled = false;
    btn.innerHTML = label;
    refreshJoin();
  }
}

$('projectSel').addEventListener('change', () => { onProjectChange(); loadMcp(); });
$('sessionSel').addEventListener('change', onSessionChange);
$('engineSel').addEventListener('change', () => { syncModelsToEngine(); loadMcp(); });
$('dirInput').addEventListener('change', loadMcp);
$('mcpBox').addEventListener('change', syncMcpWarn);
$('joinBtn').addEventListener('click', join);
$('joinBox').addEventListener('change', refreshJoin);
$('joinBox').addEventListener('input', refreshJoin);
