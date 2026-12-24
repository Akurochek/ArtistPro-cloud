// The soft brush (an airbrush) and the soft eraser. The paint a stroke lays
// is added up in exact numbers and turned into pixels once per screen
// refresh, over what was there before the stroke. (Laid as many faint
// circles straight on a canvas, 8 bits a channel, each one is rounded and
// the soft edge comes out in bands.)
//
// The brush is a round spot, densest in the middle: (1 - d²)², d the
// distance from its middle (1 at the edge). Sliding along a straight bit it
// leaves the sum of that over the way — which has an exact formula, so
// there are no single prints and no spacing. The paint covers
// 1 - exp(-density): going over the same place adds to it, and it never
// jumps. Held still, nothing is added.
import { perfAdd } from './DebugLog.js';

const CELL = 512; // densities are kept in squares of this side
const FULL = 7; // this dense: nothing shows through (255 × e^-7 < 1/2)

// density -> alpha 0…255
const STEPS = 8192;
const ALPHA = new Uint8Array(STEPS + 1);
for (let i = 0; i <= STEPS; i++) ALPHA[i] = Math.round(255 * (1 - Math.exp((-FULL * i) / STEPS)));
ALPHA[STEPS] = 255;

// Same calls as StrokeRenderer: begin / extend / end, points in the
// stroke's units.
export class SoftStroke {
  // scale: pixels in a unit; step: moves shorter than this (units) wait for
  // the next ones; strength 0…1: how much one pass covers in its middle;
  // rgb: the colour, [r, g, b]; erase: takes paint away instead;
  // under(x, y): the picture as it was before the stroke, over the CELL
  // square with its corner at x, y (pixels) — { canvas, x, y }, that corner
  // on the canvas — or null, nothing there;
  // paint(rect, img): img (ImageData) are rect's pixels now (rect inside
  // one CELL square)
  //
  // The pixels are worked out here and written straight where they go. (Laid
  // over through a canvas used again for each piece, Safari drew some of
  // them with what the canvas held later: blank squares in the stroke.)
  constructor({ scale = 1, step = 0, strength = 0.25, rgb = [0, 0, 0], erase = false, under, paint }) {
    this.scale = scale;
    this.step = step * scale;
    this.rgb = rgb;
    this.erase = erase;
    this.under = under;
    this.paint = paint;
    // a pass over the middle sums to 16/15 of the radius
    this.perPass = (-Math.log(1 - 0.995 * strength) * 15) / 16;
    this.cells = new Map(); // "cx,cy" -> { cx, cy, d, box }
    this.lines = [];
    this.raf = 0;
  }

  _point(p, size) {
    return { x: p.x * this.scale, y: p.y * this.scale, r: Math.max(0.75, (size * p.pressure * this.scale) / 2) };
  }

  begin(point, size) {
    const p = this._point(point, size);
    this.first = p;
    this.from = p; // the curve is laid up to here
    this.last = p;
    this.tip = null; // where the finger is, too near `last` to count yet
    this.moved = false;
  }

  // the curve goes through the middles between the points, bent towards
  // them: the hand's small shakes are cut off
  extend(point, size) {
    const p = this._point(point, size);
    const { last } = this;
    if (Math.hypot(p.x - last.x, p.y - last.y) < Math.max(1, this.step, p.r * 0.08)) {
      this.tip = p;
      return;
    }
    const mid = { x: (last.x + p.x) / 2, y: (last.y + p.y) / 2, r: (last.r + p.r) / 2 };
    this._curve(this.from, last, mid);
    this.from = mid;
    this.last = p;
    this.tip = null;
    this.moved = true;
    if (!this.raf) this.raf = requestAnimationFrame(() => this._flush());
  }

