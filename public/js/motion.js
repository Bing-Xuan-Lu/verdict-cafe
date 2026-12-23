/** 剛出現的東西進場要多久；這段時間內畫面重畫，動畫要接著播而不是重頭來 */
const ENTER_MS = 600;
const firstSeen = new Map();

/**
 * 從頭播一次 CSS 動畫
 * @param {HTMLElement} el
 * @param {string} name
 */
function replay(el, name) {
  el.classList.remove(name);
  // 讀一次寬度，瀏覽器才會把動畫從頭播
  void el.offsetWidth;
  el.classList.add(name);
}

/**
 * 清單每次都整份重畫，只讓這次新出現的項目播進場動畫；第一次打開頁面時全部算舊的
 * @param {HTMLElement} box
 * @param {string} attr 認得出是同一項的 data 屬性，例如 data-seat
 */
function animateNew(box, attr) {
  const now = performance.now();
  const opened = !firstSeen.has(attr);
  if (opened) firstSeen.set(attr, new Map());
  const seen = firstSeen.get(attr);
  for (const el of box.querySelectorAll(`[${attr}]`)) {
    const id = el.getAttribute(attr);
    if (!seen.has(id)) seen.set(id, opened ? -Infinity : now);
    const age = now - seen.get(id);
    if (age >= ENTER_MS) continue;
    el.style.setProperty('--age', `${-age}ms`);
    el.classList.add('entering');
  }
}

/**
 * 重畫後讓一直在播的動畫接回原本的節拍，才不會每次更新都抖一下
 * @param {HTMLElement} box
 */
function keepBeat(box) {
  for (const a of box.getAnimations({ subtree: true })) {
    if (a.effect.getTiming().iterations === Infinity) a.startTime = 0;
  }
}

/** 滑到發言或 @名字 上時，左邊那台機台跟著亮 */
let pointedName = '';

function lightSeat() {
  for (const seat of document.querySelectorAll('[data-seat-name]')) seat.classList.toggle('pointed', seat.dataset.seatName === pointedName);
}

document.addEventListener('pointerover', (e) => {
  const from = e.target.closest?.('[data-from], [data-chip]');
  const name = from?.dataset.from || from?.dataset.chip || '';
  if (name === pointedName) return;
  pointedName = name;
  lightSeat();
});
