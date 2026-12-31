const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { StepDiff } = require('../infra/step-diff');
const { projectFile, splitPaths } = require('../infra/code-edits');
const { readCommand, checkFiles, isCode, isRealCheck } = require('../infra/step-check');
const { OWN_BROWSE, readHelp, runPage, layoutFiles, pageFiles } = require('../infra/page-run');
const { contextWarnAt, wan } = require('../ai/usage');
const { computeKpi } = require('./kpi');
const { pairPrompt, readNavigator, readPlan, readScope, RETRY_NOTE, VERDICT_NOTE } = require('./pair-prompt');
const { NO_BASIS, lookName } = require('./looks');
const { sourceNote, lookOf, pictureFiles } = require('./source');
const { LOOK, PLAIN, RESULT_NAMES, RUNS_PER_TURN, readAccept, readTested, resultCount, acceptText, stampOf, readTests, shownTests, readMarks, whyNoProof, runsText, runsBrief, testPrompt, resultRows, resultText, testsToRepeat } = require('./pair-test');

const REJECT_LIMIT = 3;
const MISS_LIMIT = 3;
const SWAP_EVERY = 3;
/** 對話用到幾個 token 就換新的。太早換要一直重讀檔案，太晚換每查一次檔都要重讀整段對話；用 21 場真實的長對話試算，8～12 萬最省 */
const RENEW_AT = Number(process.env.MEET_PAIR_RENEW_AT) || 120000;
const IDLE_LIMIT = 2;
const STEPS_PER_RUN = 10;
const SHOWN_DIFF_LIMIT = 20000;
const SEGMENT_SUMMARY_LIMIT = 400;
const RECENT_SEGMENTS = 5;
const TEST_TURNS = 7;
const TEST_BROKEN_LIMIT = 2;
const TEST_FAIL_LIMIT = 3;
const PHONE_WIDTH = 480;
const HOST_NAME = '主持人';

/** 給網頁看的一步，不含還原用的資料 */
const briefStep = ({ n, name, task, done, memo, names, rejects, result, driver, navigator, from, to, check }) => ({ n, name, task, done, memo, names, rejects, result, driver, navigator, from, to, checked: check?.ok ?? null });

/**
 * @typedef {object} PairHost Pair 需要會議提供的事
 * @property {(job: () => Promise<any>) => Promise<any>} exclusive
 * @property {() => boolean} isRunning
 * @property {() => boolean} isStopped
 * @property {(before: number) => string} overBudget
 * @property {() => number} tokensUsed
 * @property {() => {name: string, tokens: number}[]} spentBy 在場每一位到目前為止的用量
 * @property {(name: string) => object} participant
 * @property {(p: object, prompt: string) => Promise<{text: string, usage: object}>} reply
 * @property {(p: object, usage: object, seenAt: number, read: () => string) => object} record 把回答寫進會議，回傳那則發言
 * @property {(p: object, seen: number) => void} renew 換成新對話，從第幾則開始看
 * @property {(p: object) => void} leave Pair 結束，回到一般會議
 * @property {(text: string) => string} tag
 * @property {(text: string, extra?: object) => void} say
 * @property {(text: string) => void} hostSay
 * @property {(e: Error, p: object) => void} fail
 * @property {() => object[]} messages
 * @property {() => object[]} requirements
 * @property {() => {asks: object[], attachments: string[]}} source 使用者的要求和 AI 寫的附件
 * @property {() => string[]} dirs 在場每一位的專案資料夾
 * @property {import('./looks').Looks} looks
 * @property {() => number} matchId 這場在戰績裡的編號
 * @property {(matches: number[], act: 'made'|'ok'|'no') => void} keepLook 哪幾場做了畫面、使用者看完說可以或不對，記進戰績
 * @property {() => string[]} reports
 * @property {() => {id: string, decision: object|null}[]} desk
 * @property {(p: object) => object} provider
 * @property {(p: object, step: object) => void} keepStep 把這一步的改檔結果記到他用的模型上
 * @property {import('./permissions').Permissions} permissions
 * @property {() => void} emit
 */

/**
 * Pair 寫程式：Navigator 說下一步、Driver 改檔、Navigator 看改了什麼，一步一步往下走。
 * 走到哪一步都存在 state 裡，會議室當掉後照著它接回
 */
class Pair {
  /**
   * @param {PairHost} host
   * @param {{root?: string}} [opt]
   */
  constructor(host, { root } = {}) {
    this.host = host;
    this.root = root;
    this.reset();
  }

  reset() {
    this.files?.clean();
    this.files = null;
    this.state = null;
    this.log = [];
    /** 登入資料只放記憶體，不寫進會議檔，也不給 AI 看 */
    this.logins = {};
    this.host.permissions.closeCode();
  }

  get active() {
    return Boolean(this.state);
  }

  /**
   * @param {string} name
   */
  has(name) {
    return this.active && [this.state.driver, this.state.navigator, this.state.tester].includes(name);
  }

  /** 給網頁看的狀態，不含還原用的資料 */
  view() {
    const s = this.state;
    if (!s) return null;
    const { goal, dir, driver, navigator, swap, scope, proposal, plan = [], since, phase, paused, unattended = false, tester = '', accept = [], test } = s;
    return {
      goal, dir, driver, navigator, tester, swap, scope, proposal, plan, since, phase, paused, unattended,
      step: s.step && briefStep(s.step), steps: s.steps.map(briefStep), undo: this.undoTarget()?.n || 0,
      tests: resultRows(accept, test?.marks || {}, test?.stamp ? '' : '還沒測'),
    };
  }

  /** 已經結束的每一段；since、to 是這一段在對話裡的頭尾 */
  segments() {
    return this.log.map(({ goal, summary = '', since, to, steps, tests = [] }) => ({ goal, summary, since, to, tests, steps: steps.map(briefStep) }));
  }

  /** 同一份紀錄的精簡版：主持的 AI 會反覆讀，所以只有最近幾段帶摘要，段數再多也不會一直變長 */
  segmentsBrief() {
    const recent = this.log.length - RECENT_SEGMENTS;
    return this.log.map(({ goal, summary = '', steps, tests = [] }, i) => ({ goal: goal.split('\n')[0].slice(0, 80), summary: i >= recent ? summary : '', steps: steps.length, ...(tests.length ? { tests: resultCount(tests) } : {}), files: [...new Set(steps.flatMap((x) => x.names))] }));
  }

  /**
   * @param {object} opt
   * @param {string} opt.goal
   * @param {string} [opt.driver] 空的代表主持人自己改檔
   * @param {string} opt.navigator
   * @param {boolean} [opt.swap] 每 3 步互換角色
   * @param {number} [opt.stepTokens] 一步最多用幾個 token，超過就暫停；0 是不限
   * @param {boolean} [opt.unattended] 主持人不在，要兩位自己收斂
   * @param {string[]} [opt.check] 每一步改完要跑的靜態檢查，改到的檔會接在後面；有錯時結束碼不是 0
   * @param {string[]} [opt.accept] 怎樣算過關，其他跟測試有關的參數見 planTest
   */
  async start({ goal, driver = '', navigator, swap = false, stepTokens = 0, unattended = false, check, ...more }) {
    if (this.active) throw new Error('已經在 Pair 了，先按「結束 Pair」');
    if (this.host.isRunning()) throw new Error('會議還在進行，等目前的發言結束或按停止');
    const text = String(goal || '').trim();
    if (!text) throw new Error('請寫這次要做什麼');
    const nav = this.host.participant(navigator);
    const drv = driver ? this.host.participant(driver) : null;
    if (drv === nav) throw new Error('Driver 和 Navigator 要選不同人');
    if (drv && drv.dir.toLowerCase() !== nav.dir.toLowerCase()) throw new Error('兩位要在同一個專案資料夾才能 Pair。請把另一家 AI 也拉進同一個專案');
    const command = readCommand(check);
    const plan = await this.planTest(more, { dir: nav.dir, writers: [drv?.name, nav.name] });
    const id = crypto.randomUUID();
    const files = new StepDiff({ dir: nav.dir, id, root: this.root });
    await files.assertReady();
    if (this.active || this.host.isRunning()) throw new Error('會議剛剛開始了別的事，請再按一次');
    this.files = files;
    this.logins = more.logins || {};
    this.state = {
      id, goal: text, dir: nav.dir, driver: drv?.name || '', navigator: nav.name, swap: Boolean(swap && drv), stepTokens: Math.max(0, Number(stepTokens) || 0), unattended: unattended === true, check: command, spentBefore: this.host.spentBy(),
      scope: [], proposal: [], plan: [], idle: 0, earlier: this.log.filter((x) => x.dir === nav.dir), phase: 'scope', paused: '', since: null, step: null, steps: [], dropped: [], sinceSwap: 0, waitDesk: [], ...plan,
    };
    this.host.say(`開始 Pair：${drv ? `@${drv.name}` : HOST_NAME} 改檔（Driver），@${nav.name} 說下一步、看改得對不對（Navigator）${plan.tester ? `，@${plan.tester} 做完後開頁面測` : ''}。目標：${text}${plan.accept.length ? `\n怎樣算過關：\n${acceptText(plan.accept)}` : ''}${plan.noPage ? `\n不開頁面測的原因：${plan.noPage}` : ''}`);
    const messages = this.host.messages();
    this.state.since = messages.at(-1).id;
    for (const p of this.people()) this.host.renew(p, messages.length);
  }

