/** 一般人不知道該填幾萬 token，所以給幾個份量選；0 是不限 */
const BUDGETS = {
  save: { name: '省著用', roundTokens: 500000, meetingTokens: 1500000 },
  normal: { name: '一般', roundTokens: 1500000, meetingTokens: 5000000 },
  more: { name: '多給一點', roundTokens: 3000000, meetingTokens: 10000000 },
  none: { name: '不限', roundTokens: 0, meetingTokens: 0 },
};
const TYPICAL_TURN_TOKENS = 300000;

/** 使用者選了、還沒跟著發問送出去的上限 */
let pickedLimits = null;

/** 要送出的上限；沒有另外選就維持會議現在的 */
const limitValues = () => {
  const { roundTokens, meetingTokens } = pickedLimits || state.limits || BUDGETS.normal;
  return { roundTokens, meetingTokens };
};

/** 目前的上限是哪一種份量；AI 主持另外設過、對不上任何一種時是空的 */
function budgetKey() {
  const now = limitValues();
  return Object.keys(BUDGETS).find((k) => BUDGETS[k].roundTokens === now.roundTokens && BUDGETS[k].meetingTokens === now.meetingTokens) || '';
}

/** 整場額度用完了 */
function overMeeting() {
  const { meetingTokens } = limitValues();
  return Boolean(meetingTokens) && billedTokens(state.usage) >= meetingTokens;
}

/**
 * 剩下的額度大約還夠幾則發言；這場還沒有人發言時用常見值估
 * @param {number} limit
 */
function turnsLeft(limit) {
  if (!limit) return '';
  const used = state.messages.filter((m) => m.kind === 'ai' && m.usage).map((m) => billedTokens(m.usage)).filter(Boolean);
  const perTurn = used.length ? used.reduce((sum, n) => sum + n, 0) / used.length : TYPICAL_TURN_TOKENS;
  const turns = Math.floor((limit - billedTokens(state.usage)) / perTurn);
  if (turns < 1) return '（已經用完）';
  return turns > 100 ? '（還夠 AI 講 100 則以上）' : `（還夠 AI 講約 ${turns} 則）`;
}

/** 選單打開時不重畫，不然正在挑的選項會跳掉 */
function syncLimits() {
  const box = $('budgetSel');
  if (document.activeElement !== box) {
    const key = budgetKey();
    const own = key ? '' : `<option value="">這場另外設的${turnsLeft(limitValues().meetingTokens)}</option>`;
    setHtml(box, own + Object.entries(BUDGETS).map(([k, b]) => `<option value="${k}">${b.name}${turnsLeft(b.meetingTokens)}</option>`).join(''));
    box.value = key;
  }
  renderSendMore();
}

/** 再給一份同樣的額度；用掉的比一份還多時，加到夠用為止 */
function raiseLimits() {
  const { roundTokens, meetingTokens } = limitValues();
  if (!overMeeting()) {
    pickedLimits = { roundTokens: roundTokens * 2, meetingTokens };
    return;
  }
  const shares = Math.floor(billedTokens(state.usage) / meetingTokens) + 1;
  pickedLimits = { roundTokens, meetingTokens: meetingTokens * shares };
}

/** 收起來時標出哪幾項不是預設值；上次改過的會記住，不標使用者不會發現還在生效 */
function renderSendMore() {
  const blind = $('modeSel').value === 'blind';
  const isDefault = (id) => $(id).value === $(id).defaultValue;
  const budget = budgetKey();
  $('roundsControl').hidden = blind;
  const changed = [
    budget !== 'normal' && `額度${budget ? BUDGETS[budget].name : '另外設過'}`,
    ...(state.pair ? [] : [
      !blind && !isDefault('roundsInput') && `每人答 ${$('roundsInput').value} 次`,
      !isDefault('maxInput') && `最多 ${$('maxInput').value} 則`,
      $('liteChk').checked && '只是問問題',
      $('pastedChk').checked && '貼上別的 AI 寫的',
    ]),
  ].filter(Boolean);
  $('sendMoreState').textContent = changed.length ? `：${changed.join('、')}` : '';
  $('sendMoreBtn').classList.toggle('keep-visible', changed.length > 0);
}

$('sendMoreBtn').addEventListener('click', () => {
  const open = $('sendMore').hidden;
  $('sendMore').hidden = !open;
  $('sendMoreBtn').setAttribute('aria-expanded', open);
});
$('budgetSel').addEventListener('change', (e) => {
  if (BUDGETS[e.target.value]) pickedLimits = { ...BUDGETS[e.target.value] };
});
document.querySelector('.composer').addEventListener('input', renderSendMore);
