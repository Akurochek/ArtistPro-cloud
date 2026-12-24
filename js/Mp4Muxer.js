// Minimal, non-fragmented MP4 (ISO BMFF) muxer: a video track and, if there
// is one, a sound track.
// Takes pre-encoded H.264 access units (AVCC format: each NAL unit prefixed
// by a 4-byte big-endian length, no Annex-B start codes — exactly what
// WebCodecs' VideoEncoder emits when configured with avc:{format:'avc'}),
// plus the AVCDecoderConfigurationRecord WebCodecs hands back in
// metadata.decoderConfig.description, and produces a playable .mp4 file.
// No external libraries — same spirit as the hand-rolled PNG encoder.

function u8(...bytes) { return new Uint8Array(bytes); }

function u16be(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n);
  return b;
}
function i16be(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setInt16(0, n);
  return b;
}
function u32be(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}
function fixed1616(n) {
  return u32be(Math.round(n * 65536));
}
function fixed88(n) {
  return u16be(Math.round(n * 256));
}
function strBytes(s) {
  return new TextEncoder().encode(s);
}

// a whole table of numbers as bytes (an hour has 86 400 frames: too many to
// hand over as separate arguments)
function u32list(numbers) {
  const v = new DataView(new ArrayBuffer(numbers.length * 4));
  numbers.forEach((n, i) => v.setUint32(i * 4, n));
  return new Uint8Array(v.buffer);
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function box(type, ...payloadParts) {
  const payload = concatBytes(payloadParts);
  const size = 8 + payload.length;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(strBytes(type), 4);
  out.set(payload, 8);
  return out;
}

function identityMatrix() {
  return concatBytes([
    u32be(0x00010000), u32be(0), u32be(0),
    u32be(0), u32be(0x00010000), u32be(0),
    u32be(0), u32be(0), u32be(0x40000000),
  ]);
}

function ftypBox() {
  return box('ftyp',
    strBytes('isom'), u32be(512),
    strBytes('isom'), strBytes('iso2'), strBytes('avc1'), strBytes('mp41'),
  );
}

function mvhdBox(timescale, duration) {
  return box('mvhd',
    u32be(0),
    u32be(0), u32be(0),
    u32be(timescale),
    u32be(duration),
    fixed1616(1),
    fixed88(1),
    u16be(0),
    u32be(0), u32be(0),
    identityMatrix(),
    u32be(0), u32be(0), u32be(0), u32be(0), u32be(0), u32be(0),
    u32be(3), // the next track's number
  );
}

function tkhdBox(trackId, duration, width, height, volume = 0) {
  return box('tkhd',
    u8(0, 0, 0, 0x07),
    u32be(0), u32be(0),
    u32be(trackId),
    u32be(0),
    u32be(duration),
    u32be(0), u32be(0),
    u16be(0),
    u16be(0),
    fixed88(volume),
    u16be(0),
    identityMatrix(),
    fixed1616(width),
    fixed1616(height),
  );
}

function mdhdBox(timescale, duration) {
  return box('mdhd',
    u32be(0),
    u32be(0), u32be(0),
    u32be(timescale),
    u32be(duration),
    u16be(0x55c4), // language = 'und'
    u16be(0),
  );
}

function hdlrBox(type = 'vide', name = 'VideoHandler') {
  return box('hdlr',
    u32be(0),
    u32be(0),
    strBytes(type),
    u32be(0), u32be(0), u32be(0),
    concatBytes([strBytes(name), u8(0)]),
  );
}

function vmhdBox() {
  return box('vmhd',
    u8(0, 0, 0, 1),
    u16be(0),
    u16be(0), u16be(0), u16be(0),
  );
}

function urlBox() {
  return box('url ', u8(0, 0, 0, 1));
}

function drefBox() {
  return box('dref', u32be(0), u32be(1), urlBox());
}

function dinfBox() {
  return box('dinf', drefBox());
}

function avcCBox(descriptionBytes) {
  return box('avcC', descriptionBytes);
}

// which colours the numbers in the video stand for (WebCodecs tells how it
// turned the picture into them): left out, a player guesses and the
// colours may come out slightly off. null: not known
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13 };
const MATRIX = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };
function colrBox(color) {
  const m = MATRIX[color?.matrix];
  if (m === undefined) return new Uint8Array(0);
  return box('colr', strBytes('nclx'),
    u16be(PRIMARIES[color.primaries] ?? 2), u16be(TRANSFER[color.transfer] ?? 2), u16be(m),
    u8(color.fullRange ? 0x80 : 0));
}

