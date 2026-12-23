const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { removeFile } = require('./remove');
const { Records } = require('./records');

const ROOMS_DIR = path.join(DATA_DIR, 'rooms');
const HISTORY_FILE = path.join(DATA_DIR, 'history.jsonl');
const REPLAY_DIR = path.join(DATA_DIR, 'replays');
const KEEP_DAYS = 14;
const FIRST_PORT = 3939;
const MAX_ROOMS = Math.max(1, Number(process.env.MEET_MAX_ROOMS) || 2);

/**
 * @param {number} port
 */
function roomFile(port) {
  return path.join(ROOMS_DIR, `${port}.json`);
}

/**
 * 登記這間會議室開著，其他會議室靠這份清單找到它
 * @param {number} port
 */
function register(port) {
  fs.mkdirSync(ROOMS_DIR, { recursive: true });
  fs.writeFileSync(roomFile(port), JSON.stringify({ port, pid: process.pid, openedAt: Date.now() }));
}

/**
 * @param {number} port
 */
function unregister(port) {
  removeFile(roomFile(port));
}

/**
 * 問一間會議室目前的摘要；沒在跑回 null，太忙沒回應就只回連接埠
 * @param {number} port
 */
async function askRoom(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/summary`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? { port, ...(await res.json()) } : null;
  } catch (e) {
    return e.name === 'TimeoutError' ? { port, topic: '', participants: [], messageCount: 0, unresponsive: true } : null;
  }
}

/**
 * 目前開著的會議室；登記檔還在但程式已經不在的順手清掉
 */
async function openRooms() {
  let files = [];
  try { files = fs.readdirSync(ROOMS_DIR); } catch { return []; }
  const ports = files.map((f) => Number(path.basename(f, '.json'))).filter(Boolean).sort((a, b) => a - b);
  const rooms = await Promise.all(ports.map(askRoom));
  ports.forEach((port, i) => { if (!rooms[i]) unregister(port); });
  return rooms.filter(Boolean);
}

/**
 * 一間會議室寫成一行，給命令列與錯誤訊息用
 * @param {{port: number, topic: string, participants: {name: string}[], messageCount: number}} room
 */
function describeRoom(room) {
  const people = room.participants.map((p) => '@' + p.name).join('、') || '沒有與會者';
  return `http://127.0.0.1:${room.port}　議題：${room.topic || '（無）'}　${people}　${room.messageCount} 則訊息`;
}

/**
 * 已經開滿時丟出錯誤，列出開著的是哪幾間、怎麼關
 * @param {number} port 正要開的那一間
 */
async function assertCanOpen(port) {
  const others = (await openRooms()).filter((r) => r.port !== port);
  if (others.length < MAX_ROOMS) return;
  throw new Error(`最多同時開 ${MAX_ROOMS} 間會議室，現在已經開滿：\n${others.map((r) => `  ${describeRoom(r)}`).join('\n')}\n要先關掉一間：按那一間網頁上的「關閉會議室」，或執行 node room.js stop --port <號碼>。上限可用環境變數 MEET_MAX_ROOMS 調整`);
}

/**
 * 刪掉結束超過保留天數的會議紀錄與整場發言；各專案資料夾裡的決議檔不動
 */
function purgeExpired() {
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  let replays = [];
  try { replays = fs.readdirSync(REPLAY_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const name of replays) {
    const file = path.join(REPLAY_DIR, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch {}
  }
  let lines = [];
  try { lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean); } catch { return; }
  const kept = lines.filter((line) => {
    try { return !(JSON.parse(line).endedAt < cutoff); } catch { return true; }
  });
  if (kept.length < lines.length) fs.writeFileSync(HISTORY_FILE, kept.map((line) => line + '\n').join(''), 'utf8');
}

/**
 * 留下一場會議的結果，會議室關掉後還查得到
 * @param {object} record
 */
function addHistory(record) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(HISTORY_FILE, JSON.stringify(record) + '\n', 'utf8');
  purgeExpired();
}

/**
 * 把整場發言存成一個檔，會議室關掉後還能逐則重看；檔名用會議開始時間，對得回會議紀錄那一行
 * @param {number} startedAt
 * @param {object} record
 */
function saveReplay(startedAt, record) {
  fs.mkdirSync(REPLAY_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPLAY_DIR, `${startedAt}.json`), JSON.stringify(record), 'utf8');
}

/**
 * 已結束的會議，由新到舊；replay 表示整場發言還在不在
 */
function listFinished() {
  let lines = [];
  try { lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  return lines.flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return [{ ...record, replay: fs.existsSync(path.join(REPLAY_DIR, `${record.startedAt}.json`)) }];
    } catch { return []; }
  }).sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * 讀一場已結束會議的發言，不含系統訊息
 * @param {number|string} startedAt 會議開始時間（毫秒）
 */
function readReplay(startedAt) {
  const key = String(startedAt);
  if (!/^\d+$/.test(key)) throw new Error('會議時間格式不對');
  const file = path.join(REPLAY_DIR, `${key}.json`);
  if (!fs.existsSync(file)) throw new Error('找不到這場會議的發言，可能已經刪掉了');
  const { messages } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { messages: messages.filter((m) => m.kind !== 'system').map(({ from, kind, text, time }) => ({ from, kind, text, time })) };
}

/**
 * 刪掉一場已結束會議的回放、會議紀錄，以及它寫在 data/meetings/ 底下的決議檔
 * @param {number|string} startedAt 會議開始時間（毫秒）
 */
function deleteMeeting(startedAt) {
  const key = String(startedAt);
  if (!/^\d+$/.test(key)) throw new Error('會議時間格式不對');
  const meetingsDir = path.resolve(DATA_DIR, 'meetings') + path.sep;
  const removed = [];
  const replay = path.join(REPLAY_DIR, `${key}.json`);
  if (fs.existsSync(replay)) { fs.unlinkSync(replay); removed.push(replay); }
  let lines = [];
  try { lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean); } catch {}
  const kept = [];
  for (const line of lines) {
    let record = null;
    try { record = JSON.parse(line); } catch {}
    if (!record || String(record.startedAt) !== key) { kept.push(line); continue; }
    for (const file of record.files || []) {
      const full = path.resolve(file);
      if (full.startsWith(meetingsDir) && fs.existsSync(full)) { fs.unlinkSync(full); removed.push(full); }
    }
  }
  if (kept.length < lines.length) {
    fs.writeFileSync(HISTORY_FILE, kept.map((line) => line + '\n').join(''), 'utf8');
    removed.push(`會議紀錄 ${lines.length - kept.length} 筆`);
  }
  if (new Records().removeMatch(key)) removed.push('戰績紀錄');
  return removed;
}

module.exports = { FIRST_PORT, MAX_ROOMS, register, unregister, openRooms, describeRoom, assertCanOpen, addHistory, saveReplay, purgeExpired, listFinished, readReplay, deleteMeeting };
