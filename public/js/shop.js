/** 招牌外框、店名和整間店的亮色都用同一個燈色 */
const SHOP_LIGHTS = { amber: '#ffb938', green: '#62e39a', cyan: '#5fd4ee', pink: '#ff8fb8' };

const shopName = () => localStorage.getItem('meet.shop') || 'AI 網咖';

/**
 * 套用店名與燈色；只存在這台電腦的瀏覽器
 */
function applyShop() {
  const saved = localStorage.getItem('meet.light');
  const light = SHOP_LIGHTS[saved] ? saved : 'amber';
  document.documentElement.style.setProperty('--glow', SHOP_LIGHTS[light]);
  $('shopName').value = shopName();
  for (const b of document.querySelectorAll('[data-light]')) b.setAttribute('aria-pressed', b.dataset.light === light);
}

$('shopName').addEventListener('change', () => {
  localStorage.setItem('meet.shop', $('shopName').value.trim());
  applyShop();
  renderPermission();
});
$('shopName').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) e.target.blur(); });
$('shopLights').addEventListener('click', (e) => {
  const light = e.target.closest('[data-light]')?.dataset.light;
  if (!light) return;
  localStorage.setItem('meet.light', light);
  applyShop();
  replay(document.querySelector('.sign'), 'light-on');
});
applyShop();
