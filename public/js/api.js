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
  // 沒有這個介面時回的是純文字，多半是程式更新了、會議室還沒重新啟動
  const data = await res.json().catch(() => ({ error: '會議室還在跑舊版程式，沒有這個功能。開完會後關掉會議室，再雙擊 start.bat 打開' }));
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
