const mermaidCache = new Map();
let mermaidSeq = 0;

if (window.mermaid) {
  window.mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', theme: 'neutral',
    fontFamily: getComputedStyle(document.body).fontFamily,
    flowchart: { htmlLabels: false, wrappingWidth: 220 },
  });
}

/**
 * @param {string} code
 */
function codeBox(code) {
  return `<div class="code-box"><button type="button" class="copy" data-copy>複製</button><pre tabindex="0"><code>${esc(code.replace(/\n$/, ''))}</code></pre></div>`;
}

/**
 * @param {string} code
 */
function mermaidBox(code) {
  const src = code.trim();
  const cached = mermaidCache.get(src);
  if (cached) return `<div class="mermaid-box">${cached}</div>`;
  return `<div class="mermaid-box pending" data-src="${esc(src)}">${codeBox(src)}</div>`;
}

async function drawMermaid() {
  if (!window.mermaid) return;
  const list = $('messages');
  const stickToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  const pending = document.querySelectorAll('.mermaid-box.pending');
  for (const box of pending) {
    const src = box.dataset.src;
    box.classList.remove('pending');
    try {
      const { svg } = await window.mermaid.render(`mmd${++mermaidSeq}`, src);
      mermaidCache.set(src, svg);
      box.innerHTML = svg;
    } catch (e) {
      mermaidCache.set(src, `${codeBox(src)}<div class="mermaid-err">流程圖語法有誤，顯示原始碼</div>`);
      box.innerHTML = mermaidCache.get(src);
    }
  }
  if (pending.length && stickToBottom) list.scrollTop = list.scrollHeight;
}

/**
 * 拆出表格一列的各格；格子裡寫成 \| 的直線是內容，不是分隔
 * @param {string} line
 */
function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/**
 * 從這一行開始是不是表格：下一行要是 |---|:-:| 這種分隔列，而且欄數一樣
 * @param {string[]} lines
 * @param {number} i
 */
function isTableAt(lines, i) {
  const rule = lines[i + 1];
  if (!lines[i].includes('|') || !rule?.includes('|')) return false;
  const marks = tableCells(rule);
  return marks.every((c) => /^:?-+:?$/.test(c)) && marks.length === tableCells(lines[i]).length;
}

/**
 * @param {string[]} lines 標題列、分隔列與資料列
 * @param {(s: string) => string} inline
 */
function tableHtml(lines, inline) {
  const [head, rule, ...rows] = lines.map(tableCells);
  const align = rule.map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
  const cell = (tag, text, i) => `<${tag}${align[i] ? ` class="${align[i]}"` : ''}>${inline(text || '')}</${tag}>`;
  return `<div class="table-box" tabindex="0"><table><thead><tr>${head.map((c, i) => cell('th', c, i)).join('')}</tr></thead>`
    + `<tbody>${rows.map((r) => `<tr>${head.map((_, i) => cell('td', r[i], i)).join('')}</tr>`).join('')}</tbody></table></div>`;
}

/**
 * @param {string} block 程式碼區塊以外的文字
 * @param {(s: string) => string} inline
 */
function textHtml(block, inline) {
  const lines = block.split('\n').map((l) => l.trimEnd());
  let html = '';
  let list = '';
  const closeList = () => { if (list) html += `</${list}>`; list = ''; };
  for (let i = 0; i < lines.length; i++) {
    const li = lines[i].match(/^\s*(?:[-*•]|(\d+)\.)\s+(.*)$/);
    if (li) {
      const kind = li[1] ? 'ol' : 'ul';
      if (list !== kind) {
        closeList();
        html += li[1] ? `<ol start="${li[1]}">` : '<ul>';
        list = kind;
      }
      html += `<li>${inline(li[2])}</li>`;
      continue;
    }
    closeList();
    if (isTableAt(lines, i)) {
      let end = i + 2;
      while (end < lines.length && lines[end].includes('|')) end++;
      html += tableHtml(lines.slice(i, end), inline);
      i = end - 1;
      continue;
    }
    const hd = lines[i].match(/^#{1,6}\s+(.*)$/);
    if (hd) html += `<h4>${inline(hd[1])}</h4>`;
    else if (lines[i].trim()) html += `<p>${inline(lines[i])}</p>`;
  }
  closeList();
  return html;
}

let liveNames = { messages: null, names: new Map() };

/**
 * 這場會議目前每個編號指的是哪件事
 */
function itemNames() {
  if (liveNames.messages !== state.messages) liveNames = { messages: state.messages, names: collectNames(state.messages) };
  return liveNames.names;
}

/**
 * @param {string} text
 * @param {Map<string, string>} [items] 編號對照；看別場的內容時要給那一場的
 */
function renderMarkdown(text, items = itemNames()) {
  const names = state.participants.map((p) => p.name).sort((a, b) => b.length - a.length);
  const inline = (s) => {
    // 標籤按鈕要靠編號跳到那一件，先換成按鈕，剩下的編號才換成內容
    let out = s.split(/(【(?:待決|提議|主張|另一種)\s*D\d+\s*】)/).map((x, i) => (i % 2 ? esc(x) : esc(nameItems(x, items)))).join('')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    out = out.replace(/【(待決|提議|主張|另一種)\s*(D\d+)\s*】/g, '<button class="desk-tag" data-desk="$2" title="到決議桌看這一件">$1</button>');
    for (const n of names) {
      const re = new RegExp(`@${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');
      out = out.replace(re, (m) => `<span class="mention">${m}</span>`);
    }
    return out;
  };
  return String(text).split(/```/).map((block, i) => {
    if (i % 2 === 0) return textHtml(block, inline);
    const lang = (block.match(/^([^\n]*)\n/) || [])[1]?.trim();
    const code = block.replace(/^[^\n]*\n/, '');
    return lang === 'mermaid' ? mermaidBox(code) : codeBox(code);
  }).join('');
}

/**
 * 發言上面的流程圖；圖存在另一個檔，下面寫出位置
 * @param {{file: string, text: string}} [flow]
 * @param {Map<string, string>} [items]
 */
function flowHtml(flow, items) {
  if (!flow) return '';
  return `<section class="flow-card" aria-label="流程圖"><b>重點流程</b>${renderMarkdown(flow.text, items)}<small>${esc(flow.file)}</small></section>`;
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  try {
    await navigator.clipboard.writeText(btn.parentElement.querySelector('code').textContent);
    btn.textContent = '已複製';
    setTimeout(() => { btn.textContent = '複製'; }, 2000);
  } catch {
    toast('瀏覽器不讓網頁複製，請直接選取文字再按 Ctrl+C', 'error');
  }
});
