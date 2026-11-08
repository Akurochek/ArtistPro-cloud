// Shrinking drawn lines without losing them (frame cards, layer
// thumbnails, playback previews): averaging a thin line with the paper
// round it makes it fade out; here each new pixel keeps most of the
// strongest line under it. Plain RGBA (not premultiplied) arrays.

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
