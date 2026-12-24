import { Layer } from './Layer.js';
import { placeAbove } from './LayerStack.js';
import { ObjectLayer } from './ObjectLayer.js';
import { setKeepProvider, setPreviewKeepProvider, previewSizeNow, invalidateDisplay } from './Frame.js';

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
    this.playing = false;
    this.onion = false; // onion skin on: neighbours of the current frames stay decoded
    // layers' colors (Layer.tint) shown — a mode, like onion skin
    this.tintsShown = true;
    // (layer, frame) — an encoded frame finished decoding and can be shown
    this.onFrameReady = null;
    // (a kept frame keeps its fill borders too)
    // (playing from previews: no full frame needs to stay — Frame.js)
    setKeepProvider(() => (this.playing && previewSizeNow()
      ? []
      : this.layers.flatMap(l => l.keepFrames(this.playing, this.onion)).flatMap(f => (f.guide ? [f, f.guide] : [f]))));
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

  // where the longest visible layer ends — a hidden layer doesn't make the
  // animation longer
  get autoDuration() {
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
    return this.layers.reduce((max, l) => Math.max(max, l.totalDuration), this.totalDuration);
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

  // takes a layer out without letting its frames go (undo may put it back)
  detachLayer(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx === -1 || this.layers.length <= 1) return null;
    const activeId = this.activeLayer?.id;
    const [layer] = this.layers.splice(idx, 1);
    invalidateDisplay();
    if (activeId !== id) this.setActive(activeId);
    else this.activeIndex = Math.min(idx, this.layers.length - 1);
    return { layer, index: idx };
  }

  // a detached layer back at index
  insertLayer(layer, index) {
    const activeId = this.activeLayer?.id;
    this.layers.splice(Math.max(0, Math.min(this.layers.length, index)), 0, layer);
    if (activeId != null) this.setActive(activeId);
    invalidateDisplay();
  }

  setActive(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx !== -1) this.activeIndex = idx;
  }

  // puts the layer at position toIndex (0 = bottom), the active one staying active
  moveLayer(id, toIndex) {
    const from = this.layers.findIndex(l => l.id === id);
    if (from === -1) return;
    const to = Math.max(0, Math.min(this.layers.length - 1, toIndex));
    if (to === from) return;
    const activeId = this.activeLayer?.id;
    const [layer] = this.layers.splice(from, 1);
    this.layers.splice(to, 0, layer);
    if (activeId !== undefined) this.setActive(activeId);
    invalidateDisplay();
  }

  moveUp(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx === -1 || idx === this.layers.length - 1) return;
    const activeId = this.activeLayer?.id;
    [this.layers[idx], this.layers[idx + 1]] = [this.layers[idx + 1], this.layers[idx]];
    this._syncDomOrder();
    if (activeId !== undefined) this.setActive(activeId);
  }

  moveDown(id) {
    const idx = this.layers.findIndex(l => l.id === id);
    if (idx <= 0) return;
    const activeId = this.activeLayer?.id;
    [this.layers[idx], this.layers[idx - 1]] = [this.layers[idx - 1], this.layers[idx]];
    this._syncDomOrder();
    if (activeId !== undefined) this.setActive(activeId);
  }

  _syncDomOrder() {
    invalidateDisplay();
  }

  // any tick from 0 on — past every layer's end too (an empty place,
  // where drawing makes a frame); playback does its own looping
  setPlayhead(t) {
    this.playhead = Math.max(0, Math.round(t) || 0);
    for (const layer of this.layers) layer.syncToTime(this.playhead);
    // previews ahead while playing: the soonest needed first across all the
    // layers — layer by layer, with many layers the last ones' next frames
    // waited behind the first ones' far-off ones
    if (this.playing && previewSizeNow()) {
      // each one by the tick it's needed at (a fixed deadline: what was asked
      // for long ago comes before what's asked for now but needed later)
      for (const layer of this.layers) {
        if (layer.kind === 'object') continue;
        let at = this.playhead;
        for (const f of layer.keepFrames(true)) {
          if (!f.previewReady && !f.isBlank) f.loadPreview(false, at).catch(() => {});
          at += f.duration;
        }
      }
      return;
    }
    for (const layer of this.layers) layer.prefetch(this.playing, this.onion);
  }
}