function avc1Box(width, height, avcC, colr) {
  const compressorName = new Uint8Array(32);
  return box('avc1',
    u8(0, 0, 0, 0, 0, 0),
    u16be(1),
    u16be(0), u16be(0),
    u32be(0), u32be(0), u32be(0),
    u16be(width),
    u16be(height),
    fixed1616(72),
    fixed1616(72),
    u32be(0),
    u16be(1),
    compressorName,
    u16be(0x0018),
    i16be(-1),
    avcC,
    colr,
  );
}

function stsdBox(avc1) {
  return box('stsd', u32be(0), u32be(1), avc1);
}

function sttsBox(sampleCount, sampleDelta) {
  return box('stts', u32be(0), u32be(1), u32be(sampleCount), u32be(sampleDelta));
}

// chunks: [{ offset, count }] — pieces of a track one after another in the file
function stscBox(chunks) {
  const runs = [];
  chunks.forEach((c, i) => {
    if (!i || chunks[i - 1].count !== c.count) runs.push(i + 1, c.count, 1);
  });
  return box('stsc', u32be(0), u32be(runs.length / 3), u32list(runs));
}

// which samples are keyframes (1-based). Without it every frame counts as
// one — Safari then seeks straight onto a delta frame and shows garbage /
// nothing (Chrome and ffmpeg recover by themselves, so it goes unnoticed)
function stssBox(keyIndices) {
  const parts = [u32be(0), u32be(keyIndices.length)];
  for (const i of keyIndices) parts.push(u32be(i + 1));
  return box('stss', ...parts);
}

function stszBox(sizes) {
  return box('stsz', u32be(0), u32be(0), u32be(sizes.length), u32list(sizes));
}

function stcoBox(chunks) {
  return box('stco', u32be(0), u32be(chunks.length), u32list(chunks.map(c => c.offset)));
}

// ---- the sound track ----

function smhdBox() {
  return box('smhd', u32be(0), u16be(0), u16be(0));
}

// sound: from encodeSounds (Sound.js)
function soundEntryBox(sound) {
  const head = [
    u8(0, 0, 0, 0, 0, 0), u16be(1),
    u32be(0), u32be(0),
    u16be(sound.channels), u16be(16),
    u16be(0), u16be(0),
    fixed1616(sound.rate),
  ];
  if (sound.kind === 'opus') {
    // OpusHead: the same numbers, the other way round
    const d = sound.description;
    const v = d && new DataView(d.buffer, d.byteOffset, d.byteLength);
    const skip = v && d.length >= 19 ? v.getUint16(10, true) : 312;
    return box('Opus', ...head, box('dOps', u8(0, sound.channels), u16be(skip), u32be(sound.rate), u16be(0), u8(0)));
  }
  // what a decoder has to know (AudioSpecificConfig): AAC-LC, 48 kHz, stereo
  // unless told otherwise
  const d = sound.description;
  const config = d && d.length >= 2 && d.length <= 16 && [2, 5, 29].includes(d[0] >> 3) ? d : u8(0x11, 0x90);
  const part = (tag, ...p) => {
    const body = concatBytes(p);
    return concatBytes([u8(tag, body.length), body]);
  };
  const esds = box('esds', u32be(0),
    part(3, u16be(2), u8(0),
      part(4, u8(0x40, 0x15, 0, 0, 0), u32be(256000), u32be(192000), part(5, config)),
      part(6, u8(2))));
  return box('mp4a', ...head, esds);
}

function minfBox(vmhd, dinf, stbl) {
  return box('minf', vmhd, dinf, stbl);
}

// skip: this many of the track's own units at its start aren't shown
function editBox(duration, skip) {
  return box('edts', box('elst', u32be(0), u32be(1), u32be(duration), u32be(skip), fixed1616(1)));
}

// a frame lasts this many units of the track's clock — a clock ticking only
// `fps` times a second is legal but unusual, and Apple's player is picky
const UNITS_PER_FRAME = 1000;

// Writes ftyp + mdat header + each sample to a FileSystemWritableFileStream
// (OPFS) as they arrive — or to a MemoryFile where there's none. Only the
// per-sample sizes (a handful of bytes each) stay in memory — the actual
// encoded video data lives on disk the whole time. This is what makes very
// long exports (thousands of frames) not blow up browser memory.
//
// Layout is ftyp + mdat + moov (moov last). mdat's size field is written as
// a placeholder up front and patched via a positioned write once the total
// is known — this needs FileSystemWritableFileStream's `{type:'write',
// position, data}` form, not just sequential appends.
//
// Samples: one AVCC access unit per video frame, in presentation order, all
// lasting the same. sound (or null): encoded already (encodeSounds); it's
// laid in between, a second at a time, so a player reads the file in order.
export class StreamingMp4Writer {
  constructor(writable, { width, height, timescale, sound = null }) {
    this.writable = writable;
    this.width = width;
    this.height = height;
    this.timescale = timescale;
    this.sound = sound?.sizes.length ? sound : null;
    this.sizes = [];
    this.keys = [];
    this.chunks = [];
    this.soundChunks = [];
    this.soundDone = 0; // its samples written
    this.soundAt = 0; // and their bytes
    this.offset = 0;
    this.mdatHeaderOffset = null;
    this.mdatPayloadOffset = null;
  }

