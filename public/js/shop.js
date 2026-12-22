/** glow 是店名和整間店的燈色，frame 是招牌外框燈管；兩個顏色不同才像霓虹燈 */
const SHOP_LIGHTS = {
  amber: { glow: '#ffb938', frame: '#5aa9ff' },
  green: { glow: '#62e39a', frame: '#ffb938' },
  cyan: { glow: '#5fd4ee', frame: '#ff6b7f' },
  pink: { glow: '#ff8fb8', frame: '#5fd4ee' },
};

const shopName = () => localStorage.getItem('meet.shop') || 'AI 網咖';

/**
 * 套用店名與燈色；只存在這台電腦的瀏覽器
 */
function applyShop() {
  const saved = localStorage.getItem('meet.light');
  const light = SHOP_LIGHTS[saved] ? saved : 'amber';
  for (const [name, color] of Object.entries(SHOP_LIGHTS[light])) document.documentElement.style.setProperty(`--${name}`, color);
  $('shopName').value = shopName();
  for (const b of document.querySelectorAll('[data-light]')) b.setAttribute('aria-pressed', b.dataset.light === light);
}

$('shopName').addEventListener('change', () => {
  localStorage.setItem('meet.shop', $('shopName').value.trim());
  applyShop();
  renderPermission();
});
$('shopLights').addEventListener('click', (e) => {
  const light = e.target.closest('[data-light]')?.dataset.light;
  if (!light) return;
  localStorage.setItem('meet.light', light);
  applyShop();
  const sign = document.querySelector('.sign');
  sign.classList.remove('light-on');
  // 讀一次寬度，瀏覽器才會把動畫從頭播
  void sign.offsetWidth;
  sign.classList.add('light-on');
});
applyShop();
