/**
 * 打完字離開欄位就自動套用的設定欄，旁邊一直標示有沒有套用成功
 * @param {object} opt
 * @param {HTMLInputElement|HTMLTextAreaElement} opt.input
 * @param {HTMLElement} opt.box 顯示狀態的地方
 * @param {() => string} opt.saved 會議室目前的值
 * @param {(value: string) => Promise<any>} opt.send
 * @param {() => {text: string, title?: string, warn?: boolean}} opt.idle 沒有待套用的字時顯示什麼
 * @param {(look: {text: string, title?: string, warn?: boolean}) => void} [opt.onPaint]
 * @param {string} opt.hint 還沒套用時教使用者怎麼做
 * @param {() => boolean} [opt.blocked] 會議室現在不收這項設定
 * @param {string} [opt.keepNote] 這一欄不能清空；清空時換回原本的，並用這句話告訴使用者
 */
function autoField({ input, box, saved, send, idle, hint, blocked = () => false, keepNote = '', onPaint = () => {} }) {
  let edited = false;
  let failed = '';
  let job = null;
  let waiting = false;

  const paint = () => {
    const look = job ? { text: '套用中…' }
      : failed ? { text: '沒套用成功', title: failed, warn: true }
        : edited ? { text: blocked() ? '尚未套用，等這一輪講完會自動套用' : `尚未套用，${hint}`, warn: true }
          : idle();
    box.className = `field-state${look.warn ? ' warn' : ''}`;
    if (box.textContent !== look.text) box.textContent = look.text;
    box.title = look.title || '';
    input.classList.toggle('unsaved', edited);
    onPaint(look);
  };

  const save = async () => {
    const value = input.value.trim();
    if (!value && keepNote) {
      input.value = saved();
      edited = false;
      toast(keepNote, 'info');
      return;
    }
    if (blocked()) throw new Error('會議進行中，等這一輪講完或先按停止');
    failed = '';
    try {
      await send(value);
    } catch (e) {
      failed = e.message;
      throw e;
    }
    if (input.value.trim() === value) edited = false;
  };

  const commit = () => {
    if (!job) {
      job = save().finally(() => { job = null; paint(); });
      paint();
    }
    return job;
  };

  input.addEventListener('input', () => {
    edited = input.value.trim() !== saved();
    failed = '';
    paint();
  });
  input.addEventListener('blur', () => {
    // 切到別的視窗複製路徑也會觸發 blur，這時焦點還在欄位上，字還沒打完
    if (document.activeElement === input || !edited) return;
    waiting = blocked();
    if (waiting) paint();
    else commit().catch(showError);
  });

  return {
    commit,
    /** 把還沒套用的字套用完；失敗會丟出原因 */
    async flush() {
      while (edited) await commit();
    },
    /** 會議室狀態有更新時呼叫 */
    sync() {
      if (waiting && !blocked()) {
        waiting = false;
        if (edited) commit().catch(showError);
      }
      if (!edited && !job && document.activeElement !== input && input.value !== saved()) input.value = saved();
      paint();
    },
  };
}

const topicField = autoField({
  input: $('topicInput'), box: $('topicState'), hint: '按 Enter',
  saved: () => state.topic || '', keepNote: '議題不能是空的，已經換回原本的',
  send: async (topic) => {
    await api('/api/topic', { topic });
    state.topic = topic;
  },
  idle: () => ({ text: state.topic ? '已套用' : '' }),
});

const reqField = autoField({
  input: $('reqInput'), box: $('reqState'), hint: '點一下別的地方',
  saved: () => (state.requirements || []).map((r) => r.path).join('\n'),
  send: (files) => api('/api/requirements', { files, by: 'user' }),
  blocked: () => state.running,
  idle: () => {
    const reqs = state.requirements || [];
    return reqs.length
      ? { text: `已套用 ${reqs.length} 份`, title: reqs.map((r) => `${r.path}（${r.size} 字）`).join('\n') }
      : { text: '' };
  },
  // 欄位平常收在按鈕後面，沒套用成功時要在按鈕上看得出來
  onPaint: (look) => {
    const count = state.requirements?.length;
    $('reqBtn').textContent = look.warn ? `需求檔${look.text.split('，')[0]}` : count ? `需求檔 ${count} 份` : '＋ 附原始需求檔';
    $('reqBtn').classList.toggle('warn', Boolean(look.warn));
    $('reqBtn').classList.toggle('keep-visible', Boolean(count || look.warn));
  },
});

/** 送出問題或結案前，議題與需求檔要先套用完，不然 AI 會照舊的答，白花額度 */
async function flushSettings() {
  await topicField.flush();
  await reqField.flush();
}

$('topicInput').addEventListener('keydown', (e) => {
  // 注音、倉頡選字時的 Enter 是在確認選字
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  topicField.flush().catch(showError);
});
