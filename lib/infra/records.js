const nodeFs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { normalizeScoring, rankPlayers } = require('../meeting/scoring');
const { isSameCard } = require('./members');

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
   * 讀出所有合法場次；單行壞掉就跳過，不影響其他場
   * @returns {object[]}
   */
  listMatches() {
    if (!this.fs.existsSync(this.matchesFile)) return [];
    const lines = this.fs.readFileSync(this.matchesFile, 'utf8').split(/\r?\n/).filter(Boolean);
    const matches = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') matches.push(parsed);
      } catch {
        continue;
      }
    }
    return matches;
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
   * 讀取時即時重算排行，改完標準不需另外重算。看角色時不列臨時的人：沒用角色名單、也沒存會員卡
   * @param {'role'|'model'} [by]
   * @param {{name: string, dir: string}[]} [cards] 會員卡
   * @param {object} [scoring] 試算用的評分標準；不給就用存檔的
   */
  leaderboard(by = 'role', cards = [], scoring = this.readScoring()) {
    const mode = by === 'model' ? 'model' : 'role';
    const matches = this.listMatches();
    const ranked = rankPlayers(matches, scoring, { by: mode });
    const items = mode === 'model' ? ranked : ranked.filter((x) => x.roleName || cards.some((card) => isSameCard(card, x)));
    return { by: mode, totalMatches: matches.length, temporaryCount: ranked.length - items.length, items };
  }
}

module.exports = { Records };
