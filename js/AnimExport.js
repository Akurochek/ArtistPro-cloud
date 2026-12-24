// The whole animation with a see-through background (no background colour
// or picture, only what's drawn) — MP4 has no transparency, so:
// - APNG: one animated PNG (plays in Safari, Telegram, browsers); a frame
//   held for several ticks is one frame shown that long
// - ZIP of PNG frames, one per tick at 12 fps (for video editors)
// Frames are kept as Blobs (the browser may keep them on disk, not in
// memory) and put together at the end.

import { videoFrameAt } from './VideoExport.js';

const FPS = 12;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// each tick's picture (only when it changed): fn(png Blob, tick, ticks it's shown)
async function eachPicture(layerManager, onPicture, onProgress) {
  const width = layerManager.activeLayer.pixelWidth;
  const height = layerManager.activeLayer.pixelHeight;
  const first = layerManager.firstTick;
  const total = layerManager.totalDuration - first;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const state = { shown: null, sources: new Map(), transparent: true };
  let held = null; // { png (promise), tick, ticks }
  const flush = async () => {
    if (held) await onPicture(await held.png, held.tick, held.ticks);
  };
  try {
    for (let t = 0; t < total; t++) {
      const changed = await videoFrameAt(layerManager, first + t, ctx, width, height, state);
      if (changed || !held) {
        await flush();
        // (the canvas is copied when toBlob is called — drawn on again at once)
        held = { png: new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('Не удалось закодировать кадр'))), 'image/png')), tick: t, ticks: 1 };
      } else {
        held.ticks++;
      }
      onProgress?.(t + 1, total);
      if (t % 4 === 3) await new Promise(r => setTimeout(r, 0));
    }
    await flush();
  } finally {
    for (const p of state.sources.values()) p.then(s => { s?.image?.release(); for (const x of s?.tiles ?? []) x.bitmap.close?.(); }).catch(() => {});
    state.sources.clear();
    state.pads?.release();
  }
  return { width, height, total };
}

// --- APNG ---

function u32(n) {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function chunk(type, data) {
  const head = new Uint8Array(8 + data.length);
  head.set(u32(data.length), 0);
  for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
  head.set(data, 8);
  return [head, u32(crc32(head.subarray(4)))];
}

// a PNG's chunks: [{ type, data (Uint8Array) }]
function readChunks(bytes) {
  const out = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    out.push({ type, data: bytes.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
  }
  return out;
}

export async function exportAnimationApng(layerManager, { onProgress } = {}) {
  const parts = [];
  let seq = 0;
  let frames = 0;
  let ihdr = null;
  const width = layerManager.activeLayer.pixelWidth;
  const height = layerManager.activeLayer.pixelHeight;
  await eachPicture(layerManager, async (png, _tick, ticks) => {
    const chunks = readChunks(new Uint8Array(await png.arrayBuffer()));
    if (!ihdr) ihdr = chunks.find(c => c.type === 'IHDR').data.slice();
    // fcTL: the whole picture, shown `ticks` twelfths of a second, replacing
    // what was there (see-through parts too)
    const fc = new Uint8Array(26);
    const dv = new DataView(fc.buffer);
    dv.setUint32(0, seq++);
    dv.setUint32(4, width);
    dv.setUint32(8, height);
    dv.setUint32(12, 0);
    dv.setUint32(16, 0);
    dv.setUint16(20, ticks);
    dv.setUint16(22, FPS);
    fc[24] = 0; // dispose: none
    fc[25] = 0; // blend: source
    parts.push(...chunk('fcTL', fc));
    for (const c of chunks) {
      if (c.type !== 'IDAT') continue;
      if (frames === 0) {
        parts.push(...chunk('IDAT', c.data));
      } else {
        const d = new Uint8Array(4 + c.data.length);
        d.set(u32(seq++), 0);
        d.set(c.data, 4);
        parts.push(...chunk('fdAT', d));
      }
    }
    frames++;
  }, onProgress);
  if (!frames) throw new Error('Нечего сохранять');
  const actl = new Uint8Array(8);
  actl.set(u32(frames), 0);
  actl.set(u32(0), 4); // round and round
  return new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ...chunk('IHDR', ihdr),
    ...chunk('acTL', actl),
    ...parts,
    ...chunk('IEND', new Uint8Array(0)),
  ], { type: 'image/png' }); // (an APNG is a PNG — phones share it as one)
}

// --- ZIP of PNG frames (stored as they are: PNG is compressed already) ---

export async function exportFramesZip(layerManager, { onProgress } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const total = layerManager.totalDuration - layerManager.firstTick;
  const digits = Math.max(4, String(total).length);
  await eachPicture(layerManager, async (png, tick, ticks) => {
    const crc = crc32(new Uint8Array(await png.arrayBuffer()));
    // a picture held for several ticks: the same file under each tick's name
    for (let k = 0; k < ticks; k++) {
      const name = enc.encode(`frame_${String(tick + k + 1).padStart(digits, '0')}.png`);
      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 10, true);
      lv.setUint16(8, 0, true); // stored
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, png.size, true);
      lv.setUint32(22, png.size, true);
      lv.setUint16(26, name.length, true);
      local.set(name, 30);
      const cen = new Uint8Array(46 + name.length);
      const cv = new DataView(cen.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 10, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, png.size, true);
      cv.setUint32(24, png.size, true);
      cv.setUint16(28, name.length, true);
      cv.setUint32(42, offset, true);
      cen.set(name, 46);
      central.push(cen);
      parts.push(local, png);
      offset += local.length + png.size;
    }
  }, onProgress);
  if (central.length > 0xffff || offset > 0xffffffff) throw new Error('Слишком длинная анимация для ZIP');
  const cenSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, cenSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}
