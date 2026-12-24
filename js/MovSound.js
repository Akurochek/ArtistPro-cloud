// The sound out of a MOV / MP4, for browsers that can't open one as a sound
// (Safari and the .mov an iPhone records): its AAC pieces are found in the
// file and put one after another as a plain .aac, which they all read.

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// data: ArrayBuffer. Returns the .aac as an ArrayBuffer, or null: no such
// track in it. Throws on a broken file
export function aacOfMov(data) {
  const v = new DataView(data);
  const type = at => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

  // the boxes between two places: [{ type, at (its contents), end }]
  const boxes = (from, to) => {
    const out = [];
    for (let at = from; at + 8 <= to;) {
      let size = v.getUint32(at);
      let head = 8;
      if (size === 1) {
        size = Number(v.getBigUint64(at + 8));
        head = 16;
      } else if (size === 0) size = to - at;
      if (size < head) break;
      out.push({ type: type(at + 4), at: at + head, end: Math.min(to, at + size) });
      at += size;
    }
    return out;
  };
  const child = (box, ...path) => path.reduce((b, t) => b && boxes(b.at, b.end).find(x => x.type === t), box);

  const moov = child({ at: 0, end: data.byteLength }, 'moov');
  if (!moov) return null;
  for (const trak of boxes(moov.at, moov.end).filter(b => b.type === 'trak')) {
    const hdlr = child(trak, 'mdia', 'hdlr');
    const stbl = child(trak, 'mdia', 'minf', 'stbl');
    const stsd = child(stbl, 'stsd');
    if (!stsd || !hdlr || type(hdlr.at + 8) !== 'soun') continue;
    // (a recent iPhone has a second track with surround sound: not that one)
    const entry = boxes(stsd.at + 8, stsd.end).find(b => b.type === 'mp4a');
    if (!entry) continue;
    const config = configIn(v, entry);
    const rateAt = config ? ((config[0] & 7) << 1) | (config[1] >> 7) : RATES.indexOf(v.getUint16(entry.at + 24));
    const channels = config ? (config[1] >> 3) & 15 : v.getUint16(entry.at + 16);
    if (!RATES[rateAt] || channels < 1 || channels > 7) continue;
    const pieces = samplesOf(v, child(stbl, 'stsz'), child(stbl, 'stsc'), child(stbl, 'stco'), child(stbl, 'co64'));
    if (!pieces?.length) continue;

    const out = new Uint8Array(pieces.reduce((n, p) => n + 7 + p.size, 0));
    let o = 0;
    for (const { at, size } of pieces) {
      const n = size + 7;
      out.set([
        0xff, 0xf1, // no checksum
        (1 << 6) | (rateAt << 2) | (channels >> 2), // AAC-LC
        ((channels & 3) << 6) | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc,
      ], o);
      out.set(new Uint8Array(data, at, size), o + 7);
      o += n;
    }
    return out.buffer;
  }
  return null;
}

// what the decoder has to know, from the sample entry's esds (in a .mov it's
// inside another box, so it's looked for by name)
function configIn(v, entry) {
  for (let i = entry.at; i + 8 < entry.end; i++) {
    if (v.getUint32(i) !== 0x65736473) continue; // 'esds'
    for (let k = i + 8; k + 4 < entry.end; k++) {
      // the part tagged 5, after the 13 bytes of part 4 — its length may
      // be written in up to four bytes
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
function samplesOf(v, stsz, stsc, stco, co64) {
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
      if (at + size > v.byteLength) return out; // (cut off)
      out.push({ at, size });
      at += size;
    }
  }
  return out;
}
