const fs = require('fs');
const os = require('os');
const path = require('path');
const { Meeting } = require('../../lib/meeting/meeting');
const { Records } = require('../../lib/infra/records');
const { createRegistry } = require('../../lib/providers');
const { normalizeScoring } = require('../../lib/meeting/scoring');

/**
 * 照介面做一家假的 AI；replies 依序是它每次的回答，放 Error 就代表那次失敗，放 {text, lastContext} 可以指定對話用了多少，加 compacted 代表這次壓縮過
 * @param {string} id
 * @param {(string|Error|{text: string, lastContext?: number, compacted?: boolean})[]} [replies]
 */
function fakeProvider(id, replies = []) {
  const calls = [];
  const deleted = [];
  return {
    id, label: id.toUpperCase(), productName: id, toolRule: `- ${id} 的工具規則`, maxTranscript: Infinity,
    detect: async () => ({ installed: true, runnable: true, loggedIn: true, error: null, path: id }),
    listModels: async () => ({ defaultLabel: '預設', options: [], recommended: '', source: 'fake' }),
    listProjects: () => [],
    run: async (opt) => {
      calls.push(opt);
      const reply = replies.length ? replies.shift() : '無補充';
      if (reply instanceof Error) throw reply;
      const { text, compacted, ...more } = typeof reply === 'string' ? { text: reply } : reply;
      return { text, sessionId: opt.resumeId || `${id}-${calls.length}`, usage: { context: 10, output: 1, ...more }, compacted };
    },
    deleteSession: (sessionId) => { deleted.push(sessionId); return true; },
    findSessionFile: () => null,
    estimateSession: () => ({ history: 0, perTurn: 0, method: 'fake' }),
    sourceCostTotal: () => 0,
    mcp: { supported: false, listFor: () => [], argsFor: () => [] },
    calls, deleted,
  };
}

/**
 * 在暫存資料夾開一場會議，不碰真的 AI、也不寫進專案的 data/
 * @param {import('node:test').TestContext} t
 * @param {object[]} providers
 */
function openMeeting(t, providers) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = { records: [], addHistory(r) { this.records.push(r); }, saveReplay() {} };
  const records = new Records({ dir: path.join(root, 'records') });
  Object.assign(records, { saved: [], steps: [], saveMatch(m) { this.saved.push(m); }, savePairStep(s) { this.steps.push(s); }, readScoring: () => normalizeScoring() });
  const meeting = new Meeting(() => {}, {
    providers: createRegistry(providers), history, records,
    slots: { withSlot: (job) => job(), MAX_SPEAKING: 5 },
    meetingsDir: path.join(root, 'meetings'), pairDir: path.join(root, 'pair'), baseDirs: () => [],
  });
  const dir = (name) => {
    const full = path.join(root, name);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
  return { meeting, history, records, dir, root };
}

/**
 * 等會議目前這一輪跑完
 * @param {import('../../lib/meeting/meeting').Meeting} meeting
 */
async function untilIdle(meeting) {
  while (meeting.isRunning()) await new Promise((resolve) => setTimeout(resolve, 2));
}

module.exports = { fakeProvider, openMeeting, untilIdle };
