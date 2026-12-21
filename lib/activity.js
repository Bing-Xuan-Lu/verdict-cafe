const path = require('path');

const MAX_DETAIL = 40;

/**
 * 截短動作後面帶的檔名或指令
 * @param {unknown} text
 */
function short(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > MAX_DETAIL ? s.slice(0, MAX_DETAIL - 1) + '…' : s;
}

/**
 * @param {unknown} file
 */
function fileName(file) {
  return file ? path.basename(String(file)) : '';
}

/**
 * Codex 的指令外面包了一層 powershell.exe -Command "…"，只留裡面真正執行的那段
 * @param {unknown} command
 */
function innerCommand(command) {
  const s = String(command || '');
  const m = s.match(/-Command\s+"([\s\S]*)"\s*$/) || s.match(/-Command\s+([\s\S]*)$/);
  return short(m ? m[1].replace(/\\"/g, '"') : s);
}

/**
 * 每讀到一行就交給 onLine，同時把整段輸出留著給結束時解析
 * @param {import('stream').Readable} stream
 * @param {(line: string) => void} onLine
 */
function eachLine(stream, onLine) {
  let rest = '';
  stream.on('data', (chunk) => {
    rest += chunk;
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const line of lines) if (line.trim()) onLine(line);
  });
  stream.on('end', () => { if (rest.trim()) onLine(rest); });
}

/**
 * Claude stream-json 的一行事件換成白話動作；不是動作就回空字串
 * @param {any} ev
 */
function fromClaude(ev) {
  if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) return '';
  const last = ev.message.content.at(-1) || {};
  if (last.type === 'thinking') return '思考中';
  if (last.type === 'text') return '寫回答中';
  if (last.type !== 'tool_use') return '';
  const input = last.input || {};
  if (last.name === 'Read') return `讀 ${fileName(input.file_path)}`;
  if (last.name === 'Grep') return `搜尋 ${short(input.pattern)}`;
  if (last.name === 'Glob') return `找檔 ${short(input.pattern)}`;
  return `用 ${short(last.name)}`;
}

/**
 * Codex exec --json 的一行事件換成白話動作
 * @param {any} ev
 */
function fromCodex(ev) {
  const item = ev.item || {};
  if (ev.type === 'turn.started') return '思考中';
  if (ev.type === 'item.started' && item.type === 'command_execution') return `執行 ${innerCommand(item.command)}`;
  if (ev.type === 'item.started' && item.type === 'mcp_tool_call') return `用 ${short(item.tool || item.server)}`;
  if (ev.type === 'item.started' && item.type === 'web_search') return `上網查 ${short(item.query)}`;
  if (ev.type === 'item.completed' && (item.type === 'command_execution' || item.type === 'agent_message' || item.type === 'reasoning')) return '思考中';
  return '';
}

/**
 * agy stream-json 的一行事件換成白話動作
 * @param {any} ev
 */
function fromAgy(ev) {
  const step = ev.event === 'step_update' ? ev.step_update || {} : null;
  if (!step) return '';
  if (step.step_type === 'tool' && step.state === 'ACTIVE') {
    const p = step.tool_info?.parameters || {};
    if (step.tool_name === 'read_file') return `讀 ${fileName(p.Path || p.path)}`;
    if (step.tool_name === 'run_command') return `執行 ${short(p.CommandLine || p.command || Object.values(p).find((v) => typeof v === 'string'))}`;
    return `用 ${short(step.tool_name)}`;
  }
  if (step.step_type === 'agent_response') return step.state === 'ACTIVE' && step.text_delta ? '寫回答中' : '思考中';
  return '';
}

module.exports = { eachLine, fromClaude, fromCodex, fromAgy };
