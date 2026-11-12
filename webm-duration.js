// Chrome's MediaRecorder writes WebM files without a Duration, so players show no length and
// can't seek. This inserts a Duration element into the Segment > Info header of the first chunk.

const WebmDuration = (() => {
  const ID_EBML = 0x1a45dfa3;
  const ID_SEGMENT = 0x18538067;
  const ID_INFO = 0x1549a966;
  const ID_DURATION = 0x4489;
  const ID_TIMECODE_SCALE = 0x2ad7b1;

  // Reads an EBML variable-length integer. IDs keep their length-marker bits; sizes don't.
  function readVint(buf, pos, isId) {
    if (pos >= buf.length) return null;
    const first = buf[pos];
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && !(first & mask)) {
      len++;
      mask >>= 1;
    }
    if (len > 8 || pos + len > buf.length) return null;
    let value = isId ? first : first & (mask - 1);
    let allOnes = (first & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) {
      value = value * 256 + buf[pos + i];
      if (buf[pos + i] !== 0xff) allOnes = false;
    }
    return { value, len, unknown: !isId && allOnes };
  }

  function readUint(buf, pos, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i];
    return v;
  }

  function encodeSize8(n) {
    const b = new Uint8Array(8);
    b[0] = 0x01;
    let v = n;
    for (let i = 7; i >= 1; i--) {
      b[i] = v & 0xff;
      v = Math.floor(v / 256);
    }
    return b;
  }

  // Returns a new Uint8Array with Duration added, or null if the header can't be patched.
  function insert(buf, durationMs) {
    let pos = 0;
    let id = readVint(buf, pos, true);
    if (!id || id.value !== ID_EBML) return null;
    let size = readVint(buf, pos + id.len, false);
    if (!size || size.unknown) return null;
    pos += id.len + size.len + size.value;

    id = readVint(buf, pos, true);
    if (!id || id.value !== ID_SEGMENT) return null;
    size = readVint(buf, pos + id.len, false);
    if (!size) return null;
    pos += id.len + size.len;

    while (pos < buf.length) {
      id = readVint(buf, pos, true);
      size = id && readVint(buf, pos + id.len, false);
      if (!id || !size) return null;
      const dataStart = pos + id.len + size.len;

      if (id.value === ID_INFO) {
        if (size.unknown) return null;
        const dataEnd = dataStart + size.value;
        if (dataEnd > buf.length) return null;

        let scale = 1e6; // default TimecodeScale: 1 ms
        for (let p = dataStart; p < dataEnd; ) {
          const cid = readVint(buf, p, true);
          const cs = cid && readVint(buf, p + cid.len, false);
          if (!cid || !cs) return null;
          const cd = p + cid.len + cs.len;
          if (cid.value === ID_DURATION) return null; // already present
          if (cid.value === ID_TIMECODE_SCALE) scale = readUint(buf, cd, cs.value);
          p = cd + cs.value;
        }

        const dur = new Uint8Array(11);
        dur[0] = 0x44;
        dur[1] = 0x89;
        dur[2] = 0x88; // size = 8 bytes
        new DataView(dur.buffer).setFloat64(3, (durationMs * 1e6) / scale);

        const out = new Uint8Array(buf.length + dur.length + (8 - size.len));
        let o = 0;
        out.set(buf.subarray(0, pos + id.len), o);
        o += pos + id.len;
        out.set(encodeSize8(size.value + dur.length), o);
        o += 8;
        out.set(buf.subarray(dataStart, dataEnd), o);
        o += size.value;
        out.set(dur, o);
        o += dur.length;
        out.set(buf.subarray(dataEnd), o);
        return out;
      }

      if (size.unknown) return null;
      pos = dataStart + size.value;
    }
    return null;
  }

  // Patches the first recorded chunk. Falls back to the original chunk on any problem.
  async function patchBlob(blob, durationMs) {
    try {
      const patched = insert(new Uint8Array(await blob.arrayBuffer()), durationMs);
      return patched ? new Blob([patched], { type: blob.type }) : blob;
    } catch (e) {
      console.warn('Could not add WebM duration:', e);
      return blob;
    }
  }

  return { insert, patchBlob, readVint };
})();

if (typeof module !== 'undefined') module.exports = WebmDuration;
