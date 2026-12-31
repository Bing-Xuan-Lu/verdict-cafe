const nodeFs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { normalizeScoring, rankPlayers } = require('../meeting/scoring');

const RECORDS_DIR = path.join(DATA_DIR, 'records');

/**
 * 永久保存的戰績與評分標準：不受 rooms.js 的 14 天清理影響
 */
class Records {
  /**
   * @param {object} [deps]
   * @param {typeof import('fs')} [deps.fs]
   * @param {string} [deps.dir]
   */
  constructor({ fs = nodeFs, dir = RECORDS_DIR } = {}) {
    this.fs = fs;
    this.dir = dir;
    this.matchesFile = path.join(dir, 'matches.jsonl');
    this.scoringFile = path.join(dir, 'scoring.json');
    this.pairFile = path.join(dir, 'pair-steps.jsonl');
    this.looksFile = path.join(dir, 'looks.jsonl');
  }

  /**
   * 先寫暫存檔再改名，避免寫到一半中斷把整份檔弄壞
   * @param {string} file
   * @param {string} content
   */
  writeAtomic(file, content) {
    this.fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    this.fs.writeFileSync(temp, content, 'utf8');
    this.fs.renameSync(temp, file);
  }

  /**
   * 一行一筆的紀錄檔；單行壞掉就跳過，不影響其他筆
   * @param {string} file
   * @returns {object[]}
   */
  readLines(file) {
    if (!this.fs.existsSync(file)) return [];
    const rows = [];
    for (const line of this.fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') rows.push(parsed);
      } catch {
        continue;
      }
    }
    return rows;
  }

  /** 每一場的戰績，附上使用者看那場版面的回答 */
  listMatches() {
    const looks = this.readLines(this.looksFile);
    return this.readLines(this.matchesFile).map((x) => ({ ...x, look: this.looksOf(x.matchId, looks) }));
  }

  /**
   * 記下哪幾場做了畫面、使用者看完說可以或不對；他可能隔天才看，那時戰績已經存好，所以另外記一份
   * @param {number[]} matches
   * @param {'made'|'ok'|'no'} act
   */
  saveLooks(matches, act) {
    if (!matches.length) return;
    this.fs.mkdirSync(this.dir, { recursive: true });
    this.fs.appendFileSync(this.looksFile, matches.map((match) => `${JSON.stringify({ match, act, at: Date.now() })}\n`).join(''), 'utf8');
  }

  /**
   * 這一場交出畫面、使用者說可以、說不對各幾次
   * @param {number|string} matchId
   * @param {{match: number, act: string}[]} [looks]
   * @returns {{made: number, ok: number, no: number}}
   */
  looksOf(matchId, looks = this.readLines(this.looksFile)) {
    const count = (act) => looks.filter((x) => String(x.match) === String(matchId) && x.act === act).length;
    return { made: count('made'), ok: count('ok'), no: count('no') };
  }

  /**
   * @param {{pair: string, n: number, engine: string, asked: string, model: string, rejects: number, tokens: number}} step asked 是選單上選的，model 是實際用的版本
   */
  savePairStep(step) {
    this.fs.mkdirSync(this.dir, { recursive: true });
    this.fs.appendFileSync(this.pairFile, `${JSON.stringify(step)}\n`, 'utf8');
  }

  /**
   * 選單上的每個模型，它最近一次實際用的版本總共改過幾步、被退回幾次
   * @returns {{engine: string, asked: string, model: string, steps: number, rejects: number, tokens: number}[]}
   */
  pairStats() {
    // 還原後重做的是同一步，只算最後一次
    const steps = [...new Map(this.readLines(this.pairFile).map((x) => [`${x.pair}#${x.n}`, x])).values()].sort((a, b) => a.at - b.at);
    const latest = new Map(steps.map((x) => [`${x.engine}#${x.asked}`, x]));
    return [...latest.values()].map(({ engine, asked, model }) => {
      const own = steps.filter((x) => x.engine === engine && x.model === model);
      const sum = (k) => own.reduce((total, x) => total + (x[k] || 0), 0);
      return { engine, asked, model, steps: own.length, rejects: sum('rejects'), tokens: sum('tokens') };
    });
  }

  /**
   * 以 matchId 覆蓋同一場的戰績；壞掉的行原樣保留，不讓資料靜默消失
   * @param {object} match
   */
  saveMatch(match) {
    const id = String(match.matchId);
    const rawLines = this.fs.existsSync(this.matchesFile)
      ? this.fs.readFileSync(this.matchesFile, 'utf8').split(/\r?\n/).filter(Boolean)
      : [];
    const kept = [];
    for (const line of rawLines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && String(parsed.matchId) === id) continue;
      } catch {
        // 壞掉的行原樣保留，避免下次寫入時弄丟
      }
      kept.push(line);
    }
    kept.push(JSON.stringify(match));
    this.writeAtomic(this.matchesFile, kept.map((l) => l + '\n').join(''));
    return match;
  }

  /**
   * 刪除單場戰績（供 deleteMeeting 連動）；壞掉的行原樣保留
   * @param {number|string} matchId
   */
  removeMatch(matchId) {
    if (!this.fs.existsSync(this.matchesFile)) return false;
    const id = String(matchId);
    const rawLines = this.fs.readFileSync(this.matchesFile, 'utf8').split(/\r?\n/).filter(Boolean);
    const kept = [];
    let removed = false;
    for (const line of rawLines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && String(parsed.matchId) === id) {
          removed = true;
          continue;
        }
      } catch {
        // 壞掉的行原樣保留
      }
      kept.push(line);
    }
    if (!removed) return false;
    this.writeAtomic(this.matchesFile, kept.length ? kept.map((l) => l + '\n').join('') : '');
    return true;
  }

  /**
   * 讀取評分標準；沒有就回預設值，檔案壞掉就報錯不默默蓋掉
   */
  readScoring() {
    if (!this.fs.existsSync(this.scoringFile)) return normalizeScoring();
    let parsed;
    try {
      parsed = JSON.parse(this.fs.readFileSync(this.scoringFile, 'utf8'));
    } catch {
      throw new Error(`評分標準檔案壞了，讀不出來：${this.scoringFile}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`評分標準檔案格式不對：${this.scoringFile}`);
    }
    return normalizeScoring(parsed);
  }

  /**
   * @param {object} [raw]
   */
  saveScoring(raw) {
    const normalized = normalizeScoring(raw);
    this.writeAtomic(this.scoringFile, JSON.stringify(normalized, null, 2));
    return normalized;
  }

  /**
   * 讀取時即時重算排行，改完標準不需另外重算。看角色時不列臨時的人：沒用角色名單的
   * @param {'role'|'model'} [by]
   * @param {object} [scoring] 試算用的評分標準；不給就用存檔的
   */
  leaderboard(by = 'role', scoring = this.readScoring()) {
    const mode = by === 'model' ? 'model' : 'role';
    const matches = this.listMatches();
    const ranked = rankPlayers(matches, scoring, { by: mode });
    const items = mode === 'model' ? ranked : ranked.filter((x) => x.roleName);
    return { by: mode, totalMatches: matches.length, temporaryCount: ranked.length - items.length, scoring: normalizeScoring(scoring), items };
  }
}

module.exports = { Records };
