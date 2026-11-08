// Scaling drawn lines without the square grid showing.
//
// Up (zoomed in): Kirsch's point (NIST 2010) — a picture's edges matter more
// than its square pixels — done the way line art allows: a line's soft
// (antialiased) rim already says how far each pixel is from its edge, so
// that rim is interpolated smoothly and then made crisp again at the new
// size (as Valve's alpha-tested magnification, SIGGRAPH 2007). The edge
// runs where the line really was instead of in steps. Every pixel follows
// the same rule, so neighbouring frames stay steady (no shimmer).
//
// Down (frame cards, playback): averaging a thin line with the paper round
// it makes it fade out; here each new pixel keeps most of the strongest
// line under it.
//
// Both work on plain RGBA (not premultiplied) arrays.

// src: w × h RGBA; k: how many times bigger (> 1). -> Uint8ClampedArray
// (round(w·k) × round(h·k))
export function smoothUp(src, w, h, k) {
  src = soften(src, w, h);
  // how strong the line is around each pixel — over 5 × 5, not just the
  // 2 × 2 being blended: the faint rim beside a line must be judged
  // against the line itself (else it's rebuilt as a crisp grey shape of
  // its own — little grey triangles along the edge)
  const near = maxAround(src, w, h, 2);
  const W = Math.max(1, Math.round(w * k));
  const H = Math.max(1, Math.round(h * k));
  const out = new Uint8ClampedArray(W * H * 4);
  // how sharp the rebuilt edge is: about one new pixel wide
  const slope = k * 0.85;
  const sx = w / W;
  const sy = h / H;
  for (let Y = 0; Y < H; Y++) {
    const fy = (Y + 0.5) * sy - 0.5;
    let y0 = Math.floor(fy);
    const ty = fy - y0;
    let y1 = y0 + 1;
    if (y0 < 0) y0 = 0;
    if (y1 > h - 1) y1 = h - 1;
    if (y0 > h - 1) y0 = h - 1;
    const r0 = y0 * w;
    const r1 = y1 * w;
    for (let X = 0; X < W; X++) {
      const fx = (X + 0.5) * sx - 0.5;
      let x0 = Math.floor(fx);
      const tx = fx - x0;
      let x1 = x0 + 1;
      if (x0 < 0) x0 = 0;
      if (x1 > w - 1) x1 = w - 1;
      if (x0 > w - 1) x0 = w - 1;
      const i00 = (r0 + x0) * 4;
      const i01 = (r0 + x1) * 4;
      const i10 = (r1 + x0) * 4;
      const i11 = (r1 + x1) * 4;
      const a00 = src[i00 + 3];
      const a01 = src[i01 + 3];
      const a10 = src[i10 + 3];
      const a11 = src[i11 + 3];
      const o = (Y * W + X) * 4;
      const max4 = Math.max(a00, a01, a10, a11);
      if (max4 === 0) continue;
      const max = Math.max(near[r0 + x0], near[r0 + x1], near[r1 + x0], near[r1 + x1]);
      const w00 = (1 - tx) * (1 - ty);
      const w01 = tx * (1 - ty);
      const w10 = (1 - tx) * ty;
      const w11 = tx * ty;
      // premultiplied colour, smooth
      const p00 = a00 * w00;
      const p01 = a01 * w01;
      const p10 = a10 * w10;
      const p11 = a11 * w11;
      const A = p00 + p01 + p10 + p11;
      let alpha;
      if (a00 === a01 && a00 === a10 && a00 === a11 && a00 === max) {
        alpha = max; // inside a shape (or flat): as it is
      } else if (max < 24) {
        alpha = A; // barely anything here: left soft, not made into a shape
      } else {
        // the edge at half the local strength, rebuilt crisp; a faint line
        // stays faint but gets a clean edge too
        const n = A / max;
        let e = (n - 0.5) * slope + 0.5;
        if (e < 0) e = 0;
        else if (e > 1) e = 1;
        alpha = e * max;
      }
      if (A > 0) {
        out[o] = (src[i00] * p00 + src[i01] * p01 + src[i10] * p10 + src[i11] * p11) / A;
        out[o + 1] = (src[i00 + 1] * p00 + src[i01 + 1] * p01 + src[i10 + 1] * p10 + src[i11 + 1] * p11) / A;
        out[o + 2] = (src[i00 + 2] * p00 + src[i01 + 2] * p01 + src[i10 + 2] * p10 + src[i11 + 2] * p11) / A;
      } else {
        // (right at a corner of the line: the nearest colour)
        const j = a00 ? i00 : a01 ? i01 : a10 ? i10 : i11;
        out[o] = src[j];
        out[o + 1] = src[j + 1];
        out[o + 2] = src[j + 2];
      }
      out[o + 3] = alpha;
    }
  }
  return out;
}

