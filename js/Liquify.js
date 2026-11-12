// Liquify ("Пластика"): bends what's drawn under a round brush, draws
// nothing new.
// - push: the picture under the circle follows the finger
// - expand / pinch: what's under the circle grows / shrinks (held still, it
//   keeps going)
// - twirl: turns round the middle of the circle
// Strongest in the middle, fading to nothing at the edge (no step at the
// circle's border).
//
// One touch keeps the picture as it was when the touch began and a map of
// where each pixel's colour comes from in it; each dab bends the map, and
// the picture is made anew from the original through the map — sampled
// once however long the finger works (resampling the bent picture again and
// again blurred the lines more with every dab). Sampled premultiplied: a
// transparent pixel's colour doesn't leak into a line's edge.

export const LIQUIFY_MODES = ['push', 'expand', 'pinch', 'twirl'];

const TILE = 512;

// per dab while held (expand / pinch / twirl at full strength): how much
// bigger / smaller, and how far round (radians) the middle goes
const GROW = 0.045;
const TURN = 0.07;

// push dabs along the finger's path this far apart (layer pixels)
export function dabSpacing(r) {
  return Math.max(1, Math.min(r * 0.2, 24));
}

// rect (layer pixels, integers) covering dabs [{ x, y }] of radius r
function dabsRect(dabs, r) {
  const m = Math.ceil(r) + 2;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const d of dabs) {
    x0 = Math.min(x0, d.x);
    y0 = Math.min(y0, d.y);
    x1 = Math.max(x1, d.x);
    y1 = Math.max(y1, d.y);
  }
  const x = Math.floor(x0) - m;
  const y = Math.floor(y0) - m;
  return { x, y, w: Math.ceil(x1) + m - x, h: Math.ceil(y1) + m - y };
}

// 1 in the middle (flat there: a round bend, not a corner), 0 at the edge
function falloff(q) {
  const t = 1 - Math.sqrt(q);
  return t * t * (3 - 2 * t);
}

export class LiquifyTouch {
  // readTile(tx, ty) -> the tile's pixels as they are now (straight RGBA,
  // TILE × TILE Uint8ClampedArray) or null (no tile there)
  constructor(readTile) {
    this.readTile = readTile;
    // "tx,ty" -> { orig: premultiplied Float32 RGBA or null, ox, oy: where
    // each pixel's colour comes from, as an offset (Float32) }
    this.tiles = new Map();
  }

  _tile(tx, ty) {
    const k = `${tx},${ty}`;
    let t = this.tiles.get(k);
    if (!t) {
      const px = this.readTile(tx, ty);
      let orig = null;
      if (px) {
        orig = new Float32Array(TILE * TILE * 4);
        for (let i = 0; i < orig.length; i += 4) {
          const a = px[i + 3];
          if (!a) continue;
          const m = a / 255;
          orig[i] = px[i] * m;
          orig[i + 1] = px[i + 1] * m;
          orig[i + 2] = px[i + 2] * m;
          orig[i + 3] = a;
        }
      }
      t = { orig, ox: null, oy: null };
      this.tiles.set(k, t);
    }
    return t;
  }

  _tileRange(rect) {
    return {
      tx0: Math.floor(rect.x / TILE),
      ty0: Math.floor(rect.y / TILE),
      tx1: Math.floor((rect.x + rect.w - 1) / TILE),
      ty1: Math.floor((rect.y + rect.h - 1) / TILE),
    };
  }