  /**
   * 讀跟測試有關的參數；寫的人和檢查的人都有自己的結論，所以測試要另外找一位
   * @param {object} opt
   * @param {string[]} [opt.accept] 一條一個字串：「情況｜做什麼｜應該看到什麼｜依據」
   * @param {string} [opt.tester]
   * @param {string[]} [opt.browse] 在瀏覽器做操作的指令，不給就用會議室自己的；要換別的，格式見 docs/讓AI主持會議.md
   * @param {string} [opt.site] 要測的網站，只能開這裡的頁面
   * @param {string} [opt.siteNote] 測試的人要知道的事，例如哪一頁有資料
   * @param {Record<string, {url?: string, actions?: object[], cookies?: object[]}>} [opt.logins] 登入身分和登入的方式
   * @param {string} [opt.noPage] 這次的東西沒有頁面可以開的原因
   * @param {{dir: string, writers: string[]}} who
   */
  async planTest({ accept, tester = '', browse, site = '', siteNote = '', logins = {}, noPage = '' }, { dir, writers }) {
    const why = String(noPage || '').trim();
    if (!tester) {
      const written = accept ? readAccept(accept, !why) : [];
      if (why && written.some((x) => x.kind === LOOK && !x.skip)) throw new Error('版面要開頁面截圖才比得出來，不能跟 noPage 一起寫；要比版面就帶 tester 和 site');
      return { accept: this.withLooks(written, dir), tester: '', noPage: why, test: null };
    }
    const who = this.host.participant(tester);
    if (writers.includes(who.name)) throw new Error('測試的人不能是 Driver 或 Navigator，要另外一位；人不夠就再拉一位進來，同一家 AI 也可以');
    if (who.dir.toLowerCase() !== dir.toLowerCase()) throw new Error('測試的人也要在同一個專案資料夾');
    if (!/^https?:\/\//i.test(site) || !URL.canParse(site)) throw new Error('site 要寫測試網站的完整網址，例如 http://localhost:8080/shop/');
    const rows = this.withLooks(readAccept(accept), dir);
    const own = readCommand(browse, 'browse');
    const command = own.length ? own : OWN_BROWSE;
    const help = await readHelp(command);
    if (rows.some((x) => x.look) && !/\bshot\b/.test(help)) throw new Error('browse 的指令不會截圖（操作說明裡沒有 shot），比不了版面。不帶 browse 就會用會議室自己的');
    return {
      accept: rows, tester: who.name, noPage: '',
      test: { command, help, site, note: String(siteNote || '').trim(), logins: Object.keys(logins || {}), stamp: '', runs: [], again: [], marks: {}, notes: '', turns: 0, broken: 0, fails: 0 },
    };
  }

  /**
   * 替「版面」那幾條找好要對照的原稿，找不到開工前就會知道
   * @param {ReturnType<typeof readAccept>} rows
   * @param {string} dir
   */
  withLooks(rows, dir) {
    const files = this.host.requirements();
    return rows.map((x) => (x.kind === LOOK && !x.skip ? { ...x, look: lookOf(x.basis, { files, dir }) } : x));
  }

  /**
   * 由 AI 主持時，開工前就要寫好怎樣算過關、由誰測；做完才想，只會挑測得過的測
   * @param {object} opt 跟 start 一樣
   */
  assertPlanned({ accept, tester, site, noPage, navigator } = {}) {
    const pageless = Boolean(String(noPage || '').trim());
    const missing = [
      accept?.length ? '' : 'accept：怎樣算過關，一條一個字串「情況｜做什麼｜應該看到什麼｜依據」',
      ...(pageless ? [] : [
        tester ? '' : 'tester：由誰測，不能是 Driver 或 Navigator',
        site ? '' : 'site：測試網站的網址',
      ]),
    ].filter(Boolean);
    if (missing.length) throw new Error(`還不能開始 Pair，少了：\n${missing.map((x) => `- ${x}`).join('\n')}\n這次的東西沒有頁面可以開，就把原因寫在 noPage，accept 還是要寫`);
    if (!pageless) this.assertLookSeen(accept, this.host.participant(navigator).dir);
  }

  /**
   * 第一頁使用者看過才能做其他頁，不然第一頁歪了，後面每一頁都跟著歪；等他看的時候只能修同一頁，或做不看長相的工作
   * @param {string[]} accept
   * @param {string} dir
   */
  assertLookSeen(accept, dir) {
    const { looks } = this.host;
    const rows = this.withLooks(readAccept(accept), dir).filter((x) => x.look);
    const bases = rows.length ? [...new Set(rows.map((x) => x.look.basis))] : [NO_BASIS];
    const { waiting } = looks.read(dir);
    if (waiting) {
      const same = bases.every((x) => waiting.bases.includes(x)) && (rows.length > 0 || Boolean(waiting.words));
      if (!same) throw new Error(`${lookName(waiting)}還在等使用者看，不能先做別的頁。給他看：${[...waiting.pictures, waiting.shot, waiting.url].filter(Boolean).join('、') || '（沒有圖，請他直接開那一頁）'}。他說可以，就打 POST pair {act:"look", ok:true, words:"他的原話"}；說不對就帶 ok:false。等的時候可以修同一頁，或做沒有畫面的工作（帶 noPage）`);
    } else if (rows.length > 1 && looks.unseen(dir, bases).length) {
      throw new Error(`這組提案使用者還沒看過任何一頁成品，這一段的「版面」只能放一頁，現在有 ${rows.length} 條。先做一頁給他看，他說可以再做其他頁`);
    }
  }

  /** 等使用者看的那一頁，沒有就回 null；earlier 是之前的會議留下的，跟現在做的事無關 */
  waitingLook() {
    const page = this.host.dirs().map((dir) => ({ dir, ...this.host.looks.read(dir).waiting })).find((x) => x.bases);
    if (!page) return null;
    return { ...page, name: lookName(page), earlier: page.matches?.length > 0 && !page.matches.includes(this.host.matchId()) };
  }

  /** 網頁可以打開的圖：等使用者看的，和這一段測出來的並排圖 */
  pictures() {
    const page = this.waitingLook();
    return [...(page?.pictures || []), page?.shot, ...(this.view()?.tests || []).map((x) => x.compare)].filter(Boolean);
  }

  /**
   * 使用者要看的那一頁的網址、標題和截圖，從測試的人開過的頁面來；沒有人測就沒有
   * @param {object[]} rows 驗收表裡要比版面的那幾條
   */
  shownPage(rows) {
    const { accept, test } = this.state;
    const ids = (rows.length ? rows : accept.filter((x) => x.kind === PLAIN)).map((x) => x.id);
    const runs = (test?.runs || []).filter((x) => ids.includes(x.id) && x.run.page);
    const { page, shot = '' } = (runs.findLast((x) => x.run.shot) || runs.at(-1))?.run || {};
    return { url: page?.url || '', title: page?.title || '', shot };
  }

  /** 做好第一頁就停下來等使用者看 */
  holdLook() {
    const { dir, goal, accept = [], test } = this.state;
    const names = this.changedNames();
    const files = layoutFiles(dir, names);
    const rows = accept.filter((x) => x.look);
    if (!accept.length || !names.length || (!rows.length && !files.length)) return;
    const pictures = rows.map((x) => test?.marks[x.id]?.compare).filter(Boolean);
    const bases = rows.length ? [...new Set(rows.map((x) => x.look.basis))] : [NO_BASIS];
    const match = this.host.matchId();
    const page = { files, goal: goal.split('\n')[0], ...this.shownPage(rows) };
    const { tell, joined } = this.host.looks.hold(dir, { bases, pictures, match, version: pictures.length ? '' : stampOf(dir, names), ...page });
    if (joined) this.host.keepLook([match], 'made');
    if (tell) this.host.say(`${lookName(page)}做好了，等你看過才會做別的畫面。${page.url ? `網址：${page.url}。` : ''}${pictures.length ? `並排圖（左邊是現在的網站，右邊是你給的原稿）：${pictures.join('、')}` : page.shot ? `這頁沒有原稿可以比，網站截圖：${page.shot}` : `這次沒有圖，請直接開來看。改到的檔：${files.join('、')}`}`);
  }

  /**
   * 使用者看完第一頁的回答；說不對就把他的話送回去改
   * @param {{ok?: boolean, words?: string, by?: string}} opt words 是使用者的原話，AI 代為轉達時一定要附
   */
  answerLook({ ok, words = '', by } = {}) {
    const page = this.waitingLook();
    if (!page) throw new Error('現在沒有等使用者看的版面');
    if (this.active) this.assertIdle();
    const said = String(words).trim();
    if (typeof ok !== 'boolean') throw new Error('ok 要寫 true（可以）或 false（不對）');
    if (!said && (!ok || by !== 'user')) throw new Error(ok ? '要在 words 附使用者說可以的原話，不能替他說' : '要在 words 寫哪裡不對');
    this.host.keepLook(this.host.looks.answer(page.dir, { ok, words: said || '在網頁上按了可以' }), ok ? 'ok' : 'no');
    const scope = page.bases.includes(NO_BASIS) ? '這次可以只算這一頁，可以做別的畫面了' : '可以做同一組的其他頁了';
    this.host.say(ok ? `使用者看過${page.name}，說可以${said ? `：「${said}」` : ''}。${scope}` : `使用者看過${page.name}，說不對：「${said}」。改好再給他看，還不能做別的畫面`);
    if (!ok && !page.earlier && this.active && this.state.phase === 'finished') this.hostSays(`${page.name}的版面不對：${said}`);
  }

  /** Pair 的 AI；主持人自己改檔時沒有 Driver，沒有另外找人測時沒有測試 */
  people() {
    return [this.state.driver, this.state.navigator, this.state.tester].filter(Boolean).map((name) => this.host.participant(name));
  }

  /**
   * 主持人同意改檔範圍，開始第一步
   * @param {string[]} list
   */
  agree(list) {
    const s = this.state;
    if (s?.phase !== 'agree') throw new Error('現在不是決定範圍的時候');
    const scope = [...new Set(list.map((x) => String(x).trim()).filter(Boolean).flatMap((x) => splitPaths(x, s.dir)).map((x) => projectFile(x, s.dir)))];
    if (!scope.length) throw new Error('至少要寫一個可以改的檔案或資料夾');
    for (const x of s.proposal) if (x.nameKey && scope.includes(x.path)) this.host.permissions.namesOk.add(x.nameKey);
    s.scope = scope;
    s.phase = 'nav';
    this.openCode();
    this.host.say(`主持人同意改這些：${scope.map((x) => x || '整個專案').join('、')}。範圍外的會先問你；Pair 結束就收回`);
  }

  openCode() {
    const s = this.state;
    if (!s.driver) return;
    this.host.permissions.openCode({
      dir: s.dir, scope: s.scope,
      write: (rel, content) => {
        this.files.write(s.step, rel, content);
        if (s.test) s.test.stamp = '';
        if (!s.step.names.includes(rel)) s.step.names.push(rel);
      },
      onDecided: (ok) => this.onDecided(ok),
    });
  }

  /**
   * @param {string} reason 告訴主持人為什麼停、接下來能做什麼
   * @param {object} [extra]
   */
  pause(reason, extra) {
    this.state.paused = reason;
    this.host.say(`Pair 暫停：${reason}`, extra);
  }

  /** 一直往下走，直到要等主持人 */
  run() {
    const turns = { scope: () => this.askScope(), nav: () => this.askNext(), drive: () => this.askDriver(), review: () => this.askReview(), test: () => this.askTest(), talk: () => this.answerHost() };
    return this.host.exclusive(async () => {
      const before = this.host.tokensUsed();
      const from = this.state.steps.length;
      let spoken = 0;
      while (!this.state.paused && turns[this.state.phase]) {
        const full = spoken ? this.host.overBudget(before) : '';
        if (full) this.pause(`${full}。按「繼續」會再給一份同樣的額度，接著做`, { overLimit: true });
        else if (this.state.steps.length - from >= STEPS_PER_RUN && this.state.phase !== 'test') this.pause(this.state.unattended
          ? `這一段做滿 ${STEPS_PER_RUN} 步了，該收尾：${this.state.tester ? '用 test 請測試的人測這一段' : '先跑測試'}，過了就寫摘要結束這一段，剩下的另開一段`
          : `已經連續做了 ${STEPS_PER_RUN} 步，先停下來讓你看看。沒問題就按「繼續」`);
        else {
          const { step } = this.state;
          await turns[this.state.phase]();
          this.pauseIfHeavy(step);
        }
        spoken += 1;
      }
    });
  }

  /**
   * 這一步用太多就暫停；發言後才知道用量，而審查通過時已經換到下一步，所以要拿發言前的那一步來算
   * @param {object|null} step
   */
  pauseIfHeavy(step) {
    const { stepTokens, paused, phase } = this.state;
    if (!step || !stepTokens || paused || ['finished', 'test'].includes(phase)) return;
    const now = this.host.tokensUsed();
    const used = now - step.startTokens;
    if (!(used > stepTokens)) return;
    step.startTokens = now;
    this.pause(`第 ${step.n} 步用了 ${wan(used)} token，超過單一步上限 ${wan(stepTokens)}。按「繼續」會再給一份同樣的額度，接著做`);
  }

  /**
   * 叫一位發言；沒有回答就提醒一次再問，還是不行就暫停
   * @param {'driver'|'navigator'|'tester'} role
   * @param {string} ask
   * @param {(text: string) => string} read 處理回答，回傳要顯示的文字
   * @param {string} [diff]
   * @param {object|null} [check] 這一步的靜態檢查結果
   * @returns {Promise<object|null>} 那則發言；沒有成功回 null
   */
  async turn(role, ask, read, diff, check) {
    const p = this.host.participant(this.state[role]);
    const rules = `pair-${role}`;
    const messages = this.host.messages();
    const seenAt = messages.length;
    const ctx = { p, state: this.state, ask, opening: p.rules !== rules, provider: this.host.provider(p), requirements: this.host.requirements(), source: sourceNote(this.host.source()) };
    const prompt = role === 'tester' ? testPrompt({ ...ctx, names: this.changedNames() }) : pairPrompt({
      ...ctx, role, messages, diff, check, reports: this.host.reports(),
      spent: this.state.step ? this.host.tokensUsed() - this.state.step.startTokens : 0,
    });
    let next = prompt;
    for (let tried = 0; ; tried++) {
      try {
        const { text, usage } = await this.host.reply(p, next);
        if (!text) throw Object.assign(new Error('這一輪沒有回答'), { noAnswer: true });
        p.rules = rules;
        return this.host.record(p, usage, seenAt, () => read(text));
      } catch (e) {
        if (this.host.isStopped()) {
          this.pause('你按了停止。按「繼續」會從這一步接著做');
          return null;
        }
        if (e.noAnswer && !tried) {
          this.host.say(`@${p.name} 沒有回答，提醒後再問一次`);
          // 原本的對話還在就只補一句提醒，不用整份再送
          next = p.meetingSession ? RETRY_NOTE : `${prompt}\n\n${RETRY_NOTE}`;
          continue;
        }
        this.host.fail(e, p);
        this.pause(`@${p.name} 這次沒有成功。按「繼續」再試一次，或按「跳過這一步」`);
        return null;
      }
    }
  }

  async askScope() {
    const s = this.state;
    const ask = '先不要給下一步。搜尋專案，列出達成目標要改或新增哪些檔案，主持人同意後才會開始。每個一行：「【會改】相對路徑｜為什麼要改它」，一行只寫一個檔，資料夾寫完整。只列真的需要的，說明文件和測試要跟著改的也列。新增的檔，原因裡要寫「照 既有檔的相對路徑」，那支要是這次開始前就有的；找不到可以照的，就寫「新名字」和為什麼需要。最後單獨一行照順序寫打算分成哪幾步：「【後面還有】短名字｜短名字」，每個 10 個字以內，用白話，例如「搬出機台」。';
    let text = '';
    const msg = await this.turn('navigator', ask, (raw) => { text = raw; return this.host.tag(raw); });
    if (!msg) return;
    const seen = new Set();
    s.proposal = readScope(text).flatMap(({ path: line, why }) => this.pathsOf(line).flatMap((path) => {
      try {
        const rel = projectFile(path, s.dir);
        if (!rel || seen.has(rel)) return [];
        seen.add(rel);
        return [{ path: rel, why, ...this.nameNoteOf(rel, why) }];
      } catch {
        return [];
      }
    }));
    s.plan = readPlan(text) || [];
    s.phase = 'agree';
  }

  /**
   * 新增的檔要讓主持人看到名字有沒有依據；只看路徑，他看不出跟舊單元不一樣
   * @param {string} rel
   * @param {string} why
   */
  nameNoteOf(rel, why) {
    if (fs.existsSync(path.join(this.state.dir, rel)) || !isCode(rel)) return {};
    const found = this.host.permissions.nameProblem(rel, this.state.dir);
    if (found) return { nameKey: found.key, nameNote: found.note };
    if (/新名字/.test(why)) return { nameNote: '沒有既有的檔可以照，是新名字' };
    return /照/.test(why) ? {} : { nameNote: '沒有寫照哪一支既有的檔' };
  }

  /**
   * 看不出是幾個檔的那一行原樣留在清單上，主持人按同意時才看得到要改哪一行
   * @param {string} line
   */
  pathsOf(line) {
    try {
      return splitPaths(line, this.state.dir);
    } catch {
      return [line];
    }
  }

  async askNext() {
    const s = this.state;
    const n = s.steps.length + 1;
    const failed = s.test?.stamp ? this.testRows().filter((x) => x.result === 'fail').map((x) => x.id) : [];
    const fix = failed.length ? `測試有不通過的：${failed.join('、')}，結果在上面。先讀程式找出原因，再給一步修掉；確定程式沒有錯、是驗收表寫錯，就寫【全部做完】並說明依據。` : '';
    await this.navigate(`${fix}請給第 ${n} 步，照格式寫【下一步】、【做完的樣子】、【步驟名】和【後面還有】；目標已經達成就寫【全部做完】。`);
  }

  async askReview() {
    const { step } = this.state;
    const diff = await this.diffNow();
    const ask = diff ? '請審查這一步，第一行寫【過】或【要改】。' : 'Driver 這一步沒有改檔，看他說的原因。這一步真的不用做，就寫【過】並重新給【下一步】；該改還是要改就寫【要改】。他如果是在等主持人同意改範圍外的檔，也寫【要改】，叫他直接照格式寫出來，會議室會自己去問。';
    if (diff && step.check === undefined) await this.checkStep();
    await this.navigate(ask, diff, step);
  }

  /** 會議室代寫的檔不會經過編輯器，要自己跑靜態檢查，審查的人才看得到錯 */
  async checkStep() {
    const { step, check = [], dir } = this.state;
    step.check = await checkFiles(check, dir, step.names);
    if (step.check) this.host.say(`第 ${step.n} 步的靜態檢查：${{ true: '沒有錯', false: '有錯，交給 Navigator 看' }[step.check.ok] || step.check.text}`);
  }

  /**
   * 請 Navigator 發言並照結論往下走；看不出結論就請他重寫一次
   * @param {string} ask
   * @param {string} [diff]
   * @param {object} [step] 正在審查的那一步
   */
  async navigate(ask, diff, step) {
    let said = null;
    for (const again of [false, true]) {
      const msg = await this.turn('navigator', again ? VERDICT_NOTE : ask, (raw) => this.host.tag(raw), again ? '' : diff, again ? null : step?.check);
      if (!msg) return;
      said = readNavigator(msg.text);
      if (said.desk.length || said.finished || (step ? said.verdict : said.next)) break;
      if (again) {
        this.pause(`@${this.state.navigator} 沒有照格式回答，看不出結論。打字告訴他要怎麼做，或按「繼續」再問一次`);
        return;
      }
    }
    await this.follow(said, step);
  }

  /**
   * @param {ReturnType<typeof readNavigator>} said
   * @param {object} [step]
   */
  async follow(said, step) {
    const s = this.state;
    if (said.desk.length) {
      s.waitDesk = said.desk;
      this.pause('有一件事要你決定，請到「決議桌」選。定案後會自己接著做');
      return;
    }
    if (step?.check?.ok === false && said.verdict === 'pass' && !said.waived) Object.assign(said, { verdict: 'reject', reasons: ['靜態檢查還有錯，沒有修掉，也沒有逐條說明是誤報'] });
    if (step && said.verdict === 'reject') {
      step.rejects += 1;
      step.reasons.push(...said.reasons);
      s.phase = this.workPhase();
      if (step.rejects % REJECT_LIMIT === 0) this.pause(`第 ${step.n} 步已經被退回 ${step.rejects} 次。打字說你要怎麼做，或按「繼續」再試、「還原」、「跳過這一步」`);
      return;
    }
    const empty = step && !step.names.length;
    if (empty) this.dropStep();
    else if (step) this.closeStep('pass', said.memo);
    if (said.finished && this.needsTest()) {
      this.beginTest();
    } else if (said.finished) {
      s.phase = 'finished';
      this.host.say(`@${s.navigator} 說目標達成了。${s.test?.stamp ? '有不通過的，他認為不是程式的錯，理由看上面，由你決定' : '測試要你自己跑'}；還有要改的直接打字，沒問題就按「結束 Pair」`);
    } else if (said.next) {
      await this.openStep(said, empty ? step.from : undefined);
    } else {
      s.phase = 'nav';
    }
    if (s.idle >= IDLE_LIMIT && !['finished', 'test'].includes(s.phase)) {
      s.idle = 0;
      this.pause(`連續 ${IDLE_LIMIT} 次都沒有改檔，原因看對話最下面。打字告訴他們怎麼做，或按「繼續」`);
    }
  }

  /**
   * @param {ReturnType<typeof readNavigator>} said
   * @param {string} [from] 這一步的對話從哪一則之後開始
   */
  async openStep({ next, done, name, plan }, from = this.host.messages().at(-1).id) {
    const s = this.state;
    this.swapIfDue();
    this.renewIfLong();
    const planned = (s.plan || []).filter((x) => x !== name);
    // 沒寫步驟名時，當成照計畫做下一個
    const title = name || planned.shift() || '';
    s.plan = (plan || planned).filter((x) => x !== title);
    s.step = {
      n: s.steps.length + 1, name: title, from, task: next, done, memo: '', names: [], files: {}, before: await this.files.snap(),
      rejects: 0, misses: 0, reasons: [], tokens: 0, startTokens: this.host.tokensUsed(), driver: s.driver, navigator: s.navigator,
    };
    s.phase = this.workPhase();
  }

  /**
   * @param {'pass'|'skip'} result
   * @param {string} [memo]
   */
  closeStep(result, memo = '') {
    const s = this.state;
    const { n, rejects, tokens, names } = s.step;
    if (s.driver && names.length) this.host.keepStep(this.host.participant(s.driver), { pair: s.id, n, result, rejects, tokens });
    s.steps.push({ ...s.step, result, memo, to: this.host.messages().at(-1).id });
    s.step = null;
    s.sinceSwap += 1;
    s.idle = 0;
  }

  /** 沒有改檔就通過的不算一步，不然進度會虛增 */
  dropStep() {
    const s = this.state;
    s.dropped = [...(s.dropped || []), s.step.task];
    s.step = null;
    s.idle = (s.idle || 0) + 1;
  }

  /** 對話留著，兩位都還記得前面做過什麼 */
  swapIfDue() {
    const s = this.state;
    if (!s.swap || s.sinceSwap < SWAP_EVERY) return;
    s.sinceSwap = 0;
    [s.driver, s.navigator] = [s.navigator, s.driver];
    this.host.say(`做完 ${SWAP_EVERY} 步，角色互換：@${s.driver} 改檔（Driver），@${s.navigator} 看（Navigator）`);
  }

  /** 換新對話要重讀檔案，也會忘掉細節，所以太長才換，而且只換太長的那一位 */
  renewIfLong() {
    const full = this.people().filter((p) => p.name !== this.state.tester && p.lastContext >= Math.min(RENEW_AT, contextWarnAt(p) ?? Infinity));
    if (!full.length) return;
    const messages = this.host.messages();
    const last = this.state.steps.at(-1);
    // 上一步從分派到審查的對話都讓他看到；找不到時至少要看到剛才那則「下一步」
    const seen = messages.findIndex((m) => m.id === last?.from) + 1 || messages.length - 1;
    for (const p of full) {
      this.host.say(`@${p.name} 的對話太長了，換成新對話，帶著目標、你講過的話、做完的步驟、試過不行的做法，和上一步的完整內容`);
      this.host.renew(p, seen);
    }
  }

  /** 主持人自己改檔時停在 host，等他說改好了 */
  workPhase() {
    return this.state.driver ? 'drive' : 'host';
  }

  /** 這一步到現在改了哪幾行；AI 改檔時只看它改的檔，別的視窗同時改的不會混進來 */
  async diffNow() {
    const s = this.state;
    if (s.driver && !s.step.names.length) return '';
    const { text, files } = await this.files.since(s.step.before, s.driver ? s.step.names : undefined);
    if (!s.driver) s.step.names = files;
    return text;
  }

  async askDriver() {
    const s = this.state;
    const { step } = s;
    const p = this.host.participant(s.driver);
    const failed = step.failed || [];
    const ask = failed.length
      ? `剛才這幾個沒有改成，其他的已經改好，不用重寫：\n${failed.map((x) => `- ${x}`).join('\n')}\n先讀那一段現在的內容，再重寫這幾個。`
      : step.rejects ? `@${s.navigator} 退回了這一步。照他的意見改，或說明為什麼不用改。` : '請做這一步。';
    const recap = p.rules === 'pair-driver' ? '' : await this.diffNow();
    let result = null;
    const before = this.host.tokensUsed();
    const msg = await this.turn('driver', ask, (raw) => {
      result = this.host.permissions.handleChanges(p, raw);
      return this.host.tag(result.shown) || '（沒有回答）';
    }, recap);
    step.tokens += this.host.tokensUsed() - before;
    step.check = undefined;
    if (!msg) return;
    if (result.changed.length) {
      const diff = await this.diffNow();
      msg.diff = diff.length > SHOWN_DIFF_LIMIT ? `${diff.slice(0, SHOWN_DIFF_LIMIT)}\n（太長，後面省略）` : diff;
    }
    step.failed = result.failed;
    step.misses = result.failed.length ? step.misses + 1 : 0;
    if (result.asked) {
      s.asking = true;
      this.pause('改到同意的範圍以外，或要刪檔，等你在視窗裡決定');
    } else if (!result.failed.length) {
      s.phase = 'review';
    } else if (step.misses >= MISS_LIMIT) {
      step.misses = 0;
      this.pause(`@${s.driver} 連續 ${MISS_LIMIT} 次沒有改成。打字告訴他怎麼做，或按「繼續」再試、「跳過這一步」`);
    }
    this.host.emit();
  }

  /** 這一段改到的檔，不重複 */
  changedNames() {
    const { steps, step } = this.state;
    return [...new Set([...steps, step].filter(Boolean).flatMap((x) => x.names))];
  }

  /** 有人負責測、有改到檔，而且測完之後又改過，才要（再）測 */
  needsTest() {
    const s = this.state;
    const names = this.changedNames();
    return Boolean(s.tester && names.length && s.test.stamp !== stampOf(s.dir, names));
  }

  /** 每次改過都整張重測；上次的操作先由會議室重跑一遍，測試的人不用從頭寫 */
  beginTest() {
    const s = this.state;
    const { test } = s;
    const again = testsToRepeat([...test.again, ...test.runs]);
    Object.assign(test, { again, runs: [], marks: {}, notes: '', turns: 0, broken: 0, stamp: stampOf(s.dir, this.changedNames()) });
    const p = this.host.participant(s.tester);
    if (s.accept.some((x) => x.look)) this.host.permissions.openForReading([this.host.looks.folder(s.dir)]);
    this.host.renew(p, this.host.messages().length);
    p.rules = '';
    s.phase = 'test';
    this.host.say(`@${s.tester} 開始照驗收表測，共 ${s.accept.filter((x) => !x.skip).length} 條，網站 ${test.site}`);
  }

  /** 測試的人寫操作、會議室照做、他看結果下判定，直到每一條都有判定 */
  async askTest() {
    const s = this.state;
    const { test } = s;
    if (test.again.length) {
      const again = test.again.splice(0);
      test.notes = `改過以後，會議室照你上次的操作重跑了一次：\n${await this.runTests(again)}`;
      if (s.paused) return;
    }
    const last = test.turns >= TEST_TURNS - 1;
    const ask = [
      test.notes,
      `還沒有判定的：${this.openRows().map((x) => x.id).join('、')}。${last ? '這是最後一次，看得出結果的都寫判定，其他的寫沒驗和原因，不要再寫操作。' : '寫要做的操作；已經有結果的，寫判定。'}`,
    ].filter(Boolean).join('\n\n');
    let raw = '';
    const msg = await this.turn('tester', ask, (text) => { raw = text; return this.host.tag(shownTests(text)) || '（沒有回答）'; });
    if (!msg) return;
    test.turns += 1;
    const notes = this.takeMarks(readMarks(raw));
    const tests = last ? [] : readTests(raw);
    if (tests.length) notes.push(await this.runTests(tests.slice(0, RUNS_PER_TURN)));
    if (tests.length > RUNS_PER_TURN) notes.push(`一次最多 ${RUNS_PER_TURN} 份，後面 ${tests.length - RUNS_PER_TURN} 份沒有做，要的話再寫一次。`);
    test.notes = notes.join('\n\n') || '這次沒有看到操作，也沒有看到判定。照格式寫：操作用 <<<TEST A1>>> 到 <<<END>>>，判定用【驗收 A1：通過】。';
    if (s.paused) return;
    if (last || (!tests.length && !this.openRows().length)) this.settleTest();
  }

  /** 還沒有判定，或判定沒有證據的 */
  openRows() {
    const { accept, test } = this.state;
    return accept.filter((x) => !x.skip && (!test.marks[x.id] || test.marks[x.id].open));
  }

  /**
   * 沒有證據的判定先不算，告訴他缺什麼；一直補不出來就留著當沒驗
   * @param {ReturnType<typeof readMarks>} marks
   * @returns {string[]} 要告訴測試的人的事
   */
  takeMarks(marks) {
    const { accept, test } = this.state;
    return marks.flatMap((mark) => {
      const row = accept.find((x) => x.id === mark.id);
      if (!row) return [`驗收表沒有 ${mark.id}。`];
      const runs = test.runs.filter((x) => x.id === mark.id);
      const before = test.marks[mark.id];
      const same = before?.result === 'fail' && mark.result !== 'fail' && before.runs === runs.length;
      const why = same ? '前面判過不通過，沒有重新操作就不能改' : whyNoProof(row, mark, runs);
      if (same) return [`${mark.id} 維持不通過：${why}。`];
      test.marks[mark.id] = why ? { result: 'none', saw: `說是${RESULT_NAMES[mark.result]}，但${why}`, open: true } : { result: mark.result, saw: mark.saw, runs: runs.length };
      const compare = runs.at(-1)?.run.compare;
      if (compare) test.marks[mark.id].compare = compare;
      return why ? [`${mark.id} 的判定不算：${why}。`] : [];
    });
  }

  /**
   * 一份一份在瀏覽器做；同一個網站的資料會互相影響，所以不同時做
   * @param {ReturnType<typeof readTests>} list
   * @returns {Promise<string>} 給測試的人看的結果
   */
  async runTests(list) {
    const { accept, test } = this.state;
    const done = [];
    for (const { id, test: job, error } of list) {
      if (this.host.isStopped()) {
        this.pause('你按了停止。按「繼續」會接著測');
        break;
      }
      const row = accept.find((x) => x.id === id);
      const wrong = error || (row ? '' : `驗收表沒有 ${id}`) || (job.as && !this.logins[job.as] ? `沒有「${job.as}」這個登入身分` : '')
        || (row.look && job.width > 0 && job.width <= PHONE_WIDTH ? '版面要用電腦寬度比，不要寫手機的 width' : '');
      const run = wrong ? { ok: false, error: wrong, page: null, results: [] } : await this.runOne(row, job, test.runs.length + done.length + 1);
      done.push({ id, test: job, run });
    }
    test.runs.push(...done);
    if (done.length) this.host.say(`會議室照 @${this.state.tester} 寫的在瀏覽器操作：\n${runsBrief(done)}`);
    const failed = done.length && done.every((x) => x.run.error);
    test.broken = failed ? test.broken + 1 : 0;
    if (test.broken >= TEST_BROKEN_LIMIT && !this.state.paused) {
      Object.assign(test, { broken: 0, turns: 0 });
      this.pause(`瀏覽器操作連續 ${TEST_BROKEN_LIMIT} 次都沒有跑成：${done.at(-1).run.error}。修好後按「繼續」`);
    }
    return runsText(done);
  }

  /**
   * 改到畫面卻沒有原稿可以比時，「一般」那條順便截圖，使用者才有圖可以看
   * @param {object} row
   * @param {object} job
   */
  needsShot(row, job) {
    const { accept, dir, test } = this.state;
    const phone = job.width > 0 && job.width <= PHONE_WIDTH;
    return row.kind === PLAIN && !phone && !accept.some((x) => x.look) && /\bshot\b/.test(test.help) && layoutFiles(dir, this.changedNames()).length > 0;
  }

  /**
   * 在瀏覽器做一份操作；比版面的那幾條，做完再拼出網站和原稿的並排圖
   * @param {object} row 驗收表的那一條
   * @param {object} job 測試的人寫的操作
   * @param {number} n 這一輪的第幾份，檔名用
   */
  async runOne(row, job, n) {
    const { id, dir, test } = this.state;
    const opt = { site: test.site, login: this.logins[job.as] };
    if (!row.look && !this.needsShot(row, job)) return runPage(test.command, job, opt);
    const { looks } = this.host;
    const name = `${id.slice(0, 8)}_${row.id}_${Date.now().toString(36)}${n}`;
    const shot = path.join(looks.folder(dir), `${name}_網站.png`);
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    const run = await runPage(test.command, job, { ...opt, shot });
    if (run.error) return run;
    if (!row.look) return { ...run, shot };
    try {
      return { ...run, compare: await looks.compare({ dir, name, shot, look: row.look, width: Number(job.width) || undefined }) };
    } catch (e) {
      return { ...run, ok: false, error: `並排圖沒有做成：${e.message}` };
    }
  }

  /** 有不通過的就交回 Navigator 找原因 */
  settleTest() {
    const s = this.state;
    const rows = this.testRows();
    const failed = rows.some((x) => x.result === 'fail');
    s.test.caught = [...new Set([...(s.test.caught || []), ...rows.filter((x) => x.result === 'fail').map((x) => x.id)])];
    this.host.say(`@${s.tester} 測完了。${resultText(rows, s.accept)}`);
    s.phase = failed ? 'nav' : 'finished';
    if (!failed) this.holdLook();
    s.test.fails = failed ? s.test.fails + 1 : 0;
    if (s.test.fails < TEST_FAIL_LIMIT) return;
    s.test.fails = 0;
    this.pause(`測了 ${TEST_FAIL_LIMIT} 輪還是有不通過的。打字說要怎麼做，或按「繼續」再修`);
  }

  /**
   * 驗收表每一條現在的結果
   * @param {string[]} [tested] 沒有頁面可以開時，主持人自己測的結果
   */
  testRows(tested) {
    const { accept = [], test, dir } = this.state;
    if (!test) return resultRows(accept, readTested(tested));
    if (!test.stamp) return resultRows(accept, {}, '改完沒有測');
    return resultRows(accept, test.marks, test.stamp === stampOf(dir, this.changedNames()) ? '' : '測完又改過檔，之前測的不算');
  }

  /**
   * 主持人要測試的人現在就測；開始時沒有安排的也在這裡補
   * @param {object} opt 跟 start 的測試參數一樣
   */
  async test(opt = {}) {
    this.assertIdle();
    this.assertNoRequest();
    const s = this.state;
    if (s.step) throw new Error('這一步還沒做完，先按「繼續」或「跳過這一步」');
    if (!this.changedNames().length) throw new Error('這一段還沒有改到檔');
    if (s.tester && opt.accept) throw new Error('驗收表開工後不能改。真的寫錯，就把哪一條、為什麼寫在 finish 的 reason');
    if (!s.tester && !opt.tester) throw new Error('要寫由誰測（tester），還有 site；開始時沒寫 accept 也要一起補');
    const written = s.accept.map((x) => (x.skip ? `${x.kind}｜不適用｜${x.skip}` : [x.kind, x.act, x.expect, x.basis].join('｜')));
    // 開工前寫好的不能換掉，只能補上缺的情況
    const extra = (opt.accept || []).filter((x) => !written.includes(String(x).trim()));
    const added = s.tester ? null : await this.planTest({ ...opt, accept: [...written, ...extra] }, { dir: s.dir, writers: [s.driver, s.navigator] });
    this.assertIdle();
    if (added) Object.assign(s, added);
    if (opt.logins) {
      this.logins = opt.logins;
      s.test.logins = Object.keys(opt.logins);
    }
    this.assertLogins();
    this.beginTest();
    this.resume();
  }

  /** 登入資料不寫進檔案，會議室重開後要再給一次 */
  assertLogins() {
    const lost = (this.state.test?.logins || []).filter((x) => !this.logins[x]);
    if (lost.length) throw new Error(`會議室重開過，登入資料沒有留著：${lost.join('、')}。用 test 帶 logins 再給一次`);
  }

  async answerHost() {
    const msg = await this.turn('navigator', '主持人就是 Driver，他有話問你，直接回答他。這次不用寫【過】或【下一步】。', (raw) => this.host.tag(raw));
    if (msg) this.state.phase = 'host';
  }

  /**
   * 主持人對範圍外的修改按了決定；全部決定完才接著做
   * @param {boolean} ok
   */
  onDecided(ok) {
    const s = this.state;
    if (!ok) s.refused = true;
    if (!s.asking || this.host.permissions.pendingChanges()) return;
    // 有一項沒改成，Driver 要自己想別的做法，不能直接拿去審查
    s.phase = s.refused || s.step.failed?.length ? 'drive' : 'review';
    if (s.refused) s.step.failed = [...(s.step.failed || []), '主持人沒有同意，或同意了但沒有改成，原因看上面的內容；換個做法，或說明為什麼一定要改'];
    Object.assign(s, { asking: false, refused: false, paused: '' });
    this.go();
  }

  /** 主持人在決議桌上定案後接著做 */
  onDesk() {
    if (this.active && this.state.waitDesk.length && !this.undecided().length) this.resume();
  }

  undecided() {
    return this.host.desk().filter((x) => this.state.waitDesk.includes(x.id) && !x.decision);
  }

  /** 在背景接著做，出錯就寫進會議 */
  go() {
    this.run().catch((e) => {
      if (this.active) this.state.paused = e.writeBlocked ? '存檔暫時被擋住，可能是防毒軟體或別的程式鎖住檔案，會議室沒有壞。過一下按「繼續」再試' : '發生錯誤，原因寫在對話最下面。按「繼續」再試一次';
      this.host.fail(e);
    });
  }

  resume() {
    Object.assign(this.state, { paused: '', waitDesk: [] });
    this.go();
  }

  /** 要主持人先處理的事還在，就不能接著做 */
  assertIdle() {
    if (!this.active) throw new Error('現在沒有在 Pair');
    if (this.host.isRunning()) throw new Error('AI 正在發言，先按停止');
  }

  assertNoRequest() {
    if (this.host.permissions.pendingChanges()) throw new Error('還有改檔的申請等你決定，先處理那個視窗');
  }

  continue() {
    this.assertIdle();
    this.assertNoRequest();
    const open = this.undecided();
    if (open.length) throw new Error(`先到決議桌決定「${open[0].question}」`);
    if (this.state.phase === 'test') this.assertLogins();
    this.resume();
  }

  /** 主持人自己改檔，改好了交給 Navigator 看 */
  async handOver() {
    this.assertIdle();
    if (this.state.phase !== 'host') throw new Error('現在不是輪到你改檔');
    if (!await this.diffNow()) throw new Error('還沒有看到任何檔案有改動。改好要先存檔；這一步不用改就按「跳過這一步」');
    this.assertIdle();
    this.state.phase = 'review';
    this.resume();
  }

  skip() {
    this.assertIdle();
    const { step } = this.state;
    if (!step) throw new Error('現在沒有進行中的步驟');
    this.dropRequests();
    this.host.say(`主持人跳過第 ${step.n} 步「${step.task.split('\n')[0]}」${step.names.length ? `，已經改的 ${step.names.join('、')} 會留著` : ''}`);
    this.closeStep('skip');
    this.state.phase = 'nav';
    this.resume();
  }

  dropRequests() {
    const { permissions } = this.host;
    permissions.pending = permissions.pending.filter((r) => !r.change);
    Object.assign(this.state, { asking: false, refused: false });
  }

  /** 還原得了的是最後一個由 AI 改過檔的步驟；主持人自己改的由他自己處理 */
  undoTarget() {
    const s = this.state;
    return [...s.steps, s.step].findLast((x) => x && Object.keys(x.files).length) || null;
  }

  undo() {
    this.assertIdle();
    const s = this.state;
    const target = this.undoTarget();
    if (!target) throw new Error('沒有可以還原的步驟');
    const files = this.files.restore(target);
    if (s.test) s.test.stamp = '';
    this.dropRequests();
    if (target !== s.step) s.steps.length = s.steps.indexOf(target);
    const { result, ...rest } = target;
    s.step = { ...rest, names: [], files: {}, memo: '', check: undefined, rejects: 0, misses: 0, tokens: 0, startTokens: this.host.tokensUsed(), failed: [], driver: s.driver, navigator: s.navigator };
    s.phase = this.workPhase();
    s.waitDesk = [];
    this.host.say(`主持人還原了第 ${target.n} 步，這些檔回到這一步之前的樣子：${files.join('、')}`);
    this.pause(`第 ${target.n} 步已還原。打字說要怎麼改，或按「繼續」重做、「跳過這一步」`);
  }

  /**
   * 主持人插話；停著的時候講話就是要他們接著做
   * @param {string} text
   */
  hostSays(text) {
    this.host.hostSay(text);
    const s = this.state;
    if (this.host.isRunning() || this.host.permissions.pendingChanges()) return;
    if (s.phase === 'agree') s.phase = 'scope';
    else if (s.phase === 'finished') s.phase = 'nav';
    else if (s.phase === 'host') s.phase = 'talk';
    this.resume();
  }

  /**
   * 由 AI 主持時，收尾前要有靜態檢查結果、旁邊的人也看過、意見都有結果；檢查和測試缺了要寫原因，不能默默跳過
   * @param {object} [opt]
   * @param {string} [opt.checked] 主持人自己跑的靜態檢查：用什麼查、幾支檔、結果
   * @param {string} [opt.reason] 缺了還是要結束的原因
   * @param {string[]} [opt.tested] 沒有頁面可以開時，主持人自己測的結果，一條一個字串「A1｜通過｜看到「實際的值」｜跑了什麼指令」
   * @param {string[]} [opt.replies] 主持人登記的意見結果，一條一個字串「O3｜不採納｜理由」
   * @param {string[]} [opt.later] 這一段不用看的人，一位一個字串「@名稱｜留到哪一段看」
   */
  assertReviewed({ checked = '', reason = '', tested, replies, later } = {}) {
    if (!this.active) return;
    const settled = this.readReplies(replies);
    const postponed = this.readLater(later);
    const open = this.openObjections().filter((o) => !settled.some((x) => x.id === o.id));
    if (open.length) throw new Error(`還不能結束 Pair。這些意見還沒有結果：\n${open.map((o) => `- ${o.id}（@${o.from} 對 @${o.to}）：${o.full}`).join('\n')}\n請被提意見的人回應，或在 replies 逐條登記「O編號｜採納或不採納｜理由」。這一項不能用 reason 跳過`);
    if (String(reason).trim()) return;
    const missing = this.missingReviews({ checked, tested, postponed });
    if (missing.length) throw new Error(`還不能結束 Pair。${missing.join('。')}。真的要跳過，就把原因寫在 reason，跳過了哪幾項會記進會議紀錄；沒測的還是會列成沒驗`);
  }

  /**
   * 收尾前還缺的檢查、測試和複查，一項一句
   * @param {{checked?: string, tested?: string[], postponed?: {name: string}[]}} opt
   * @returns {string[]}
   */
  missingReviews({ checked = '', tested, postponed = [] }) {
    const s = this.state;
    const steps = [...s.steps, s.step].filter(Boolean);
    if (!this.changedNames().length) return [];
    const untested = this.untestedNote(tested);
    if (!s.driver) return untested ? [untested] : [];
    const unchecked = [...new Set(steps.filter((x) => typeof x.check?.ok !== 'boolean').flatMap((x) => x.names).filter((x) => isCode(x) && fs.existsSync(path.join(s.dir, x))))];
    const before = new Map((s.spentBefore || []).map((x) => [x.name, x.tokens]));
    const silent = this.host.spentBy().filter((x) => !this.has(x.name) && !postponed.some((y) => y.name === x.name) && x.tokens <= (before.get(x.name) || 0)).map((x) => `@${x.name}`);
    return [
      untested,
      unchecked.length && !isRealCheck(String(checked)) ? `這些檔沒有靜態檢查的結果：${unchecked.join('、')}。跑完把「用什麼查、幾支檔、結果」寫在 checked；只查語法不算` : '',
      silent.length ? `${silent.join('、')} 這一段都沒有看過。用 send 只點名他們，請他們看這一段的改動；這一段不用看的，在 later 寫「@名稱｜留到哪一段看」` : '',
    ].filter(Boolean);
  }

  /** 這一段提出、到現在還沒有結果的意見 */
  openObjections() {
    const messages = this.host.messages();
    return computeKpi(messages.slice(messages.findIndex((m) => m.id === this.state.since) + 1)).unanswered;
  }

  /**
   * @param {string[]} [list]
   * @returns {{id: string, verdict: string, why: string}[]}
   */
  readReplies(list) {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new Error('replies 要寫成陣列，一條意見一個字串');
    const known = computeKpi(this.host.messages()).objections.map((o) => o.id);
    return list.map((line) => {
      const [id, verdict, ...rest] = String(line).split('｜').map((x) => x.trim());
      const why = rest.join('｜').replace(/\s+/g, ' ');
      if (!known.includes(id)) throw new Error(`replies 的「${line}」找不到這條意見，開頭要寫意見編號，例如 O3`);
      if (!['採納', '部分採納', '不採納'].includes(verdict)) throw new Error(`replies 的「${line}」第二格要寫「採納」「部分採納」或「不採納」`);
      if (why.replace(/[\s\p{P}]/gu, '').length < 4) throw new Error(`replies 的「${line}」要寫理由：採納寫改了什麼，不採納寫為什麼`);
      return { id, verdict, why };
    });
  }

  /**
   * @param {string[]} [list]
   * @returns {{name: string, when: string}[]}
   */
  readLater(list) {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new Error('later 要寫成陣列，一位一個字串');
    const beside = this.host.spentBy().map((x) => x.name).filter((x) => !this.has(x));
    return list.map((line) => {
      const [who, ...rest] = String(line).split('｜').map((x) => x.trim());
      const name = who.replace(/^@/, '');
      const when = rest.join('｜').replace(/\s+/g, ' ');
      if (!beside.includes(name)) throw new Error(`later 的「${line}」：@${name} 不是在旁邊看的人`);
      if (!when) throw new Error(`later 的「${line}」要寫留到哪一段看`);
      return { name, when };
    });
  }

  /**
   * 還有哪些沒測，沒有就回空字串；只看程式過了不算，改到頁面就要真的開過
   * @param {string[]} [tested]
   */
  untestedNote(tested) {
    const s = this.state;
    const given = pictureFiles(this.host.requirements());
    const looked = given.length && s.accept?.some((x) => x.kind === LOOK && x.skip) ? layoutFiles(s.dir, this.changedNames()) : [];
    if (looked.length) return `改到畫面了（${looked.join('、')}），但驗收表的「版面」寫不適用。使用者有給原稿：${given.join('、')}，另開一段把版面比過`;
    const pages = s.tester ? [] : pageFiles(s.dir, this.changedNames());
    if (pages.length) return `改到頁面了，但沒有人開頁面測：${pages.join('、')}。用 test 帶 tester、site${s.accept?.length ? '（原本沒寫的情況用 accept 補）' : '、accept'} 補測`;
    const open = this.testRows(tested).filter((x) => x.result !== 'pass');
    return open.length ? `驗收表還有 ${open.length} 條不是通過：${open.map((x) => `${x.id} ${RESULT_NAMES[x.result]}（${x.saw}）`).join('；')}。${s.tester ? '用 test 再測一次' : '自己測完，把每一條寫在 tested：「A1｜通過｜看到「實際的值」｜跑了什麼指令」'}` : '';
  }

  /**
   * 結束 Pair：收回改檔權限，兩位回到一般會議，已經改的檔都留著
   * @param {object} [opt]
   * @param {string} [opt.summary] 主持人寫的這一段摘要，下一段的兩位靠它接續
   * @param {string} [opt.checked] 主持人自己跑的靜態檢查結果
   * @param {string} [opt.reason] 沒有檢查、沒測完或沒請旁邊的人看的原因
   * @param {string[]} [opt.tested] 主持人自己測的結果
   * @param {string[]} [opt.replies] 主持人登記的意見結果
   * @param {string[]} [opt.later] 這一段不用看的人
   */
  finish({ summary = '', checked = '', reason = '', tested, replies, later } = {}) {
    this.assertIdle();
    const settled = this.readReplies(replies);
    const postponed = this.readLater(later);
    if (settled.length) this.host.say(`主持人登記意見的結果：\n${settled.map((x) => `【回應 ${x.id}：${x.verdict}】${x.why}`).join('\n')}`, { replies: true });
    const s = this.state;
    const steps = [...s.steps, ...(s.step ? [{ ...s.step, result: 'open' }] : [])];
    const names = [...new Set(steps.flatMap((x) => x.names))];
    const note = String(summary || '').trim().slice(0, SEGMENT_SUMMARY_LIMIT);
    const tests = names.length ? this.testRows(tested) : [];
    const skipped = String(reason).trim() ? this.missingReviews({ checked, tested, postponed }) : [];
    const people = this.people();
    this.holdLook();
    const from = this.host.messages().length;
    this.logins = {};
    this.files.clean();
    this.files = null;
    this.state = null;
    this.host.permissions.closeCode();
    this.host.say(`Pair 結束，改檔的權限收回了。做了 ${steps.length} 步，${names.length ? `改了 ${names.join('、')}。沒有 commit${tests.length ? '' : '，測試要你自己跑'}` : '沒有改檔'}${note ? `\n這一段的摘要：${note}` : ''}${checked ? `\n靜態檢查：${String(checked).trim()}` : ''}${tests.length ? `\n${resultText(tests, s.accept)}` : ''}${postponed.length ? `\n這一段還沒看的人：${postponed.map((x) => `@${x.name}，留到${x.when}`).join('；')}` : ''}${reason ? `\n跳過檢查、測試或複查的原因：${String(reason).trim()}` : ''}${skipped.length ? `\n因此沒做的：\n${skipped.map((x) => `- ${x}`).join('\n')}` : ''}`);
    if (steps.length) this.log.push({ goal: s.goal, dir: s.dir, summary: note, since: s.since, to: this.host.messages().at(-1).id, steps, tests, tester: s.tester || '', caught: s.test?.caught?.length || 0 });
    for (const p of people) this.host.leave(p, from);
  }

  toDraft() {
    return { state: this.state, log: this.log };
  }

  /**
   * 會議室當掉後接回同一步；做到一半的發言重做，還沒決定的改檔申請由 Driver 重提
   * @param {ReturnType<Pair['toDraft']>} [draft]
   */
  restore(draft) {
    if (!draft) return;
    this.log = draft.log;
    if (!draft.state) return;
    const s = draft.state;
    this.state = s;
    this.files = new StepDiff({ dir: s.dir, id: s.id, root: this.root });
    if (!['scope', 'agree'].includes(s.phase)) this.openCode();
    if (s.asking) Object.assign(s, { asking: false, refused: false });
    // 舊對話不知道剛才斷在哪裡，下次發言重新交代一次進度
    for (const p of this.people()) p.rules = '';
    if (!['agree', 'host', 'finished'].includes(s.phase)) s.paused = '會議室剛才重新打開。按「繼續」從這一步接著做';
  }
}

/**
 * 決議檔裡的 Pair 紀錄
 * @param {{goal: string, summary?: string, steps: object[]}[]} log
 */
function renderPair(log) {
  if (!log.length) return '';
  const ends = { pass: '通過', skip: '主持人跳過', open: '沒做完' };
  const who = (name) => (name ? `@${name}` : HOST_NAME);
  return ['## Pair：每一步改了什麼', ...log.map(({ goal, summary, steps, tests = [] }) => [
    `目標：${goal}`,
    ...(summary ? [`摘要：${summary}`] : []),
    ...steps.map((s) => [
      `${s.n}. ${s.task.replace(/\s+/g, ' ')}（${ends[s.result]}）`,
      `   - 改了：${s.names.join('、') || '沒有改檔'}`,
      `   - ${who(s.driver)} 改，${who(s.navigator)} 看`,
      s.reasons.length ? `   - 被退回 ${s.rejects} 次：${s.reasons.map((r) => r.replace(/\s+/g, ' ')).join('；')}` : '',
    ].filter(Boolean).join('\n')),
    ...(tests.length ? [`\n${resultText(tests)}`] : []),
  ].join('\n'))].join('\n\n');
}

module.exports = { Pair, renderPair };
