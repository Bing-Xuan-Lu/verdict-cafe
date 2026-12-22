let projects = [];
let joinDir = '';
let pickedRoles = [];
let pickedScene = null;
let activeProject = 0;
let engineList = [];
let joining = false;
let roleProblem = '';
let roleTriedEmpty = false;
const NO_ROLE = '先點這場要做什麼，或打開「自己挑角色」選一位';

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
  if (!usable.length) {
    $('joinBtn').disabled = true;
    const brokenMsg = broken.map((e) => `${e.label}（${e.path}）：${e.error}`).join('\n');
    toast(brokenMsg
      ? `這台電腦的 AI 都還不能用，處理好再重新啟動會議室：\n${brokenMsg}`
      : '找不到 claude、agy 或 codex 指令。請先安裝並登入其中一個，再重新啟動會議室。', 'error', { sticky: true });
  }
}

/**
 * 各家 AI 分開回報同一個資料夾，合成一行；舊對話留著是哪一家的，帶入時才知道由誰整理
 */
async function loadProjects() {
  const groups = new Map();
  for (const p of await api('/api/projects')) {
    const key = sameFolderKey(p.cwd);
    const g = groups.get(key) || { key, name: p.name, cwd: p.cwd, mtime: p.mtime, engines: [], sessions: [] };
    if (!g.engines.includes(p.engine)) g.engines.push(p.engine);
    g.sessions.push(...p.sessions.map((s) => ({ ...s, engine: p.engine, cwd: p.cwd })));
    groups.set(key, g);
  }
  projects = [...groups.values()];
  for (const g of projects) g.sessions.sort((a, b) => b.mtime - a.mtime);
}

/**
 * @param {string} dir
 */
const folderName = (dir) => dir.split(/[\\/]/).filter(Boolean).pop() || dir;

const pickedProject = () => projects.find((p) => p.key === sameFolderKey(joinDir));

/**
 * 空白分隔的每個字都要出現在名稱或路徑裡；貼完整路徑時，清單沒有的資料夾也能選
 */
function matchedProjects() {
  const text = $('projectSearch').value.trim();
  const isPath = /^[a-z]:[\\/]/i.test(text);
  const words = (isPath ? sameFolderKey(text) : text.toLowerCase()).split(isPath ? '\n' : /\s+/).filter(Boolean);
  const found = projects.filter((p) => words.every((w) => `${p.name} ${p.key}`.toLowerCase().includes(w)));
  const known = projects.some((p) => p.key === sameFolderKey(text));
  return isPath && !known ? [{ key: sameFolderKey(text), name: folderName(text), cwd: text, custom: true }, ...found] : found;
}

function renderProjects() {
  const list = matchedProjects();
  activeProject = Math.max(0, Math.min(activeProject, list.length - 1));
  const picked = sameFolderKey(joinDir);
  setHtml($('projectList'), list.map((p, i) => {
    const seated = state.participants.filter((x) => sameFolderKey(x.dir) === p.key).length;
    const note = p.custom ? '用這個資料夾' : [p.engines.map(engineLabel).join('、'), ago(p.mtime)].join('｜');
    return `<div id="project${i}" class="project${i === activeProject ? ' active' : ''}" role="option" aria-selected="${p.key === picked}" data-dir="${esc(p.cwd)}">
      <b>${esc(p.name)}</b>${seated ? `<span class="seated">已在場 ${seated} 位</span>` : ''}<span class="when">${esc(note)}</span>
      <small title="${esc(p.cwd)}">${esc(p.cwd)}</small></div>`;
  }).join('') || '<p>找不到符合的專案。少打幾個字，或直接貼資料夾的完整路徑，例如 D:\\Develop\\xxx。</p>');
  if (list.length) $('projectSearch').setAttribute('aria-activedescendant', `project${activeProject}`);
  else $('projectSearch').removeAttribute('aria-activedescendant');
}

/**
 * @param {string} dir
 */
