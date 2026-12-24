// Several layers become one that looks exactly like they did together — each
// with its opacity, multiply and ties (LayerStack.js: planMerge says which
// go in) — at every moment of the animation. The layers can have different
// frames and frame lengths, and moving objects can be among them: the
// merged layer gets a frame for every stretch of time in which nothing in
// them changes.
//
// Frames are put together tile by tile and encoded right away, so a long
// animation is never held decoded; the same frames together again reuse
// the same encoded tiles.

import { Frame, TILE, encodeCanvas, isTransparent, newTileCanvas, releaseCanvas } from './Frame.js';
import { isClipped, paintLayers, StackPads } from './LayerStack.js';
import { compute } from './Compute.js';
import { TILE_TYPE } from './TileCodec.js';

// the tiles an object covers at pose p
function objectTiles(layer, p) {
  const { w, h } = layer.piece;
  const cos = Math.abs(Math.cos(p.rotation)) * Math.abs(p.scale);
  const sin = Math.abs(Math.sin(p.rotation)) * Math.abs(p.scale);
  const hw = (w * cos + h * sin) / 2 + 1;
  const hh = (w * sin + h * cos) / 2 + 1;
  const at = v => Math.floor((v * layer.dpr) / TILE);
  const out = [];
  for (let ty = at(p.y - hh); ty <= at(p.y + hh); ty++) for (let tx = at(p.x - hw); tx <= at(p.x + hw); tx++) out.push([tx, ty]);
  return out;
}

// the picture of all the parts at one moment. looks: how each is laid
// (visible, opacity, blend, clip); now: for each its frame, or the tick
// of an object ({ frame } / { tick }), or null
async function paintTiles(parts, looks, now, encoding, pads) {
  const frames = now.filter(n => n?.frame).map(n => n.frame);
  for (const f of frames) f.pins++; // stay decoded while we read them
  try {
    for (const f of frames) await f.load();
    const keys = new Map(); // "tx,ty" -> [tx, ty, the parts there]
    now.forEach((n, i) => {
      if (!n) return;
      const list = n.frame ? [...n.frame.tiles.values()].map(t => [t.tx, t.ty]) : objectTiles(parts[i], parts[i].poseAt(n.tick));
      for (const [tx, ty] of list) {
        const k = `${tx},${ty}`;
        if (!keys.has(k)) keys.set(k, [tx, ty, []]);
        keys.get(k)[2].push(i);
      }
    });
    const out = [];
    for (const [k, [tx, ty, here]] of keys) {
      // one alone, as it is: the same tile (a tied one alone shows nothing)
      if (here.length === 1) {
        const i = here[0];
        if (looks[i].clip) continue;
        const t = now[i].frame?.tiles.get(k);
        if (t?.blob && !t.dirty && looks[i].opacity === 1 && t.blob.type === TILE_TYPE && encoding === 'png') {
          out.push(t.base ? { x: tx, y: ty, blob: t.blob, base: t.base } : { x: tx, y: ty, blob: t.blob });
          continue;
        }
      }
      const c = newTileCanvas();
      const draws = parts.map((layer, i) => {
        if (!here.includes(i)) return null;
        if (!now[i].frame) {
          return ctx => {
            ctx.setTransform(layer.dpr, 0, 0, layer.dpr, -tx * TILE, -ty * TILE);
            layer.drawAt(ctx, now[i].tick);
          };
        }
        const t = now[i].frame.tiles.get(k);
        if (!t?.canvas) return null;
        return ctx => {
          // (a video layer is black past the camera)
          if (layer.encoding === 'jpeg' && encoding !== 'jpeg') {
            ctx.beginPath();
            ctx.rect(-tx * TILE, -ty * TILE, layer.pixelWidth, layer.pixelHeight);
            ctx.clip();
          }
          ctx.drawImage(t.canvas, 0, 0);
        };
      });
      paintLayers(c.getContext('2d'), looks, draws, pads);
      if (!isTransparent(c)) out.push({ x: tx, y: ty, blob: await encodeCanvas(c, encoding) });
      releaseCanvas(c);
    }
    return out;
  } finally {
    for (const f of frames) f.pins--;
  }
}

