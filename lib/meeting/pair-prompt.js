const deskLib = require('./desk');
const kpi = require('./kpi');
const { HOST, speakerLabel } = require('./minutes');
const { wan } = require('../ai/usage');
const { acceptText } = require('./pair-test');

/** 有字數上限的那一家，要留空間給其他段落 */
const DIFF_SHARE = 0.5;
const TALK_SHARE = 0.3;
const DIFF_LIMIT = 30000;
const TALK_LIMIT = 12000;
const HOST_WORDS_LIMIT = 2000;
const STEPS_LIMIT = 5000;
const EARLIER_LIMIT = 4000;
const OLD_NAMES_LIMIT = 300;
const LAST_DIFF_LIMIT = 8000;
const REASON_LIMIT = 150;
const SUMMARY_LIMIT = 3000;
const NAME_LIMIT = 24;

const RETRY_NOTE = '你剛才沒有回答，多半是用了被擋的指令。不要用管線或串接，只用讀檔工具或單獨一個搜尋指令。重做剛才那件事。';
const VERDICT_NOTE = '會議室看不出你的結論。重寫一次，照格式：審查用【過】或【要改】開頭；過了就接著寫【下一步】和【做完的樣子】，全部完成寫【全部做完】。每個標記都放在一行的最前面。';

const EDIT_RULES = [
  '- 你沒有改檔工具，上面說的「不能改檔」是指不能自己動手。要改的內容照下面的格式寫在回答裡，會議室會代寫。不要用 ``` 包起來，路徑從專案資料夾算起，可以寫很多段：',
  '<<<EDIT 相對路徑>>>',
  '原文',
  '<<<TO>>>',
  '新文',
  '<<<END>>>',
  '  「原文」要跟檔案裡一字不差，而且在那個檔裡只出現一次；只抄需要改的那幾行，不要整個檔都貼。',
  '- 新增檔案寫「<<<WRITE 相對路徑>>>」、完整內容、「<<<END>>>」。刪除檔案單獨一行寫「<<<DELETE 相對路徑>>>」，每次都會先問主持人。',
].join('\n');

/**
 * @param {string} text
 * @param {number} limit
 * @param {string} note 截掉的部分要怎麼補看
 */
function clip(text, limit, note) {
  return text.length > limit ? `${text.slice(0, limit)}\n（太長，後面省略。${note}）` : text;
}

/**
 * 做完的步驟；換新對話的人只靠這份接續，所以每一步留下改了哪些檔、哪裡被退回過和要記住的事
 * @param {object[]} steps
 * @param {number} [limit]
 */
function stepsText(steps, limit = STEPS_LIMIT) {
  const lines = steps.map((s) => [
    `${s.n}. ${s.task.replace(/\s+/g, ' ').slice(0, 200)}${{ skip: '（主持人跳過）', open: '（沒做完）' }[s.result] || ''}`,
    s.names.length ? `   改了：${s.names.join('、')}` : '',
    s.reasons?.length ? `   試過不行，不要再犯：${s.reasons.map((r) => r.replace(/\s+/g, ' ').slice(0, REASON_LIMIT)).join('；')}` : '',
    s.memo ? `   記住：${s.memo}` : '',
  ].filter(Boolean).join('\n'));
  // 太長時留最近的，前面的步驟要查檔案
  while (lines.length > 1 && lines.join('\n').length > limit) lines.shift();
  return lines.length < steps.length ? `（前面 ${steps.length - lines.length} 步太長省略，需要時讀檔確認）\n${lines.join('\n')}` : lines.join('\n');
}

/**
 * 有摘要的一段只帶摘要和要記住的事，段數多也放得下
 * @param {string} summary
 * @param {object[]} steps
 */
function segmentText(summary, steps) {
  const memos = steps.map((s) => s.memo).filter(Boolean);
  return `${summary}${memos.length ? `\n   記住：${memos.join('；')}` : ''}`;
}

