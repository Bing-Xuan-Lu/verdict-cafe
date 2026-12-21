const http = require('http');
const fs = require('fs');
const path = require('path');
const { Meeting, ENGINES } = require('./lib/meeting');
const { listProjects } = require('./lib/sessions');
const agy = require('./lib/agy');
const codex = require('./lib/codex');
const { refreshEngines, detectEngines, isUsable, validateModel, recommendedModel } = require('./lib/engines');
const { estimateSession, sourceCostTotal } = require('./lib/usage');
const { summarize, cachedSummary } = require('./lib/summary');
const { saveBaseDirs } = require('./lib/access');
const mcp = require('./lib/mcp');
const rooms = require('./lib/rooms');

let enginesReady = refreshEngines();

/**
 * 這家 AI 不能用的原因，給錯誤訊息用
 * @param {string} id
 */
function unusableReason(id) {
  const e = detectEngines().find((x) => x.id === id);
  return !e ? '會議室不支援' : !e.installed ? '沒安裝' : e.error || '會議室還不支援';
}

/**
 * 帶入舊對話時先由原本那家 AI 整理摘要；同一場舊對話沒更新就重用上次的摘要
 * @param {any} b
 */
async function summaryFor(b) {
  const src = b.sessionEngine;
  if (!ENGINES[src]) throw new Error('不知道這場舊對話是哪一家 AI 的，請重新選一次');
  if (!isUsable(src)) throw new Error(`這場舊對話是 ${src} 的，要由 ${src} 整理摘要，但這台的 ${src} 現在不能用：${unusableReason(src)}`);
  if (!b.sourceDir || !fs.existsSync(b.sourceDir)) throw new Error(`找不到這場舊對話的專案資料夾：${b.sourceDir || '（沒給）'}`);
  const r = await summarize({ engine: src, id: b.sessionId, cwd: b.sourceDir, runner: ENGINES[src], model: recommendedModel(src) });
  const usage = r.usage ? { ...r.usage } : null;
  if (usage && usage.costTotal != null) usage.costUsd = Math.max(0, usage.costTotal - sourceCostTotal(src, b.sessionId));
  return { summary: r.text, summaryUsage: usage };
}

function allProjects() {
  const hide = new Set(meeting.createdSessions.keys());
  const claude = isUsable('claude') ? listProjects(hide).map((p) => ({ ...p, engine: 'claude' })) : [];
  let agyList = [];
  if (isUsable('agy')) {
    try { agyList = agy.listProjects(hide); } catch { agyList = []; }
  }
  let codexList = [];
  if (isUsable('codex')) {
    try { codexList = codex.listProjects(hide); } catch { codexList = []; }
  }
  return [...claude, ...agyList, ...codexList].sort((a, b) => b.mtime - a.mtime);
}

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3939);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const clients = new Set();
const meeting = new Meeting((state) => {
  const data = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) res.write(data);
});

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
  job.catch((e) => meeting.addMessage('主持人', e.message, 'error'));
}

/**
 * 等這一輪講完或有權限申請才回應，只回 since 之後的新訊息，主持的 AI 不用反覆抓整場內容
 * @param {URLSearchParams} query since＝已經看過幾則；timeout＝最多等幾秒（預設 240，上限 600）
 */
async function waitForRound(query) {
  const since = Math.max(0, Number(query.get('since')) || 0);
  const seconds = Math.min(600, Math.max(1, Number(query.get('timeout')) || 240));
  const deadline = Date.now() + seconds * 1000;
  while (meeting.running && !meeting.pending.length && Date.now() < deadline) {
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
    let cached = false;
    try { cached = Boolean(cachedSummary(b.engine, b.id)); } catch { cached = false; }
    return { ...estimateSession(b.engine, b.id), cached };
  },
  'POST /api/engines/refresh': async () => { enginesReady = refreshEngines(); return enginesReady; },
  'GET /api/state': async () => meeting.snapshot(),
  'GET /api/summary': async () => meeting.summary(),
  'GET /api/wait': async (b, query) => waitForRound(query),
  'POST /api/topic': async (b) => { meeting.setTopic(b.topic); return { ok: true }; },
  'POST /api/requirements': async (b) => { meeting.setRequirements(b.files); return { ok: true }; },
  'POST /api/participants': async (b) => {
    const engine = b.engine || 'claude';
    if (!isUsable(engine)) throw new Error(`這台電腦不能用 ${engine} 參加：${unusableReason(engine)}`);
    validateModel(engine, b.model, b.advisor);
    b.mcp = mcp.validate(engine, b.dir, b.mcp);
    const extra = b.sessionId ? await summaryFor(b) : {};
    meeting.addParticipant({ ...b, engine, ...extra });
    return { ok: true };
  },
  'POST /api/participants/remove': async (b) => { meeting.removeParticipant(b.id); return { ok: true }; },
  'POST /api/participants/fresh': async (b) => { meeting.freshSession(b.id || b.name); return { ok: true }; },
  'POST /api/send': async (b) => {
    if (meeting.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    runInBackground(meeting.send(b));
    return { ok: true };
  },
  'POST /api/mcp': async (b) => ({
    supported: b.engine !== 'agy',
    servers: mcp.listFor(b.engine, b.dir).map((s) => ({ name: s.name, detail: s.detail })),
  }),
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
  'POST /api/stop': async () => { meeting.stop(); return { ok: true }; },
  'POST /api/shutdown': async (b) => {
    if (!b.force && (meeting.running || meeting.messages.length || meeting.participants.length)) {
      throw new Error('會議室裡還有會議內容，關掉就會消失。沒有關閉；確定不要了再強制關閉（指令加 --force）');
    }
    setTimeout(shutdown, 200);
    return { ok: true };
  },
  'POST /api/clear': async () => { meeting.clear(); return { ok: true }; },
  'POST /api/end': async (b) => {
    if (meeting.running) throw new Error('會議還在進行，先按停止');
    runInBackground(meeting.end(b.cleanup !== false));
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(meeting.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/export') {
    const name = encodeURIComponent(`會議紀錄_${(meeting.topic || 'meeting').slice(0, 30)}.md`);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${name}` });
    res.end(meeting.toMarkdown());
    return;
  }

  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      if (url.pathname !== '/api/summary') await enginesReady;
      const body = req.method === 'POST' ? await readBody(req) : {};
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
  meeting.stop();
  const deadline = Date.now() + 5000;
  while (meeting.running && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const res of clients) res.end('event: closed\ndata: {}\n\n');
  meeting.recordHistory('關閉會議室');
  meeting.cleanupAll();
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

rooms.assertCanOpen(PORT).then(() => server.listen(PORT, HOST, async () => {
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
