const { computeKpi } = require('./kpi');

/** 只認寫在行首的標記；句子中間提到「【待決 D7】」是在講那件事，不是提出 */
const RAW_LINE = /^([\s>*#\-\d.、]*)【(待決|提議|主張|另一種)】/gm;
const NUMBERED = /^[\s>*#\-\d.、]*【(待決|提議|主張|另一種)\s*D(\d+)\s*】([^\n]*)/gm;
const CONSENSUS_LIMIT = 800;
/** 行號與對話代號只有寫的人知道指什麼，主持人看了沒辦法決定 */
const PRIVATE_REF = /[\w-]+\.[a-z]\w*:\d+(?:[-,–]\d+)*|[\w-]+\.[a-z]\w*`? ?的? ?第 ?\d+ ?行|\bL\d{2,}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi;
/** 會議或需求檔裡的編號（O5、R7、B 節）；試算表儲存格長得一樣，句子裡有提到試算表就不算 */
const LIST_CODE = /(?<![A-Za-z0-9_])(?:[DMOQR]\d{1,3}(?![A-Za-z0-9_])|[A-Z] ?節)/g;
const SHEET_WORD = /Excel|試算表|儲存格|工作表|Sheet/i;
const CLAIM_PARTS = { 理由: 'reason', 依據: 'evidence', 證據: 'evidence', 代價: 'cost', 選了會: 'result', 現在的程式: 'code' };
const ITEM_PARTS = { 在哪裡: 'place', 現況: 'now', 查過: 'checked' };
const CLAIM_LABELS = Object.keys(CLAIM_PARTS).join('|');
const CLAIM_PIECE = new RegExp(`^(${CLAIM_LABELS})\\s*[：:]\\s*(.*)$`);
const CLAIM_INLINE = new RegExp(`([。；;，,！!？?\\s])(${CLAIM_LABELS})\\s*[：:]`, 'g');

const DESK_RULES = [
  '- 會議室有一張「決議桌」，只放非主持人決定不可的事。提之前先查三個地方：原始需求與規格、主持人在會議裡講過的話、同一個系統裡類似的頁面。查得到答案就照做，在發言裡寫「照（出處）做」，不准拿來問。不影響範圍、資料和成本的小事，選最接近現有畫面的做法，寫一句「先這樣做：…」就好。',
  '- 主持人沒讀過程式、沒看過你們的討論、也不記得規格的章節，只看得到這一張卡片。要寫到他不翻任何資料就能選。照下面格式寫，每一條單獨一行，會議室會自動編號成 D1、D2…：',
  '  【待決】要決定的事，寫成一句問句｜在哪裡：哪一頁的哪一塊，規格第幾節的標題｜現況：現在畫面上看到什麼、為什麼會有這個問題｜查過：需求、主持人的話、類似的頁面各怎麼寫，為什麼還是定不下來',
  '  【主張 D編號】你建議的做法，一句話｜選了會：他在畫面上會看到什麼、要多做什麼｜理由：…｜代價：…｜依據：「主持人的原話或規格原文」（出處）｜現在的程式：檔案:行號',
  '  【另一種 D編號】不選你的建議時的做法，一句話｜選了會：…｜代價：…',
  '  【提議】原始需求沒寫、你想加的功能，欄位跟【待決】一樣',
  '- 每一件都要有一個主張，加上至少一個真的可行的另一種做法，主持人才有得選。剛提出時還沒有編號，把【主張】【另一種】緊接著寫在下一行就好。',
  '- 「依據：」只能放主持人的原話或規格、需求檔的原文，用「」照抄，後面寫出處（哪一則發言，或哪份文件哪一節）。程式碼只能證明現在怎麼寫，不能證明應該怎麼做，寫錯的程式一樣查得到行號，所以只能放在「現在的程式：」，可以不寫。找不到原文就寫「依據：無，這是我的建議」，不准拿程式頂替，也不准編。',
  '- 好的例子：在哪裡「手動產生收支頁，選見積書的那一格」；現況「見積書是報價單，有每個月固定收的和只收一次的兩種，現在這一格兩種都選得到」；選了會「只收一次的在這頁選不到，要到新增收入頁自己記」。不好的例子：「單次請求能不能也在這頁產出？」，沒說是哪一頁、現在怎樣、差在哪。',
  '- 系統裡的專有名詞第一次出現就用白話說它是什麼。檔案行號、對話代號，還有 O5、R7、「B 節」這類編號，主持人查不到，只能放在「依據：」或「現在的程式：」。缺欄位、沒有另一種做法、沒寫依據、寫了代號，都會退回請你改寫，主持人看不到同意的按鈕。',
  '- 主張和另一種的第一段一定是做法本身，不能是依據或理由；主持人按同意後，這一段會原封不動變成決定。',
  '- 別人已經提過的事不要重複提，直接用那個編號寫【主張 D編號】；換做法就再寫一次，會蓋掉你自己的舊主張和另一種。',
  '- 對某一件的主張提【意見 @名稱】時，內容開頭先寫 D編號。你採納了別人對某一件的意見，就在同一則發言把那一件的題目、主張或另一種重寫一次；只回「採納」的話，主持人看到的還是錯的舊內容。',
  '- 看到「主持人決定 D編號」就是定案，照著做，不要再爭；發現定案有嚴重問題才提，並附依據。看到「主持人還沒決定」就是他在問問題，不是答案：先回答他，再把題目改寫到他看得懂。',
].join('\n');

/**
 * 把發言裡沒有編號的決議桌標記補上編號；沒編號的主張與另一種算在同一則發言剛提出的那一件
 * @param {{text: string}[]} messages 目前整場的發言
 * @param {string} text 這則發言
 * @param {string[]} [rewriting] 這則發言是在重寫哪幾件；沒寫編號的題目依序算是它們，不另開新的
 */
function tagItems(messages, text, rewriting = []) {
  const reuse = rewriting.map((id) => Number(id.slice(1)));
  let max = 0;
  for (const m of messages) {
    for (const [, , n] of String(m.text || '').matchAll(NUMBERED)) max = Math.max(max, Number(n));
  }
  let current = 0;
  return String(text || '').replace(RAW_LINE, (raw, lead, kind) => {
    if (kind === '待決' || kind === '提議') current = reuse.shift() || ++max;
    return current ? `${lead}【${kind} D${current}】` : raw;
  });
}

/**
 * 把「問題｜在哪裡：…｜現況：…」拆成欄位
 * @param {string} line
 */
function splitLine(line) {
  const [title, ...rest] = line.replace(/^[\s*：:]+|[\s*]+$/g, '').split(/\s*[｜|]\s*/);
  const parts = { title: title.trim(), place: '', now: '', checked: '', note: '' };
  for (const piece of rest) {
    const m = piece.match(/^(在哪裡|現況|查過)\s*[：:]\s*(.*)$/);
    if (m) parts[ITEM_PARTS[m[1]]] = m[2].trim();
    else if (piece.trim()) parts.note = [parts.note, piece.trim()].filter(Boolean).join('｜');
  }
  return parts;
}

/**
 * 拆主張與另一種：理由、依據、代價這些欄位不管寫在第幾段、有沒有用｜隔開，都歸到自己的欄位，不能被當成做法
 * @param {string} line
 */
function splitClaim(line) {
  const parts = { title: '', reason: '', evidence: '', cost: '', result: '', code: '' };
  const pieces = line.replace(/^[\s*：:]+|[\s*]+$/g, '')
    .replace(CLAIM_INLINE, '$1｜$2：')
    .split(/\s*[｜|]\s*/);
  pieces.forEach((piece, i) => {
    const m = piece.match(CLAIM_PIECE);
    const text = (m ? m[2] : piece).trim();
    if (m) parts[CLAIM_PARTS[m[1]]] = [parts[CLAIM_PARTS[m[1]]], text].filter(Boolean).join('；');
    else if (i === 0) parts.title = text.replace(/[。；;，,]+$/, '');
  });
  return parts;
}

/**
 * 題目或做法哪裡讓主持人看不懂；看得懂就回空字串
 * @param {string} text
 */
function unclearWhy(text) {
  const s = String(text);
  const refs = [...new Set([...(s.match(PRIVATE_REF) || []), ...(SHEET_WORD.test(s) ? [] : s.match(LIST_CODE) || [])])];
  return refs.length ? `有看不出意思的代號：${refs.join('、')}` : '';
}

/**
 * 題目還缺哪些主持人要看的欄位
 * @param {{place: string, now: string, checked: string}} item
 */
function missingWhy(item) {
  const lost = Object.entries(ITEM_PARTS).filter(([, key]) => !item[key]).map(([label]) => `「${label}」`);
  return lost.length ? `沒有寫${lost.join('')}` : '';
}

/**
 * 依據是不是原文；程式碼位置不算，明講「無」可以
 * @param {string} evidence
 */
function sourceWhy(evidence) {
  if (/^無(?:$|[，,。；（(\s])/.test(evidence) || /「[^」]{2,}」|『[^』]{2,}』/.test(evidence)) return '';
  return '沒有引用主持人或規格的原文當依據（程式碼不算；真的沒有就寫「無，這是我的建議」）';
}

/**
 * 主張還缺什麼，主持人才有得選
 * @param {{title: string, result: string, reason: string, cost: string, evidence: string, options: {title: string, result: string, cost: string}[]}} claim
 */
function claimWhy(claim) {
  if (!claim.title) return '沒有寫要怎麼做';
  const choices = [claim, ...claim.options];
  return [
    unclearWhy(choices.flatMap((c) => [c.title, c.result, c.reason || '', c.cost]).join('\n')),
    choices.some((c) => !c.result) ? '沒有寫「選了會」看到什麼' : '',
    sourceWhy(claim.evidence),
  ].filter(Boolean).join('；');
}

/**
 * 從整場發言排出決議桌；主持人的動作也存在發言裡（m.desk），所以清空、回放都不用另外處理
 * @param {{id: string, from: string, kind: string, text: string, time: number, desk?: object}[]} messages
 */
function computeDesk(messages) {
  const items = new Map();
  const merged = new Map();
  const find = (id) => {
    let key = id;
    while (merged.has(key)) key = merged.get(key);
    return items.get(key);
  };
  for (const m of messages) {
    if (m.desk) applyHostAction(m, find, merged, items);
    if (m.kind !== 'ai' && m.kind !== 'host' && m.desk?.act !== 'add') continue;
    for (const [, kind, n, rest] of String(m.text || '').matchAll(NUMBERED)) {
      const id = `D${n}`;
      const isClaim = kind === '主張' || kind === '另一種';
      const parts = isClaim ? splitClaim(rest) : splitLine(rest);
      if (/^…*$/.test(parts.title) && !(kind === '主張' && (parts.reason || parts.evidence || parts.cost))) continue;
      if (!isClaim) {
        const own = items.get(id);
        const fields = { question: parts.title, why: parts.note, place: parts.place, now: parts.now, checked: parts.checked };
        if (own && own.from === m.from && !own.decision) {
          for (const [key, value] of Object.entries(fields)) if (value) own[key] = value;
          own.returned = false;
        }
        if (!own && !merged.has(id)) {
          items.set(id, { id, ...fields, from: m.from, byAi: m.kind === 'ai', unclear: '', proposal: kind === '提議', claims: [], decision: null, returned: false, log: [] });
        }
        continue;
      }
      const item = find(id);
      if (!item || item.decision) continue;
      const own = item.claims.find((c) => c.who === m.from);
      if (kind === '另一種' && own) {
        own.options = [...own.options.filter((o) => o.title !== parts.title), { title: parts.title, result: parts.result, cost: parts.cost }];
        continue;
      }
      item.claims = item.claims.filter((c) => c !== own);
      item.claims.push({ who: m.from, ...parts, options: [], unclear: '' });
      item.returned = false;
    }
  }
  for (const item of items.values()) {
    for (const c of item.claims) c.unclear = claimWhy(c);
    const choices = new Set(item.claims.flatMap((c) => [c.title, ...c.options.map((o) => o.title)]).filter(Boolean));
    item.unclear = !item.byAi ? '' : [
      unclearWhy([item.question, item.why, item.place, item.now, item.checked].join('\n')),
      missingWhy(item),
      choices.size < 2 ? '沒有至少兩種做法可以選' : '',
    ].filter(Boolean).join('；');
  }
  const disputed = new Set(computeKpi(messages).unanswered.flatMap((o) => (o.text.match(/D\d+/g) || []).map((id) => find(id)?.id)));
  for (const item of items.values()) {
    item.status = item.decision ? 'done'
      : item.unclear ? 'unclear'
        : item.returned || disputed.has(item.id) ? 'argue'
        : item.proposal ? 'idea' : 'wait';
  }
  collectLog(messages, items, find);
  return [...items.values()];
}

/**
 * @param {{desk: {act: string, id?: string, into?: string, text?: string, who?: string}, time: number}} m
 * @param {(id: string) => object|undefined} find
 * @param {Map<string, string>} merged
 * @param {Map<string, object>} items
 */
function applyHostAction(m, find, merged, items) {
  const { act, id, into, text, who } = m.desk;
  const item = find(id);
  if (!item) return;
  if (act === 'decide') item.decision = { text, who: who || '', at: m.time };
  else if (act === 'reopen') item.decision = null;
  else if (act === 'argue' || act === 'ask') item.returned = true;
  else if (act === 'merge') {
    const target = find(into);
    if (!target || target === item) return;
    target.claims.push(...item.claims.filter((c) => !target.claims.some((t) => t.who === c.who)));
    items.delete(item.id);
    merged.set(item.id, target.id);
  }
}

/**
 * 每一件附上提到它的發言，畫面上可以點回原文
 * @param {{id: string, from: string, text: string, time: number}[]} messages
 * @param {Map<string, object>} items
 * @param {(id: string) => object|undefined} find
 */
function collectLog(messages, items, find) {
  for (const m of messages) {
    const seen = new Set();
    for (const line of String(m.text || '').split('\n')) {
      for (const [id] of line.matchAll(/D\d+(?!\w)/g)) {
        const item = find(id);
        if (!item || seen.has(item)) continue;
        seen.add(item);
        const text = line.trim();
        item.log.push({ message: m.id, from: m.from, time: m.time, text: text.length > 160 ? text.slice(0, 160) + '…' : text });
      }
    }
  }
}

/**
 * 列出決議桌目前的狀況，給換了新對話的與會者接續、給結案整理決議用
 * @param {ReturnType<typeof computeDesk>} items
 */
function renderDesk(items) {
  if (!items.length) return '';
  const line = (x) => (x.decision
    ? `- ${x.id}「${x.question}」→ ${x.decision.text}${x.decision.who ? `（採用 @${x.decision.who} 的做法）` : ''}（主持人 ${new Date(x.decision.at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })}）`
    : `- ${x.id}「${x.question}」${x.claims.length ? `（${x.claims.map((c) => `@${c.who}：${c.title || '（沒寫做法）'}`).join('；')}）` : ''}`);
  const section = (title, list) => `### ${title}\n${list.length ? list.map(line).join('\n') : '- 無'}`;
  return [
    section('主持人已定案', items.filter((x) => x.decision)),
    section('還沒決定', items.filter((x) => !x.decision && !x.proposal)),
    section('AI 提議，主持人還沒同意，不准實作', items.filter((x) => !x.decision && x.proposal)),
  ].join('\n\n');
}

/**
 * 不請 AI 整理時，照決議桌寫出每一件定案的細節，接手的人不用回去翻討論
 * @param {ReturnType<typeof computeDesk>} items
 */
function renderDecisions(items) {
  const done = items.filter((x) => x.decision);
  const row = (label, value) => (value ? `- ${label}：${value}` : '');
  const parts = done.map((x) => {
    const claim = x.claims.find((c) => c.who === x.decision.who);
    const choice = claim && [claim, ...claim.options].find((c) => c.title === x.decision.text);
    return [`### ${x.question}`, row('決定', x.decision.text), row('在哪裡', x.place), row('原本的狀況', x.now), row('改完會', choice?.result), row('代價', choice?.cost), row('依據', choice === claim ? claim?.evidence : '')].filter(Boolean).join('\n');
  });
  return ['## 決議', ...(parts.length ? parts : ['- 決議桌上沒有定案的事']), '> 這份是會議室照決議桌直接寫的，沒有請 AI 整理，所以沒有待辦清單。'].join('\n\n');
}

/**
 * 給換新對話的與會者接續用的精簡共識；太長就從後面截，已定案的排在最前面所以會留下
 * @param {ReturnType<typeof computeDesk>} items
 */
function renderConsensus(items) {
  const text = renderDesk(items);
  if (text.length <= CONSENSUS_LIMIT) return text;
  const kept = text.slice(0, CONSENSUS_LIMIT);
  return `${kept.slice(0, kept.lastIndexOf('\n'))}\n（後面還有，太長沒有列出；需要時問主持人）`;
}

/**
 * 主持人在決議桌上按了什麼，換成要寫進會議的一則發言
 * @param {object[]} messages
 * @param {{act: 'add'|'decide'|'reopen'|'merge', id?: string, into?: string, text?: string, who?: string, option?: string}} opt option 是那位寫的另一種做法，不給就是採用他的主張
 * @returns {{line: string, desk: object}}
 */
function hostAction(messages, { act, id, into, text, who, option }) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (act === 'add') {
    if (!clean) throw new Error('請寫要決定什麼');
    return { line: tagItems(messages, `【待決】${clean}`), desk: { act } };
  }
  const items = computeDesk(messages);
  const item = items.find((x) => x.id === id);
  if (!item) throw new Error('決議桌上找不到這一件，請重新整理再試');
  if (act === 'decide') {
    const claim = who ? item.claims.find((c) => c.who === who) : null;
    if (who && !claim) throw new Error(`@${who} 對「${item.question}」沒有主張`);
    if (claim && item.unclear) throw new Error(`「${item.question}」這一題${item.unclear}，不能直接同意。請叫 AI 改寫，或自己寫決定`);
    if (claim?.unclear) throw new Error(`@${who} 對「${item.question}」的做法${claim.unclear}，不能直接同意。請叫他改寫，或自己寫決定`);
    if (claim && option && !claim.options.some((o) => o.title === option)) throw new Error('這個做法已經被改寫，請重新看一次再選');
    const result = claim ? option || claim.title : clean;
    if (!result) throw new Error('請寫你的決定');
    return {
      line: `主持人決定 ${id}「${item.question}」：${result}${claim ? `（採用 @${who} 的${option ? '另一種' : ''}做法）` : ''}`,
      desk: { act, id, text: result, who: claim ? who : '' },
    };
  }
  if (act === 'reopen') {
    if (!item.decision) throw new Error('這一件還沒定案，不用撤回');
    return { line: `主持人撤回 ${id}「${item.question}」的決定，重新討論`, desk: { act, id } };
  }
  if (act === 'merge') {
    const target = items.find((x) => x.id === into);
    if (!target || target === item) throw new Error('請選要併到哪一件');
    return { line: `主持人把 ${id}「${item.question}」併到 ${into}「${target.question}」，之後都用 ${into}`, desk: { act, id, into } };
  }
  throw new Error('不認得的動作');
}

