// Sounds on the timeline: decoding, the waveform's peaks, playing along
// with the frames, and the mix for the video.
//
// A clip (never changed in place: a change makes a new one, so undo can
// keep the list as it was):
//   { id, name, blob (the file), at (where it starts, seconds on the
//     timeline), offset (where in the file it begins), length, total (the
//     file's own length), volume (1: as is), fadeIn, fadeOut, lane }

import { aacOfMov } from './MovSound.js';

export const RATE = 48000;
const TICKS = 12; // frames a second
export const PEAKS_PER_SEC = 120;
export const MAX_SECONDS = 600; // decoded it's 23 MB a minute

let nextId = 1;
export const newClip = props => ({ id: `s${Date.now().toString(36)}${nextId++}`, offset: 0, volume: 1, fadeIn: 0, fadeOut: 0, lane: 0, ...props });

export const clipEnd = c => c.at + c.length;
// the tick the last sound ends in (0: none)
export const soundTicks = clips => clips.reduce((m, c) => Math.max(m, Math.ceil(clipEnd(c) * TICKS - 1e-6)), 0);
export const audible = clips => clips.filter(c => c.volume > 0);

// ---- decoding ----

const decoded = new WeakMap(); // Blob -> { promise, buffer, peaks }

export function loadSound(blob) {
  let e = decoded.get(blob);
  if (!e) {
    e = { promise: null, buffer: null, peaks: null };
    e.promise = (async () => {
      e.buffer = await decode(blob);
      e.peaks = peaksOf(e.buffer);
      return e;
    })();
    e.promise.catch(() => decoded.delete(blob)); // (may be tried again)
    decoded.set(blob, e);
  }
  return e.promise;
}

// (an offline context: resampled to our rate, no sound device needed)
const decodeData = data => new OfflineAudioContext(2, 1, RATE).decodeAudioData(data);

async function decode(blob) {
  try {
    return await decodeData(await blob.arrayBuffer());
  } catch (e) {
    // (read again: decoding took the bytes away)
    const aac = aacOfMov(await blob.arrayBuffer());
    if (!aac) throw e;
    return decodeData(aac);
  }
}

export const soundData = blob => {
  const e = decoded.get(blob);
  return e?.peaks ? e : null;
};

// a sound just decoded elsewhere, kept as another file
export function rememberSound(blob, from) {
  decoded.set(blob, { promise: Promise.resolve(from), buffer: from.buffer, peaks: from.peaks });
}

// the loudest moment of each 1/120 s, 0…1
function peaksOf(buffer) {
  const step = buffer.sampleRate / PEAKS_PER_SEC;
  const out = new Float32Array(Math.ceil(buffer.length / step));
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < out.length; i++) {
      const to = Math.min(d.length, Math.round((i + 1) * step));
      let m = out[i];
      for (let k = Math.round(i * step); k < to; k += 2) {
        const v = d[k] < 0 ? -d[k] : d[k];
        if (v > m) m = v;
      }
      out[i] = m;
    }
  }
  return out;
}

// a sound taken out of a video: kept as a WAV, without the pictures
export function wavOf(buffer) {
  const ch = Math.min(2, buffer.numberOfChannels);
  const n = buffer.length;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const text = (at, s) => { for (let i = 0; i < s.length; i++) out.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); text(8, 'WAVEfmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, buffer.sampleRate, true); out.setUint32(28, buffer.sampleRate * ch * 2, true);
  out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
  text(36, 'data'); out.setUint32(40, n * ch * 2, true);
  const pcm = new Int16Array(out.buffer, 44);
  for (let c = 0; c < ch; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) pcm[i * ch + c] = Math.max(-1, Math.min(1, d[i])) * 32767;
  }
  return new Blob([out.buffer], { type: 'audio/wav' });
}

// ---- a clip laid onto an audio context ----

// how loud at t (seconds on the timeline), fades only
export function fadeAt(c, t) {
  let g = 1;
  if (c.fadeIn > 0) g = Math.min(g, (t - c.at) / c.fadeIn);
  if (c.fadeOut > 0) g = Math.min(g, (clipEnd(c) - t) / c.fadeOut);
  return Math.max(0, Math.min(1, g));
}

