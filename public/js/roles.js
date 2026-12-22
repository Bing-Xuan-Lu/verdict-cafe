let roster = { groups: [], scenes: [] };
let editingRoster = false;
let editingName = '';

const allRoles = () => roster.groups.flatMap((g) => g.roles);

/**
 * @param {string} name
 */
const findRole = (name) => allRoles().find((r) => r.name === name);

/**
 * 角色旁邊標出開過幾場，滑鼠移上去看各家 AI 擔任這個角色的成績
 * @param {object} role
 */
function roleButtonHtml(role) {
  const count = role.records.reduce((n, x) => n + x.matches, 0);
  const steps = role.steps?.length ? [`做事步驟：\n${role.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`] : [];
  const title = [role.role, ...steps, ...role.records.map((x) => `${engineLabel(x.engine)}：${x.matches} 場，平均 ${x.avgScore} 分`)].join('\n');
  return `<button type="button" data-role="${esc(role.name)}" title="${esc(title)}"><b>${esc(role.name)}${count ? `（${count} 場）` : ''}</b><span>${esc(role.tip || '')}${steps.length ? `（有 ${role.steps.length} 個做事步驟）` : ''}</span></button>`;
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
  refreshJoin();
}

/** 重讀這台電腦的角色名單；已經選好的角色換成最新內容，被刪掉的就取消選取 */
async function loadRoster() {
  roster = await api('/api/roles');
  pickedRoles = pickedRoles.map((r) => findRole(r.name)).filter(Boolean);
  pickedScene = roster.scenes.find((s) => s.name === pickedScene?.name) || null;
  renderRoster();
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
    points: [{ label: '會消失', tone: 'lose', text: '名單上的這個角色和它的職責；「這場要做什麼」也不會再建議它。' }, { label: '不受影響', tone: 'keep', text: '已經入座的 AI、會員卡和以前的戰績。' }],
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
$('rosterEdit').addEventListener('click', () => setRosterEditing(!editingRoster));
$('roleForm').addEventListener('submit', (e) => {
  e.preventDefault();
  submitRoster($('roleDlg'), '/api/roles/save', {
    old: editingName, group: $('roleGroup').value, name: $('roleName').value, tip: $('roleTip').value,
    role: $('roleDuty').value, steps: $('roleSteps').value, muted: $('roleMuted').checked, strong: $('roleStrong').checked,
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
