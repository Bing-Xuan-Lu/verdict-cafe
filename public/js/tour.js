const TOUR_KEY = 'meet.tourSeen';
const TOUR_STEPS = [
  { target: 'joinOpenBtn', text: '先拉 AI 進來：選專案，再點這場要做什麼，會幫你選好角色。' },
  { target: 'topicInput', text: '寫這場要討論什麼，按 Enter 套用。每位 AI 都會看到。' },
  { target: 'reqBtn', text: '有自己寫的需求檔就附在這裡，AI 會逐條讀完。你沒寫的功能，會另外標成「AI 提議」。' },
  { target: 'textInput', text: '在這裡發問，沒指定就全部回答。只想問一位，先按輸入框上面他的名字。' },
  { target: 'sendMoreBtn', text: '這裡可以選最多花多少額度。用完會先停下來問你，再給一份就接著做。' },
  { target: 'viewDesk', text: '需要你決定的事會排到這裡，按「選這個」就定案。看不懂就打你的疑問，按「看不懂，問 AI」。' },
  { target: 'pairBtn', text: '討論好、要動手改程式時才按這裡：一位改檔，另一位檢查，一次一小步。只是討論不用開。' },
  { target: 'endBtn', text: '討論完按這裡，決議會存成檔案。把檔案路徑貼給那個專案的 AI，叫它照著做。' },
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
    ${last ? '' : '<button class="tour-skip">略過</button>'}<button class="primary tour-next">${last ? '開始使用' : '下一步'}</button></div>`;
  tip.querySelector('.tour-skip')?.addEventListener('click', endTour);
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
  $('pairBtn').hidden = false;
  showTourStep(0);
}

$('tourBtn').addEventListener('click', startTour);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && tourIndex >= 0) endTour();
});
