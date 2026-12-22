const { computeDesk } = require('./desk');
const { computeKpi } = require('./kpi');
const { isEchoOnly } = require('./runner');

const FILE_LINE_RE = /[\w./\\-]+\.[a-z0-9]{1,8}:\d+/i;
const NO_EVIDENCE_PREFIX_RE = /^(?:目前沒有|沒有|尚無|暫無|無)(?:$|證據|[\s，,。．.！!？?、；;：:（(【\[「『—–-])/;
const NO_EVIDENCE_ONLY_RE = /^(?:略|n\/a|none|-+)$/i;

const DEFAULT_SCORING = {
  weights: {
    adoption: 30,
    evidence: 25,
    review: 25,
    discipline: 10,
    efficiency: 10,
  },
  adoption: {
    rateRatio: 0.5,
    countTarget: 2,
  },
  review: {
    acceptedRatio: 0.6,
    acceptedTarget: 2,
  },
  discipline: {
    perIncident: 3,
  },
  efficiency: {
    tokensFull: 50000,
    tokensZero: 300000,
    secondsFull: 120,
    secondsZero: 900,
  },
  penalties: {
    argue: 5,
    reopen: 8,
    overrule: 4,
  },
  tiers: {
    S: 95,
    A: 85,
    B: 75,
    C: 60,
  },
  flawCapEnabled: true,
  difficulty: {
    base: 1.0,
    extraPlayer: 0.1,
    maxPlayerBonus: 0.3,
    requirementBonus: 0.15,
    decidedThreshold: 2,
    decidedBonus: 0.15,
    objectionBonus: 0.1,
    soloBase: 0.8,
    min: 0.8,
    max: 1.6,
  },
  pr: {
    base: 100,
    exponent: 1.5,
    decay: 0.95,
    bonusCap: 50,
    bonusDecay: 0.98,
  },
};

/**
 * @param {number} n
 * @param {number} min
 * @param {number} max
 */
function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/**
 * @param {number} n
 */
function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * @param {any} template
 * @param {any} raw
 */
function mergeDefaults(template, raw) {
  if (typeof template === 'boolean') return typeof raw === 'boolean' ? raw : template;
  if (typeof template === 'number') {
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : template;
  }
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const key of Object.keys(template)) {
    out[key] = mergeDefaults(template[key], src[key]);
  }
  return out;
}

/**
 * 補齊評分設定預設值，過濾無效或負數欄位且不改動原物件
 * @param {object} [raw]
 */
function normalizeScoring(raw) {
  return mergeDefaults(DEFAULT_SCORING, raw);
}

/**
 * 檢查主張是否附有實質證據；有檔案:行號一律算有，開頭明寫無證據的算沒有
 * @param {string} evidence
 */
function hasEvidence(evidence) {
  const s = String(evidence || '').trim();
  if (!s) return false;
  if (FILE_LINE_RE.test(s)) return true;
  const clean = s.replace(/[。．.！!？?，,、；;：:\s]+$/g, '');
  if (!clean || NO_EVIDENCE_ONLY_RE.test(clean)) return false;
  return !NO_EVIDENCE_PREFIX_RE.test(clean);
}

/**
 * 依時間點重算主持人在決議桌按下回工動作時的影響對象
 * @param {object[]} messages
 */
function collectRework(messages) {
  const counts = new Map();
  const add = (who, field) => {
    if (!who) return;
    if (!counts.has(who)) counts.set(who, { argued: 0, reopened: 0, overruled: 0 });
    counts.get(who)[field] += 1;
  };
  for (let i = 0; i < messages.length; i++) {
    const desk = messages[i]?.desk;
    if (!desk) continue;
    const { act, id, who } = desk;
    if (act !== 'argue' && act !== 'reopen' && !(act === 'decide' && !who)) continue;
    const item = computeDesk(messages.slice(0, i)).find((x) => x.id === id);
    if (!item) continue;
    if (act === 'argue') {
      for (const c of item.claims) add(c.who, 'argued');
    } else if (act === 'reopen') {
      if (item.decision?.who) add(item.decision.who, 'reopened');
    } else {
      for (const c of item.claims) add(c.who, 'overruled');
    }
  }
  return counts;
}

/**
 * 彙整單一與會者的原始統計件數，不含分數以便日後改權重重算
 * @param {object} p
 * @param {object[]} messages
 * @param {ReturnType<typeof computeDesk>} finalDesk
 * @param {ReturnType<typeof computeKpi>} kpi
 * @param {Map<string, {argued: number, reopened: number, overruled: number}>} rework
 */
function buildPlayerStats(p, messages, finalDesk, kpi, rework) {
  const name = p.name;
  let turns = 0;
  let errorTurns = 0;
  let echoTurns = 0;
  for (const m of messages) {
    if (m.from !== name) continue;
    if (m.kind === 'ai') {
      turns += 1;
      if (isEchoOnly(m.text)) echoTurns += 1;
    } else if (m.kind === 'error' && String(m.text || '').trim() !== '已停止') {
      errorTurns += 1;
    }
  }
  let claims = 0;
  let evidencedClaims = 0;
  let adopted = 0;
  for (const item of finalDesk) {
    const claim = item.claims.find((c) => c.who === name);
    if (claim) {
      claims += 1;
      if (hasEvidence(claim.evidence)) evidencedClaims += 1;
    }
    if (item.decision?.who === name) adopted += 1;
  }
  const made = kpi.objections.filter((o) => o.from === name);
  const received = kpi.objections.filter((o) => o.to === name);
  const stances = kpi.stances.filter((s) => s.from === name);
  const rw = rework.get(name) || { argued: 0, reopened: 0, overruled: 0 };
  const usage = p.usage || {};
  return {
    turns,
    errorTurns,
    echoTurns,
    deniedPermissions: Number(p.deniedPermissions) || 0,
    claims,
    evidencedClaims,
    adopted,
    argued: rw.argued,
    reopened: rw.reopened,
    overruled: rw.overruled,
    objectionsMade: made.length,
    objectionsAccepted: made.filter((o) => o.reply && (o.reply.verdict === '採納' || o.reply.verdict === '部分採納')).length,
    objectionsReceived: received.length,
    objectionsAnswered: kpi.answered.filter((o) => o.to === name).length,
    stances: stances.length,
    evidencedStances: stances.filter((s) => s.evidenced).length,
    tokens: (Number(usage.context) || 0) + (Number(usage.output) || 0),
    output: Number(usage.output) || 0,
    activeMs: Number(p.activeMs) || 0,
    costUsd: usage.costUsd == null ? null : Number(usage.costUsd),
  };
}

/**
 * 從整場會議資料萃取可永久保存的原始統計紀錄
 * @param {object} opt
 * @param {object[]} opt.messages
 * @param {object[]} opt.participants
 * @param {number} [opt.requirementCount]
 * @param {string} [opt.topic]
 * @param {number} opt.startedAt
 * @param {number} opt.endedAt
 */
function collectMatch({ messages = [], participants = [], requirementCount = 0, topic = '', startedAt, endedAt }) {
  const finalDesk = computeDesk(messages);
  const kpi = computeKpi(messages);
  const rework = collectRework(messages);
  const byName = new Map();
  for (const p of participants) {
    if (p?.name && !byName.has(p.name)) byName.set(p.name, p);
  }
  const players = [];
  for (const p of byName.values()) {
    const stats = buildPlayerStats(p, messages, finalDesk, kpi, rework);
    if (stats.turns < 1) continue;
    players.push({
      name: p.name,
      dir: p.dir || '',
      engine: p.engine || '',
      engineLabel: p.engineLabel || p.engine || '',
      model: p.model || '',
      modelLabel: p.modelLabel || p.model || '預設',
      role: p.role || '',
      roleName: p.roleName || '',
      stats,
    });
  }
  return {
    matchId: startedAt,
    topic: topic || '',
    startedAt,
    endedAt,
    meeting: {
      players: players.length,
      requirementCount: Number(requirementCount) || 0,
      decided: finalDesk.filter((x) => Boolean(x.decision)).length,
      objections: kpi.objections.length,
    },
    players,
  };
}

/**
 * @param {number} value
 * @param {number} fullAt
 * @param {number} zeroAt
 */
function linearScore(value, fullAt, zeroAt) {
  if (value <= fullAt) return 1;
  if (value >= zeroAt || zeroAt <= fullAt) return 0;
  return (zeroAt - value) / (zeroAt - fullAt);
}

/**
 * 依評分標準把原始統計換算成單場分數、評級與硬傷清單
 * @param {object} stats
 * @param {object} [scoring]
 */
function scoreStats(stats, scoring) {
  const s = normalizeScoring(scoring);
  const adoptionRate = stats.claims > 0 ? stats.adopted / stats.claims : 0;
  const adoptionCount = s.adoption.countTarget > 0 ? Math.min(1, stats.adopted / s.adoption.countTarget) : (stats.adopted > 0 ? 1 : 0);
  const adoption = stats.claims > 0
    ? s.weights.adoption * (s.adoption.rateRatio * adoptionRate + (1 - s.adoption.rateRatio) * adoptionCount)
    : 0;

  const evidenceDenom = stats.claims + stats.stances;
  const evidence = evidenceDenom > 0
    ? s.weights.evidence * ((stats.evidencedClaims + stats.evidencedStances) / evidenceDenom)
    : 0;

  const acceptedPart = s.review.acceptedTarget > 0
    ? Math.min(1, stats.objectionsAccepted / s.review.acceptedTarget)
    : (stats.objectionsAccepted > 0 ? 1 : 0);
  const answerRate = stats.objectionsReceived > 0 ? stats.objectionsAnswered / stats.objectionsReceived : 1;
  const review = s.weights.review * (s.review.acceptedRatio * acceptedPart + (1 - s.review.acceptedRatio) * answerRate);

  const incidents = stats.echoTurns + stats.errorTurns + stats.deniedPermissions;
  const discipline = Math.max(0, s.weights.discipline - incidents * s.discipline.perIncident);

  const contributions = stats.adopted + stats.objectionsAccepted;
  let efficiency = 0;
  if (contributions > 0) {
    const tokScore = linearScore(stats.tokens / contributions, s.efficiency.tokensFull, s.efficiency.tokensZero);
    const secScore = linearScore((stats.activeMs / 1000) / contributions, s.efficiency.secondsFull, s.efficiency.secondsZero);
    efficiency = s.weights.efficiency * ((tokScore + secScore) / 2);
  }

  const penalty = stats.argued * s.penalties.argue
    + stats.reopened * s.penalties.reopen
    + stats.overruled * s.penalties.overrule;

  const total = adoption + evidence + review + discipline + efficiency - penalty;
  const score = round1(clamp(total, 0, 100));

  const flaws = [];
  if (stats.claims > stats.evidencedClaims) flaws.push('有無證據主張');
  if (stats.objectionsReceived > stats.objectionsAnswered) flaws.push('有未回應意見');
  if (stats.reopened > 0) flaws.push('有定案被撤回');

  let tier = score >= s.tiers.S ? 'S'
    : score >= s.tiers.A ? 'A'
      : score >= s.tiers.B ? 'B'
        : score >= s.tiers.C ? 'C' : 'D';
  if (tier === 'S' && s.flawCapEnabled && flaws.length > 0) tier = 'A';

  return {
    score,
    tier,
    parts: {
      adoption: round1(adoption),
      evidence: round1(evidence),
      review: round1(review),
      discipline: round1(discipline),
      efficiency: round1(efficiency),
    },
    penalty,
    flaws,
  };
}

/**
 * 依場次客觀規模算出難度係數
 * @param {{players?: number, requirementCount?: number, decided?: number, objections?: number}} meeting
 * @param {object} [scoring]
 */
function difficultyOf(meeting, scoring) {
  const d = normalizeScoring(scoring).difficulty;
  const players = Number(meeting?.players) || 0;
  const objections = Number(meeting?.objections) || 0;
  if (players <= 1 && objections <= 0) return clamp(d.soloBase, d.min, d.max);
  let val = d.base;
  val += Math.min(d.maxPlayerBonus, Math.max(0, players - 1) * d.extraPlayer);
  if ((Number(meeting?.requirementCount) || 0) > 0) val += d.requirementBonus;
  if ((Number(meeting?.decided) || 0) >= d.decidedThreshold) val += d.decidedBonus;
  if (objections > 0) val += d.objectionBonus;
  return Math.round(clamp(val, d.min, d.max) * 100) / 100;
}

/**
 * 計算單場 PR 貢獻值
 * @param {number} score
 * @param {number} difficulty
 * @param {object} [scoring]
 */
function sessionPr(score, difficulty, scoring) {
  const p = normalizeScoring(scoring).pr;
  const ratio = clamp(Number(score) || 0, 0, 100) / 100;
  return p.base * difficulty * (ratio ** p.exponent);
}

/**
 * 將歷史各場 PR 由高到低做指數衰減加權並加上場次資歷加成
 * @param {number[]} prs
 * @param {object} [scoring]
 */
function powerRating(prs, scoring) {
  if (!Array.isArray(prs) || !prs.length) return 0;
  const p = normalizeScoring(scoring).pr;
  const sorted = prs.map(Number).filter(Number.isFinite).sort((a, b) => b - a);
  if (!sorted.length) return 0;
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i] * (p.decay ** i);
  return sum + p.bonusCap * (1 - (p.bonusDecay ** sorted.length));
}

