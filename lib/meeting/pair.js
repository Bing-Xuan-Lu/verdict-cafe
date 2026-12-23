const crypto = require('crypto');
const { StepDiff } = require('../infra/step-diff');
const { projectFile, splitPaths } = require('../infra/code-edits');
const { contextWarnAt, wan } = require('../ai/usage');
const { pairPrompt, readNavigator, readPlan, readScope, RETRY_NOTE, VERDICT_NOTE } = require('./pair-prompt');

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
const HOST_NAME = '主持人';

/** 給網頁看的一步，不含還原用的資料 */
const briefStep = ({ n, name, task, done, memo, names, rejects, result, driver, navigator, from, to }) => ({ n, name, task, done, memo, names, rejects, result, driver, navigator, from, to });

/**
 * @typedef {object} PairHost Pair 需要會議提供的事
 * @property {(job: () => Promise<any>) => Promise<any>} exclusive
 * @property {() => boolean} isRunning
 * @property {() => boolean} isStopped
 * @property {(before: number) => string} overBudget
 * @property {() => number} tokensUsed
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
    this.host.permissions.closeCode();
  }

  get active() {
    return Boolean(this.state);
  }

  /**
   * @param {string} name
   */
  has(name) {
    return this.active && [this.state.driver, this.state.navigator].includes(name);
  }

  /** 給網頁看的狀態，不含還原用的資料 */
  view() {
    const s = this.state;
    if (!s) return null;
    const { goal, dir, driver, navigator, swap, scope, proposal, plan = [], since, phase, paused } = s;
    return {
      goal, dir, driver, navigator, swap, scope, proposal, plan, since, phase, paused,
      step: s.step && briefStep(s.step), steps: s.steps.map(briefStep), undo: this.undoTarget()?.n || 0,
    };
  }

  /** 已經結束的每一段；since、to 是這一段在對話裡的頭尾 */
  segments() {
    return this.log.map(({ goal, summary = '', since, to, steps }) => ({ goal, summary, since, to, steps: steps.map(briefStep) }));
  }

  /** 同一份紀錄的精簡版：主持的 AI 會反覆讀，所以只有最近幾段帶摘要，段數再多也不會一直變長 */
  segmentsBrief() {
    const recent = this.log.length - RECENT_SEGMENTS;
    return this.log.map(({ goal, summary = '', steps }, i) => ({ goal: goal.split('\n')[0].slice(0, 80), summary: i >= recent ? summary : '', steps: steps.length, files: [...new Set(steps.flatMap((x) => x.names))] }));
  }

  /**
   * @param {object} opt
   * @param {string} opt.goal
   * @param {string} [opt.driver] 空的代表主持人自己改檔
   * @param {string} opt.navigator
   * @param {boolean} [opt.swap] 每 3 步互換角色
   * @param {number} [opt.stepTokens] 一步最多用幾個 token，超過就暫停；0 是不限
   * @param {boolean} [opt.unattended] 主持人不在，要兩位自己收斂
   */
  async start({ goal, driver = '', navigator, swap = false, stepTokens = 0, unattended = false }) {
    if (this.active) throw new Error('已經在 Pair 了，先按「結束 Pair」');
    if (this.host.isRunning()) throw new Error('會議還在進行，等目前的發言結束或按停止');
    const text = String(goal || '').trim();
    if (!text) throw new Error('請寫這次要做什麼');
    const nav = this.host.participant(navigator);
    const drv = driver ? this.host.participant(driver) : null;
    if (drv === nav) throw new Error('Driver 和 Navigator 要選不同人');
    if (drv && drv.dir.toLowerCase() !== nav.dir.toLowerCase()) throw new Error('兩位要在同一個專案資料夾才能 Pair。請把另一家 AI 也拉進同一個專案');
    const id = crypto.randomUUID();
    const files = new StepDiff({ dir: nav.dir, id, root: this.root });
    await files.assertReady();
    if (this.active || this.host.isRunning()) throw new Error('會議剛剛開始了別的事，請再按一次');
    this.files = files;
    this.state = {
      id, goal: text, dir: nav.dir, driver: drv?.name || '', navigator: nav.name, swap: Boolean(swap && drv), stepTokens: Math.max(0, Number(stepTokens) || 0), unattended: unattended === true,
      scope: [], proposal: [], plan: [], idle: 0, earlier: this.log.filter((x) => x.dir === nav.dir), phase: 'scope', paused: '', since: null, step: null, steps: [], dropped: [], sinceSwap: 0, waitDesk: [],
    };
    this.host.say(`開始 Pair：${drv ? `@${drv.name}` : HOST_NAME} 改檔（Driver），@${nav.name} 說下一步、看改得對不對（Navigator）。目標：${text}`);
    const messages = this.host.messages();
    this.state.since = messages.at(-1).id;
    for (const p of this.people()) this.host.renew(p, messages.length);
  }

  /** Pair 的 AI；主持人自己改檔時只有 Navigator */
  people() {
    return [this.state.driver, this.state.navigator].filter(Boolean).map((name) => this.host.participant(name));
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
    const turns = { scope: () => this.askScope(), nav: () => this.askNext(), drive: () => this.askDriver(), review: () => this.askReview(), talk: () => this.answerHost() };
    return this.host.exclusive(async () => {
      const before = this.host.tokensUsed();
      const from = this.state.steps.length;
      let spoken = 0;
      while (!this.state.paused && turns[this.state.phase]) {
        const full = spoken ? this.host.overBudget(before) : '';
        if (full) this.pause(`${full}。按「繼續」會再給一份同樣的額度，接著做`, { overLimit: true });
        else if (this.state.steps.length - from >= STEPS_PER_RUN) this.pause(this.state.unattended
          ? `這一段做滿 ${STEPS_PER_RUN} 步了，該收尾：先跑測試，過了就寫摘要結束這一段，剩下的另開一段`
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
    if (!step || !stepTokens || paused || phase === 'finished') return;
    const now = this.host.tokensUsed();
    const used = now - step.startTokens;
    if (!(used > stepTokens)) return;
    step.startTokens = now;
    this.pause(`第 ${step.n} 步用了 ${wan(used)} token，超過單一步上限 ${wan(stepTokens)}。按「繼續」會再給一份同樣的額度，接著做`);
  }

  /**
   * 叫一位發言；沒有回答就提醒一次再問，還是不行就暫停
   * @param {'driver'|'navigator'} role
   * @param {string} ask
   * @param {(text: string) => string} read 處理回答，回傳要顯示的文字
   * @param {string} [diff]
   * @returns {Promise<object|null>} 那則發言；沒有成功回 null
   */
  async turn(role, ask, read, diff) {
    const p = this.host.participant(this.state[role]);
    const rules = `pair-${role}`;
    const messages = this.host.messages();
    const seenAt = messages.length;
    const prompt = pairPrompt({
      role, p, state: this.state, messages, ask, diff, opening: p.rules !== rules,
      provider: this.host.provider(p), requirements: this.host.requirements(), reports: this.host.reports(),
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
    const ask = '先不要給下一步。搜尋專案，列出達成目標要改或新增哪些檔案，主持人同意後才會開始。每個一行：「【會改】相對路徑｜為什麼要改它」，一行只寫一個檔，資料夾寫完整。只列真的需要的，說明文件和測試要跟著改的也列。最後單獨一行照順序寫打算分成哪幾步：「【後面還有】短名字｜短名字」，每個 10 個字以內，用白話，例如「搬出機台」。';
    let text = '';
    const msg = await this.turn('navigator', ask, (raw) => { text = raw; return this.host.tag(raw); });
    if (!msg) return;
    const seen = new Set();
    s.proposal = readScope(text).flatMap(({ path: line, why }) => this.pathsOf(line).flatMap((path) => {
      try {
        const rel = projectFile(path, s.dir);
        if (!rel || seen.has(rel)) return [];
        seen.add(rel);
        return [{ path: rel, why }];
      } catch {
        return [];
      }
    }));
    s.plan = readPlan(text) || [];
    s.phase = 'agree';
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
    await this.navigate(`請給第 ${n} 步，照格式寫【下一步】、【做完的樣子】、【步驟名】和【後面還有】；目標已經達成就寫【全部做完】。`);
  }

  async askReview() {
    const { step } = this.state;
    const diff = await this.diffNow();
    const ask = diff ? '請審查這一步，第一行寫【過】或【要改】。' : 'Driver 這一步沒有改檔，看他說的原因。這一步真的不用做，就寫【過】並重新給【下一步】；該改還是要改就寫【要改】。他如果是在等主持人同意改範圍外的檔，也寫【要改】，叫他直接照格式寫出來，會議室會自己去問。';
    await this.navigate(ask, diff, step);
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
      const msg = await this.turn('navigator', again ? VERDICT_NOTE : ask, (raw) => this.host.tag(raw), again ? '' : diff);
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
    if (said.finished) {
      s.phase = 'finished';
      this.host.say(`@${s.navigator} 說目標達成了。測試要你自己跑；還有要改的直接打字，沒問題就按「結束 Pair」`);
    } else if (said.next) {
      await this.openStep(said, empty ? step.from : undefined);
    } else {
      s.phase = 'nav';
    }
    if (s.idle >= IDLE_LIMIT && s.phase !== 'finished') {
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
    const full = this.people().filter((p) => p.lastContext >= Math.min(RENEW_AT, contextWarnAt(p) ?? Infinity));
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
    this.dropRequests();
    if (target !== s.step) s.steps.length = s.steps.indexOf(target);
    const { result, ...rest } = target;
    s.step = { ...rest, names: [], files: {}, memo: '', rejects: 0, misses: 0, tokens: 0, startTokens: this.host.tokensUsed(), failed: [], driver: s.driver, navigator: s.navigator };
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
   * 結束 Pair：收回改檔權限，兩位回到一般會議，已經改的檔都留著
   * @param {object} [opt]
   * @param {string} [opt.summary] 主持人寫的這一段摘要，下一段的兩位靠它接續
   */
  finish({ summary = '' } = {}) {
    this.assertIdle();
    const s = this.state;
    const steps = [...s.steps, ...(s.step ? [{ ...s.step, result: 'open' }] : [])];
    const names = [...new Set(steps.flatMap((x) => x.names))];
    const note = String(summary || '').trim().slice(0, SEGMENT_SUMMARY_LIMIT);
    const people = this.people();
    const from = this.host.messages().length;
    this.files.clean();
    this.files = null;
    this.state = null;
    this.host.permissions.closeCode();
    this.host.say(`Pair 結束，改檔的權限收回了。做了 ${steps.length} 步，${names.length ? `改了 ${names.join('、')}。沒有 commit，測試要你自己跑` : '沒有改檔'}${note ? `\n這一段的摘要：${note}` : ''}`);
    if (steps.length) this.log.push({ goal: s.goal, dir: s.dir, summary: note, since: s.since, to: this.host.messages().at(-1).id, steps });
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
  return ['## Pair：每一步改了什麼', ...log.map(({ goal, summary, steps }) => [
    `目標：${goal}`,
    ...(summary ? [`摘要：${summary}`] : []),
    ...steps.map((s) => [
      `${s.n}. ${s.task.replace(/\s+/g, ' ')}（${ends[s.result]}）`,
      `   - 改了：${s.names.join('、') || '沒有改檔'}`,
      `   - ${who(s.driver)} 改，${who(s.navigator)} 看`,
      s.reasons.length ? `   - 被退回 ${s.rejects} 次：${s.reasons.map((r) => r.replace(/\s+/g, ' ')).join('；')}` : '',
    ].filter(Boolean).join('\n')),
  ].join('\n'))].join('\n\n');
}

module.exports = { Pair, renderPair };