// the quick way, without canvases: tiles one of the two has alone are
// taken as they are (opacity 1); where both have one, the two are laid over
// each other in Rust on the background threads. null: not possible here
// (an old one-image frame, no Rust) — then the canvases
async function mergePairFast(lower, fl, upper, fu) {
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

// works out the merged layer for a plan (planMerge); onProgress(done, total).
// Returns { start, encoding, pieces: [{ duration, tiles, guide, gap }] } —
// mergedLayer() makes the layer of it
export async function mergeLayers(layers, plan, onProgress) {
  const { parts } = plan;
  const objects = parts.filter(l => l.kind === 'object');
  await Promise.all(objects.map(l => l.ready()));

  // a new frame wherever anything in them changes
  const cuts = new Set();
  let end = 0;
  for (const l of parts) {
    end = Math.max(end, l.totalDuration);
    if (l.kind === 'object') {
      const look = t => { const p = l.poseAt(t); return `${p.x},${p.y},${p.scale},${p.rotation}`; };
      cuts.add(l.firstTick);
      for (let t = l.firstTick + 1; t < l.totalDuration; t++) if (look(t) !== look(t - 1)) cuts.add(t);
      cuts.add(l.totalDuration);
      continue;
    }
    let t = l.start;
    for (const f of l.frames) {
      cuts.add(t);
      t += f.duration;
    }
    cuts.add(t);
  }
  const starts = [...cuts].filter(t => t < end).sort((a, b) => a - b);

  // JPEG only if there's nothing but opaque video; anything else keeps
  // transparency
  const encoding = parts.every(l => l.encoding === 'jpeg' && l.blend !== 'multiply' && l.opacity === 1) ? 'jpeg' : 'png';
  // (one group: its base's opacity stays the merged layer's own)
  const looks = parts.map((l, i) => ({
    visible: true,
    blend: l.blend,
    clip: !plan.clip && isClipped(layers, layers.indexOf(l)),
    opacity: i === 0 && plan.opacity !== 1 ? 1 : l.opacity,
  }));
  const pads = new StackPads();
  const plain = looks.every(l => l.blend !== 'multiply' && !l.clip) && !objects.length && encoding === 'png' && parts.every(l => l.encoding !== 'jpeg');

  const made = new Map(); // what's shown -> promise of its tiles
  const pieceAt = (t, k) => {
    const now = parts.map(l => {
      if (l.kind === 'object') return l.inSpan(t) ? { tick: t } : null;
      const f = l.frames[l.frameIndexAtTime(t)];
      return f && !(f.isBlank && !f.guide) ? { frame: f } : null;
    });
    const key = now.map((n, i) => (!n ? '-' : n.frame ? `f${parts[i].frames.indexOf(n.frame)}` : `t${n.tick}`)).join();
    return { now, key, duration: (starts[k + 1] ?? end) - t };
  };
  const pieces = starts.map(pieceAt);
  const work = async p => {
    if (parts.length === 2 && plain) {
      const quick = await mergePairFast(looks[0], p.now[0]?.frame, looks[1], p.now[1]?.frame);
      if (quick) return quick;
    }
    const guides = p.now.map(n => (n?.frame?.guide ? { frame: n.frame.guide } : null));
    return {
      tiles: await paintTiles(parts, looks, p.now, encoding, pads),
      guide: guides.some(Boolean)
        ? await paintTiles(parts, parts.map(() => ({ visible: true, opacity: 1, blend: 'normal', clip: false })), guides, 'png', pads)
        : [],
    };
  };
  let done = 0;
  let next = 0;
  const results = new Array(pieces.length);
  const lane = async () => {
    while (next < pieces.length) {
      const k = next++;
      const p = pieces[k];
      if (!made.has(p.key)) made.set(p.key, work(p));
      results[k] = await made.get(p.key);
      onProgress?.(++done, pieces.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: plain && parts.length === 2 ? 4 : 2 }, lane));
  } finally {
    pads.release();
  }
  return {
    start: starts[0] ?? 0,
    encoding,
    pieces: pieces.map((p, k) => ({ duration: p.duration, ...results[k], gap: p.now.every(n => !n) })),
  };
}

// the frames of a merged layer
export function framesFor(layer, pieces) {
  return pieces.map(p => {
    const f = Frame.fromTiles(layer, p.duration, p.tiles);
    if (p.guide.length) {
      f.guide = Frame.fromTiles(layer, p.duration, p.guide);
      f.guide.isGuide = true;
    }
    if (p.gap) f.gap = true;
    return f;
  });
}
