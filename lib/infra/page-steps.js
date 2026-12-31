const fs = require('fs');
const { withPage } = require('./browser');

const WAIT_LIMIT_MS = 5000;
const TEXT_LIMIT = 8000;
const LIST_LIMIT = 200;

const HELP = `動作寫在 actions 陣列，照順序做。selector 是 CSS 選擇器，頁面上要找得到；同一個選擇器對到好幾個時用第一個。
- {"type":"navigate","url":"/別的頁"}　換到別的頁
- {"type":"click","selector":"#save"} 或 {"type":"click","text":"儲存"}　按下去；text 是按鈕或連結上的字
- {"type":"type","selector":"[name=q]","text":"王","enter":true}　清掉原本的字再填；enter 是填完按 Enter，可以不寫
- {"type":"select","selector":"[name=dept]","value":"業務部"}　下拉選單，value 寫選項的值或看到的字
- {"type":"check","selector":"#agree"}、{"type":"uncheck","selector":"#agree"}　勾選、取消勾選
- {"type":"wait","selector":".row"} 或 {"type":"wait","ms":500}　等東西出現，最多 5 秒
- {"type":"extract","selector":"table"}　讀那一塊看得到的字；不寫 selector 就讀整頁
- {"type":"extract_all","selector":"tbody tr"}　每一個各讀一段，回傳陣列
- {"type":"evaluate","expression":"document.querySelectorAll('tbody tr').length"}　從頁面讀一個值
跳出來的對話框會自動按確定，內容列在 page.dialogs。shot 是會議室要的整頁截圖存到哪裡，由會議室填，操作裡不用寫。`;

/**
 * 找到要操作的那一個，捲進畫面，回傳中心點
 * @param {string|null} selector
 * @param {string|null} text
 */
function locate(selector, text) {
  const shown = (el) => el.getClientRects().length > 0;
  const words = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
  const buttons = () => [...document.querySelectorAll('button, a, [role=button], input[type=submit], input[type=button], label, summary')].filter(shown);
  const el = selector ? [...document.querySelectorAll(selector)].find(shown) || document.querySelector(selector) : buttons().find((x) => words(x) === text) || buttons().find((x) => words(x).includes(text));
  if (!el) return { error: `找不到 ${selector || `寫著「${text}」的按鈕或連結`}` };
  if (!shown(el)) return { error: `${selector || text} 沒有顯示在畫面上` };
  if (el.disabled) return { error: `${selector || text} 現在不能按` };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const top = document.elementFromPoint(x, y);
  if (top && !el.contains(top) && !top.contains(el)) return { error: `${selector || text} 被 <${top.tagName.toLowerCase()}${top.className && typeof top.className === 'string' ? ` class="${top.className}"` : ''}> 蓋住，按不到` };
  return { x, y };
}

/**
 * 準備填字；日期這類欄位不能一個字一個字打，直接放值
 * @param {string} selector
 * @param {string} text
 */
function prepareField(selector, text) {
  const el = document.querySelector(selector);
  if (!el) return { error: `找不到 ${selector}` };
  if (el.disabled || el.readOnly) return { error: `${selector} 不能填` };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (/^(date|time|month|week|datetime-local|color|range)$/.test(el.type)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { done: true };
  }
  if (el.isContentEditable) document.getSelection().selectAllChildren(el);
  else el.select?.();
  return {};
}

/**
 * @param {string} selector
 * @param {string} value
 */
function pickOption(selector, value) {
  const el = document.querySelector(selector);
  if (!el) return { error: `找不到 ${selector}` };
  const option = [...(el.options || [])].find((x) => x.value === value || x.text.trim() === value);
  if (!option) return { error: `${selector} 沒有「${value}」這個選項` };
  el.value = option.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { text: option.text.trim() };
}

/**
 * @param {object} found 頁面回報的結果
 */
function orThrow(found) {
  if (found?.error) throw new Error(found.error);
  return found;
}

const needs = (action, name) => {
  if (!action[name]) throw new Error(`${action.type} 要寫 ${name}`);
  return String(action[name]);
};

/**
 * @param {import('./browser').Page} page
 * @param {string|null} selector
 * @param {string|null} text
 */
async function click(page, selector, text) {
  const { x, y } = orThrow(await page.run(locate, selector, text));
  const at = { x, y, button: 'left', clickCount: 1 };
  await page.send('Input.dispatchMouseEvent', { ...at, type: 'mouseMoved' });
  await page.send('Input.dispatchMouseEvent', { ...at, type: 'mousePressed' });
  await page.send('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased' });
  await page.settle();
}

