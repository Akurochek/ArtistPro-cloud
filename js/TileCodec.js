// The app's own picture format for drawn tiles (instead of PNG): the
// pixels split into four planes (alpha, red, green, blue), the colour
// under fully transparent pixels made the same as the last one seen (long
// runs of one value), each plane stored as the change from the byte before,
// then squeezed with DEFLATE — zip's method — built into the browser.
// Drawings are mostly empty with a few colours, so this comes out small,
// and it's quick both ways (the plane work in Rust — wasmCore.js — where it
// loads, else the same here).
//
// Bytes: "ATL1", width and height (2 bytes each, little end first), then
// the deflated planes.

export const TILE_TYPE = 'application/x-artist-tile';
const MAGIC = [0x41, 0x54, 0x4c, 0x31]; // ATL1

export function packPlanes(src, n) {
  const out = new Uint8Array(n * 4);
  let pr = 0, pg = 0, pb = 0, la = 0, lr = 0, lg = 0, lb = 0;
  for (let i = 0; i < n; i++) {
    const j = i * 4;
    const a = src[j + 3];
    if (a) {
      pr = src[j];
      pg = src[j + 1];
      pb = src[j + 2];
    }
    out[i] = a - la;
    out[n + i] = pr - lr;
    out[2 * n + i] = pg - lg;
    out[3 * n + i] = pb - lb;
    la = a;
    lr = pr;
    lg = pg;
    lb = pb;
  }
  return out;
}

export function unpackPlanes(src, n) {
  const out = new Uint8ClampedArray(n * 4);
  let a = 0, r = 0, g = 0, b = 0;
  for (let i = 0; i < n; i++) {
    a = (a + src[i]) & 255;
    r = (r + src[n + i]) & 255;
    g = (g + src[2 * n + i]) & 255;
    b = (b + src[3 * n + i]) & 255;
    if (!a) continue;
    const j = i * 4;
    out[j] = r;
    out[j + 1] = g;
    out[j + 2] = b;
    out[j + 3] = a;
  }
  return out;
}

async function through(stream, bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(s).arrayBuffer());
}

export function canCompress() {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
}

// rgba: w × h RGBA -> the file's bytes
export async function encodeTile(rgba, w, h, impl = {}) {
  const n = w * h;
  const planes = impl.packPlanes ? impl.packPlanes(rgba, n) : packPlanes(rgba, n);
  const z = await through(new CompressionStream('deflate-raw'), planes);
  const out = new Uint8Array(8 + z.length);
  out.set(MAGIC, 0);
  out[4] = w & 255;
  out[5] = w >> 8;
  out[6] = h & 255;
  out[7] = h >> 8;
  out.set(z, 8);
  return out;
}

// the file's bytes -> { data (RGBA), w, h }
export async function decodeTile(bytes, impl = {}) {
  if (bytes[0] !== MAGIC[0] || bytes[1] !== MAGIC[1] || bytes[2] !== MAGIC[2] || bytes[3] !== MAGIC[3]) {
    throw new Error('не тот формат картинки');
  }
  const w = bytes[4] | (bytes[5] << 8);
  const h = bytes[6] | (bytes[7] << 8);
  const planes = await through(new DecompressionStream('deflate-raw'), bytes.subarray(8));
  const n = w * h;
  if (planes.length !== n * 4) throw new Error('картинка повреждена');
  const data = impl.unpackPlanes ? impl.unpackPlanes(planes, n) : unpackPlanes(planes, n);
  return { data, w, h };
}
