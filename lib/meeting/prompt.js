const kpi = require('./kpi');
const deskLib = require('./desk');
const { PASTED_LABEL, speakerLabel } = require('./minutes');

const REQ_INLINE_LIMIT = 60000;

const LENGTH_RULES = {
  brief: '只講重點，200 字以內，先給一句結論再列 2～4 點',
  normal: '500 字以內，結論加必要說明',
  detail: '詳細說明，可以附檔案路徑與程式片段，但不要灌水',
};

const DOC_RULES = [
  '- 代寫的 .md 檔是給接手的人或 AI 直接開工用的，不是會議摘要，不受回答長度限制。寫的時候：',
  '  1. 引用的資料、設計檔、程式、文件一律寫完整路徑或網址，並寫明要參考它的哪一部分、為什麼選它。',
  '  2. 規則寫到能直接照做：數字、門檻、欄位名、例外怎麼處理；不寫「依需求調整」「視情況」這類空話。',
  '  3. 畫面寫出每一頁的欄位、篩選條件、操作與空資料／錯誤時的顯示；資料寫出欄位對照（來源欄位 → 存放欄位）、唯一鍵、API 的輸入輸出範例。',
  '  4. 寫出驗收方式：用哪一筆真實資料、做什麼操作、應該看到什麼結果。',
  '  5. 還沒定案的事集中列在「待確認」一節，寫明要誰決定、各個選擇的影響；不確定的不要猜。',
  '  6. 會議裡已經定案的結論要寫進文件，不能只留在發言裡；改舊內容就直接改掉，不要在後面追加「更正」。',
  '  7. 一份文件只負責一件事，別份文件提到同一件事時寫連結，不重複抄。',
].join('\n');

/**
 * 組出給與會者看的原始需求段落；內容不大就整份附上，太大就列路徑要它自己讀完
 * @param {{path: string, text: string}[]} requirements
 */
function requirementsBlock(requirements) {
  if (!requirements.length) return '';
  const total = requirements.reduce((n, r) => n + r.text.length, 0);
  const rules = [
    '--- 主持人的原始需求（必讀）---',
    '這些檔是主持人自己寫的需求，是這場會議唯一的需求來源。發言與寫文件時：',
    '- 先逐條讀完，再發言；沒讀完不要提方案。',
    '- 原始需求裡有的每一條都要有下落：寫進哪份文件哪一節、或刻意不做（寫理由）、或列為未決。',
    '- 原始需求沒寫、是你或其他 AI 想加的功能，一律標「（AI 提議，待主持人確認）」，不能當成已定案寫進規劃。',
  ];
  if (total <= REQ_INLINE_LIMIT) {
    return [...rules, ...requirements.map((r) => `\n### ${r.path}\n${r.text}`), '--- 以上 ---'].join('\n');
  }
  return [...rules, '檔案太大沒有附上全文，發言前用工具把每一份從頭讀到尾：', ...requirements.map((r) => `- ${r.path}（${r.text.length} 字）`), '--- 以上 ---'].join('\n');
}

/**
 * 換了新對話的與會者靠決議桌的共識與會議中寫過的報告檔接續
 * @param {string[]|null} files
 * @param {object[]} messages
 */
function handoffBlock(files, messages) {
  if (!files) return '';
  return [
    '你剛換成新對話接續這場會議，前面的討論不會再整段給你。沒寫到的細節讀檔確認或問主持人，不要猜。',
    files.length ? `先讀下面這些會議中寫的報告檔接上進度，再回答：\n${files.map((file) => `- ${file}`).join('\n')}` : '',
    deskLib.renderConsensus(deskLib.computeDesk(messages)),
  ].filter(Boolean).join('\n');
}

/**
 * 第一次發言（或剛換新對話）才給的身分與完整規則
 * @param {{p: object, provider: import('../providers').Provider, others: string, accessLine: string, messages: object[]}} ctx
 */
