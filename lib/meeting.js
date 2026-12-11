const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runClaude } = require('./claude');
const { deleteSession } = require('./sessions');
const { runAgy, deleteConversation, PROMPT_HINT } = require('./agy');
const codex = require('./codex');
const { binPath } = require('./engines');
const usageLib = require('./usage');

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
  }

  snapshot() {
    return {
      topic: this.topic,
      running: this.running,
      status: this.status,
      participants: this.participants.map((p) => ({
        id: p.id, name: p.name, dir: p.dir, engine: p.engine, sourceSession: p.sourceSession,
        model: p.model, modelLabel: p.modelLabel, advisor: p.advisor,
        sourceTitle: p.sourceTitle, busy: p.busy, turns: p.turns, usage: p.usage,
      })),
      messages: this.messages,
      usage: this.usage,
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
   */
  addParticipant({ dir, name, sessionId, sessionTitle, engine = 'claude', model = '', modelLabel = '', advisor = '' }) {
    if (!ENGINES[engine]) throw new Error(`不支援的 AI：${engine}`);
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`資料夾不存在：${dir}`);
    const clean = String(name || path.basename(dir)).trim().replace(/\s+/g, '-').replace(/^@/, '');
    if (!clean) throw new Error('與會名稱不能空白');
    if (this.participants.some((p) => p.name.toLowerCase() === clean.toLowerCase())) throw new Error(`已經有 @${clean} 了`);
    if (sessionId && !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('session id 格式不對');
    this.participants.push({
      id: crypto.randomUUID(), name: clean, dir, engine,
      model: model || '', modelLabel: modelLabel || model || '預設', advisor: advisor || '',
      sourceSession: sessionId || null, sourceTitle: sessionTitle || '',
      meetingSession: null, seen: 0, busy: false, turns: 0, usage: usageLib.normalize({}),
    });
    const how = [sessionId ? `帶入對話：${sessionTitle || sessionId}` : '新 session', `模型：${modelLabel || model || '預設'}`, advisor ? `Advisor：${advisor}` : ''].filter(Boolean).join('，');
    this.addMessage(HOST, `@${clean}（${ENGINES[engine].label}）加入會議（${how}）`, 'system');
  }

  removeParticipant(id) {
    const p = this.participants.find((x) => x.id === id);
    if (!p) return;
    if (p.busy) throw new Error(`@${p.name} 正在發言，先按停止`);
    this.dropSession(p);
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
    this.usage = usageLib.normalize({});
    this.emit();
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
   */
  buildPrompt(p, length, calledBy) {
    const others = this.participants.filter((x) => x !== p).map((x) => `@${x.name}（${x.dir}）`).join('、') || '（目前沒有其他專案）';
    const fresh = this.messages.slice(p.seen).filter((m) => m.kind !== 'error');
    let lines = fresh.map((m) => `[${m.from === HOST ? HOST : '@' + m.from}] ${m.text}`).join('\n\n');
    const max = ENGINES[p.engine].maxTranscript;
    if (lines.length > max) lines = '（較早的內容太長已省略）\n\n' + lines.slice(-max);
    const head = p.seen === 0
      ? [
        `【會議室】你現在以 @${p.name} 的身分參加跨專案會議，代表專案資料夾 ${p.dir}。主持人是使用者。`,
        `其他與會者：${others}`,
        '規則：',
        ENGINES[p.engine].toolRule,
        '- 用繁體中文回答，只講跟你這個專案有關、你有把握的事，不知道就說不知道。',
        '- 需要別的專案回答時，在回答裡寫「@專案名稱 問題」，系統會轉給對方；不需要就不要 @ 任何人，也不要 @ 自己。',
        '- 回答只寫給會議看的內容，不要寫「我先來讀檔」這類過程。',
        '- 說明流程、呼叫順序、資料流或分工時，可以附一張 Mermaid 圖（用 ```mermaid 包起來，例如 flowchart TD 或 sequenceDiagram），會議室會畫成圖；節點文字有括號或特殊符號時用雙引號包起來，只畫你查證過的內容。',
      ].join('\n')
      : `【會議室】你是 @${p.name}，會議繼續進行。`;
    return [
      head,
      this.topic ? `議題：${this.topic}` : '',
      `回答長度：${LENGTH_RULES[length] || LENGTH_RULES.brief}`,
      fresh.length ? `--- 你上次發言後的會議內容 ---\n${lines}\n--- 以上 ---` : '',
      calledBy ? `現在輪到你發言（@${calledBy} 點名你）。` : '現在輪到你發言。',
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
    try {
      const res = await ENGINES[p.engine].run({
        cwd: p.dir, prompt,
        model: p.model || undefined, advisor: p.advisor || undefined,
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
      this.addMessage(p.name, text || '（沒有回答）', 'ai', usage);
      p.seen = this.messages.length;
      return text;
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
    const targets = this.mentionsIn(body);
    const firstRound = targets.length ? targets : [...this.participants];
    const queue = [];
    for (let r = 0; r < Math.max(1, rounds || 1); r++) {
      for (const p of firstRound) queue.push({ p, calledBy: null });
    }

    this.running = true;
    this.stopRequested = false;
    let spoken = 0;
    const limit = Math.max(1, maxTurns || 8);
    try {
      while (queue.length && !this.stopRequested) {
        if (spoken >= limit) {
          this.addMessage(HOST, `已達本次發言上限 ${limit} 次，自動轉問暫停。還沒輪到的：${[...new Set(queue.map((q) => '@' + q.p.name))].join('、')}`, 'system');
          break;
        }
        const { p, calledBy } = queue.shift();
        if (!this.participants.includes(p)) continue;
        const answer = await this.speak(p, this.buildPrompt(p, length, calledBy));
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

module.exports = { Meeting, HOST };
