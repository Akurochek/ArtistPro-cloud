// "Merge down": a layer and the one under it become one layer that looks
// exactly like the two did — each with its opacity — at every moment of
// the animation. The layers can have different frames and frame lengths,
// so the merged layer gets a frame for every stretch of time in which
// neither of them changes frame.
//
// Frames are composited tile by tile and encoded right away, so a long
// animation is never held decoded; a pair of frames that comes round again
// (a short layer looping) reuses the same encoded tiles.

import { Frame, TILE, encodeCanvas, isTransparent, newTileCanvas, releaseCanvas } from './Frame.js';
import { mergeKind } from './LayerStack.js';
import { compute } from './Compute.js';
import { TILE_TYPE } from './TileCodec.js';

// the tiles of a and b laid over each other ({ x, y, blob } list).
// parts: [{ frame, opacity, clip }] bottom first; clip: { w, h } — only
// the camera rect of that part shows (a video layer is black past it).
// kind (mergeKind): how the second is laid over the first; multiply: it darkens
async function compositeTiles(parts, encoding, kind = 'over', multiply = false) {
  const keys = new Map();
  for (const { frame } of parts) {
    if (!frame) continue;
    for (const t of frame.tiles.values()) keys.set(`${t.tx},${t.ty}`, [t.tx, t.ty]);
  }
  const out = [];
  for (const [k, [tx, ty]] of keys) {
    const c = newTileCanvas();
    const ctx = c.getContext('2d');
    for (const [i, { frame, opacity, clip }] of parts.entries()) {
      const t = frame?.tiles.get(k);
      if (!t?.canvas) continue;
      let src = t.canvas;
      let cut = null;
      ctx.save();
      if (i > 0 && multiply) {
        ctx.globalCompositeOperation = 'multiply';
        if (kind === 'onBase') {
          // (multiply paints past what's there: cut to the base first)
          cut = newTileCanvas();
          const cctx = cut.getContext('2d');
          cctx.drawImage(t.canvas, 0, 0);
          cctx.globalCompositeOperation = 'destination-in';
          cctx.drawImage(c, 0, 0);
          src = cut;
        }
      } else if (i > 0 && kind === 'onBase') {
        ctx.globalCompositeOperation = 'source-atop';
      }
      ctx.globalAlpha = opacity;
      if (clip) {
        ctx.beginPath();
        ctx.rect(-tx * TILE, -ty * TILE, clip.w, clip.h);
        ctx.clip();
      }
      ctx.drawImage(src, 0, 0);
      ctx.restore();
      if (cut) releaseCanvas(cut);
    }
    if (!isTransparent(c)) out.push({ x: tx, y: ty, blob: await encodeCanvas(c, encoding) });
    releaseCanvas(c);
  }
  return out;
}

// the merged picture (and fill borders) of one lower frame + one upper frame
async function mergePair(lower, fl, upper, fu, encoding, kind) {
  const frames = [fl, fu, fl?.guide, fu?.guide].filter(Boolean);
  for (const f of frames) f.pins++; // stay decoded while we read them
  try {
    for (const f of frames) await f.load();
    const camera = { w: lower.pixelWidth, h: lower.pixelHeight };
    const clipFor = l => (l.encoding === 'jpeg' && encoding !== 'jpeg' ? camera : null);
    const tiles = await compositeTiles([
      // (its base's opacity stays the layer's own: it's the group's)
      { frame: fl, opacity: kind === 'onBase' ? 1 : lower.opacity, clip: clipFor(lower) },
      { frame: fu, opacity: upper.opacity, clip: clipFor(upper) },
    ], encoding, kind, upper.blend === 'multiply');
    const guide = await compositeTiles([
      { frame: fl?.guide, opacity: 1, clip: null },
      { frame: fu?.guide, opacity: 1, clip: null },
    ], 'png');
    return { tiles, guide };
  } finally {
    for (const f of frames) f.pins--;
  }
}