function openingRules({ p, provider, others, accessLine, messages }) {
  return [
    `【會議室】你現在以 @${p.name} 的身分參加會議，代表專案資料夾 ${p.dir}。主持人是使用者。`,
    p.role ? `你的角色：${p.role}。只從這個角色負責的範圍發言和寫文件；同一個資料夾還有其他角色，他們負責的事你不要代答，需要時 @ 他們。` : '',
    `其他與會者：${others}`,
    '規則：',
    provider.toolRule,
    p.mcp && p.mcp.length ? `- 主持人開放你用這些 MCP 伺服器的工具：${p.mcp.join('、')}。只用來查資料；會寫資料庫、上傳、部署、刪除或改設定的工具不要用，需要時寫成待辦。` : '',
    `- ${accessLine.replace('\n', '\n- ')}`,
    '- 需要讀上面以外的資料夾時，不要硬讀，在回答最後單獨一行寫 <<<REQUEST_READ 資料夾完整路徑>>>，主持人同意後系統會再叫你接著做。',
    '- 你不能自己改檔，但可以請會議室代寫 .md 檔：一個檔一段，照下面格式寫在回答裡（不要用 ``` 包起來，內容是完整檔案，會整檔覆寫）：',
    '<<<WRITE 檔案完整路徑.md>>>',
    '檔案內容',
    '<<<END>>>',
    '  寫到上面「不用問」的資料夾會直接寫入；寫到其他地方會先問主持人。只能寫 .md。不要寫進你的專案資料夾，會議結論還沒經使用者確認，寫進專案會被當成定案。',
    DOC_RULES,
    '- 用繁體中文回答，只講跟你這個專案有關、你有把握的事，不知道就說不知道。',
    '- 需要別的專案回答時，在回答裡寫「@專案名稱 問題」，系統會轉給對方；不需要就不要 @ 任何人，也不要 @ 自己。',
    '- 回答只寫給會議看的內容，不要寫「我先來讀檔」這類過程。',
    `- 標成「${PASTED_LABEL}」的發言是別的 AI 寫的草稿，不等於主持人的需求；裡面原始需求沒寫到的功能，當成「AI 提議」看待。`,
    '- 挑別人方案的毛病、補別人漏掉的情況時，每一條單獨一行，開頭寫「【意見 @對方名稱】」，後面寫哪裡有問題和證據（檔案:行號或實測結果）；會議室會自動編號成 O1、O2…。',
    '- 別人對你提的每一條意見都要回，單獨一行寫「【回應 O編號：採納】怎麼改」或「【回應 O編號：不採納】理由」（也可以寫「部分採納」）；沒回的會列進決議檔的「沒回應」清單。',
    deskLib.DESK_RULES,
    '- 改變你自己先前的立場時，單獨一行寫「【改立場】原本…，現在…，依據：檔案:行號或實測結果」。',
    '- 只有主持人能決定結案。你沒有新內容時就回一句「無補充」，不要 @ 別人、不要喊「同意結案」「請主持人結案」。',
    '- 不要為了收尾說「無待決事項」：資料從哪裡來、會不會被限流、排程怎麼跑、要不要做某功能，只要還沒經主持人親口確認，就是未決。',
    '- 說明流程、呼叫順序、資料流或分工時，可以附一張 Mermaid 圖（用 ```mermaid 包起來，例如 flowchart TD 或 sequenceDiagram），會議室會畫成圖；節點文字有括號或特殊符號時用雙引號包起來，只畫你查證過的內容。',
    handoffBlock(p.handoff, messages),
    summaryBlock(p),
  ].filter(Boolean).join('\n');
}

/**
 * @param {{summary: string, sourceTitle: string}} p
 */
function summaryBlock(p) {
  return p.summary ? `\n你先前在這個專案有一段工作對話（${p.sourceTitle}），以下是它的摘要，當作你自己的工作脈絡；摘要沒寫到的細節，需要時再讀檔確認，不要猜：\n--- 舊對話摘要 ---\n${p.summary}\n--- 以上 ---` : '';
}

