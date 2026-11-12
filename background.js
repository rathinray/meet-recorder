// Service worker: coordinates popup <-> offscreen recorder, badge, downloads, auto-stop.
// Note: this worker can be shut down at any time, so all state lives in chrome.storage.session.

// Matches both meet.google.com/abc-defg-hij and the newer meet.google.com/meet/abc-defg-hij.
const MEET_CALL_RE = /^https:\/\/meet\.google\.com\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}(\b|\/|\?|$)/i;
const OFFSCREEN_URL = 'offscreen.html';

async function getState() {
  const { rec } = await chrome.storage.session.get('rec');
  return rec || { recording: false };
}

async function setState(rec) {
  await chrome.storage.session.set({ rec });
}

async function hasOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctxs.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Record the Google Meet tab stream and keep its audio audible while recording.'
  });
}

async function closeOffscreen() {
  if (await hasOffscreen()) {
    try { await chrome.offscreen.closeDocument(); } catch (_) {}
  }
}

// Close the offscreen page only when nothing needs it (no recording, no download reading its blob).
async function closeOffscreenIfIdle() {
  const [state, { downloadId }] = await Promise.all([getState(), chrome.storage.session.get('downloadId')]);
  if (!state.recording && !downloadId) await closeOffscreen();
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

// Show a short status badge, then clear it unless a new recording has started meanwhile.
function flashBadge(text, color) {
  setBadge(text, color);
  setTimeout(async () => {
    if (!(await getState()).recording) setBadge('');
  }, 4000);
}

async function clearPending(tabId) {
  const { pending } = await chrome.storage.session.get('pending');
  if (pending && (tabId === undefined || pending.tabId === tabId)) {
    await chrome.storage.session.remove('pending');
    if (!(await getState()).recording) setBadge('');
  }
}

// The shortcut actually assigned in Chrome ('' if none, e.g. it clashed with another extension).
async function getShortcut() {
  try {
    const cmds = await chrome.commands.getAll();
    const c = cmds.find((x) => x.name === 'toggle-recording');
    return (c && c.shortcut) || '';
  } catch (_) {
    return '';
  }
}

function sanitize(name) {
  return (name || 'meet')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'meet';
}

// e.g. "12-Nov-2026 01.51 PM" (dd-mmm-yyyy, 12-hour; ':' isn't allowed in Windows file names).
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const h = d.getHours() % 12 || 12;
  const ampm = d.getHours() < 12 ? 'AM' : 'PM';
  return `${p(d.getDate())}-${MONTHS[d.getMonth()]}-${d.getFullYear()} ${p(h)}.${p(d.getMinutes())} ${ampm}`;
}

async function getMicMuted(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'get-mic-state' });
    return !!(res && res.muted);
  } catch (_) {
    return false;
  }
}

async function startRecording({ streamId, tabId, mode, format, includeMic, title }) {
  const state = await getState();
  if (state.recording) throw new Error('A recording is already in progress.');

  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'start',
    streamId,
    mode,
    format,
    includeMic,
    micMuted: includeMic ? await getMicMuted(tabId) : false
  });
  if (!res || !res.ok) {
    await closeOffscreenIfIdle();
    throw new Error((res && res.error) || 'Could not start recording.');
  }

  await setState({
    recording: true,
    tabId,
    mode,
    title: sanitize(title),
    startedAt: Date.now(),
    micActive: !!res.micActive
  });
  setBadge('REC', '#d93025');
  await chrome.storage.session.remove('pending');
  chrome.tabs.sendMessage(tabId, { type: 'hide-banner' }).catch(() => {});
}

async function resetState() {
  await setState({ recording: false });
  setBadge('');
}

async function stopRecording() {
  const state = await getState();
  if (!(await hasOffscreen())) {
    // Stale state (e.g. browser restarted) - just reset.
    await resetState();
    return;
  }
  if (!state.recording) return;
  const res = await chrome.runtime
    .sendMessage({ target: 'offscreen', type: 'stop' })
    .catch(() => null);
  // Offscreen page has no active recorder (it crashed or already saved) - don't stay stuck on "Recording".
  if (!res || res.active === false) {
    await resetState();
    await closeOffscreenIfIdle();
  }
}

// Start recording a given tab using the saved popup settings.
async function startFromTab(tab) {
  const s = await chrome.storage.local.get({ mode: 'video', format: 'mp3', includeMic: true });
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  await startRecording({
    streamId,
    tabId: tab.id,
    title: tab.title || 'meet',
    mode: s.mode,
    format: s.format,
    includeMic: s.includeMic
  });
}

