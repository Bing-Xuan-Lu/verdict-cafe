const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { providers: defaultProviders } = require('../providers');
const slotsLib = require('../infra/slots');
const rooms = require('../infra/rooms');
const usageLib = require('../ai/usage');
const kpi = require('./kpi');
const deskLib = require('./desk');
const minutes = require('./minutes');
const { buildTurnPrompt, closingNote } = require('./prompt');
const { Permissions, projectOutputDir } = require('./permissions');
const { Runner } = require('./runner');
const { AiSessions } = require('./ai-sessions');
const { DATA_DIR } = require('../infra/paths');
const { Records } = require('../infra/records');
const { collectMatch, scoreStats, difficultyOf, sessionPr, normalizeScoring } = require('./scoring');

const { HOST } = minutes;
const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');
const CONTEXT_WARN_RATIO = Number(process.env.MEET_CONTEXT_WARN_RATIO) || 0.6;
const FALLBACK_CONTEXT_WINDOW = 200000;

/**
 * 與會者現在在做什麼，以及最近一次發言帶進去的上下文、模型視窗與警告門檻（還沒發言過上下文三欄都是 null）
 * @param {{lastContext?: number|null, contextWindow?: number|null}} p
 */
function liveOf(p) {
  return {
    activity: p.activity || '',
    activitySince: p.activitySince || 0,
    activeMs: p.activeMs || 0,
    activeSince: p.activeSince || 0,
    lastContext: p.lastContext ?? null,
    contextWindow: p.contextWindow ?? null,
    contextWarnAt: p.lastContext == null ? null : Math.round((p.contextWindow || FALLBACK_CONTEXT_WINDOW) * CONTEXT_WARN_RATIO),
    handoff: Boolean(p.handoff),
    muted: Boolean(p.muted),
  };
}

/**
 * 專案資料夾是不是 Codex 聊天用的暫存資料夾，不是真正的專案
 * @param {string} dir
 */
function isCodexScratch(dir) {
  return /[\\/]Documents[\\/]Codex[\\/]/i.test(String(dir));
}

/**
 * 一場會議：保管議題、與會者與發言，把權限、排程、呼叫 AI、組提示詞交給各自的模組
 */
class Meeting {
  /**
   * @param {(state: object) => void} onChange
   * @param {object} [deps] 測試時可以換掉的外部依賴
   * @param {{get: Function, has: Function}} [deps.providers]
   * @param {{withSlot: Function, MAX_SPEAKING: number}} [deps.slots]
   * @param {{addHistory: Function, saveReplay: Function}} [deps.history]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.meetingsDir]
   * @param {() => string[]} [deps.baseDirs]
   * @param {{saveMatch: Function, readScoring: Function}} [deps.records]
   */
  constructor(onChange, { providers = defaultProviders, slots = slotsLib, history = rooms, fs = nodeFs, meetingsDir = MEETINGS_DIR, baseDirs, records = new Records({ fs }) } = {}) {
    this.onChange = onChange;
    this.providers = providers;
    this.slots = slots;
    this.history = history;
    this.fs = fs;
    this.meetingsDir = meetingsDir;
    this.records = records;
    this.topic = '';
    this.participants = [];
    this.departed = [];
    this.messages = [];
    this.requirements = [];
    this.reports = [];
    this.concluded = false;
    this.closing = false;
    this.status = '';
    this.usage = usageLib.normalize({});
    this.ai = new AiSessions({ providers, slots });
    this.permissions = new Permissions({
      meetingsDir, fs, baseDirs,
      say: (text) => this.say(text),
      onWritten: (p, file) => this.reports.push({ name: p.name, file }),
    });
    this.runner = new Runner({
      isPresent: (p) => this.participants.includes(p),
      speak: (p, turn) => this.speak(p, turn),
      mentionsIn: (text, exceptName) => this.mentionsIn(text, exceptName),
      messageCount: () => this.messages.length,
      tokensUsed: () => this.usage.context + this.usage.output,
      say: (text) => this.say(text),
      fail: (e) => this.reportError(e),
      emit: () => this.emit(),
    });
  }

  isRunning() {
    return this.runner.running;
  }

