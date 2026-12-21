let members = [];
const pickedMembers = new Set();

/**
 * 加第二位時最常卡在「角色職責不知道怎麼寫」；level 是建議用哪一級模型，不全部用最貴的
 */
const ROLE_TEMPLATES = [
  { name: '後端', level: 'recommended', role: '後端，負責資料表、API 契約、排程與錯誤處理' },
  { name: '前端', level: 'recommended', role: '前端，負責畫面欄位、操作流程、空資料與錯誤顯示' },
  { name: '審查', level: 'recommended', role: '審查／QA，專找邏輯漏洞、邊界條件、沒附證據的主張，主動用【意見】挑毛病' },
  { name: '風控', level: 'recommended', role: '安全／風控，檢查權限越界、資料外洩、誤刪與異常輸入' },
  { name: '架構師', level: 'strong', muted: true, role: '架構師，負責系統邊界、技術選型，意見衝突時提出最後建議給主持人決定' },
];

/**
 * @param {object} card
 */
const isSeated = (card) => state.participants.some((p) => p.name.toLowerCase() === card.name.toLowerCase());

/**
 * 卡片現在能不能按，不能按的原因直接寫在卡片上
 * @param {object} card
 */
function memberState(card) {
  if (isSeated(card)) return { off: true, text: '已入座' };
  if (card.blocked) return { off: true, text: card.blocked };
  return { off: false, text: card.notes.join('；') };
}

/**
 * @param {object} card
 */
function memberHtml(card) {
  const { off, text } = memberState(card);
  const folder = card.dir.split(/[\\/]/).filter(Boolean).pop() || card.dir;
  const detail = [folder, engineLabel(card.engine), card.modelLabel || '預設', card.muted && '先旁聽'].filter(Boolean).join('｜');
  return `<div class="member ${off ? 'off' : ''}">
    <label title="${esc(card.dir)}${card.role ? `\n角色：${esc(card.role)}` : ''}">
      <input type="checkbox" data-pick="${card.id}" ${off ? 'disabled' : ''} ${pickedMembers.has(card.id) ? 'checked' : ''}>
      <span><b>@${esc(card.name)}</b><span class="member-detail">${esc(detail)}</span>
      ${card.mcp.length ? `<span class="member-detail">MCP：${esc(card.mcp.join('、'))}</span>` : ''}
      ${text ? `<span class="member-note">${esc(text)}</span>` : ''}</span>
    </label>
    <button type="button" class="x" data-forget="${card.id}" aria-label="刪掉 @${esc(card.name)} 的會員卡" title="刪掉這張會員卡">✕</button>
  </div>`;
}

function renderMembers() {
  const box = $('memberBox');
  for (const card of members) if (memberState(card).off) pickedMembers.delete(card.id);
  box.hidden = !members.length;
  setHtml($('memberList'), members.map(memberHtml).join(''));
  const count = pickedMembers.size;
  $('memberSeat').disabled = !count || joining;
  $('memberSeat').textContent = count > 1 ? `${count} 位一起入座` : '入座';
}

async function loadMembers() {
  members = await api('/api/members');
  for (const id of pickedMembers) if (!members.some((c) => c.id === id)) pickedMembers.delete(id);
  renderMembers();
}

async function seatMembers() {
  joining = true;
  renderMembers();
  try {
    const results = await api('/api/members/seat', { ids: [...pickedMembers] });
    pickedMembers.clear();
    const failed = results.filter((r) => !r.ok);
    const seated = results.filter((r) => r.ok);
    const notes = seated.flatMap((r) => r.notes.map((n) => `@${r.name}：${n}`));
    if (seated.length) toast([`${seated.map((r) => `@${r.name}`).join('、')} 已經入座`, ...notes].join('\n'), notes.length ? 'info' : 'ok');
    if (failed.length) toast(failed.map((r) => `@${r.name} 沒有入座：${r.error}`).join('\n'), 'error');
  } finally {
    joining = false;
    await loadMembers();
  }
}

/**
 * @param {string} participantId
 */
async function saveMember(participantId) {
  const p = state.participants.find((x) => x.id === participantId);
  if (!p) return;
  const old = members.find((c) => c.name.toLowerCase() === p.name.toLowerCase() && sameFolderKey(c.dir) === sameFolderKey(p.dir));
  if (old) {
    const yes = await askConfirm({
      tag: '會換掉舊的設定', tone: 'safe', title: `更新 @${p.name} 的會員卡？`, ok: '更新會員卡',
      points: [
        { label: '原本', text: [engineLabel(old.engine), old.modelLabel || '預設', old.role].filter(Boolean).join('｜') },
        { label: '改成', text: [engineLabel(p.engine), p.modelLabel || '預設', p.role].filter(Boolean).join('｜') },
      ],
    });
    if (!yes) return;
  }
  await api('/api/members', { participantId, overwrite: Boolean(old) });
  await loadMembers();
  toast(`@${p.name} 已存成會員卡，下次在左邊勾選就能入座`);
}

/**
 * @param {string} id
 */
async function forgetMember(id) {
  const card = members.find((c) => c.id === id);
  if (!card) return;
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: `刪掉 @${card.name} 的會員卡？`, ok: '刪掉會員卡',
    points: [{ label: '會消失', tone: 'lose', text: '這張卡片記住的專案、模型、角色和 MCP。' }, { label: '不受影響', tone: 'keep', text: '已經入座的 AI 和專案本身。' }],
  });
  if (!yes) return;
  await api('/api/members/remove', { id });
  await loadMembers();
}

/**
 * 角色範本帶入職責、建議模型，並取一個分得出角色的名稱
 */
function applyRoleTemplate() {
  const t = ROLE_TEMPLATES[$('roleTemplate').value];
  if (!t) return;
  $('roleInput').value = t.role;
  const folder = $('dirInput').value.trim().split(/[\\/]/).filter(Boolean).pop();
  if (folder) $('nameInput').value = `${folder}-${t.name}`;
  // 貴的模型先旁聽，卡關時才叫他，不用每一輪都付一次
  $('mutedChk').checked = Boolean(t.muted);
  const models = engineList.find((e) => e.id === $('engineSel').value)?.models;
  $('modelSel').value = models?.[t.level] || models?.recommended || '';
  refreshJoin();
}

$('roleTemplate').innerHTML = '<option value="">自己寫</option>'
  + ROLE_TEMPLATES.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join('');
$('roleTemplate').addEventListener('change', applyRoleTemplate);
$('roleInput').addEventListener('input', () => { $('roleTemplate').value = ''; });
$('memberList').addEventListener('change', (e) => {
  const id = e.target.dataset.pick;
  if (!id) return;
  if (e.target.checked) pickedMembers.add(id);
  else pickedMembers.delete(id);
  renderMembers();
});
$('memberList').addEventListener('click', (e) => {
  const id = e.target.closest('[data-forget]')?.dataset.forget;
  if (id) forgetMember(id).catch(showError);
});
$('memberSeat').addEventListener('click', () => seatMembers().catch(showError));
// 使用者可能剛在檔案總管搬過資料夾，切回來時卡片狀態要是新的
window.addEventListener('focus', () => { if (members.length) loadMembers().catch(showError); });
