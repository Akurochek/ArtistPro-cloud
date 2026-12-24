// A sound file decoded a piece at a time: an hour decoded whole is over a
// gigabyte, more than a phone gives a page. MP3 and AAC are made of small
// frames that can be cut anywhere, a WAV is plain numbers — a piece is cut
// out and decoded on its own, with a little more round it (the first frames
// after a cut come out wrong). Anything else is decoded whole, if it's short.
import { AAC_RATES } from './MovSound.js';

export const RATE = 48000;
export const PIECE = 10; // seconds
const WHOLE_SECONDS = 600;
const PIECES_KEPT = 10; // 4 MB each
const READ = 4 * 1024 * 1024;

const newContext = () => new OfflineAudioContext(2, 1, RATE);

const recent = []; // decoded pieces of all the files, the last used at the end
function used(entry) {
  const i = recent.indexOf(entry);
  if (i >= 0) recent.splice(i, 1);
  recent.push(entry);
  while (recent.length > PIECES_KEPT) {
    const old = recent.shift();
    old.file.pieces.delete(old.n);
  }
}

// total: seconds; skip: this many at its start aren't the sound yet
class SoundFile {
  constructor(total, decode, skip = 0) {
    this.total = total;
    this.skip = skip;
    this.decode = decode;
    this.pieces = new Map(); // n -> { file, n, promise, ready }
  }

  // piece n: { buffer, lead } — it starts `lead` seconds into the buffer
  // (below 0: the buffer starts that much after it)
  piece(n) {
    let e = this.pieces.get(n);
    if (!e) {
      e = { file: this, n, ready: null, promise: null };
      this.pieces.set(n, e);
      e.promise = this.decode(n).then(p => (e.ready = p));
      e.promise.catch(() => this.pieces.delete(n)); // (may be tried again)
    }
    used(e);
    return e.promise;
  }

  // the same if it's there already, else null
  ready(n) {
    const e = this.pieces.get(n);
    if (e?.ready) used(e);
    return e?.ready ?? null;
  }
}

const files = new WeakMap(); // Blob -> promise of its SoundFile
export function openSound(blob) {
  let p = files.get(blob);
  if (!p) {
    p = open(blob);
    p.catch(() => files.delete(blob));
    files.set(blob, p);
  }
  return p;
}

async function open(blob) {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...head);
  if (text.startsWith('RIFF') && text.endsWith('WAVE')) {
    const wav = await openWav(blob);
    if (wav) return wav;
  } else if (text.slice(4, 8) !== 'ftyp') {
    const list = await framesOf(blob);
    if (list) return openFrames(blob, list);
  }
  return openWhole(blob);
}

async function openWhole(blob) {
  if (blob.size > 120e6) throw new Error('файл слишком большой, переведите его в MP3 или M4A');
  const buffer = await newContext().decodeAudioData(await blob.arrayBuffer());
  if (buffer.duration > WHOLE_SECONDS) throw new Error(`такой формат можно до ${WHOLE_SECONDS / 60} минут, длиннее — в MP3 или M4A`);
  const f = new SoundFile(buffer.duration, async n => ({ buffer, lead: n * PIECE }));
  f.whole = buffer;
  return f;
}

// ---- WAV ----

