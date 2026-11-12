// Liquify ("Пластика"): bends what's drawn under a round brush, draws
// nothing new.
// - push: the picture under the circle follows the finger
// - expand / pinch: what's under the circle grows / shrinks (held still, it
//   keeps going)
// - twirl: turns round the middle of the circle
// Strongest in the middle, fading to nothing at the edge (no step at the
// circle's border). Works on a copy of one rectangle of the frame (layer
// pixels), premultiplied — a transparent pixel's colour doesn't leak into
// the line's edge while sampling between pixels.

export const LIQUIFY_MODES = ['push', 'expand', 'pinch', 'twirl'];

// per dab while held (expand / pinch / twirl at full strength): how much
// bigger / smaller, and how far round (radians) the middle goes
const GROW = 0.045;
const TURN = 0.07;

// how far outside a dab's circle the pixels it samples can lie, × radius
// (push moves at most a quarter radius per dab, see dabSpacing)
export const MARGIN = 0.3;

// push dabs along the finger's path this far apart (layer pixels)
export function dabSpacing(r) {
  return Math.max(1, Math.min(r * 0.2, 24));
}

// rect (layer pixels, integers) covering dabs [{ x, y }] of radius r, with
// room for what they sample
export function dabsRect(dabs, r) {
  const m = Math.ceil(r * (1 + MARGIN)) + 2;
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

// rgba (ImageData data, W × H, straight alpha) bent by dabs [{ x, y, dx, dy }]
// (x, y within the rect; dx, dy: how far the finger moved — push only),
// one after another. r: radius, strength 0…1. In place; -> whether
// anything there was drawn at all (nothing: nothing to write back)
export function applyLiquify(rgba, W, H, dabs, mode, r, strength) {
  const n = W * H;
  let any = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]) {
      any = true;
      break;
    }
  }
  if (!any) return false;
  let cur = new Float32Array(n * 4);
  for (let i = 0; i < n * 4; i += 4) {
    const a = rgba[i + 3] / 255;
    cur[i] = rgba[i] * a;
    cur[i + 1] = rgba[i + 1] * a;
    cur[i + 2] = rgba[i + 2] * a;
    cur[i + 3] = rgba[i + 3];
  }
  let next = new Float32Array(cur);
  const r2 = r * r;
  for (const d of dabs) {
    const xa = Math.max(0, Math.floor(d.x - r));
    const xb = Math.min(W - 1, Math.ceil(d.x + r));
    const ya = Math.max(0, Math.floor(d.y - r));
    const yb = Math.min(H - 1, Math.ceil(d.y + r));
    const push = mode === 'push';
    const k = mode === 'expand' ? -GROW * strength : mode === 'pinch' ? GROW * strength : 0;
    const turn = mode === 'twirl' ? TURN * strength : 0;
    // (push: even a weak one has to carry the picture along — what's
    // under the finger lagging behind stops getting pushed)
    const pull = 0.7 + 0.3 * strength;
    const pdx = push ? d.dx * pull : 0;
    const pdy = push ? d.dy * pull : 0;
    for (let y = ya; y <= yb; y++) {
      const oy = y - d.y;
      for (let x = xa; x <= xb; x++) {
        const ox = x - d.x;
        const q = (ox * ox + oy * oy) / r2;
        if (q >= 1) continue;
        // 1 in the middle (flat there: a round bend, not a corner), 0 at
        // the edge, smoothly
        const t = 1 - Math.sqrt(q);
        const f = t * t * (3 - 2 * t);
        // where this pixel's new colour comes from
        let sx;
        let sy;
        if (push) {
          sx = x - pdx * f;
          sy = y - pdy * f;
        } else if (turn) {
          const a = -turn * f;
          const c = Math.cos(a);
          const s = Math.sin(a);
          sx = d.x + ox * c - oy * s;
          sy = d.y + ox * s + oy * c;
        } else {
          const s = 1 + k * f;
          sx = d.x + ox * s;
          sy = d.y + oy * s;
        }
        // between the four pixels around it (outside the rect: nothing)
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const o = (y * W + x) * 4;
        let c0 = 0;
        let c1 = 0;
        let c2 = 0;
        let c3 = 0;
        for (let j = 0; j < 4; j++) {
          const px = x0 + (j & 1);
          const py = y0 + (j >> 1);
          if (px < 0 || py < 0 || px >= W || py >= H) continue;
          const w = ((j & 1) ? fx : 1 - fx) * ((j >> 1) ? fy : 1 - fy);
          if (!w) continue;
          const p = (py * W + px) * 4;
          c0 += cur[p] * w;
          c1 += cur[p + 1] * w;
          c2 += cur[p + 2] * w;
          c3 += cur[p + 3] * w;
        }
        next[o] = c0;
        next[o + 1] = c1;
        next[o + 2] = c2;
        next[o + 3] = c3;
      }
    }
    // the next dab bends this one's result
    const done = next;
    next = cur;
    cur = done;
    if (dabs.length > 1) next.set(cur);
  }
  for (let i = 0; i < n * 4; i += 4) {
    const a = cur[i + 3];
    if (a < 0.5) {
      rgba[i] = rgba[i + 1] = rgba[i + 2] = rgba[i + 3] = 0;
      continue;
    }
    const m = 255 / a;
    rgba[i] = cur[i] * m;
    rgba[i + 1] = cur[i + 1] * m;
    rgba[i + 2] = cur[i + 2] * m;
    rgba[i + 3] = a;
  }
  return true;
}
