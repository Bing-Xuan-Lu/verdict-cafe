const TOAST_MAX = 2;
/** 短句 3 秒；後端的長錯誤訊息 3 秒讀不完，超過 30 字才照字數加長 */
const toastMs = (text) => Math.min(8000, 3000 + Math.max(0, text.length - 30) * 80);
const TOAST_MARK = { ok: '✓', info: 'i', error: '!' };

/**
 * 開著 showModal 的視窗時，視窗以外的東西都點不到，通知要搬進視窗裡才關得掉
 */
function raiseToasts() {
  const layer = $('toasts');
  if (!layer) return;
  const host = document.querySelector('dialog:modal') || document.body;
  if (layer.parentNode !== host) host.append(layer);
  const composer = document.querySelector('.composer');
  const above = host === document.body && composer?.checkVisibility() ? innerHeight - composer.getBoundingClientRect().top : 0;
  layer.style.bottom = `${above > 0 && above < innerHeight / 2 ? above + 12 : 16}px`;
  if (layer.matches(':popover-open')) layer.hidePopover();
  if (layer.children.length) layer.showPopover();
}

/**
 * @param {string} text
 * @param {'ok'|'info'|'error'} [tone]
 * @param {{sticky?: boolean}} [opt] sticky＝不會自己消失，要使用者按掉
 */
function toast(text, tone = 'ok', { sticky = false } = {}) {
  const layer = $('toasts');
  if (!layer) return;
  for (const old of [...layer.children]) if (old.dataset.text === text) old.remove();
  const box = document.createElement('div');
  box.className = `toast ${tone}`;
  box.dataset.text = text;
  box.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  box.innerHTML = `<span class="toast-mark" aria-hidden="true">${TOAST_MARK[tone]}</span><p>${esc(text)}</p><button type="button" aria-label="關掉這則通知">✕</button>`;
  const close = () => {
    box.remove();
    if (!layer.children.length && layer.matches(':popover-open')) layer.hidePopover();
  };
  box.querySelector('button').onclick = close;
  if (sticky) box.dataset.sticky = '1';
  layer.append(box);
  while (layer.children.length > TOAST_MAX) (layer.querySelector('.toast:not([data-sticky])') || layer.firstElementChild).remove();
  raiseToasts();
  if (sticky) return;
  let timer = setTimeout(close, toastMs(text));
  box.onmouseenter = () => clearTimeout(timer);
  box.onmouseleave = () => { timer = setTimeout(close, 2000); };
}

/**
 * @param {Error} e
 */
function showError(e) {
  toast(e.message, 'error');
}

/**
 * 跳出確認框，按了確定才回 true
 * @param {object} opt
 * @param {string} opt.title
 * @param {{label: string, text: string, tone?: 'keep'|'lose'}[]} opt.points
 * @param {string} opt.ok 確定按鈕上的字
 * @param {'safe'|'danger'} opt.tone safe＝東西會留下；danger＝會消失
 * @param {string} opt.tag 標題上方那行標示
 * @param {boolean} [opt.offerExport] 附上「先匯出會議紀錄」
 * @returns {Promise<boolean>}
 */
function askConfirm({ title, points, ok, alt = '', tone, tag, offerExport = false }) {
  const dlg = $('confirmDlg');
  dlg.className = `box-dlg confirm-dlg ${tone}`;
  $('confirmTag').textContent = tag;
  $('confirmTitle').textContent = title;
  $('confirmBody').innerHTML = points.map((p) => `<dt class="${p.tone || ''}">${esc(p.label)}</dt><dd>${esc(p.text)}</dd>`).join('');
  $('confirmExport').hidden = !offerExport;
  $('confirmAlt').hidden = !alt;
  $('confirmAlt').textContent = alt;
  $('confirmOk').textContent = ok;
  dlg.returnValue = '';
  dlg.showModal();
  $(tone === 'danger' ? 'confirmCancel' : 'confirmOk').focus();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'alt' ? 'alt' : dlg.returnValue === 'ok'), { once: true });
  });
}

