// Smooth lines when zoomed in (the project's "Гладкие линии" setting):
// instead of the frame's tiles blown up into squares, the part of each
// layer on screen is rebuilt bigger with smooth edges (LineScale.smoothUp,
// on the background thread) and that is shown.
//
// Only while still: during a pinch, a stroke or playback the plain tiles
// show; a moment after things settle the visible part is rebuilt. A bit
// more than the screen is done each time, so small moves reuse it.

import { TILE } from './Frame.js';
import { compute } from './Compute.js';
import { perf } from './DebugLog.js';

const SETTLE_MS = 70;
// at least this many screen pixels per stored pixel before it's worth it
export const SMOOTH_FROM = 1.8;
const MAX_K = 4;
// the rebuilt picture's size, all layers together (memory)
const MAX_OUT_PX = 9_000_000;

export class SmoothZoom {
  constructor(invalidate) {
    this.invalidate = invalidate;
    this.entries = new Map(); // layer -> { frame, version, k, rect (stored px), canvas }
    this.wanted = new Map(); // layer -> { frame, k, rect } asked for this render
    this.timer = 0;
    this.busy = false;
    this.lastAsk = 0;
  }

  // the rebuilt picture for this layer's frame covering vis (document
  // units) at magnification m (screen px per stored px), or null — then
  // the caller draws the tiles and it's made soon
  get(layer, frame, vis, m) {
    const dpr = layer.dpr || 1;
    const k = Math.min(MAX_K, Math.ceil(m));
    const need = {
      x0: Math.max(0, Math.floor(vis.x0 * dpr)),
      y0: Math.max(0, Math.floor(vis.y0 * dpr)),
      x1: Math.min(layer.pixelWidth, Math.ceil(vis.x1 * dpr)),
      y1: Math.min(layer.pixelHeight, Math.ceil(vis.y1 * dpr)),
    };
    if (need.x1 <= need.x0 || need.y1 <= need.y0) return null;
    const e = this.entries.get(layer);
    const fits = e && e.frame === frame && e.version === frame.version && e.k === k
      && e.rect.x0 <= need.x0 && e.rect.y0 <= need.y0 && e.rect.x1 >= need.x1 && e.rect.y1 >= need.y1;
    if (fits) return e;
    // drawn on since, and every change noted (noteChange): still shown,
    // with just the changed part from the tiles, till it's redone
    const stale = e && e.frame === frame && e.version !== frame.version && e.notedVersion === frame.version && e.dirty;
    // the visible part and a margin round it
    const mw = Math.round((need.x1 - need.x0) * 0.15);
    const mh = Math.round((need.y1 - need.y0) * 0.15);
    const rect = {
      x0: Math.max(0, need.x0 - mw),
      y0: Math.max(0, need.y0 - mh),
      x1: Math.min(layer.pixelWidth, need.x1 + mw),
      y1: Math.min(layer.pixelHeight, need.y1 + mh),
    };
    // still covering the screen at this zoom: only the part drawn on is redone
    const covers = stale && e.k === k && e.rect.x0 <= need.x0 && e.rect.y0 <= need.y0 && e.rect.x1 >= need.x1 && e.rect.y1 >= need.y1;
    this.wanted.set(layer, covers
      ? { frame, version: frame.version, k, rect: e.rect, patch: e }
      : { frame, version: frame.version, k, rect });
    this._schedule();
    // (the old one still fits this frame, a bit off: better than squares)
    if (stale) return e;
    return e && e.frame === frame && e.version === frame.version ? e : null;
  }

  // a stroke changed rect (stored px) of this layer's frame, which was at
  // version `from` before it: the smooth picture can stay, minus that part
  noteChange(layer, frame, rect, from) {
    const e = this.entries.get(layer);
    if (!e || e.frame !== frame || (e.notedVersion ?? e.version) !== from) return;
    const d = e.dirty;
    e.dirty = d
      ? { x0: Math.min(d.x0, rect.x), y0: Math.min(d.y0, rect.y), x1: Math.max(d.x1, rect.x + rect.w), y1: Math.max(d.y1, rect.y + rect.h) }
      : { x0: rect.x, y0: rect.y, x1: rect.x + rect.w, y1: rect.y + rect.h };
    e.notedVersion = frame.version;
  }

  // the frame was marked changed with no pixels changed (a stroke's undo
  // step saved): the smooth picture is no older for it
  followVersion(layer, frame, from) {
    const e = this.entries.get(layer);
    if (e && e.frame === frame && (e.notedVersion ?? e.version) === from) {
      if (e.version === from && !e.dirty) e.version = frame.version;
      else e.notedVersion = frame.version;
    }
  }

  // nothing smooth wanted now (zoomed out, playing, setting off)
  clear() {
    for (const e of this.entries.values()) e.canvas.width = e.canvas.height = 0;
    this.entries.clear();
    this.wanted.clear();
    clearTimeout(this.timer);
    this.timer = 0;
  }

  // a layer no longer shown smooth (gone, hidden)
  keepOnly(layers) {
    for (const [layer, e] of this.entries) {
      if (layers.has(layer)) continue;
      e.canvas.width = e.canvas.height = 0;
      this.entries.delete(layer);
    }
  }

