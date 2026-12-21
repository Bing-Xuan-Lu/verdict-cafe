const TOUR_KEY = 'meet.tourSeen';
const TOUR_STEPS = [
  { target: 'joinCore', text: '先拉人進來：選一個最近用過的專案、選用哪家 AI，按「加入會議」。可以加好幾個專案。帶舊對話、換模型這些都收在下面的「進階設定」，不改也能開會。' },
  { target: 'topicInput', text: '在這裡寫這場會議要討論什麼，按 Enter 就套用。每位 AI 發言前都會看到議題。' },
  { target: 'reqBtn', text: '要做規劃，就按這裡附上你自己寫的需求檔。AI 會逐條讀完，散會時每一條都要寫出下落；需求沒寫的功能只會列成「AI 提議」，不會混進決議。' },
  { target: 'textInput', text: '輸入問題。用 @專案名稱 指定問誰，沒指定就全員回答；AI 回答裡 @ 到別人時，會自動轉問。按「送出」或 Ctrl+Enter。' },
  { target: 'viewDesk', text: 'AI 討論出需要你決定的事，會自動排到決議桌：並排各方的做法、理由和證據。你按「同意這個做法」就定案，AI 不能替你決定。' },
  { target: 'endBtn', text: '討論完按這裡。每個專案會整理自己的決議和待辦，集中存進會議室的 data/meetings/，回 VS Code 開那個專案時會提示決議在哪，叫它照著做。' },
];
let tourIndex = -1;
let activeSteps = TOUR_STEPS;

/**
 * 精簡模式下把被藏起來的步驟跳過，不要把引導框指到看不見的按鈕
 */
function visibleTourSteps() {
  return TOUR_STEPS.filter((step) => {
    const el = $(step.target);
    if (!el) return false;
    return !(document.body.dataset.ui === 'simple' && el.classList.contains('full-only') && !el.classList.contains('keep-visible'));
  });
}

function endTour() {
  document.querySelector('.tour-mask')?.remove();
  document.querySelector('.tour-tip')?.remove();
  document.querySelector('.tour-focus')?.classList.remove('tour-focus');
  window.removeEventListener('resize', placeTip);
  window.removeEventListener('scroll', placeTip, true);
  tourIndex = -1;
  render();
  localStorage.setItem(TOUR_KEY, '1');
}

function placeTip() {
  const step = activeSteps[tourIndex];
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
  if (i >= activeSteps.length) return endTour();
  tourIndex = i;
  applyStage();
  document.querySelector('.tour-focus')?.classList.remove('tour-focus');
  const step = activeSteps[i];
  const el = $(step.target);
  if (step.target === 'textInput') showView('talk');
  if (el.closest('details')) el.closest('details').open = true;
  el.scrollIntoView({ block: 'center' });
  el.classList.add('tour-focus');
  const tip = document.querySelector('.tour-tip');
  const last = i === activeSteps.length - 1;
  tip.innerHTML = `<p>${esc(step.text)}</p>
    <div class="tour-actions"><span class="tour-step">${i + 1} / ${activeSteps.length}</span>
    <button class="tour-skip">略過</button><button class="primary tour-next">${last ? '開始使用' : '下一步'}</button></div>`;
  tip.querySelector('.tour-skip').onclick = endTour;
  tip.querySelector('.tour-next').onclick = () => showTourStep(i + 1);
  placeTip();
  tip.querySelector('.tour-next').focus({ preventScroll: true });
}

function startTour() {
  if (tourIndex >= 0) return;
  $('manageMenu').hidePopover();
  activeSteps = visibleTourSteps();
  if (!activeSteps.length) return;
  const mask = document.createElement('div');
  mask.className = 'tour-mask';
  const tip = document.createElement('div');
  tip.className = 'tour-tip';
  tip.setAttribute('role', 'dialog');
  tip.setAttribute('aria-label', '新手引導');
  document.body.append(mask, tip);
  window.addEventListener('resize', placeTip);
  window.addEventListener('scroll', placeTip, true);
  showTourStep(0);
}

$('tourBtn').addEventListener('click', startTour);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tourIndex >= 0) endTour();
});
