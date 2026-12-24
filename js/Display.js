// The editor's picture: one canvas the size of the canvas area, redrawn
// (at most once per animation frame, when something changed) from the
// layers' tiles under the current view.
//
// Nothing document-sized lives in the page: on iOS, Safari backs big
// canvases inside a zoomed element with memory proportional to their size
// on screen, and with an unbounded drawing area that ran the phone out of
// memory while zooming. Here the cost is the screen, whatever the zoom.

import { TILE, setInvalidate, previewSizeNow } from './Frame.js';
import { perfAdd } from './DebugLog.js';
import { drawImageCover } from './LayerManager.js';
import { paintLayers, StackPads } from './LayerStack.js';

// the joined tiles' picture, at most (pixels; 4 bytes each)
const JOINED_MAX = 4e6;
const OUTSIDE_VEIL = 'rgba(20, 20, 20, 0.45)';
// onion skin: what was before in blue, what comes after in red — each drawn
// as a flat tint of its shapes, so it reads as a guide, not as artwork; the
// further away, the fainter
const ONION_COLOR = { before: '#2563eb', after: '#e11d48' };
const ONION_ALPHA = [0.42, 0.26, 0.16];

export class Display {
  // view: ViewTransform;
  // getGuides(): fill borders shown
  constructor({ wrap, layerManager, view, docWidth, docHeight, getGuides }) {
    this.wrap = wrap;
    this.layerManager = layerManager;
    this.view = view;
    this.docWidth = docWidth;
    this.docHeight = docHeight;
    this.getGuides = getGuides;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'display-canvas';
    wrap.insertBefore(this.canvas, wrap.firstChild);
    this.ctx = this.canvas.getContext('2d');
    // a translucent layer is drawn here first, then blended at its opacity
    this.scratch = document.createElement('canvas');
    this.sctx = this.scratch.getContext('2d');
    // a frame's visible tiles put together (_drawTiles)
    this.joined = document.createElement('canvas');
    this.joined.width = this.joined.height = 1;
    this.jctx = this.joined.getContext('2d');

    this.pads = new StackPads(); // layers tied together (LayerStack.js)

    this.pixelRatio = 1;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this._raf = 0;
    setInvalidate(() => this.invalidate());
    this.resize();
  }