  async start() {
    await this._append(ftypBox());
    this.mdatHeaderOffset = this.offset;
    // placeholder size (0) — patched in finish() once the true size is known
    await this._append(concatBytes([u32be(0), strBytes('mdat')]));
    this.mdatPayloadOffset = this.offset;
  }

  async addSample(bytes, key) {
    const n = this.sizes.length;
    if (this.sound && n % this.timescale === 0) await this._addSound(n / this.timescale + 1);
    if (!this.chunks.length || this._soundLast) this.chunks.push({ offset: this.offset, count: 0 });
    this._soundLast = false;
    this.chunks[this.chunks.length - 1].count++;
    if (key) this.keys.push(n);
    this.sizes.push(bytes.length);
    await this._append(bytes);
  }

  // the sound up to that second
  async _addSound(seconds) {
    const { sizes, data, rate, frame, priming } = this.sound;
    const to = Math.min(sizes.length, Math.ceil((seconds * rate + priming) / frame));
    if (to <= this.soundDone) return;
    let end = this.soundAt;
    for (let i = this.soundDone; i < to; i++) end += sizes[i];
    this.soundChunks.push({ offset: this.offset, count: to - this.soundDone });
    this.soundDone = to;
    this._soundLast = true;
    const part = data.slice(this.soundAt, end);
    this.soundAt = end;
    await this._append(new Uint8Array(await part.arrayBuffer()));
  }

  async finish(description, durationTicks, color = null) {
    if (this.sound) await this._addSound(Infinity);
    const timescale = this.timescale * UNITS_PER_FRAME;
    durationTicks *= UNITS_PER_FRAME;
    const totalPayload = this.offset - this.mdatPayloadOffset;
    const mdatSize = 8 + totalPayload;
    await this.writable.write({ type: 'write', position: this.mdatHeaderOffset, data: u32be(mdatSize) });

    const avc1 = avc1Box(this.width, this.height, avcCBox(description), colrBox(color));
    const stbl = box('stbl',
      stsdBox(avc1), sttsBox(this.sizes.length, UNITS_PER_FRAME), stssBox(this.keys),
      stscBox(this.chunks), stszBox(this.sizes), stcoBox(this.chunks));
    const video = box('trak',
      tkhdBox(1, durationTicks, this.width, this.height),
      box('mdia', mdhdBox(timescale, durationTicks), hdlrBox(), minfBox(vmhdBox(), dinfBox(), stbl)));
    const moov = box('moov', mvhdBox(timescale, durationTicks), video, ...(this.sound ? [this._soundTrack(durationTicks)] : []));

    // the mdat-size patch above seeked the stream backward — resume writing
    // from the real end of the file explicitly, don't rely on cursor state.
    await this.writable.write({ type: 'write', position: this.offset, data: moov });
    this.offset += moov.length;

    await this.writable.close();
  }

  // durationTicks: as long as the picture
  _soundTrack(durationTicks) {
    const { sizes, rate, frame, priming } = this.sound;
    const stbl = box('stbl',
      stsdBox(soundEntryBox(this.sound)), sttsBox(sizes.length, frame),
      stscBox(this.soundChunks), stszBox(sizes), stcoBox(this.soundChunks));
    return box('trak',
      tkhdBox(2, durationTicks, 0, 0, 1),
      editBox(durationTicks, priming),
      box('mdia', mdhdBox(rate, sizes.length * frame), hdlrBox('soun', 'SoundHandler'), minfBox(smhdBox(), dinfBox(), stbl)));
  }

  async abort() {
    try { await this.writable.close(); } catch { /* already closed/errored */ }
  }

  async _append(bytes) {
    await this.writable.write(bytes);
    this.offset += bytes.length;
  }
}

// a file in memory, written the same way
export class MemoryFile {
  constructor() {
    this.parts = [];
    this.size = 0;
  }

  async write(what) {
    if (what.type === 'write' && what.position < this.size) {
      // (over what's there: only ever the start of one piece)
      let at = 0;
      const part = this.parts.find(p => { const hit = at === what.position; at += p.length; return hit; });
      part.set(what.data);
      return;
    }
    const data = what.type === 'write' ? what.data : what;
    this.parts.push(data);
    this.size += data.length;
  }

  async close() {}

  blob(type) {
    return new Blob(this.parts, { type });
  }
}
