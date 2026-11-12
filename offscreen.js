// Offscreen document: captures the tab stream (+ optional mic), mixes audio, records to a file.
// - Video / WebM audio: MediaRecorder, chunks streamed to disk (origin-private file system) so long
//   calls don't fill RAM; the first chunk is patched with a Duration so the file is seekable.
// - MP3 audio: encoded live with lamejs (lib/lame.min.js); small enough to keep in memory.

const OPFS_DIR = 'recordings';
const MP3_KBPS = 128;

let recorder = null;      // MediaRecorder (video / webm modes)
let disk = null;          // { name, handle, writable, queue, header, spill }
let mp3 = null;           // { encoder, node, chunks } (mp3 mode)
let tabStream = null;
let micStream = null;
let micGain = null;
let audioCtx = null;
let tickTimer = null;
let startedAt = 0;
let mode = 'video';
let mimeType = '';
let stopping = false;
let finalized = false;
let session = 0;
const filesInUse = new Set(); // disk files whose blob URL may still be downloading

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  if (msg.type === 'start') {
    start(msg)
      .then((micActive) => sendResponse({ ok: true, micActive }))
      .catch((e) => {
        cleanup(true);
        sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
      });
    return true;
  }

  if (msg.type === 'stop') {
    const active = !!(recorder || mp3);
    stop();
    sendResponse({ ok: true, active });
  }

  if (msg.type === 'mic-mute') setMicMuted(msg.muted);
});

function pickMime(isVideo) {
  const candidates = isVideo
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['audio/webm;codecs=opus', 'audio/webm'];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

function setMicMuted(muted) {
  if (!micGain || !audioCtx) return;
  micGain.gain.setTargetAtTime(muted ? 0 : 1, audioCtx.currentTime, 0.02);
}

async function start({ streamId, mode: m, includeMic, format, micMuted }) {
  if (recorder || mp3) throw new Error('Already recording.');
  mode = m === 'audio' ? 'audio' : 'video';
  let useMp3 = mode === 'audio' && format === 'mp3';
  if (useMp3 && typeof lamejs === 'undefined') {
    // Never block a recording over the format: save as WebM instead.
    console.warn('MP3 encoder missing (lib/lame.min.js) - recording audio as WebM.');
    useMp3 = false;
  }
  stopping = false;
  finalized = false;
  session++;

  const constraints = {
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video:
      mode === 'video'
        ? {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: streamId,
              maxWidth: 1920,
              maxHeight: 1080,
              maxFrameRate: 30
            }
          }
        : false
  };
  tabStream = await navigator.mediaDevices.getUserMedia(constraints);

  // Mix tab audio + mic into one node.
  audioCtx = new AudioContext();
  const mix = audioCtx.createGain();

  const tabAudioTracks = tabStream.getAudioTracks();
  if (tabAudioTracks.length) {
    const tabSrc = audioCtx.createMediaStreamSource(new MediaStream(tabAudioTracks));
    tabSrc.connect(mix);
    // Capturing a tab mutes it locally; route it back to the speakers so you still hear the call.
    tabSrc.connect(audioCtx.destination);
  }

  let micActive = false;
  if (includeMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      // The mic is captured separately from Meet, so follow Meet's mute button via this gain.
      micGain = audioCtx.createGain();
      micGain.gain.value = micMuted ? 0 : 1;
      audioCtx.createMediaStreamSource(micStream).connect(micGain).connect(mix);
      micActive = true;
    } catch (e) {
      console.warn('Mic unavailable, recording tab audio only:', e);
    }
  }

  if (useMp3) {
    await startMp3(mix);
  } else {
    await startMediaRecorder(mix);
  }

  // If the tab goes away, the capture tracks end -> stop and save what we have.
  tabStream.getTracks().forEach((t) => t.addEventListener('ended', () => stop()));

  startedAt = Date.now();
  tickTimer = setInterval(() => {
    chrome.runtime
      .sendMessage({ type: 'tick', seconds: Math.floor((Date.now() - startedAt) / 1000) })
      .catch(() => {});
  }, 1000);

  return micActive;
}

// ---------- Disk storage for WebM chunks ----------

async function openDisk() {
  const d = { name: `rec-${Date.now()}.webm`, handle: null, writable: null, queue: Promise.resolve(), header: null, spill: [] };
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
    // Remove leftovers from earlier sessions (crashes, or files whose download already finished).
    for await (const name of dir.keys()) {
      if (!filesInUse.has(name)) await dir.removeEntry(name).catch(() => {});
    }
    d.handle = await dir.getFileHandle(d.name, { create: true });
    d.writable = await d.handle.createWritable();
  } catch (e) {
    console.warn('Disk storage unavailable, keeping recording in memory:', e);
    d.handle = d.writable = null;
  }
  return d;
}

