const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const { installSkill } = require('./lib/infra/skill');
const { Drafts } = require('./lib/infra/drafts');
const { FIRST_PORT, MAX_ROOMS, openRooms, describeRoom, assertCanOpen } = require('./lib/infra/rooms');

const [name, ...args] = process.argv.slice(2);
const DEFAULT_PORT = Number(process.env.PORT || FIRST_PORT);
let port = Number(option('--port')) || DEFAULT_PORT;
const CLOSED_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const PARENT_AI_ENV =/^(CLAUDECODE$|CLAUDE_CODE_|CODEX_SANDBOX|CODEX_THREAD)/;

const USAGE = `用法：node room.js <指令> [--port 號碼]（不給號碼就是 ${DEFAULT_PORT}）
  start [--open]        沒開就在背景啟動，已經開著就沿用；--open 順便打開網頁
  start --new [--open]  另外再開一間，自動挑沒人用的號碼；最多同時 ${MAX_ROOMS} 間
  status                列出開著的會議室；加 --port 只看那一間
  wait [--since N] [--grace 秒]  等這一輪講完或有權限申請，印出第 N 則之後的新訊息（JSON）；有給 --grace 就先留這麼多秒讓使用者在網頁上按，網頁會倒數，時間到還沒按才印出；--brief 只印 Pair 停在哪、做完哪些步驟，不印對話全文
  watch [--warn 分] [--stop 分] [--for 分] [--min-quota %] [--heavy 萬]  監看這一輪：--for 是這支監看最多跑多久，--min-quota 是在場 AI 的 5 小時額度最少要剩多少，到了都會自動中斷；有人短時間用掉超過 --heavy 萬 token（預設 30）警告；換人報耗時、超過 --warn 分（預設 6）警告一次、有給 --stop 就到時自動中斷；與會者上次發言的上下文超過模型視窗 6 成時警告一次；發言中換動作（讀檔、搜尋、執行指令、寫回答）時印一行；整輪結束或主持人發下一輪就退出
  stop [--force]        關閉會議室；裡面還有會議時要加 --force
  stop --all [--force]  關閉全部會議室
  api <GET|POST> <名稱> [--file 檔案]  呼叫會議室介面，名稱不用寫 /api/，例如 api GET roles；POST 的 JSON 從 --file 或標準輸入讀
  install-skill         把「讓 AI 主持會議」裝進這台電腦的 Claude Code、Codex、agy；會議室換資料夾或更新後要重跑`;

/**
 * 取出「--名稱 值」的值
 * @param {string} flag
 */
function option(flag) {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

/**
 * Pair 停下來時主持的 AI 要判斷的事，不含對話全文；全文每一步約兩千字，長時間工作會把主持的 AI 塞滿
 * @param {{total: number, messages: object[], pending: object[]}} round
 */
async function briefRound({ total, messages, pending }) {
  const { pair, tokens } = await call('/api/summary');
  const clip = (text) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);
  const errors = messages.filter((m) => m.kind === 'error').map((m) => clip(m.text));
  const last = messages.findLast((m) => m.kind === 'ai');
  return {
    total, tokens, pending, errors,
    pair: pair && {
      phase: pair.phase, paused: pair.paused, plan: pair.plan,
      ...(pair.phase === 'agree' ? { proposal: pair.proposal } : {}),
      steps: pair.steps.map((s) => `${s.n}. ${s.name || clip(s.task)}（${s.result}，退回 ${s.rejects} 次）${s.names.join('、')}`),
    },
    last: last ? `${last.from}：${clip(last.text)}` : '',
  };
}

/**
 * token 數換成「萬」，留一位小數
 * @param {number} n
 */
function tenThousands(n) {
  return (n / 10000).toFixed(1);
}

function baseUrl() {
  return `http://127.0.0.1:${port}`;
}

function logFile() {
  return path.join(__dirname, 'data', `server-${port}.log`);
}

/**
 * @param {string} api
 * @param {object} [body] 有給就用 POST
 */
async function call(api, body) {
  const res = await fetch(baseUrl() + api, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : {});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/**
 * 目前的會議狀態；會議室沒開回 null，正在關閉、連線被中途切斷也算沒開
 */
async function currentState() {
  try {
    return await call('/api/state');
  } catch (e) {
    if (CLOSED_CODES.has(e.cause?.code)) return null;
    throw new Error(`${baseUrl()} 有程式在用，但不是會議室：${e.message}`);
  }
}

/**
 * 在背景啟動會議室；拿掉 AI 對話留下的環境變數，會議室叫起的 AI 才不會被當成那場對話的子程序
 */
function launch() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PARENT_AI_ENV.test(name)));
  fs.mkdirSync(path.dirname(logFile()), { recursive: true });
  const log = fs.openSync(logFile(), 'w');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname, env: { ...env, PORT: String(port) }, detached: true, windowsHide: true, stdio: ['ignore', log, log],
  });
  child.unref();
  return child;
}