// the strongest alpha within r pixels of each pixel (a square), as a
// w × h array
function maxAround(src, w, h, r) {
  const n = w * h;
  const a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = src[i * 4 + 3];
  const t = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = 0;
      const xa = Math.max(0, x - r);
      const xb = Math.min(w - 1, x + r);
      for (let xx = xa; xx <= xb; xx++) if (a[row + xx] > m) m = a[row + xx];
      t[row + x] = m;
    }
  }
  const out = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r);
    const yb = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let yy = ya; yy <= yb; yy++) if (t[yy * w + x] > m) m = t[yy * w + x];
      out[y * w + x] = m;
    }
  }
  return out;
}

// a light 3×3 blur ([1 2 1]²/16, in premultiplied colour): irons out the
// small wobble along a drawn line's edge (from the finger's stepped
// positions and the joins between the stroke's pieces) before the edge is
// rebuilt crisp — the edge stays where it was, only its waves go
function soften(src, w, h) {
  const n = w * h;
  // premultiplied, as floats
  const p = new Float32Array(n * 4);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = src[j + 3];
    if (!a) continue;
    const f = a / 255;
    p[j] = src[j] * f;
    p[j + 1] = src[j + 1] * f;
    p[j + 2] = src[j + 2] * f;
    p[j + 3] = a;
  }
  const tmp = new Float32Array(n * 4);
  // across
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const j = (y * w + x) * 4;
      const l = x > 0 ? j - 4 : j;
      const r = x < w - 1 ? j + 4 : j;
      for (let c = 0; c < 4; c++) tmp[j + c] = (p[l + c] + 2 * p[j + c] + p[r + c]) * 0.25;
    }
  }
  // down, back to plain RGBA
  const out = new Uint8ClampedArray(n * 4);
  const row = w * 4;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const j = (y * w + x) * 4;
      const u = y > 0 ? j - row : j;
      const d = y < h - 1 ? j + row : j;
      const a = (tmp[u + 3] + 2 * tmp[j + 3] + tmp[d + 3]) * 0.25;
      if (a < 0.5) continue;
      const f = 255 / a;
      out[j] = (tmp[u] + 2 * tmp[j] + tmp[d]) * 0.25 * f;
      out[j + 1] = (tmp[u + 1] + 2 * tmp[j + 1] + tmp[d + 1]) * 0.25 * f;
      out[j + 2] = (tmp[u + 2] + 2 * tmp[j + 2] + tmp[d + 2]) * 0.25 * f;
      out[j + 3] = a;
    }
  }
  return out;
}

// src: w × h RGBA; down to W × H (smaller). Each new pixel: the average,
// but at least `keep` of the strongest line under it; its colour that of
// the lines there (weighted by how strong they are). -> Uint8ClampedArray
export function keepLinesDown(src, w, h, W, H, keep = 0.8) {
  const out = new Uint8ClampedArray(W * H * 4);
  for (let Y = 0; Y < H; Y++) {
    const ya = Math.floor((Y * h) / H);
    const yb = Math.max(ya + 1, Math.floor(((Y + 1) * h) / H));
    for (let X = 0; X < W; X++) {
      const xa = Math.floor((X * w) / W);
      const xb = Math.max(xa + 1, Math.floor(((X + 1) * w) / W));
      let sum = 0;
      let max = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = ya; y < yb; y++) {
        let i = (y * w + xa) * 4;
        for (let x = xa; x < xb; x++, i += 4) {
          const a = src[i + 3];
          n++;
          if (!a) continue;
          sum += a;
          if (a > max) max = a;
          r += src[i] * a;
          g += src[i + 1] * a;
          b += src[i + 2] * a;
        }
      }
      if (!sum) continue;
      const o = (Y * W + X) * 4;
      out[o] = r / sum;
      out[o + 1] = g / sum;
      out[o + 2] = b / sum;
      out[o + 3] = Math.max(sum / n, max * keep);
    }
  }
  return out;
}

// a canvas (any size) shrunk to W × H keeping its lines -> a new canvas
export function shrinkKeepingLines(canvas, W, H, keep = 0.8) {
  const w = canvas.width;
  const h = canvas.height;
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  if (!w || !h) return out;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const px = keepLinesDown(data, w, h, W, H, keep);
  out.getContext('2d').putImageData(new ImageData(px, W, H), 0, 0);
  return out;
}