function pickProject(dir) {
  joinDir = dir;
  onProjectChange();
  const at = matchedProjects().findIndex((p) => p.key === sameFolderKey(dir));
  if (at >= 0) activeProject = at;
  renderProjects();
  refreshJoin();
  loadMcp();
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
  const key = sameFolderKey(joinDir);
  const mates = key ? state.participants.filter((p) => sameFolderKey(p.dir) === key) : [];
  const names = (list) => list.map((p) => `@${p.name}`).join('、');
  const unclear = mates.filter((p) => !p.role);
  const problem = unclear.length ? 'mate' : '';
  $('roleAlert').textContent = problem && `這個專案已經有 ${names(unclear)}，但沒寫角色職責，現在還不能加第二位。先按他機台上的 ✕ 移出，寫好角色再加回來，這樣才分得出誰負責什麼。`;
  const chosen = pickedRoles.length > 0 || Boolean($('roleInput').value.trim());
  $('roleAlert').hidden = !problem;
  const missing = roleTriedEmpty && !chosen;
  $('roleField').classList.toggle('need', missing);
  $('roleInput').setAttribute('aria-invalid', missing);
  roleProblem = problem;
}

/**
 * 只選一個角色時才能改職責、取名、帶舊對話；一次選好幾個就各用名單上的設定
 */
const soloRole = () => (pickedRoles.length === 1 ? pickedRoles[0] : null);

/**
 * 這個專案已經有人擔任這個角色
 * @param {object} role
 */
const isRoleSeated = (role) => state.participants.some((p) => p.roleName === role.name && sameFolderKey(p.dir) === sameFolderKey(joinDir));

/**
 * 沒自己取名時用的名稱：選了角色就帶上角色，撞名就加編號
 */
