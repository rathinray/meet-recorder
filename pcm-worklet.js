// AudioWorklet: collects mixed PCM audio and posts it in batches to the offscreen page for MP3 encoding.

const BATCH = 4608; // frames per post (4 x 1152, the MP3 frame size)

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(BATCH);
    this.right = new Float32Array(BATCH);
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.flush();
        this.port.postMessage({ done: true });
      }
    };
  }

  flush() {
    if (!this.n) return;
    const l = this.left.slice(0, this.n);
    const r = this.right.slice(0, this.n);
    this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
    this.n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const l = input[0];
      const r = input[1] || input[0]; // mono input -> duplicate to both channels
      for (let i = 0; i < l.length; i++) {
        this.left[this.n] = l[i];
        this.right[this.n] = r[i];
        if (++this.n === BATCH) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
