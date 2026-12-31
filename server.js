const http = require('http');
const fs = require('fs');
const path = require('path');
const { Meeting } = require('./lib/meeting/meeting');
const { castRole, checkUsual, roleRoster } = require('./lib/meeting/casting');
const { providers } = require('./lib/providers');
const { refreshEngines, detectEngines, isUsable, unusableReason, validateModel, recommendedModel } = require('./lib/ai/engines');
const { summarize, cachedSummary } = require('./lib/ai/summary');
const { saveBaseDirs } = require('./lib/infra/access');
const mcp = require('./lib/ai/mcp');
const quota = require('./lib/ai/quota');
const rooms = require('./lib/infra/rooms');
const { Records } = require('./lib/infra/records');
const { Roles } = require('./lib/infra/roles');
const { DEFAULT_SCORING } = require('./lib/meeting/scoring');
const { Decisions } = require('./lib/infra/decisions');
const { Drafts } = require('./lib/infra/drafts');
const { isForeign } = require('./lib/infra/origin');

let enginesReady;

/**
 * 帶入舊對話時先由原本那家 AI 整理摘要；同一場舊對話沒更新就重用上次的摘要
 * @param {any} b
 */
async function summaryFor(b) {
  const src = b.sessionEngine;
  if (!providers.has(src)) throw new Error('不知道這場舊對話是哪一家 AI 的，請重新選一次');
  if (!isUsable(src)) throw new Error(`這場舊對話是 ${src} 的，要由 ${src} 整理摘要，但這台的 ${src} 現在不能用：${unusableReason(src)}`);
  if (!b.sourceDir || !fs.existsSync(b.sourceDir)) throw new Error(`找不到這場舊對話的專案資料夾：${b.sourceDir || '（沒給）'}`);
  const provider = providers.get(src);
  const r = await summarize({ provider, id: b.sessionId, cwd: b.sourceDir, model: recommendedModel(src) });
  const usage = r.usage ? { ...r.usage } : null;
  if (usage && usage.costTotal != null) usage.costUsd = Math.max(0, usage.costTotal - provider.sourceCostTotal(b.sessionId));
  return { summary: r.text, summaryUsage: usage };
}

/**
 * 各家 AI 最近用過的專案；一家讀不到不影響其他家
 */
function allProjects() {
  const hide = meeting.hiddenSessionIds();
  return providers.all().filter((p) => isUsable(p.id)).flatMap((p) => {
    try {
      return p.listProjects(hide).map((x) => ({ ...x, engine: p.id }));
    } catch (e) {
      console.error(`讀不到 ${p.label} 的專案清單：${e.message}`);
      return [];
    }
  }).sort((a, b) => b.mtime - a.mtime);
}

const records = new Records();
const roles = new Roles();
const decisions = new Decisions();
const drafts = new Drafts();

/**
 * 對照這台電腦目前的狀況，檢查角色記住的 AI 能不能用
 * @param {object|undefined} usual
 */
function inspectUsual(usual) {
  return checkUsual(usual, {
    unusable: (id) => (isUsable(id) ? '' : unusableReason(id)),
    modelsOf: (id) => detectEngines().find((e) => e.id === id)?.models,
  });
}

/**
 * 沒指定 AI 時，用角色平常的那一家；角色也沒記就用 Claude
 * @param {{engine?: string, model?: string, modelLabel?: string}} b
 * @param {string} roleName
 * @returns {{engine: string, model?: string, modelLabel?: string, note: string}}
 */
