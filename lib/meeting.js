const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runClaude } = require('./claude');
const { deleteSession } = require('./sessions');
const { runAgy, deleteConversation, PROMPT_HINT } = require('./agy');
const codex = require('./codex');
const { binPath, killTree } = require('./engines');
const usageLib = require('./usage');
const access = require('./access');
const mcp = require('./mcp');
const { withSlot, MAX_SPEAKING } = require('./slots');
const { addHistory, saveReplay } = require('./rooms');
const kpi = require('./kpi');

const MEETINGS_DIR = path.join(__dirname, '..', 'data', 'meetings');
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
    lastContext: p.lastContext ?? null,
    contextWindow: p.contextWindow ?? null,
    contextWarnAt: p.lastContext == null ? null : Math.round((p.contextWindow || FALLBACK_CONTEXT_WINDOW) * CONTEXT_WARN_RATIO),
    handoff: p.handoff ? p.handoff.length : 0,
  };
}

/**
 * 算出某個專案的決議檔要放在會議室 data/meetings/ 底下哪個資料夾
 * @param {string} dir 與會者的專案資料夾
 */
function meetingsDirFor(dir) {
  const name = path.basename(path.resolve(dir)).replace(/[\\/:*?"<>|\s]+/g, '_') || 'project';
  return path.join(MEETINGS_DIR, name);
}

const ENGINES = {
  claude: {
    label: 'Claude', run: runClaude, remove: deleteSession, maxTranscript: Infinity,
    toolRule: '- 會議中只能用 Read／Grep／Glob 讀程式碼來回答，不能改檔、不能執行指令；需要改的寫成待辦。',
  },
  agy: {
    label: 'agy', run: runAgy, remove: deleteConversation, maxTranscript: 20000,
    toolRule: `- 會議中只能讀程式碼來回答，不能改檔；需要改的寫成待辦。\n- ${PROMPT_HINT}`,
  },
  codex: {
    label: 'Codex', run: (o) => codex.runCodex({ ...o, bin: binPath('codex') }), remove: codex.deleteSession, maxTranscript: Infinity,
    toolRule: '- 會議中你在唯讀沙箱裡，只能讀檔和執行不會改東西的指令，不能改檔；需要改的寫成待辦。',
  },
};

const LENGTH_RULES = {
  brief: '只講重點，200 字以內，先給一句結論再列 2～4 點',
  normal: '500 字以內，結論加必要說明',
  detail: '詳細說明，可以附檔案路徑與程式片段，但不要灌水',
};

const HOST = '主持人';

const BLIND_RULE = '這一輪所有人同時作答，互相看不到答案，主持人之後才拿來比較。只寫你自己的方案、理由與風險；不要猜別人會怎麼答，不要 @ 任何人，也不要用 <<<WRITE>>> 寫檔。';

const REQ_INLINE_LIMIT = 60000;
const PASTED_LABEL = '主持人貼上的內容（別的 AI 起草，不是主持人親口講的需求）';
const ECHO_RE = /同意結案|可以結案|請主持人結案|主持人決定|主持人結案|結案|沒有異議|無異議|沒有補充|無補充|沒有其他意見|無其他意見|沒有意見|同意|贊成|沒問題|附議|\+1|收到|了解|好的|謝謝|我這邊|我也|也是|以上/g;

/**
 * 判斷一則發言是不是只有附和、請結案，拿掉這些字眼後幾乎沒有實質內容
 * @param {string} text
 */
function isEchoOnly(text) {
  const body = String(text || '').replace(/@[\w一-鿿-]+/g, '');
  if (!ECHO_RE.test(body)) return false;
  ECHO_RE.lastIndex = 0;
  const rest = body.replace(ECHO_RE, '').replace(/[\s\p{P}\p{S}]/gu, '').replace(/[的了吧啊喔哦嗯呢請等就可以先]/g, '');
  return rest.length <= 4;
}

/**
 * 專案資料夾是不是 Codex 聊天用的暫存資料夾，不是真正的專案
 * @param {string} dir
 */
function isCodexScratch(dir) {
  return /[\\/]Documents[\\/]Codex[\\/]/i.test(String(dir));
}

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

class Meeting {
  /**
   * @param {(state: object) => void} onChange
   */
  constructor(onChange) {
    this.onChange = onChange;
    this.topic = '';
    this.participants = [];
    this.messages = [];
    this.running = false;
    this.stopRequested = false;
    this.children = new Set();
    this.blindUntil = null;
    this.concluded = false;
    this.status = '';
    this.createdSessions = new Map();
    this.usage = usageLib.normalize({});
    this.grants = [];
    this.writeGrants = [];
    this.pending = [];
    this.followUps = [];
    this.requirements = [];
    this.reports = [];
    this.lastOpts = { mode: 'direct', length: 'normal', maxTurns: 8 };
  }

  snapshot() {
    return {
      topic: this.topic,
      running: this.running,
      status: this.status,
      participants: this.participants.map((p) => ({
        id: p.id, name: p.name, dir: p.dir, engine: p.engine, sourceSession: p.sourceSession,
        model: p.model, modelLabel: p.modelLabel, advisor: p.advisor, sourceEngine: p.sourceEngine, mcp: p.mcp,
        sourceTitle: p.sourceTitle, busy: p.busy, busySince: p.busySince || 0, queued: Boolean(p.queued), turns: p.turns, usage: p.usage, role: p.role,
        ...liveOf(p),
      })),
      requirements: this.requirements.map((r) => ({ path: r.path, size: r.text.length })),
      messages: this.messages,
      usage: this.usage,
      access: { base: access.baseDirs(), granted: this.grants, writable: this.writeGrants },
      pending: this.pending.map((r) => ({
        id: r.id, name: r.p.name, kind: r.kind, path: r.path, exists: r.exists,
        content: r.content == null ? null : r.content.slice(0, 20000),
      })),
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
      topic: this.topic, running: this.running, status: this.status, concluded: this.concluded,
      participants: this.participants.map((p) => ({
        name: p.name, engine: ENGINES[p.engine].label, model: p.modelLabel, role: p.role, dir: p.dir, turns: p.turns,
        state: p.queued ? 'queued' : p.busy ? 'speaking' : 'idle',
        ...liveOf(p),
      })),
      requirements: this.requirements.map((r) => r.path),
      messageCount: this.messages.length,
      question: question ? { text: clip(question.text), time: question.time } : null,
      recent: spoken.slice(-3).map((m) => ({ from: m.from, text: clip(m.text), time: m.time })),
      pending: this.pending.map((r) => ({ name: r.p.name, kind: r.kind, path: r.path })),
      lastActivity: this.messages.at(-1)?.time || null,
    };
  }

  /**
   * 會議內容要消失或已結案時留下紀錄；沒有 AI 發過言的不記
   * @param {'結案'|'清空'|'關閉會議室'} how
   * @param {string[]} [files] 寫好的決議檔
   */
  recordHistory(how, files = []) {
    const turns = this.messages.filter((m) => m.kind === 'ai').length;
    if (!turns || this.concluded) return;
    const { topic, participants, requirements, messages } = this.snapshot();
    const startedAt = messages[0].time;
    saveReplay(startedAt, { topic, participants, requirements, messages });
    addHistory({
      topic, how, files, turns,
      startedAt, endedAt: Date.now(),
      participants: this.participants.map((p) => ({ name: p.name, engine: ENGINES[p.engine].label, role: p.role, dir: p.dir })),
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

  setTopic(topic) {
    this.topic = String(topic || '').trim();
    this.addMessage(HOST, `議題：${this.topic}`, 'system');
  }

  /**
   * 設定主持人自己寫的原始需求檔：讀進內容、開放所在資料夾讀取，之後每位與會者都必須照它討論
   * @param {string[]|string} list
   */
  setRequirements(list) {
    if (this.running) throw new Error('會議進行中，先按停止再改原始需求檔');
    const raw = (Array.isArray(list) ? list : String(list || '').split(/\r?\n/))
      .map((s) => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    const files = [];
    for (const f of raw) {
      const full = path.resolve(f);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`找不到原始需求檔：${f}`);
      files.push({ path: full, text: fs.readFileSync(full, 'utf8') });
    }
    this.requirements = files;
    const covered = [...access.baseDirs(), ...this.grants];
    for (const dir of new Set(files.map((x) => path.dirname(x.path)))) {
      if (!covered.some((c) => access.isInside(dir, c))) this.grants.push(dir);
    }
    this.addMessage(HOST, files.length
      ? `原始需求檔（與會者必讀，規劃只能從這些檔和主持人親口講的話出發）：\n${files.map((x) => `${x.path}（${x.text.length} 字）`).join('\n')}`
      : '已清除原始需求檔', 'system');
  }

  /**
   * 組出給與會者看的原始需求段落；內容不大就整份附上，太大就列路徑要它自己讀完
   */
  requirementsBlock() {
    if (!this.requirements.length) return '';
    const total = this.requirements.reduce((n, r) => n + r.text.length, 0);
    const rules = [
      '--- 主持人的原始需求（必讀）---',
      '這些檔是主持人自己寫的需求，是這場會議唯一的需求來源。發言與寫文件時：',
      '- 先逐條讀完，再發言；沒讀完不要提方案。',
      '- 原始需求裡有的每一條都要有下落：寫進哪份文件哪一節、或刻意不做（寫理由）、或列為未決。',
      '- 原始需求沒寫、是你或其他 AI 想加的功能，一律標「（AI 提議，待主持人確認）」，不能當成已定案寫進規劃。',
    ];
    if (total <= REQ_INLINE_LIMIT) {
      return [...rules, ...this.requirements.map((r) => `\n### ${r.path}\n${r.text}`), '--- 以上 ---'].join('\n');
    }
    return [...rules, '檔案太大沒有附上全文，發言前用工具把每一份從頭讀到尾：', ...this.requirements.map((r) => `- ${r.path}（${r.text.length} 字）`), '--- 以上 ---'].join('\n');
  }

  /**
   * @param {object} opt
   * @param {string} opt.dir
   * @param {string} [opt.name]
   * @param {string} [opt.sessionId]
   * @param {string} [opt.sessionTitle]
   * @param {'claude'|'agy'|'codex'} [opt.engine]
   * @param {string} [opt.model]
   * @param {string} [opt.modelLabel]
   * @param {string} [opt.advisor]
   * @param {'claude'|'agy'|'codex'} [opt.sessionEngine]
   * @param {string} [opt.summary]
   * @param {object|null} [opt.summaryUsage]
   * @param {string[]} [opt.mcp]
   * @param {string} [opt.role]
   */
  addParticipant({ dir, name, sessionId, sessionTitle, engine = 'claude', model = '', modelLabel = '', advisor = '', sessionEngine, summary = '', summaryUsage = null, mcp: mcpNames = [], role = '' }) {
    if (!ENGINES[engine]) throw new Error(`不支援的 AI：${engine}`);
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`資料夾不存在：${dir}`);
    role = String(role || '').trim();
    const sameDir = this.participants.filter((p) => p.dir.toLowerCase() === String(dir).toLowerCase());
    if (sameDir.length && !role) {
      throw new Error(`這個資料夾已經有 @${sameDir.map((p) => p.name).join('、@')} 了。同一個專案再加一位，要寫「角色職責」（例如：後端，負責資料來源、排程、資料表），不然只是同一個 AI 換個名字，講出來的會一樣`);
    }
    if (sameDir.some((p) => !p.role) && role) {
      throw new Error(`同一個資料夾的 @${sameDir.filter((p) => !p.role).map((p) => p.name).join('、@')} 沒寫角色職責，先把他移出會議、寫好角色再加回來，不然分不出誰負責什麼`);
    }
    const taken = (n) => this.participants.some((p) => p.name.toLowerCase() === n.toLowerCase());
    const tidy = (n) => String(n).trim().replace(/\s+/g, '-').replace(/^@/, '');
    let clean = tidy(name || path.basename(dir));
    if (!clean) throw new Error('與會名稱不能空白');
    if (taken(clean) && name) throw new Error(`已經有 @${clean} 了`);
    if (taken(clean)) {
      const base = `${clean}-${engine}`;
      clean = base;
      for (let i = 2; taken(clean); i++) clean = `${base}-${i}`;
    }
    if (sessionId && !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('session id 格式不對');
    const usage = usageLib.normalize(summaryUsage || {});
    this.participants.push({
      id: crypto.randomUUID(), name: clean, dir, engine,
      model: model || '', modelLabel: modelLabel || model || '預設', advisor: advisor || '',
      sourceSession: null, sourceTitle: sessionId ? sessionTitle || sessionId : '',
      sourceEngine: sessionId ? sessionEngine : null, summary: sessionId ? summary : '',
      mcp: mcpNames, meetingSession: null, seen: 0, busy: false, turns: 0, usage, role, reqSent: '', ownIds: new Set(),
    });
    this.usage = usageLib.add(this.usage, usage);
    const from = sessionId ? `帶入對話摘要：${sessionTitle || sessionId}${sessionEngine && sessionEngine !== engine ? `（${ENGINES[sessionEngine].label} 的對話）` : ''}` : '新 session';
    const how = [role ? `角色：${role}` : '', from, `模型：${modelLabel || model || '預設'}`, advisor ? `Advisor：${advisor}` : '', mcpNames.length ? `MCP：${mcpNames.join('、')}` : ''].filter(Boolean).join('，');
    this.addMessage(HOST, `@${clean}（${ENGINES[engine].label}）加入會議（${how}）`, 'system');
    if (isCodexScratch(dir)) {
      this.addMessage(HOST, `注意：@${clean} 的資料夾 ${dir} 是 Codex 聊天用的暫存資料夾，不是專案本身，它讀不到專案的程式和文件。要討論專案就移出會議，資料夾改填專案路徑再加入`, 'system');
    }
  }

  removeParticipant(id) {
    const p = this.participants.find((x) => x.id === id);
    if (!p) return;
    if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
    this.dropSession(p);
    this.pending = this.pending.filter((r) => r.p !== p);
    this.participants = this.participants.filter((x) => x !== p);
    this.addMessage(HOST, `@${p.name} 離開會議`, 'system');
  }

  /**
   * 與會者換新對話：丟掉舊 session，下一次發言只帶規則、這場寫過的報告檔與換之後的新訊息
   * @param {string} key 與會者 id 或名稱
   */
  freshSession(key) {
    const name = String(key || '').replace(/^@/, '');
    const p = this.participants.find((x) => x.id === key || x.name === name);
    if (!p) throw new Error('找不到這位與會者');
    if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
    if (!p.meetingSession) throw new Error(`@${p.name} 目前就是新對話，不用換`);
    const files = [...new Set(this.reports.map((r) => r.file))].filter((file) => fs.existsSync(file));
    if (!files.length) throw new Error(`這場還沒有人寫過報告檔，換新對話後 @${p.name} 會不記得前面的討論。先請他把目前進度用 <<<WRITE>>> 寫成報告再換`);
    this.dropSession(p);
    p.seen = this.messages.length;
    p.handoff = files;
    this.addMessage(HOST, `@${p.name} 換成新對話，下次發言先讀報告接續：${files.join('、')}`, 'system');
  }

  dropSession(p) {
    if (p.meetingSession && this.createdSessions.has(p.meetingSession)) {
      ENGINES[this.createdSessions.get(p.meetingSession)].remove(p.meetingSession);
      this.createdSessions.delete(p.meetingSession);
    }
    p.meetingSession = null;
    p.handoff = null;
    p.costTotal = null;
    p.lastContext = null;
    p.contextWindow = null;
    p.seen = 0;
    p.reqSent = '';
    p.ownIds.clear();
  }

  clear() {
    if (this.running) throw new Error('會議進行中，先按停止');
    this.recordHistory('清空');
    this.concluded = false;
    for (const p of this.participants) {
      this.dropSession(p);
      p.turns = 0;
      p.usage = usageLib.normalize({});
    }
    this.messages = [];
    this.pending = [];
    this.reports = [];
    this.followUps = [];
    this.blindUntil = null;
    this.usage = usageLib.normalize({});
    this.emit();
  }

  /**
   * 這位與會者除了自己的專案資料夾以外還能讀的資料夾：常駐白名單加上這場會議主持人貼過的
   * @param {object} p
   */
  readableDirs(p) {
    return [...access.baseDirs(), ...this.grants].filter((d, i, all) =>
      !access.isInside(d, p.dir) && all.findIndex((x) => x.toLowerCase() === d.toLowerCase()) === i);
  }

  /**
   * 主持人訊息裡貼的資料夾路徑自動開放給這場會議讀取
   * @param {string} text
   */
  grantFrom(text) {
    const { found, missing, roots } = access.pathsIn(text);
    const covered = [...access.baseDirs(), ...this.grants];
    const added = found.filter((d) => !covered.some((c) => access.isInside(d, c)));
    this.grants.push(...added);
    const notes = [];
    if (added.length) notes.push(`已開放這場會議的與會者讀取：${added.join('、')}（只能讀，不能改）`);
    if (missing.length) notes.push(`找不到這些路徑，沒有開放：${missing.join('、')}`);
    if (roots.length) notes.push(`整顆磁碟不開放，請貼到資料夾層級：${roots.join('、')}`);
    if (notes.length) this.addMessage(HOST, notes.join('\n'), 'system');
  }

  /**
   * @param {string} dir
   */
  revokeGrant(dir) {
    const same = (d) => d.toLowerCase() === String(dir).toLowerCase();
    const before = this.grants.length + this.writeGrants.length;
    this.grants = this.grants.filter((d) => !same(d));
    this.writeGrants = this.writeGrants.filter((d) => !same(d));
    if (this.grants.length + this.writeGrants.length !== before) this.addMessage(HOST, `已收回這場會議的權限：${dir}`, 'system');
  }

  /**
   * 不用問主持人就能代寫 .md 的資料夾：會議室自己替這個專案開的資料夾，加上這場會議允許過的；專案資料夾本身一律要問
   * @param {object} p
   */
  writableDirs(p) {
    return [meetingsDirFor(p.dir), ...this.writeGrants];
  }

  /**
   * 處理 AI 回答裡的讀寫申請：能直接寫的就寫，其他的排進待批准清單；回傳要顯示在會議裡的文字
   * @param {object} p
   * @param {string} text
   */
  handleRequests(p, text) {
    const { reads, writes } = access.parseRequests(text);
    let shown = text;
    for (const w of writes) {
      let note;
      try {
        const file = access.resolveTarget(w.raw, meetingsDirFor(p.dir));
        if (this.writableDirs(p).some((d) => access.isInside(file, d))) {
          access.writeMd(file, w.content);
          this.reports.push({ name: p.name, file });
          note = `（已寫入 ${file}）`;
          this.addMessage(HOST, `@${p.name} 寫入了 ${file}`, 'system');
        } else {
          this.pending.push({ id: crypto.randomUUID(), p, kind: 'write', path: file, content: w.content, exists: fs.existsSync(file) });
          note = `（申請寫入 ${file}，等主持人同意）`;
        }
      } catch (e) {
        note = `（寫入被拒：${e.message}）`;
      }
      shown = shown.replace(w.block, note);
    }
    for (const r of reads) {
      let note;
      const dir = access.resolveExistingDir(r.raw, p.dir);
      if (!dir) note = `（申請讀取 ${r.raw}，但這個資料夾不存在）`;
      else if (access.isInside(dir, p.dir) || this.readableDirs(p).some((d) => access.isInside(dir, d))) note = `（${dir} 本來就能讀）`;
      else {
        if (!this.pending.some((x) => x.kind === 'read' && x.p === p && x.path.toLowerCase() === dir.toLowerCase())) {
          this.pending.push({ id: crypto.randomUUID(), p, kind: 'read', path: dir, content: null, exists: true });
        }
        note = `（申請讀取 ${dir}，等主持人同意）`;
      }
      shown = shown.replace(r.block, note);
    }
    return shown.trim();
  }

  /**
   * 主持人在權限框按下的決定
   * @param {string} id
   * @param {'session'|'once'|'deny'} decision
   */
  decide(id, decision) {
    const r = this.pending.find((x) => x.id === id);
    if (!r) throw new Error('這個申請已經處理過了');
    this.pending = this.pending.filter((x) => x !== r);
    const p = r.p;
    const alive = this.participants.includes(p);
    if (decision === 'deny') {
      this.addMessage(HOST, `主持人拒絕 @${p.name} ${r.kind === 'read' ? '讀取' : '寫入'} ${r.path}`, 'system');
      return;
    }
    if (r.kind === 'write') {
      if (decision === 'session') this.writeGrants.push(path.dirname(r.path));
      access.writeMd(r.path, r.content);
      this.reports.push({ name: p.name, file: r.path });
      const scope = decision === 'session' ? `，這場會議之後寫到 ${path.dirname(r.path)} 都不再問` : '';
      this.addMessage(HOST, `主持人同意，@${p.name} 寫入了 ${r.path}${scope}`, 'system');
      return;
    }
    if (decision === 'session') this.grants.push(r.path);
    else p.onceDirs = [...(p.onceDirs || []), r.path];
    this.addMessage(HOST, `主持人允許 @${p.name} 讀取 ${r.path}${decision === 'session' ? '（這場會議都可以）' : '（只限下一次發言）'}`, 'system');
    if (alive) this.followUp(p, `主持人已允許你讀取 ${r.path}，請讀取後接著完成剛才的回答。`);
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
    this.runQueue([item], this.lastOpts).catch((e) => this.addMessage(HOST, e.message, 'error'));
  }

  /**
   * @param {string} text
   * @param {string} [exceptName]
   */
  mentionsIn(text, exceptName) {
    const names = this.participants.map((p) => p.name).sort((a, b) => b.length - a.length);
    const found = [];
    for (const name of names) {
      const re = new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i');
      if (re.test(text) && name !== exceptName) found.push(this.participants.find((p) => p.name === name));
    }
    return found;
  }

  /**
   * 發言者在逐字稿裡的標示；主持人貼上別的 AI 寫的內容另外標明
   * @param {{from: string, pasted?: boolean}} m
   */
  speakerLabel(m) {
    if (m.from !== HOST) return '@' + m.from;
    return m.pasted ? PASTED_LABEL : HOST;
  }

  /**
   * @param {object} p
   * @param {string} length
   * @param {string} [calledBy]
   * @param {string} [note]
   * @param {number} [until] 只給看到第幾則為止；不給就看到最新
   */
  buildPrompt(p, length, calledBy, note, until = this.messages.length) {
    const others = this.participants.filter((x) => x !== p).map((x) => `@${x.name}（${x.dir}）`).join('、') || '（目前沒有其他專案）';
    const fresh = this.messages.slice(p.seen, until).filter((m) => m.kind !== 'error' && !p.ownIds.has(m.id));
    let lines = fresh.map((m) => `[${this.speakerLabel(m)}] ${m.text}`).join('\n\n');
    const max = ENGINES[p.engine].maxTranscript;
    const readable = [...this.readableDirs(p), ...(p.onceDirs || [])];
    const writable = this.writableDirs(p);
    const accessKey = [...readable, '>', ...writable].join('|').toLowerCase();
    const accessLine = [
      readable.length
        ? `除了你的專案資料夾，你也可以讀這些資料夾：${readable.join('、')}`
        : '目前除了你的專案資料夾，沒有開放其他資料夾。',
      `不用問主持人就能寫 .md 的資料夾：${writable.join('、')}`,
    ].join('\n');
    const accessChanged = p.seen > 0 && accessKey !== (p.accessKey || '');
    p.accessKey = accessKey;
    const reqKey = this.requirements.map((r) => `${r.path}:${r.text.length}`).join('|');
    const reqBlock = reqKey !== p.reqSent ? this.requirementsBlock() : '';
    const reqCleared = !reqKey && p.reqSent;
    p.reqSent = reqKey;
    if (lines.length > max) lines = '（較早的內容太長已省略）\n\n' + lines.slice(-max);
    const owed = kpi.unansweredFor(this.messages.slice(0, until), p.name);
    const owedLine = owed.length ? `還有別人對你提的意見你沒回：${owed.join('、')}。這次發言每一條都用「【回應 O編號：採納／不採納】」回覆。` : '';
    const handoffBlock = p.handoff
      ? ['', '你剛換成新對話接續這場會議，前面的討論不會再整段給你。先讀下面這些會議中寫的報告檔接上進度，再回答；報告沒寫到的細節讀檔確認或問主持人，不要猜：', ...p.handoff.map((file) => `- ${file}`)].join('\n')
      : '';
    const head = p.seen === 0 || p.handoff
      ? [
        `【會議室】你現在以 @${p.name} 的身分參加會議，代表專案資料夾 ${p.dir}。主持人是使用者。`,
        p.role ? `你的角色：${p.role}。只從這個角色負責的範圍發言和寫文件；同一個資料夾還有其他角色，他們負責的事你不要代答，需要時 @ 他們。` : '',
        `其他與會者：${others}`,
        '規則：',
        ENGINES[p.engine].toolRule,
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
        '- 改變你自己先前的立場時，單獨一行寫「【改立場】原本…，現在…，依據：檔案:行號或實測結果」。',
        '- 只有主持人能決定結案。你沒有新內容時就回一句「無補充」，不要 @ 別人、不要喊「同意結案」「請主持人結案」。',
        '- 不要為了收尾說「無待決事項」：資料從哪裡來、會不會被限流、排程怎麼跑、要不要做某功能，只要還沒經主持人親口確認，就是未決。',
        '- 說明流程、呼叫順序、資料流或分工時，可以附一張 Mermaid 圖（用 ```mermaid 包起來，例如 flowchart TD 或 sequenceDiagram），會議室會畫成圖；節點文字有括號或特殊符號時用雙引號包起來，只畫你查證過的內容。',
        handoffBlock,
        p.summary ? `\n你先前在這個專案有一段工作對話（${p.sourceTitle}），以下是它的摘要，當作你自己的工作脈絡；摘要沒寫到的細節，需要時再讀檔確認，不要猜：\n--- 舊對話摘要 ---\n${p.summary}\n--- 以上 ---` : '',
      ].filter(Boolean).join('\n')
      : [`【會議室】你是 @${p.name}${p.role ? `（角色：${p.role}）` : ''}，會議繼續進行。`, accessChanged ? `資料夾權限有變動：\n${accessLine}` : ''].filter(Boolean).join('\n');
    return [
      head,
      reqBlock || (reqCleared ? '主持人已清除原始需求檔，之前附的原始需求不再適用。' : ''),
      this.topic ? `議題：${this.topic}` : '',
      `回答長度：${LENGTH_RULES[length] || LENGTH_RULES.brief}（只限你在會議裡的發言；代寫的 .md 檔內容不受這個限制，照文件寫法寫完整）`,
      fresh.length ? `--- 你上次發言後的會議內容 ---\n${lines}\n--- 以上 ---` : '',
      owedLine,
      note || (calledBy ? `現在輪到你發言（@${calledBy} 點名你）。` : '現在輪到你發言。'),
    ].filter(Boolean).join('\n\n');
  }

  /**
   * @param {object} p
   * @param {string} prompt
   */
  async callAi(p, prompt) {
    const remember = (id) => {
      if (id && !p.meetingSession) {
        p.meetingSession = id;
        this.createdSessions.set(id, p.engine);
      }
    };
    const fresh = !p.meetingSession;
    const once = p.onceDirs || [];
    p.onceDirs = [];
    let child = null;
    try {
      const res = await withSlot(() => ENGINES[p.engine].run({
        cwd: p.dir, prompt,
        model: p.model || undefined, advisor: p.advisor || undefined,
        addDirs: [...this.readableDirs(p), ...once],
        mcpArgs: mcp.argsFor(p.engine, p.dir, p.mcp),
        resumeId: p.meetingSession,
        forkFrom: p.sourceSession,
        onSpawn: (c) => { child = c; this.children.add(c); },
        onActivity: (text) => {
          if (p.activity === text) return;
          p.activity = text;
          p.activitySince = Date.now();
          this.emit();
        },
      }), {
        onQueue: (waiting) => { p.queued = waiting; this.updateStatus(); this.emit(); },
        isCancelled: () => this.stopRequested,
      });
      remember(res.sessionId);
      const raw = res.usage || {};
      if (raw.costTotal != null) {
        const before = fresh ? usageLib.sourceCostTotal(p.engine, p.sourceSession) : (p.costTotal ?? 0);
        raw.costUsd = Math.max(0, raw.costTotal - before);
        p.costTotal = raw.costTotal;
      }
      if (raw.lastContext != null) {
        p.lastContext = raw.lastContext;
        p.contextWindow = raw.contextWindow || null;
      }
      const usage = usageLib.normalize(raw);
      p.usage = usageLib.add(p.usage, usage);
      this.usage = usageLib.add(this.usage, usage);
      return { text: res.text, usage };
    } catch (e) {
      remember(e.sessionId);
      throw e;
    } finally {
      this.children.delete(child);
      p.activity = '';
      p.activitySince = 0;
    }
  }

  /**
   * 用目前正在發言的人組出狀態列文字
   */
  updateStatus() {
    const names = (list) => list.map((x) => '@' + x.name).join('、');
    const busy = this.participants.filter((x) => x.busy);
    const queued = busy.filter((x) => x.queued);
    const thinking = busy.filter((x) => !x.queued);
    this.status = [
      thinking.length ? `${names(thinking)} 思考中…` : '',
      queued.length ? `${names(queued)} 排隊中（全部會議室合計最多 ${MAX_SPEAKING} 個 AI 同時講話）` : '',
    ].filter(Boolean).join('　');
  }

  /**
   * @param {object} p
   * @param {string} prompt
   * @param {number} [until] 這次發言只看到第幾則；之後的訊息下次再給他看
   */
  async speak(p, prompt, until) {
    p.busy = true;
    p.busySince = Date.now();
    this.updateStatus();
    this.emit();
    try {
      const { text, usage } = await this.callAi(p, prompt);
      p.turns += 1;
      const msg = { id: crypto.randomUUID(), from: p.name, text: '', kind: 'ai', time: Date.now(), usage: usage || null };
      this.messages.push(msg);
      msg.text = kpi.tagObjections(this.messages, this.handleRequests(p, text), this.participants.map((x) => x.name)) || '（沒有回答）';
      this.emit();
      p.ownIds.add(msg.id);
      p.seen = until ?? this.messages.length;
      p.handoff = null;
      return msg.text;
    } catch (e) {
      if (!p.meetingSession) p.reqSent = '';
      this.addMessage(p.name, this.stopRequested ? '已停止' : `發言失敗：${e.message}`, 'error');
      return null;
    } finally {
      p.busy = false;
      this.updateStatus();
      this.emit();
    }
  }

  /**
   * @param {object} opt
   * @param {string} opt.text
   * @param {'relay'|'direct'|'blind'} opt.mode blind＝同時作答，互相看不到這一輪的答案
   * @param {string} opt.length
   * @param {number} opt.rounds
   * @param {number} opt.maxTurns
   * @param {boolean} [opt.pasted]
   */
  async send({ text, mode, length, rounds, maxTurns, pasted = false }) {
    if (this.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    if (!this.participants.length) throw new Error('還沒有與會者，先從左邊加入專案');
    const body = kpi.tagObjections(this.messages, String(text || '').trim(), this.participants.map((x) => x.name));
    if (!body) throw new Error('請輸入內容');

    this.concluded = false;
    this.addMessage(HOST, body, 'host', null, pasted ? { pasted: true } : {});
    this.grantFrom(body);
    const targets = this.mentionsIn(body);
    const firstRound = targets.length ? targets : [...this.participants];
    const queue = [];
    for (let r = 0; r < Math.max(1, rounds || 1); r++) {
      for (const p of firstRound) queue.push({ p, calledBy: null });
    }

    this.lastOpts = { mode, length, maxTurns };
    this.blindUntil = null;
    if (mode === 'blind') {
      await this.runBlind(firstRound, this.lastOpts);
      return;
    }
    await this.runQueue(queue, this.lastOpts);
  }

  /**
   * 同時叫與會者發言，每位都只看到發問為止的內容，彼此的答案下一輪才看得到
   * @param {object[]} people
   * @param {{length: string, maxTurns: number}} opt
   */
  async runBlind(people, { length, maxTurns }) {
    const limit = Math.max(1, maxTurns || 8);
    const until = this.messages.length;
    this.running = true;
    this.stopRequested = false;
    this.blindUntil = until;
    try {
      const skipped = people.slice(limit);
      if (skipped.length) this.addMessage(HOST, `已達本次發言上限 ${limit} 次，這一輪沒有叫到：${skipped.map((p) => '@' + p.name).join('、')}`, 'system');
      let wave = people.slice(0, limit).map((p) => ({ p }));
      let spoken = 0;
      while (wave.length && !this.stopRequested) {
        await Promise.all(wave.map(({ p, note }) =>
          this.speak(p, this.buildPrompt(p, length, null, [note, BLIND_RULE].filter(Boolean).join('\n'), until), until)));
        spoken += wave.length;
        wave = this.followUps.splice(0, Math.max(0, limit - spoken)).filter(({ p }) => this.participants.includes(p));
      }
      if (this.stopRequested) this.addMessage(HOST, '主持人停止了這一輪', 'system');
    } finally {
      this.followUps = [];
      this.running = false;
      this.stopRequested = false;
      this.emit();
    }
  }

  /**
   * 依序叫與會者發言；權限批准後的接續發言會插到最前面
   * @param {{p: object, calledBy: string|null, note?: string}[]} queue
   * @param {{mode: string, length: string, maxTurns: number}} opt
   */
  async runQueue(queue, { mode, length, maxTurns }) {
    if (this.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    this.running = true;
    this.stopRequested = false;
    let spoken = 0;
    let echoStreak = 0;
    const limit = Math.max(1, maxTurns || 8);
    try {
      for (;;) {
        if (this.followUps.length) queue.unshift(...this.followUps.splice(0));
        if (!queue.length || this.stopRequested) break;
        if (spoken >= limit) {
          this.addMessage(HOST, `已達本次發言上限 ${limit} 次，自動轉問暫停。還沒輪到的：${[...new Set(queue.map((q) => '@' + q.p.name))].join('、')}`, 'system');
          break;
        }
        const { p, calledBy, note } = queue.shift();
        if (!this.participants.includes(p)) continue;
        const until = note && this.blindUntil != null ? this.blindUntil : undefined;
        const answer = await this.speak(p, this.buildPrompt(p, length, calledBy, until ? `${note}\n${BLIND_RULE}` : note, until), until);
        spoken += 1;
        const echo = answer && isEchoOnly(answer);
        echoStreak = echo ? echoStreak + 1 : 0;
        if (echoStreak >= 2) {
          this.addMessage(HOST, '連續兩則發言都只是附和或請結案，沒有新內容，這輪先停。要結案請按「結束會議並寫入決議」；還有沒定的事就直接點名問', 'system');
          break;
        }
        if (answer && !echo && mode === 'relay') {
          for (const t of this.mentionsIn(answer, p.name)) {
            if (!queue.some((q) => q.p === t)) queue.push({ p: t, calledBy: p.name });
          }
        }
      }
      if (this.stopRequested) this.addMessage(HOST, '主持人停止了這一輪', 'system');
    } finally {
      this.running = false;
      this.stopRequested = false;
      this.emit();
    }
  }

  stop() {
    this.stopRequested = true;
    for (const child of this.children) killTree(child);
  }

  toMarkdown() {
    const when = new Date().toLocaleString('zh-TW', { hour12: false });
    const people = this.participants.map((p) => `- @${p.name}（${ENGINES[p.engine].label}，模型：${p.modelLabel}${p.role ? `，角色：${p.role}` : ''}）：${p.dir}`).join('\n');
    const body = this.messages
      .filter((m) => m.kind !== 'error')
      .map((m) => {
        const t = new Date(m.time).toLocaleTimeString('zh-TW', { hour12: false });
        return m.kind === 'system'
          ? `> ${t} ${m.text}`
          : `### ${this.speakerLabel(m)}（${t}）\n\n${m.text}`;
      })
      .join('\n\n');
    const reqs = this.requirements.length ? `\n\n## 原始需求檔\n\n${this.requirements.map((r) => `- ${r.path}`).join('\n')}` : '';
    return `# 會議紀錄：${this.topic || '（未設定議題）'}\n\n時間：${when}\n\n## 與會者\n\n${people}${reqs}\n\n## 發言\n\n${body}\n`;
  }

  /**
   * @param {boolean} [cleanup]
   */
  async end(cleanup = true) {
    if (this.running) throw new Error('會議還在進行，先按停止');
    if (!this.participants.length) throw new Error('沒有與會者');
    this.running = true;
    this.stopRequested = false;
    this.blindUntil = null;
    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fileStamp = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}`;
    const safeTopic = (this.topic || '會議').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
    const transcript = this.toMarkdown();
    const stats = kpi.computeKpi(this.messages);
    const openObjections = stats.unanswered.length
      ? `這些審查意見到結案都沒人回（或回了不採納卻沒寫理由），跟你有關的要列進「未決事項」：\n${stats.unanswered.map((o) => `- ${o.id}（@${o.from} → @${o.to}）${o.text}`).join('\n')}`
      : '';
    const written = [];
    try {
      for (const p of [...this.participants]) {
        if (this.stopRequested) break;
        const fresh = this.buildPrompt(p, 'normal').split('現在輪到你發言')[0];
        const hasReq = this.requirements.length > 0;
        const prompt = [
          fresh,
          `會議結束了。請整理「跟你${p.role ? `這個角色（${p.role}）` : '這個專案'}有關」的決議與待辦，只輸出 Markdown 內容，不要前言。`,
          '決議只能寫主持人親口同意過的事；AI 自己提的、主持人沒表態的，放「AI 提議」那一節，不准混進決議或待辦。',
          openObjections,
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
        this.status = `@${p.name} 整理決議中…`;
        p.busy = true;
        this.emit();
        let summary;
        try {
          summary = (await this.callAi(p, prompt)).text;
        } catch (e) {
          summary = `（整理失敗：${e.message}）`;
        } finally {
          p.busy = false;
        }
        const outDir = meetingsDirFor(p.dir);
        fs.mkdirSync(outDir, { recursive: true });
        const safeName = p.name.replace(/[\\/:*?"<>|\s]+/g, '_');
        const file = path.join(outDir, `${fileStamp}_${safeTopic}_${safeName}.md`);
        const doc = [
          `# 會議決議：${this.topic || '（未設定議題）'}`,
          `- 時間：${stamp.toLocaleString('zh-TW', { hour12: false })}`,
          `- 專案資料夾：${p.dir}`,
          `- 本專案身分：@${p.name}${p.role ? `（角色：${p.role}）` : ''}`,
          `- 與會者：${this.participants.map((x) => '@' + x.name).join('、')}`,
          this.requirements.length ? `- 原始需求檔：${this.requirements.map((r) => r.path).join('、')}` : '- 原始需求檔：這場會議沒有指定，決議沒有跟原始需求逐條對過',
          '- 狀態：草稿。主持人讀過、確認決議與未決事項之前，這份不是需求；「AI 提議」一節在主持人點頭前不准實作',
          '',
          kpi.renderKpi(stats, kpi.docStats(summary), stamp),
          '',
          summary,
          '',
          '---',
          '',
          '<details><summary>會議全文</summary>',
          '',
          transcript.replace(/^# /m, '## '),
          '</details>',
          '',
        ].join('\n');
        fs.writeFileSync(file, doc, 'utf8');
        written.push({ name: p.name, file });
      }
      if (written.length === this.participants.length) {
        this.recordHistory('結案', written.map((w) => w.file));
        this.concluded = true;
      }
      for (const w of written) this.addMessage(HOST, `@${w.name} 的決議已寫入 ${w.file}`, 'system');
      if (cleanup) {
        for (const p of this.participants) this.dropSession(p);
      }
    } finally {
      this.running = false;
      this.status = '';
      this.emit();
    }
    return written;
  }

  cleanupAll() {
    for (const [id, engine] of this.createdSessions) ENGINES[engine].remove(id);
    this.createdSessions.clear();
  }
}

module.exports = { Meeting, HOST, ENGINES, isEchoOnly };