/**
 * @param {import('./browser').Page} page
 * @param {object} action
 * @param {boolean} want
 */
async function setChecked(page, action, want) {
  const selector = needs(action, 'selector');
  const state = (css) => {
    const el = document.querySelector(css);
    return el ? { checked: el.checked } : { error: `找不到 ${css}` };
  };
  if (orThrow(await page.run(state, selector)).checked === want) return { checked: want };
  await click(page, selector, null);
  const now = orThrow(await page.run(state, selector));
  if (now.checked !== want) throw new Error(`${selector} 按了以後還是${want ? '沒有勾' : '勾著'}`);
  return now;
}

/** 每種動作怎麼做；回傳值就是給測試的人看的結果 */
const ACTIONS = {
  navigate: async (page, action) => { await page.goto(needs(action, 'url')); },
  click: (page, action) => {
    if (!action.selector && !action.text) throw new Error('click 要寫 selector 或 text');
    return click(page, action.selector, action.text);
  },
  async type(page, action) {
    const selector = needs(action, 'selector');
    const text = String(action.text ?? '');
    const { done } = orThrow(await page.run(prepareField, selector, text));
    if (!done && text) await page.send('Input.insertText', { text });
    else if (!done) await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
    if (action.enter) {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await page.send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' });
      await page.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    } else {
      await page.run((css) => document.querySelector(css)?.blur(), selector);
    }
    await page.settle();
  },
  async select(page, action) {
    const picked = orThrow(await page.run(pickOption, needs(action, 'selector'), String(action.value ?? '')));
    await page.settle();
    return picked;
  },
  check: (page, action) => setChecked(page, action, true),
  uncheck: (page, action) => setChecked(page, action, false),
  async wait(page, action) {
    const ms = Math.min(WAIT_LIMIT_MS, Number(action.ms) || WAIT_LIMIT_MS);
    if (!action.selector) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return;
    }
    const deadline = Date.now() + ms;
    while (!await page.run((css) => Boolean(document.querySelector(css)?.getClientRects().length), action.selector)) {
      if (Date.now() > deadline) throw new Error(`等了 ${ms / 1000} 秒，${action.selector} 還是沒有出現`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },
  async extract(page, action) {
    const { text } = orThrow(await page.run((css, limit) => {
      const el = css ? document.querySelector(css) : document.body;
      return el ? { text: el.innerText.slice(0, limit) } : { error: `找不到 ${css}` };
    }, action.selector, TEXT_LIMIT));
    return text;
  },
  extract_all: (page, action) => page.run((css, limit) => [...document.querySelectorAll(css)].slice(0, limit).map((el) => el.innerText.trim()), needs(action, 'selector'), LIST_LIMIT),
  evaluate: (page, action) => page.read(needs(action, 'expression')),
};

/** 做完以後這一頁的狀況 */
function pageFacts() {
  const root = document.documentElement;
  const known = (name) => document.getElementsByName(name).length > 0 || [...document.links].some((x) => new URL(x.href, location.href).searchParams.has(name));
  return {
    url: location.href, title: document.title,
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
    unknownParams: [...new Set(new URLSearchParams(location.search).keys())].filter((x) => !known(x)),
  };
}

/**
 * 照順序做完一份操作；某一個失敗，後面的照樣做
 * @param {{url: string, width?: number, cookies?: object[], actions?: object[], shot?: string}} job
 */
async function runJob({ url, width, cookies = [], actions = [], shot = '' }) {
  const unknown = actions.find((x) => !Object.hasOwn(ACTIONS, x?.type));
  if (unknown) throw new Error(`不認得的動作：${JSON.stringify(unknown).slice(0, 80)}。可以用的有 ${Object.keys(ACTIONS).join('、')}`);
  return withPage({ url, width, cookies }, async (page) => {
    const results = [];
    for (const action of actions) {
      const name = [action.type, action.selector || action.text || action.url].filter(Boolean).join(' ');
      try {
        results.push({ action: name, ok: true, result: await ACTIONS[action.type](page, action) });
      } catch (e) {
        results.push({ action: name, ok: false, error: e.message });
      }
    }
    if (shot) await page.shoot(shot);
    const facts = await page.run(pageFacts);
    return { page: { ...facts, status: page.status, errors: [...new Set(page.errors)], dialogs: page.dialogs }, results };
  });
}

if (require.main === module) {
  if (process.argv.includes('--help')) console.log(HELP);
  else {
    runJob(JSON.parse(fs.readFileSync(0, 'utf8'))).then((x) => console.log(JSON.stringify(x))).catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { runJob };