/**
 * 把一件待決的事退回去再討論一輪的提問；已經有兩個人以上主張就只叫他們，不然叫全員
 * @param {object[]} messages
 * @param {string} id
 * @param {string[]} present 還在場的與會者名稱
 */
function arguePrompt(messages, id, present) {
  const item = computeDesk(messages).find((x) => x.id === id);
  if (!item) throw new Error('決議桌上找不到這一件，請重新整理再試');
  if (item.decision) throw new Error('這一件已經定案，要再討論先撤回決定');
  const names = item.claims.filter((c) => present.includes(c.who)).map((c) => `@${c.who}`);
  const call = names.length > 1 ? `${names.join(' ')} ` : '';
  return `${call}請針對 ${id}「${item.question}」再討論一輪：看完別人的主張，指出哪裡站不住腳，補上證據，最後照決議桌的格式各自重寫一次 ${id} 的主張。被說服了就改成對方的做法。`;
}

/**
 * 主持人看不懂或有疑問，退回去問提這一件的人；他不在就問還在場的主張者
 * @param {object[]} messages
 * @param {string} id
 * @param {string} question 主持人的話；空的代表整題看不懂
 * @param {string[]} present 還在場的與會者名稱
 */
function askPrompt(messages, id, question, present) {
  const item = computeDesk(messages).find((x) => x.id === id);
  if (!item) throw new Error('決議桌上找不到這一件，請重新整理再試');
  if (item.decision) throw new Error('這一件已經定案，要再問先撤回決定');
  const name = [item.from, ...item.claims.map((c) => c.who)].find((n) => present.includes(n));
  const said = String(question || '').replace(/\s+/g, ' ').trim() || '看不懂這一題在講什麼';
  return `${name ? `@${name} ` : ''}主持人還沒決定 ${id}「${item.question}」，他說：「${said}」。這不是答案，不要當成定案。先用一兩句白話直接回答他，他要你去查的就先查完；再照決議桌的格式把這一件整個重寫一次，每一行的標記裡都要寫 ${id}（題目那行也要），不要另開新的一件，讓沒看過討論的人也能選。查完發現根本不用問他，就直接說照哪裡的做法做，並把那個做法寫成主張。`;
}