function autoName() {
  if (!joinDir || !soloRole()) return '';
  const base = `${folderName(joinDir)}-${soloRole().name}`;
  const taken = (n) => state.participants.some((p) => p.name.toLowerCase() === n.toLowerCase());
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base}-${i}`;
  return name;
}

function refreshJoin() {
  renderRoleNeed();
  $('mcpField').classList.toggle('keep-visible', selectedMcp().length > 0);
  $('nameInput').placeholder = joinDir ? `不填就用「${autoName() || folderName(joinDir)}」` : '不填就用資料夾名稱';
  for (const b of document.querySelectorAll('[data-role]')) b.setAttribute('aria-pressed', pickedRoles.some((r) => r.name === b.dataset.role));
  for (const b of document.querySelectorAll('[data-scene]')) b.setAttribute('aria-pressed', b.dataset.scene === pickedScene?.name);
  renderPickedRoles();
  const engines = [...new Set((pickedRoles.length ? pickedRoles : [null]).map((r) => engineLabel(engineFor(r).engine)))].join('、');
  $('joinPicked').textContent = joinDir
    ? [folderName(joinDir), engines, pickedRoles.map((r) => r.name).join('、') || ($('roleInput').value.trim() ? '自己寫的角色' : '')].filter(Boolean).join('｜')
    : '還沒選專案';
}

/**
 * 這個角色入座時用哪家 AI；一次選好幾位時各用自己平常的，沒記住的用下面選的
 * @param {object|null} role
 */
function engineFor(role) {
  const usual = pickedRoles.length > 1 ? usualOf(role) : null;
  if (usual) return { engine: usual.engine, model: usual.model, modelLabel: usual.modelLabel };
  const sel = $('modelSel');
  return { engine: $('engineSel').value, model: sel.value, modelLabel: sel.options[sel.selectedIndex]?.text || '' };
}

function renderPickedRoles() {
  const many = pickedRoles.length > 1;
  $('joinDlg').classList.toggle('many-roles', many);
  $('roleTextLabel').textContent = soloRole() ? `改「${soloRole().name}」的職責` : '名單裡沒有合適的，自己寫';
  $('roleText').hidden = many;
  if (!joining) $('joinBtn').textContent = many ? `${pickedRoles.length} 位一起加入` : '加入會議';
  $('joinMoreBtn').hidden = many;
  const seated = pickedScene?.roles.filter((name) => isRoleSeated({ name })) || [];
  setHtml($('rolePicked'), [
    seated.length ? `<p>已經在場、不用再加：${esc(seated.join('、'))}</p>` : '',
    pickedRoles.length ? `<p>會加入這 ${pickedRoles.length} 位${many ? '。沒記住平常用哪家的，用下面選的 AI' : ''}：</p><ul>${pickedRoles.map((r) => `<li><b>${esc(r.name)}</b><span>${esc(r.tip)}${many ? `<br>由 ${esc(aiText(engineFor(r)))} 擔任` : r.usual ? `<br>${esc(usualText(r))}` : ''}</span><button type="button" data-drop="${esc(r.name)}" aria-label="不要${esc(r.name)}" title="不要這一位">✕</button></li>`).join('')}</ul>` : '',
  ].join(''));
}

/**
 * 換掉選好的角色；只剩一位時把職責帶進輸入框讓人改
 * @param {object[]} roles
 */
function setRoles(roles) {
  pickedRoles = roles;
  if (roles.length) document.querySelector(`.toast[data-text="${NO_ROLE}"] button`)?.click();
  $('roleInput').value = soloRole()?.role || '';
  // 貴的模型先旁聽，卡關時才叫他，不用每一輪都付一次
  $('mutedChk').checked = Boolean(soloRole()?.muted);
  $('modelSel').value = suggestedModel();
  applyUsual();
  refreshJoin();
}

/**
 * 只選一位時，把角色平常用的 AI 和模型填進下面的選單，還是可以改
 */
function applyUsual() {
  const usual = usualOf(soloRole());
  if (!usual) return;
  const changed = $('engineSel').value !== usual.engine;
  $('engineSel').value = usual.engine;
  syncModelsToEngine();
  $('modelSel').value = usual.model;
  if (changed) loadMcp();
}

/**
 * 點一下加進來，再點一次拿掉
 * @param {object} role
 */
function toggleRole(role) {
  setRoles(pickedRoles.includes(role) ? pickedRoles.filter((r) => r !== role) : [...pickedRoles, role]);
}

/**
 * 點「這場要做什麼」帶出建議的角色，已經在場的不重複選；再點一次取消
 * @param {object} scene
 */
function pickScene(scene) {
  pickedScene = pickedScene === scene ? null : scene;
  setRoles((pickedScene?.roles || []).map(findRole).filter((r) => r && !isRoleSeated(r)));
}

function suggestedModel() {
  const models = engineList.find((e) => e.id === $('engineSel').value)?.models;
  return models?.[soloRole()?.level] || models?.recommended || '';
}

const pickedSession = () => pickedProject()?.sessions.find((s) => s.id === $('sessionSel').value);

async function onSessionChange() {
  const s = pickedSession();
  const box = $('estimate');
  box.className = 'estimate';
  if (!s) { box.textContent = ''; return; }
  box.textContent = '估算中…';
  let text = '';
  let heavy = false;
  try {
    const est = await api('/api/estimate', { engine: s.engine, id: s.id });
    if (est.cached) {
      text = '這場對話已經整理過摘要，直接帶入，不用再讀一次。';
    } else {
      heavy = est.perTurn >= 100000;
      const [min, max] = est.callsPerTurn || [];
      const many = max ? `它回答一次會呼叫模型好幾次，實際可能是 ${fmtTokens(est.perTurn * min)}～${fmtTokens(est.perTurn * max)}。` : '';
      text = `會先讓 ${engineLabel(s.engine)} 讀一次這場對話整理成摘要，約用 ${fmtTokens(est.perTurn)} token（${est.method}）。${many}只有第一次要付，之後每次發言只多帶約 1～2k token 的摘要。`;
    }
  } catch { text = '估不出這場對話的用量，還是可以帶入。'; }
  if (s.id !== pickedSession()?.id) return;
  box.className = `estimate${heavy ? ' heavy' : ''}`;
  box.textContent = text;
}

function onProjectChange() {
  $('estimate').textContent = '';
  const p = pickedProject();
  const sel = $('sessionSel');
  sel.innerHTML = '<option value="">全新對話（最省額度）</option>';
  if (!p) return;
  const usable = p.engines.find((id) => [...$('engineSel').options].some((o) => o.value === id && !o.disabled));
  if (usable) $('engineSel').value = usable;
  syncModelsToEngine();
  applyUsual();
  sel.innerHTML += p.sessions.map((s) =>
    `<option value="${s.id}">${esc(s.title)}｜${esc(engineLabel(s.engine))}｜${ago(s.mtime)}｜${(s.size / 1048576).toFixed(1)}MB</option>`).join('');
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
  $('modelSel').value = sameEngine && [...$('modelSel').options].some((o) => o.value === keep) ? keep : suggestedModel();
  $('modelSel').dataset.engine = engine;
}

/**
 * 依參加方式與專案資料夾抓這位與會者可以用的 MCP；切換時保留還在清單裡的勾選
 */
async function loadMcp() {
  const box = $('mcpBox');
  const engine = $('engineSel').value;
  const dir = joinDir;
  if (!engine) return;
  const checked = new Set(selectedMcp());
  let r;
  try { r = await api('/api/mcp', { engine, dir }); } catch { box.innerHTML = ''; refreshJoin(); return; }
  if (engine !== $('engineSel').value || dir !== joinDir) return;
  if (!r.supported) box.innerHTML = `<p>${esc(engineLabel(engine))} 在會議室還不能用 MCP。</p>`;
  else if (!r.servers.length) box.innerHTML = `<p>${dir ? '這個專案沒有設定 MCP。' : '選好專案才會列出來。'}</p>`;
  else {
    box.innerHTML = r.servers.map((s) =>
      `<label title="${esc(s.detail)}"><input type="checkbox" value="${esc(s.name)}" ${checked.has(s.name) ? 'checked' : ''}>${esc(s.name)}</label>`).join('')
      + '<p class="warn" id="mcpWarn" hidden>會議室擋不住 MCP 改東西（寫資料庫、上傳、部署），也不會跳權限框。只開你信任的。</p>';
  }
  syncMcpWarn();
  refreshJoin();
}

function selectedMcp() {
  return [...document.querySelectorAll('#mcpBox input:checked')].map((i) => i.value);
}

function syncMcpWarn() {
  const w = $('mcpWarn');
  if (w) w.hidden = !selectedMcp().length;
}

function openJoin() {
  if (!$('joinDlg').open) $('joinDlg').showModal();
  renderProjects();
  $('projectSearch').select();
  $('projectSearch').focus();
  // 網頁可能開了很久，清單上的「幾分鐘前」和新對話要更新
  loadProjects().then(renderProjects).catch(showError);
  setRosterEditing(false);
  loadRoster().catch(showError);
}

/**
 * 加入成功後清掉這一位的設定
 * @param {boolean} keepProject 還要加同一個專案的下一位
 */
function resetJoinForm(keepProject) {
  roleTriedEmpty = false;
  pickedRoles = [];
  pickedScene = null;
  $('nameInput').value = '';
  $('roleInput').value = '';
  $('mutedChk').checked = false;
  $('mcpBox').innerHTML = '';
  if (!keepProject) $('projectSearch').value = '';
  pickProject(keepProject ? joinDir : '');
  $('modelSel').value = suggestedModel();
}

/**
 * @param {boolean} another 加入後留在視窗裡，接著加同一個專案的下一位
 */
async function join(another) {
  if (!joinDir) {
    $('projectSearch').focus();
    return showError(new Error('先選專案。清單裡沒有的，把資料夾的完整路徑貼進搜尋框'));
  }
  if (roleProblem === 'mate') return showError(new Error($('roleAlert').textContent));
  const role = $('roleInput').value.trim().replace(/\s*\n\s*/g, ' ');
  if (!role && !pickedRoles.length) {
    roleTriedEmpty = true;
    refreshJoin();
    ($('scenePick').querySelector('button') || $('rosterEdit')).focus();
    return showError(new Error(NO_ROLE));
  }
  const many = pickedRoles.length > 1;
  const session = many ? null : pickedSession();
  const btn = $(another ? 'joinMoreBtn' : 'joinBtn');
  const label = btn.textContent;
  for (const b of [$('joinBtn'), $('joinMoreBtn')]) b.disabled = true;
  btn.textContent = session ? '整理舊對話摘要中…（第一次約 1～2 分鐘）' : '加入中…';
  joining = true;
  try {
    const picked = many ? pickedRoles.map((r) => ({ role: r, ai: engineFor(r) })) : [];
    // 外掛工具是照選單上那家 AI 列的，別家不一定有
    const mcpFor = (engine) => (engine === $('engineSel').value ? selectedMcp() : []);
    for (const { role: r, ai } of picked) {
      await api('/api/participants', { dir: joinDir, ...ai, mcp: mcpFor(ai.engine), roleName: r.name, role: r.role, muted: Boolean(r.muted), name: `${folderName(joinDir)}-${r.name}` });
      // 中途失敗時，已經入座的不用再按一次
      pickedRoles = pickedRoles.filter((x) => x !== r);
    }
    if (!many) await api('/api/participants', {
      dir: joinDir, ...engineFor(null), mcp: selectedMcp(), name: $('nameInput').value.trim() || autoName(),
      sessionId: session?.id || null, sessionTitle: session?.title || '',
      sessionEngine: session?.engine || null, sourceDir: session?.cwd || null,
      role, roleName: soloRole()?.name || '',
      muted: $('mutedChk').checked,
    });
    resetJoinForm(another);
    if (!another) {
      $('joinDlg').close();
      $('textInput').focus();
    }
    toast(another ? '已經入座，接著選下一位的角色' : '已經入座，可以在下面提問了');
  } catch (e) {
    if (many) setRoles(pickedRoles);
    showError(e);
  } finally {
    joining = false;
    for (const b of [$('joinBtn'), $('joinMoreBtn')]) b.disabled = false;
    btn.textContent = label;
    refreshJoin();
  }
}

$('rolePicked').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-drop]');
  if (btn) toggleRole(findRole(btn.dataset.drop));
});
$('roleInput').addEventListener('input', () => { if (!$('roleInput').value.trim()) pickedRoles = []; });
$('joinOpenBtn').addEventListener('click', openJoin);
$('joinClose').addEventListener('click', () => $('joinDlg').close());
$('projectSearch').addEventListener('input', () => { activeProject = 0; renderProjects(); });
$('projectSearch').addEventListener('keydown', (e) => {
  // 注音、倉頡選字時的方向鍵和 Enter 是在選字
  if (e.isComposing) return;
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step && e.key !== 'Enter') return;
  e.preventDefault();
  if (step) {
    activeProject += step;
    renderProjects();
    document.querySelector('.project.active')?.scrollIntoView({ block: 'nearest' });
  } else {
    const p = matchedProjects()[activeProject];
    if (p) pickProject(p.cwd);
  }
});
$('projectList').addEventListener('click', (e) => {
  const dir = e.target.closest('[data-dir]')?.dataset.dir;
  if (dir) pickProject(dir);
});
$('sessionSel').addEventListener('change', onSessionChange);
$('engineSel').addEventListener('change', () => { syncModelsToEngine(); loadMcp(); });
$('mcpBox').addEventListener('change', syncMcpWarn);
$('joinBtn').addEventListener('click', () => join(false));
$('joinMoreBtn').addEventListener('click', () => join(true));
$('joinDlg').addEventListener('change', refreshJoin);
$('joinDlg').addEventListener('input', refreshJoin);