  _curve(a, c, b) {
    const bend = Math.hypot(a.x - 2 * c.x + b.x, a.y - 2 * c.y + b.y) / 4;
    const n = Math.min(16, Math.max(1, Math.ceil(Math.sqrt(bend / Math.max(0.25, b.r * 0.02)))));
    let p = a;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      const at = k => u * u * a[k] + 2 * u * t * c[k] + t * t * b[k];
      const q = { x: at('x'), y: at('y'), r: at('r') };
      this.lines.push([p, q]);
      p = q;
    }
  }

  // the finger lifted: the last bit; a touch that never moved leaves a spot
  end() {
    if (!this.moved) {
      this._spot(this.first);
    } else {
      this.lines.push([this.from, this.last]);
      if (this.tip) this.lines.push([this.last, this.tip]);
    }
    this._flush();
    this.cancel();
  }

  // dropped (it was a zoom): the caller puts the picture back
  cancel() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.lines = [];
    this.cells.clear();
  }

  _flush() {
    this.raf = 0;
    const t0 = performance.now();
    for (const [a, b] of this.lines) this._line(a, b);
    this.lines = [];
    for (const cell of this.cells.values()) if (cell.box) this._show(cell);
    perfAdd('soft', performance.now() - t0);
  }

  // add(d, ox, oy, x0, y0, x1, y1) for every square the box touches: its
  // densities, its corner, the part of the box in it (from that corner)
  _over(bx0, by0, bx1, by1, add) {
    for (let cy = Math.floor(by0 / CELL); cy * CELL < by1; cy++) {
      for (let cx = Math.floor(bx0 / CELL); cx * CELL < bx1; cx++) {
        const key = `${cx},${cy}`;
        let cell = this.cells.get(key);
        if (!cell) this.cells.set(key, cell = { cx, cy, d: new Float32Array(CELL * CELL), box: null });
        const ox = cx * CELL;
        const oy = cy * CELL;
        const x0 = Math.max(0, bx0 - ox);
        const y0 = Math.max(0, by0 - oy);
        const x1 = Math.min(CELL, bx1 - ox);
        const y1 = Math.min(CELL, by1 - oy);
        add(cell.d, ox, oy, x0, y0, x1, y1);
        const b = cell.box;
        if (!b) cell.box = { x0, y0, x1, y1 };
        else {
          b.x0 = Math.min(b.x0, x0);
          b.y0 = Math.min(b.y0, y0);
          b.x1 = Math.max(b.x1, x1);
          b.y1 = Math.max(b.y1, y1);
        }
      }
    }
  }

  _line(a, b) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) return;
    const r = (a.r + b.r) / 2;
    const ux = (b.x - a.x) / len / r;
    const uy = (b.y - a.y) / len / r;
    const ir2 = 1 / (r * r);
    const l = len / r;
    const k = this.perPass;
    this._over(
      Math.floor(Math.min(a.x, b.x) - r), Math.floor(Math.min(a.y, b.y) - r),
      Math.ceil(Math.max(a.x, b.x) + r), Math.ceil(Math.max(a.y, b.y) + r),
      (d, ox, oy, x0, y0, x1, y1) => {
        for (let y = y0; y < y1; y++) {
          const dy = y + oy + 0.5 - a.y;
          let i = y * CELL + x0;
          for (let x = x0; x < x1; x++, i++) {
            const dx = x + ox + 0.5 - a.x;
            const s = dx * ux + dy * uy; // along the line (radii)
            const q = 1 - (dx * dx + dy * dy) * ir2 + s * s; // 1 - (off it)²
            if (q <= 0) continue;
            // the spot is over this pixel while its middle is within h
            const h = Math.sqrt(q);
            const lo = Math.max(-h, -s);
            const hi = Math.min(h, l - s);
            if (hi <= lo) continue;
            // the sum of (q - v²)² from lo to hi
            const l2 = lo * lo;
            const h2 = hi * hi;
            d[i] += k * (hi * (q * q - h2 * (q * (2 / 3) - h2 * 0.2)) - lo * (q * q - l2 * (q * (2 / 3) - l2 * 0.2)));
          }
        }
      },
    );
  }

  _spot(p) {
    const ir2 = 1 / (p.r * p.r);
    const k = (this.perPass * 16) / 15;
    this._over(
      Math.floor(p.x - p.r), Math.floor(p.y - p.r), Math.ceil(p.x + p.r), Math.ceil(p.y + p.r),
      (d, ox, oy, x0, y0, x1, y1) => {
        for (let y = y0; y < y1; y++) {
          const dy = y + oy + 0.5 - p.y;
          for (let x = x0; x < x1; x++) {
            const dx = x + ox + 0.5 - p.x;
            const q = 1 - (dx * dx + dy * dy) * ir2;
            if (q > 0) d[y * CELL + x] += k * q * q;
          }
        }
      },
    );
  }

  // the pixels before the stroke over a square (read once), or null
  _was(cell) {
    if (cell.was !== undefined) return cell.was;
    const from = this.under(cell.cx * CELL, cell.cy * CELL);
    cell.was = null;
    if (from?.canvas) {
      const c = document.createElement('canvas');
      c.width = c.height = CELL;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(from.canvas, -from.x, -from.y);
      cell.was = ctx.getImageData(0, 0, CELL, CELL).data;
      c.width = c.height = 0;
    }
    return cell.was;
  }

  // a square's changed part as pixels
  _show(cell) {
    const { x0, y0, x1, y1 } = cell.box;
    cell.box = null;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;
    const k = STEPS / FULL;
    const { d } = cell;
    if (!cell.any) {
      // (nothing visible in this square yet: it's left alone)
      const least = 0.5 / k;
      for (let y = y0; y < y1 && !cell.any; y++) {
        for (let i = y * CELL + x0, to = y * CELL + x1; i < to; i++) {
          if (d[i] >= least && ALPHA[Math.min(STEPS, (d[i] * k + 0.5) | 0)]) {
            cell.any = true;
            break;
          }
        }
      }
      if (!cell.any) return;
    }
    const was = this._was(cell);
    if (this.erase && !was) return;
    const img = new ImageData(w, h);
    const px = img.data;
    const [r, g, b] = this.rgb;
    let j = 0;
    for (let y = y0; y < y1; y++) {
      let i = y * CELL + x0;
      for (let x = x0; x < x1; x++, i++, j += 4) {
        const a = ALPHA[Math.min(STEPS, (d[i] * k + 0.5) | 0)];
        const n = i * 4;
        const wa = was ? was[n + 3] : 0;
        if (!wa) {
          if (a && !this.erase) {
            px[j] = r;
            px[j + 1] = g;
            px[j + 2] = b;
            px[j + 3] = a;
          }
          continue;
        }
        if (this.erase || !a) {
          px[j] = was[n];
          px[j + 1] = was[n + 1];
          px[j + 2] = was[n + 2];
          px[j + 3] = (wa * (255 - a)) / 255;
          continue;
        }
        // the paint over what was there
        const left = (wa * (255 - a)) / 255;
        const all = a + left;
        px[j] = (r * a + was[n] * left) / all;
        px[j + 1] = (g * a + was[n + 1] * left) / all;
        px[j + 2] = (b * a + was[n + 2] * left) / all;
        px[j + 3] = all;
      }
    }
    this.paint({ x: cell.cx * CELL + x0, y: cell.cy * CELL + y0, w, h }, img);
  }
}