  /** 這一輪還在講、也沒有申請在等主持人，才需要繼續等 */
  isWaitingForAi() {
    return this.isRunning() && !this.permissions.hasPending();
  }

  /** 關掉會議室會不會丟掉東西 */
  hasContent() {
    return Boolean(this.isRunning() || this.messages.length || this.participants.length);
  }

  /**
   * 現在能不能叫 AI 發言；不能就丟出原因
   * @param {string} [text] 要問的話；沒點名又全部都在旁聽，就沒有人會回答
   */
  assertCanAsk(text = '') {
    if (this.isRunning()) throw new Error('會議還在進行，等目前的發言結束或按停止');
    if (!this.participants.length) throw new Error('還沒有與會者，先從左邊加入專案');
    if (!this.targetsOf(text).length) throw new Error('在場的 AI 都在旁聽。請在訊息裡 @ 其中一位，或取消旁聽');
  }

  /**
   * 這句話要給誰回答：有點名就只問被點名的，旁聽的也算；沒點名就問全部沒在旁聽的人
   * @param {string} text
   */
  targetsOf(text) {
    const named = this.mentionsIn(String(text || ''));
    return named.length ? named : this.participants.filter((p) => !p.muted);
  }

  /** 現在能不能結束會議；不能就丟出原因 */
  assertCanEnd() {
    if (this.isRunning()) throw new Error('會議還在進行，先按停止');
    if (!this.participants.length) throw new Error('沒有與會者');
  }

  /** 會議自己產生的暫時對話，不該出現在專案清單 */
  hiddenSessionIds() {
    return this.ai.ids();
  }

  snapshot() {
    return {
      topic: this.topic,
      running: this.isRunning(),
      status: this.status,
      participants: this.participants.map((p) => ({
        id: p.id, name: p.name, dir: p.dir, engine: p.engine, sourceSession: null,
        model: p.model, modelLabel: p.modelLabel, sourceEngine: p.sourceEngine, mcp: p.mcp,
        sourceTitle: p.sourceTitle, busy: p.busy, busySince: p.busySince || 0, queued: Boolean(p.queued), turns: p.turns, usage: p.usage, role: p.role,
        ...liveOf(p),
      })),
      requirements: this.requirements.map((r) => ({ path: r.path, size: r.text.length })),
      messages: this.messages,
      desk: deskLib.computeDesk(this.messages),
      usage: this.usage,
      ...this.permissions.snapshot(),
    };
  }

  /**
   * 給會議室清單與守望看的精簡狀態，不含整場對話
   */
  summary() {
    const clip = (text) => (text.length > 240 ? text.slice(0, 240) + '…' : text);
    const spoken = this.messages.filter((m) => m.kind === 'host' || m.kind === 'ai');
    const question = spoken.findLast((m) => m.kind === 'host');
    return {
      topic: this.topic, running: this.isRunning(), status: this.status, concluded: this.concluded,
      participants: this.participants.map((p) => ({
        name: p.name, engine: this.labelOf(p), model: p.modelLabel, role: p.role, dir: p.dir, turns: p.turns,
        state: p.queued ? 'queued' : p.busy ? 'speaking' : 'idle',
        ...liveOf(p),
      })),
      requirements: this.requirements.map((r) => r.path),
      messageCount: this.messages.length,
      desk: deskLib.computeDesk(this.messages).map(({ id, question, status, decision }) => ({ id, question, status, decision: decision?.text || null })),
      question: question ? { text: clip(question.text), time: question.time } : null,
      recent: spoken.slice(-3).map((m) => ({ from: m.from, text: clip(m.text), time: m.time })),
      pending: this.permissions.pendingSummary(),
      lastActivity: this.messages.at(-1)?.time || null,
    };
  }

  /**
   * @param {{engine: string}} p
   */
  labelOf(p) {
    return this.providers.get(p.engine).label;
  }

