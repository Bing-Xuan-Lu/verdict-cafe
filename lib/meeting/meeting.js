const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { providers: defaultProviders } = require('../providers');
const slotsLib = require('../infra/slots');
const rooms = require('../infra/rooms');
const usageLib = require('../ai/usage');
const quota = require('../ai/quota');
const kpi = require('./kpi');
const deskLib = require('./desk');
const minutes = require('./minutes');
const { buildTurnPrompt, closingNote, spokenLength } = require('./prompt');
const { Permissions, projectOutputDir } = require('./permissions');
const { Runner } = require('./runner');
const { AiSessions } = require('./ai-sessions');
const { Pair, renderPair } = require('./pair');
const { Looks } = require('./looks');
const { HOW_ASKS, readOriginal, assertNotByAi, readAsks, sourceNote, readFates, notAgreed, fatesText } = require('./source');
const { DATA_DIR } = require('../infra/paths');
const { Records } = require('../infra/records');
const { collectMatch, scoreStats, normalizeScoring, unrankedReason, reactionOf } = require('./scoring');

const { HOST } = minutes;
const HANDOVER_LIMIT = 2000;
const MEETINGS_DIR = path.join(DATA_DIR, 'meetings');

/**
 * 與會者現在在做什麼，以及最近一次發言帶進去的上下文、模型視窗與警告門檻；還沒發言過三欄都是 null，AI 沒回報視窗大小時不猜門檻，也是 null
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
    contextWarnAt: usageLib.contextWarnAt(p),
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
   * @param {string} [deps.pairDir] Pair 時放原檔與比對資料的資料夾
   * @param {() => string[]} [deps.baseDirs]
   * @param {{saveMatch: Function, savePairStep: Function, readScoring: Function}} [deps.records]
   * @param {Looks} [deps.looks]
   */
  constructor(onChange, { providers = defaultProviders, slots = slotsLib, history = rooms, fs = nodeFs, meetingsDir = MEETINGS_DIR, pairDir, baseDirs, records = new Records({ fs }), looks = new Looks({ homeOf: (dir) => projectOutputDir(meetingsDir, dir) }) } = {}) {
    this.onChange = onChange;
    this.providers = providers;
    this.slots = slots;
    this.history = history;
    this.fs = fs;
    this.meetingsDir = meetingsDir;
    this.records = records;
    this.looks = looks;
    this.topic = '';
    /** @type {{text: string, by: string, time: number}|null} */
    this.handover = null;
    this.participants = [];
    this.departed = [];
    this.messages = [];
    this.requirements = [];
    /** @type {{id: string, text: string, from: string}[]} 使用者的要求，照原話 */
    this.asks = [];
    /** @type {string[]} AI 寫的整理，只能參考 */
    this.attachments = [];
    this.reports = [];
    this.concluded = false;
    this.closing = false;
    this.status = '';
    this.usage = usageLib.normalize({});
    this.ai = new AiSessions({ providers, slots });
    this.permissions = new Permissions({
      meetingsDir, fs, baseDirs,
      say: (text) => this.say(text),
      onWritten: (p, file, content) => {
        if (file === this.flowFile(p)) p.flow = { file, text: content };
        else this.reports.push({ name: p.name, file });
      },
    });
    this.runner = new Runner({
      isPresent: (p) => this.participants.includes(p),
      speak: (p, turn) => this.speak(p, turn),
      mentionsIn: (text, exceptName) => this.mentionsIn(text, exceptName),
      messageCount: () => this.messages.length,
      hasSpoken: () => this.messages.some((m) => m.kind === 'ai'),
      tokensUsed: () => usageLib.billed(this.usage),
      say: (text, extra) => this.say(text, extra),
      fail: (e) => this.reportError(e),
      emit: () => this.emit(),
    });
    this.pair = new Pair(this.pairHost(), { root: pairDir });
  }

  /** @returns {import('./pair').PairHost} */
  pairHost() {
    return {
      permissions: this.permissions,
      exclusive: (job) => this.runner.exclusive(job),
      isRunning: () => this.isRunning(),
      isStopped: () => this.runner.stopRequested,
      overBudget: (before) => this.runner.overBudget(before),
      tokensUsed: () => usageLib.billed(this.usage),
      participant: (name) => this.participant(name),
      spentBy: () => this.participants.map((p) => ({ name: p.name, tokens: usageLib.billed(p.usage) })),
      reply: (p, prompt) => this.reply(p, prompt),
      record: (p, usage, seenAt, read) => this.record(p, usage, seenAt, read),
      renew: (p, seen) => { this.ai.drop(p); p.seen = seen; },
      leave: (p, seen) => { this.ai.drop(p); Object.assign(p, { seen, handoff: this.reportFiles() }); },
      tag: (text) => this.tag(text),
      say: (text, extra) => this.say(text, extra),
      hostSay: (text) => {
        this.concluded = false;
        this.addMessage(HOST, text, 'host');
        this.permissions.grantFrom(text);
      },
      fail: (e, p) => (p ? this.addMessage(p.name, `發言失敗：${e.message}`, 'error') : this.reportError(e)),
      messages: () => this.messages,
      requirements: () => this.requirements,
      source: () => ({ asks: this.asks, attachments: this.attachments }),
      dirs: () => [...new Set(this.participants.map((p) => p.dir))],
      looks: this.looks,
      matchId: () => this.messages[0]?.time,
      keepLook: (matches, act) => {
        try {
          this.records.saveLooks(matches, act);
        } catch (e) {
          this.say(`看版面的紀錄寫入失敗，戰績榜會少算這一次：${e.message}`);
        }
      },
      reports: () => this.reportFiles(),
      desk: () => deskLib.computeDesk(this.messages),
      provider: (p) => this.providers.get(p.engine),
      keepStep: (p, step) => {
        try {
          this.records.savePairStep({ ...step, at: Date.now(), engine: p.engine, asked: p.model, model: p.actualModel || p.model });
        } catch (e) {
          this.say(`改檔紀錄寫入失敗（不影響這次的修改）：${e.message}`);
        }
      },
      emit: () => this.emit(),
    };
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
    if (this.pair.active && !this.onlookersIn(text).length) return;
    if (this.isRunning()) throw new Error('會議還在進行，等目前的發言結束或按停止');
    if (!this.participants.length) throw new Error('還沒有與會者，先把專案拉進來');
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

  /**
   * 這句話會照什麼順序發言；Pair 中對兩位講話時順序由 Pair 決定，回空的
   * @param {string} text
   */
  speakingOrder(text) {
    const people = this.pair.active ? this.onlookersIn(text) : this.targetsOf(text);
    return people.map((p) => p.name);
  }

  /**
   * Pair 中只點名旁邊的人，就是請他們看這一段的改動；同時點到 Pair 的人算是對 Pair 講話
   * @param {string} text
   */
  onlookersIn(text) {
    const named = this.mentionsIn(String(text || ''));
    return named.some((p) => this.pair.has(p.name)) ? [] : named;
  }

  /** 現在能不能結束會議；不能就丟出原因 */
  assertCanEnd() {
    if (this.isRunning()) throw new Error('會議還在進行，先按停止');
    if (this.pair.active) throw new Error('還在 Pair，先按「結束 Pair」，再結束會議');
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
      concluded: this.concluded,
      participants: this.participants.map((p) => ({
        id: p.id, name: p.name, dir: p.dir, engine: p.engine, sourceSession: null,
        model: p.model, modelLabel: p.modelLabel, sourceEngine: p.sourceEngine, mcp: p.mcp,
        sourceTitle: p.sourceTitle, busy: p.busy, busySince: p.busySince || 0, queued: Boolean(p.queued), turns: p.turns, usage: p.usage, role: p.role, roleName: p.roleName, steps: p.steps,
        autoCompact: Boolean(this.providers.get(p.engine)?.autoCompact),
        ...liveOf(p),
      })),
      requirements: this.requirements.map((r) => ({ path: r.path, size: r.text.length })),
      asks: this.asks,
      attachments: this.attachments,
      look: this.pair.waitingLook(),
      messages: this.messages,
      desk: deskLib.computeDesk(this.messages),
      usage: this.usage,
      limits: this.runner.limits,
      quota: quota.all(),
      pair: this.pair.view(),
      segments: this.pair.segments(),
      handover: this.handover,
      ...this.permissions.snapshot(),
    };
  }

  /**
   * 給會議室清單與主持的 AI 看的精簡狀態，不含整場對話
   */
  summary() {
    const clip = (text) => (text.length > 240 ? text.slice(0, 240) + '…' : text);
    const spoken = this.messages.filter((m) => m.kind === 'host' || m.kind === 'ai');
    const question = spoken.findLast((m) => m.kind === 'host');
    return {
      topic: this.topic, running: this.isRunning(), status: this.status, concluded: this.concluded,
      participants: this.participants.map((p) => ({
        name: p.name, engine: this.labelOf(p), engineId: p.engine, model: p.modelLabel, role: p.role, dir: p.dir, turns: p.turns,
        state: p.queued ? 'queued' : p.busy ? 'speaking' : 'idle',
        tokens: usageLib.billed(p.usage),
        ...liveOf(p),
      })),
      tokens: usageLib.billed(this.usage),
      quota: quota.all(),
      requirements: this.requirements.map((r) => r.path),
      asks: this.asks,
      attachments: this.attachments,
      look: this.pair.waitingLook(),
      messageCount: this.messages.length,
      desk: deskLib.computeDesk(this.messages).map(({ id, question, status, decision }) => ({ id, question, status, decision: decision?.text || null })),
      question: question ? { text: clip(question.text), time: question.time } : null,
      recent: spoken.slice(-3).map((m) => ({ from: m.from, text: clip(m.text), time: m.time })),
      pair: this.pair.view(),
      segments: this.pair.segmentsBrief(),
      handover: this.handover,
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
   * 接回這場會議需要的資料；開放過的資料夾不存，接回後要重新經過主持人同意
   * @returns {object|null} 沒有內容時回 null
   */
  toDraft() {
    if (!this.hasContent()) return null;
    const { topic, messages, reports, concluded, usage, handover, asks, attachments } = this;
    const pack = (p) => ({ ...p, ownIds: [...p.ownIds], rewriteAsked: [...(p.rewriteAsked || [])] });
    return {
      topic, messages, reports, concluded, usage, handover, asks, attachments, limits: this.runner.limits, pair: this.pair.toDraft(),
      requirements: this.requirements.map((r) => r.path),
      participants: this.participants.map(pack), departed: this.departed.map(pack),
    };
  }

  /**
   * 接回沒有正常關閉的會議；與會者沿用原本的 AI 對話，所以還記得前面談過什麼
   * @param {ReturnType<Meeting['toDraft']>} draft
   */
  restoreDraft(draft) {
    const cutOff = draft.participants.filter((p) => p.busy).map((p) => `@${p.name}`);
    const unpack = (p) => ({
      ...p, ownIds: new Set(p.ownIds), rewriteAsked: new Set(p.rewriteAsked),
      busy: false, queued: false, activity: '', activitySince: 0, activeSince: 0, onceDirs: [],
    });
    const { topic, messages, reports, concluded, usage, handover = null, asks = [], attachments = [] } = draft;
    Object.assign(this, { topic, messages, reports, concluded, usage, handover, asks, attachments, participants: draft.participants.map(unpack), departed: draft.departed.map(unpack) });
    this.runner.setLimits(draft.limits);
    this.ai.adopt(this.participants);
    this.pair.restore(draft.pair);
    const found = draft.requirements.filter((file) => /^https?:/i.test(file) || this.fs.existsSync(file));
    if (found.length) this.setRequirements(found);
    this.say([
      '會議室上次沒有正常關閉，已接回到最後存下的內容。',
      cutOff.length ? `當時 ${cutOff.join('、')} 還沒講完，要再問一次。` : '',
      '之前開放讀寫的資料夾和還沒回覆的權限申請都不算了，需要時 AI 會再問你。',
      this.pair.active ? 'Pair 停在原本那一步，改檔範圍照你之前同意的；按「繼續」才會接著做。' : '',
      found.length < draft.requirements.length ? '有原始需求檔找不到，請重新附上。' : '',
    ].filter(Boolean).join(''));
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
   * @param {object} [extra]
   */
  say(text, extra = {}) {
    this.addMessage(HOST, text, 'system', null, extra);
  }

  /**
   * @param {Error} e
   */
  reportError(e) {
    this.addMessage(HOST, e.message, 'error');
  }

  /**
   * 主持的 AI 留給下一位主持的交接單；不寫進對話，與會者用不到，寫進去每個人都要多讀一次。
   * 換人要明講，原本那位再寫就會被擋下來，才不會兩位同時主持
   * @param {{text: string, by: string, takeOver?: boolean}} note
   */
  setHandover({ text, by, takeOver = false }) {
    const body = String(text || '').trim();
    const name = String(by || '').trim();
    if (!body || !name) throw new Error('交接單要寫內容（text）和是誰寫的（by）');
    if (body.length > HANDOVER_LIMIT) throw new Error(`交接單最多 ${HANDOVER_LIMIT} 字，現在 ${body.length} 字。只留還有用的，做完的段落已經有摘要`);
    const { handover } = this;
    if (handover && handover.by !== name && !takeOver) throw new Error(`現在由「${handover.by}」主持。使用者要你接手才帶 takeOver: true；你是被換下來的那位就停手`);
    this.handover = { text: body, by: name, time: Date.now() };
    this.emit();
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
    const files = raw.map((f) => readOriginal(f, this.fs));
    this.requirements = files;
    this.permissions.openForReading([...new Set(files.filter((x) => path.isAbsolute(x.path)).map((x) => path.dirname(x.path)))]);
    this.say(files.length
      ? `原始需求檔（與會者必讀，規劃只能從這些檔和主持人親口講的話出發）：\n${files.map((x) => `${x.path}（${x.picture ? '畫面' : `${x.text.length} 字`}）`).join('\n')}`
      : '已清除原始需求檔');
  }

  /**
   * 主持的 AI 交代這場的依據：使用者的原稿、照原話抄的要求，和 AI 自己寫的附件要分開放
   * @param {{files?: string[]|string, asks?: string[], attachments?: string[]}} opt 沒帶的就沿用原本的
   */
  setSource({ files, asks, attachments }) {
    if (this.isRunning()) throw new Error('會議進行中，先按停止再改原始需求');
    const list = (x) => (Array.isArray(x) ? x : String(x || '').split(/\r?\n/)).map((s) => String(s).trim()).filter(Boolean);
    const originals = files === undefined ? this.requirements : list(files).map((f) => readOriginal(f, this.fs));
    assertNotByAi(originals, this.meetingsDir);
    const wanted = asks === undefined ? this.asks : readAsks(asks, originals);
    this.assertAsksKept(wanted);
    const extra = attachments === undefined ? this.attachments : list(attachments).map((f) => readOriginal(f, this.fs).path);
    const both = extra.filter((x) => originals.some((y) => y.path === x));
    if (both.length) throw new Error(`同一份檔不能同時是原始需求和附件：${both.join('、')}`);
    if (files !== undefined) this.setRequirements(originals.map((x) => x.path));
    Object.assign(this, { asks: wanted, attachments: extra });
    this.permissions.openForReading([...new Set(extra.filter((x) => path.isAbsolute(x)).map((x) => path.dirname(x)))]);
    if (asks !== undefined || attachments !== undefined) this.say(`主持的 AI 說這些是你的要求，有錯或有漏就直接講：\n${wanted.map((x) => `- 「${x.text}」（${x.from}）`).join('\n') || '（還沒有寫）'}${extra.length ? `\n這些是 AI 寫的，只當參考：${extra.join('、')}` : ''}`);
  }

  /**
   * 開始討論以後要求只能加不能拿掉，不然結案前刪掉做不到的那條就沒有人會發現
   * @param {{text: string}[]} asks
   */
  assertAsksKept(asks) {
    if (this.concluded || !this.messages.some((m) => m.kind === 'ai')) return;
    const lost = this.asks.filter((x) => !asks.some((y) => y.text === x.text));
    if (lost.length) throw new Error(`會議開始後，使用者的要求只能加，不能拿掉或改寫：${lost.map((x) => `「${x.text}」`).join('、')}。他說不做的，留到結案時寫「縮小」並附他的原話`);
  }

  /** 由 AI 主持時，沒有使用者自己的話就不能開始；只拿 AI 寫的開工單當依據，做歪了每一場都會說符合 */
  assertSource() {
    if (!this.asks.length) throw new Error(`還不能開始，少了使用者自己的要求。${HOW_ASKS}。AI 寫的開工單、規格、整理稿放 attachments，不能代替`);
  }

  /**
   * 由 AI 結案時，每一條要求都要有下落
   * @param {string[]} results
   */
  readResults(results) {
    return readFates(results, this.asks);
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
   * @param {string} [opt.roleName] 角色名單裡的名稱，戰績照它累計
   * @param {string[]} [opt.steps] 這個角色的做事步驟
   * @param {boolean} [opt.muted]
   * @returns {string} 在會議裡的名稱
   */
  addParticipant({ dir, name, sessionId, sessionTitle, engine = 'claude', model = '', modelLabel = '', sessionEngine, summary = '', summaryUsage = null, mcp = [], role = '', roleName = '', steps = [], muted = false }) {
    const { label } = this.providers.get(engine);
    if (!dir || !this.fs.existsSync(dir) || !this.fs.statSync(dir).isDirectory()) throw new Error(`資料夾不存在：${dir}`);
    role = String(role || '').trim();
    this.assertRoleClear(dir, role);
    const clean = this.pickName(name, dir, engine, roleName);
    if (sessionId && !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('session id 格式不對');
    const usage = usageLib.normalize(summaryUsage || {});
    this.participants.push({
      id: crypto.randomUUID(), name: clean, dir, engine,
      model: model || '', modelLabel: modelLabel || model || '預設',
      sourceTitle: sessionId ? sessionTitle || sessionId : '',
      sourceEngine: sessionId ? sessionEngine : null, summary: sessionId ? summary : '',
      mcp, meetingSession: null, seen: 0, busy: false, turns: 0, activeMs: 0, deniedPermissions: 0, usage, role, roleName, steps, muted: Boolean(muted), reqSent: '', rules: '', ownIds: new Set(),
    });
    this.usage = usageLib.add(this.usage, usage);
    const from = sessionId ? `帶入對話摘要：${sessionTitle || sessionId}${sessionEngine && sessionEngine !== engine ? `（${this.providers.get(sessionEngine).label} 的對話）` : ''}` : '新 session';
    const how = [role ? `角色：${role.split('，')[0]}` : '', from, `模型：${modelLabel || model || '預設'}`, mcp.length ? `MCP：${mcp.join('、')}` : '', muted ? '先旁聽' : ''].filter(Boolean).join('，');
    this.say(`@${clean}（${label}）加入會議（${how}）`);
    if (isCodexScratch(dir)) {
      this.say(`注意：@${clean} 的資料夾 ${dir} 是 Codex 聊天用的暫存資料夾，不是專案本身，它讀不到專案的程式和文件。要討論專案就移出會議，資料夾改填專案路徑再加入`);
    }
    return clean;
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
   * @param {string} [roleName]
   */
  pickName(name, dir, engine, roleName = '') {
    const taken = (n) => this.participants.some((p) => p.name.toLowerCase() === n.toLowerCase());
    const clean = String(name || [path.basename(dir), roleName].filter(Boolean).join('-')).trim().replace(/\s+/g, '-').replace(/^@/, '');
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
    if (this.pair.has(p.name)) throw new Error(`@${p.name} 正在 Pair，先按「結束 Pair」`);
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
    if (this.pair.has(p.name)) throw new Error('Pair 中對話太長時會自動換新的，不用自己換');
    const files = this.reportFiles();
    const hasDesk = deskLib.computeDesk(this.messages).length > 0;
    if (!files.length && !hasDesk) throw new Error(`決議桌是空的，也還沒有人寫過報告檔，換新對話後 @${p.name} 會完全不記得前面的討論。先在決議桌加上目前的結論，或請他把進度寫成 .md 報告再換`);
    this.ai.drop(p);
    p.seen = this.messages.length;
    p.handoff = files;
    const carry = [hasDesk ? '決議桌的共識' : '', files.length ? `報告 ${files.join('、')}` : ''].filter(Boolean).join('和');
    this.say(`@${p.name} 換成新對話，下次發言靠${carry}接續`);
  }

  /** 會議中寫過、現在還在的報告檔 */
  reportFiles() {
    return [...new Set(this.reports.map((r) => r.file))].filter((file) => this.fs.existsSync(file));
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
    this.asks = [];
    this.attachments = [];
    this.reports = [];
    this.handover = null;
    this.pair.reset();
    this.permissions.clearPending();
    this.runner.reset();
    this.runner.resetLimits();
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
   * @param {number} seconds 主持的 AI 幾秒後來處理還沒按的申請
   */
  expectHost(seconds) {
    const until = this.permissions.expectHost(seconds);
    this.emit();
    return until;
  }

  /**
   * @param {string} id 要使用者自己決定的申請
   */
  leaveToUser(id) {
    this.permissions.leaveToUser(id);
    this.emit();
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
   * 訊息裡 @ 到的人，照出現的先後排，發言順序就照這個
   * @param {string} text
   * @param {string} [exceptName]
   */
  mentionsIn(text, exceptName) {
    const taken = new Set();
    const found = [];
    // 名字長的先認，「@店-架構師」才不會也算成叫了「店-架構」
    for (const p of [...this.participants].sort((a, b) => b.name.length - a.name.length)) {
      const re = new RegExp(`@${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');
      const at = [...String(text).matchAll(re)].map((m) => m.index).filter((i) => !taken.has(i));
      for (const i of at) taken.add(i);
      if (at.length && p.name !== exceptName) found.push({ p, at: at[0] });
    }
    return found.sort((a, b) => a.at - b.at).map((x) => x.p);
  }

  /**
   * 這位與會者這場會議的流程檔；檔名帶會議開始時間，才不會蓋掉別場的
   * @param {object} p
   */
  flowFile(p) {
    const at = new Date(this.messages[0]?.time || Date.now());
    return path.join(projectOutputDir(this.meetingsDir, p.dir), minutes.flowFileName(at, p.name));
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
      source: sourceNote(this),
      readable: [...this.permissions.readableDirs(p), ...(p.onceDirs || [])],
      writable: this.permissions.writableDirs(p),
      flowFile: this.flowFile(p),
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
    // Pair 靠做完的步驟換新對話，不必花額度請 AI 寫摘要
    const autoCompact = !this.pair.has(p.name);
    const res = await this.ai.call(p, prompt, {
      readable: this.permissions.readableDirs(p),
      autoCompact,
      isCancelled: () => this.runner.stopRequested,
      onChange: () => { this.updateStatus(); this.emit(); },
    });
    this.usage = usageLib.add(this.usage, res.usage);
    if (autoCompact) p.compacted = res.compacted;
    if (res.compacted) {
      p.reqSent = '';
      this.say(`@${p.name} 的對話太長，已自動壓縮：重點留著，細節可能記不清楚`);
    }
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
   * @param {string[]} [rewriting] 這則發言是在重寫決議桌上的哪幾件
   */
  tag(text, rewriting) {
    return deskLib.tagItems(this.messages, kpi.tagObjections(this.messages, text, this.participants.map((x) => x.name)), rewriting);
  }

  /**
   * 他這次發言是被叫來重寫決議桌上的哪幾件
   * @param {object} p
   * @param {string} [note]
   * @returns {string[]}
   */
  rewritingOf(p, note = '') {
    if (p.rewrite && note.includes(p.rewrite.note)) return p.rewrite.ids;
    const asked = note ? null : this.messages.findLast((m) => m.kind === 'host')?.desk;
    return asked && (asked.act === 'ask' || asked.act === 'rewrite') ? [asked.id] : [];
  }

  /**
   * 他剛排上決議桌的事主持人看不懂時，自動請他改寫；同一件只自動請一次，免得一直重寫燒額度
   * @param {object} p
   */
  askRewrite(p) {
    const asked = p.rewriteAsked ||= new Set();
    const list = deskLib.unclearFrom(this.messages, p.name).filter((x) => !asked.has(x.id));
    if (!list.length) return;
    for (const x of list) asked.add(x.id);
    this.say(`${list.map((x) => `「${x.question}」`).join('、')} 寫得不夠清楚，先請 @${p.name} 改寫，改好再請你決定`);
    p.rewrite = { ids: list.map((x) => x.id), note: deskLib.rewritePrompt(list) };
    this.runner.followUp(p, p.rewrite.note);
  }

  /**
   * 只叫他回答，不寫進會議
   * @param {object} p
   * @param {string} prompt
   */
  async reply(p, prompt) {
    this.setBusy(p, true);
    try {
      return await this.callAi(p, prompt);
    } finally {
      this.setBusy(p, false);
    }
  }

  /**
   * 把一次回答寫成會議裡的發言
   * @param {object} p
   * @param {object|null} usage
   * @param {number} seenAt 他這次看到第幾則
   * @param {(msg: object) => string} read 處理回答裡的申請與標記，回傳要顯示的文字
   */
  record(p, usage, seenAt, read) {
    p.turns += 1;
    // 先佔住位置，代寫檔案的系統訊息才會排在這則發言後面
    const msg = { id: crypto.randomUUID(), from: p.name, text: '', kind: 'ai', time: Date.now(), usage: usage || null };
    this.messages.push(msg);
    msg.text = read(msg);
    this.emit();
    p.ownIds.add(msg.id);
    p.seen = seenAt;
    p.handoff = null;
    return msg;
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
    const rewriting = this.rewritingOf(p, turn.note);
    const autoRewrite = rewriting.length > 0 && Boolean(turn.note);
    this.setBusy(p, true);
    try {
      const { text, usage } = await this.callAi(p, prompt);
      const said = this.record(p, usage, seenAt, (msg) => {
        p.flow = null;
        const shown = this.tag(this.permissions.handleRequests(p, text, this.flowFile(p)), rewriting);
        if (p.flow) msg.flow = p.flow;
        return shown || (msg.flow ? '（只更新了流程圖）' : '（沒有回答）');
      });
      // 改寫完還是不清楚就交給主持人，不再自動叫，免得一直重寫燒額度
      if (!autoRewrite) this.askRewrite(p);
      return said.text;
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
   * @param {number} [opt.roundTokens] 這次發問的用量上限，0 不限；沒給就沿用這場會議的
   * @param {number} [opt.meetingTokens] 整場的 token 上限，0 不限；沒給就沿用這場會議的
   * @param {boolean} [opt.lite] 只是問問題，不排決議桌
   * @param {boolean} [opt.pasted]
   * @param {object} [opt.desk] 這則提問同時是決議桌上的哪個動作
   */
  async send({ text, mode, length, rounds, maxTurns, roundTokens, meetingTokens, lite, pasted = false, desk = null }) {
    this.assertCanAsk(text);
    const body = this.tag(String(text || '').trim());
    if (!body) throw new Error('請輸入內容');
    const onlookers = this.pair.active ? this.onlookersIn(body) : [];
    if (this.pair.active && !onlookers.length) {
      if (desk) throw new Error('正在 Pair。這一件請直接寫你的決定，或在下面打字告訴他們');
      this.runner.setLimits({ roundTokens, meetingTokens });
      this.pair.hostSays(body);
      return;
    }

    this.concluded = false;
    this.addMessage(HOST, body, 'host', null, { ...(pasted ? { pasted: true } : {}), ...(desk ? { desk } : {}) });
    this.permissions.grantFrom(body);
    await this.runner.ask(this.targetsOf(body), { mode: onlookers.length ? 'direct' : mode, length, rounds, maxTurns, roundTokens, meetingTokens, lite });
  }

  /**
   * 主持人在決議桌上的動作；都寫成一則發言，與會者下次發言就會看到
   * @param {{act: 'add'|'decide'|'reopen'|'merge', id?: string, into?: string, text?: string, who?: string}} opt
   */
  deskAction(opt) {
    const { line, desk } = deskLib.hostAction(this.messages, opt);
    this.concluded = false;
    this.addMessage(HOST, line, 'system', null, { desk });
    this.pair.onDesk();
  }

  /**
   * 把決議桌上的一件退回去再討論一輪
   * @param {string} id
   * @param {{roundTokens?: number, meetingTokens?: number}} [limits]
   */
  async argue(id, limits = {}) {
    const text = deskLib.arguePrompt(this.messages, id, this.participants.map((p) => p.name));
    await this.send({ ...this.runner.lastOpts, ...limits, mode: 'direct', rounds: 1, lite: false, desk: { act: 'argue', id }, text });
  }

  /**
   * 主持人按「叫他改寫」：請還在場的原作者重寫這一件
   * @param {string} id
   * @param {{roundTokens?: number, meetingTokens?: number}} [limits]
   */
  async rewrite(id, limits = {}) {
    const todo = this.participants.map((p) => ({ p, list: deskLib.unclearFrom(this.messages, p.name).filter((x) => x.id === id) })).filter((x) => x.list.length);
    if (!todo.length) throw new Error(`寫這一題的人已經不在會議裡，請直接自己寫決定`);
    const text = `${todo.map(({ p }) => `@${p.name}`).join(' ')} ${deskLib.rewritePrompt(todo.flatMap((x) => x.list))}`;
    await this.send({ ...this.runner.lastOpts, ...limits, mode: 'direct', rounds: 1, lite: false, desk: { act: 'rewrite', id }, text });
  }

  /**
   * 主持人不是在決定，是有疑問：把他的話退回給提這一件的人
   * @param {string} id
   * @param {{roundTokens?: number, meetingTokens?: number}} [limits]
   * @param {string} [question]
   */
  async ask(id, limits = {}, question = '') {
    const text = deskLib.askPrompt(this.messages, id, question, this.participants.map((p) => p.name));
    await this.send({ ...this.runner.lastOpts, ...limits, mode: 'direct', rounds: 1, lite: false, desk: { act: 'ask', id }, text });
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
   * 結束會議，寫成決議檔
   * @param {boolean} [cleanup]
   * @param {boolean} [byAi] 請每位與會者各自整理；不請就由會議室照決議桌直接寫，不花額度
   * @param {ReturnType<typeof readFates>|null} [fates] 使用者每一條要求的下落；使用者自己在網頁結束時沒有
   */
  async end(cleanup = true, byAi = true, fates = null) {
    this.assertCanEnd();
    this.runner.reset();
    this.closing = true;
    try {
      return await this.runner.exclusive(() => this.writeDecisions(cleanup, byAi, fates));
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
        roleName: p.roleName,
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

  /** 直接結束時，同一個專案資料夾的人合寫一份 */
  peopleByDir() {
    const groups = new Map();
    for (const p of this.participants) {
      const key = path.resolve(p.dir).toLowerCase();
      groups.set(key, [...(groups.get(key) || []), p]);
    }
    return [...groups.values()];
  }

  /**
   * @param {boolean} cleanup
   * @param {boolean} byAi
   * @param {ReturnType<typeof readFates>|null} fates
   */
  async writeDecisions(cleanup, byAi, fates) {
    const at = new Date();
    const { topic, requirements } = this;
    const fullText = this.toMarkdown();
    const stats = kpi.computeKpi(this.messages);
    const desk = deskLib.computeDesk(this.messages);
    const deskText = deskLib.renderDesk(desk);
    const cost = kpi.meetingCost({ messages: this.messages, desk, usage: this.usage, countWords: spokenLength });
    const scoring = this.readScoringSafe();
    const startedAt = this.messages[0]?.time || at.getTime();
    const match = collectMatch({
      messages: this.messages,
      participants: this.allParticipantsForMatch(),
      requirementCount: requirements.length,
      topic,
      startedAt,
      endedAt: at.getTime(),
      segments: this.pair.log,
      shrunk: notAgreed(fates).length,
    });
    const judged = { ...match, look: this.records.looksOf(match.matchId) };
    const unseen = unrankedReason(judged) === 'unseen';
    const ratings = new Map(match.players.map((pl) => [pl.name, { ...scoreStats(pl.stats, scoring, reactionOf(judged)), unseen }]));
    const outcome = minutes.outcomeLine({ decided: desk.filter((x) => x.decision).length, steps: this.pair.log.reduce((n, x) => n + x.steps.length, 0) });
    const written = [];
    const docs = byAi ? this.participants.map((p) => [p]) : this.peopleByDir();
    for (const people of docs) {
      if (this.runner.stopRequested) break;
      const [p] = people;
      const summary = byAi
        ? await this.askSummary(p, closingNote({ p, hasReq: requirements.length > 0, unanswered: stats.unanswered, deskText }))
        : deskLib.renderDecisions(desk);
      const title = byAi ? p.name : '決議桌';
      const outDir = projectOutputDir(this.meetingsDir, p.dir);
      const file = path.join(outDir, minutes.decisionFileName(at, topic, title));
      this.fs.mkdirSync(outDir, { recursive: true });
      this.fs.writeFileSync(file, minutes.decisionDoc({
        people, byAi, pairText: renderPair(this.pair.log), topic, participants: this.participants, requirements, at, deskText, stats, cost, summary, fullText, messages: this.messages,
        ratings, outcome, fates: fatesText(this.asks, fates), attachments: this.attachments,
      }), 'utf8');
      written.push({ name: title, file });
    }
    if (written.length === docs.length) {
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
    for (const w of written) this.say(`${byAi ? `@${w.name} 的` : ''}決議已寫入 ${w.file}`);
    if (written.length) this.say([outcome, `這場花費：${cost.spent}。${cost.got}`, fatesText(this.asks, fates)].filter(Boolean).join('\n'));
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

  /** 刪掉這場會議產生的所有暫時對話與 Pair 留的原檔 */
  cleanupAll() {
    this.pair.reset();
    this.ai.dropAll();
  }
}

module.exports = { Meeting, HOST };
