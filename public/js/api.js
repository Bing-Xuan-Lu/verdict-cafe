const $ = (id) => document.getElementById(id);

/**
 * @param {string} s
 */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {string} url
 * @param {object} [body]
 */
async function api(url, body) {
  let res;
  try {
    res = await fetch(url, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('連不到會議室，可能已經被關掉；雙擊 start.bat 可以重新打開');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const drawnHtml = new WeakMap();

/**
 * 內容沒變就不重畫，會議進行中才不會一直打斷使用者選取文字或鍵盤焦點
 * @param {HTMLElement} el
 * @param {string} html
 * @returns {boolean} 有沒有重畫
 */
function setHtml(el, html) {
  if (drawnHtml.get(el) === html) return false;
  drawnHtml.set(el, html);
  el.innerHTML = html;
  return true;
}
