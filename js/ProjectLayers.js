// A project's layers to and from what Storage.js keeps (serializeLayers /
// restoreLayers), and its thumbnail. Apart from Storage so the home screen,
// which only lists and opens projects, doesn't need the frames code.

import { paintLayers, StackPads } from './LayerStack.js';
import { Frame, readFrameImage, drawFrameImage, extentFromRect, rectFromExtent, encodeCanvas, TILE } from './Frame.js';

// only frames whose pixels changed since the last save get re-encoded
// (Frame.encode() returns the existing blob otherwise); blank frames are
// stored without pixels. A frame is either tiles ({ x, y, blob }: tile
// coordinates, TILE layer pixels each, relative to the camera) or — an
// untouched imported video frame / older project — one image: blob + rect,
// the area it covers as fractions of the camera.
export function serializeLayers(layerManager) {
  return Promise.all(layerManager.layers.map(async layer => {
    // an object layer: its picture and key poses (see ObjectLayer)
    if (layer.kind === 'object') {
      // drawn on since it was last encoded
      if (layer.piece.dirty) {
        layer.piece.blob = await encodeCanvas(layer.piece.canvas, 'png');
        layer.piece.dirty = false;
      }
      const { blob, w, h } = layer.piece;
      return {
        kind: 'object', name: layer.name, opacity: layer.opacity, visible: layer.visible, tint: layer.tint ?? null, clip: layer.clip || undefined, blend: layer.blend === 'multiply' ? 'multiply' : undefined,
        encoding: 'png', frames: [], object: { piece: { blob, w, h }, keys: layer.keys.map(k => ({ ...k })) },
      };
    }
    // movements (frame.motion, see main.js) whose first frame is still there
    const motions = [];
    const motionIndex = new Map();
    for (const f of layer.frames) {
      const m = f.motion;
      if (!m || motionIndex.has(m) || (!m.withStart && !layer.frames.includes(m.base))) continue;
      motionIndex.set(m, motions.length);
      motions.push(serializeMotion(layer, m));
    }
    // frames encoded in order: a tile can then be kept as the difference
    // from the same place in the frame before (Frame._baseFor) — that one
    // must be encoded first
    for (const frame of layer.frames) if (frame.dirty) await frame.encode();
    // unchanged frames since the last save: the very same record (Storage.js
    // then knows its part of the project is already stored) — found in one
    // quick pass; only the changed ones are worked out (a long animation
    // has tens of thousands of frames, a save after a stroke changes one)
    const frames = new Array(layer.frames.length);
    const changed = [];
    layer.frames.forEach((frame, i) => {
      const c = frame._saved;
      const m = frame.motion && motionIndex.has(frame.motion) ? `${motionIndex.get(frame.motion)}:${frame.version !== frame.motionVersion}` : '';
      // (nothing about it changed since it was saved: most of them)
      const g = frame.guide ? frame.guide.version : -1;
      const gap = frame.gap && frame.isBlank;
      if (c && !c.opened && c.v === frame.version && c.gv === g && c.d === frame.duration && c.m === m && c.gap === gap && !frame.dirty && !frame.guide?.dirty) {
        frames[i] = c.rec;
        return;
      }
      const sig = { v: frame.version, gv: g, d: frame.duration, m, gap };
      // (just opened: the record it was made from, while it's unchanged)
      if (c?.opened && c.v === sig.v && c.gv === g && c.d === sig.d && !frame.dirty && !frame.guide?.dirty) {
        frame._saved = { ...sig, rec: c.rec };
        frames[i] = c.rec;
      } else changed.push([frame, i, sig]);
    });
    await Promise.all(changed.map(async ([frame, i, sig]) => {
      const rec = await recordOf(frame);
      if (!frame.dirty && !frame.guide?.dirty) frame._saved = { ...sig, rec };
      frames[i] = rec;
    }));
    async function recordOf(frame) {
      const s = await frame.serialize();
      // guide: the frame's fill borders (tiles), if it has any
      const guide = s.guide?.length ? s.guide : undefined;
      // motion: which of the layer's movements made it; motionEdited: drawn on since
      const motion = motionIndex.has(frame.motion)
        ? { motion: motionIndex.get(frame.motion), motionEdited: frame.version !== frame.motionVersion }
        : {};
      // gap: an empty stretch between frames (frames keep their place in time)
      if (frame.gap && frame.isBlank) return { duration: frame.duration, tiles: [], tileSize: TILE, gap: true };
      if (s.tiles) return { duration: frame.duration, tiles: s.tiles, tileSize: TILE, guide, ...motion };
      return { duration: frame.duration, blob: s.blob, rect: rectFromExtent(layer, s.extent), guide, ...motion };
    }
    // pixels: the scale the tiles are drawn at — so a later version that
    // draws at another one can convert them (ProjectFormat.fitLayerPixels)
    return {
      name: layer.name, opacity: layer.opacity, visible: layer.visible, tint: layer.tint ?? null, clip: layer.clip || undefined, blend: layer.blend === 'multiply' ? 'multiply' : undefined, encoding: layer.encoding,
      pixels: { dpr: layer.dpr, tileSize: TILE }, frames, motions: motions.length ? motions : undefined, start: layer.start || undefined,
    };
  }));
}