async function openWav(blob) {
  let fmt = null;
  for (let at = 12; at + 8 <= blob.size;) {
    const v = new DataView(await blob.slice(at, at + 48).arrayBuffer());
    const id = String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3));
    const size = v.getUint32(4, true);
    if (id === 'fmt ') {
      let kind = v.getUint16(8, true);
      if (kind === 0xfffe && size >= 26) kind = v.getUint16(32, true);
      fmt = { kind, channels: v.getUint16(10, true), rate: v.getUint32(12, true), block: v.getUint16(20, true), bits: v.getUint16(22, true) };
    } else if (id === 'data' && fmt) {
      const { kind, channels, rate, block, bits } = fmt;
      const plain = (kind === 1 && (bits === 16 || bits === 24)) || (kind === 3 && bits === 32);
      if (!plain || !channels || rate < 8000 || rate > 96000 || block !== (channels * bits) / 8) return null;
      const from = at + 8;
      const count = Math.floor(Math.min(size, blob.size - from) / block);
      if (!count) return null;
      return new SoundFile(count / rate, async n => {
        const a = n * PIECE * rate;
        const len = Math.min(count - a, PIECE * rate);
        const d = new DataView(await blob.slice(from + a * block, from + (a + len) * block).arrayBuffer());
        const buffer = new AudioBuffer({ length: len, numberOfChannels: Math.min(2, channels), sampleRate: rate });
        for (let c = 0; c < buffer.numberOfChannels; c++) {
          const out = buffer.getChannelData(c);
          let p = (c * bits) / 8;
          if (bits === 16) for (let i = 0; i < len; i++, p += block) out[i] = d.getInt16(p, true) / 32768;
          else if (bits === 24) for (let i = 0; i < len; i++, p += block) out[i] = ((d.getInt8(p + 2) << 16) | d.getUint16(p, true)) / 8388608;
          else for (let i = 0; i < len; i++, p += block) out[i] = d.getFloat32(p, true);
        }
        return { buffer, lead: 0 };
      });
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

// ---- MP3 and AAC ----

const MP3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_LOW = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

// the frame starting at b[i]: { size, rate, per (samples), kind } or null
function frameAt(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const layer = (b[i + 1] >> 1) & 3;
  if (layer === 0) {
    if ((b[i + 1] & 0xf0) !== 0xf0) return null;
    const rate = AAC_RATES[(b[i + 2] >> 2) & 15];
    const size = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
    return rate && size > 7 ? { kind: 'aac', size, rate, per: 1024 } : null;
  }
  if (layer !== 1) return null; // (layer III only)
  const version = (b[i + 1] >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: 2.5
  const k = b[i + 2] >> 4;
  const r = (b[i + 2] >> 2) & 3;
  if (version === 1 || r === 3 || k === 0 || k === 15) return null;
  const rate = [44100, 48000, 32000][r] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const kbps = (version === 3 ? MP3_KBPS : MP3_KBPS_LOW)[k];
  const per = version === 3 ? 1152 : 576;
  return { kind: 'mp3', size: Math.floor((per * 125 * kbps) / rate) + ((b[i + 2] >> 1) & 1), rate, per };
}

// where every frame is: { kind, rate, per, at: [offsets, the last one's end
// too], skip } or null: neither of them
async function framesOf(blob) {
  let pos = 0;
  const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
  // the title, the cover…
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) pos = 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]);
  const start = pos;
  const at = [];
  let first = null;
  let end = 0;
  let skip = 0;
  while (pos + 8 < blob.size) {
    const b = new Uint8Array(await blob.slice(pos, pos + READ).arrayBuffer());
    let i = 0;
    while (i + 8 < b.length) {
      const f = frameAt(b, i);
      const ok = f && (!first || (f.kind === first.kind && f.rate === first.rate));
      // (the very first: only if another follows it)
      if (!ok || (!first && i + f.size + 8 < b.length && frameAt(b, i + f.size)?.kind !== f.kind)) {
        i++;
        // (not such a file at all)
        if (!first && pos + i - start > 65536) return null;
        continue;
      }
      if (!first) {
        first = f;
        // an MP3's first frame may only tell about the file; and how much
        // of nothing the encoder put at the start
        if (f.kind === 'mp3') {
          const s = String.fromCharCode(...b.subarray(i, i + 200));
          const x = Math.max(s.indexOf('Xing'), s.indexOf('Info'));
          if (x > 0 && x < 48) {
            const enc = (b[i + x + 141] << 4) | (b[i + x + 142] >> 4);
            skip = ((/^(LAME|Lavc|Lavf)/.test(s.slice(x + 120)) ? enc : 576) + 529) / f.rate;
            i += f.size;
            continue;
          }
        }
      }
      if (i + f.size > b.length && pos + b.length < blob.size) break; // (read on from here)
      at.push(pos + i);
      i += f.size;
      end = Math.min(blob.size, pos + i);
    }
    pos += Math.max(1, i);
  }
  if (!first || at.length < 2) return null;
  const all = new Float64Array(at.length + 1);
  all.set(at);
  all[at.length] = end;
  return { kind: first.kind, rate: first.rate, per: first.per, at: all, skip };
}

function openFrames(blob, { kind, rate, per, at, skip }) {
  const count = at.length - 1;
  const frame = per / rate; // seconds
  const total = count * frame;
  const type = kind === 'mp3' ? 'audio/mpeg' : 'audio/aac';
  return new SoundFile(total, async n => {
    const a = Math.max(0, Math.floor((n * PIECE) / frame) - 5);
    const b = Math.min(count, Math.ceil(((n + 1) * PIECE) / frame) + 3);
    const buffer = await newContext().decodeAudioData(await blob.slice(at[a], at[b], type).arrayBuffer());
    // (some decoders leave out their first moments: then it starts later)
    const missing = Math.max(0, (b - a) * frame - buffer.duration);
    return { buffer, lead: n * PIECE - a * frame - (missing < 0.2 ? missing : 0) };
  }, skip);
}