function persist(blob) {
  if (!disk.header) {
    disk.header = blob; // kept in memory so Duration can be inserted at the end
    return;
  }
  const d = disk;
  d.queue = d.queue.then(async () => {
    if (!d.writable) {
      d.spill.push(blob);
      return;
    }
    try {
      await d.writable.write(blob);
    } catch (e) {
      console.warn('Disk write failed, continuing in memory:', e);
      d.spill.push(blob);
      const w = d.writable;
      d.writable = null;
      w.close().catch(() => {});
    }
  });
}

async function startMediaRecorder(mix) {
  const dest = audioCtx.createMediaStreamDestination();
  mix.connect(dest);

  const out = new MediaStream();
  tabStream.getVideoTracks().forEach((t) => out.addTrack(t));
  dest.stream.getAudioTracks().forEach((t) => out.addTrack(t));

  disk = await openDisk();

  mimeType = pickMime(mode === 'video');
  recorder = new MediaRecorder(out, {
    ...(mimeType ? { mimeType } : {}),
    audioBitsPerSecond: 128000,
    ...(mode === 'video' ? { videoBitsPerSecond: 2500000 } : {})
  });

  const mySession = session;
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) persist(e.data);
  };
  recorder.onerror = (e) => {
    chrome.runtime.sendMessage({ type: 'recorder-error', error: String(e.error || e) }).catch(() => {});
    // The recorder normally fires 'stop' after an error, which saves what was captured.
    // Make sure it gets saved even if it doesn't.
    setTimeout(() => {
      if (session === mySession) finalizeWebm();
    }, 3000);
  };
  recorder.onstop = finalizeWebm;
  recorder.start(1000);
}

async function finalizeWebm() {
  if (finalized || !disk) return;
  finalized = true;
  const d = disk;
  const durationMs = Date.now() - startedAt;
  const type = mimeType || (mode === 'video' ? 'video/webm' : 'audio/webm');

  await d.queue;
  const parts = [];
  if (d.header) parts.push(await WebmDuration.patchBlob(d.header, durationMs));
  if (d.handle) {
    try {
      if (d.writable) await d.writable.close();
      parts.push(await d.handle.getFile());
      filesInUse.add(d.name);
    } catch (e) {
      console.error('Could not read recording back from disk:', e);
    }
  }
  parts.push(...d.spill);

  const url = URL.createObjectURL(new Blob(parts, { type }));
  cleanup(false);
  // Blob URL stays valid until this offscreen document is closed (background closes it after the download ends).
  await chrome.runtime.sendMessage({ type: 'save', url, ext: 'webm' }).catch(() => {});
}

// ---------- MP3 ----------

async function startMp3(mix) {
  await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
  const node = new AudioWorkletNode(audioCtx, 'pcm-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit'
  });
  const encoder = new lamejs.Mp3Encoder(2, audioCtx.sampleRate, MP3_KBPS);
  mp3 = { encoder, node, chunks: [] };

  node.port.onmessage = (e) => {
    if (!mp3) return;
    if (e.data.done) {
      finalizeMp3();
      return;
    }
    const buf = mp3.encoder.encodeBuffer(toInt16(e.data.l), toInt16(e.data.r));
    if (buf.length) mp3.chunks.push(new Uint8Array(buf));
  };

  mix.connect(node);
  // Keep the worklet in the rendering graph without making it audible.
  const silent = audioCtx.createGain();
  silent.gain.value = 0;
  node.connect(silent).connect(audioCtx.destination);
}

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

async function finalizeMp3() {
  if (finalized || !mp3) return;
  finalized = true;
  const tail = mp3.encoder.flush();
  if (tail.length) mp3.chunks.push(new Uint8Array(tail));
  const blob = new Blob(mp3.chunks, { type: 'audio/mpeg' });
  mp3.chunks = [];
  const url = URL.createObjectURL(blob);
  cleanup(false);
  await chrome.runtime.sendMessage({ type: 'save', url, ext: 'mp3' }).catch(() => {});
}

// ---------- Stop / cleanup ----------

function stop() {
  if (recorder && recorder.state !== 'inactive') {
    recorder.stop();
  } else if (recorder) {
    finalizeWebm(); // recorder already stopped itself (e.g. after an error)
  } else if (mp3 && !stopping) {
    stopping = true;
    // Ask the worklet for its remaining samples; finalizeMp3 runs when it replies 'done'.
    mp3.node.port.postMessage('flush');
  }
}

// aborted=true: recording failed to start, so discard the partial disk file.
function cleanup(aborted) {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  [tabStream, micStream].forEach((s) => s && s.getTracks().forEach((t) => t.stop()));
  tabStream = null;
  micStream = null;
  micGain = null;
  if (mp3) mp3.node.port.onmessage = null;
  mp3 = null;
  if (aborted && disk && disk.writable) disk.writable.abort().catch(() => {});
  disk = null;
  if (audioCtx) audioCtx.close().catch(() => {});
  audioCtx = null;
  recorder = null;
  stopping = false;
  session++;
}