function pickEngine({ engine, model, modelLabel }, roleName) {
  if (engine) return { engine, model, modelLabel, note: '' };
  const usual = inspectUsual(roles.list().find((r) => r.name === roleName)?.usual);
  if (!usual) return { engine: 'claude', model, modelLabel, note: '' };
  if (usual.blocked) throw new Error(`「${roleName}」平常由 ${usual.engine} 擔任，但現在不能用：${usual.blocked}。請指定別家 AI`);
  if (model !== undefined) return { engine: usual.engine, model, modelLabel, note: '' };
  return { engine: usual.engine, model: usual.model, modelLabel: usual.modelLabel, note: usual.note };
}

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3939);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const clients = new Set();
let closing = false;
const meeting = new Meeting((state) => {
  const data = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) res.write(data);
  if (!closing) drafts.saveSoon(PORT, () => meeting.toDraft());
}, { records });
quota.onChange(() => meeting.emit());
// 檢查 AI 時就會回報額度，要等上面接好通知才開始
enginesReady = refreshEngines();

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {any} body
 */
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/**
 * @param {http.IncomingMessage} req
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('JSON 格式錯誤')); }
    });
    req.on('error', reject);
  });
}

/**
 * @param {Promise} job
 */
function runInBackground(job) {
  job.catch((e) => meeting.reportError(e));
}

/**
 * 等這一輪講完或有權限申請才回應，只回 since 之後的新訊息，主持的 AI 不用反覆抓整場內容
 * @param {URLSearchParams} query since＝已經看過幾則；timeout＝最多等幾秒（預設 240，上限 600）
 */
