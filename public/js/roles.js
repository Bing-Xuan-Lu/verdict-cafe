let roster = { groups: [], scenes: [] };
let editingRoster = false;
let editingName = '';

const allRoles = () => roster.groups.flatMap((g) => g.roles);

/**
 * @param {string} name
 */
const findRole = (name) => allRoles().find((r) => r.name === name);

/**
 * 角色平常由哪家 AI、哪個模型擔任
 * @param {{engine: string, modelLabel: string}} x
 */
const aiText = (x) => [engineLabel(x.engine), (x.modelLabel || '預設').replace('（會議室建議）', '')].join('｜');

/** 角色記住的 AI 現在能用才帶入 */
const usualOf = (role) => (role?.usual && !role.usual.blocked ? role.usual : null);

/**
 * 角色記住的 AI 寫成一句話；沒記就是空的
 * @param {object} role
 */
function usualText(role) {
  if (!role.usual) return '';
  if (role.usual.blocked) return `平常由 ${engineLabel(role.usual.engine)} 擔任，現在不能用：${role.usual.blocked}`;
  return [`平常由 ${aiText(role.usual)} 擔任`, role.usual.note].filter(Boolean).join('；');
}

/**
 * 機台上的「以後都用這個」；不是名單上的角色就不顯示，已經記住的只標示
 * @param {object} p 與會者
 */
function usualButtonHtml(p) {
  const role = p.roleName && findRole(p.roleName);
  if (!role) return '';
  const same = role.usual?.engine === p.engine && role.usual.model === p.model;
  return `<button class="x" data-usual="${p.id}" ${same ? 'disabled' : ''} title="${same ? `「${esc(role.name)}」平常就由這個 AI 擔任；要取消，到角色名單修改這個角色` : `記住「${esc(role.name)}」以後都由 ${esc(aiText(p))} 擔任，下次選這個角色就直接帶入`}">${same ? '★ 平常就用這個' : '☆ 以後都用這個'}</button>`;
}

/**
 * @param {string} participantId
 */
async function saveUsual(participantId) {
  const p = state.participants.find((x) => x.id === participantId);
  if (!p) return;
  await api('/api/roles/usual', { participantId });
  await loadRoster();
  toast(`以後「${p.roleName}」都由 ${aiText(p)} 擔任，選這個角色就會直接帶入`);
}

/**
 * 名單上只列名稱，一眼看得完；說明放在同一行，指到哪個才顯示哪個
 * @param {object} role
 */
function roleButtonHtml(role) {
  return `<button type="button" data-role="${esc(role.name)}" aria-label="${esc(`${role.name}：${role.tip || ''}`)}">${esc(role.name)}</button>`;
}

/**
 * @param {object} [role] 沒指到角色時講怎麼選
 */
function showRoleHint(role) {
  const count = role?.records.reduce((n, x) => n + x.matches, 0);
  $('roleHint').innerHTML = role
    ? `<b>${esc(role.name)}</b>${esc([role.tip, usualText(role), count ? `開過 ${count} 場` : ''].filter(Boolean).join('｜'))}`
    : editingRoster ? '點一個角色來修改' : '點一下就選，可以選好幾位。滑到名稱上會說明他負責什麼。';
}

function renderRoster() {
  $('roleField').classList.toggle('editing', editingRoster);
  $('rosterEdit').textContent = editingRoster ? '改好了' : '修改按鈕和角色';
  $('rosterEdit').setAttribute('aria-pressed', editingRoster);
  $('rosterHint').hidden = !editingRoster;
  setHtml($('scenePick'), roster.scenes.map((s) => `<button type="button" data-scene="${esc(s.name)}" title="${esc(s.roles.join('、'))}">${esc(s.name)}</button>`).join('')
    + (editingRoster ? '<button type="button" class="roster-add" data-new="scene">＋ 新增按鈕</button>' : ''));
  setHtml($('rolePick'), roster.groups.map((g) => `<div role="group" aria-label="${esc(g.group)}"><span>${esc(g.group)}</span><div>${g.roles.map(roleButtonHtml).join('')}</div></div>`).join('')
    + (editingRoster ? '<button type="button" class="roster-add" data-new="role">＋ 新增角色</button>' : ''));
  showRoleHint();
  refreshJoin();
}

/** 重讀這台電腦的角色名單；已經選好的角色換成最新內容，被刪掉的就取消選取 */
async function loadRoster() {
  roster = await api('/api/roles');
  pickedRoles = pickedRoles.map((r) => findRole(r.name)).filter(Boolean);
  pickedScene = roster.scenes.find((s) => s.name === pickedScene?.name) || null;
  renderRoster();
  renderParticipants();
}

/**
 * @param {boolean} on
 */
function setRosterEditing(on) {
  editingRoster = on;
  if (on) {
    // 修改時點角色是打開來改，先前選的留著會分不清楚
    pickedScene = null;
    setRoles([]);
    $('roleAll').open = true;
  }
  renderRoster();
}

/**
 * @param {HTMLDialogElement} dlg
 * @param {string} name 要改的那一個；空字串是新增
 */
function openRosterDlg(dlg, name) {
  editingName = name;
  dlg.querySelector('.roster-error').textContent = '';
  dlg.querySelector('[data-remove]').hidden = !name;
  dlg.showModal();
}