function showStartError(tabId, message) {
  flashBadge('ERR', '#d93025');
  chrome.tabs
    .sendMessage(tabId, { type: 'show-banner', text: `Meet Recorder could not start: ${message}` })
    .catch(() => {});
}

// Reminder card is showing: mark the tab so clicking the extension icon starts recording right away.
async function handleReminderShown(tab) {
  if (!tab || !tab.id) return;
  if ((await getState()).recording) return;
  await chrome.storage.session.set({ pending: { tabId: tab.id } });
  setBadge('REC?', '#f9ab00');
}

// Content script saw the user leave the call (Meet keeps the same URL, so URL checks miss this).
async function handleLeftCall(tab) {
  if (!tab || !tab.id) return;
  await clearPending(tab.id);
  const state = await getState();
  if (!state.recording || state.tabId !== tab.id) return;
  const { autoStop = true } = await chrome.storage.local.get('autoStop');
  if (autoStop) await stopRecording();
}

async function handleMicState(tab, muted) {
  if (!tab || !tab.id) return;
  const state = await getState();
  if (state.recording && state.tabId === tab.id) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'mic-mute', muted }).catch(() => {});
  }
}

async function saveRecording({ url, ext }) {
  const state = await getState();
  const base = `${state.title || 'meet'} ${stamp()}`;
  const filename = `MeetRecordings/${base}.${ext}`;
  await setState({ recording: false });
  setBadge('');
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    await chrome.storage.session.set({ downloadId });
  } catch (e) {
    console.error('Download failed', e);
    flashBadge('ERR', '#d93025');
    await chrome.storage.session.remove('downloadId');
    await closeOffscreenIfIdle();
  }
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const { downloadId } = await chrome.storage.session.get('downloadId');
  if (delta.id !== downloadId) return;
  const result = delta.state.current;
  if (result === 'complete' || result === 'interrupted') {
    await chrome.storage.session.remove('downloadId');
    if (!(await getState()).recording) {
      flashBadge(result === 'complete' ? 'OK' : 'ERR', result === 'complete' ? '#188038' : '#d93025');
    }
    await closeOffscreenIfIdle();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;

  switch (msg.type) {
    case 'left-call':
      handleLeftCall(sender.tab);
      return;

    case 'get-status':
      Promise.all([getState(), getShortcut()]).then(([s, shortcut]) =>
        sendResponse({ recording: !!s.recording && !!sender.tab && s.tabId === sender.tab.id, shortcut })
      );
      return true;

    case 'reminder-shown':
      handleReminderShown(sender.tab);
      return;

    case 'reminder-dismissed':
      if (sender.tab) clearPending(sender.tab.id);
      return;

    case 'mic-state':
      handleMicState(sender.tab, msg.muted);
      return;

    case 'start-request':
      startRecording(msg)
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;

    case 'stop-request':
      stopRecording().then(() => sendResponse({ ok: true }));
      return true;

    case 'tick': {
      const mins = Math.floor(msg.seconds / 60);
      setBadge(mins < 1 ? 'REC' : `${mins}m`, '#d93025');
      return;
    }

    case 'save':
      saveRecording(msg).then(() => sendResponse({ ok: true }));
      return true;

    case 'recorder-error':
      // The offscreen page still saves whatever was recorded; just log it.
      console.error('Recorder error:', msg.error);
      return;
  }
});

// Auto-stop when the call tab closes or navigates away from the call page.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await clearPending(tabId);
  const state = await getState();
  if (state.recording && state.tabId === tabId) stopRecording();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  if (!MEET_CALL_RE.test(changeInfo.url)) await clearPending(tabId);
  const state = await getState();
  if (!state.recording || state.tabId !== tabId) return;
  const { autoStop = true } = await chrome.storage.local.get('autoStop');
  if (autoStop && !MEET_CALL_RE.test(changeInfo.url)) stopRecording();
});

// Keyboard shortcut (default Alt+R; changeable at chrome://extensions/shortcuts). A shortcut counts as invoking the extension, so tab capture is allowed.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-recording') return;
  const state = await getState();
  if (state.recording) {
    stopRecording();
    return;
  }
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !MEET_CALL_RE.test(tab.url || '')) return;
  try {
    await startFromTab(tab);
  } catch (e) {
    const message = (e && e.message) || String(e);
    console.error('Shortcut start failed:', message);
    showStartError(tab.id, message);
  }
});

// Reset stale state when the browser starts.
chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.session.remove(['pending', 'downloadId']);
  await resetState();
});
