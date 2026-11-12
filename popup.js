// Matches both meet.google.com/abc-defg-hij and the newer meet.google.com/meet/abc-defg-hij.
const MEET_CALL_RE = /^https:\/\/meet\.google\.com\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}(\b|\/|\?|$)/i;

const $ = (id) => document.getElementById(id);
let ticker = null;
let activeTab = null;

function showError(text) {
  const el = $('err');
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

async function getState() {
  const { rec } = await chrome.storage.session.get('rec');
  return rec || { recording: false };
}

async function render() {
  const state = await getState();
  const recording = !!state.recording;

  $('dot').classList.toggle('rec', recording);
  $('status').textContent = recording ? 'Recording…' : 'Ready';
  $('timer').classList.toggle('hidden', !recording);
  $('settings').classList.toggle('hidden', recording);
  $('start').classList.toggle('hidden', recording);
  $('stop').classList.toggle('hidden', !recording);

  clearInterval(ticker);
  if (recording) {
    const tick = () => ($('timer').textContent = fmt(Date.now() - state.startedAt));
    tick();
    ticker = setInterval(tick, 500);
  } else {
    const onCall = activeTab && MEET_CALL_RE.test(activeTab.url || '');
    $('start').disabled = !onCall;
    if (!onCall) showError('Open a Meet call to record.');
  }
}

async function checkMicPermission() {
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    const update = () => $('micGrant').classList.toggle('hidden', status.state === 'granted' || !$('mic').checked);
    status.onchange = update;
    update();
    $('mic').addEventListener('change', update);
  } catch (_) {
    /* permissions API unavailable - ignore */
  }
}

async function loadSettings() {
  const s = await chrome.storage.local.get({
    mode: 'video', format: 'mp3', includeMic: true, autoStop: true, remind: true
  });
  $('remind').checked = s.remind;
  document.querySelector(`input[name="mode"][value="${s.mode}"]`).checked = true;
  $('mic').checked = s.includeMic;
  $('autostop').checked = s.autoStop;
  $('format').value = s.format;
  updateControls();
}

// Format choice only applies to audio-only recordings.
function updateControls() {
  const audio = document.querySelector('input[name="mode"]:checked').value === 'audio';
  $('formatRow').classList.toggle('hidden', !audio);
}

function saveSettings() {
  chrome.storage.local.set({
    mode: document.querySelector('input[name="mode"]:checked').value,
    format: $('format').value,
    includeMic: $('mic').checked,
    autoStop: $('autostop').checked,
    remind: $('remind').checked
  });
}

// Show the shortcut Chrome actually assigned (it can be missing if another extension uses it).
chrome.commands.getAll().then((cmds) => {
  const c = cmds.find((x) => x.name === 'toggle-recording');
  $('shortcut').textContent = (c && c.shortcut) || 'not set';
});
$('shortcutLink').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

$('grantLink').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') });
});

document.querySelectorAll('input, select').forEach((el) => el.addEventListener('change', saveSettings));
document.querySelectorAll('input[name="mode"]').forEach((el) => el.addEventListener('change', updateControls));

$('start').addEventListener('click', async () => {
  showError('');
  saveSettings();
  $('start').disabled = true;
  try {
    // Must be requested from the popup (user gesture on this tab).
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id });
    const res = await chrome.runtime.sendMessage({
      type: 'start-request',
      streamId,
      tabId: activeTab.id,
      title: activeTab.title || 'meet',
      mode: document.querySelector('input[name="mode"]:checked').value,
      format: $('format').value,
      includeMic: $('mic').checked
    });
    if (!res || !res.ok) throw new Error((res && res.error) || 'Failed to start.');
    window.close();
  } catch (e) {
    showError(e.message);
    $('start').disabled = false;
  }
});

$('stop').addEventListener('click', async () => {
  $('stop').disabled = true;
  await chrome.runtime.sendMessage({ type: 'stop-request' });
  window.close();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.rec) render();
});

(async () => {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await loadSettings();
  await checkMicPermission();
  await render();

  // Auto-start was blocked earlier on this tab: opening the popup now grants permission, so start immediately.
  const { pending } = await chrome.storage.session.get('pending');
  const state = await getState();
  if (pending && activeTab && pending.tabId === activeTab.id && !state.recording && !$('start').disabled) {
    $('start').click();
  }
})();
