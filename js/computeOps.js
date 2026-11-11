// What the background thread does (compute.worker.js) — the same code runs
// on the page itself when there's no worker (Compute.js). Each op takes
// plain data and returns { result, transfer } (buffers handed over, not copied).

import { encodeTile, decodeTile } from './TileCodec.js';
import { keepLinesDown } from './LineScale.js';

// (an op may return a promise — the tile codec's compression is async)
export const OPS = {
  // a drawn tile to the app's picture format: args { data (RGBA
  // ArrayBuffer), w, h } -> { bytes (ArrayBuffer) }
  // (base: a full tile's bytes from an earlier frame — kept as the
  // difference from it if that's clearly smaller; result.delta says so)
  async encodeTile({ data, w, h, base }, impl) {
    const { bytes, delta, same } = await encodeTile(new Uint8Array(data), w, h, impl, base ? new Uint8Array(base) : null);
    if (same) return { result: { same: true }, transfer: [] };
    return { result: { bytes: bytes.buffer, delta }, transfer: [bytes.buffer] };
  },

  // two tile pictures laid over each other (Rust only — the caller falls
  // back to canvases without it): args { low, lowBase, lowOp, up, upBase,
  // upOp } (ArrayBuffers or null) -> { bytes (ArrayBuffer) | null, none }
  mergeTile({ low, lowBase, lowOp, up, upBase, upOp }, impl) {
    if (!impl.tileMerge) return { result: { unsupported: true }, transfer: [] };
    const u = b => (b ? new Uint8Array(b) : null);
    const out = impl.tileMerge(u(low), u(lowBase), lowOp, u(up), u(upBase), upOp);
    if (!out) return { result: { bytes: null }, transfer: [] };
    return { result: { bytes: out.buffer }, transfer: [out.buffer] };
  },

  // and back: args { bytes (ArrayBuffer) } -> { data (RGBA ArrayBuffer), w, h }
  // bitmap: made into an ImageBitmap right there (in the background thread:
  // handed over ready to draw), at size { width, height } if given
  // keepDown: a playback preview that size (square), shrunk here keeping
  // the lines (LineScale.js) — handed over ready
  // (keepDown: a number — square — or { w, h }; keep: how much of the
  // strongest line each pixel keeps, 0.7 by default)
  async decodeTile({ bytes, base, bitmap, size, quality, keepDown, keep }, impl) {
    const { data, w, h } = await decodeTile(new Uint8Array(bytes), impl, base ? new Uint8Array(base) : null);
    if (keepDown && bitmap && typeof createImageBitmap === 'function') {
      const kw = typeof keepDown === 'number' ? keepDown : keepDown.w;
      const kh = typeof keepDown === 'number' ? keepDown : keepDown.h;
      const small = keepLinesDown(data, w, h, kw, kh, keep ?? 0.7);
      const bm = await createImageBitmap(new ImageData(small, kw, kh));
      return { result: { bitmap: bm, w: kw, h: kh }, transfer: [bm] };
    }
    if (bitmap && typeof createImageBitmap === 'function') {
      const img = new ImageData(data, w, h);
      let bm = null;
      if (size) {
        try {
          bm = await createImageBitmap(img, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: quality || 'low' });
        } catch {
          bm = null;
        }
      }
      bm ??= await createImageBitmap(img);
      return { result: { bitmap: bm, w, h }, transfer: [bm] };
    }
    return { result: { data: data.buffer, w, h }, transfer: [data.buffer] };
  },

  // args: { data (RGBA ArrayBuffer), width, height, x, y, color [r,g,b,a],
  // walls (ArrayBuffer | null), seep, grow } -> { box, filled (ArrayBuffer) } | null
  fill({ data, width, height, x, y, color, walls, seep, grow }, impl) {
    const r = impl.floodFillPixels(new Uint8ClampedArray(data), width, height, x, y, color, undefined, walls ? new Uint8Array(walls) : null, seep, grow);
    if (!r) return { result: null, transfer: [] };
    return { result: { box: r.box, filled: r.filled.buffer }, transfer: [r.filled.buffer] };
  },

  // the whole fill from pictures: seen (every visible layer as shown),
  // region (the layer being painted), guides (the fill borders, or null) —
  // ImageBitmaps width × height; the tap at x, y. The area is found on seen,
  // reaches under the soft rim of the lines round it (grow), creeps into the
  // borders (seep), and is painted onto region: the area itself in the
  // colour, the rim underneath what's there. -> { box, data (ArrayBuffer:
  // the painted region, just the box), w, h } | null
  fillLayers({ seen, region, guides, width, height, x, y, color, seep, grow }, impl) {
    const read = bmp => {
      const c = new OffscreenCanvas(width, height);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0);
      bmp.close();
      return cx.getImageData(0, 0, width, height).data;
    };
    const seenData = read(seen);
    let walls = null;
    if (guides) {
      const g = read(guides);
      for (let i = 0, p = 3; p < g.length; i++, p += 4) {
        if (g[p] > 40) {
          walls ??= new Uint8Array(width * height);
          walls[i] = 1;
        }
      }
    }
    const r = impl.floodFillPixels(seenData, width, height, x, y, color, undefined, walls, walls ? seep : 0, grow);
    if (!r) {
      region.close();
      return { result: null, transfer: [] };
    }
    const d = read(region);
    const f = r.filled;
    const [fr, fg, fb, fa] = color;
    const { minX, minY, maxX, maxY } = r.box;
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const out = new Uint8ClampedArray(w * h * 4);
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const i = (minY + yy) * width + minX + xx;
        const p = i * 4;
        const q = (yy * w + xx) * 4;
        const a = d[p + 3];
        if (f[i] === 2 && a) {
          // the rim: the colour goes under what's drawn there
          const ka = a / 255;
          const kf = (fa / 255) * (1 - ka);
          const o = ka + kf;
          out[q] = (d[p] * ka + fr * kf) / o;
          out[q + 1] = (d[p + 1] * ka + fg * kf) / o;
          out[q + 2] = (d[p + 2] * ka + fb * kf) / o;
          out[q + 3] = o * 255;
        } else if (f[i]) {
          out[q] = fr;
          out[q + 1] = fg;
          out[q + 2] = fb;
          out[q + 3] = fa;
        } else {
          out[q] = d[p];
          out[q + 1] = d[p + 1];
          out[q + 2] = d[p + 2];
          out[q + 3] = a;
        }
      }
    }
    return { result: { box: r.box, data: out.buffer, w, h }, transfer: [out.buffer] };
  },

  // args: { data (RGBA ArrayBuffer of the piece), sw, sh, quad } ->
  // { data (ArrayBuffer), width, height, x, y }
  warp({ data, sw, sh, quad }, impl) {
    const r = impl.warpPixels(new Uint8ClampedArray(data), sw, sh, quad);
    return { result: { ...r, data: r.data.buffer }, transfer: [r.data.buffer] };
  },

  // args: { bytes (ArrayBuffer) } -> key string
  hash({ bytes }, impl) {
    return { result: impl.hashBytes(new Uint8Array(bytes)), transfer: [] };
  },
};
