// Sounds on the timeline: decoding, the waveform's peaks, playing along
// with the frames, and the mix for the video.
//
// A clip (never changed in place: a change makes a new one, so undo can
// keep the list as it was):
//   { id, name, blob (the file), at (where it starts, seconds on the
//     timeline), offset (where in the file it begins), length, total (the
//     file's own length), volume (1: as is), fadeIn, fadeOut, lane }

import { aacOfMov } from './MovSound.js';
import { openSound, RATE, PIECE } from './SoundFile.js';

const TICKS = 12; // frames a second
export const PEAKS_PER_SEC = 120;
export const MAX_BYTES = 200e6; // a sound file: hours of MP3, or 15 minutes of WAV

let nextId = 1;
export const newClip = props => ({ id: `s${Date.now().toString(36)}${nextId++}`, offset: 0, volume: 1, fadeIn: 0, fadeOut: 0, lane: 0, ...props });

export const clipEnd = c => c.at + c.length;
// the tick the last sound ends in (0: none)
export const soundTicks = clips => clips.reduce((m, c) => Math.max(m, Math.ceil(clipEnd(c) * TICKS - 1e-6)), 0);
export const audible = clips => clips.filter(c => c.volume > 0);

// ---- opening ----

const known = new WeakMap(); // Blob -> { promise, file, peaks }

// the sound and its waveform: { file (SoundFile), peaks: Uint8Array }.
// peaks: the waveform kept with the clip (a Blob) — or it's worked out by
// going through the whole sound; onProgress: 0…1
export function loadSound(blob, { peaks = null, onProgress = null } = {}) {
  let e = known.get(blob);
  if (!e) {
    e = { promise: null, file: null, peaks: null };
    e.promise = (async () => {
      const file = await openSound(blob);
      e.file = file;
      const kept = peaks ? new Uint8Array(await peaks.arrayBuffer()) : null;
      e.peaks = kept?.length ? kept : await peaksOf(file, onProgress);
      return e;
    })();
    e.promise.catch(() => known.delete(blob)); // (may be tried again)
    known.set(blob, e);
  }
  return e.promise;
}

export const soundData = blob => {
  const e = known.get(blob);
  return e?.peaks ? e : null;
};

// a file picked by the user -> { blob, skip } to keep: out of a video only
// its sound; an M4A as plain AAC, which can be decoded a part at a time
export async function soundOfFile(file) {
  const aac = await aacOfMov(file).catch(() => null);
  if (aac) return aac;
  if (file.size > MAX_BYTES) throw new Error('файл слишком большой, переведите его в MP3 или M4A');
  // (its bytes at once: a phone lets go of the picked file)
  const blob = new Blob([await file.arrayBuffer()], { type: file.type });
  const f = await openSound(blob);
  if (file.type.startsWith('video/') && f.whole) return { blob: wavOf(f.whole), skip: 0 };
  return { blob, skip: f.skip };
}