/**
 * 同一個專案前幾段 Pair 做過的事；跟這次的步驟共用字數，這次的優先，放不下的舊段只留名稱
 * @param {{goal: string, summary?: string, steps: object[]}[]} earlier
 * @param {number} room 還剩幾個字
 */
function earlierText(earlier, room) {
  const parts = [];
  let left = Math.min(EARLIER_LIMIT, room);
  for (const { goal, summary, steps } of [...earlier].reverse()) {
    if (left < EARLIER_LIMIT / 8) break;
    const text = `「${goal.replace(/\s+/g, ' ').slice(0, 80)}」\n${(summary ? segmentText(summary, steps) : stepsText(steps, left)).slice(0, left)}`;
    parts.unshift(text);
    left -= text.length;
  }
  const old = earlier.slice(0, earlier.length - parts.length).map((x) => `「${x.goal.split('\n')[0].slice(0, NAME_LIMIT)}」`).reverse().join('');
  if (old) parts.unshift(`更早做完的段落（細節去讀檔）：${old.slice(0, OLD_NAMES_LIMIT)}`);
  return parts.join('\n');
}

/**
 * 上一步改了哪幾行；還沒做完過就是空的
 * @param {object[]} messages
 * @param {object} [last]
 */
function lastDiff(messages, last) {
  if (!last) return '';
  const at = (id) => messages.findIndex((m) => m.id === id);
  return messages.slice(at(last.from) + 1, at(last.to) + 1).findLast((m) => m.diff)?.diff || '';
}

/**
 * @param {object} ctx
 */
function driverRules({ other, state }) {
  return [
    `你現在是 Driver：只有你能改檔。${other} 是 Navigator，他說下一步要做什麼，也看你改得對不對。`,
    '規則：',
    EDIT_RULES,
    `- 主持人同意改的範圍：${state.scope.map((s) => s || '整個專案').join('、')}。${state.unattended ? '現在沒有人能同意，範圍外的檔不要改，也不要刪檔；做不下去就說缺什麼。' : '真的需要改範圍外的檔，就直接照格式寫出來，會議室會跳視窗請他決定；不用先開口問，也不要停下來等他同意。'}`,
    '- 只做這一步，不要順手改別的東西。動手前先看「做完的步驟」和現有的程式：已經有的函式、名稱、規則直接用，不要另外寫一份。',
    '- 新增檔案前，先看同一層舊單元的檔名和結構，照著取名；不能拿這次剛寫的單元當範本。',
    '- 改了名稱、參數或行為，要搜尋還有誰用到，一起改完。',
    `- 覺得這一步不該這樣做，就先不要改檔，直接說原因，讓 ${other} 重新想。`,
    '- 「【意見 O編號 …】」每一條都要回，單獨一行寫「【回應 O編號：採納】怎麼改」或「【回應 O編號：不採納】理由」。',
  ];
}

/**
 * @param {object} ctx
 */
