let sending = false;

async function send() {
  const text = $('textInput').value.trim();
  if (!text || sending || (state.running && !state.pair)) return;
  sending = true;
  clampTurns();
  $('sendBtn').disabled = true;
  try {
    await flushSettings();
    await api('/api/send', {
      text, by: 'user',
      mode: $('modeSel').value,
      length: $('lengthSel').value,
      rounds: Number($('roundsInput').value) || 1,
      maxTurns: Number($('maxInput').value) || 8,
      ...limitValues(),
      lite: $('liteChk').checked,
      pasted: $('pastedChk').checked,
    });
    $('textInput').value = '';
    $('pastedChk').checked = false;
    pickedLimits = null;
    renderSendMore();
  } catch (e) {
    showError(e);
  } finally {
    sending = false;
    render();
  }
}

$('sendBtn').addEventListener('click', send);
$('stopBtn').addEventListener('click', () => api('/api/stop', {}).catch(showError));
$('chips').addEventListener('click', (e) => {
  const name = e.target.closest('[data-chip]')?.dataset.chip;
  if (!name) return;
  const ta = $('textInput');
  ta.value = `@${name} ${ta.value}`.trimEnd() + ' ';
  ta.focus();
});
$('textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
});
