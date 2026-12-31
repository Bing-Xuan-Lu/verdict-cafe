/** 會議內容消失後還找得到什麼；只有 AI 發過言的會議才會留下紀錄 */
function replayNote() {
  return state.messages.some((m) => m.kind === 'ai')
    ? '整場發言會自動存進會議室的 data/replays/，保留 14 天後刪除。'
    : '還沒有 AI 發過言，這場不會留下紀錄。';
}

/** 結案前就清空或關閉，不會有決議檔 */
function decisionNote() {
  return meetingStatus()[0] === 'ended'
    ? '已經寫好的決議檔（data/meetings/）不受影響。'
    : '這場還沒按「結束會議」，不會有決議檔。';
}

async function clearMeeting() {
  if (state.running) return showError(new Error('會議進行中，先按停止再清空'));
  const yes = await askConfirm({
    tag: '會消失，不能復原', tone: 'danger', title: '清空這場會議？', ok: '清空會議', offerExport: state.messages.length > 0,
    points: [
      { label: '會消失', tone: 'lose', text: '畫面上所有發言、決議桌上的每一件，還有 AI 在這場會議裡的記憶。' },
      { label: '會留下', tone: 'keep', text: '與會者、議題和原始需求檔。' },
      { label: '紀錄', text: `${replayNote()}${decisionNote()}` },
    ],
  });
  if (!yes) return;
  await api('/api/clear', {});
  toast('會議已清空，與會者還在');
}

async function closeRoom() {
  const empty = !state.messages.length && !state.participants.length;
  const yes = await askConfirm({
    tag: empty ? '沒有內容會不見' : '會消失，不能復原', tone: empty ? 'safe' : 'danger', title: '關閉會議室？', ok: '關閉會議室', offerExport: state.messages.length > 0,
    points: empty ? [{ label: '現在', text: '會議室是空的，可以放心關。要再開會，雙擊 start.bat。' }] : [
      { label: '會消失', tone: 'lose', text: `與會者、議題、畫面上所有發言和決議桌。${state.running ? '正在發言的 AI 也會停掉。' : ''}` },
      { label: '紀錄', text: `${replayNote()}${decisionNote()}` },
    ],
  });
  if (yes) await api('/api/shutdown', { force: true });
}

async function endMeeting() {
  if (!state.participants.length) return showError(new Error('還沒有與會者，沒有東西可以寫進決議'));
  const open = (state.desk || []).filter((x) => !x.decision).length;
  const decided = (state.desk || []).length - open;
  const picked = await askConfirm({
    tag: '會存檔，不會消失', tone: 'safe', title: '結束會議', ok: '直接結束，不用 AI', alt: '請 AI 整理後結束',
    points: [
      { label: '直接結束', tone: 'keep', text: decided ? `會議室把決議桌上你決定的 ${decided} 件寫成決議檔，馬上好，不用額度。` : '決議桌上還沒有你決定的事，決議檔只會有發言紀錄和戰績。不用額度。' },
      { label: '請 AI 整理', text: '每位 AI 各寫一份決議和待辦清單，要等幾分鐘，會用到額度。有重點沒排上決議桌，或想要待辦清單時才需要。' },
      { label: '兩種都會', text: '存進會議室的 data/meetings/、累計戰績。發言和與會者都還在，之後想繼續問也可以。' },
      ...(open ? [{ label: '提醒', tone: 'lose', text: `決議桌還有 ${open} 件沒決定，會列在「還沒決定」。` }] : []),
    ],
  });
  if (!picked) return;
  await flushSettings();
  await api('/api/end', { by: 'user', byAi: picked === 'alt' });
  toast(picked === 'alt' ? 'AI 開始整理決議，寫好會列在對話裡' : '決議檔的位置列在對話最下面', 'info');
  showView('talk');
}

$('clearBtn').addEventListener('click', () => clearMeeting().catch(showError));
$('shutdownBtn').addEventListener('click', () => closeRoom().catch(showError));
$('endBtn').addEventListener('click', () => endMeeting().catch(showError));