/**
 * 純問答輕量模式的規則：只留身分與唯讀限制，省掉決議桌、代寫檔案這些用不到的說明
 * @param {{p: object, provider: import('../providers').Provider, others: string, readable: string[], messages: object[]}} ctx
 */
function liteRules({ p, provider, others, readable, messages }) {
  return [
    `【會議室】你以 @${p.name} 的身分參加會議，代表專案資料夾 ${p.dir}。主持人是使用者。這是純問答，只要查現況、回答問題。`,
    p.role ? `你的角色：${p.role}。` : '',
    `其他與會者：${others}`,
    '規則：',
    provider.toolRule,
    p.mcp?.length ? `- 可以用這些 MCP 伺服器查資料：${p.mcp.join('、')}；會改東西的工具不要用。` : '',
    readable.length ? `- 也可以讀這些資料夾：${readable.join('、')}` : '',
    '- 用繁體中文直接回答，附上檔案:行號；不知道就說不知道，不要猜。',
    '- 真的需要別的專案回答時才寫「@專案名稱 問題」。',
    handoffBlock(p.handoff, messages),
    summaryBlock(p),
  ].filter(Boolean).join('\n');
}

/**
 * 組出一次發言的完整提問。不改動與會者，呼叫端要把回傳的 accessKey、reqSent、rules 記回去，下次才知道哪些已經講過
 * @param {object} ctx
 * @param {object} ctx.p
 * @param {import('../providers').Provider} ctx.provider
 * @param {object[]} ctx.participants
 * @param {object[]} ctx.messages
 * @param {string} ctx.topic
 * @param {{path: string, text: string}[]} ctx.requirements
 * @param {string[]} ctx.readable
 * @param {string[]} ctx.writable
 * @param {string} ctx.length
 * @param {string|null} [ctx.calledBy]
 * @param {string} [ctx.note] 取代「現在輪到你發言」的那句話
 * @param {number} [ctx.until] 只給看到第幾則為止；不給就看到最新
 * @param {boolean} [ctx.lite] 純問答輕量模式
 * @returns {{prompt: string, accessKey: string, reqSent: string, rules: 'lite'|'full'}}
 */
function buildTurnPrompt({ p, provider, participants, messages, topic, requirements, readable, writable, length, calledBy, note, lite = false, until = messages.length }) {
  const others = participants.filter((x) => x !== p).map((x) => `@${x.name}（${x.dir}${x.muted ? '，旁聽中，只有主持人能點名' : ''}）`).join('、') || '（目前沒有其他專案）';
  const fresh = messages.slice(p.seen, until).filter((m) => m.kind !== 'error' && !p.ownIds.has(m.id));
  let lines = fresh.map((m) => `[${speakerLabel(m)}] ${m.text}`).join('\n\n');
  if (lines.length > provider.maxTranscript) lines = '（較早的內容太長已省略）\n\n' + lines.slice(-provider.maxTranscript);

  const accessKey = [...readable, '>', ...writable].join('|').toLowerCase();
  const accessLine = [
    readable.length
      ? `除了你的專案資料夾，你也可以讀這些資料夾：${readable.join('、')}`
      : '目前除了你的專案資料夾，沒有開放其他資料夾。',
    `不用問主持人就能寫 .md 的資料夾：${writable.join('、')}`,
  ].join('\n');
  const accessChanged = p.seen > 0 && accessKey !== (p.accessKey || '');

  const reqSent = requirements.map((r) => `${r.path}:${r.text.length}`).join('|');
  const reqPart = reqSent !== p.reqSent ? requirementsBlock(requirements) : '';
  const reqCleared = !reqSent && p.reqSent;

  const owed = kpi.unansweredFor(messages.slice(0, until), p.name);
  const opening = p.seen === 0 || p.handoff;
  // 先用輕量模式開場、後來切回一般模式時，他還沒看過決議桌與寫檔的規則，要補給他
  const needFull = !lite && (opening || p.rules === 'lite');
  const rules = needFull || (!opening && p.rules !== 'lite') ? 'full' : 'lite';
  const head = needFull ? openingRules({ p, provider, others, accessLine, messages })
    : opening ? liteRules({ p, provider, others, readable, messages })
      : [`【會議室】你是 @${p.name}${p.role ? `（角色：${p.role}）` : ''}，會議繼續進行。`, accessChanged ? `資料夾權限有變動：\n${accessLine}` : ''].filter(Boolean).join('\n');
  const prompt = [
    head,
    reqPart || (reqCleared ? '主持人已清除原始需求檔，之前附的原始需求不再適用。' : ''),
    topic ? `議題：${topic}` : '',
    `回答長度：${LENGTH_RULES[length] || LENGTH_RULES.brief}（只限你在會議裡的發言；代寫的 .md 檔內容不受這個限制，照文件寫法寫完整）`,
    fresh.length ? `--- 你上次發言後的會議內容 ---\n${lines}\n--- 以上 ---` : '',
    owed.length ? `還有別人對你提的意見你沒回：${owed.join('、')}。這次發言每一條都用「【回應 O編號：採納／不採納】」回覆。` : '',
    note || (calledBy ? `現在輪到你發言（@${calledBy} 點名你）。` : '現在輪到你發言。'),
  ].filter(Boolean).join('\n\n');
  return { prompt, accessKey, reqSent, rules };
}

