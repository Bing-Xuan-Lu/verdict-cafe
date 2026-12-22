const { wan } = require('../ai/usage');

const DEFAULT_LIMIT = 8;
const DEFAULT_ROUND_TOKENS = 1500000;
const DEFAULT_MEETING_TOKENS = 5000000;
const RAISE_LIMIT = '按「調高上限」';
const BLIND_RULE = '這一輪所有人同時作答，互相看不到答案，主持人之後才拿來比較。只寫你自己的方案、理由與風險；不要猜別人會怎麼答，不要 @ 任何人，除了你自己的流程檔，也不要用 <<<WRITE>>> 寫檔。';
const FIRST_ANSWER_RULE = '這是第一輪，先各自想，下一輪大家看過彼此的答案再一起排決議桌，所以這一輪先不要寫【待決】【提議】【主張】【另一種】和【意見】。';
const COMPARE_RULE = '剛才大家各自作答，現在你看得到別人的答案了。跟別人一樣的，只寫一行「共識：…」，不要重講；不一樣的才展開，用意見格式指出哪裡站不住腳。查得到答案的分歧就查完直接定，真的要主持人選的才排上決議桌，前面的人已經排過的不要再排一次。';
const ECHO_RE = /同意結案|可以結案|請主持人結案|主持人決定|主持人結案|結案|沒有異議|無異議|沒有補充|無補充|沒有其他意見|無其他意見|沒有意見|同意|贊成|沒問題|附議|\+1|收到|了解|好的|謝謝|我這邊|我也|也是|以上/g;

/**
 * 判斷一則發言是不是只有附和、請結案，拿掉這些字眼後幾乎沒有實質內容
 * @param {string} text
 */
function isEchoOnly(text) {
  const body = String(text || '').replace(/@[\w一-鿿-]+/g, '');
  const rest = body.replace(ECHO_RE, '');
  if (rest === body) return false;
  return rest.replace(/[\s\p{P}\p{S}]/gu, '').replace(/[的了吧啊喔哦嗯呢請等就可以先]/g, '').length <= 4;
}

const ITEM_RE = /【(待決|提議|主張|意見|回應|改立場)/;
const FILE_RE = /[\w\u4e00-\u9fff-]+\.[a-z][a-z0-9]{0,5}(?::\d+|\b)/i;
const REQUEST_RE = /（(已寫入|申請寫入|申請讀取) /;

/**
 * 一則發言有沒有讓討論往前走：提出或回應了一件事、附了檔案依據、寫了檔或申請權限
 * @param {string} text
 */
function hasProgress(text) {
  const s = String(text || '');
  return ITEM_RE.test(s) || FILE_RE.test(s) || REQUEST_RE.test(s);
}

/**
 * 上限的設定值：0 是主持人刻意不限，沒給或給錯就用 fallback
 * @param {unknown} value
 * @param {number} fallback
 */