const TIPS = {
  uiMode: ['精簡和完整模式差在哪', '只差在少用的設定要不要顯示，不影響 AI 怎麼回答，也不影響額度。開會中可以隨時切換。\n完整模式會多出：\n・附原始需求檔（議題右邊）\n・進階發言設定：每人答幾次、最多幾則、用量上限等（輸入框下面）\n・外掛工具 MCP（「＋ 拉 AI 進來」的視窗裡）\n・允許讀取的資料夾（這個選單裡）\n已經設定過的，精簡模式也會顯示。'],
  session: ['session（舊對話）', '你以前跟 AI 聊過的一場對話。帶進來，AI 會先把那場對話整理成摘要，帶著摘要開會；不帶就是從零開始，它會自己讀專案的程式碼。你原本的對話不會被改到。'],
  model: ['模型', '同一家 AI 的不同等級。越強的越會想，也越吃額度。不知道選哪個就用「會議室建議」的。'],
  mcp: ['MCP（外掛工具）', '讓 AI 多會幾件事的外掛，例如查資料庫、開瀏覽器。預設全部不開：開了每次發言都會多用額度，而且會議室擋不住它改東西。不確定就不要勾。'],
  role: ['怎麼選角色', '點最接近的一件事，會選好建議的角色，不要的按 ✕ 拿掉。都不像，就打開「自己挑角色」。\n按「修改按鈕和角色」可以新增、改掉或刪掉，每台電腦各有自己的一份。\n角色決定這位 AI 負責看什麼。同一個專案的每一位要挑不同角色，不然講出來的會一樣。\n戰績榜照角色累計，所以先從名單挑。角色旁邊的數字是開過幾場。'],
  mode: ['三種模式差在哪', '互相討論：這場的第一題，大家先各自作答（互相看不到），再看過彼此的答案只談不同的地方，所以每人會講兩次。之後 AI 回答裡提到 @誰，就接著叫那一位回答。\n只回答被問到的：答完就停。\n各自作答：大家一起答，這一輪互相看不到答案，不會被別人帶著走；答完再換別的模式，叫他們比較。'],
  rounds: ['每人答幾次、這次最多幾則', '每人答幾次：被問到的人各答幾次，「各自作答」用不到。\n這次最多幾則：按一次送出最多讓 AI 講幾則，避免他們互相 @ 停不下來。'],
  budget: ['用量上限', '每則發言講完會檢查一次用量，到了上限就暫停，不再叫下一位；講到一半的不會被打斷，所以實際用量會比上限多一點。\n這次：從你按送出算起，到大家講完為止。\n整場：從開會到現在的總和。到了之後，每次發問只會有一位回答，要多人回答就調高。\n「約夠幾則」是估的：還沒人講話時，先用一則 300k 算；有人講過，就用這場的平均。AI 讀的檔案越多，一則用得越多。\n上限跟著這場會議走：你在這裡改、或請 AI 主持改，都是同一組數字。改完按送出就生效。\n填 0 就是不限。'],
  lite: ['只是問問題', '只是查現況、問單一問題時用。會議室只給 AI 最基本的規則，開場少帶一大段說明，比較省額度。\n這時 AI 不會把事情排到決議桌，也不會寫檔。要正式討論就取消勾選，會議室會把完整規則補給它。'],
  pasted: ['貼上別的 AI 寫的', '你把別的 AI 起草的內容貼進來時勾。與會者會知道這段不是你親口講的需求，裡面原始需求沒寫的功能只算 AI 提議，不會當成你要做的事。\n送出後會自動取消勾選。'],
  usage: ['用量怎麼看', '新讀：AI 第一次讀進去的內容。\n輸出：AI 寫出來的內容。\n重複讀：AI 每查一次檔案，就會把手上的內容整份再送一次，這部分單價低很多，但數字會滾得很快。一位 AI 一次發言查很多次檔，就會衝到上百萬。\n用量上限算的是三個加起來。\n金額只有 Claude 會提供，是照 API 價格換算的估計值；用訂閱帳號時不會另外扣款，消耗的是額度。'],
};

/**
 * @param {HTMLElement} btn
 */
function openTip(btn) {
  const box = $('tipBox');
  const [title, text] = TIPS[btn.dataset.tip];
  box.innerHTML = `<b>${esc(title)}</b><p>${esc(text)}</p>`;
  // 指明是哪顆按鈕開的，從「⚙ 管理」選單裡打開說明時，選單才不會跟著關掉
  box.showPopover({ source: btn });
  const at = btn.getBoundingClientRect();
  const below = at.bottom + 8 + box.offsetHeight < innerHeight;
  box.style.top = `${Math.max(8, below ? at.bottom + 8 : at.top - 8 - box.offsetHeight)}px`;
  box.style.left = `${Math.max(8, Math.min(at.left, innerWidth - box.offsetWidth - 8))}px`;
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tip]');
  if (btn) openTip(btn);
});
// close 事件不會往上冒，要在捕捉階段才聽得到
document.addEventListener('close', (e) => { if (e.target.matches?.('dialog')) raiseToasts(); }, true);
