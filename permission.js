(async () => {
  const msg = document.getElementById('msg');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    msg.textContent = '✅ Microphone access granted. You can close this tab.';
    setTimeout(() => window.close(), 1500);
  } catch (e) {
    msg.textContent = '❌ Access denied. Allow the microphone for this extension in Chrome site settings, then try again.';
  }
})();