// the loudest moment of each 1/120 s, 0…255
async function peaksOf(file, onProgress) {
  const out = new Uint8Array(Math.ceil(file.total * PEAKS_PER_SEC));
  const per = PIECE * PEAKS_PER_SEC;
  for (let n = 0; n * PIECE < file.total; n++) {
    const { buffer, lead } = await file.piece(n);
    const step = buffer.sampleRate / PEAKS_PER_SEC;
    const from = lead * buffer.sampleRate;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const d = buffer.getChannelData(ch);
      for (let i = 0; i < per && n * per + i < out.length; i++) {
        const to = Math.min(d.length, Math.round(from + (i + 1) * step));
        let m = 0;
        for (let k = Math.max(0, Math.round(from + i * step)); k < to; k += 2) {
          const v = d[k] < 0 ? -d[k] : d[k];
          if (v > m) m = v;
        }
        const v = Math.min(255, Math.round(m * 255));
        if (v > out[n * per + i]) out[n * per + i] = v;
      }
    }
    onProgress?.(Math.min(1, ((n + 1) * PIECE) / file.total));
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

// the pieces of a clip's file sounding between two moments of the timeline
function piecesIn(clip, from, to) {
  const a = Math.max(from, clip.at);
  const b = Math.min(to, clipEnd(clip));
  const out = [];
  if (b - a < 1e-4) return out;
  const start = clip.at - clip.offset; // where the file's own beginning is
  for (let n = Math.floor((a - start) / PIECE + 1e-9); start + n * PIECE < b - 1e-6; n++) {
    out.push({ n, from: Math.max(a, start + n * PIECE), to: Math.min(b, start + (n + 1) * PIECE) });
  }
  return out;
}

// all of them decoded (a promise), for these clips
const fetchPieces = (clips, from, to) => Promise.all(clips.flatMap(c => {
  const list = piecesIn(c, from, to);
  return list.length ? [openSound(c.blob).then(f => Promise.all(list.map(p => f.piece(p.n))))] : [];
}));

// the part of the clip inside from…to (timeline seconds), `from` sounding
// at `when` (the context's clock); its pieces are there already. Returns
// { nodes, gain } or null: nothing there
function lay(ctx, out, clip, file, from, to, when) {
  const list = piecesIn(clip, from, to);
  if (!list.length) return null;
  const at = t => when + (t - from);
  const gain = ctx.createGain();
  gain.gain.value = clip.volume;
  gain.connect(out);
  let into = gain;
  const s = list[0].from;
  const e = list[list.length - 1].to;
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
    fade.connect(gain);
    into = fade;
  }
  const nodes = [];
  for (const p of list) {
    const d = file.ready(p.n);
    if (!d) continue;
    const node = ctx.createBufferSource();
    node.buffer = d.buffer;
    node.connect(into);
    const x = d.lead + clip.offset + p.from - clip.at - p.n * PIECE;
    const gap = Math.max(0, -x);
    if (gap >= p.to - p.from) continue;
    node.start(at(p.from) + gap, x + gap, p.to - p.from - gap);
    nodes.push(node);
  }
  return { nodes, gain };
}

// ---- playing ----

const STEP = 5; // seconds laid down at a time
const AHEAD = 6; // and so far ahead