/**
 * 這個人寫的、主持人還看不懂的題目與做法
 * @param {object[]} messages
 * @param {string} who
 * @returns {{id: string, question: string, text: string}[]} text 說明哪裡要改
 */
function unclearFrom(messages, who) {
  return computeDesk(messages).filter((x) => !x.decision).flatMap((x) => {
    const claim = x.claims.find((c) => c.who === who);
    const why = [
      x.from === who && x.unclear ? `題目或說明${x.unclear}` : '',
      claim?.unclear ? `主張${claim.unclear}` : '',
    ].filter(Boolean).join('；');
    return why ? [{ id: x.id, question: x.question, text: `${x.id}「${x.question}」：${why}` }] : [];
  });
}

/**
 * 請原作者把看不懂的那幾件改寫；不能出現決議桌的標記，不然這段話會被當成新的一件
 * @param {{text: string}[]} list
 */
function rewritePrompt(list) {
  return [
    '下面排上決議桌的事，主持人看不懂，沒辦法決定。只改寫這幾件，不要講別的，也不要 @ 任何人：',
    ...list.map((x) => `- ${x.text}`),
    '每一件照決議桌的格式把題目、你的主張、另一種做法各重寫一行，欄位寫齊，標記裡都要寫原本的 D 編號（題目那行也要），不要另開新的一件。主持人只看得到這張卡片，要寫到他不翻資料就能選；依據照抄他的原話或規格原文並寫出處；代號只能留在「依據：」或「現在的程式：」。',
  ].join('\n');
}

module.exports = { DESK_RULES, unclearFrom, rewritePrompt, tagItems, computeDesk, renderDesk, renderDecisions, renderConsensus, hostAction, arguePrompt, askPrompt };