/**
 * 把多場結算重算後歸戶並依 PR 排序
 * @param {object[]} matches
 * @param {object} [scoring]
 * @param {{by?: 'role'|'model'}} [opt]
 */
function rankPlayers(matches, scoring, { by = 'role' } = {}) {
  const s = normalizeScoring(scoring);
  const groups = new Map();
  for (const match of matches || []) {
    const diff = difficultyOf(match.meeting || {}, s);
    for (const p of match.players || []) {
      const roleName = by === 'role' ? p.roleName || '' : '';
      const key = by === 'model'
        ? `${p.engine || ''}::${p.model || ''}`
        : roleName ? `role::${p.engine || ''}::${roleName}`
        : `${String(p.dir || '').toLowerCase()}::${p.engine || ''}::${p.name || ''}`;
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          name: by === 'model' ? (p.modelLabel || p.model || '預設') : roleName || p.name,
          roleName,
          engine: p.engine || '',
          engineLabel: p.engineLabel || p.engine || '',
          model: p.model || '',
          modelLabel: p.modelLabel || p.model || '預設',
          dir: by === 'model' || roleName ? '' : (p.dir || ''),
          prs: [],
          scoreSum: 0,
          matches: 0,
          sCount: 0,
          aCount: 0,
          claims: 0,
          adopted: 0,
          noEvidence: 0,
          rework: 0,
          deniedPermissions: 0,
          tokens: 0,
          contributions: 0,
        });
      }
      const g = groups.get(key);
      const res = scoreStats(p.stats, s);
      g.prs.push(sessionPr(res.score, diff, s));
      g.scoreSum += res.score;
      g.matches += 1;
      if (res.tier === 'S') g.sCount += 1;
      if (res.tier === 'A') g.aCount += 1;
      g.claims += p.stats.claims;
      g.adopted += p.stats.adopted;
      g.noEvidence += Math.max(0, p.stats.claims - p.stats.evidencedClaims);
      g.rework += p.stats.argued + p.stats.reopened + p.stats.overruled;
      g.deniedPermissions += p.stats.deniedPermissions;
      g.tokens += p.stats.tokens;
      g.contributions += p.stats.adopted + p.stats.objectionsAccepted;
      if (by === 'role') {
        g.model = p.model || g.model;
        g.modelLabel = p.modelLabel || g.modelLabel;
      }
    }
  }
  return [...groups.values()]
    .map((g) => ({
      key: g.key,
      name: g.name,
      roleName: g.roleName,
      engine: g.engine,
      engineLabel: g.engineLabel,
      model: g.model,
      modelLabel: g.modelLabel,
      dir: g.dir,
      pr: round1(powerRating(g.prs, s)),
      matches: g.matches,
      avgScore: round1(g.scoreSum / g.matches),
      sCount: g.sCount,
      aCount: g.aCount,
      claims: g.claims,
      adopted: g.adopted,
      adoptRate: g.claims > 0 ? g.adopted / g.claims : null,
      noEvidence: g.noEvidence,
      noEvidenceRate: g.claims > 0 ? g.noEvidence / g.claims : null,
      rework: g.rework,
      deniedPermissions: g.deniedPermissions,
      tokensPerContribution: g.contributions > 0 ? Math.round(g.tokens / g.contributions) : null,
    }))
    .sort((a, b) => b.pr - a.pr || b.avgScore - a.avgScore || b.matches - a.matches);
}

module.exports = {
  DEFAULT_SCORING,
  normalizeScoring,
  collectMatch,
  scoreStats,
  difficultyOf,
  sessionPr,
  powerRating,
  rankPlayers,
};
