const DEFAULT_LIMIT = 8;
const BLIND_RULE = '這一輪所有人同時作答，互相看不到答案，主持人之後才拿來比較。只寫你自己的方案、理由與風險；不要猜別人會怎麼答，不要 @ 任何人，也不要用 <<<WRITE>>> 寫檔。';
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

/**
 * @typedef {object} RunnerHost 排程需要會議提供的事
 * @property {(p: object) => boolean} isPresent
 * @property {(p: object, turn: {length: string, calledBy?: string|null, note?: string, until?: number}) => Promise<string|null>} speak 回傳回答，失敗回 null
 * @property {(text: string, exceptName: string) => object[]} mentionsIn
 * @property {() => number} messageCount
 * @property {(text: string) => void} say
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
    this.lastOpts = { mode: 'direct', length: 'normal', maxTurns: DEFAULT_LIMIT };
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
   * @param {{mode: string, length: string, maxTurns: number, rounds?: number}} opt
   */
  async ask(people, { mode, length, maxTurns, rounds }) {
    this.lastOpts = { mode, length, maxTurns };
    this.blindUntil = null;
    if (mode === 'blind') return this.runBlind(people, this.lastOpts);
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
   * 同時叫與會者發言，每位都只看到發問為止的內容，彼此的答案下一輪才看得到
   * @param {object[]} people
   * @param {{length: string, maxTurns: number}} opt
   */
  runBlind(people, { length, maxTurns }) {
    const limit = Math.max(1, maxTurns || DEFAULT_LIMIT);
    const until = this.host.messageCount();
    return this.exclusive(async () => {
      this.blindUntil = until;
      try {
        const skipped = people.slice(limit);
        if (skipped.length) this.host.say(`已達本次發言上限 ${limit} 次，這一輪沒有叫到：${skipped.map((p) => '@' + p.name).join('、')}`);
        let wave = people.slice(0, limit).map((p) => ({ p }));
        let spoken = 0;
        while (wave.length && !this.stopRequested) {
          await Promise.all(wave.map(({ p, note }) =>
            this.host.speak(p, { length, note: [note, BLIND_RULE].filter(Boolean).join('\n'), until })));
          spoken += wave.length;
          wave = this.followUps.splice(0, Math.max(0, limit - spoken)).filter(({ p }) => this.host.isPresent(p));
        }
        if (this.stopRequested) this.host.say('主持人停止了這一輪');
      } finally {
        this.followUps = [];
      }
    });
  }

  /**
   * 依序叫與會者發言；權限批准後的接續發言會插到最前面
   * @param {{p: object, calledBy: string|null, note?: string}[]} queue
   * @param {{mode: string, length: string, maxTurns: number}} opt
   */
  runQueue(queue, { mode, length, maxTurns }) {
    const limit = Math.max(1, maxTurns || DEFAULT_LIMIT);
    return this.exclusive(async () => {
      let spoken = 0;
      let echoStreak = 0;
      for (;;) {
        if (this.followUps.length) queue.unshift(...this.followUps.splice(0));
        if (!queue.length || this.stopRequested) break;
        if (spoken >= limit) {
          this.host.say(`已達本次發言上限 ${limit} 次，自動轉問暫停。還沒輪到的：${[...new Set(queue.map((q) => '@' + q.p.name))].join('、')}`);
          break;
        }
        const { p, calledBy, note } = queue.shift();
        if (!this.host.isPresent(p)) continue;
        const until = note && this.blindUntil != null ? this.blindUntil : undefined;
        const answer = await this.host.speak(p, { length, calledBy, note: until ? `${note}\n${BLIND_RULE}` : note, until });
        spoken += 1;
        const echo = answer && isEchoOnly(answer);
        echoStreak = echo ? echoStreak + 1 : 0;
        if (echoStreak >= 2) {
          this.host.say('連續兩則發言都只是附和或請結案，沒有新內容，這輪先停。要結案請按「結束會議並寫入決議」；還有沒定的事就直接點名問');
          break;
        }
        if (answer && !echo && mode === 'relay') {
          for (const t of this.host.mentionsIn(answer, p.name)) {
            if (!queue.some((q) => q.p === t)) queue.push({ p: t, calledBy: p.name });
          }
        }
      }
      if (this.stopRequested) this.host.say('主持人停止了這一輪');
    });
  }
}

module.exports = { Runner, isEchoOnly, BLIND_RULE };
