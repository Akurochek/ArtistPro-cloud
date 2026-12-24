// The sound out of a MOV / MP4 / M4A: its AAC pieces are found in the file
// and put one after another as a plain .aac — which every browser reads
// (Safari won't open an iPhone's .mov as a sound) and which can be decoded
// a part at a time. The file is read a little at a time: a video may be huge.

export const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const WINDOW = 2 * 1024 * 1024;

const typeAt = (v, at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

// the boxes between two places: [{ type, at (its contents), end }]
function boxes(v, from, to) {
  const out = [];
  for (let at = from; at + 8 <= to;) {
    let size = v.getUint32(at);
    let head = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = Number(v.getBigUint64(at + 8));
      head = 16;
    } else if (size === 0) size = to - at;
    if (size < head) break;
    out.push({ type: typeAt(v, at + 4), at: at + head, end: Math.min(to, at + size) });
    at += size;
  }
  return out;
}

// the moov box's contents; null: not such a file
async function findMoov(file) {
  for (let at = 0; at + 8 <= file.size;) {
    const v = new DataView(await file.slice(at, at + 16).arrayBuffer());
    const type = typeAt(v, 4);
    if (!/^[\w ]{4}$/.test(type)) return null;
    let size = v.getUint32(0);
    let head = 8;
    if (size === 1 && v.byteLength === 16) {
      size = Number(v.getBigUint64(8));
      head = 16;
    } else if (size === 0) size = file.size - at;
    if (size < head) return null;
    if (type === 'moov') return new DataView(await file.slice(at + head, at + size).arrayBuffer());
    at += size;
  }
  return null;
}

// file: Blob. Returns { blob (audio/aac), skip (seconds at its start that
// aren't the sound yet) }, or null: no such track in it
export async function aacOfMov(file) {
  const v = await findMoov(file);
  if (!v) return null;
  const child = (box, ...path) => path.reduce((b, t) => b && boxes(v, b.at, b.end).find(x => x.type === t), box);
  for (const trak of boxes(v, 0, v.byteLength).filter(b => b.type === 'trak')) {
    const hdlr = child(trak, 'mdia', 'hdlr');
    const stbl = child(trak, 'mdia', 'minf', 'stbl');
    const stsd = child(stbl, 'stsd');
    if (!stsd || !hdlr || typeAt(v, hdlr.at + 8) !== 'soun') continue;
    // (a recent iPhone has a second track with surround sound: not that one)
    const entry = boxes(v, stsd.at + 8, stsd.end).find(b => b.type === 'mp4a');
    if (!entry) continue;
    const config = configIn(v, entry);
    const rateAt = config ? ((config[0] & 7) << 1) | (config[1] >> 7) : AAC_RATES.indexOf(v.getUint16(entry.at + 24));
    const channels = config ? (config[1] >> 3) & 15 : v.getUint16(entry.at + 16);
    if (!AAC_RATES[rateAt] || channels < 1 || channels > 7) continue;
    const pieces = samplesOf(v, file.size, child(stbl, 'stsz'), child(stbl, 'stsc'), child(stbl, 'stco'), child(stbl, 'co64'));
    if (!pieces?.length) continue;

    const parts = [];
    let win = null; // { from, bytes }
    let out = null;
    let o = 0;
    for (const { at, size } of pieces) {
      if (!win || at < win.from || at + size > win.from + win.bytes.length) {
        win = { from: at, bytes: new Uint8Array(await file.slice(at, at + Math.max(size, WINDOW)).arrayBuffer()) };
      }
      const n = size + 7;
      if (!out || o + n > out.length) {
        if (out) parts.push(new Blob([out.subarray(0, o)]));
        out = new Uint8Array(Math.max(n, 256 * 1024));
        o = 0;
      }
      out.set([
        0xff, 0xf1, // no checksum
        (1 << 6) | (rateAt << 2) | (channels >> 2), // AAC-LC
        ((channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc,
      ], o);
      out.set(win.bytes.subarray(at - win.from, at - win.from + size), o + 7);
      o += n;
    }
    parts.push(new Blob([out.subarray(0, o)]));
    // (one piece in memory, not many small ones)
    return { blob: new Blob(parts, { type: 'audio/aac' }), skip: skipOf(v, child(trak, 'edts', 'elst'), child(trak, 'mdia', 'mdhd')) };
  }
  return null;
}

// an encoder starts with a bit of nothing; the file says how much
function skipOf(v, elst, mdhd) {
  if (!elst || !mdhd || !v.getUint32(elst.at + 4)) return 0;
  const long = v.getUint8(elst.at) === 1;
  const from = long ? Number(v.getBigInt64(elst.at + 16)) : v.getInt32(elst.at + 12);
  const scale = v.getUint32(mdhd.at + (v.getUint8(mdhd.at) === 1 ? 20 : 12));
  const s = scale ? from / scale : 0;
  return s > 0 && s < 0.2 ? s : 0;
}

// what the decoder has to know, from the sample entry's esds (in a .mov it's
// inside another box, so it's looked for by name)
function configIn(v, entry) {
  for (let i = entry.at; i + 8 < entry.end; i++) {
    if (v.getUint32(i) !== 0x65736473) continue; // 'esds'
    for (let k = i + 8; k + 4 < entry.end; k++) {
      // the part tagged 5 — its length may be written in up to four bytes
      if (v.getUint8(k) !== 5) continue;
      let p = k + 1;
      while (v.getUint8(p) & 0x80 && p < k + 4) p++;
      const n = v.getUint8(p);
      const kind = v.getUint8(p + 1) >> 3;
      if (n >= 2 && n < 32 && p + n < entry.end && kind >= 1 && kind <= 4) return [v.getUint8(p + 1), v.getUint8(p + 2)];
    }
  }
  return null;
}

// where each piece is in the file
function samplesOf(v, fileSize, stsz, stsc, stco, co64) {
  const chunks = stco ?? co64;
  if (!stsz || !stsc || !chunks) return null;
  const same = v.getUint32(stsz.at + 4);
  const count = v.getUint32(stsz.at + 8);
  const runs = v.getUint32(stsc.at + 4);
  const n = v.getUint32(chunks.at + 4);
  const out = [];
  let run = 0;
  for (let c = 0; c < n && out.length < count; c++) {
    while (run + 1 < runs && v.getUint32(stsc.at + 8 + (run + 1) * 12) <= c + 1) run++;
    let at = stco ? v.getUint32(chunks.at + 8 + c * 4) : Number(v.getBigUint64(chunks.at + 8 + c * 8));
    for (let k = v.getUint32(stsc.at + 8 + run * 12 + 4); k > 0 && out.length < count; k--) {
      const size = same || v.getUint32(stsz.at + 12 + out.length * 4);
      if (at + size > fileSize) return out; // (cut off)
      out.push({ at, size });
      at += size;
    }
  }
  return out;
}