/**
 * 散會時請與會者整理決議的說明，接在會議內容後面
 * @param {object} opt
 * @param {object} opt.p
 * @param {boolean} opt.hasReq
 * @param {{id: string, from: string, to: string, text: string}[]} opt.unanswered 到結案都沒人回的審查意見
 * @param {string} opt.deskText
 */
function closingNote({ p, hasReq, unanswered, deskText }) {
  return [
    `會議結束了。請整理「跟你${p.role ? `這個角色（${p.role}）` : '這個專案'}有關」的決議與待辦，只輸出 Markdown 內容，不要前言。`,
    '決議只能寫主持人親口同意過的事；AI 自己提的、主持人沒表態的，放「AI 提議」那一節，不准混進決議或待辦。',
    unanswered.length
      ? `這些審查意見到結案都沒人回（或回了不採納卻沒寫理由），跟你有關的要列進「未決事項」：\n${unanswered.map((o) => `- ${o.id}（@${o.from} → @${o.to}）${o.text}`).join('\n')}`
      : '',
    deskText ? `主持人在決議桌上按過的結果如下，以這份為準：「主持人已定案」跟你有關的每一條都要寫進決議，「還沒決定」的寫進未決事項，不准自己幫主持人選。\n\n${deskText}` : '',
    [
      '## 決議\n- …（每條後面括號寫主持人在哪一則發言同意的，例如「主持人 14:05」）',
      hasReq ? '## 原始需求對照\n| 原始需求（照原文摘一句） | 下落：寫進哪份文件哪一節／刻意不做（理由）／未決 |\n|---|---|\n（原始需求檔裡的每一條都要列，不能挑著寫）' : '',
      '## AI 提議（主持人還沒確認，不准直接做）\n- …（沒有就寫「無」）',
      '## 流程圖\n（用一張 ```mermaid flowchart 畫出決議後要做的流程與跨專案的先後順序；沒有流程可畫就刪掉這一節）',
      '## 我的待辦\n- [ ] …（寫清楚要改哪個檔案或功能；只能來自「決議」）',
      '## 需要其他專案或角色配合\n- @名稱：…（沒有就寫「無」）',
      `## 未決事項\n- …（負責：@名稱 或 使用者；會議裡沒講誰負責就寫「負責：待指定」，不要自己指派）\n（還沒經主持人親口確認的都列進來：資料從哪來、限流與被擋怎麼辦、排程、要不要做某功能、預算或範圍。${hasReq ? '「原始需求對照」裡標未決的也要列。' : ''}真的全部定案才寫「無」，並在後面寫一句你逐項核對過哪些）`,
    ].filter(Boolean).join('\n\n'),
  ].filter(Boolean).join('\n\n');
}

module.exports = { DOC_RULES, requirementsBlock, buildTurnPrompt, closingNote };