  /**
   * 會議內容要消失或已結案時留下紀錄；沒有 AI 發過言的不記
   * @param {'結案'|'清空'|'關閉會議室'} how
   * @param {string[]} [files] 寫好的決議檔
   */
  recordHistory(how, files = []) {
    const turns = this.messages.filter((m) => m.kind === 'ai').length;
    if (!turns || this.concluded) return;
    const { topic, participants, requirements, messages, desk } = this.snapshot();
    const startedAt = messages[0].time;
    this.history.saveReplay(startedAt, { topic, participants, requirements, messages, desk });
    this.history.addHistory({
      topic, how, files, turns,
      startedAt, endedAt: Date.now(),
      participants: this.participants.map((p) => ({ name: p.name, engine: this.labelOf(p), role: p.role, dir: p.dir })),
    });
  }

  emit() {
    this.onChange(this.snapshot());
  }

  /**
   * @param {string} from
   * @param {string} text
   * @param {'host'|'ai'|'system'|'error'} kind
   */
  addMessage(from, text, kind, usage, extra = {}) {
    this.messages.push({ id: crypto.randomUUID(), from, text, kind, time: Date.now(), usage: usage || null, ...extra });
    this.emit();
  }

  /**
   * @param {string} text
   */
  say(text) {
    this.addMessage(HOST, text, 'system');
  }

  /**
   * @param {Error} e
   */
  reportError(e) {
    this.addMessage(HOST, e.message, 'error');
  }

  setTopic(topic) {
    this.topic = String(topic || '').trim();
    this.say(`議題：${this.topic}`);
  }

