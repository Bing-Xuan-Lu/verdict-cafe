const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { findBin, killTree } = require('./proc');

const LOAD_TIMEOUT_MS = 30000;
/** 網站收了連線卻不回應時，瀏覽器的指令永遠不會有回答，要自己放棄 */
const REPLY_TIMEOUT_MS = 30000;
const SETTLE_LIMIT_MS = 8000;
const QUIET_MS = 400;
const MIN_FREE_MB = 400;
const VIEW_HEIGHT = 900;
const SHOT_HEIGHT_LIMIT = 4000;
const PHONE_WIDTH = 480;
const DEFAULT_WIDTH = 1280;
/** 會議室用系統管理員開的時候，瀏覽器會降低權限重開自己，管線就斷了；這兩個參數叫它不要重開 */
const STAY_FLAGS = ['--do-not-de-elevate', '--edge-skip-compat-layer-relaunch'];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 這台電腦上可以用的 Chrome 或 Edge；MEET_BROWSER 可以指定別的位置 */
function findBrowser() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const places = [
    process.env.MEET_BROWSER,
    ...['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].flatMap((x) => roots.map((root) => path.join(root, x))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  const found = places.find((x) => fs.existsSync(x));
  if (found || process.platform === 'win32') return found || '';
  return ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'].map(findBin).find(Boolean) || '';
}

/** 透過管線跟瀏覽器收送指令，不用另外裝套件，也不開連接埠 */
class Connection {
  /**
   * @param {import('child_process').ChildProcess} child
   */
  constructor(child) {
    this.out = child.stdio[3];
    this.waiting = new Map();
    this.listeners = [];
    this.lastId = 0;
    let rest = Buffer.alloc(0);
    child.stdio[4].on('data', (chunk) => {
      rest = Buffer.concat([rest, chunk]);
      for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
        this.receive(JSON.parse(rest.subarray(0, end).toString('utf8')));
        rest = rest.subarray(end + 1);
      }
    });
    for (const pipe of [this.out, child.stdio[4]]) pipe.on('error', (e) => this.fail(e.message));
    child.on('error', (e) => this.fail(e.message));
    child.on('exit', () => this.fail('瀏覽器自己關掉了'));
  }

  /**
   * 有編號的是指令的回答，沒有的是瀏覽器主動通知
   * @param {object} message
   */
  receive({ id, result, error, method, params }) {
    if (!id) {
      for (const listen of this.listeners) listen(method, params);
      return;
    }
    const job = this.waiting.get(id);
    this.waiting.delete(id);
    clearTimeout(job?.timer);
    if (error) job?.reject(new Error(error.message));
    else job?.resolve(result);
  }

  /**
   * 瀏覽器沒了，還在等的指令全部失敗
   * @param {string} reason
   */
  fail(reason) {
    this.closed ||= reason;
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.waiting.clear();
  }

  /**
   * 等太久的指令當作失敗
   * @param {number} id
   * @param {string} what 在等什麼
   */
  giveUp(id, what) {
    const { reject } = this.waiting.get(id);
    this.waiting.delete(id);
    reject(new Error(`等了 ${REPLY_TIMEOUT_MS / 1000} 秒沒有回應：${what}`));
  }

  /**
   * 送一個指令，等瀏覽器回答
   * @param {string} method
   * @param {object} [params]
   * @param {string} [sessionId]
   * @returns {Promise<any>}
   */
  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error(this.closed));
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.giveUp(id, params.url || method), REPLY_TIMEOUT_MS);
      this.waiting.set(id, { resolve, reject, timer });
      this.out.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }
}

/** 瀏覽器裡的一頁 */
class Page {
  /**
   * @param {Connection} link
   * @param {string} sessionId
   */
  constructor(link, sessionId) {
    this.link = link;
    this.sessionId = sessionId;
    this.inflight = new Set();
    this.busyAt = Date.now();
    this.loading = false;
    this.status = 0;
    this.errors = [];
    this.dialogs = [];
    link.listeners.push((method, params) => this.onEvent(method, params));
  }

  /**
   * 對這一頁送指令
   * @param {string} method
   * @param {object} [params]
   */
  send(method, params) {
    return this.link.send(method, params, this.sessionId);
  }

  /**
   * 記下載入狀態、錯誤訊息和跳出來的對話框
   * @param {string} method
   * @param {any} params
   */
  onEvent(method, params) {
    const settled = () => { this.inflight.delete(params.requestId); this.busyAt = Date.now(); };
    const on = {
      'Network.requestWillBeSent': () => { this.inflight.add(params.requestId); this.busyAt = Date.now(); },
      'Network.loadingFinished': settled,
      'Network.loadingFailed': settled,
      'Network.responseReceived': () => { if (params.type === 'Document' && params.frameId === this.frameId) this.status = params.response.status; },
      'Page.frameStartedLoading': () => { if (params.frameId === this.frameId) this.loading = true; },
      'Page.frameStoppedLoading': () => { if (params.frameId === this.frameId) this.loading = false; },
      'Runtime.exceptionThrown': () => this.errors.push(params.exceptionDetails.exception?.description?.split('\n')[0] || params.exceptionDetails.text),
      'Log.entryAdded': () => { if (params.entry.level === 'error') this.errors.push([params.entry.text, params.entry.url].filter(Boolean).join(' ')); },
      'Page.javascriptDialogOpening': () => {
        this.dialogs.push(params.message);
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch((e) => this.errors.push(e.message));
      },
    }[method];
    on?.();
  }