function tokenLimit(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * @typedef {object} RunnerHost 排程需要會議提供的事
 * @property {(p: object) => boolean} isPresent
 * @property {(p: object, turn: {length: string, calledBy?: string|null, note?: string, until?: number}) => Promise<string|null>} speak 回傳回答，失敗回 null
 * @property {(text: string, exceptName: string) => object[]} mentionsIn
 * @property {() => number} messageCount
 * @property {() => boolean} hasSpoken 這場有沒有 AI 發過言
 * @property {() => number} tokensUsed 整場到目前為止的用量，重複讀只算一成
 * @property {(text: string, extra?: object) => void} say
 * @property {(e: Error) => void} fail
 * @property {() => void} emit
 */

/**
 * 排誰先講、何時停；不知道提示詞怎麼組、也不知道是哪一家 AI
 */
class Runner {
  /**
   * @param {RunnerHost} host
   */
  constructor(host) {
    this.host = host;
    this.running = false;
    this.stopRequested = false;
    this.blindUntil = null;
    this.followUps = [];
    this.lastOpts = { mode: 'direct', length: 'normal', maxTurns: DEFAULT_LIMIT, lite: false };
    this.resetLimits();
  }

  resetLimits() {
    this.limits = { roundTokens: DEFAULT_ROUND_TOKENS, meetingTokens: DEFAULT_MEETING_TOKENS };
  }

  /**
   * 上限跟著會議走，網頁與 AI 主持改的是同一份；沒給的那一項維持原樣
   * @param {{roundTokens?: number, meetingTokens?: number}} limits
   */
  setLimits({ roundTokens, meetingTokens }) {
    this.limits = {
      roundTokens: tokenLimit(roundTokens, this.limits.roundTokens),
      meetingTokens: tokenLimit(meetingTokens, this.limits.meetingTokens),
    };
  }

  reset() {
    this.followUps = [];
    this.blindUntil = null;
  }

  /**
   * 同一時間只跑一件事，不管結果如何都把進行中的狀態收回來
   * @param {() => Promise<any>} job
   */
  async exclusive(job) {
    if (this.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    this.running = true;
    this.stopRequested = false;
    try {
      return await job();
    } finally {
      this.running = false;
      this.stopRequested = false;
      this.host.emit();
    }
  }

  /**
   * 主持人問一次，叫這些人各答 rounds 輪
   * @param {object[]} people
   * @param {{mode: string, length: string, maxTurns: number, rounds?: number, roundTokens?: number, meetingTokens?: number, lite?: boolean}} opt
   */
  async ask(people, { mode, length, maxTurns, rounds, roundTokens, meetingTokens, lite }) {
    this.setLimits({ roundTokens, meetingTokens });
    this.lastOpts = { mode, length, maxTurns, lite: Boolean(lite) };
    this.blindUntil = null;
    if (mode === 'blind') return this.runBlind(people, this.lastOpts);
    if (mode === 'relay' && !lite && people.length > 1 && !this.host.hasSpoken()) return this.runFirstTalk(people, this.lastOpts);
    const queue = [];
    for (let r = 0; r < Math.max(1, rounds || 1); r++) {
      for (const p of people) queue.push({ p, calledBy: null });
    }
    return this.runQueue(queue, this.lastOpts);
  }

  /**
   * 權限批准後讓那位與會者接著做；會議正在跑就排到隊伍最前面，沒在跑就單獨叫他一次
   * @param {object} p
   * @param {string} note
   */
  followUp(p, note) {
    const item = { p, calledBy: null, note };
    if (this.running) {
      this.followUps.push(item);
      return;
    }
    this.runQueue([item], this.lastOpts).catch((e) => this.host.fail(e));
  }

  /**
   * 用量到上限了沒；到了就回傳要告訴主持人的話。只在兩則發言之間檢查，不打斷講到一半的，免得白花額度
   * @param {number} before 這一輪開始前整場已經用掉的 token
   */
  overBudget(before) {
    const { roundTokens, meetingTokens } = this.limits;
    const total = this.host.tokensUsed();
    if (meetingTokens && total >= meetingTokens) return `整場用了 ${wan(total)} token，已到整場用量上限 ${wan(meetingTokens)}`;
    if (roundTokens && total - before >= roundTokens) return `這次發問用了 ${wan(total - before)} token，已到這次用量上限 ${wan(roundTokens)}`;
    return '';
  }

  /**
   * 同時叫與會者發言，每位都只看到發問為止的內容，彼此的答案下一輪才看得到
   * @param {object[]} people
   * @param {{length: string, maxTurns: number, lite: boolean}} opt
   */
  runBlind(people, opt) {
    return this.exclusive(() => this.blindRound(people, opt));
  }

  /**
   * 這場第一次互相討論：先各自作答，再看過彼此的答案只談不同的地方，免得後面的人跟著第一個人走
   * @param {object[]} people
   * @param {{mode: string, length: string, maxTurns: number, lite: boolean}} opt
   */
  runFirstTalk(people, opt) {
    return this.exclusive(async () => {
      const before = this.host.tokensUsed();
      const { spoken, halted } = await this.blindRound(people, opt, FIRST_ANSWER_RULE);
      this.blindUntil = null;
      if (halted) return;
      await this.queueRound(people.map((p) => ({ p, calledBy: null, note: COMPARE_RULE })), opt, { before, spoken });
    });
  }

  /**
   * @param {object[]} people
   * @param {{length: string, maxTurns: number, lite: boolean}} opt
   * @param {string} [extraRule]
   * @returns {Promise<{spoken: number, halted: boolean}>} halted 是被停止或用量到了，不該再接下一輪
   */
  async blindRound(people, { length, maxTurns, lite }, extraRule = '') {
    const limit = Math.max(1, maxTurns || DEFAULT_LIMIT);
    const until = this.host.messageCount();
    this.blindUntil = until;
    let spoken = 0;
    let halted = false;
    try {
      const before = this.host.tokensUsed();
      const full = this.overBudget(before);
      // 同時作答一開口就是全部的人，沒有「先答一位再停」的機會，要在開始前擋
      if (full) {
        this.host.say(`${full}，這一輪沒有開始。要繼續，請${RAISE_LIMIT}再問一次，或改用其他模式點名一位`, { overLimit: true });
        return { spoken, halted: true };
      }
      const skipped = people.slice(limit);
      if (skipped.length) this.host.say(`已達本次發言上限 ${limit} 次，這一輪沒有叫到：${skipped.map((p) => '@' + p.name).join('、')}`);
      let wave = people.slice(0, limit).map((p) => ({ p }));
      while (wave.length && !this.stopRequested) {
        await Promise.all(wave.map(({ p, note }) =>
          this.host.speak(p, { length, lite, note: [note, BLIND_RULE, extraRule].filter(Boolean).join('\n'), until })));
        spoken += wave.length;
        wave = this.followUps.splice(0, Math.max(0, limit - spoken)).filter(({ p }) => this.host.isPresent(p));
        const reached = wave.length ? this.overBudget(before) : '';
        if (reached) {
          this.pauseFor(reached, wave);
          halted = true;
          break;
        }
      }
      if (this.stopRequested) {
        this.host.say('主持人停止了這一輪');
        halted = true;
      }
      return { spoken, halted };
    } finally {
      this.followUps = [];
    }
  }

  /**
   * @param {string} reason
   * @param {{p: {name: string}}[]} waiting 還沒輪到的人
   */
  pauseFor(reason, waiting) {
    const names = [...new Set(waiting.map((q) => '@' + q.p.name))].join('、');
    this.host.say(`${reason}，先自動暫停。還沒輪到的：${names}。要繼續，請${RAISE_LIMIT}，再點名還沒輪到的人發問`, { overLimit: true });
  }

  /**
   * 依序叫與會者發言；權限批准後的接續發言會插到最前面
   * @param {{p: object, calledBy: string|null, note?: string}[]} queue
   * @param {{mode: string, length: string, maxTurns: number, lite: boolean}} opt
   */
  runQueue(queue, opt) {
    return this.exclusive(() => this.queueRound(queue, opt));
  }

  /**
   * @param {{p: object, calledBy: string|null, note?: string}[]} queue
   * @param {{mode: string, length: string, maxTurns: number, lite: boolean}} opt
   * @param {{before?: number, spoken?: number}} [already] 同一次發問裡前一段用掉的量與則數
   */
  async queueRound(queue, { mode, length, maxTurns, lite }, { before = this.host.tokensUsed(), spoken = 0 } = {}) {
    const limit = Math.max(1, maxTurns || DEFAULT_LIMIT);
    let echoStreak = 0;
    let idleStreak = 0;
    const mutedCalls = new Set();
    for (;;) {
      if (this.followUps.length) queue.unshift(...this.followUps.splice(0));
      if (!queue.length || this.stopRequested) break;
      if (spoken >= limit) {
        this.host.say(`已達本次發言上限 ${limit} 次，自動轉問暫停。還沒輪到的：${[...new Set(queue.map((q) => '@' + q.p.name))].join('、')}`);
        break;
      }
      const reached = spoken ? this.overBudget(before) : '';
      if (reached) {
        this.pauseFor(reached, queue);
        break;
      }
      const { p, calledBy, note } = queue.shift();
      if (!this.host.isPresent(p)) continue;
      const until = note && this.blindUntil != null ? this.blindUntil : undefined;
      const answer = await this.host.speak(p, { length, lite, calledBy, note: until ? `${note}\n${BLIND_RULE}` : note, until });
      spoken += 1;
      const echo = answer && isEchoOnly(answer);
      echoStreak = echo ? echoStreak + 1 : 0;
      if (echoStreak >= 2) {
        this.host.say('連續兩則發言都只是附和或請結案，沒有新內容，這輪先停。要結案請按「結束會議並寫入決議」；還有沒定的事就直接點名問');
        break;
      }
      // 主持人親自點名的每一位都要答得到，只有 AI 互相轉問出來的發言才算空轉
      idleStreak = calledBy && answer && !hasProgress(answer) ? idleStreak + 1 : 0;
      if (idleStreak >= 2) {
        this.host.say('連續兩則轉問都沒有新主張、新意見或檔案依據，先自動暫停，免得空轉燒額度。要繼續請直接點名問');
        break;
      }
      if (answer && !echo && mode === 'relay') {
        for (const t of this.host.mentionsIn(answer, p.name)) {
          if (t.muted) {
            if (!mutedCalls.has(t)) this.host.say(`@${p.name} 點名 @${t.name}，但 @${t.name} 正在旁聽，沒有轉問。要他回答，請你在訊息裡 @${t.name}`);
            mutedCalls.add(t);
            continue;
          }
          if (!queue.some((q) => q.p === t)) queue.push({ p: t, calledBy: p.name });
        }
      }
    }
    if (this.stopRequested) this.host.say('主持人停止了這一輪');
  }
}

module.exports = { Runner, isEchoOnly, hasProgress, BLIND_RULE };
