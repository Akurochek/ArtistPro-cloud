// The Rust pixel loops (rust/src/lib.rs, built to js/wasm/artist_core.wasm)
// with the same signatures as their JavaScript twins — js/BlobKey.js
// hashBytes, js/floodFill.js floodFillPixels, js/Warp.js warpPixels — so
// computeOps.js uses whichever it's given. loadWasmCore() resolves to them,
// or to null where WebAssembly can't be loaded (the JavaScript ones run then).

import { squareToQuad } from './Warp.js';

export async function loadWasmCore() {
  try {
    const res = await fetch(new URL('./wasm/artist_core.wasm', import.meta.url));
    if (!res.ok) return null;
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    return wrap(instance.exports);
  } catch {
    return null;
  }
}

function wrap(x) {
  const mem = x.memory;
  // (the memory can grow on any alloc — views are made afresh after it)
  const u8 = () => new Uint8Array(mem.buffer);
  const put = bytes => {
    const p = x.alloc(bytes.length);
    u8().set(bytes, p);
    return p;
  };
  const out = n => new Uint32Array(mem.buffer, x.out_ptr(), n);

  function hashBytes(bytes) {
    const p = put(bytes);
    x.hash(p, bytes.length);
    x.dealloc(p, bytes.length);
    const [a, b, c, d] = out(4);
    const s = v => (v >>> 0).toString(36).padStart(7, '0');
    return s(a) + s(b) + s(c) + s(d) + bytes.length.toString(36);
  }

  function floodFillPixels(data, width, height, startX, startY, fillColor, tolerance = 24, walls = null, seep = 0, grow = 0) {
    const n = width * height;
    const pd = put(data);
    const pw = walls ? put(walls) : 0;
    const pm = x.alloc(n);
    u8().fill(0, pm, pm + n);
    const [fr, fg, fb, fa] = fillColor;
    const ok = x.fill(pd, width, height, startX, startY, fr, fg, fb, fa, tolerance, pw, seep, grow, pm);
    let result = null;
    if (ok) {
      const [minX, minY, maxX, maxY] = out(4);
      data.set(u8().subarray(pd, pd + n * 4));
      result = { box: { minX, minY, maxX, maxY }, filled: u8().slice(pm, pm + n) };
    }
    x.dealloc(pd, n * 4);
    if (pw) x.dealloc(pw, n);
    x.dealloc(pm, n);
    return result;
  }

  function warpPixels(sdata, sw, sh, quad) {
    const xs = quad.map(p => p.x), ys = quad.map(p => p.y);
    const x0 = Math.floor(Math.min(...xs)) - 1, y0 = Math.floor(Math.min(...ys)) - 1;
    const x1 = Math.ceil(Math.max(...xs)) + 1, y1 = Math.ceil(Math.max(...ys)) + 1;
    const W = Math.max(1, x1 - x0), H = Math.max(1, y1 - y0);
    const { A, B, C, D, E, F, G, H: Hh, I } = squareToQuad(quad).inverse;
    const ps = put(sdata);
    const size = W * H * 4;
    const po = x.alloc(size);
    u8().fill(0, po, po + size);
    x.warp(ps, sw, sh, po, W, H, x0, y0, A, B, C, D, E, F, G, Hh, I);
    const data = new Uint8ClampedArray(u8().slice(po, po + size).buffer);
    x.dealloc(ps, sdata.length);
    x.dealloc(po, size);
    return { data, width: W, height: H, x: x0, y: y0 };
  }

  // js/TileCodec.js packPlanes / unpackPlanes
  function packPlanes(rgba, n) {
    const ps = put(rgba);
    const po = x.alloc(n * 4);
    x.pack_planes(ps, n, po);
    const out = u8().slice(po, po + n * 4);
    x.dealloc(ps, n * 4);
    x.dealloc(po, n * 4);
    return out;
  }

  function unpackPlanes(planes, n) {
    const ps = put(planes);
    const po = x.alloc(n * 4);
    x.unpack_planes(ps, n, po);
    const out = new Uint8ClampedArray(u8().slice(po, po + n * 4).buffer);
    x.dealloc(ps, n * 4);
    x.dealloc(po, n * 4);
    return out;
  }

  // js/TileCodec.js encodeTile / decodeTile, all of it here
  function tileEncode(rgba, w, h, base) {
    const ps = put(rgba);
    const pb = base ? put(base) : 0;
    const flag = x.tile_encode(ps, w, h, pb, base ? base.length : 0);
    x.dealloc(ps, rgba.length);
    if (pb) x.dealloc(pb, base.length);
    if (flag === 2) return { bytes: null, delta: false, same: true };
    const n = x.result_len();
    const bytes = u8().slice(x.result_ptr(), x.result_ptr() + n);
    return { bytes, delta: flag === 1, same: false };
  }

  function tileDecode(bytes, base) {
    const w = bytes[4] | (bytes[5] << 8);
    const h = bytes[6] | (bytes[7] << 8);
    const size = w * h * 4;
    const pi = put(bytes);
    const pb = base ? put(base) : 0;
    const po = x.alloc(size);
    const r = x.tile_decode(pi, bytes.length, pb, base ? base.length : 0, po);
    const data = r === 0 ? new Uint8ClampedArray(u8().slice(po, po + size).buffer) : null;
    x.dealloc(pi, bytes.length);
    if (pb) x.dealloc(pb, base.length);
    x.dealloc(po, size);
    if (!data) throw new Error(r === -4 || r === -5 ? 'нет основы для кадра' : 'картинка повреждена');
    return { data, w, h };
  }

  // two tile pictures (either null) laid one over the other -> the merged
  // picture's bytes, or null (nothing there)
  function tileMerge(low, lowBase, lowOp, up, upBase, upOp) {
    const any = low || up;
    const w = any[4] | (any[5] << 8);
    const h = any[6] | (any[7] << 8);
    const p = [low, lowBase, up, upBase].map(b => (b ? put(b) : 0));
    const len = b => (b ? b.length : 0);
    const r = x.tile_merge(p[0], len(low), p[1], len(lowBase), lowOp, p[2], len(up), p[3], len(upBase), upOp, w, h);
    [low, lowBase, up, upBase].forEach((b, i) => { if (b) x.dealloc(p[i], b.length); });
    if (r === 3) return null;
    if (r !== 0) throw new Error('картинка повреждена');
    return u8().slice(x.result_ptr(), x.result_ptr() + x.result_len());
  }

  return { hashBytes, floodFillPixels, warpPixels, packPlanes, unpackPlanes, tileEncode, tileDecode, tileMerge };
}