  resize() {
    const w = this.wrap.clientWidth;
    const h = this.wrap.clientHeight;
    const pr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === this.cssWidth && h === this.cssHeight && pr === this.pixelRatio) return false;
    this.cssWidth = w;
    this.cssHeight = h;
    this.pixelRatio = pr;
    this.canvas.width = Math.max(1, Math.round(w * pr));
    this.canvas.height = Math.max(1, Math.round(h * pr));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.scratch.width = this.canvas.width;
    this.scratch.height = this.canvas.height;
    this.renderNow();
    return true;
  }

  invalidate() {
    if (!this._raf) this._raf = requestAnimationFrame(() => this.renderNow());
  }

  // ctx draws in document units under the current view (same mapping as
  // ViewTransform.documentToScreen, relative to this canvas)
  applyDocTransform(ctx) {
    const v = this.view;
    const pr = this.pixelRatio;
    ctx.setTransform(pr, 0, 0, pr, 0, 0);
    ctx.translate(this.cssWidth / 2, this.cssHeight / 2);
    if (v.mirrored) ctx.scale(-1, 1);
    ctx.translate(v.panX, v.panY);
    ctx.rotate(v.rotation);
    ctx.scale(v.scale, v.scale);
    ctx.translate(-this.docWidth / 2, -this.docHeight / 2);
  }

  // the document-space box the screen shows
  visibleDocRect() {
    const v = this.view;
    const cos = Math.cos(-v.rotation);
    const sin = Math.sin(-v.rotation);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [sx, sy] of [[0, 0], [this.cssWidth, 0], [0, this.cssHeight], [this.cssWidth, this.cssHeight]]) {
      const vx = (sx - this.cssWidth / 2) * v.spin - v.panX;
      const vy = sy - this.cssHeight / 2 - v.panY;
      const x = (vx * cos - vy * sin) / v.scale + this.docWidth / 2;
      const y = (vx * sin + vy * cos) / v.scale + this.docHeight / 2;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return { x0, y0, x1, y1 };
  }

  // Tiles, as one picture. Drawn scaled one by one their edges never quite
  // meet: a hairline of paper between two, or (overlapped to hide it) a
  // small step in every line that crosses. So the part on screen is first
  // put together pixel for pixel, and that is drawn scaled, once.
  // tiles: [{ tx, ty, canvas }], all of one size
  _drawTiles(ctx, tiles, dpr, vis) {
    if (!tiles.length) return;
    const size = TILE / dpr;
    if (tiles.length === 1) {
      const t = tiles[0];
      ctx.drawImage(t.canvas, t.tx * size, t.ty * size, size, size);
      return;
    }
    let tx0 = Infinity, ty0 = Infinity, tx1 = -Infinity, ty1 = -Infinity;
    for (const t of tiles) {
      tx0 = Math.min(tx0, t.tx); ty0 = Math.min(ty0, t.ty);
      tx1 = Math.max(tx1, t.tx + 1); ty1 = Math.max(ty1, t.ty + 1);
    }
    // n: a tile's pixels in the joined picture — halved (still whole
    // pixels) while a far zoomed-out view would need too big a one
    let n = tiles[0].canvas.width;
    let x0, y0, w, h;
    for (;;) {
      const k = n / size;
      // (a few pixels past the screen, so its edge isn't seen)
      x0 = Math.max(tx0 * n, Math.floor(vis.x0 * k) - 3);
      y0 = Math.max(ty0 * n, Math.floor(vis.y0 * k) - 3);
      w = Math.min(tx1 * n, Math.ceil(vis.x1 * k) + 3) - x0;
      h = Math.min(ty1 * n, Math.ceil(vis.y1 * k) + 3) - y0;
      if (w <= 0 || h <= 0) return;
      if (w * h <= JOINED_MAX || n <= 8) break;
      n /= 2;
    }
    const j = this.joined;
    if (j.width < w || j.height < h) {
      j.width = Math.max(j.width, w);
      j.height = Math.max(j.height, h);
    }
    const g = this.jctx;
    g.clearRect(0, 0, w, h);
    for (const t of tiles) g.drawImage(t.canvas, t.tx * n - x0, t.ty * n - y0, n, n);
    const u = size / n;
    ctx.drawImage(j, 0, 0, w, h, x0 * u, y0 * u, w * u, h * u);
  }

  // those of the tiles inside the visible box (document units vis)
  _visibleTiles(tiles, dpr, vis) {
    const t0x = Math.floor((vis.x0 * dpr) / TILE);
    const t0y = Math.floor((vis.y0 * dpr) / TILE);
    const t1x = Math.floor((vis.x1 * dpr) / TILE);
    const t1y = Math.floor((vis.y1 * dpr) / TILE);
    const out = [];
    for (const t of tiles) {
      if (t.canvas?.width && t.tx >= t0x && t.tx <= t1x && t.ty >= t0y && t.ty <= t1y) out.push(t);
    }
    return out;
  }

  _drawFrame(ctx, layer, frame, vis) {
    this._drawTiles(ctx, this._visibleTiles(frame.tiles.values(), layer.dpr, vis), layer.dpr, vis);
  }

  // a frame's previews (playing) — each a whole tile, smaller
  _drawPreview(ctx, layer, frame, vis) {
    this._drawTiles(ctx, this._visibleTiles(frame.preview.tiles, layer.dpr, vis), layer.dpr, vis);
  }

  // playing from previews: the current frame's, else the last one ready
  // (late by a tick rather than blank); nothing past the layer's end or on
  // an empty frame (a gap) — that's meant to be empty, not the last picture
  _drawLayerPreview(ctx, layer, vis, alpha, tint) {
    const f = layer.currentFrame;
    if (layer.ended || !f || f.isBlank) {
      layer.previewShown = null;
      return;
    }
    if (f?.previewReady) {
      layer.previewShown = f;
      f.markPreviewShown();
    }
    const shown = layer.previewShown?.previewReady ? layer.previewShown : null;
    if (!shown) {
      // no preview yet at all: the full frame, if it's still decoded
      if (layer.shownFrame?.resident) this._drawLayer(ctx, layer, layer.shownFrame, vis, alpha, tint);
      return;
    }
    this._paint(ctx, alpha, tint, layer.encoding === 'jpeg', c => this._drawPreview(c, layer, shown, vis));
  }

  // tint: draw the frame's shapes in this one color (onion skin)
  _drawLayer(ctx, layer, frame, vis, alpha, tint = null) {
    if (!frame?.resident) return;
    // a video layer is JPEG: no transparency, black past the camera
    this._paint(ctx, alpha, tint, layer.encoding === 'jpeg', c => this._drawFrame(c, layer, frame, vis));
  }

  // an object layer at its tick — outside its span only while it's the
  // selected layer, faintly (so it can still be picked up and moved)
  _drawObject(ctx, layer, alpha, tint) {
    if (layer.ended) alpha *= 0.3;
    this._paint(ctx, alpha, tint, false, c => layer.drawAt(c, layer.time));
  }

  // draw(c) draws in document units; alpha / tint / clip (to the camera)
  // applied to what it drew as a whole
  _paint(ctx, alpha, tint, clip, draw) {
    if (alpha >= 1 && !tint) {
      ctx.save();
      if (clip) {
        ctx.beginPath();
        ctx.rect(0, 0, this.docWidth, this.docHeight);
        ctx.clip();
      }
      draw(ctx);
      ctx.restore();
      return;
    }
    const s = this.sctx;
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.clearRect(0, 0, this.scratch.width, this.scratch.height);
    // save/restore: the camera clip must not stay on the scratch canvas
    // for the next layer (or its next clearRect)
    s.save();
    this.applyDocTransform(s);
    if (clip) {
      s.beginPath();
      s.rect(0, 0, this.docWidth, this.docHeight);
      s.clip();
    }
    draw(s);
    if (tint) {
      s.setTransform(1, 0, 0, 1, 0, 0);
      s.globalCompositeOperation = 'source-in';
      s.fillStyle = tint;
      s.fillRect(0, 0, this.scratch.width, this.scratch.height);
    }
    s.restore();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.drawImage(this.scratch, 0, 0);
    ctx.restore();
  }

  renderNow() {
    const t0 = performance.now();
    this._render();
    perfAdd('render', performance.now() - t0);
  }

  _render() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    const ctx = this.ctx;
    const lm = this.layerManager;
    const { docWidth: dw, docHeight: dh } = this;

    // paper everywhere — the drawing area has no edge
    const paper = lm.backgroundMode === 'color' ? (lm.backgroundColor || '#ffffff') : '#ffffff';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = paper;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    this.applyDocTransform(ctx);
    if (lm.backgroundMode === 'image' && lm.backgroundImageBitmap) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, dw, dh);
      ctx.clip();
      ctx.translate(0, 0);
      drawImageCover(ctx, lm.backgroundImageBitmap, dw, dh);
      ctx.restore();
    }

    const vis = this.visibleDocRect();

    // (alpha: what paintLayers set on the canvas it's drawn on)
    const drawOf = layer => {
      const tint = lm.tintOf(layer);
      if (layer.kind === 'object') {
        if (layer.ended && layer !== lm.activeLayer) return null;
        return (c, alpha) => this._drawObject(c, layer, alpha, tint);
      }
      if (previewSizeNow()) return (c, alpha) => this._drawLayerPreview(c, layer, vis, alpha, tint);
      if (!layer.shownFrame?.resident && layer.previewShown?.preview && !layer.ended) {
        // just stopped: the full frame still decoding — its last preview meanwhile
        const p = layer.previewShown;
        return (c, alpha) => this._paint(c, alpha, tint, layer.encoding === 'jpeg', d => this._drawPreview(d, layer, p, vis));
      }
      return (c, alpha) => this._drawLayer(c, layer, layer.shownFrame, vis, alpha, tint);
    };
    paintLayers(ctx, lm.layers, lm.layers.map(layer => {
      const draw = drawOf(layer);
      return draw && (c => {
        this.applyDocTransform(c);
        draw(c, c.globalAlpha);
      });
    }), this.pads);

    // onion skin: the selected layer's neighbouring frames only (with
    // every layer's, other layers looked see-through over each other) —
    // over every layer, so nothing above hides it. The layer's own opacity
    // doesn't count: a guide has to be seen
    const ghosts = lm.onionNow();
    if (ghosts) {
      const layer = lm.activeLayer;
      // (a video's frames are whole pictures: tinted, they'd be solid colour)
      const whole = layer.encoding === 'jpeg';
      for (let k = ONION_ALPHA.length - 1; k >= 0; k--) {
        for (const side of ['after', 'before']) {
          const g = ghosts[side][k];
          if (!g) continue;
          const color = whole ? null : ONION_COLOR[side];
          if (g.frame) this._drawLayer(ctx, layer, g.frame, vis, ONION_ALPHA[k], color);
          else this._paint(ctx, ONION_ALPHA[k], color, false, c => layer.drawAt(c, g.tick));
        }
      }
    }

    // fill borders, over the picture (they're never exported)
    if (this.getGuides?.()) {
      for (const layer of lm.layers) {
        if (!layer.visible) continue;
        const g = layer.shownFrame?.guide;
        if (g?.resident) this._drawLayer(ctx, layer, g, vis, 0.9);
      }
    }

    // dim everything outside the camera: it's there, but not in the shot
    const m = Math.max(vis.x1 - vis.x0, vis.y1 - vis.y0);
    ctx.beginPath();
    ctx.rect(vis.x0 - m, vis.y0 - m, vis.x1 - vis.x0 + 2 * m, vis.y1 - vis.y0 + 2 * m);
    ctx.rect(0, 0, dw, dh);
    ctx.fillStyle = OUTSIDE_VEIL;
    ctx.fill('evenodd');
    ctx.lineWidth = 1 / this.view.scale;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.strokeRect(0, 0, dw, dh);
  }
}