/**
 * @param {number} seconds
 * @param {(state: object|null) => boolean} done
 * @param {() => boolean} [gaveUp] 提早放棄的條件
 */
async function waitUntil(seconds, done, gaveUp = () => false) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline && !gaveUp()) {
    const state = await currentState();
    if (done(state)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

function openPage() {
  const opener = { win32: 'explorer.exe', darwin: 'open' }[process.platform] || 'xdg-open';
  spawn(opener, [baseUrl()], { detached: true, stdio: 'ignore' }).unref();
}

/**
 * 從預設號碼往後找第一個沒有會議室、也沒有別的程式在用的；還有會議等著接回的號碼要跳過，不然開出來的不是新的一間
 */
async function pickFreePort() {
  const drafts = new Drafts();
  for (port = FIRST_PORT; port < FIRST_PORT + 50; port++) {
    if (drafts.has(port)) continue;
    try {
      if (!await currentState()) return;
    } catch {
      continue;
    }
  }
  throw new Error('找不到可用的連接埠');
}

/**
 * @param {boolean} force
 */
async function closeRoom(force) {
  await call('/api/shutdown', { force });
  if (!await waitUntil(15, (s) => !s)) throw new Error(`已經要求關閉，但 ${baseUrl()} 15 秒內沒有關掉`);
  console.log(`會議室已關閉：${baseUrl()}`);
}

/**
 * 讀 POST 要送的 JSON；沒給就送空物件
 */
function readApiBody() {
  const file = option('--file');
  const raw = file ? fs.readFileSync(file, 'utf8') : process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
  const text = raw.replace(/^\uFEFF/, '').trim();
  return text ? JSON.parse(text) : {};
}

/**
 * 在場的 AI 裡，5 小時額度已經低於下限的那一家；已經過了重置時間的是舊數字，不算
 * @param {object} s 會議室的精簡狀態
 * @param {number} min 最少要剩幾 %
 */
function lowQuota(s, min) {
  for (const p of s.participants || []) {
    const low = (s.quota?.[p.engineId]?.windows || []).find((w) => w.label.endsWith('5 小時') && w.left < min && !(w.resetsAt <= Date.now()));
    if (low) return `${p.engine} 的 ${low.label}額度只剩 ${low.left}%，低於 ${min}%`;
  }
  return '';
}

/**
 * 有申請在等的時候，輪到主持的 AI 處理了沒；還沒輪到就過一秒再回答。開著的會議室是還不會倒數的舊版時，直接算輪到
 * @param {number} grace 先留幾秒讓使用者自己按，0 是不留
 */
async function isHostTurn(grace) {
  if (!grace) return true;
  const watch = await call('/api/permission/watch', { seconds: grace }).catch(() => null);
  if (!watch || (watch.until && Date.now() >= watch.until)) return true;
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return false;
}

const commands = {
  async api() {
    const [method = '', route = ''] = args;
    if (!/^(GET|POST)$/i.test(method) || !route) throw new Error(USAGE);
    // Git Bash 會把開頭是 / 的參數改成 Windows 路徑，所以名稱不帶 /api/
    const url = `/api/${route.replace(/^\/?api\//, '')}`;
    console.log(JSON.stringify(await call(url, method.toUpperCase() === 'POST' ? readApiBody() : undefined), null, 1));
  },
  async 'install-skill'() {
    const installed = installSkill();
    if (!installed.length) throw new Error('這台電腦找不到 Claude Code、Codex 或 agy 的設定資料夾，沒有裝');
    for (const x of installed) console.log(`已裝進 ${x.label}：${x.file}`);
    console.log('重開 AI 對話後，講「你來主持會議」或輸入 /ai-meeting-host 就能用');
  },
  async start() {
    if (args.includes('--new')) await pickFreePort();
    const running = await currentState();
    if (!running) {
      await assertCanOpen(port);
      const child = launch();
      if (!await waitUntil(60, Boolean, () => child.exitCode !== null)) {
        throw new Error(`會議室沒有啟動成功，紀錄在 ${logFile()}：\n${fs.readFileSync(logFile(), 'utf8')}`);
      }
    }
    const resumed = running ? null : await currentState();
    if (args.includes('--open')) openPage();
    console.log(`${running ? '會議室已經開著' : '會議室已啟動'}：${baseUrl()}`);
    if (resumed?.messages.length) console.log(`接回了上次沒有正常關閉的會議，議題：${resumed.topic || '（無）'}，${resumed.messages.length} 則訊息。要開新的會，改用 start --new`);
    console.log(`要關掉：按網頁上的「關閉會議室」、雙擊 stop.bat，或執行 node room.js stop --port ${port}`);
  },
  async status() {
    const rooms = (await openRooms()).filter((r) => !option('--port') || r.port === port);
    if (!rooms.length) {
      console.log('會議室沒開');
      process.exitCode = 1;
      return;
    }
    for (const r of rooms) console.log(`${describeRoom(r)}　${r.running ? r.status || '進行中' : '沒有人在發言'}`);
  },
  async wait() {
    const since = Number(option('--since')) || 0;
    const grace = Number(option('--grace')) || 0;
    for (;;) {
      const r = await call(`/api/wait?since=${since}&timeout=240`);
      if (r.pending.length ? await isHostTurn(grace) : !r.running) {
        console.log(JSON.stringify(args.includes('--brief') ? await briefRound(r) : r, null, 1));
        return;
      }
    }
  },
  async watch() {
    const warn = Number(option('--warn')) || 6;
    const limit = Number(option('--stop')) || 0;
    const total = Number(option('--for')) || 0;
    const minQuota = Number(option('--min-quota')) || 0;
    const heavy = (Number(option('--heavy')) || 30) * 10000;
    const startedAt = Date.now();
    const spent = new Map();
    let last = null;
    let since = Date.now();
    let warned = false;
    let askedAt;
    const contextWarned = new Set();
    const lastActivity = new Map();
    for (;;) {
      const s = await call('/api/summary').catch((e) => ({ error: e.message }));
      if (s.error) console.log(`[監看失敗] ${s.error}`);
      else {
        const time = s.question?.time ?? null;
        if (askedAt === undefined) askedAt = time;
        else if (time !== askedAt) {
          console.log('[本輪結束]（主持人已發下一輪提問，這支監看退出）');
          return;
        }
        const speaking = (s.participants || []).filter((p) => p.state === 'speaking').map((p) => p.name).join('、');
        for (const p of s.participants || []) {
          if (p.contextWarnAt == null || p.lastContext < p.contextWarnAt || contextWarned.has(p.name)) continue;
          contextWarned.add(p.name);
          console.log(`[上下文警告] ${p.name} 上次發言上下文 ${tenThousands(p.lastContext)} 萬（模型視窗 ${tenThousands(p.contextWindow)} 萬，門檻 ${tenThousands(p.contextWarnAt)} 萬）`);
        }
        if (s.status !== last) {
          console.log(last === null ? `[開始監看] ${s.status}` : `[換人] ${s.status}（上一段耗時 ${((Date.now() - since) / 60000).toFixed(1)} 分）`);
          last = s.status;
          since = Date.now();
          warned = false;
        }
        for (const p of s.participants || []) {
          if (p.state !== 'speaking' || !p.activity || lastActivity.get(p.name) === p.activity) continue;
          lastActivity.set(p.name, p.activity);
          console.log(`[動作] ${p.name} 正在${p.activity}`);
        }
        for (const p of s.participants || []) {
          const used = p.tokens - (spent.get(p.name) ?? p.tokens);
          spent.set(p.name, p.tokens);
          if (used > heavy) console.log(`[用量警告] ${p.name} 剛才用了 ${tenThousands(used)} 萬 token（他共 ${tenThousands(p.tokens)} 萬，整場 ${tenThousands(s.tokens)} 萬）`);
        }
        const timeUp = total && Date.now() - startedAt >= total * 60000 ? `已經跑了 ${total} 分鐘` : '';
        const reason = s.running && ((minQuota && lowQuota(s, minQuota)) || timeUp);
        if (reason) {
          await call('/api/stop', {});
          console.log(`[已中斷] ${reason}`);
          return;
        }
        const minutes = (Date.now() - since) / 60000;
        if (speaking && limit && minutes >= limit) {
          await call('/api/stop', {});
          console.log(`[已中斷] ${speaking} 講了 ${minutes.toFixed(1)} 分鐘，超過停損 ${limit} 分鐘`);
          return;
        }
        if (speaking && minutes >= warn && !warned) {
          console.log(`[超時警告] ${speaking} 已講 ${minutes.toFixed(1)} 分鐘`);
          warned = true;
        }
        if (!s.running) {
          console.log('[本輪結束]');
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 30000));
    }
  },
  async stop() {
    const force = args.includes('--force');
    const targets = args.includes('--all') ? (await openRooms()).map((r) => r.port) : (await currentState()) ? [port] : [];
    if (!targets.length) console.log('會議室本來就沒開');
    for (port of targets) {
      try {
        await closeRoom(force);
      } catch (e) {
        console.error(`${baseUrl()}：${e.message}`);
        process.exitCode = 2;
      }
    }
  },
};

if (!commands[name]) {
  console.log(USAGE);
  process.exitCode = name ? 1 : 0;
} else {
  commands[name]().catch((e) => {
    console.error(e.message);
    process.exitCode = 2;
  });
}
