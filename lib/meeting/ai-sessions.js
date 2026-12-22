const { killTree } = require('../infra/proc');
const usageLib = require('../ai/usage');

/**
 * 替與會者呼叫各家 AI，並記住會議產生的暫時對話，散會時才清得乾淨
 */
class AiSessions {
  /**
   * @param {object} deps
   * @param {{get: (id: string) => import('../providers').Provider}} deps.providers
   * @param {{withSlot: Function}} deps.slots
   */
  constructor({ providers, slots }) {
    this.providers = providers;
    this.slots = slots;
    this.created = new Map();
    this.children = new Set();
  }

  /**
   * 接手這些人已經有的暫時對話，散會時才會一起刪掉
   * @param {{engine: string, meetingSession: string|null}[]} people
   */
  adopt(people) {
    for (const p of people) if (p.meetingSession) this.created.set(p.meetingSession, p.engine);
  }

  /** 會議產生的對話編號，列專案時要藏起來 */
  ids() {
    return new Set(this.created.keys());
  }

  /**
   * @param {object} p
   * @param {string} prompt
   * @param {object} opt
   * @param {string[]} opt.readable
   * @param {boolean} [opt.autoCompact] 對話太長時讓那家 AI 自動壓縮
   * @param {() => boolean} opt.isCancelled
   * @param {() => void} opt.onChange 這位與會者的排隊或動作有變
   * @returns {Promise<{text: string, usage: object, compacted: boolean}>}
   */
  async call(p, prompt, { readable, autoCompact = false, isCancelled, onChange }) {
    const provider = this.providers.get(p.engine);
    const remember = (id) => {
      if (id && !p.meetingSession) {
        p.meetingSession = id;
        this.created.set(id, p.engine);
      }
    };
    const fresh = !p.meetingSession;
    const once = p.onceDirs || [];
    p.onceDirs = [];
    let child = null;
    try {
      const res = await this.slots.withSlot(() => this.timed(p, onChange, () => provider.run({
        cwd: p.dir, prompt,
        model: p.model || undefined,
        addDirs: [...readable, ...once],
        mcpArgs: provider.mcp.argsFor(p.dir, p.mcp),
        resumeId: p.meetingSession,
        autoCompact,
        onSpawn: (c) => { child = c; this.children.add(c); },
        onActivity: (text) => {
          if (p.activity === text) return;
          p.activity = text;
          p.activitySince = Date.now();
          onChange();
        },
      })), {
        onQueue: (waiting) => { p.queued = waiting; onChange(); },
        isCancelled,
      });
      remember(res.sessionId);
      return { text: res.text, usage: this.meter(p, res.usage || {}, fresh), compacted: Boolean(res.compacted) };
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
   * 累計真正在作答的時間；要在輪到他之後才起算，排隊不算
   * @param {object} p
   * @param {() => void} onChange
   * @param {() => Promise<any>} job
   */
  async timed(p, onChange, job) {
    p.activeSince = Date.now();
    onChange();
    try {
      return await job();
    } finally {
      p.activeMs = (p.activeMs || 0) + Date.now() - p.activeSince;
      p.activeSince = 0;
    }
  }

  /**
   * 記這次的上下文大小與花費；CLI 回報的花費是整個對話的累計，要扣掉上一次的
   * @param {object} p
   * @param {object} raw
   * @param {boolean} fresh
   */
  meter(p, raw, fresh) {
    let { costUsd } = raw;
    if (raw.costTotal != null) {
      costUsd = Math.max(0, raw.costTotal - (fresh ? 0 : p.costTotal ?? 0));
      p.costTotal = raw.costTotal;
    }
    if (raw.model) p.actualModel = raw.model;
    if (raw.lastContext != null) {
      p.lastContext = raw.lastContext;
      p.contextWindow = raw.contextWindow || null;
    }
    const usage = usageLib.normalize({ ...raw, costUsd });
    p.usage = usageLib.add(p.usage, usage);
    return usage;
  }

  /**
   * 刪掉這位與會者的會議對話，下次發言重新開始
   * @param {object} p
   */
  drop(p) {
    const engine = this.created.get(p.meetingSession);
    if (engine) {
      this.providers.get(engine).deleteSession(p.meetingSession);
      this.created.delete(p.meetingSession);
    }
    Object.assign(p, { meetingSession: null, handoff: null, costTotal: null, lastContext: null, contextWindow: null, seen: 0, reqSent: '', rules: '', compacted: false });
    p.ownIds.clear();
  }

  dropAll() {
    for (const [id, engine] of this.created) this.providers.get(engine).deleteSession(id);
    this.created.clear();
  }

  stopAll() {
    for (const child of this.children) killTree(child);
  }
}

module.exports = { AiSessions };