/**
 * @param {string} name
 */
function openRoleDlg(name) {
  const role = findRole(name);
  $('roleDlgTitle').textContent = role ? `修改「${name}」` : '新增角色';
  $('roleName').value = role?.name || '';
  $('roleTip').value = role?.tip || '';
  $('roleDuty').value = role?.role || '';
  $('roleSteps').value = (role?.steps || []).join('\n');
  $('roleGroup').value = roster.groups.find((g) => g.roles.includes(role))?.group || '';
  $('roleGroups').innerHTML = roster.groups.map((g) => `<option value="${esc(g.group)}"></option>`).join('');
  $('roleMuted').checked = Boolean(role?.muted);
  $('roleStrong').checked = role?.level === 'strong';
  $('roleUsualRow').hidden = !role?.usual;
  $('roleUsual').checked = Boolean(role?.usual);
  $('roleUsualText').textContent = role?.usual ? `${usualText(role)}（取消勾選就不再記住）` : '';
  $('roleRenameNote').hidden = !role?.records.length;
  openRosterDlg($('roleDlg'), name);
}

/**
 * @param {string} name
 */
function openSceneDlg(name) {
  const scene = roster.scenes.find((s) => s.name === name);
  $('sceneDlgTitle').textContent = scene ? `修改「${name}」` : '新增按鈕';
  $('sceneName').value = scene?.name || '';
  $('sceneRoles').innerHTML = allRoles().map((r) => `<label class="check"><input type="checkbox" value="${esc(r.name)}" ${scene?.roles.includes(r.name) ? 'checked' : ''}>${esc(r.name)}</label>`).join('');
  openRosterDlg($('sceneDlg'), name);
}

/**
 * 存檔或刪除；失敗時視窗留著，原因寫在視窗裡
 * @param {HTMLDialogElement} dlg
 * @param {string} url
 * @param {object} body
 * @param {string} done
 */
async function submitRoster(dlg, url, body, done) {
  const buttons = dlg.querySelectorAll('.dlg-actions button');
  for (const b of buttons) b.disabled = true;
  try {
    await api(url, body);
    dlg.close();
    toast(done);
    await loadRoster();
  } catch (e) {
    if (dlg.open) dlg.querySelector('.roster-error').textContent = e.message;
    else showError(e);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

async function removeRole() {
  const name = editingName;
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: `刪掉「${name}」這個角色？`, ok: '刪掉角色',
    points: [{ label: '會消失', tone: 'lose', text: '名單上的這個角色和它的職責；「這場要做什麼」也不會再建議它。' }, { label: '不受影響', tone: 'keep', text: '已經入座的 AI 和以前的戰績。' }],
  });
  if (yes) await submitRoster($('roleDlg'), '/api/roles/remove', { name }, `已刪掉「${name}」`);
}

async function removeScene() {
  const name = editingName;
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: `刪掉「${name}」這個按鈕？`, ok: '刪掉按鈕',
    points: [{ label: '會消失', tone: 'lose', text: '「這場要做什麼」裡的這個按鈕。' }, { label: '不受影響', tone: 'keep', text: '它建議的角色都還在名單裡。' }],
  });
  if (yes) await submitRoster($('sceneDlg'), '/api/scenes/remove', { name }, `已刪掉「${name}」`);
}

$('roleField').addEventListener('click', (e) => {
  const role = e.target.closest('[data-role]')?.dataset.role;
  const scene = e.target.closest('[data-scene]')?.dataset.scene;
  const added = e.target.closest('[data-new]')?.dataset.new;
  if (added) (added === 'role' ? openRoleDlg : openSceneDlg)('');
  else if (role) editingRoster ? openRoleDlg(role) : toggleRole(findRole(role));
  else if (scene) editingRoster ? openSceneDlg(scene) : pickScene(roster.scenes.find((s) => s.name === scene));
});
for (const type of ['pointerover', 'focusin']) $('rolePick').addEventListener(type, (e) => {
  const name = e.target.closest('[data-role]')?.dataset.role;
  if (name) showRoleHint(findRole(name));
});
$('rosterEdit').addEventListener('click', () => setRosterEditing(!editingRoster));
$('roleForm').addEventListener('submit', (e) => {
  e.preventDefault();
  submitRoster($('roleDlg'), '/api/roles/save', {
    old: editingName, group: $('roleGroup').value, name: $('roleName').value, tip: $('roleTip').value,
    role: $('roleDuty').value, steps: $('roleSteps').value, muted: $('roleMuted').checked, strong: $('roleStrong').checked, forgetUsual: !$('roleUsual').checked,
  }, `「${$('roleName').value.trim()}」已存進角色名單`);
});
$('sceneForm').addEventListener('submit', (e) => {
  e.preventDefault();
  submitRoster($('sceneDlg'), '/api/scenes/save', {
    old: editingName, name: $('sceneName').value, roles: [...$('sceneRoles').querySelectorAll('input:checked')].map((i) => i.value),
  }, `「${$('sceneName').value.trim()}」已存好`);
});
$('roleRemove').addEventListener('click', () => removeRole().catch(showError));
$('sceneRemove').addEventListener('click', () => removeScene().catch(showError));
for (const btn of document.querySelectorAll('[data-close]')) btn.addEventListener('click', () => btn.closest('dialog').close());