  /**
   * 設好畫面寬度和登入資料，再開第一頁
   * @param {{width: number, cookies: object[], url: string}} opt
   */
  async open({ width, cookies, url }) {
    await Promise.all(['Page', 'Runtime', 'Network', 'Log'].map((x) => this.send(`${x}.enable`)));
    this.frameId = (await this.send('Page.getFrameTree')).frameTree.frame.id;
    await this.send('Emulation.setDeviceMetricsOverride', { width, height: VIEW_HEIGHT, deviceScaleFactor: 1, mobile: width <= PHONE_WIDTH });
    if (cookies.length) await this.send('Network.setCookies', { cookies: cookies.map((x) => (x.domain || x.url ? x : { ...x, url })) });
    await this.goto(url);
  }

  /**
   * 開網址，等到整頁載入完
   * @param {string} url
   */
  async goto(url) {
    const { errorText } = await this.send('Page.navigate', { url });
    if (errorText) throw new Error(`打不開 ${url}：${errorText}`);
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (await this.read('document.readyState').catch(() => '') !== 'complete') {
      if (Date.now() > deadline) throw new Error(`${url} 超過 ${LOAD_TIMEOUT_MS / 1000} 秒還沒開完`);
      await pause(100);
    }
    await this.settle();
  }

  /** 等畫面不再載入東西；一直有連線的頁面等到上限就算好了 */
  async settle() {
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    await pause(150);
    while (Date.now() < deadline && (this.loading || this.inflight.size || Date.now() - this.busyAt < QUIET_MS)) await pause(50);
  }

  /**
   * 在頁面上算一個值
   * @param {string} expression
   */
  async read(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] || exceptionDetails.text);
    return result.value;
  }

  /**
   * 在頁面上執行一個函式
   * @param {Function} fn 只能用傳進去的參數
   * @param {...any} args
   */
  run(fn, ...args) {
    return this.read(`(${fn})(${args.map((x) => JSON.stringify(x ?? null)).join(',')})`);
  }

  /**
   * 整頁截圖；先捲到底，捲到才載入的圖片才會出來
   * @param {string} file
   */
  async shoot(file) {
    await this.run(async (step) => {
      for (let y = 0; y < Math.min(document.documentElement.scrollHeight, 12000); y += step) {
        window.scrollTo(0, y);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      window.scrollTo(0, 0);
      await document.fonts?.ready;
    }, VIEW_HEIGHT);
    await this.settle();
    const { width, height } = await this.run(() => ({ width: window.innerWidth, height: Math.max(document.documentElement.scrollHeight, window.innerHeight) }));
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(height, SHOT_HEIGHT_LIMIT), scale: 1 },
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }
}

/**
 * 刪掉暫存的瀏覽器設定；防毒軟體可能還鎖著，刪不掉就留給系統清暫存時一起清，不影響測試結果
 * @param {string} dir
 */
function dropProfile(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`瀏覽器的暫存資料夾沒刪掉：${dir}（${e.message}）`);
  }
}

/**
 * 關掉這次開的瀏覽器，叫不動就強制結束
 * @param {import('child_process').ChildProcess} child
 * @param {Connection} link
 */
async function closeBrowser(child, link) {
  const closed = new Promise((resolve) => { child.once('exit', resolve); });
  if (child.exitCode !== null || !child.pid) return;
  await Promise.race([Promise.all([closed, link.send('Browser.close').catch(() => null)]), pause(3000)]);
  if (child.exitCode === null) killTree(child);
}

/**
 * 開一個看不見的瀏覽器做完一件事就關掉；用全新的暫存設定，不會碰到使用者自己的瀏覽器
 * @template T
 * @param {{url: string, width?: number, cookies?: object[]}} opt
 * @param {(page: Page) => Promise<T>} job
 * @returns {Promise<T>}
 */
async function withPage({ url, width, cookies = [] }, job) {
  const bin = findBrowser();
  if (!bin) throw new Error('這台電腦找不到 Chrome 或 Edge；裝在別的地方就用環境變數 MEET_BROWSER 指定');
  const free = Math.round(os.freemem() / 1048576);
  if (free < MIN_FREE_MB) throw new Error(`這台電腦的記憶體只剩 ${free} MB，先不開瀏覽器，免得整台變慢；關掉一些程式再試`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-browser-'));
  const child = spawn(bin, [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', ...STAY_FLAGS,
    '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const link = new Connection(child);
  try {
    const { targetId } = await link.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(link, sessionId);
    await page.open({ url, width: Number(width) || DEFAULT_WIDTH, cookies });
    return await job(page);
  } finally {
    await closeBrowser(child, link);
    dropProfile(profile);
  }
}

/**
 * 只要一張整頁截圖
 * @param {{url: string, width?: number, file: string}} opt
 */
function shootPage({ url, width, file }) {
  return withPage({ url, width }, (page) => page.shoot(file));
}

module.exports = { findBrowser, withPage, shootPage, DEFAULT_WIDTH };