export class SoundPlayer {
  constructor() {
    this.ctx = null;
    this.live = new Set(); // { nodes, gain, id }
    this.files = new Map(); // Blob -> its SoundFile, for the clips playing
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

  // the sounds round that tick decoded? (asks for them, if not)
  ready(clips, tick) {
    const key = `${tick} ${clips.map(c => c.id).join()}`;
    if (this._asked?.key !== key) {
      const asked = { key, done: false };
      this._asked = asked;
      Promise.all([this._open(clips), fetchPieces(clips, tick / TICKS, tick / TICKS + STEP)])
        .catch(() => {}) // (one that can't be read: silent)
        .then(() => { asked.done = true; });
    }
    return this._asked.done;
  }

  _open(clips) {
    return Promise.all(clips.map(c => openSound(c.blob).then(f => this.files.set(c.blob, f)).catch(() => {})));
  }

  // clips from tick `from` to `end`, then from `first` round and round
  start(clips, from, first, end) {
    this.stop();
    this.wake();
    this._asked = null;
    this.on = true;
    const { sampleRate: r, currentTime } = this.ctx;
    // (on a whole sample, as all the joints are then: no clicks at them)
    Object.assign(this, { clips, from, first, end, t0: Math.ceil((currentTime + 0.06) * r) / r });
    this.next = { tick: from, when: this.t0 }; // laid down up to here
    this._lay(from, Math.min(end, from + STEP * TICKS), this.t0);
    this._forward();
    this.keepAhead();
  }

  _forward() {
    const n = this.next;
    const to = Math.min(this.end, n.tick + STEP * TICKS);
    this.next = { tick: to >= this.end ? this.first : to, when: n.when + (to - n.tick) / TICKS };
  }

  _lay(from, to, when) {
    let a = from / TICKS;
    // (decoded too late: what's left of it, in its right place)
    const behind = this.ctx.currentTime + 0.01 - when;
    if (behind > 0) {
      a += behind;
      when += behind;
    }
    for (const c of this.clips) {
      const file = this.files.get(c.blob);
      const l = file && lay(this.ctx, this.ctx.destination, c, file, a, to / TICKS, when);
      if (!l) continue;
      l.id = c.id;
      this.live.add(l);
      const last = l.nodes[l.nodes.length - 1];
      if (last) last.onended = () => { this.live.delete(l); l.gain.disconnect(); };
    }
  }

  // the next few seconds decoded and laid down before they're due — the
  // animation's start too when it's about to go round: no gap there
  async keepAhead() {
    if (this._busy) return;
    this._busy = true;
    try {
      while (this.on && this.next.when - this.ctx.currentTime < AHEAD) {
        const n = this.next;
        const to = Math.min(this.end, n.tick + STEP * TICKS);
        await fetchPieces(this.clips, n.tick / TICKS, to / TICKS).catch(() => {});
        if (!this.on || this.next !== n) continue; // (stopped, or started anew)
        this._lay(n.tick, to, n.when);
        this._forward();
      }
    } finally {
      this._busy = false;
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
    if (this.on) this.clips = this.clips.map(c => (c.id === id ? { ...c, volume: v } : c));
  }

  stop() {
    this.on = false;
    for (const l of this.live) {
      for (const node of l.nodes) {
        node.onended = null;
        try {
          node.stop();
        } catch {
          // over already
        }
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
  async blip(clips, tick) {
    if (this.on || !this.ctx) return; // (never played yet: the phone wouldn't let it)
    this._blip = tick;
    const to = tick + 1.2;
    await Promise.all([this._open(clips), fetchPieces(clips, tick / TICKS, to / TICKS)]).catch(() => {});
    if (this.on || this._blip !== tick) return; // (somewhere else by now)
    this.stop();
    this.wake();
    if (!this.running) return;
    this.clips = clips;
    this._lay(tick, to, this.ctx.currentTime + 0.01);
    this._restSoon();
  }
}

// ---- for the video ----

const MIX = 20; // seconds mixed at a time: a long one whole wouldn't fit in memory

async function mixPiece(clips, from, to) {
  const ctx = new OfflineAudioContext(2, Math.round((to - from) * RATE), RATE);
  const here = clips.filter(c => c.at < to && clipEnd(c) > from);
  for (const c of here) {
    const file = await openSound(c.blob);
    // (held by their nodes from here on)
    await Promise.all(piecesIn(c, from, to).map(p => file.piece(p.n)));
    lay(ctx, ctx.destination, c, file, from, to, 0);
  }
  return ctx.startRendering();
}

const ENCODINGS = [
  { kind: 'aac', frame: 1024, config: { codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, bitrate: 192000, aac: { format: 'aac' } } },
  // (browsers on a computer often can't do AAC)
  { kind: 'opus', frame: 960, config: { codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: 160000 } },
];

// The clips between two ticks, mixed and encoded, for Mp4Muxer:
// { kind, rate, channels, frame (samples in each), sizes (bytes of each
//   encoded one), data (a Blob: all of them), description, priming (samples
//   at the start that aren't sound yet) }.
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
  const sizes = [];
  // (put away a megabyte at a time: an hour's are 80 MB)
  const parts = [];
  let part = [];
  let partSize = 0;
  const putAway = () => {
    if (partSize) parts.push(new Blob(part));
    part = [];
    partSize = 0;
  };
  let description = null;
  let firstAt = null;
  let error = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      firstAt ??= chunk.timestamp;
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      sizes.push(b.length);
      part.push(b);
      if ((partSize += b.length) > 1e6) putAway();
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
    for (let t = from; t < to - 1e-9; t += MIX) {
      const mix = await mixPiece(clips, t, Math.min(to, t + MIX));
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
      onProgress?.(Math.min(1, (t + MIX - from) / (to - from)));
    }
    await encoder.flush();
    if (error) throw error;
    // An AAC encoder starts with a bit of nothing (Apple's: 2112 samples).
    // Told by a time before 0, else by how much more came out than went in
    let priming = 0;
    if (enc.kind === 'aac') {
      const extra = sizes.length * enc.frame - fed;
      priming = firstAt < 0 ? Math.round((-firstAt * RATE) / 1e6) : extra >= 2112 ? 2112 : extra >= 1024 ? 1024 : 0;
    }
    putAway();
    return { kind: enc.kind, rate: RATE, channels: 2, frame: enc.frame, sizes, data: new Blob(parts), description, priming, fed };
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