// the part of the clip inside from…to (timeline seconds), `from` sounding
// at `when` (the context's clock). Returns { node, gain } or null: nothing there
function lay(ctx, out, clip, buffer, from, to, when) {
  const s = Math.max(from, clip.at);
  const e = Math.min(to, clipEnd(clip));
  if (e - s < 1e-4) return null;
  const at = t => when + (t - from);
  const node = ctx.createBufferSource();
  node.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = clip.volume;
  let last = node;
  if (clip.fadeIn > 0 || clip.fadeOut > 0) {
    const fade = ctx.createGain();
    fade.gain.setValueAtTime(fadeAt(clip, s), at(s));
    // (straight lines between the moments where the slope changes)
    const turns = [clip.at + clip.fadeIn, clipEnd(clip) - clip.fadeOut];
    if (turns[0] > turns[1]) {
      // the two fades meet: at the top of the hill between them
      const x = (clip.at * clip.fadeOut + clipEnd(clip) * clip.fadeIn) / (clip.fadeIn + clip.fadeOut);
      turns.splice(0, 2, x);
    }
    for (const t of [...turns, e]) if (t > s && t <= e) fade.gain.linearRampToValueAtTime(fadeAt(clip, t), at(t));
    node.connect(fade);
    last = fade;
  }
  last.connect(gain);
  gain.connect(out);
  node.start(at(s), clip.offset + (s - clip.at), e - s);
  return { node, gain };
}

// ---- playing ----

export class SoundPlayer {
  constructor() {
    this.ctx = null;
    this.live = new Set(); // { node, gain, id }
    this.on = false;
    this._rest = 0;
  }

  // in a tap (a phone lets sound start only from one)
  wake() {
    clearTimeout(this._rest);
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      // an iPhone switched to silent plays it anyway, as any video app
      try {
        if (navigator.audioSession) navigator.audioSession.type = 'playback';
      } catch {
        // not there
      }
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  }

  get running() {
    return this.ctx?.state === 'running';
  }

  // clips from tick `from` to `end`, then from `first` round and round
  start(clips, from, first, end) {
    this.stop();
    this.wake();
    this.on = true;
    Object.assign(this, { clips, from, first, end, t0: this.ctx.currentTime + 0.06, shown: from });
    this._lay(from, this.t0);
    this.nextLoop = this.t0 + (end - from) / TICKS;
    this.keepAhead();
  }

  _lay(from, when) {
    for (const c of this.clips) {
      const data = soundData(c.blob);
      const l = data && lay(this.ctx, this.ctx.destination, c, data.buffer, from / TICKS, this.end / TICKS, when);
      if (!l) continue;
      l.id = c.id;
      this.live.add(l);
      l.node.onended = () => { this.live.delete(l); l.gain.disconnect(); };
    }
  }

  // the next time round laid down before this one ends: no gap between them
  keepAhead() {
    while (this.nextLoop - this.ctx.currentTime < 0.6) {
      this._lay(this.first, this.nextLoop);
      this.nextLoop += (this.end - this.first) / TICKS;
    }
  }

  // the tick heard now (with a fraction): what the ear gets, not what was
  // handed over — wireless headphones are some 0.2 s late
  position() {
    const late = this.ctx.outputLatency || 0;
    const gone = Math.max(0, (this.ctx.currentTime - this.t0 - late) * TICKS);
    const run = this.end - this.from;
    return gone < run ? this.from + gone : this.first + ((gone - run) % (this.end - this.first));
  }

  setVolume(id, v) {
    for (const l of this.live) if (l.id === id) l.gain.gain.value = v;
  }

  stop() {
    this.on = false;
    for (const l of this.live) {
      l.node.onended = null;
      try {
        l.node.stop();
      } catch {
        // over already
      }
      l.gain.disconnect();
    }
    this.live.clear();
    this._restSoon();
  }