// a movement as stored: base — the index of the frame it starts on
function serializeMotion(layer, m) {
  const { blob, x, y, w, h } = m.piece;
  return {
    base: m.base ? layer.frames.indexOf(m.base) : -1,
    withStart: Boolean(m.withStart),
    piece: { blob, x, y, w, h },
    template: [...m.template.values()].map(t => (t.base ? { x: t.tx, y: t.ty, blob: t.blob, base: t.base } : { x: t.tx, y: t.ty, blob: t.blob })),
    end: m.end,
    easing: m.easing,
    count: m.count,
    bend: m.bend,
    waypoints: m.waypoints,
    path: m.path,
  };
}

function restoreMotion(frames, saved) {
  return {
    base: saved.base >= 0 ? frames[saved.base] : null,
    withStart: Boolean(saved.withStart),
    piece: { ...saved.piece, canvas: null },
    template: new Map(saved.template.map(t => [`${t.x},${t.y}`, { tx: t.x, ty: t.y, blob: t.blob, base: t.base ?? null }])),
    end: saved.end,
    easing: saved.easing,
    count: saved.count,
    bend: saved.bend ?? null,
    waypoints: saved.waypoints ?? null,
    path: saved.path ?? null,
  };
}

// frames stay encoded — only the ones on screen get decoded (on demand, by
// Layer), so opening a long animation costs neither time nor memory
export function restoreLayers(layerManager, savedLayers) {
  for (const saved of savedLayers) {
    if (saved.kind === 'object') {
      const o = saved.object;
      const layer = layerManager.addObjectLayer(saved.name, { piece: { canvas: null, blob: o.piece.blob, w: o.piece.w, h: o.piece.h }, keys: o.keys });
      layer.opacity = saved.opacity;
      layer.visible = saved.visible;
      layer.tint = saved.tint ?? null;
      layer.clip = Boolean(saved.clip);
      layer.blend = saved.blend === 'multiply' ? 'multiply' : 'normal';
      layer.ready().catch(() => {});
      continue;
    }
    const layer = layerManager.addLayer(saved.name, { encoding: saved.encoding || 'png' });
    layer.opacity = saved.opacity;
    layer.visible = saved.visible;
    layer.tint = saved.tint ?? null;
    layer.clip = Boolean(saved.clip);
    layer.blend = saved.blend === 'multiply' ? 'multiply' : 'normal';
    layer.start = saved.start ?? 0;
    layer.replaceFrames(saved.frames.map(f => {
      const duration = Math.max(1, Math.round(f.duration ?? 1));
      const frame = f.tiles
        ? Frame.fromTiles(layer, duration, f.tiles)
        : new Frame(layer, duration, f.blob ?? null, extentFromRect(layer, f.rect));
      if (f.guide?.length) {
        frame.guide = Frame.fromTiles(layer, duration, f.guide);
        frame.guide.isGuide = true;
      }
      if (f.gap) frame.gap = true;
      // what it was opened from: saved again as is while it's unchanged
      frame._saved = { opened: true, rec: f, v: frame.version, gv: frame.guide ? frame.guide.version : -1, d: frame.duration };
      return frame;
    }));
    const motions = (saved.motions ?? []).map(m => restoreMotion(layer.frames, m));
    saved.frames.forEach((f, i) => {
      const m = motions[f.motion];
      if (!m || (!m.withStart && !m.base)) return;
      layer.frames[i].motion = m;
      // drawn on after it was made: never equal to its version
      layer.frames[i].motionVersion = f.motionEdited ? -1 : layer.frames[i].version;
    });
    layer.applyVisualState();
  }
}

export async function makeThumbnail(layerManager, docWidth, docHeight, maxSize = 300) {
  const scale = Math.min(maxSize / docWidth, maxSize / docHeight, 1);
  const w = Math.max(1, Math.round(docWidth * scale));
  const h = Math.max(1, Math.round(docHeight * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  layerManager.drawBackgroundOnto(ctx, w, h);
  const sources = [];
  const draws = [];
  for (const layer of layerManager.layers) {
    let draw = null;
    if (!layer.visible || layer.ended) {
      // (past its last frame: nothing there)
    } else if (layer.kind === 'object') {
      await layer.ready().catch(() => {});
      draw = to => {
        to.scale(w / docWidth, h / docHeight);
        layer.drawAt(to, layer.time);
      };
    } else {
      const src = await readFrameImage(layer.currentFrame, { width: w, height: h }).catch(() => null);
      if (src) {
        sources.push(src);
        draw = to => drawFrameImage(to, src, w, h);
      }
    }
    draws.push(draw);
  }
  const pads = new StackPads();
  paintLayers(ctx, layerManager.layers, draws, pads);
  pads.release();
  for (const src of sources) src.release();
  ctx.globalAlpha = 1;
  return new Promise(resolve => c.toBlob(blob => resolve(blob), 'image/png'));
}
