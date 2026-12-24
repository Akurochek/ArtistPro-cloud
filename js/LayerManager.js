import { Layer } from './Layer.js';
import { placeAbove, isClipped } from './LayerStack.js';
import { soundTicks } from './Sound.js';
import { ObjectLayer } from './ObjectLayer.js';
import { setKeepProvider, setPreviewKeepProvider, setPlayTick, previewSizeNow, invalidateDisplay } from './Frame.js';

// mirrors CSS background-size:cover — scales img to fill dw x dh, cropping
// whichever axis overflows, centered. Keeps the offscreen export/thumbnail
// compositing visually consistent with what background-image:cover shows
// in the live editor.
export function drawImageCover(ctx, img, dw, dh) {
  const iw = img.width, ih = img.height;
  if (!iw || !ih) return;
  const scale = Math.max(dw / iw, dh / ih);
  const sw = dw / scale, sh = dh / scale;
  const sx = (iw - sw) / 2, sy = (ih - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
}

export class LayerManager {
  constructor(containerEl) {
    this.container = containerEl;
    this.layers = [];
    this.activeIndex = -1;
    this.playhead = 0; // global time position, in ticks
    // where the animation ends (ticks), set by the end marker on the
    // timeline; null: where the longest visible layer ends
    this.endTime = null;
    // where the animation starts, in ticks (null: at 0) — frames before it
    // don't play or export
    this.startTime = null;
    this.backgroundColor = '#ffffff';
    this.backgroundMode = 'color'; // 'color' | 'image'
    this.backgroundImageBlob = null;
    this.backgroundImageBitmap = null;
    // sounds under the frames: clips (Sound.js), a new list on every change
    this.sounds = [];
    this.playing = false;
    // onion skin: null (off) or { side: 'before' | 'after' | 'both', count }
    this.onion = null;
    // layers' colors (Layer.tint) shown — a mode, like onion skin
    this.tintsShown = true;
    // (layer, frame) — an encoded frame finished decoding and can be shown
    this.onFrameReady = null;
    // (a kept frame keeps its fill borders too)
    // (playing from previews: no full frame needs to stay — Frame.js)
    setKeepProvider(() => (this.playing && previewSizeNow()
      ? []
      : [...this.layers.flatMap(l => l.keepFrames(this.playing)), ...this.onionFrames()].flatMap(f => (f.guide ? [f, f.guide] : [f]))));
    setPreviewKeepProvider(() => this.layers.flatMap(l => l.keepFrames(true)));
  }

  // the background isn't a real layer (doesn't show in the layers panel,
  // can't be hidden/reordered/deleted) — just always-present color or image
  // painted behind the whole stack, inside the camera (Display draws it on
  // screen; drawBackgroundOnto() for export / thumbnails).
  setBackgroundColor(color) {
    this.backgroundMode = 'color';
    this.backgroundColor = color;
    this.backgroundImageBlob = null;
    this.backgroundImageBitmap = null;
    invalidateDisplay();
  }

  async setBackgroundImage(blob) {
    const bitmap = await createImageBitmap(blob);
    this.backgroundMode = 'image';
    this.backgroundImageBlob = blob;
    this.backgroundImageBitmap = bitmap;
    invalidateDisplay();
  }

  drawBackgroundOnto(ctx, width, height) {
    if (this.backgroundMode === 'image' && this.backgroundImageBitmap) {
      drawImageCover(ctx, this.backgroundImageBitmap, width, height);
    } else {
      ctx.fillStyle = this.backgroundColor || '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
  }

  get width() {
    return this.container.clientWidth;
  }

  get height() {
    return this.container.clientHeight;
  }

  // the color a layer shows in right now (null: its own colors)
  tintOf(layer) {
    return this.tintsShown ? layer.tint : null;
  }

  get activeLayer() {
    return this.layers[this.activeIndex] ?? null;
  }

  // where the longest visible layer or the last sound ends — a hidden layer
  // doesn't make the animation longer
  get autoDuration() {
    return Math.max(this.drawnDuration, soundTicks(this.sounds));
  }

  // where the drawings end
  get drawnDuration() {
    const shown = this.layers.filter(l => l.visible);
    return (shown.length ? shown : this.layers).reduce((max, l) => Math.max(max, l.totalDuration), 1);
  }

  // how long the animation is: what plays (and loops) and what's exported
  get totalDuration() {
    return this.endTime ?? this.autoDuration;
  }

  // the first tick that plays / exports (always before the end)
  get firstTick() {
    return Math.max(0, Math.min(this.startTime ?? 0, this.totalDuration - 1));
  }

  // what the timeline spans: the animation, and any frames past its end
  get timelineLength() {
    return this.layers.reduce((max, l) => Math.max(max, l.totalDuration), Math.max(this.totalDuration, soundTicks(this.sounds)));
  }

  getLayer(id) {
    return this.layers.find(l => l.id === id) ?? null;
  }

  // atBottom: insert under every existing layer (imported video, meant to
  // be traced over) instead of on top; above: right over that layer
  addLayer(name, { encoding = 'png', atBottom = false, above = null } = {}) {
    const layer = new Layer(this.width, this.height, name, { encoding });
    layer.onFrameReady = (l, frame) => this.onFrameReady?.(l, frame);
    layer.syncToTime(this.playhead);
    const aboveIndex = above ? this.layers.indexOf(above) : -1;
    if (atBottom) {
      this.layers.unshift(layer);
      this.activeIndex = 0;
    } else if (aboveIndex !== -1) {
      const at = placeAbove(this.layers, aboveIndex);
      this.layers.splice(at, 0, layer);
      this.activeIndex = at;
    } else {
      this.layers.push(layer);
      this.activeIndex = this.layers.length - 1;
    }
    invalidateDisplay();
    return layer;
  }

  // a moving object (ObjectLayer): { piece, keys }, right over `above`
  addObjectLayer(name, data, { above = null } = {}) {
    const layer = new ObjectLayer(this.width, this.height, name, data);
    layer.syncToTime(this.playhead);
    const aboveIndex = above ? this.layers.indexOf(above) : -1;
    if (aboveIndex !== -1) {
      const at = placeAbove(this.layers, aboveIndex);
      this.layers.splice(at, 0, layer);
      this.activeIndex = at;
    } else {
      this.layers.push(layer);
      this.activeIndex = this.layers.length - 1;
    }
    invalidateDisplay();
    return layer;
  }

  removeLayer(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx === -1 || this.layers.length <= 1) return;
    const activeId = this.activeLayer?.id;
    const [layer] = this.layers.splice(idx, 1);
    layer.release();
    invalidateDisplay();
    // keep the same layer active (its index shifts if one below it went);
    // if the active one itself was deleted, the one that took its place
    if (activeId !== id) this.setActive(activeId);
    else this.activeIndex = Math.min(idx, this.layers.length - 1);
  }

  // layers taken out, their frames kept (undo may bring them back: the
  // project's snapshot has them). At least one always stays
  takeOut(gone) {
    const left = this.layers.filter(l => !gone.has(l));
    if (!left.length || left.length === this.layers.length) return false;
    const active = this.activeLayer;
    const at = this.layers.indexOf(active);
    this._setOrder(left);
    // the active one gone: the nearest one under it
    if (gone.has(active)) this.activeIndex = Math.max(0, Math.min(left.length - 1, at - 1));
    return true;
  }

  // layer (already in the list) goes where `at` is, instead of `parts` (at
  // among them): hidden layers tied to that one are then tied to it
  putInPlace(layer, parts, at) {
    this._setOrder(this.layers.flatMap(l => (l === at ? [layer] : l === layer || parts.includes(l) ? [] : [l])));
  }

  // the same layers in another order (or fewer / more of them)
  _setOrder(order) {
    const active = this.activeLayer;
    this.layers.splice(0, this.layers.length, ...order);
    // the bottom one has nothing to be tied to
    if (this.layers[0]) this.layers[0].clip = false;
    if (active) this.setActive(active.id);
    invalidateDisplay();
  }

  // where a block of layers may go among the others (rest): not between a
  // layer and those tied to it, unless it's tied itself
  slotFor(rest, block, to) {
    let at = Math.max(0, Math.min(rest.length, to));
    if (!block[0]?.clip) while (at > 0 && at < rest.length && isClipped(rest, at)) at++;
    return at;
  }

  // layers (bottom first) moved together to place `to` among the others
  moveLayers(block, to) {
    const rest = this.layers.filter(l => !block.includes(l));
    const at = this.slotFor(rest, block, to);
    const order = [...rest.slice(0, at), ...block, ...rest.slice(at)];
    if (order.every((l, i) => l === this.layers[i])) return false;
    this._setOrder(order);
    return true;
  }

  // copies of layers, together right over the topmost of them
  copyLayers(list) {
    const src = this.layers.filter(l => list.includes(l));
    const copies = src.map(l => {
      const name = `${l.name} копия`;
      let c;
      if (l.kind === 'object') {
        const p = l.piece;
        let canvas = null;
        if (p.dirty || !p.blob) {
          canvas = document.createElement('canvas');
          canvas.width = p.canvas.width;
          canvas.height = p.canvas.height;
          canvas.getContext('2d').drawImage(p.canvas, 0, 0);
        }
        c = new ObjectLayer(this.width, this.height, name, { piece: { canvas, blob: p.blob, w: p.w, h: p.h, dirty: Boolean(canvas) }, keys: l.keys });
        c.ready().catch(() => {});
      } else {
        c = new Layer(this.width, this.height, name, { encoding: l.encoding });
        c.onFrameReady = (layer, frame) => this.onFrameReady?.(layer, frame);
        c.replaceFrames(l.frames.map(f => {
          const g = f.copy(f.duration, c);
          if (f.gap) g.gap = true;
          return g;
        }));
        c.start = l.start;
      }
      Object.assign(c, { visible: l.visible, opacity: l.opacity, tint: l.tint, clip: l.clip, blend: l.blend });
      c.syncToTime(this.playhead);
      return c;
    });
    const top = this.layers.indexOf(src[src.length - 1]);
    const at = this.slotFor(this.layers, copies, top + 1);
    this._setOrder([...this.layers.slice(0, at), ...copies, ...this.layers.slice(at)]);
    this.setActive(copies[copies.length - 1].id);
    return copies;
  }

  setActive(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx === -1 || idx === this.activeIndex) return;
    this.activeIndex = idx;
    // (onion skin is the active layer's; an object's faint look too)
    this.prefetchOnion();
    invalidateDisplay();
  }

  // what onion skin shows now, of the active layer: { before, after }, the
  // nearest first — or null
  onionNow() {
    const layer = this.activeLayer;
    if (!this.onion || this.playing || !layer?.visible) return null;
    const { side, count } = this.onion;
    const n = layer.neighbours(this.playhead, count);
    return { before: side === 'after' ? [] : n.before, after: side === 'before' ? [] : n.after };
  }

  // its frames: they stay decoded
  onionFrames() {
    const n = this.onionNow();
    return n ? [...n.before, ...n.after].map(g => g.frame).filter(Boolean) : [];
  }

  prefetchOnion() {
    const layer = this.activeLayer;
    for (const f of this.onionFrames()) {
      if (!f.resident) f.load().then(() => this.onFrameReady?.(layer, f), () => {});
    }
  }

  // any tick from 0 on — past every layer's end too (an empty place,
  // where drawing makes a frame); playback does its own looping
  setPlayhead(t) {
    this.playhead = Math.max(0, Math.round(t) || 0);
    setPlayTick(this.playing ? this.playhead : null);
    for (const layer of this.layers) layer.syncToTime(this.playhead);
    // previews ahead while playing: the soonest needed first across all the
    // layers — layer by layer, with many layers the last ones' next frames
    // waited behind the first ones' far-off ones
    if (this.playing) {
      const small = previewSizeNow() > 0;
      // each one by the tick it's needed at (a fixed deadline: what was asked
      // for long ago comes before what's asked for now but needed later)
      for (const layer of this.layers) {
        if (layer.kind === 'object') continue;
        let at = this.playhead;
        for (const f of layer.keepFrames(true)) {
          if (small) {
            if (!f.previewReady && !f.isBlank) f.loadPreview(false, at).catch(() => {});
          } else if (!f.resident && !f.isBlank) f.load(false, at).then(() => layer.onFrameReady?.(layer, f), () => {});
          at += f.duration;
        }
      }
      return;
    }
    for (const layer of this.layers) layer.prefetch(false);
    this.prefetchOnion();
  }
}
