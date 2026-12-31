const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isRealCheck } = require('../infra/step-check');

const LOOK = '版面';
const PLAIN = '一般';
/** 每張驗收表都要想過的情況；只測「一般」最容易漏掉的就是後面六種 */
const CASES = [PLAIN, '沒資料', '兩筆以上', '亂填', '沒權限', '手機寬度', LOOK];
/** 比版面時要看的地方；至少講出三處，才不會只看到有字就說一樣 */
const LOOK_PARTS = [/選單|導覽/, /標題/, /排列|欄|對齊|位置/, /顏色|色/, /字級|字體|大小/, /按鈕/, /間距|留白/, /圖片|圖示|卡片|表格/];
const LOOK_PARTS_MIN = 3;
const PHONE_WIDTH = 480;
const CONCRETE_RE = /「[^」]+」|\d/;
const NEGATIVE_RE = /沒有|看不到|不會|不出現|不能|消失/;
const OPERATE_RE = /輸入|搜尋|篩選|按下|按「|點選|點「|勾選|選擇|填|送出|儲存|新增|修改|刪除/;
const OPERATE_TYPES = ['click', 'type', 'select', 'check', 'uncheck'];
const READ_TYPES = ['extract', 'extract_all', 'evaluate'];
const READS_PAGE_RE = /\b(document|window|location)\b|\$\(/;
const QUOTES = '(?:「[^」]+」[、和或與跟及]?)+';
const GONE_RES = [
  new RegExp(`(?:沒有|看不到|看不見|不出現|不顯示|(?:不會|不能|不再|沒)(?:再)?(?:出現|顯示|看到|看見|有|跳出))(?:再|出現|顯示|看到|任何)*${QUOTES}`, 'g'),
  new RegExp(`${QUOTES}(?:按鈕|連結|欄位|選項|這筆|那筆|字樣)?(?:已經|已)?(?:不見|消失|不出現|不顯示|不會出現|沒有出現|看不到)(?![^，。；、]*「)`, 'g'),
];
const RESULT_NAMES = { pass: '通過', fail: '不通過', none: '沒驗' };
const RUNS_PER_TURN = 8;
const REPEAT_LIMIT = 2;
const RUN_TEXT_LIMIT = 6000;
const NOTES_LIMIT = 24000;
const SAW_LIMIT = 300;

/**
 * 有全形的｜就只照全形切，內容裡才放得下半形的 |
 * @param {unknown} line
 */
function cellsOf(line) {
  const text = String(line);
  return text.split(text.includes('｜') ? '｜' : '|').map((x) => x.trim());
}

/**
 * 讀開工前寫好的驗收表；每一條要說得出做什麼、應該看到什麼、依據在哪
 * @param {unknown} list 每條一個字串：「情況｜做什麼｜應該看到什麼｜依據」，或「情況｜不適用｜原因」
 * @param {boolean} [allCases] 要開頁面測的，每一種情況都要寫到
 * @returns {{id: string, kind: string, act: string, expect: string, basis: string, skip: string}[]}
 */
function readAccept(list, allCases = true) {
  if (!Array.isArray(list) || !list.length) throw new Error('要先寫 accept（怎樣算過關），一條一個字串：「情況｜做什麼｜應該看到什麼｜依據」');
  const rows = list.map((line, i) => {
    const [kind = '', act = '', expect = '', basis = ''] = cellsOf(line);
    const at = `accept 第 ${i + 1} 條「${String(line).slice(0, 40)}」`;
    if (!CASES.includes(kind)) throw new Error(`${at}開頭要寫是哪一種情況：${CASES.join('、')}`);
    if (act === '不適用') {
      if (kind === PLAIN) throw new Error(`${at}「一般」不能寫不適用`);
      if (!expect) throw new Error(`${at}寫不適用要寫原因`);
      return { kind, act, expect: '', basis: '', skip: expect };
    }
    if (!act || !expect || !basis) throw new Error(`${at}四格都要寫：情況｜做什麼｜應該看到什麼｜依據（規格哪一節、使用者哪一句話、舊系統哪一頁）`);
    if (!CONCRETE_RE.test(expect)) throw new Error(`${at}「應該看到什麼」要有畫面上的數字，或用「」寫出看得到的字，不能只寫「${expect}」`);
    return { kind, act, expect, basis, skip: '' };
  });
  const missing = CASES.filter((x) => (allCases || x === PLAIN) && !rows.some((r) => r.kind === x));
  if (missing.length) throw new Error(`accept 還缺這些情況：${missing.join('、')}。不會發生的寫「情況｜不適用｜原因」`);
  let n = 0;
  return rows.map((r) => ({ id: r.skip ? '' : `A${++n}`, ...r }));
}

/**
 * @param {object[]} accept
 */
function acceptText(accept) {
  return accept.map((x) => (x.skip ? `- ${x.kind}：不適用，${x.skip}` : `- ${x.id}［${x.kind}］${x.act} → 應該看到：${x.expect}（依據：${x.basis}）`)).join('\n');
}

/**
 * 改到的檔現在的內容；內容變了，之前測的就不算
 * @param {string} dir
 * @param {string[]} names
 */
function stampOf(dir, names) {
  const hash = crypto.createHash('sha1');
  for (const name of [...names].sort()) {
    const full = path.join(dir, name);
    hash.update(`${name}\0`).update(fs.existsSync(full) ? fs.readFileSync(full) : '（沒有這個檔）').update('\0');
  }
  return hash.digest('hex');
}

/**
 * @param {string} text
 * @returns {{id: string, test: object|null, error: string}[]}
 */
function readTests(text) {
  return [...text.matchAll(/^[ \t]*<<<TEST\s+(A\d+)\s*>>>\s*\n([\s\S]*?)\n[ \t]*<<<END>>>/gm)].map(([, id, body]) => {
    try {
      return { id, test: JSON.parse(body.replace(/^```\w*\s*|\s*```$/g, '')), error: '' };
    } catch (e) {
      return { id, test: null, error: `這一份不是正確的 JSON：${e.message}` };
    }
  });
}

/**
 * 改過以後要重跑哪些操作：同一條只留最近兩份，不然每改一次就多跑一輪；會寫入資料的不重跑，免得一直多出重複的資料
 * @param {{id: string, test: object|null}[]} runs
 * @returns {{id: string, test: object, error: string}[]}
 */
function testsToRepeat(runs) {
  const kept = new Map();
  for (const { id, test } of runs) {
    if (!test || test.writes) continue;
    const key = JSON.stringify(test);
    const own = (kept.get(id) || []).filter((x) => JSON.stringify(x) !== key);
    kept.set(id, [...own, test].slice(-REPEAT_LIMIT));
  }
  return [...kept].flatMap(([id, tests]) => tests.map((test) => ({ id, test, error: '' })));
}

/**
 * 對話裡只留測了什麼，整份操作不放，免得後面的人一直重讀
 * @param {string} text
 */
function shownTests(text) {
  return text.replace(/^[ \t]*<<<TEST\s+(A\d+)\s*>>>\s*\n[\s\S]*?\n[ \t]*<<<END>>>/gm, '（操作 $1，結果在下一則）');
}

/**
 * @param {string} text
 * @returns {{id: string, result: 'pass'|'fail'|'none', saw: string}[]}
 */
function readMarks(text) {
  const names = { 通過: 'pass', 不通過: 'fail', 沒驗: 'none' };
  return [...text.matchAll(/^[ \t>*#-]*【驗收\s*(A\d+)\s*[：:]\s*(通過|不通過|沒驗)】[*：:\s]*(.*)$/gm)]
    .map(([, id, result, saw]) => ({ id, result: names[result], saw: saw.trim().slice(0, SAW_LIMIT) }));
}

/**
 * 操作結果裡所有看得到的值；動作名稱是測的人自己寫的，不能拿來當證據
 * @param {unknown} value
 * @returns {string[]}
 */
function valuesIn(value) {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'object') return [String(value)];
  return Object.entries(value).flatMap(([key, x]) => (key === 'action' || key === 'ok' || key === 'error' ? [] : valuesIn(x)));
}

const squeeze = (text) => String(text).replace(/\s+/g, '');

/**
 * 一次操作裡看到的字；evaluate 沒有讀畫面、或自己寫死的字不是畫面上的，要拿掉
 * @param {{test: object, run: object}} item
 * @param {number} [from] 從第幾個動作開始算
 */
function seenIn({ test, run }, from = 0) {
  return run.results.flatMap((result, i) => {
    const expression = String(test?.actions?.[i]?.expression || '');
    if (i < from || (expression && !READS_PAGE_RE.test(expression))) return [];
    const written = squeeze(expression);
    return valuesIn(result).map(squeeze).filter((x) => x && !(written && (written === x || ['\'', '"', '`'].some((q) => written.includes(`${q}${x}${q}`)))));
  });
}

const quotesIn = (text) => [...String(text).matchAll(/「([^」]+)」/g)].map((m) => squeeze(m[1])).filter(Boolean);

/**
 * 把「應該看到」拆成要出現的和不能出現的，例如『出現「請先登入」，看不到「刪除」』
 * @param {string} expect
 * @returns {{gone: string[], rest: string}} gone 是不能出現的字，rest 是拿掉那幾段以後的句子
 */
function splitExpect(expect) {
  const parts = GONE_RES.flatMap((re) => expect.match(re) || []);
  return { gone: parts.flatMap(quotesIn), rest: GONE_RES.reduce((text, re) => text.replace(re, ' '), expect) };
}

/**
 * 不能出現的字，做完操作以後是不是真的沒有；只看最後一次操作之後讀到的，刪除前本來就看得到
 * @param {string[]} gone
 * @param {{test: object, run: object}} item
 */
function whyStillThere(gone, item) {
  if (!gone.length) return '';
  const types = (item.test?.actions || []).map((x) => x?.type);
  const from = types.findLastIndex((x) => OPERATE_TYPES.includes(x) || x === 'navigate') + 1;
  if (!types.slice(from).some((x) => READ_TYPES.includes(x))) return `驗收表說不能出現「${gone.join('」「')}」，做完操作後要再讀一次畫面`;
  const seen = seenIn(item, from).join('\n');
  const still = gone.filter((x) => seen.includes(x));
  return still.length ? `驗收表說不能出現，但操作結果裡還有「${still.join('」「')}」；如果是別的地方剛好有同樣的字，只讀要看的那一塊` : '';
}

/**
 * 這次操作能不能當「通過」的證據，不能就回原因
 * @param {{kind: string, act: string, expect: string}} row
 * @param {{test: object, run: object}} item
 */
function whyNotPassing({ kind, act, expect }, { test, run }) {
  const { page } = run;
  if (!run.ok) return '操作裡有動作失敗';
  const typed = [test.url, ...(test.actions || []).filter((x) => x?.type === 'navigate').map((x) => x.url)].join(' ');
  const useless = (page?.unknownParams || []).filter((x) => new RegExp(`[?&]${x.replace(/[^\w-]/g, '\\$&')}=`).test(typed));
  if (useless.length) return `網址裡自己加的 ${useless.join('、')} 在頁面上沒有同名的欄位或連結，條件可能沒有作用；要從畫面上的欄位、按鈕或連結操作`;
  if (page?.status >= 400 && kind !== '沒權限' && !expect.includes(String(page.status))) return `頁面回 ${page.status}`;
  if (kind === '手機寬度' && page?.overflowX > 0) return `畫面左右超出 ${page.overflowX}`;
  if (OPERATE_RE.test(act) && !(test.actions || []).some((x) => OPERATE_TYPES.includes(x?.type))) return '這一條要在畫面上操作，操作裡沒有點、填或選';
  if (kind === '沒權限' && test.as && !act.includes(test.as)) return `驗收表沒有說要用「${test.as}」測，沒權限要用沒登入或表上寫的身分`;
  return '';
}

/**
 * 版面看的是並排圖，不是頁面上的字；沒有圖、或講不出比了哪幾處，就不算
 * @param {{result: string, saw: string}} mark
 * @param {{run: {error: string, page: object, compare?: string}}[]} runs
 */
function whyNoLook({ result, saw }, runs) {
  const last = runs.at(-1);
  if (!last?.run.compare) return last?.run.error ? `並排圖沒有做成：${last.run.error}` : '還沒有網站和原稿的並排圖，先寫一份操作開那一頁';
  if (last.run.page?.status >= 400) return `頁面回 ${last.run.page.status}`;
  const parts = LOOK_PARTS.filter((x) => x.test(saw)).length;
  const least = result === 'pass' ? LOOK_PARTS_MIN : 1;
  return parts >= least ? '' : `要打開並排圖比過，講出至少 ${least} 處一樣或不一樣，例如選單位置、標題、排列、顏色、按鈕、間距`;
}

/**
 * 判定要有證據：那一條真的操作過，而且引用的字真的出現在結果裡；不成立就回原因
 * @param {{kind: string, act: string, expect: string}} row 驗收表的那一條
 * @param {{result: string, saw: string}} mark
 * @param {{test: object, run: {ok: boolean, error: string, page: object, results: object[]}}[]} runs 同一條的操作結果
 */
function whyNoProof(row, { result, saw }, runs) {
  if (result === 'none') return '';
  if (row.kind === LOOK) return whyNoLook({ result, saw }, runs);
  const fits = row.kind === '手機寬度' ? runs.filter((x) => x.test?.width > 0 && x.test.width <= PHONE_WIDTH) : runs;
  if (runs.length && !fits.length) return `手機寬度要用 ${PHONE_WIDTH} 以下的 width 測`;
  const done = fits.filter((x) => !x.run.error);
  if (!done.length) return '還沒有成功操作過這一條';
  const quotes = quotesIn(saw);
  if (!quotes.length) return '要用「」引用操作結果裡實際看到的字或數字';
  if (result === 'fail') {
    const seen = done.flatMap((x) => [...seenIn(x), ...valuesIn(x.run.page).map(squeeze), ...x.run.results.map((r) => squeeze(r.error || ''))]).join('\n');
    return quotes.some((x) => seen.includes(x)) ? '' : `操作結果裡沒有「${quotes.join('」「')}」，至少要引用一段實際看到的`;
  }
  const reasons = done.map((x) => whyNotPassing(row, x));
  const good = done.filter((x, i) => !reasons[i]);
  if (!good.length) return reasons.at(-1);
  // 被轉去哪一頁、回幾號、有沒有超出，就是這兩種情況要看的東西
  const facts = ['沒權限', '手機寬度'].includes(row.kind) ? good.flatMap((x) => valuesIn(x.run.page).map(squeeze)) : [];
  const seen = [...good.flatMap(seenIn), ...facts].join('\n');
  const { gone, rest } = splitExpect(row.expect);
  const missing = quotes.filter((x) => !seen.includes(x) && !gone.includes(x));
  if (missing.length) return `操作結果裡沒有「${missing.join('」「')}」（evaluate 沒有讀畫面、自己寫的字、網頁標題不算）`;
  const still = whyStillThere(gone, good.at(-1));
  if (still) return still;
  if (!quotes.some((x) => seen.includes(x))) return `除了「${quotes.join('」「')}」不見了，還要用「」引用一段畫面上實際看到的`;
  const wanted = [...quotesIn(rest), ...(rest.replace(/「[^」]*」/g, ' ').match(/\d[\d,.]*/g) || [])];
  if (wanted.length && !wanted.some((x) => seen.includes(x)) && !NEGATIVE_RE.test(rest)) return `結果裡看不到驗收表寫的「${wanted.join('」「')}」`;
  return '';
}

/**
 * @param {{id: string, test: object, run: object}[]} runs
 */
function runsText(runs) {
  const text = runs.map(({ id, test, run }) => {
    const head = `${id}：${test?.as ? `用「${test.as}」` : '沒登入'}開 ${test?.url || '（沒寫網址）'}${test?.width ? `，寬 ${test.width}` : ''}`;
    if (run.error) return `${head}\n沒有跑成：${run.error}`;
    const body = JSON.stringify({ page: run.page, results: run.results });
    const broken = run.page?.errors?.length ? `網頁有錯誤：${run.page.errors.join('；').slice(0, 600)}\n` : '';
    const unknown = run.page?.unknownParams?.length ? `網址裡的 ${run.page.unknownParams.join('、')} 在頁面上找不到同名的欄位或連結，可能沒有作用，不能當成條件有生效。\n` : '';
    const look = run.compare ? `並排圖：${run.compare}（左邊是網站現在的樣子，右邊是使用者給的原稿）。用讀檔工具打開這張圖比，不要只看下面的字。\n` : '';
    return `${head}\n${broken}${unknown}${look}${body.length > RUN_TEXT_LIMIT ? `${body.slice(0, RUN_TEXT_LIMIT)}（太長，後面省略；下次只取需要的那一塊）` : body}`;
  }).join('\n\n');
  return text.length > NOTES_LIMIT ? `${text.slice(0, NOTES_LIMIT)}\n（太長，後面省略；分幾次測）` : text;
}

/**
 * 給對話看的一行一條，只講開了哪頁、做了幾個動作、有沒有做完
 * @param {{id: string, test: object, run: object}[]} runs
 */
function runsBrief(runs) {
  return runs.map(({ id, test, run }) => {
    const failed = run.results.filter((x) => !x.ok).length;
    const state = run.error ? `沒有跑成：${run.error.slice(0, 200)}` : `${run.results.length} 個動作${failed ? `，${failed} 個失敗` : '都做完'}，停在 ${run.page?.url || '不明'}${run.page?.status ? `（${run.page.status}）` : ''}`;
    return `- ${id}：${test?.as ? `用「${test.as}」` : '沒登入'}開 ${test?.url || '（沒寫網址）'}${test?.width ? `，寬 ${test.width}` : ''}，${state}`;
  }).join('\n');
}

/**
 * 測試的人要知道的事；只給目標和驗收表，不給寫的人和檢查的人說過什麼，免得跟著他們的結論走
 * @param {object} ctx
 * @param {object} ctx.p
 * @param {object} ctx.provider
 * @param {object} ctx.state
 * @param {{path: string}[]} ctx.requirements
 * @param {string} [ctx.source] 使用者的要求，照原話
 * @param {string[]} ctx.names 改到的檔
 * @param {boolean} ctx.opening
 * @param {string} ctx.ask
 */
function testPrompt({ p, provider, state, requirements, source = '', names, opening, ask }) {
  const { test } = state;
  if (!opening) return `【會議室】你是 @${p.name}，繼續測試。\n\n${ask}`;
  return [
    `【會議室】你以 @${p.name} 的身分當「測試」，專案資料夾 ${state.dir}。程式是別人寫的，你沒有參與；你的工作是找出哪裡壞了，不是證明它可以用。`,
    provider.toolRule,
    '規則：',
    '- 你自己不開瀏覽器。把要做的操作寫成下面的格式，會議室會在瀏覽器真的做一次，把結果給你。一次最多寫 8 份，不用等；每份都從重新開頁面開始：',
    '<<<TEST A1>>>',
    '{"as":"登入身分，不登入就不要寫","url":"/要開的頁面","width":390,"actions":[…]}',
    '<<<END>>>',
    '  會新增、修改或刪除資料的那一份，多寫 "writes":true；改過程式後會議室會自動重跑其他的，這種不會重跑，要再測就先清掉上次的資料再寫一次。',
    '  A1 是驗收表的編號。width 是畫面寬度，不寫就是電腦寬度，手機用 390。',
    test.help,
    `- 要測的網站：${test.site}。可以用的登入身分：${test.logins.join('、') || '沒有'}。${test.note}`,
    '- 先讀改到的檔，看畫面上實際有哪些欄位、按鈕、參數名稱，再寫操作；不要用猜的。',
    '- 搜尋、篩選、排序、換頁要從畫面上的欄位和按鈕操作，不要自己在網址加參數。操作前後各取一次筆數或內容，兩次一樣就是條件沒有作用，不能算通過。',
    '- 沒資料、兩筆以上，要真的找到或做出那種資料再看畫面。新增的測試資料名稱開頭寫「測試」，測完從畫面刪掉。',
    '- evaluate 只用來從 document 讀值；裡面有點擊、填值或送出請求的會被退回，沒有讀畫面、寫死在裡面的字也不算看到的。',
    '- 驗收表寫看不到、沒有某個字的，做完操作後要把那一塊的文字讀回來，會議室會核對那個字真的不在。',
    '- 「版面」那幾條：寫一份操作開那一頁，用電腦寬度，要登入就照樣寫 as；會議室會截圖，跟使用者給的原稿拼成一張並排圖。打開圖逐處比選單位置、標題、排列、顏色、字級、按鈕、間距，判定裡寫出至少 3 處比的結果。有一處不一樣就是不通過，不要因為內容是假資料、或你覺得現在這樣比較好就放過。',
    '- 網頁有錯誤訊息、按了沒反應，就算其他都對也要寫出來。',
    '- 看到結果後，每一條單獨一行寫判定，「」裡照抄結果裡真的有的字或數字，會議室會核對，對不到就當成沒驗：',
    '【驗收 A1：通過】搜尋前「29」列，搜尋後「3」列',
    '【驗收 A2：不通過】應該看到什麼，實際看到「…」，怎麼重做一次',
    '【驗收 A3：沒驗】為什麼驗不了、缺什麼',
    '- 應該看到的跟實際不一樣就是不通過，不要替它找理由。不在驗收表但看得出壞掉的（錯誤訊息、按了沒反應、跑版），寫在最接近那一條的不通過裡。',
    '- 用繁體中文，不要寫過程。',
    `\n這次做的東西：${state.goal}`,
    `驗收表（開工前就寫好的，不能改）：\n${acceptText(state.accept)}`,
    names.length ? `改到的檔：${names.join('、')}` : '',
    requirements.length ? `原始需求檔，依據要去讀：${requirements.map((r) => r.path).join('、')}` : '',
    source,
    '',
    ask,
  ].filter(Boolean).join('\n');
}

/**
 * 不用開頁面的工作由主持人自己測，一條一個字串：「A1｜通過｜看到「實際的值」｜跑了什麼指令」
 * @param {unknown} list
 */
function readTested(list) {
  const names = { 通過: 'pass', 不通過: 'fail', 沒驗: 'none' };
  return Object.fromEntries((Array.isArray(list) ? list : []).map((line) => {
    const [id = '', result = '', saw = '', how = ''] = cellsOf(line);
    if (!Object.hasOwn(names, result) || !saw) throw new Error(`tested 要寫成「A1｜通過｜看到「實際的值」｜跑了什麼指令」，看不懂：${String(line).slice(0, 60)}`);
    if (result === '通過' && (!quotesIn(saw).length || !isRealCheck(how))) throw new Error(`${id} 寫通過，要用「」引用執行後看到的值，第四格寫跑了什麼指令；看過程式、只查語法不算`);
    return [id, { result: names[result], saw: `${saw}${how ? `，跑了 ${how}` : ''}`.slice(0, SAW_LIMIT) }];
  }));
}

/**
 * 每一條的結果，一行一條；沒有判定的就是沒驗
 * @param {object[]} accept
 * @param {Record<string, {result: string, saw: string}>} marks
 * @param {string} [stale] 測完又改過時的說明，這時全部都算沒驗
 */
function resultRows(accept, marks, stale = '') {
  return accept.filter((x) => !x.skip).map((x) => {
    const mark = stale ? { result: 'none', saw: stale } : marks[x.id] || { result: 'none', saw: '沒有測到' };
    return { id: x.id, kind: x.kind, act: x.act, expect: x.expect, basis: x.basis, result: mark.result, saw: mark.saw || '', ...(mark.compare ? { compare: mark.compare } : {}) };
  });
}

/**
 * @param {ReturnType<typeof resultRows>} rows
 */
function resultCount(rows) {
  const count = (result) => rows.filter((x) => x.result === result).length;
  return `驗收 ${rows.length} 條：通過 ${count('pass')}、不通過 ${count('fail')}、沒驗 ${count('none')}`;
}

/**
 * 每一條寫成跟驗收表一樣的格式，後面接結果，可以原樣貼進待辦單
 * @param {ReturnType<typeof resultRows>} rows
 * @param {object[]} [accept] 有給就把不適用的也列出來，整張表才完整
 */
function resultText(rows, accept = []) {
  return [
    resultCount(rows),
    ...rows.map((x) => `- ${[x.kind, x.act, x.expect, x.basis, RESULT_NAMES[x.result], `${x.saw}（${x.id}）`].join('｜')}${x.compare ? `\n  並排圖：${x.compare}` : ''}`),
    ...accept.filter((x) => x.skip).map((x) => `- ${x.kind}｜不適用｜${x.skip}`),
  ].join('\n');
}

module.exports = { LOOK, PLAIN, RESULT_NAMES, RUNS_PER_TURN, readAccept, readTested, resultCount, acceptText, stampOf, readTests, shownTests, readMarks, whyNoProof, runsText, runsBrief, testPrompt, resultRows, resultText, testsToRepeat };