// the quick way, without canvases: tiles one of the two has alone are
// taken as they are (opacity 1); where both have one, the two are laid over
// each other in Rust on the background threads. null: not possible here
// (a video layer, an old one-image frame, no Rust) — then mergePair
async function mergePairFast(lower, fl, upper, fu) {
  if (lower.encoding === 'jpeg' || upper.encoding === 'jpeg') return null;
  for (const f of [fl, fu, fl?.guide, fu?.guide]) {
    if (!f) continue;
    if (f.legacy) return null;
    if (f.dirty) await f.encode(); // (drawn on, not encoded yet)
    for (const t of f.tiles.values()) if (!t.blob || t.blob.type !== TILE_TYPE) return null;
  }
  const merge = async (a, aOp, b, bOp) => {
    const keys = new Set();
    for (const f of [a, b]) if (f) for (const k of f.tiles.keys()) keys.add(k);
    const out = await Promise.all([...keys].map(async k => {
      const ta = a?.tiles.get(k);
      const tb = b?.tiles.get(k);
      const [x, y] = k.split(',').map(Number);
      const keep = t => (t.base ? { x, y, blob: t.blob, base: t.base } : { x, y, blob: t.blob });
      if (ta && !tb && aOp === 1) return keep(ta);
      if (tb && !ta && bOp === 1) return keep(tb);
      const buf = async bl => (bl ? bl.arrayBuffer() : null);
      const r = await compute('mergeTile', {
        low: await buf(ta?.blob), lowBase: await buf(ta?.base), lowOp: aOp,
        up: await buf(tb?.blob), upBase: await buf(tb?.base), upOp: bOp,
      });
      if (r.unsupported) throw new Error('unsupported');
      return r.bytes ? { x, y, blob: new Blob([r.bytes], { type: TILE_TYPE }) } : null;
    }));
    return out.filter(Boolean);
  };
  try {
    const tiles = await merge(fl, lower.opacity, fu, upper.opacity);
    const guide = await merge(fl?.guide, 1, fu?.guide, 1);
    return { tiles, guide };
  } catch (e) {
    if (e.message === 'unsupported') return null;
    throw e;
  }
}

// works out the merged frames for upper + the layer under it; returns
// { lower, frames, encoding } — the caller swaps them in. onProgress(done, total)
export async function mergeDown(layerManager, upper, onProgress) {
  const i = layerManager.layers.indexOf(upper);
  const lower = layerManager.layers[i - 1];
  const kind = mergeKind(layerManager.layers, upper);
  if (!lower || !kind) return null;

  // as long as the longer of the two; past its end the shorter one is empty
  const T = Math.max(lower.totalDuration, upper.totalDuration);

  // a new frame wherever either layer moves on to its next frame
  // (from 0: the merged layer starts there, whenever the two did)
  const starts = new Set([0]);
  for (const l of [lower, upper]) {
    let t = l.start;
    for (const f of l.frames) {
      starts.add(t);
      t += f.duration;
    }
    if (t < T) starts.add(t); // where it ends
  }
  const sorted = [...starts].sort((a, b) => a - b);

  // JPEG only if both were (opaque video on video); anything else keeps
  // transparency
  const encoding = lower.encoding === 'jpeg' && upper.encoding === 'jpeg' ? 'jpeg' : 'png';
  const made = new Map(); // "lower index,upper index" -> promise of merged tiles
  const pieces = sorted.map((t0, k) => {
    const t1 = k + 1 < sorted.length ? sorted[k + 1] : T;
    const li = lower.frameIndexAtTime(t0);
    const ui = upper.frameIndexAtTime(t0);
    return { duration: t1 - t0, key: `${li},${ui}`, li, ui };
  });
  // a few pairs at once (the background threads work side by side); the
  // canvas way one at a time
  let done = 0;
  const work = async p => {
    if (!made.has(p.key)) {
      const fl = lower.frames[p.li] ?? null;
      const fu = upper.frames[p.ui] ?? null;
      made.set(p.key, (async () => (kind === 'over' ? await mergePairFast(lower, fl, upper, fu) : null) ?? mergePair(lower, fl, upper, fu, encoding, kind))());
    }
    const m = await made.get(p.key);
    onProgress?.(++done, pieces.length);
    return m;
  };
  const results = new Array(pieces.length);
  let next = 0;
  const lane = async () => {
    while (next < pieces.length) {
      const k = next++;
      results[k] = await work(pieces[k]);
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
  const frames = pieces.map((p, k) => {
    const m = results[k];
    const f = Frame.fromTiles(lower, p.duration, m.tiles);
    if (m.guide.length) {
      f.guide = Frame.fromTiles(lower, p.duration, m.guide);
      f.guide.isGuide = true;
    }
    return f;
  });
  return { lower, frames, encoding, opacity: kind === 'onBase' ? lower.opacity : 1 };
}