function navigatorRules({ other, state }) {
  return [
    `你現在是 Navigator：你不能改檔，負責說下一步做什麼、看改得對不對。${other} 是 Driver，只有他能改檔。`,
    '規則：',
    '- 一次只給一步，一步要小到看一眼改動就知道對不對。照這個格式，標記放在一行的最前面：',
    '【下一步】要做什麼',
    '【做完的樣子】怎樣算做完，要能從程式看出來',
    '【步驟名】這一步的短名字，10 個字以內，用白話，例如「搬出機台」',
    '【後面還有】這一步之後還剩哪些，照順序只寫短名字，用「｜」隔開；沒有就寫「沒有」。計畫有變就照新的寫',
    '- 平常只講要達到什麼、為什麼，做法讓 Driver 自己想。他做錯或沒改成，下一次就講細一點：改哪個檔的哪一段、改成什麼。',
    '- 會議室會把每一步改了哪幾行給你。先看改動；不夠判斷時，搜尋用到那些名稱的地方，讀那一段。要檢查：有沒有做到「做完的樣子」、有沒有改壞別的地方、跟目標、主持人的話和前面做完的步驟有沒有矛盾、是不是重複寫了已經有的東西、註解和說明文字有沒有跟上。',
    ...(state.check?.length ? ['- 會議室每一步都會跑靜態檢查，結果附在改動後面。裡面有錯就不能寫【過】；確定是工具誤報，單獨一行寫「【誤報】哪個檔第幾行、為什麼不是錯」，每一條都要寫到。'] : []),
    '- 每一步都看有沒有跟別的檔重複：同一件事已經有函式就要沿用，不能每個單元各抄一份；新增檔案的名字和結構，要跟這次開始前就有的同類單元一樣，不能拿這次剛寫的當範本。',
    '- 審查完，第一行寫結論：',
    '【過】沒問題。接著寫【下一步】和【做完的樣子】；目標已經達成就寫【全部做完】和一句總結。',
    `【要改】有問題。每個問題單獨一行${state.driver ? `「【意見 @${state.driver}】哪裡不對、依據是什麼」` : '，寫哪裡不對、依據是什麼'}。只退回真的有錯或沒做到的，寫法喜好不算。`,
    '- 後面的步驟一定要照著的名稱或規則（例如新函式叫什麼、數值存在哪），過的時候多寫一行「【記住】…」；沒有就不寫。',
    '- 查不到答案、又會影響結果的事，才交給主持人決定，寫一行「【待決】問句｜在哪裡：哪個畫面或功能｜現況：現在怎樣、為什麼有這個問題｜查過：查了什麼，為什麼定不下來」，下一行「【主張】建議的做法｜選了會：看到什麼｜依據：無，這是我的建議」，再下一行「【另一種】別的做法｜選了會：看到什麼」。這時不要寫【過】。',
    state.tester ? `- 不要叫 Driver 跑指令。你寫【全部做完】後，會由 @${state.tester} 照驗收表開頁面測；不通過的會回到你這裡，要找出原因再給下一步。` : '- 測試由主持人自己跑，不要叫 Driver 跑指令。',
  ];
}

/** 主持人不在時沒有人能喊停，兩位要自己收斂 */
const UNATTENDED_RULES = [
  '- 主持人現在不在，沒有人會即時糾正你們，所以要更保守：',
  '  - 只做目標寫到的，不加功能、不順手重構、不改格式。',
  '  - 拿不準就選改得最少、最容易還原的做法，並在回答裡寫明你假設了什麼。',
  '  - 同一個做法失敗兩次就不要再試，換做法，或直接說卡在哪。',
  '  - 不准為了讓測試通過而刪測試、放寬檢查或把錯誤吞掉。',
  '  - 讀過的檔不要重讀，用量快到上限時先把手上這一步收好。',
].join('\n');

/**
 * Pair 時一次發言的完整提問
 * @param {object} ctx
 * @param {'driver'|'navigator'} ctx.role
 * @param {object} ctx.p
 * @param {import('../providers').Provider} ctx.provider
 * @param {object} ctx.state Pair 目前的狀態
 * @param {object[]} ctx.messages
 * @param {{path: string}[]} ctx.requirements
 * @param {string} [ctx.source] 使用者的要求，照原話
 * @param {string[]} ctx.reports 會議中寫過的報告檔
 * @param {boolean} ctx.opening 這是新對話的第一次發言
 * @param {string} ctx.ask 這次要他做什麼
 * @param {string} [ctx.diff]
 * @param {{ok: boolean|null, text: string}|null} [ctx.check] 這一步的靜態檢查結果
 * @param {number} [ctx.spent] 這一步到目前為止用了幾個 token
 */
