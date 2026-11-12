// Content script on meet.google.com: shows the "Record this meeting?" reminder, reports when you
// leave the call (Meet keeps the same URL on the "You left the meeting" screen) and Meet's mic
// mute state.

(() => {
  // Matches /abc-defg-hij and the newer /meet/abc-defg-hij.
  const CALL_PATH_RE = /^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}/i;
  const LEAVE_SELECTOR = '[aria-label*="Leave call" i], [aria-label^="Leave" i]';
  const LEAVE_TICKS = 3; // ~4.5 s out of the call before we treat it as "left"

  let inCallSince = 0;
  let outTicks = 0;
  let banner = null;
  let lastMuted = null;
  let dismissed = false;     // user closed the reminder for this meeting / join
  let remindedPath = '';     // meeting page we've already reminded about on open

  function inCall() {
    if (!CALL_PATH_RE.test(location.pathname)) return false;
    // Leave button is the main signal; participant tiles only exist inside a call (not the lobby).
    return !!document.querySelector(LEAVE_SELECTOR) || !!document.querySelector('[data-participant-id]');
  }


  // Best-effort Meet mic state: true = muted, false = unmuted, null = can't tell.
  function micMuted() {
    const btn = document.querySelector('button[data-is-muted][aria-label*="microphone" i]');
    if (btn) return btn.getAttribute('data-is-muted') === 'true';
    if (document.querySelector('[aria-label*="Turn on microphone" i]')) return true;
    if (document.querySelector('[aria-label*="Turn off microphone" i]')) return false;
    return null;
  }

  function send(msg) {
    chrome.runtime.sendMessage(msg).catch(() => {});
  }

  // Card in the top-right corner, right under the toolbar's extension icon. Stays until recording
  // starts, the user leaves, or it's dismissed. With a shortcut it shows a big key hint + arrow.
  function showBanner(text, title = 'Meet Recorder', shortcut = null) {
    hideBanner();
    banner = document.createElement('div');
    banner.style.cssText =
      'position:fixed;top:30px;right:16px;z-index:2147483647;width:320px;box-sizing:border-box;' +
      'background:#202124;color:#fff;font:14px/1.45 system-ui,sans-serif;padding:14px 16px;' +
      'border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.45);border-left:4px solid #d93025;';

    if (shortcut !== null) {
      // Bouncing arrow pointing up at the Chrome toolbar, where the extension icon sits.
      const style = document.createElement('style');
      style.textContent = '@keyframes mr-bounce{50%{transform:translateY(-5px)}}';
      const arrow = document.createElement('div');
      arrow.textContent = '▲';
      arrow.title = 'The Meet Recorder icon is in the Chrome toolbar above';
      arrow.style.cssText =
        'position:absolute;top:-24px;right:18px;color:#d93025;font-size:20px;line-height:1;' +
        'animation:mr-bounce 1s ease-in-out infinite;';
      banner.append(style, arrow);
    }

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;font-weight:600;font-size:15px;margin-bottom:6px;';
    const dot = document.createElement('span');
    dot.style.cssText = 'width:10px;height:10px;border-radius:50%;background:#d93025;flex:none;';
    const h = document.createElement('span');
    h.textContent = title;
    h.style.flex = '1';
    const close = document.createElement('button');
    close.textContent = '×';
    close.title = 'Dismiss';
    close.style.cssText = 'background:none;border:0;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:0 2px;';
    close.onclick = () => {
      dismissed = true;
      hideBanner();
      send({ type: 'reminder-dismissed' });
    };
    head.append(dot, h, close);

    const body = document.createElement('div');
    body.textContent = text;
    body.style.opacity = '.9';
    banner.append(head, body);

    if (shortcut) {
      // Big keycaps, e.g. [Alt] + [R]
      const keys = document.createElement('div');
      keys.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:12px;font-size:13px;';
      const label = document.createElement('span');
      label.textContent = 'Press';
      label.style.opacity = '.8';
      keys.append(label);
      shortcut.split('+').forEach((k, i) => {
        if (i) {
          const plus = document.createElement('span');
          plus.textContent = '+';
          plus.style.opacity = '.6';
          keys.append(plus);
        }
        const kbd = document.createElement('kbd');
        kbd.textContent = k;
        kbd.style.cssText =
          'display:inline-block;min-width:26px;text-align:center;padding:5px 9px;border-radius:6px;' +
          'background:#3c4043;border:1px solid #5f6368;border-bottom-width:3px;color:#fff;' +
          'font:700 16px system-ui,sans-serif;';
        keys.append(kbd);
      });
      banner.append(keys);
    }
    document.documentElement.appendChild(banner);
  }

  function hideBanner() {
    if (banner) banner.remove();
    banner = null;
  }

  function showReminder(shortcut) {
    showBanner(
      shortcut ? 'Not recording yet. Press the keys or click the icon ▲' : 'Not recording yet. Click the icon ▲',
      'Record this meeting?',
      shortcut || ''
    );
    send({ type: 'reminder-shown' });
  }

  // Reminder: shown when a meeting page opens and again when you join, unless already recording.
  async function maybeRemind() {
    if (dismissed || banner) return;
    const { remind = true } = await chrome.storage.local.get('remind');
    if (!remind) return;
    const status = await chrome.runtime.sendMessage({ type: 'get-status' }).catch(() => null);
    if (!status || status.recording || dismissed || banner) return;
    showReminder(status.shortcut);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'show-banner') showBanner(msg.text);
    if (msg.type === 'hide-banner') hideBanner();
    if (msg.type === 'get-mic-state') sendResponse({ muted: micMuted() });
  });

  async function tick() {
    try {
      const onMeetingPage = CALL_PATH_RE.test(location.pathname);
      if (!onMeetingPage) {
        remindedPath = '';
        if (banner) hideBanner();
      } else if (location.pathname !== remindedPath) {
        // Opened a meeting (lobby or straight into the call).
        remindedPath = location.pathname;
        dismissed = false;
        maybeRemind();
      }

      if (!inCall()) {
        if (inCallSince && ++outTicks >= LEAVE_TICKS) {
          inCallSince = 0;
          outTicks = 0;
          lastMuted = null;
          dismissed = false; // remind again on rejoin
          hideBanner();
          send({ type: 'left-call' });
        }
        return;
      }
      outTicks = 0;
      if (!inCallSince) {
        inCallSince = Date.now();
        maybeRemind(); // just joined
      }

      const muted = micMuted();
      if (muted !== null && muted !== lastMuted) {
        lastMuted = muted;
        send({ type: 'mic-state', muted });
      }

    } catch (_) {
      /* extension context invalidated (reloaded) - ignore */
    }
  }

  setInterval(tick, 1500);
})();
