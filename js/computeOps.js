// What the background thread does (compute.worker.js) — the same code runs
// on the page itself when there's no worker (Compute.js). Each op takes
// plain data and returns { result, transfer } (buffers handed over, not copied).

import { smoothUp } from './LineScale.js';

export const OPS = {
  // smooth lines bigger (zoomed in): args { data (RGBA ArrayBuffer), w, h, k }
  // -> { data (ArrayBuffer), W, H }
  smoothUp({ data, w, h, k }, impl) {
    const out = (impl.smoothUp ?? smoothUp)(new Uint8ClampedArray(data), w, h, k);
    const W = Math.max(1, Math.round(w * k));
    const H = Math.max(1, Math.round(h * k));
    return { result: { data: out.buffer, W, H }, transfer: [out.buffer] };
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
