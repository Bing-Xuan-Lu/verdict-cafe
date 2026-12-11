const http = require('http');
const fs = require('fs');
const path = require('path');
const { Meeting } = require('./lib/meeting');
const { listProjects } = require('./lib/sessions');
const agy = require('./lib/agy');
const codex = require('./lib/codex');
const { detectEngines, isUsable, validateModel } = require('./lib/engines');
const { estimateSession } = require('./lib/usage');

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

const routes = {
  'GET /api/projects': async () => allProjects(),
  'GET /api/engines': async () => detectEngines(),
  'POST /api/estimate': async (b) => estimateSession(b.engine, b.id),
  'POST /api/engines/refresh': async () => detectEngines(true),
  'GET /api/state': async () => meeting.snapshot(),
  'POST /api/topic': async (b) => { meeting.setTopic(b.topic); return { ok: true }; },
  'POST /api/participants': async (b) => {
    const engine = b.engine || 'claude';
    if (!isUsable(engine)) {
      const e = detectEngines().find((x) => x.id === engine);
      const why = !e ? '會議室不支援' : !e.installed ? '沒安裝' : e.error || '會議室還不支援';
      throw new Error(`這台電腦不能用 ${engine} 參加：${why}`);
    }
    if (b.sessionId && b.sessionEngine !== engine) {
      throw new Error(`選的舊對話是 ${b.sessionEngine || '不明 AI'} 的，不能用 ${engine} 接續；要用 ${engine} 參加請選「新 session」`);
    }
    validateModel(engine, b.model, b.advisor);
    meeting.addParticipant({ ...b, engine });
    return { ok: true };
  },
  'POST /api/participants/remove': async (b) => { meeting.removeParticipant(b.id); return { ok: true }; },
  'POST /api/send': async (b) => {
    if (meeting.running) throw new Error('會議還在進行，等目前的發言結束或按停止');
    runInBackground(meeting.send(b));
    return { ok: true };
  },
  'POST /api/stop': async () => { meeting.stop(); return { ok: true }; },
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
      const body = req.method === 'POST' ? await readBody(req) : {};
      sendJson(res, 200, await handler(body));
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

function shutdown() {
  meeting.stop();
  meeting.cleanupAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`會議室已啟動：http://${HOST}:${PORT}`);
  for (const e of detectEngines()) {
    const state = !e.installed ? '沒安裝'
      : !e.runnable ? `找到了但無法執行（${e.path}）：${e.error}`
        : !e.loggedIn ? `已安裝，但${e.error}`
        : e.supported ? `可用（${e.path}）` : `已安裝，會議室還不支援（${e.path}）`;
    console.log(`  ${e.label}：${state}`);
    if (e.models) console.log(`    模型：${e.models.defaultLabel}；可選 ${e.models.options.map((o) => o.value).join('、') || '（無）'}（來源：${e.models.source}）`);
  }
  console.log('關掉這個視窗或按 Ctrl+C 就會結束會議室。');
});