function pairPrompt({ role, p, provider, state, messages, requirements, source = '', reports, opening, ask, diff = '', check = null, spent = 0 }) {
  const name = role === 'driver' ? state.navigator : state.driver;
  const other = name ? `@${name}` : HOST;
  const talkLimit = Math.min(TALK_LIMIT, provider.maxTranscript * TALK_SHARE);
  const diffLimit = Math.min(DIFF_LIMIT, provider.maxTranscript * DIFF_SHARE);
  const fresh = messages.slice(p.seen).filter((m) => m.kind !== 'error' && !p.ownIds.has(m.id));
  const talk = fresh.map((m) => `[${speakerLabel(m)}] ${m.text}`).join('\n\n');
  const since = messages.findIndex((m) => m.id === state.since);
  const said = messages.slice(since + 1).filter((m) => m.kind === 'host' && !fresh.includes(m)).map((m) => `- ${m.text}`).join('\n');
  const owed = role === 'driver' ? kpi.owedText(messages, p.name) : '';
  const { step } = state;
  const forgot = !p.meetingSession;
  const last = state.steps.at(-1);
  // 這一步的改動優先，上一步的只用剩下的空間
  const lastLimit = Math.min(LAST_DIFF_LIMIT, diffLimit - Math.min(diff.length, diffLimit));
  const before = opening && forgot && lastLimit ? lastDiff(messages, last) : '';
  const done = stepsText(state.steps);
  const earlier = opening && forgot ? earlierText(state.earlier || [], STEPS_LIMIT - done.length) : '';
  const head = opening ? [
    `【會議室】你以 @${p.name} 的身分跟 ${other} Pair 寫程式，專案資料夾 ${state.dir}。主持人是使用者。`,
    p.role ? `你平常的角色：${p.role}。` : '',
    provider.toolRule,
    p.mcp?.length ? `- 可以用這些 MCP 伺服器查資料：${p.mcp.join('、')}；會寫資料庫、上傳、部署、刪除或改設定的工具不要用，需要時請主持人做。` : '',
    ...(role === 'driver' ? driverRules : navigatorRules)({ other, state }),
    state.unattended ? UNATTENDED_RULES : '',
    '- 查檔案先搜尋，再只讀需要的那一段，要看的一次一起查；查到答案就停。',
    '- 用繁體中文，只寫結論和理由，200 字以內，改檔的內容不算。不要寫「我先來讀檔」這類過程。',
    `\n這次的目標：${state.goal}`,
    state.accept?.length ? `怎樣算過關（做完會一條一條測）：\n${acceptText(state.accept)}` : '',
    source,
    requirements.length ? `原始需求檔，跟這一步有關的部分要去讀，是圖片就打開看：${requirements.map((r) => r.path).join('、')}` : '',
    reports.length ? `會議中寫過的報告，需要時再讀：${reports.join('、')}` : '',
    deskLib.renderConsensus(deskLib.computeDesk(messages)),
    said ? `主持人在 Pair 中講過的話，一樣要照做：\n${said.slice(-HOST_WORDS_LIMIT)}` : '',
    earlier ? `這場會議前幾次 Pair 做過的，要記住的規則一樣算數：\n${earlier}` : '',
    state.plan?.length ? `原本打算後面還要做：${state.plan.join('｜')}` : '',
    state.steps.length ? `做完的步驟${forgot ? '（你沒有前面的對話，細節去讀檔，不要猜）' : ''}：\n${done}` : '',
    state.dropped?.length ? `看過以後決定不用做的，不要再提：\n${state.dropped.map((x) => `- ${x.replace(/\s+/g, ' ').slice(0, REASON_LIMIT)}`).join('\n')}` : '',
    before ? `上一步（第 ${last.n} 步）改了這幾行：\n\`\`\`diff\n${clip(before, lastLimit, '沒看到的部分自己讀檔')}\n\`\`\`` : '',
    p.summary ? `你先前在這個專案的工作摘要：\n${p.summary.slice(0, SUMMARY_LIMIT)}` : '',
  ].filter(Boolean).join('\n') : `【會議室】你是 @${p.name}，Pair 繼續，你是 ${role === 'driver' ? 'Driver' : 'Navigator'}。`;
  return [
    head,
    talk ? `--- ${opening && forgot && last ? '上一步到現在的對話' : '你上次發言後的內容'} ---\n${talk.length > talkLimit ? `（較早的省略）\n${talk.slice(-talkLimit)}` : talk}\n--- 以上 ---` : '',
    step ? `現在是第 ${step.n} 步：${step.task}${step.done ? `\n做完的樣子：${step.done}` : ''}` : '',
    step && state.stepTokens ? `這一步兩位合計已經用了 ${wan(spent)} token，上限 ${wan(state.stepTokens)}，超過會被暫停。` : '',
    diff ? `這一步到目前為止改了這幾行：\n\`\`\`diff\n${clip(diff, diffLimit, `改到的檔：${step.names.join('、')}，沒看到的部分自己讀`)}\n\`\`\`` : '',
    check ? `靜態檢查：${{ true: '沒有錯', false: '有錯' }[check.ok] || '沒有跑成，不能當成檢查過'}\n\`\`\`\n${check.text}\n\`\`\`` : '',
    owed ? `還沒回應的意見，每一條都要寫【回應 O編號：…】：\n${owed}` : '',
    ask,
  ].filter(Boolean).join('\n\n');
}