  /**
   * 設定主持人自己寫的原始需求檔：讀進內容、開放所在資料夾讀取，之後每位與會者都必須照它討論
   * @param {string[]|string} list
   */
  setRequirements(list) {
    if (this.isRunning()) throw new Error('會議進行中，先按停止再改原始需求檔');
    const raw = (Array.isArray(list) ? list : String(list || '').split(/\r?\n/))
      .map((s) => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    const files = raw.map((f) => {
      const full = path.resolve(f);
      if (!this.fs.existsSync(full) || !this.fs.statSync(full).isFile()) throw new Error(`找不到原始需求檔：${f}`);
      return { path: full, text: this.fs.readFileSync(full, 'utf8') };
    });
    this.requirements = files;
    this.permissions.openForReading([...new Set(files.map((x) => path.dirname(x.path)))]);
    this.say(files.length
      ? `原始需求檔（與會者必讀，規劃只能從這些檔和主持人親口講的話出發）：\n${files.map((x) => `${x.path}（${x.text.length} 字）`).join('\n')}`
      : '已清除原始需求檔');
  }

  /**
   * @param {object} opt
   * @param {string} opt.dir
   * @param {string} [opt.name]
   * @param {string} [opt.sessionId]
   * @param {string} [opt.sessionTitle]
   * @param {string} [opt.engine]
   * @param {string} [opt.model]
   * @param {string} [opt.modelLabel]
   * @param {string} [opt.sessionEngine]
   * @param {string} [opt.summary]
   * @param {object|null} [opt.summaryUsage]
   * @param {string[]} [opt.mcp]
   * @param {string} [opt.role]
   * @param {boolean} [opt.muted]
   */
  addParticipant({ dir, name, sessionId, sessionTitle, engine = 'claude', model = '', modelLabel = '', sessionEngine, summary = '', summaryUsage = null, mcp = [], role = '', muted = false }) {
    const { label } = this.providers.get(engine);
    if (!dir || !this.fs.existsSync(dir) || !this.fs.statSync(dir).isDirectory()) throw new Error(`資料夾不存在：${dir}`);
    role = String(role || '').trim();
    this.assertRoleClear(dir, role);
    const clean = this.pickName(name, dir, engine);
    if (sessionId && !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('session id 格式不對');
    const usage = usageLib.normalize(summaryUsage || {});
    this.participants.push({
      id: crypto.randomUUID(), name: clean, dir, engine,
      model: model || '', modelLabel: modelLabel || model || '預設',
      sourceTitle: sessionId ? sessionTitle || sessionId : '',
      sourceEngine: sessionId ? sessionEngine : null, summary: sessionId ? summary : '',
      mcp, meetingSession: null, seen: 0, busy: false, turns: 0, activeMs: 0, deniedPermissions: 0, usage, role, muted: Boolean(muted), reqSent: '', rules: '', ownIds: new Set(),
    });
    this.usage = usageLib.add(this.usage, usage);
    const from = sessionId ? `帶入對話摘要：${sessionTitle || sessionId}${sessionEngine && sessionEngine !== engine ? `（${this.providers.get(sessionEngine).label} 的對話）` : ''}` : '新 session';
    const how = [role ? `角色：${role}` : '', from, `模型：${modelLabel || model || '預設'}`, mcp.length ? `MCP：${mcp.join('、')}` : '', muted ? '先旁聽' : ''].filter(Boolean).join('，');
    this.say(`@${clean}（${label}）加入會議（${how}）`);
    if (isCodexScratch(dir)) {
      this.say(`注意：@${clean} 的資料夾 ${dir} 是 Codex 聊天用的暫存資料夾，不是專案本身，它讀不到專案的程式和文件。要討論專案就移出會議，資料夾改填專案路徑再加入`);
    }
  }

  /**
   * 同一個資料夾有兩位以上時，每一位都要寫角色職責
   * @param {string} dir
   * @param {string} role
   */
  assertRoleClear(dir, role) {
    const sameDir = this.participants.filter((p) => p.dir.toLowerCase() === String(dir).toLowerCase());
    if (sameDir.length && !role) {
      throw new Error(`這個資料夾已經有 @${sameDir.map((p) => p.name).join('、@')} 了。同一個專案再加一位，要寫「角色職責」（例如：後端，負責資料來源、排程、資料表），不然只是同一個 AI 換個名字，講出來的會一樣`);
    }
    const unclear = sameDir.filter((p) => !p.role);
    if (unclear.length) {
      throw new Error(`同一個資料夾的 @${unclear.map((p) => p.name).join('、@')} 沒寫角色職責，先把他移出會議、寫好角色再加回來，不然分不出誰負責什麼`);
    }
  }

  /**
   * 決定與會名稱；主持人指定的撞名就擋下，自動取的撞名就加上 AI 名稱與編號
   * @param {string|undefined} name
   * @param {string} dir
   * @param {string} engine
   */
  pickName(name, dir, engine) {
    const taken = (n) => this.participants.some((p) => p.name.toLowerCase() === n.toLowerCase());
    const clean = String(name || path.basename(dir)).trim().replace(/\s+/g, '-').replace(/^@/, '');
    if (!clean) throw new Error('與會名稱不能空白');
    if (!taken(clean)) return clean;
    if (name) throw new Error(`已經有 @${clean} 了`);
    const base = `${clean}-${engine}`;
    let next = base;
    for (let i = 2; taken(next); i++) next = `${base}-${i}`;
    return next;
  }

  /**
   * @param {string} key 與會者 id 或名稱
   */
  participant(key) {
    const name = String(key || '').replace(/^@/, '');
    const p = this.participants.find((x) => x.id === key || x.name === name);
    if (!p) throw new Error('找不到這位與會者');
    return p;
  }

  removeParticipant(id) {
    const p = this.participants.find((x) => x.id === id);
    if (!p) return;
    if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
    this.ai.drop(p);
    this.permissions.dropRequestsOf(p);
    this.departed.push(p);
    this.participants = this.participants.filter((x) => x !== p);
    this.say(`@${p.name} 離開會議`);
  }

  /**
   * 與會者換新對話：丟掉舊 session，下一次發言只帶規則、決議桌的共識、這場寫過的報告檔與換之後的新訊息
   * @param {string} key 與會者 id 或名稱
   */
  freshSession(key) {
    const p = this.participant(key);
    if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
    if (!p.meetingSession) throw new Error(`@${p.name} 目前就是新對話，不用換`);
    const files = [...new Set(this.reports.map((r) => r.file))].filter((file) => this.fs.existsSync(file));
    const hasDesk = deskLib.computeDesk(this.messages).length > 0;
    if (!files.length && !hasDesk) throw new Error(`決議桌是空的，也還沒有人寫過報告檔，換新對話後 @${p.name} 會完全不記得前面的討論。先在決議桌加上目前的結論，或請他把進度寫成 .md 報告再換`);
    this.ai.drop(p);
    p.seen = this.messages.length;
    p.handoff = files;
    const carry = [hasDesk ? '決議桌的共識' : '', files.length ? `報告 ${files.join('、')}` : ''].filter(Boolean).join('和');
    this.say(`@${p.name} 換成新對話，下次發言靠${carry}接續`);
  }

  /**
   * 旁聽的人留著上下文，但全員發問與 AI 互相轉問時都不叫他
   * @param {string} key 與會者 id 或名稱
   * @param {boolean} muted
   */
  setMuted(key, muted) {
    const p = this.participant(key);
    if (Boolean(p.muted) === muted) return;
    p.muted = muted;
    this.say(muted ? `@${p.name} 改成旁聽，只有你 @ 他才會發言` : `@${p.name} 取消旁聽，全員發問時會一起回答`);
  }

  clear() {
    if (this.isRunning()) throw new Error('會議進行中，先按停止');
    this.recordHistory('清空');
    this.concluded = false;
    for (const p of this.participants) {
      this.ai.drop(p);
      p.turns = 0;
      p.activeMs = 0;
      p.deniedPermissions = 0;
      p.usage = usageLib.normalize({});
    }
    this.departed = [];
    this.messages = [];
    this.reports = [];
    this.permissions.clearPending();
    this.runner.reset();
    this.usage = usageLib.normalize({});
    this.emit();
  }

  /**
   * @param {string} dir
   */
  revokeGrant(dir) {
    this.permissions.revoke(dir);
  }

  /**
   * 主持人在權限框按下的決定
   * @param {string} id
   * @param {'session'|'once'|'deny'} decision
   */
  decide(id, decision) {
    const next = this.permissions.decide(id, decision);
    if (next && this.participants.includes(next.p)) this.runner.followUp(next.p, next.note);
  }

  /**
   * @param {string} text
   * @param {string} [exceptName]
   */
  mentionsIn(text, exceptName) {
    const byLongest = [...this.participants].sort((a, b) => b.name.length - a.name.length);
    return byLongest.filter(({ name }) => name !== exceptName
      && new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(text));
  }

  /**
   * @param {object} p
   * @param {{length: string, calledBy?: string|null, note?: string, until?: number, lite?: boolean}} turn
   */
  promptFor(p, turn) {
    const { prompt, accessKey, reqSent, rules } = buildTurnPrompt({
      ...turn, p,
      provider: this.providers.get(p.engine),
      participants: this.participants, messages: this.messages, topic: this.topic, requirements: this.requirements,
      readable: [...this.permissions.readableDirs(p), ...(p.onceDirs || [])],
      writable: this.permissions.writableDirs(p),
    });
    p.accessKey = accessKey;
    p.reqSent = reqSent;
    p.rules = rules;
    return prompt;
  }

  /**
   * @param {object} p
   * @param {string} prompt
   */
  async callAi(p, prompt) {
    const res = await this.ai.call(p, prompt, {
      readable: this.permissions.readableDirs(p),
      isCancelled: () => this.runner.stopRequested,
      onChange: () => { this.updateStatus(); this.emit(); },
    });
    this.usage = usageLib.add(this.usage, res.usage);
    return res;
  }

  /**
   * 用目前正在發言的人組出狀態列文字
   */
  updateStatus() {
    const names = (list) => list.map((x) => '@' + x.name).join('、');
    const busy = this.participants.filter((x) => x.busy);
    const queued = busy.filter((x) => x.queued);
    const working = busy.filter((x) => !x.queued);
    this.status = [
      working.length ? `${names(working)} ${this.closing ? '整理決議中…' : '思考中…'}` : '',
      queued.length ? `${names(queued)} 排隊中（全部會議室合計最多 ${this.slots.MAX_SPEAKING} 個 AI 同時講話）` : '',
    ].filter(Boolean).join('　');
  }

  /**
   * @param {object} p
   * @param {boolean} busy
   */
  setBusy(p, busy) {
    p.busy = busy;
    if (busy) p.busySince = Date.now();
    this.updateStatus();
    this.emit();
  }

  /**
   * 替發言裡的意見與決議桌標記補上編號
   * @param {string} text
   */
  tag(text) {
    return deskLib.tagItems(this.messages, kpi.tagObjections(this.messages, text, this.participants.map((x) => x.name)));
  }

  /**
   * 叫一位與會者發言一次；回傳他說的話，失敗回 null
   * @param {object} p
   * @param {{length: string, calledBy?: string|null, note?: string, until?: number}} turn until 是這次只看到第幾則，之後的訊息下次再給他看
   */
  async speak(p, turn) {
    // 他發言途中主持人可能在決議桌做了決定，只算到開口那一刻，下次才會補給他看
    const seenAt = turn.until ?? this.messages.length;
    const prompt = this.promptFor(p, turn);
    this.setBusy(p, true);
    try {
      const { text, usage } = await this.callAi(p, prompt);
      p.turns += 1;
      // 先佔住位置，代寫檔案的系統訊息才會排在這則發言後面
      const msg = { id: crypto.randomUUID(), from: p.name, text: '', kind: 'ai', time: Date.now(), usage: usage || null };
      this.messages.push(msg);
      msg.text = this.tag(this.permissions.handleRequests(p, text)) || '（沒有回答）';
      this.emit();
      p.ownIds.add(msg.id);
      p.seen = seenAt;
      p.handoff = null;
      return msg.text;
    } catch (e) {
      if (!p.meetingSession) p.reqSent = '';
      this.addMessage(p.name, this.runner.stopRequested ? '已停止' : `發言失敗：${e.message}`, 'error');
      return null;
    } finally {
      this.setBusy(p, false);
    }
  }

  /**
   * @param {object} opt
   * @param {string} opt.text
   * @param {'relay'|'direct'|'blind'} opt.mode blind＝同時作答，互相看不到這一輪的答案
   * @param {string} opt.length
   * @param {number} opt.rounds
   * @param {number} opt.maxTurns
   * @param {number} [opt.roundTokens] 這一輪的 token 上限，0 不限
   * @param {number} [opt.meetingTokens] 整場的 token 上限，0 不限
   * @param {boolean} [opt.lite] 純問答輕量模式
   * @param {boolean} [opt.pasted]
   * @param {object} [opt.desk] 這則提問同時是決議桌上的哪個動作
   */
  async send({ text, mode, length, rounds, maxTurns, roundTokens, meetingTokens, lite, pasted = false, desk = null }) {
    this.assertCanAsk(text);
    const body = this.tag(String(text || '').trim());
    if (!body) throw new Error('請輸入內容');

    this.concluded = false;
    this.addMessage(HOST, body, 'host', null, { ...(pasted ? { pasted: true } : {}), ...(desk ? { desk } : {}) });
    this.permissions.grantFrom(body);
    await this.runner.ask(this.targetsOf(body), { mode, length, rounds, maxTurns, roundTokens, meetingTokens, lite });
  }

  /**
   * 主持人在決議桌上的動作；都寫成一則發言，與會者下次發言就會看到
   * @param {{act: 'add'|'decide'|'reopen'|'merge', id?: string, into?: string, text?: string, who?: string}} opt
   */
  deskAction(opt) {
    const { line, desk } = deskLib.hostAction(this.messages, opt);
    this.concluded = false;
    this.addMessage(HOST, line, 'system', null, { desk });
  }

  /**
   * 把決議桌上的一件退回去再討論一輪
   * @param {string} id
   */
  async argue(id) {
    const text = deskLib.arguePrompt(this.messages, id, this.participants.map((p) => p.name));
    await this.send({ ...this.runner.lastOpts, mode: 'direct', rounds: 1, lite: false, desk: { act: 'argue', id }, text });
  }

  stop() {
    this.runner.stopRequested = true;
    this.ai.stopAll();
  }

  toMarkdown() {
    const { topic, requirements, messages } = this;
    const participants = this.participants.map((p) => ({ ...p, engineLabel: this.labelOf(p) }));
    return minutes.transcript({ topic, requirements, messages, participants });
  }

  /** 匯出檔的檔名 */
  exportName() {
    return `會議紀錄_${(this.topic || 'meeting').slice(0, 30)}.md`;
  }

  /**
   * 結束會議：請每位與會者整理自己的決議，寫成決議檔
   * @param {boolean} [cleanup]
   */
  async end(cleanup = true) {
    this.assertCanEnd();
    this.runner.reset();
    this.closing = true;
    try {
      return await this.runner.exclusive(() => this.writeDecisions(cleanup));
    } finally {
      this.closing = false;
      this.status = '';
      this.emit();
    }
  }

  /**
   * 合併在場與中途移出的與會者；同名重入時先把累計用量、作答時間與被拒次數加總再交給 collectMatch
   */
  allParticipantsForMatch() {
    const byName = new Map();
    for (const p of [...this.departed, ...this.participants]) {
      const prev = byName.get(p.name);
      const entry = {
        name: p.name,
        dir: p.dir,
        engine: p.engine,
        engineLabel: this.labelOf(p),
        model: p.model,
        modelLabel: p.modelLabel,
        role: p.role,
        usage: prev ? usageLib.add(prev.usage, p.usage) : usageLib.normalize(p.usage || {}),
        activeMs: (prev?.activeMs || 0) + (p.activeMs || 0),
        deniedPermissions: (prev?.deniedPermissions || 0) + (p.deniedPermissions || 0),
      };
      byName.set(p.name, entry);
    }
    return [...byName.values()];
  }

  /**
   * 讀取評分標準；若檔案壞掉不擋結案，改用預設並提醒主持人
   */
  readScoringSafe() {
    try {
      return this.records.readScoring();
    } catch (e) {
      this.say(`評分標準讀取失敗，這次先用預設計算：${e.message}`);
      return normalizeScoring();
    }
  }

  /**
   * @param {boolean} cleanup
   */
  async writeDecisions(cleanup) {
    const at = new Date();
    const { topic, requirements } = this;
    const fullText = this.toMarkdown();
    const stats = kpi.computeKpi(this.messages);
    const deskText = deskLib.renderDesk(deskLib.computeDesk(this.messages));
    const scoring = this.readScoringSafe();
    const startedAt = this.messages[0]?.time || at.getTime();
    const match = collectMatch({
      messages: this.messages,
      participants: this.allParticipantsForMatch(),
      requirementCount: requirements.length,
      topic,
      startedAt,
      endedAt: at.getTime(),
    });
    const diff = difficultyOf(match.meeting, scoring);
    const ratings = new Map();
    for (const pl of match.players) {
      const scored = scoreStats(pl.stats, scoring);
      ratings.set(pl.name, {
        ...scored,
        pr: Math.round(sessionPr(scored.score, diff, scoring) * 10) / 10,
        activeMs: pl.stats.activeMs,
      });
    }
    const written = [];
    for (const p of [...this.participants]) {
      if (this.runner.stopRequested) break;
      const note = closingNote({ p, hasReq: requirements.length > 0, unanswered: stats.unanswered, deskText });
      const summary = await this.askSummary(p, note);
      const outDir = projectOutputDir(this.meetingsDir, p.dir);
      const file = path.join(outDir, minutes.decisionFileName(at, topic, p.name));
      this.fs.mkdirSync(outDir, { recursive: true });
      this.fs.writeFileSync(file, minutes.decisionDoc({
        p, topic, participants: this.participants, requirements, at, deskText, stats, summary, fullText,
        rating: ratings.get(p.name) || null,
      }), 'utf8');
      written.push({ name: p.name, file });
    }
    if (written.length === this.participants.length) {
      this.recordHistory('結案', written.map((w) => w.file));
      if (match.players.length) {
        try {
          this.records.saveMatch(match);
        } catch (e) {
          this.say(`戰績寫入失敗（不影響決議檔）：${e.message}`);
        }
      }
      this.concluded = true;
    }
    for (const w of written) this.say(`@${w.name} 的決議已寫入 ${w.file}`);
    if (cleanup) for (const p of this.participants) this.ai.drop(p);
    return written;
  }

  /**
   * @param {object} p
   * @param {string} note
   */
  async askSummary(p, note) {
    const prompt = this.promptFor(p, { length: 'normal', note, lite: p.rules === 'lite' });
    this.setBusy(p, true);
    try {
      return (await this.callAi(p, prompt)).text;
    } catch (e) {
      return `（整理失敗：${e.message}）`;
    } finally {
      this.setBusy(p, false);
    }
  }

  /** 刪掉這場會議產生的所有暫時對話 */
  cleanupAll() {
    this.ai.dropAll();
  }
}

module.exports = { Meeting, HOST };