async function waitForRound(query) {
  const since = Math.max(0, Number(query.get('since')) || 0);
  const seconds = Math.min(600, Math.max(1, Number(query.get('timeout')) || 240));
  const deadline = Date.now() + seconds * 1000;
  while (meeting.isWaitingForAi() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const s = meeting.snapshot();
  return {
    running: s.running, status: s.status, total: s.messages.length, pending: s.pending,
    messages: s.messages.slice(since).map(({ from, kind, text, pasted }) => ({ from, kind, text, pasted })),
  };
}

const routes = {
  'GET /api/projects': async () => allProjects(),
  'GET /api/engines': async () => detectEngines(),
  'POST /api/estimate': async (b) => {
    const provider = providers.get(b.engine);
    return { engine: b.engine, ...provider.estimateSession(b.id), cached: Boolean(cachedSummary(provider, b.id)) };
  },
  'POST /api/engines/refresh': async () => { enginesReady = refreshEngines(); return enginesReady; },
  'GET /api/state': async () => meeting.snapshot(),
  'GET /api/summary': async () => meeting.summary(),
  'GET /api/wait': async (b, query) => waitForRound(query),
  'POST /api/handover': async (b) => { meeting.setHandover(b); return { ok: true }; },
  'POST /api/topic': async (b) => { meeting.setTopic(b.topic); return { ok: true }; },
  'POST /api/requirements': async (b) => {
    if (b.by === 'user') meeting.setRequirements(b.files);
    else meeting.setSource(b);
    return { ok: true, asks: meeting.asks };
  },
  'POST /api/participants': async (b) => {
    const seat = castRole(b, roles.list());
    const { engine, note, ...chosen } = pickEngine(b, seat.roleName);
    if (!isUsable(engine)) throw new Error(`這台電腦不能用 ${engine} 參加：${unusableReason(engine)}`);
    validateModel(engine, chosen.model);
    b.mcp = mcp.validate(providers.get(engine), b.dir, b.mcp);
    const extra = b.sessionId ? await summaryFor(b) : {};
    const name = meeting.addParticipant({ ...b, ...seat, engine, ...chosen, ...extra });
    const notes = [note, seat.roleName ? '' : '這位沒有用角色名單裡的角色，算臨時的，不會上戰績榜。名單看 GET /api/roles'].filter(Boolean);
    return { ok: true, name, ...(notes.length ? { note: notes.join('；') } : {}) };
  },
  'GET /api/roles': async () => roleRoster(roles.read(), records.leaderboard('role').items, inspectUsual),
  'POST /api/roles/save': async (b) => roles.saveRole(b),
  'POST /api/roles/usual': async (b) => {
    const p = meeting.participant(b.participantId);
    return roles.saveUsual(p.roleName, { engine: p.engine, model: p.model, modelLabel: p.modelLabel });
  },
  'POST /api/roles/remove': async (b) => { roles.removeRole(b.name); return { ok: true }; },
  'POST /api/scenes/save': async (b) => roles.saveScene(b),
  'POST /api/scenes/remove': async (b) => { roles.removeScene(b.name); return { ok: true }; },
  'GET /api/records/leaderboard': async (b, query) => records.leaderboard(query.get('by') || 'role'),
  'GET /api/records/scoring': async () => ({ scoring: records.readScoring(), defaults: DEFAULT_SCORING }),
  'POST /api/records/preview': async (b) => records.leaderboard(b.by, b.scoring),
  'POST /api/records/scoring': async (b) => records.saveScoring(b?.reset ? {} : b),
  'GET /api/meetings': async () => decisions.list(),
  'POST /api/meetings/read': async (b) => decisions.read(b.id),
  'GET /api/finished': async () => rooms.listFinished(),
  'GET /api/finished/replay': async (b, query) => rooms.readReplay(query.get('t')),
  'POST /api/finished/remove': async (b) => {
    const removed = rooms.deleteMeeting(b.startedAt);
    if (!removed.length) throw new Error('找不到這場會議，可能已經刪掉了');
    return { removed };
  },
  'POST /api/participants/remove': async (b) => { meeting.removeParticipant(b.id); return { ok: true }; },
  'POST /api/participants/fresh': async (b) => { meeting.freshSession(b.id || b.name); return { ok: true }; },
  'POST /api/participants/mute': async (b) => { meeting.setMuted(b.id || b.name, Boolean(b.muted)); return { ok: true }; },
  'POST /api/send': async (b) => {
    meeting.assertCanAsk(b.text);
    if (b.by !== 'user' && !meeting.pair.active) meeting.assertSource();
    const order = meeting.speakingOrder(b.text);
    runInBackground(meeting.send(b));
    return { ok: true, order };
  },
  'POST /api/desk': async (b) => {
    if (['argue', 'rewrite', 'ask'].includes(b.act)) {
      meeting.assertCanAsk();
      runInBackground(meeting[b.act](b.id, { roundTokens: b.roundTokens, meetingTokens: b.meetingTokens }, b.text));
    } else {
      meeting.deskAction(b);
    }
    return { ok: true };
  },
  'GET /api/pair/stats': async () => records.pairStats(),
  'POST /api/pair': async (b) => {
    const { pair } = meeting;
    const acts = {
      start: async () => {
        if (b.by !== 'user') {
          meeting.assertSource();
          pair.assertPlanned(b);
        }
        await pair.start(b);
        pair.go();
      },
      agree: () => { pair.agree(Array.isArray(b.scope) ? b.scope : []); pair.go(); },
      continue: () => pair.continue(),
      handOver: () => pair.handOver(),
      skip: () => pair.skip(),
      undo: () => pair.undo(),
      test: () => pair.test(b),
      look: () => pair.answerLook(b),
      finish: () => {
        if (b.by !== 'user') pair.assertReviewed(b);
        pair.finish(b);
      },
    };
    if (!Object.hasOwn(acts, b.act)) throw new Error('不認得的動作');
    meeting.runner.setLimits({ roundTokens: b.roundTokens, meetingTokens: b.meetingTokens });
    await acts[b.act]();
    return { ok: true };
  },
  'POST /api/mcp': async (b) => {
    const { supported, listFor } = providers.get(b.engine).mcp;
    return { supported, servers: listFor(b.dir).map((s) => ({ name: s.name, detail: s.detail })) };
  },
  'POST /api/access/base': async (b) => {
    const dirs = saveBaseDirs(Array.isArray(b.dirs) ? b.dirs : String(b.dirs || '').split(/\r?\n/));
    meeting.emit();
    return { dirs };
  },
  'POST /api/access/revoke': async (b) => { meeting.revokeGrant(b.dir); return { ok: true }; },
  'POST /api/permission': async (b) => {
    if (!['session', 'once', 'deny'].includes(b.decision)) throw new Error('不認得的決定');
    meeting.decide(b.id, b.decision);
    return { ok: true };
  },
  'POST /api/permission/watch': async (b) => {
    const seconds = Number(b.seconds);
    if (!(seconds > 0 && seconds <= 3600)) throw new Error('seconds 要填 1 到 3600');
    return { until: meeting.expectHost(seconds) };
  },
  'POST /api/permission/ask': async (b) => { meeting.leaveToUser(b.id); return { ok: true }; },
  'POST /api/stop': async () => { meeting.stop(); return { ok: true }; },
  'POST /api/shutdown': async (b) => {
    if (!b.force && meeting.hasContent()) {
      throw new Error('會議室裡還有會議內容，關掉就會消失。沒有關閉；確定不要了再強制關閉（指令加 --force）');
    }
    setTimeout(shutdown, 200);
    return { ok: true };
  },
  'POST /api/clear': async () => { meeting.clear(); return { ok: true }; },
  'POST /api/end': async (b) => {
    meeting.assertCanEnd();
    const fates = b.by === 'user' ? null : meeting.readResults(b.results);
    runInBackground(meeting.end(b.cleanup !== false, b.byAi === true, fates));
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  if (isForeign(req.headers)) {
    sendJson(res, 403, { error: '只接受這台電腦上會議室網頁和命令列的請求' });
    return;
  }
  // 別的網站把會議室嵌進自己的頁面，就能騙使用者點到裡面的按鈕
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(meeting.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/export') {
    const name = encodeURIComponent(meeting.exportName());
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${name}` });
    res.end(meeting.toMarkdown());
    return;
  }

  if (url.pathname === '/api/look') {
    const file = meeting.pair.pictures().find((x) => path.basename(x) === url.searchParams.get('file'));
    if (!file || !fs.existsSync(file)) {
      sendJson(res, 404, { error: '找不到這張並排圖' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    fs.createReadStream(file).pipe(res);
    return;
  }

  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      if (url.pathname !== '/api/summary') await enginesReady;
      const body = req.method === 'POST' ? await readBody(req) : {};
      // 瀏覽器送出的請求一定帶 Origin；沒有的是指令送的，不能自稱是使用者按的
      if (body.by === 'user' && !req.headers.origin) delete body.by;
      sendJson(res, 200, await handler(body, url.searchParams));
    } catch (e) {
      sendJson(res, 400, { error: e.message });
    }
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

/**
 * 關閉會議室：停掉正在發言的 AI、通知開著的網頁、清掉會議用的暫時對話，再結束程式
 */
async function shutdown() {
  closing = true;
  meeting.stop();
  const deadline = Date.now() + 5000;
  while (meeting.isRunning() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const res of clients) res.end('event: closed\ndata: {}\n\n');
  meeting.recordHistory('關閉會議室');
  meeting.cleanupAll();
  drafts.remove(PORT);
  rooms.unregister(PORT);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `${PORT} 已經有程式在用，會議室開不起來` : e.message);
  process.exit(1);
});

/** 上次沒有正常關閉就接回那場會議；接不回來也要開得起來 */
function resumeMeeting() {
  try {
    const draft = drafts.load(PORT);
    if (draft) meeting.restoreDraft(draft);
  } catch (e) {
    console.error(`接不回上次的會議：${e.message}`);
  }
}

rooms.assertCanOpen(PORT).then(() => server.listen(PORT, HOST, async () => {
  resumeMeeting();
  rooms.register(PORT);
  rooms.purgeExpired();
  console.log(`會議室已啟動：http://${HOST}:${PORT}（正在檢查各家 AI…）`);
  await enginesReady;
  for (const e of detectEngines()) {
    const state = !e.installed ? '沒安裝'
      : !e.runnable ? `找到了但無法執行（${e.path}）：${e.error}`
        : !e.loggedIn ? `已安裝，但${e.error}`
        : e.supported ? `可用（${e.path}）` : `已安裝，會議室還不支援（${e.path}）`;
    console.log(`  ${e.label}：${state}`);
    if (e.models) console.log(`    模型：${e.models.defaultLabel}；可選 ${e.models.options.map((o) => o.value).join('、') || '（無）'}（來源：${e.models.source}）`);
  }
  console.log('關掉這個視窗或按 Ctrl+C 就會結束會議室。');
})).catch((e) => {
  console.error(e.message);
  process.exit(1);
});
