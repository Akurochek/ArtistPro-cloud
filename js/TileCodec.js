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
//
// A tile can also be kept as the difference from the same place in an
// earlier frame (its "base", a full tile): "ATD1", width, height, then the
// deflated planes minus the base's planes. Frames copied and changed a
// little differ in a few places only, so that's mostly zeros. The base is
// kept beside it in the project (Frame.js: tile.base), never a difference
// itself.

export const TILE_TYPE = 'application/x-artist-tile';
const MAGIC = [0x41, 0x54, 0x4c, 0x31]; // ATL1
const DELTA = [0x41, 0x54, 0x44, 0x31]; // ATD1

// a difference is kept only if this much smaller than the full tile
const DELTA_GAIN = 0.7;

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

const is = (bytes, magic) => bytes[0] === magic[0] && bytes[1] === magic[1] && bytes[2] === magic[2] && bytes[3] === magic[3];

// a tile's bytes are a difference (need their base to be read)
export const isDelta = bytes => is(bytes, DELTA);

function withHeader(magic, w, h, z) {
  const out = new Uint8Array(8 + z.length);
  out.set(magic, 0);
  out[4] = w & 255;
  out[5] = w >> 8;
  out[6] = h & 255;
  out[7] = h >> 8;
  out.set(z, 8);
  return out;
}

// the planes a full tile's bytes hold
async function planesOf(bytes, impl) {
  if (!is(bytes, MAGIC)) throw new Error('основа — не целая картинка');
  const n = (bytes[4] | (bytes[5] << 8)) * (bytes[6] | (bytes[7] << 8));
  const planes = await through(new DecompressionStream('deflate-raw'), bytes.subarray(8));
  if (planes.length !== n * 4) throw new Error('картинка повреждена');
  return planes;
}

// rgba: w × h RGBA -> { bytes, delta } — with base (a full tile's bytes,
// same size): the difference from it when that's clearly smaller
export async function encodeTile(rgba, w, h, impl = {}, base = null) {
  // (all in Rust where it's loaded — quicker, and no stream set-up per tile)
  if (impl.tileEncode) return impl.tileEncode(rgba, w, h, base && (is(base, MAGIC) ? base : null));
  const n = w * h;
  const planes = impl.packPlanes ? impl.packPlanes(rgba, n) : packPlanes(rgba, n);
  const full = withHeader(MAGIC, w, h, await through(new CompressionStream('deflate-raw'), planes));
  if (base && is(base, MAGIC) && (base[4] | (base[5] << 8)) === w && (base[6] | (base[7] << 8)) === h) {
    const b = await planesOf(base, impl);
    const d = new Uint8Array(n * 4);
    let any = 0;
    for (let i = 0; i < d.length; i++) any |= d[i] = planes[i] - b[i];
    // the very same picture as the base: just use the base
    if (!any) return { bytes: null, delta: false, same: true };
    const delta = withHeader(DELTA, w, h, await through(new CompressionStream('deflate-raw'), d));
    if (delta.length < full.length * DELTA_GAIN) return { bytes: delta, delta: true };
  }
  return { bytes: full, delta: false, same: false };
}

// the file's bytes (and, for a difference, its base's) -> { data (RGBA), w, h }
export async function decodeTile(bytes, impl = {}, base = null) {
  if (impl.tileDecode) return impl.tileDecode(bytes, base);
  const delta = is(bytes, DELTA);
  if (!delta && !is(bytes, MAGIC)) throw new Error('не тот формат картинки');
  const w = bytes[4] | (bytes[5] << 8);
  const h = bytes[6] | (bytes[7] << 8);
  const planes = await through(new DecompressionStream('deflate-raw'), bytes.subarray(8));
  const n = w * h;
  if (planes.length !== n * 4) throw new Error('картинка повреждена');
  if (delta) {
    if (!base) throw new Error('нет основы для кадра');
    const b = await planesOf(base, impl);
    for (let i = 0; i < planes.length; i++) planes[i] += b[i];
  }
  // (JavaScript here: as quick as Rust, without copying into its memory and out)
  const data = unpackPlanes(planes, n);
  return { data, w, h };
}