  // the sound device let go a little later (it uses the battery)
  _restSoon() {
    clearTimeout(this._rest);
    if (this.ctx) this._rest = setTimeout(() => { if (!this.on) this.ctx.suspend().catch(() => {}); }, 3000);
  }

  // one frame's worth of sound: the playhead moved by hand over it
  blip(clips, tick) {
    if (this.on || !this.ctx) return; // (never played yet: the phone wouldn't let it)
    this.stop();
    this.wake();
    if (!this.running) return;
    Object.assign(this, { clips, end: tick + 1.2 });
    this._lay(tick, this.ctx.currentTime + 0.01);
    this._restSoon();
  }
}

// ---- for the video ----

const PIECE = 20; // seconds mixed at a time: a long one whole wouldn't fit in memory

async function mixPiece(clips, from, to) {
  const ctx = new OfflineAudioContext(2, Math.round((to - from) * RATE), RATE);
  for (const c of clips) {
    if (c.at >= to || clipEnd(c) <= from) continue;
    lay(ctx, ctx.destination, c, (await loadSound(c.blob)).buffer, from, to, 0);
  }
  return ctx.startRendering();
}

const ENCODINGS = [
  { kind: 'aac', frame: 1024, config: { codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, bitrate: 192000, aac: { format: 'aac' } } },
  // (browsers on a computer often can't do AAC)
  { kind: 'opus', frame: 960, config: { codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 } },
];

// The clips between two ticks, mixed and encoded, for Mp4Muxer:
// { kind, rate, channels, frame (samples in each), samples, description,
//   priming (samples at the start that aren't sound yet) }.
// Null: this browser can't encode sound
export async function encodeSounds(clips, firstTick, endTick, onProgress = null) {
  if (typeof AudioEncoder === 'undefined') return null;
  let enc = null;
  for (const e of ENCODINGS) {
    try {
      if ((await AudioEncoder.isConfigSupported(e.config)).supported) { enc = e; break; }
    } catch {
      // the next one
    }
  }
  if (!enc) return null;
  const samples = [];
  let description = null;
  let firstAt = null;
  let error = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      firstAt ??= chunk.timestamp;
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      samples.push(b);
      const d = meta?.decoderConfig?.description;
      if (d && !description) description = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice() : new Uint8Array(d).slice();
    },
    error: e => { error = e; },
  });
  try {
    encoder.configure(enc.config);
    const from = firstTick / TICKS;
    const to = endTick / TICKS;
    let fed = 0;
    for (let t = from; t < to - 1e-9; t += PIECE) {
      const mix = await mixPiece(clips, t, Math.min(to, t + PIECE));
      const [L, R] = [mix.getChannelData(0), mix.getChannelData(1)];
      for (let i = 0; i < mix.length; i += 9600) {
        const n = Math.min(9600, mix.length - i);
        const data = new Float32Array(n * 2);
        for (let k = 0; k < n * 2; k++) {
          const v = k < n ? L[i + k] : R[i + k - n];
          data[k] = v > 1 ? 1 : v < -1 ? -1 : v;
        }
        const a = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((fed / RATE) * 1e6), data });
        encoder.encode(a);
        a.close();
        fed += n;
      }
      while (encoder.encodeQueueSize > 50 && !error) await new Promise(r => setTimeout(r, 5));
      if (error) throw error;
      onProgress?.(Math.min(1, (t + PIECE - from) / (to - from)));
    }
    await encoder.flush();
    if (error) throw error;
    // An AAC encoder starts with a bit of nothing (Apple's: 2112 samples).
    // Told by a time before 0, else by how much more came out than went in
    let priming = 0;
    if (enc.kind === 'aac') {
      const extra = samples.length * enc.frame - fed;
      priming = firstAt < 0 ? Math.round((-firstAt * RATE) / 1e6) : extra >= 2112 ? 2112 : extra >= 1024 ? 1024 : 0;
    }
    return { kind: enc.kind, rate: RATE, channels: 2, frame: enc.frame, samples, description, priming, fed };
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