  _schedule() {
    this.lastAsk = performance.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._run(), SETTLE_MS);
  }

  // the stored pixels of rect (stored px) of frame, as RGBA
  _read(frame, rect) {
    const w = rect.x1 - rect.x0;
    const h = rect.y1 - rect.y0;
    const src = document.createElement('canvas');
    src.width = w;
    src.height = h;
    const sx = src.getContext('2d', { willReadFrequently: true });
    for (const t of frame.tiles.values()) {
      if (!t.canvas) continue;
      const x = t.tx * TILE - rect.x0;
      const y = t.ty * TILE - rect.y0;
      if (x >= w || y >= h || x + TILE <= 0 || y + TILE <= 0) continue;
      sx.drawImage(t.canvas, x, y);
    }
    const data = sx.getImageData(0, 0, w, h).data;
    src.width = src.height = 0;
    return data;
  }

  // only the part drawn on since (e.dirty) redone and put into the smooth
  // picture there — a few pixels round it are worked out too (what the
  // edge rebuild looks at), so it joins up exactly. false: not possible
  // (the picture changed meanwhile) — then it's all redone
  async _patch(layer, job) {
    const e = job.patch;
    const { frame } = job;
    if (this.entries.get(layer) !== e || !e.dirty || !e.kOut || e.notedVersion !== frame.version) return false;
    const t0 = performance.now();
    const k = e.kOut;
    const M = 4;
    const d = e.dirty;
    const inner = {
      x0: Math.max(e.rect.x0, d.x0 - 1), y0: Math.max(e.rect.y0, d.y0 - 1),
      x1: Math.min(e.rect.x1, d.x1 + 1), y1: Math.min(e.rect.y1, d.y1 + 1),
    };
    if (inner.x1 <= inner.x0 || inner.y1 <= inner.y0) {
      e.version = frame.version;
      e.dirty = null;
      return true;
    }
    const r = {
      x0: Math.max(e.rect.x0, inner.x0 - M), y0: Math.max(e.rect.y0, inner.y0 - M),
      x1: Math.min(e.rect.x1, inner.x1 + M), y1: Math.min(e.rect.y1, inner.y1 + M),
    };
    const w = r.x1 - r.x0;
    const h = r.y1 - r.y0;
    const version = frame.version;
    const data = this._read(frame, r);
    const out = await compute('smoothUp', { data: data.buffer, w, h, k }, [data.buffer]);
    // drawn on again meanwhile, or replaced: try again (more dirt noted by then)
    if (this.entries.get(layer) !== e) return true;
    if (frame.version !== version) {
      this.wanted.set(layer, { ...job, version: frame.version });
      return true;
    }
    e.canvas.getContext('2d').putImageData(
      new ImageData(new Uint8ClampedArray(out.data), out.W, out.H),
      (r.x0 - e.rect.x0) * k, (r.y0 - e.rect.y0) * k,
      (inner.x0 - r.x0) * k, (inner.y0 - r.y0) * k, (inner.x1 - inner.x0) * k, (inner.y1 - inner.y0) * k,
    );
    e.version = version;
    e.dirty = null;
    e.notedVersion = undefined;
    perf('smooth-patch', t0, { w, h, k });
    return true;
  }

  async _run() {
    this.timer = 0;
    if (this.busy) {
      this._schedule();
      return;
    }
    const jobs = [...this.wanted];
    this.wanted.clear();
    if (!jobs.length) return;
    this.busy = true;
    try {
      const share = MAX_OUT_PX / jobs.length;
      for (const [layer, job] of jobs) {
        const t0 = performance.now();
        if (job.patch) {
          if (await this._patch(layer, job)) continue;
        }
        const { frame, rect } = job;
        let k = job.k;
        const w = rect.x1 - rect.x0;
        const h = rect.y1 - rect.y0;
        while (k > 1 && w * k * h * k > share) k--;
        if (k < 2) continue;
        // the stored pixels of that part, from the tiles there
        const src = document.createElement('canvas');
        src.width = w;
        src.height = h;
        const sx = src.getContext('2d', { willReadFrequently: true });
        for (const t of frame.tiles.values()) {
          if (!t.canvas) continue;
          const x = t.tx * TILE - rect.x0;
          const y = t.ty * TILE - rect.y0;
          if (x >= w || y >= h || x + TILE <= 0 || y + TILE <= 0) continue;
          sx.drawImage(t.canvas, x, y);
        }
        const data = sx.getImageData(0, 0, w, h).data;
        src.width = src.height = 0;
        const r = await compute('smoothUp', { data: data.buffer, w, h, k }, [data.buffer]);
        // drawn on meanwhile: this one's out of date — try again
        if (frame.version !== job.version) {
          this.wanted.set(layer, { ...job, version: frame.version });
          continue;
        }
        const canvas = document.createElement('canvas');
        canvas.width = r.W;
        canvas.height = r.H;
        canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.data), r.W, r.H), 0, 0);
        const old = this.entries.get(layer);
        if (old) old.canvas.width = old.canvas.height = 0;
        this.entries.set(layer, { frame, version: job.version, k: job.k, kOut: k, rect, canvas });
        perf('smooth-zoom', t0, { w, h, k });
      }
    } finally {
      this.busy = false;
    }
    this.invalidate();
    if (this.wanted.size) this._schedule();
  }
}