/**
 * 某個標記後面的內容，到下一個標記為止
 * @param {string} text
 * @param {string} name
 */
function section(text, name) {
  const m = new RegExp(`^[ \\t>*#\\-]*【${name}】[*：:\\s]*([\\s\\S]*?)(?=^[ \\t>*#\\-]*【|(?![\\s\\S]))`, 'm').exec(text);
  return m ? m[1].replace(/\*+$/, '').trim() : null;
}

/**
 * 還沒做的步驟名稱；沒寫回 null，跟寫「沒有」分開，才知道要不要沿用上次的
 * @param {string} text
 * @returns {string[]|null}
 */
function readPlan(text) {
  const said = section(text, '後面還有');
  if (said === null) return null;
  return said.split(/[｜|\n]/).map((x) => shortName(x)).filter((x) => x && !/^(沒有|無)了?$/.test(x));
}

/**
 * @param {string} text
 */
function shortName(text) {
  return text.replace(/^[\s\-*•\d.、]+(?=\D)|[`*。\s]+$/g, '').replace(/`/g, '').slice(0, NAME_LIMIT);
}

/**
 * 讀出 Navigator 的結論；同時寫了過和要改就當成要改，寧可多看一次
 * @param {string} text 已經編好號的發言
 */
function readNavigator(text) {
  const has = (name) => section(text, name) !== null;
  const desk = [...text.matchAll(/^[ \t>*#-]*【待決\s*(D\d+)】/gm)].map((m) => m[1]);
  const objections = [...text.matchAll(/^[ \t>*#-]*【意見[^】]*】(.*)$/gm)].map((m) => m[1].trim());
  const rejected = has('要改') || objections.length > 0;
  return {
    desk,
    verdict: rejected ? 'reject' : has('過') || has('全部做完') ? 'pass' : '',
    reasons: objections.length ? objections : [section(text, '要改')].filter(Boolean),
    waived: section(text, '誤報') || '',
    finished: has('全部做完'),
    next: section(text, '下一步') || '',
    done: section(text, '做完的樣子') || '',
    name: shortName((section(text, '步驟名') || '').split('\n')[0]),
    plan: readPlan(text),
    memo: (section(text, '記住') || '').replace(/\s+/g, ' ').slice(0, 300),
  };
}

/**
 * @param {string} text
 * @returns {{path: string, why: string}[]}
 */
function readScope(text) {
  return [...String(text).matchAll(/^[ \t>*#-]*【會改】(.+)$/gm)].map(([, line]) => {
    const [file, ...why] = line.split(/[｜|]/);
    return { path: file.replace(/[*：:\s]+$|^[*：:\s]+/g, ''), why: why.join('｜').trim() };
  });
}

module.exports = { pairPrompt, readNavigator, readPlan, readScope, RETRY_NOTE, VERDICT_NOTE };