  // copies the tiles' `field` over rect into a W × H array (missing: 0)
  _gather(rect, field, comps) {
    const out = new Float32Array(rect.w * rect.h * comps);
    const { tx0, ty0, tx1, ty1 } = this._tileRange(rect);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const src = this._tile(tx, ty)[field];
        if (!src) continue;
        const x0 = Math.max(rect.x, tx * TILE);
        const x1 = Math.min(rect.x + rect.w, (tx + 1) * TILE);
        const y0 = Math.max(rect.y, ty * TILE);
        const y1 = Math.min(rect.y + rect.h, (ty + 1) * TILE);
        for (let y = y0; y < y1; y++) {
          const s = ((y - ty * TILE) * TILE + (x0 - tx * TILE)) * comps;
          const d = ((y - rect.y) * rect.w + (x0 - rect.x)) * comps;
          out.set(src.subarray(s, s + (x1 - x0) * comps), d);
        }
      }
    }
    return out;
  }

  // writes a W × H offset array over rect back into the tiles
  _scatter(rect, field, data) {
    const { tx0, ty0, tx1, ty1 } = this._tileRange(rect);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const t = this._tile(tx, ty);
        t[field] ??= new Float32Array(TILE * TILE);
        const x0 = Math.max(rect.x, tx * TILE);
        const x1 = Math.min(rect.x + rect.w, (tx + 1) * TILE);
        const y0 = Math.max(rect.y, ty * TILE);
        const y1 = Math.min(rect.y + rect.h, (ty + 1) * TILE);
        for (let y = y0; y < y1; y++) {
          const s = (y - rect.y) * rect.w + (x0 - rect.x);
          t[field].set(data.subarray(s, s + (x1 - x0)), (y - ty * TILE) * TILE + (x0 - tx * TILE));
        }
      }
    }
  }

  // dabs [{ x, y, dx, dy }] (layer pixels; dx, dy: how far the finger
  // moved — push only), r: radius, strength 0…1 ->
  // { rect, data (straight RGBA, ImageData-ready) } to put over rect, or
  // null (nothing drawn around there — nothing changes)
  step(dabs, mode, r, strength) {
    if (!dabs.length) return null;
    const rect = dabsRect(dabs, r);
    const { w: W, h: H } = rect;
    let ox = this._gather(rect, 'ox', 1);
    let oy = this._gather(rect, 'oy', 1);
    let nx = new Float32Array(ox);
    let ny = new Float32Array(oy);
    const r2 = r * r;
    const push = mode === 'push';
    const k = mode === 'expand' ? -GROW * strength : mode === 'pinch' ? GROW * strength : 0;
    const turn = mode === 'twirl' ? TURN * strength : 0;
    // (push: even a weak one has to carry the picture along — what's
    // under the finger lagging behind stops getting pushed)
    const pull = 0.7 + 0.3 * strength;
    for (const d0 of dabs) {
      const cx = d0.x - rect.x;
      const cy = d0.y - rect.y;
      const xa = Math.max(0, Math.floor(cx - r));
      const xb = Math.min(W - 1, Math.ceil(cx + r));
      const ya = Math.max(0, Math.floor(cy - r));
      const yb = Math.min(H - 1, Math.ceil(cy + r));
      const pdx = push ? d0.dx * pull : 0;
      const pdy = push ? d0.dy * pull : 0;
      for (let y = ya; y <= yb; y++) {
        const vy = y - cy;
        for (let x = xa; x <= xb; x++) {
          const vx = x - cx;
          const q = (vx * vx + vy * vy) / r2;
          if (q >= 1) continue;
          const f = falloff(q);
          // where this pixel now looks (in the map before this dab)
          let sx;
          let sy;
          if (push) {
            sx = x - pdx * f;
            sy = y - pdy * f;
          } else if (turn) {
            const a = -turn * f;
            const c = Math.cos(a);
            const s = Math.sin(a);
            sx = cx + vx * c - vy * s;
            sy = cy + vx * s + vy * c;
          } else {
            const s = 1 + k * f;
            sx = cx + vx * s;
            sy = cy + vy * s;
          }
          // the map there, between its four pixels (inside the rect: a dab
          // looks less than its radius away)
          const x0 = Math.max(0, Math.min(W - 2, Math.floor(sx)));
          const y0 = Math.max(0, Math.min(H - 2, Math.floor(sy)));
          const fx = sx - x0;
          const fy = sy - y0;
          const i = y0 * W + x0;
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          const o = y * W + x;
          nx[o] = sx - x + ox[i] * w00 + ox[i + 1] * w10 + ox[i + W] * w01 + ox[i + W + 1] * w11;
          ny[o] = sy - y + oy[i] * w00 + oy[i + 1] * w10 + oy[i + W] * w01 + oy[i + W + 1] * w11;
        }
      }
      // the next dab bends this one's map
      [ox, nx] = [nx, ox];
      [oy, ny] = [ny, oy];
      nx.set(ox);
      ny.set(oy);
    }
    this._scatter(rect, 'ox', ox);
    this._scatter(rect, 'oy', oy);

    // the picture over rect, from the original through the map
    let sx0 = Infinity;
    let sy0 = Infinity;
    let sx1 = -Infinity;
    let sy1 = -Infinity;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = y * W + x;
        const sx = x + ox[o];
        const sy = y + oy[o];
        if (sx < sx0) sx0 = sx;
        if (sx > sx1) sx1 = sx;
        if (sy < sy0) sy0 = sy;
        if (sy > sy1) sy1 = sy;
      }
    }
    const src = { x: rect.x + Math.floor(sx0) - 1, y: rect.y + Math.floor(sy0) - 1 };
    src.w = rect.x + Math.ceil(sx1) + 2 - src.x;
    src.h = rect.y + Math.ceil(sy1) + 2 - src.y;
    const orig = this._gather(src, 'orig', 4);
    let any = false;
    for (let i = 3; i < orig.length; i += 4) {
      if (orig[i]) {
        any = true;
        break;
      }
    }
    if (!any) return null;
    const SW = src.w;
    const offX = rect.x - src.x;
    const offY = rect.y - src.y;
    const out = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = y * W + x;
        const sx = x + offX + ox[o];
        const sy = y + offY + oy[o];
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const i = (y0 * SW + x0) * 4;
        let a;
        let c0;
        let c1;
        let c2;
        if (fx === 0 && fy === 0) {
          // not moved: exactly as it was
          c0 = orig[i];
          c1 = orig[i + 1];
          c2 = orig[i + 2];
          a = orig[i + 3];
        } else {
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          const j = i + SW * 4;
          c0 = orig[i] * w00 + orig[i + 4] * w10 + orig[j] * w01 + orig[j + 4] * w11;
          c1 = orig[i + 1] * w00 + orig[i + 5] * w10 + orig[j + 1] * w01 + orig[j + 5] * w11;
          c2 = orig[i + 2] * w00 + orig[i + 6] * w10 + orig[j + 2] * w01 + orig[j + 6] * w11;
          a = orig[i + 3] * w00 + orig[i + 7] * w10 + orig[j + 3] * w01 + orig[j + 7] * w11;
        }
        if (a < 0.5) continue;
        const m = 255 / a;
        const p = o * 4;
        out[p] = c0 * m;
        out[p + 1] = c1 * m;
        out[p + 2] = c2 * m;
        out[p + 3] = a;
      }
    }
    return { rect, data: out };
  }
}
