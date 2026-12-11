const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runClaude } = require('./claude');
const { deleteSession } = require('./sessions');
const { runAgy, deleteConversation, PROMPT_HINT } = require('./agy');
const codex = require('./codex');
const { binPath } = require('./engines');
const usageLib = require('./usage');
const access = require('./access');
const mcp = require('./mcp');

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
    this.currentChild = null;
    this.status = '';
    this.createdSessions = new Map();
    this.usage = usageLib.normalize({});
    this.grants = [];
    this.writeGrants = [];
    this.pending = [];
    this.followUps = [];
    this.lastOpts = { mode: 'direct', length: 'brief', maxTurns: 8 };
  }

  snapshot() {
    return {
      topic: this.topic,
      running: this.running,
      status: this.status,
      participants: this.participants.map((p) => ({
        id: p.id, name: p.name, dir: p.dir, engine: p.engine, sourceSession: p.sourceSession,
        model: p.model, modelLabel: p.modelLabel, advisor: p.advisor, sourceEngine: p.sourceEngine, mcp: p.mcp,
        sourceTitle: p.sourceTitle, busy: p.busy, turns: p.turns, usage: p.usage,
      })),
      messages: this.messages,
      usage: this.usage,
      access: { base: access.baseDirs(), granted: this.grants, writable: this.writeGrants },
      pending: this.pending.map((r) => ({
        id: r.id, name: r.p.name, kind: r.kind, path: r.path, exists: r.exists,
        content: r.content == null ? null : r.content.slice(0, 20000),
      })),
    };
  }

  emit() {
    this.onChange(this.snapshot());
  }

  /**
   * @param {string} from
   * @param {string} text
   * @param {'host'|'ai'|'system'|'error'} kind
   */
  addMessage(from, text, kind, usage) {
    this.messages.push({ id: crypto.randomUUID(), from, text, kind, time: Date.now(), usage: usage || null });
    this.emit();
  }

  setTopic(topic) {
    this.topic = String(topic || '').trim();
    this.addMessage(HOST, `議題：${this.topic}`, 'system');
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
   */
  addParticipant({ dir, name, sessionId, sessionTitle, engine = 'claude', model = '', modelLabel = '', advisor = '', sessionEngine, summary = '', summaryUsage = null, mcp: mcpNames = [] }) {
    if (!ENGINES[engine]) throw new Error(`不支援的 AI：${engine}`);
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`資料夾不存在：${dir}`);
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
      mcp: mcpNames, meetingSession: null, seen: 0, busy: false, turns: 0, usage,
    });
    this.usage = usageLib.add(this.usage, usage);
    const from = sessionId ? `帶入對話摘要：${sessionTitle || sessionId}${sessionEngine && sessionEngine !== engine ? `（${ENGINES[sessionEngine].label} 的對話）` : ''}` : '新 session';
    const how = [from, `模型：${modelLabel || model || '預設'}`, advisor ? `Advisor：${advisor}` : '', mcpNames.length ? `MCP：${mcpNames.join('、')}` : ''].filter(Boolean).join('，');
    this.addMessage(HOST, `@${clean}（${ENGINES[engine].label}）加入會議（${how}）`, 'system');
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

  dropSession(p) {
    if (p.meetingSession && this.createdSessions.has(p.meetingSession)) {
      ENGINES[this.createdSessions.get(p.meetingSession)].remove(p.meetingSession);
      this.createdSessions.delete(p.meetingSession);
    }
    p.meetingSession = null;
    p.costTotal = null;
    p.seen = 0;
  }

  clear() {
    if (this.running) throw new Error('會議進行中，先按停止');
    for (const p of this.participants) {
      this.dropSession(p);
      p.turns = 0;
      p.usage = usageLib.normalize({});
    }
    this.messages = [];
    this.pending = [];
    this.followUps = [];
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
   * 不用問主持人就能代寫 .md 的資料夾：自己專案的 docs 加上這場會議允許過的
   * @param {object} p
   */
  writableDirs(p) {
    return [path.join(p.dir, 'docs'), ...this.writeGrants];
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
        const file = access.resolveTarget(w.raw, p.dir);
        if (this.writableDirs(p).some((d) => access.isInside(file, d))) {
          access.writeMd(file, w.content);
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
   * @param {object} p
   * @param {string} length
   * @param {string} [calledBy]
   * @param {string} [note]
   */
  buildPrompt(p, length, calledBy, note) {
    const others = this.participants.filter((x) => x !== p).map((x) => `@${x.name}（${x.dir}）`).join('、') || '（目前沒有其他專案）';
    const fresh = this.messages.slice(p.seen).filter((m) => m.kind !== 'error');
    let lines = fresh.map((m) => `[${m.from === HOST ? HOST : '@' + m.from}] ${m.text}`).join('\n\n');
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
    if (lines.length > max) lines = '（較早的內容太長已省略）\n\n' + lines.slice(-max);
    const head = p.seen === 0
      ? [
        `【會議室】你現在以 @${p.name} 的身分參加跨專案會議，代表專案資料夾 ${p.dir}。主持人是使用者。`,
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
        '  寫到上面「不用問」的資料夾會直接寫入；寫到其他地方會先問主持人。只能寫 .md。',
        DOC_RULES,
        '- 用繁體中文回答，只講跟你這個專案有關、你有把握的事，不知道就說不知道。',
        '- 需要別的專案回答時，在回答裡寫「@專案名稱 問題」，系統會轉給對方；不需要就不要 @ 任何人，也不要 @ 自己。',
        '- 回答只寫給會議看的內容，不要寫「我先來讀檔」這類過程。',
        '- 說明流程、呼叫順序、資料流或分工時，可以附一張 Mermaid 圖（用 ```mermaid 包起來，例如 flowchart TD 或 sequenceDiagram），會議室會畫成圖；節點文字有括號或特殊符號時用雙引號包起來，只畫你查證過的內容。',
        p.summary ? `\n你先前在這個專案有一段工作對話（${p.sourceTitle}），以下是它的摘要，當作你自己的工作脈絡；摘要沒寫到的細節，需要時再讀檔確認，不要猜：\n--- 舊對話摘要 ---\n${p.summary}\n--- 以上 ---` : '',
      ].filter(Boolean).join('\n')
      : [`【會議室】你是 @${p.name}，會議繼續進行。`, accessChanged ? `資料夾權限有變動：\n${accessLine}` : ''].filter(Boolean).join('\n');
    return [
      head,
      this.topic ? `議題：${this.topic}` : '',
      `回答長度：${LENGTH_RULES[length] || LENGTH_RULES.brief}（只限你在會議裡的發言；代寫的 .md 檔內容不受這個限制，照文件寫法寫完整）`,
      fresh.length ? `--- 你上次發言後的會議內容 ---\n${lines}\n--- 以上 ---` : '',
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
    try {
      const res = await ENGINES[p.engine].run({
        cwd: p.dir, prompt,
        model: p.model || undefined, advisor: p.advisor || undefined,
        addDirs: [...this.readableDirs(p), ...once],
        mcpArgs: mcp.argsFor(p.engine, p.dir, p.mcp),
        resumeId: p.meetingSession,
        forkFrom: p.sourceSession,
        onSpawn: (child) => { this.currentChild = child; },
      });
      remember(res.sessionId);
      const raw = res.usage || {};
      if (raw.costTotal != null) {
        const before = fresh ? usageLib.sourceCostTotal(p.engine, p.sourceSession) : (p.costTotal ?? 0);
        raw.costUsd = Math.max(0, raw.costTotal - before);
        p.costTotal = raw.costTotal;
      }
      const usage = usageLib.normalize(raw);
      p.usage = usageLib.add(p.usage, usage);
      this.usage = usageLib.add(this.usage, usage);
      return { text: res.text, usage };
    } catch (e) {
      remember(e.sessionId);
      throw e;
    } finally {
      this.currentChild = null;
    }
  }

  /**
   * @param {object} p
   * @param {string} prompt
   */
  async speak(p, prompt) {
    p.busy = true;
    this.status = `@${p.name} 思考中…`;
    this.emit();
    try {
      const { text, usage } = await this.callAi(p, prompt);
      p.turns += 1;
      const msg = { id: crypto.randomUUID(), from: p.name, text: '', kind: 'ai', time: Date.now(), usage: usage || null };
      this.messages.push(msg);
      msg.text = this.handleRequests(p, text) || '（沒有回答）';
      this.emit();
      p.seen = this.messages.length;
      return msg.text;
    } catch (e) {
      this.addMessage(p.name, `發言失敗：${e.message}`, 'error');
      return null;
    } finally {
      p.busy = false;
      this.status = '';
      this.emit();
    }
  }

  /**
   * @param {object} opt
   * @param {string} opt.text
   * @param {'relay'|'direct'} opt.mode
   * @param {string} opt.length
   * @param {number} opt.rounds
   * @param {number} opt.maxTurns
   */
  async send({ text, mode, length, rounds, maxTurns }) {
    if (this.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    if (!this.participants.length) throw new Error('還沒有與會者，先從左邊加入專案');
    const body = String(text || '').trim();
    if (!body) throw new Error('請輸入內容');

    this.addMessage(HOST, body, 'host');
    this.grantFrom(body);
    const targets = this.mentionsIn(body);
    const firstRound = targets.length ? targets : [...this.participants];
    const queue = [];
    for (let r = 0; r < Math.max(1, rounds || 1); r++) {
      for (const p of firstRound) queue.push({ p, calledBy: null });
    }

    this.lastOpts = { mode, length, maxTurns };
    await this.runQueue(queue, this.lastOpts);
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
        const answer = await this.speak(p, this.buildPrompt(p, length, calledBy, note));
        spoken += 1;
        if (answer && mode === 'relay') {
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
    if (this.currentChild) this.currentChild.kill();
  }

  toMarkdown() {
    const when = new Date().toLocaleString('zh-TW', { hour12: false });
    const people = this.participants.map((p) => `- @${p.name}（${ENGINES[p.engine].label}，模型：${p.modelLabel}）：${p.dir}`).join('\n');
    const body = this.messages
      .filter((m) => m.kind !== 'error')
      .map((m) => {
        const t = new Date(m.time).toLocaleTimeString('zh-TW', { hour12: false });
        return m.kind === 'system'
          ? `> ${t} ${m.text}`
          : `### ${m.from === HOST ? HOST : '@' + m.from}（${t}）\n\n${m.text}`;
      })
      .join('\n\n');
    return `# 會議紀錄：${this.topic || '（未設定議題）'}\n\n時間：${when}\n\n## 與會者\n\n${people}\n\n## 發言\n\n${body}\n`;
  }

  /**
   * @param {boolean} [cleanup]
   */
  async end(cleanup = true) {
    if (this.running) throw new Error('會議還在進行，先按停止');
    if (!this.participants.length) throw new Error('沒有與會者');
    this.running = true;
    this.stopRequested = false;
    const stamp = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fileStamp = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}${pad(stamp.getMinutes())}`;
    const safeTopic = (this.topic || '會議').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
    const transcript = this.toMarkdown();
    const written = [];
    try {
      for (const p of [...this.participants]) {
        if (this.stopRequested) break;
        const fresh = this.buildPrompt(p, 'normal').split('現在輪到你發言')[0];
        const prompt = [
          fresh,
          '會議結束了。請整理「跟你這個專案有關」的決議與待辦，只輸出 Markdown 內容，不要前言：',
          '## 決議\n- …\n\n## 流程圖\n（用一張 ```mermaid flowchart 畫出決議後要做的流程與跨專案的先後順序；沒有流程可畫就刪掉這一節）\n\n## 我的待辦\n- [ ] …（寫清楚要改哪個檔案或功能）\n\n## 需要其他專案配合\n- @專案：…（沒有就寫「無」）\n\n## 未決事項\n- …（沒有就寫「無」）',
        ].join('\n\n');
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
        const outDir = path.join(p.dir, 'docs', 'meetings');
        fs.mkdirSync(outDir, { recursive: true });
        const safeName = p.name.replace(/[\\/:*?"<>|\s]+/g, '_');
        const file = path.join(outDir, `${fileStamp}_${safeTopic}_${safeName}.md`);
        const doc = [
          `# 會議決議：${this.topic || '（未設定議題）'}`,
          `- 時間：${stamp.toLocaleString('zh-TW', { hour12: false })}`,
          `- 本專案身分：@${p.name}`,
          `- 與會者：${this.participants.map((x) => '@' + x.name).join('、')}`,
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

module.exports = { Meeting, HOST, ENGINES };
