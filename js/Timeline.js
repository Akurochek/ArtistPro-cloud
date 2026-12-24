import { readFrameImage, drawFrameImage } from './Frame.js';
import { setIcon } from './Icons.js';

const ZOOM_LEVELS = [6, 10, 16, 24, 32, 40, 64, 80, 120]; // px per tick
const DEFAULT_ZOOM_INDEX = 6; // 64px per tick: a one-tick frame is a landscape card
const THUMB_SIZE = 52;
const DRAG_THRESHOLD = 8;
const HOLD_MS = 250;
// held this long and let go without moving: the frame is picked into a
// selection of frames (shorter: an ordinary tap)
const SELECT_HOLD_MS = 450;
// a finger has to go this far sideways (and clearly more sideways than up
// or down) before the frames scroll — brushing the timeline doesn't move it
const SWIPE_START = 24;
// up/down (more layers than fit) starts sooner — that's not easy to set off
// by accident
const VSWIPE_START = 10;
// a flung timeline keeps going, slowing by this factor per millisecond
// (about what an iOS list does)
const FLING_DECAY = 0.997;
const TICKS_PER_SECOND = 12; // playback rate (main.js plays at 1000/12 ms)
// room past the last frame, so the end marker can be pulled further out
const SLACK_TICKS = 6;

// the playhead's moment as a clock: 4,3 с — 1:04,3 past a minute
function clockLabel(t) {
  const tenths = Math.floor((t * 10) / TICKS_PER_SECOND);
  const s = Math.floor(tenths / 10);
  const frac = `,${tenths % 10}`;
  if (s < 60) return `${s}${frac} с`;
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}${frac}`;
}

function ticksLabel(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  const word = m10 === 1 && m100 !== 11 ? 'тик'
    : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'тика' : 'тиков';
  const secs = (n / TICKS_PER_SECOND).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  return `${n} ${word} · ${secs} с`;
}

export class Timeline {
  constructor(layerManager, els, callbacks = {}) {
    this.layerManager = layerManager;
    this.labelsEl = els.labelsEl;
    this.innerEl = els.innerEl;
    this.playheadEl = els.playheadEl;
    this.rulerEl = els.rulerEl;
    this.indicatorEl = els.indicatorEl;

    this.onSelect = callbacks.onSelect ?? (() => {});
    this.onDurationChange = callbacks.onDurationChange ?? (() => {});
    this.onActivateLayer = callbacks.onActivateLayer ?? (() => {});
    this.onReorder = callbacks.onReorder ?? (() => {});
    // (layer, frameIndex, tick): a frame dragged to start at that tick
    this.onFrameDrop = callbacks.onFrameDrop ?? (() => {});
    this.onAddFrame = callbacks.onAddFrame ?? (() => {});
    this.onScrub = callbacks.onScrub ?? (() => {});
    this.onVisibility = callbacks.onVisibility ?? (() => {});
    // (layer, frameIndex, extra): the selected frame was pulled `extra`
    // ticks longer — each of them becomes a frame of its own
    this.onStretch = callbacks.onStretch ?? null;
    this.onEndChange = callbacks.onEndChange ?? (() => {});
    // an object layer's keys: (layer, t) one tapped; (layer, from, to) one
    // dragged to another tick
    this.onKeySelect = callbacks.onKeySelect ?? (() => {});
    this.onKeyMove = callbacks.onKeyMove ?? (() => {});
    // the track's label tapped: the layers panel, to pick another layer
    this.onLayerMenu = callbacks.onLayerMenu ?? (() => {});
    // frames picked together (a Set of the selected layer's frames, or
    // null: none) — held to start, tapped to add / take off
    this.multi = null;
    this.onMultiChange = callbacks.onMultiChange ?? (() => {});
    // (layer, frames, ticks): picked frames dragged that many ticks along
    this.onGroupDrop = callbacks.onGroupDrop ?? (() => {});
    // (layer, frames, ticks) -> Map(frame -> tick): where every frame would
    // be if these were dropped that many ticks along — shown while dragging
    this.planDrop = callbacks.planDrop ?? (() => null);

    this.scrollEl = els.scrollEl;
    // the labels scroll up/down together with the tracks (only a couple of
    // tracks fit; the rest scroll), the time ruler above them stays put
    this.labelListEl = document.createElement('div');
    this.labelListEl.className = 'track-label-list';
    this.labelsEl.appendChild(this.labelListEl);
    let syncing = false;
    const sync = (from, to) => () => {
      if (syncing) return;
      syncing = true;
      to.scrollTop = from.scrollTop;
      syncing = false;
    };
    this.scrollEl.addEventListener('scroll', sync(this.scrollEl, this.labelListEl), { passive: true });
    this.scrollEl.addEventListener('scroll', () => this._onScroll(), { passive: true });
    this.labelListEl.addEventListener('scroll', sync(this.labelListEl, this.scrollEl), { passive: true });

    this.zoomIndex = DEFAULT_ZOOM_INDEX;
    this._cellDragging = false;
    this._flingRaf = 0;
    this._caught = false; // this touch stopped a flung timeline
    this._makeEndMarker();
    this._makeStartMarker();
    this._makeSlot();
    this._wireEmptyTaps();
    this._wireRuler();
    this._wirePinch(); // (before the swipe: it takes the touches first)
    this._wireSwipe();
    this._makeScrollbar();
    this._thumbObserver = null;
  }

  // thumbnails are the expensive part of a render (downscaling a full-res
  // frame canvas into a 52x52 canvas, once per frame cell) — on a project
  // with hundreds/thousands of frames that adds up to real main-thread time.
  // Draw only the ones actually scrolled into view; the rest get filled in
  // lazily as the user scrolls the timeline. Recreated on every render()
  // (rather than reused) so old, removed cells don't linger as observed
  // targets forever.
  _makeThumbObserver() {
    this._thumbObserver?.disconnect();
    if (typeof IntersectionObserver === 'undefined') {
      this._thumbObserver = null;
      return;
    }
    this._thumbObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        this._thumbObserver.unobserve(entry.target);
        const info = entry.target._tlThumbInfo;
        if (info) this._drawCellThumb(info.layer, info.frameIndex, info.cell);
      }
    }, { root: this.scrollEl || null, rootMargin: '300px' });
  }

  get pxPerTick() {
    return ZOOM_LEVELS[this.zoomIndex];
  }

  // another zoom; the tick at clientX stays there
  _zoomTo(index, clientX, tick = null) {
    index = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, index));
    const el = this.scrollEl;
    const x = clientX - el.getBoundingClientRect().left - this.innerEl.offsetLeft;
    tick ??= (x + el.scrollLeft) / this.pxPerTick;
    if (index !== this.zoomIndex) {
      this.zoomIndex = index;
      this.render();
    }
    const to = Math.max(0, tick * this.pxPerTick - x);
    if (Math.abs(to - el.scrollLeft) < 0.5) return;
    el.scrollLeft = to;
    // (the cells there at once, not a frame later)
    this._fillCells(false);
    this._fillMarks();
  }

  // Two fingers apart / together: the strip's scale (more frames on
  // screen, or fewer and bigger); moved along together they scroll it.
  // Ctrl + wheel with a mouse
  _wirePinch() {
    const el = this.scrollEl;
    const fingers = new Map(); // id -> { x, target }
    let p = null; // the pinch: { d0, px0, tick }
    const spread = () => {
      const [a, b] = [...fingers.values()];
      return { d: Math.max(20, Math.abs(a.x - b.x)), mid: (a.x + b.x) / 2 };
    };
    el.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse') return;
      if (fingers.size >= 2) {
        e.stopImmediatePropagation();
        return;
      }
      fingers.set(e.pointerId, { x: e.clientX, target: e.target });
      if (fingers.size < 2) return;
      e.stopImmediatePropagation();
      // whatever the first finger had begun (a tap, a frame held) is off
      const [id, first] = fingers.entries().next().value;
      first.target.dispatchEvent(new PointerEvent('pointercancel', { pointerId: id, bubbles: true, clientX: first.x }));
      this._stopFling();
      for (const f of fingers.keys()) {
        try {
          el.setPointerCapture(f); // (the cells under them are made anew)
        } catch {
          // gone already
        }
      }
      const { d, mid } = spread();
      p = { d0: d, px0: this.pxPerTick, tick: (mid - el.getBoundingClientRect().left - this.innerEl.offsetLeft + el.scrollLeft) / this.pxPerTick };
    }, true);
    el.addEventListener('pointermove', e => {
      const f = fingers.get(e.pointerId);
      if (!f) return;
      f.x = e.clientX;
      if (!p) return;
      e.stopImmediatePropagation();
      if (fingers.size < 2) return;
      const { d, mid } = spread();
      const want = p.px0 * (d / p.d0);
      // the nearest scale there is
      let best = 0;
      ZOOM_LEVELS.forEach((z, i) => { if (Math.abs(Math.log(z / want)) < Math.abs(Math.log(ZOOM_LEVELS[best] / want))) best = i; });
      this._zoomTo(best, mid, p.tick);
    }, true);
    const up = e => {
      if (!e.isTrusted && e.type === 'pointercancel' && fingers.size === 2) return; // (ours, above)
      if (!fingers.delete(e.pointerId) || !p) return;
      e.stopImmediatePropagation();
      if (!fingers.size) p = null;
    };
    // (let go anywhere: a finger may leave the strip)
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, up, true);
    el.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.deltaY) this._zoomTo(this.zoomIndex + (e.deltaY < 0 ? 1 : -1), e.clientX);
    }, { passive: false });
  }

  refreshThumbnail(layer, frameIndex) {
    const cell = layer._tlCells?.[frameIndex];
    if (!cell?._strip) return;
    this._thumbObserver?.unobserve(cell._strip);
    this._drawCellThumb(layer, frameIndex, cell);
  }

  updatePlayhead() {
    const x = this.layerManager.playhead * this.pxPerTick;
    this.playheadEl.style.transform = `translateX(${x}px)`;
    this._placeSlot();
    const active = this.layerManager.activeLayer;
    const t = this.layerManager.playhead;
    for (const layer of this.layerManager.layers) {
      for (const d of layer._tlKeys || []) d.classList.toggle('current', d._t === t);
      const cells = layer._tlCells || [];
      // past its end a layer has no frame under the playhead
      cells.forEach((cell, i) => cell.classList.toggle('active', !layer.ended && i === layer.currentFrameIndex));
      // only the selected frame (active layer's current one) shows a resize handle
      layer._tlRow?.classList.toggle('active-layer', layer === active);
    }
    if (this.indicatorEl && active?.kind === 'object') {
      const i = active.keys.findIndex(k => k.t === t);
      this._setIndicator(`ключ ${i >= 0 ? i + 1 : '—'}/${active.keys.length}`, t);
    } else if (this.indicatorEl && active) {
      this._setIndicator(active.ended ? `—/${active.frameCount}` : `${active.currentFrameIndex + 1}/${active.frameCount}`, t);
    }
  }

  // the frame (n/total) and, under it, the second the playhead is at
  _setIndicator(frames, t) {
    const el = this.indicatorEl;
    if (!el._frames) {
      el.replaceChildren();
      el._frames = document.createElement('span');
      el._frames.className = 'fi-frames';
      el._time = document.createElement('span');
      el._time.className = 'fi-time';
      el.append(el._frames, el._time);
    }
    const time = clockLabel(t);
    if (el._frames.textContent !== frames) el._frames.textContent = frames;
    if (el._time.textContent !== time) el._time.textContent = time;
  }

  render() {
    this._makeThumbObserver();
    this.labelListEl.replaceChildren();
    this.innerEl.querySelectorAll('.track-row').forEach(el => el.remove());

    const activeLayer = this.layerManager.activeLayer;
    // picked frames: only the selected layer's, only ones still there
    if (this.multi) {
      const keep = activeLayer && this.multiLayer === activeLayer
        ? [...this.multi].filter(f => activeLayer.frames.includes(f) && !(f.gap && f.isBlank))
        : [];
      if (keep.length !== this.multi.size) this.setMulti(keep.length ? new Set(keep) : null, false);
    }

    // one track: the selected layer's frames (another layer: picked in the
    // layers panel — its label opens it). The others keep no cells here
    for (const layer of this.layerManager.layers) {
      layer._tlCells = [];
      layer._tlRow = null;
      layer._tlKeys = [];
    }
    this._vRow = null;
    this._vLayer = null;
    for (const layer of activeLayer ? [activeLayer] : []) {
      layer._tlCells = [];

      const label = document.createElement('div');
      label.className = 'track-label active track-label-menu' + (layer.visible ? '' : ' hidden-layer');
      label.title = 'Слои — выбрать другой слой';
      const name = document.createElement('span');
      name.className = 'track-label-name';
      name.textContent = layer.name;
      const eye = document.createElement('button');
      eye.className = 'track-eye';
      eye.title = layer.visible ? 'Скрыть слой' : 'Показать слой';
      setIcon(eye, layer.visible ? 'eye' : 'eye-off');
      eye.addEventListener('click', e => {
        e.stopPropagation();
        layer.visible = !layer.visible;
        layer.applyVisualState();
        this.render();
        this.onVisibility(layer);
      });
      label.appendChild(name);
      label.appendChild(eye);
      label.addEventListener('click', () => this.onLayerMenu());
      this.labelListEl.appendChild(label);

      const row = document.createElement('div');
      row.className = 'track-row';
      layer._tlRow = row;

      if (layer.kind === 'object') {
        this._fillObjectRow(layer, row);
        this.innerEl.appendChild(row);
        continue;
      }

      // frames a movement made (or starts on) — it can be changed again
      layer._tlMotionBases = new Set(layer.frames.map(f => f.motion?.base).filter(Boolean));
      this.innerEl.appendChild(row);
      // only the frames round what's on screen get cells (see _fillCells)
      this._vRow = row;
      this._vLayer = layer;
      this._vStarts = null;
      this._vRange = null;
      this._fillCells(true);
    }

    this.innerEl.style.setProperty('--tick', `${this.pxPerTick}px`);
    this.afterRows?.(); // (the sounds' rows, SoundTrack.js)
    this._renderRuler();
    this.updatePlayhead();
    this._updateScrollbar();
    this.revealActive();
  }

  // A long animation has thousands of frames; only those round the part of
  // the strip on screen get cells (a few screens' worth either side), the
  // rest is one empty stretch before them. Scrolling near the edge of what's
  // there builds the cells for the new part (_onScroll). force: rebuild now.
  _fillCells(force) {
    const layer = this._vLayer;
    const row = this._vRow;
    if (!layer || !row) return;
    const n = layer.frameCount;
    if (!this._vStarts) {
      const starts = new Float64Array(n + 1);
      let t = layer.start || 0;
      for (let i = 0; i < n; i++) {
        starts[i] = t;
        t += layer.frameDurationAt(i);
      }
      starts[n] = t;
      this._vStarts = starts;
    }
    const starts = this._vStarts;
    const px = this.pxPerTick;
    const el = this.scrollEl;
    const view = el.clientWidth || 400;
    const left = el.clientWidth
      ? (el.scrollLeft - this.innerEl.offsetLeft) / px
      : this.layerManager.playhead - view / px / 2;
    const right = left + view / px;
    const screen = view / px;
    // (a frame by index from a tick: the last whose start is at or before it)
    const at = tick => {
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= tick) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    const r = this._vRange;
    if (!force && r) {
      // still a screen's worth of cells beyond what's seen on both sides
      const okLeft = r.i0 === 0 || starts[r.i0] <= left - screen;
      const okRight = r.i1 === n - 1 || starts[r.i1 + 1] >= right + screen;
      if (okLeft && okRight) return;
    }
    const i0 = n ? at(Math.max(0, left - 3 * screen)) : 0;
    const i1 = n ? at(right + 3 * screen) : -1;
    if (!force && r && r.i0 === i0 && r.i1 === i1) return;
    this._vRange = { i0, i1 };
    // the cells there now go (their thumbnails no longer wanted)
    for (const c of layer._tlCells || []) if (c?._strip) this._thumbObserver?.unobserve(c._strip);
    row.querySelectorAll('.tl-frame-cell, .tl-lead').forEach(c => c.remove());
    layer._tlCells = [];
    const lead = starts[n ? i0 : 0] * px;
    if (lead > 0) {
      const d = document.createElement('div');
      d.className = 'tl-lead';
      d.style.width = `${lead}px`;
      row.appendChild(d);
    }
    const frag = document.createDocumentFragment();
    for (let i = i0; i <= i1; i++) {
      const cell = this._makeCell(layer, i);
      frag.appendChild(cell);
      layer._tlCells[i] = cell;
    }
    row.appendChild(frag);
  }

  // the ruler's numbered marks: only round what's on screen (a long
  // animation has tens of thousands of ticks)
  _fillMarks() {
    const total = this._rulerTotal ?? 0;
    const px = this.pxPerTick;
    const step = px >= 30 ? 1 : px >= 15 ? 5 : 10;
    const el = this.scrollEl;
    const view = el.clientWidth || 400;
    const left = el.clientWidth ? (el.scrollLeft - this.innerEl.offsetLeft) / px : this.layerManager.playhead - view / px / 2;
    const screen = view / px;
    const r = this._marksRange;
    if (r && r.t0 <= Math.max(0, left - screen) && r.t1 >= Math.min(total, left + 2 * screen)) return;
    const t0 = Math.max(0, Math.floor((left - 3 * screen) / step) * step);
    const t1 = Math.min(total, Math.ceil(left + 4 * screen));
    this._marksRange = { t0, t1 };
    this.rulerEl.querySelectorAll('.tick-mark').forEach(m => m.remove());
    const frag = document.createDocumentFragment();
    for (let t = t0; t <= t1; t += step) {
      const mark = document.createElement('div');
      mark.className = 'tick-mark';
      mark.style.left = `${t * px}px`;
      mark.textContent = String(t);
      frag.appendChild(mark);
    }
    this.rulerEl.insertBefore(frag, this.rulerEl.firstChild);
  }

  _onScroll() {
    if (this._vScrollRaf) return;
    this._vScrollRaf = requestAnimationFrame(() => {
      this._vScrollRaf = 0;
      // (not while a frame is dragged: its cell must stay)
      if (!this._cellDragging) this._fillCells(false);
      this._fillMarks();
    });
  }

  // the selected layer's track scrolled into view, if it's out of it (one
  // track showing: that's the one)
  revealActive() {
    const row = this.layerManager.activeLayer?._tlRow;
    const el = this.scrollEl;
    if (!row || !el.clientHeight) return;
    const ruler = this.rulerEl.offsetHeight;
    const top = row.offsetTop - ruler;
    const bottom = row.offsetTop + row.offsetHeight - el.clientHeight;
    let to = el.scrollTop;
    if (el.scrollTop > top) to = top;
    else if (el.scrollTop < bottom) to = bottom;
    if (to !== el.scrollTop) {
      el.scrollTop = to;
      this.labelListEl.scrollTop = el.scrollTop;
    }
  }

  // the ruler and the end marker (after a layer's length or visibility changed)
  renderRuler() {
    this._renderRuler();
  }

  _renderRuler() {
    this.rulerEl.innerHTML = '';
    const total = this.layerManager.timelineLength + SLACK_TICKS;
    const px = this.pxPerTick;
    this.rulerEl.style.width = `${total * px}px`;
    this._rulerTotal = total;
    this._marksRange = null;
    this._fillMarks();
    this.rulerEl.appendChild(this.endKnob);
    this.rulerEl.appendChild(this.startKnob);
    this._placeEnd(this.layerManager.totalDuration);
    this._placeStart(this.layerManager.firstTick);
  }

  // The end of the animation: a line down the tracks, with a knob on the
  // ruler to pull it. Past it the tracks are dimmed (those frames don't
  // play or export). Left where the longest visible layer ends, it follows
  // that (a hidden layer doesn't count).
  _makeEndMarker() {
    this.endLine = document.createElement('div');
    this.endLine.className = 'tl-end-line';
    this.afterEnd = document.createElement('div');
    this.afterEnd.className = 'tl-after-end';
    this.innerEl.appendChild(this.afterEnd);
    this.innerEl.appendChild(this.endLine);
    this.endKnob = document.createElement('div');
    this.endKnob.className = 'tl-end-knob';
    this.endKnob.title = 'Конец анимации — потяните';

    this.endKnob.addEventListener('pointerdown', e => {
      e.stopPropagation(); // not a scrub
      e.preventDefault();
      this.endKnob.setPointerCapture(e.pointerId);
      const lm = this.layerManager;
      const tip = document.createElement('div');
      tip.className = 'tl-resize-tip';
      document.body.appendChild(tip);
      const tickAt = x => Math.max(1, Math.round((x - this.innerEl.getBoundingClientRect().left) / this.pxPerTick));
      let end = lm.totalDuration;
      const show = () => {
        this._placeEnd(end, end === lm.autoDuration);
        tip.textContent = `Конец: ${ticksLabel(end)}${end === lm.autoDuration ? ' (по слоям)' : ''}`;
        const r = this.endKnob.getBoundingClientRect();
        tip.style.left = `${r.left + r.width / 2}px`;
        tip.style.top = `${r.top}px`;
      };
      show();
      const onMove = ev => {
        end = tickAt(ev.clientX);
        show();
      };
      const onUp = () => {
        this.endKnob.removeEventListener('pointermove', onMove);
        this.endKnob.removeEventListener('pointerup', onUp);
        this.endKnob.removeEventListener('pointercancel', onUp);
        tip.remove();
        // dropped where the layers end: follows them again
        lm.endTime = end === lm.autoDuration ? null : end;
        this.onEndChange();
        this.render();
      };
      this.endKnob.addEventListener('pointermove', onMove);
      this.endKnob.addEventListener('pointerup', onUp);
      this.endKnob.addEventListener('pointercancel', onUp);
    });
  }

  // The start of the animation: like the end — a line, a knob on the ruler
  // to pull, the tracks before it dimmed. At 0 unless moved (dropped back
  // at 0 it's unset again); never at or past the end.
  _makeStartMarker() {
    this.startLine = document.createElement('div');
    this.startLine.className = 'tl-start-line';
    this.beforeStart = document.createElement('div');
    this.beforeStart.className = 'tl-before-start';
    this.innerEl.appendChild(this.beforeStart);
    this.innerEl.appendChild(this.startLine);
    this.startKnob = document.createElement('div');
    this.startKnob.className = 'tl-start-knob';
    this.startKnob.title = 'Начало анимации — потяните';

    this.startKnob.addEventListener('pointerdown', e => {
      e.stopPropagation(); // not a scrub
      e.preventDefault();
      this.startKnob.setPointerCapture(e.pointerId);
      const lm = this.layerManager;
      const tip = document.createElement('div');
      tip.className = 'tl-resize-tip';
      document.body.appendChild(tip);
      const tickAt = x => Math.max(0, Math.min(lm.totalDuration - 1, Math.round((x - this.innerEl.getBoundingClientRect().left) / this.pxPerTick)));
      let start = lm.firstTick;
      const show = () => {
        this._placeStart(start);
        tip.textContent = start ? `Начало: ${start}` : 'Начало: с самого начала';
        const r = this.startKnob.getBoundingClientRect();
        tip.style.left = `${r.left + r.width / 2}px`;
        tip.style.top = `${r.top}px`;
      };
      show();
      const onMove = ev => {
        start = tickAt(ev.clientX);
        show();
      };
      const onUp = () => {
        this.startKnob.removeEventListener('pointermove', onMove);
        this.startKnob.removeEventListener('pointerup', onUp);
        this.startKnob.removeEventListener('pointercancel', onUp);
        tip.remove();
        lm.startTime = start || null;
        this.onEndChange();
        this.render();
      };
      this.startKnob.addEventListener('pointermove', onMove);
      this.startKnob.addEventListener('pointerup', onUp);
      this.startKnob.addEventListener('pointercancel', onUp);
    });
  }

  _placeStart(start) {
    const x = start * this.pxPerTick;
    this.startLine.style.transform = `translateX(${x}px)`;
    this.startKnob.style.left = `${x}px`;
    this.beforeStart.style.width = `${x}px`;
    this.startKnob.classList.toggle('auto', !start);
    this.startLine.classList.toggle('auto', !start);
  }

  // the picked frames (a Set, or null); render: redraw the track
  setMulti(set, render = true) {
    this.multi = set && set.size ? set : null;
    this.multiLayer = this.multi ? this.layerManager.activeLayer : null;
    this.onMultiChange(this.multi);
    if (render) this.render();
  }

  _toggleMulti(layer, frame) {
    if (layer !== this.layerManager.activeLayer) this.layerManager.setActive(layer.id);
    const set = new Set(this.multi && this.multiLayer === layer ? this.multi : []);
    if (set.has(frame)) set.delete(frame);
    else set.add(frame);
    this.setMulti(set);
  }

  // An empty place picked on the track (no frame of the selected layer
  // under the playhead): outlined, so it reads as chosen — drawing there
  // makes a frame on it
  _makeSlot() {
    this.slotEl = document.createElement('div');
    this.slotEl.className = 'tl-slot';
    this.innerEl.appendChild(this.slotEl);
    // where dragged frames would land
    this.dropEl = document.createElement('div');
    this.dropEl.className = 'tl-slot tl-drop';
    this.dropEl.style.display = 'none';
    this.innerEl.appendChild(this.dropEl);
  }

  _placeDrop(row, t, ticks) {
    if (t == null || !row) {
      this.dropEl.style.display = 'none';
      return;
    }
    this.dropEl.style.display = '';
    this.dropEl.style.left = `${t * this.pxPerTick + 2}px`;
    this.dropEl.style.width = `${ticks * this.pxPerTick - 4}px`;
    this.dropEl.style.top = `${row.offsetTop + 5}px`;
    this.dropEl.style.height = `${row.offsetHeight - 10}px`;
  }

  _placeSlot() {
    const layer = this.layerManager.activeLayer;
    const row = layer?._tlRow;
    const empty = row && layer.kind !== 'object' && (layer.ended || (layer.currentFrame?.gap && layer.currentFrame.isBlank));
    this.slotEl.style.display = empty ? '' : 'none';
    if (!empty) return;
    // (inset like a frame's card)
    this.slotEl.style.left = `${this.layerManager.playhead * this.pxPerTick + 2}px`;
    this.slotEl.style.width = `${this.pxPerTick - 4}px`;
    this.slotEl.style.top = `${row.offsetTop + 5}px`;
    this.slotEl.style.height = `${row.offsetHeight - 10}px`;
  }

  // a tap on the track where there's no frame (past the last one, a gap,
  // before the layer starts): the playhead goes to that tick
  _wireEmptyTaps() {
    let down = null;
    this.innerEl.addEventListener('pointerdown', e => {
      const t = e.target;
      down = !this._caught && (t.classList.contains('track-row') || t.classList.contains('tl-lead'))
        ? { id: e.pointerId, x: e.clientX, y: e.clientY }
        : null;
    });
    this.innerEl.addEventListener('pointerup', e => {
      if (!down || e.pointerId !== down.id) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_THRESHOLD;
      down = null;
      if (moved) return; // a swipe of the strip
      const tick = Math.max(0, Math.floor((e.clientX - this.innerEl.getBoundingClientRect().left) / this.pxPerTick));
      this.onScrub(tick);
    });
    this.innerEl.addEventListener('pointercancel', () => { down = null; });
  }

  // the playhead's tick scrolled into view (opening a project where it was left)
  revealPlayhead() {
    const el = this.scrollEl;
    if (!el.clientWidth) return;
    const x = this.innerEl.offsetLeft + this.layerManager.playhead * this.pxPerTick;
    if (x >= el.scrollLeft && x + this.pxPerTick <= el.scrollLeft + el.clientWidth) return;
    el.scrollLeft = Math.max(0, x - el.clientWidth / 3);
    this._updateScrollbar();
  }

  // playing: past the edge the strip turns a page
  followPlayhead() {
    const el = this.scrollEl;
    if (!el.clientWidth || this._cellDragging) return;
    const x = this.innerEl.offsetLeft + this.layerManager.playhead * this.pxPerTick;
    if (x >= el.scrollLeft && x < el.scrollLeft + el.clientWidth) return;
    el.scrollLeft = Math.max(0, x - 24);
  }

  _placeEnd(end, auto = this.layerManager.endTime == null) {
    const x = end * this.pxPerTick;
    this.endLine.style.transform = `translateX(${x}px)`;
    this.endKnob.style.left = `${x}px`;
    this.afterEnd.style.left = `${x}px`;
    this.endKnob.classList.toggle('auto', auto);
    this.endLine.classList.toggle('auto', auto);
  }

  // A frame cell looks like a clip on an editing timeline: its picture
  // repeats along the whole width like a filmstrip (a frame held for 3
  // ticks shows 3+ copies, not one picture and empty space), thin marks
  // divide it into ticks, a badge gives the length, and the selected frame
  // gets a bracket-shaped trim handle on its right edge.
  _makeCell(layer, frameIndex) {
    const duration = layer.frameDurationAt(frameIndex);

    const cell = document.createElement('div');
    cell.className = 'tl-frame-cell' + (!layer.ended && frameIndex === layer.currentFrameIndex ? ' active' : '');
    cell.style.width = `${duration * this.pxPerTick}px`;
    const frame = layer.frames[frameIndex];
    if (frame.motion || layer._tlMotionBases?.has(frame)) cell.classList.add('tl-motion');
    if (this.multi?.has(frame)) cell.classList.add('picked');
    // an empty stretch between frames: nothing to show or drag; a tap
    // goes to the tick tapped
    if (frame.gap && frame.isBlank) {
      cell.classList.add('tl-gap');
      let down = null;
      cell.addEventListener('pointerdown', e => { down = this._caught ? null : { x: e.clientX, y: e.clientY }; });
      cell.addEventListener('click', e => {
        if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_THRESHOLD) return;
        let t = layer.start;
        for (let i = 0; i < frameIndex; i++) t += layer.frameDurationAt(i);
        const r = cell.getBoundingClientRect();
        this.onKeySelect(layer, t + Math.max(0, Math.floor((e.clientX - r.left) / this.pxPerTick)));
      });
      return cell;
    }

    // the strip tile keeps the document's aspect (no squashing a portrait
    // canvas into a square); drawn into an offscreen canvas, then used as
    // the strip's repeating background
    const tileW = Math.max(20, Math.min(96, Math.round(THUMB_SIZE * layer.pixelWidth / layer.pixelHeight)));
    const thumb = document.createElement('canvas');
    thumb.width = tileW * 2;
    thumb.height = THUMB_SIZE * 2;
    cell._thumb = thumb;

    const strip = document.createElement('div');
    strip.className = 'tl-strip';
    strip.style.backgroundSize = 'auto 100%'; // the card's height, the picture's own shape
    // one picture per card: in the middle of a one-tick frame, at the left of a longer one
    if (duration > 1) strip.classList.add('tl-long');
    cell._strip = strip;
    cell.appendChild(strip);

    const ticks = document.createElement('div');
    ticks.className = 'tl-ticks';
    cell.appendChild(ticks);

    const badge = document.createElement('div');
    badge.className = 'tl-dur';
    cell._badge = badge;
    this._setBadge(cell, duration);
    cell.appendChild(badge);

    if (this._thumbObserver) {
      strip._tlThumbInfo = { layer, frameIndex, cell };
      this._thumbObserver.observe(strip);
    } else {
      this._drawCellThumb(layer, frameIndex, cell);
    }

    const handle = document.createElement('div');
    handle.className = 'tl-resize-handle';
    handle.innerHTML = '<span class="tl-resize-grip"></span>';
    handle.addEventListener('click', e => e.stopPropagation());
    this._wireResize(handle, layer, frameIndex, cell);
    cell.appendChild(handle);

    this._wireCellDrag(cell, layer, frameIndex);

    return cell;
  }

  // An object layer's track: a bar over its span (first key to last) with a
  // diamond on each key. A tap on a diamond goes to that key; held (a
  // mouse: just dragged) it moves to another tick. A tap on the bar goes to
  // that tick.
  _fillObjectRow(layer, row) {
    const px = this.pxPerTick;
    row.classList.add('object-row');
    layer._tlKeys = [];
    const track = document.createElement('div');
    track.className = 'tl-object-track';
    track.style.width = `${(this.layerManager.timelineLength + 6) * px}px`;
    const first = layer.firstTick;
    const bar = document.createElement('div');
    bar.className = 'tl-object-span';
    bar.style.left = `${first * px}px`;
    bar.style.width = `${(layer.totalDuration - first) * px}px`;
    track.appendChild(bar);
    let down = null;
    track.addEventListener('pointerdown', e => { down = this._caught ? null : { x: e.clientX, y: e.clientY }; });
    track.addEventListener('click', e => {
      // a swipe or a touch that stopped a flung timeline isn't a tap
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_THRESHOLD) return;
      const r = track.getBoundingClientRect();
      this.onKeySelect(layer, Math.max(0, Math.floor((e.clientX - r.left) / px)));
    });
    for (const key of layer.keys) {
      const d = document.createElement('div');
      d.className = 'tl-key';
      d._t = key.t;
      d.style.left = `${(key.t + 0.5) * px}px`;
      this._wireKey(d, layer, key.t);
      track.appendChild(d);
      layer._tlKeys.push(d);
    }
    row.appendChild(track);
  }

  _wireKey(d, layer, t) {
    d.addEventListener('click', e => e.stopPropagation());
    d.addEventListener('pointerdown', e => {
      if (this._caught) return;
      e.stopPropagation();
      d.setPointerCapture(e.pointerId);
      const px = this.pxPerTick;
      const startX = e.clientX;
      const startY = e.clientY;
      let state = 'pending';
      let to = t;
      const lift = () => {
        state = 'drag';
        this._cellDragging = true;
        d.classList.add('dragging');
      };
      const hold = e.pointerType !== 'mouse' ? setTimeout(() => { if (state === 'pending') lift(); }, HOLD_MS) : null;
      const onMove = ev => {
        const dx = ev.clientX - startX;
        const far = Math.abs(dx) > DRAG_THRESHOLD || Math.abs(ev.clientY - startY) > DRAG_THRESHOLD;
        if (state === 'pending' && far) {
          if (e.pointerType === 'mouse') lift();
          else state = 'ignore'; // a swipe: the timeline scrolls
        }
        if (state !== 'drag') return;
        to = Math.max(0, t + Math.round(dx / px));
        d.style.left = `${(to + 0.5) * px}px`;
      };
      const onUp = ev => {
        clearTimeout(hold);
        d.removeEventListener('pointermove', onMove);
        d.removeEventListener('pointerup', onUp);
        d.removeEventListener('pointercancel', onUp);
        d.classList.remove('dragging');
        this._cellDragging = false;
        if (state === 'drag') {
          if (to !== t && ev.type === 'pointerup') this.onKeyMove(layer, t, to);
          else d.style.left = `${(t + 0.5) * px}px`;
        } else if (state === 'pending' && ev.type === 'pointerup') {
          this.onKeySelect(layer, t);
        }
      };
      d.addEventListener('pointermove', onMove);
      d.addEventListener('pointerup', onUp);
      d.addEventListener('pointercancel', onUp);
    });
  }

  _setBadge(cell, duration) {
    cell._badge.textContent = duration > 1 ? `×${duration}` : '';
    cell._badge.style.display = duration > 1 ? '' : 'none';
  }

  _drawCellThumb(layer, frameIndex, cell) {
    const thumb = cell._thumb;
    const ctx = thumb.getContext('2d');
    const show = () => { cell._strip.style.backgroundImage = `url(${thumb.toDataURL()})`; };
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, thumb.width, thumb.height);
    const frame = layer.frames[frameIndex];
    if (!frame || frame.isBlank) {
      show();
      return;
    }
    // an encoded frame is decoded (downscaled) just for the thumbnail —
    // it isn't made resident; the token drops a result that arrives after
    // the cell was redrawn
    const token = {};
    thumb._thumbToken = token;
    readFrameImage(frame, { width: thumb.width, height: thumb.height }).then(src => {
      if (!src) return;
      if (thumb._thumbToken === token) {
        drawFrameImage(ctx, src, thumb.width, thumb.height, this.layerManager.tintOf(layer));
        show();
      }
      src.release();
    }).catch(() => {});
  }

  _wireResize(handle, layer, frameIndex, cell) {
    handle.addEventListener('pointerdown', e => {
      // a frame that isn't selected can't be resized — let the tap fall
      // through to the cell, which selects it
      if (layer !== this.layerManager.activeLayer || layer.ended || frameIndex !== layer.currentFrameIndex) return;
      // frames being picked: a tap on it adds it / takes it off (the cell's job)
      if (this.multi && this.multiLayer === layer) return;
      // only the very edge (the grip) stretches: a finger anywhere else on
      // the frame — even one the touch snapped to the handle — moves it
      if (e.clientX < cell.getBoundingClientRect().right - 14) return;
      e.stopPropagation();
      e.preventDefault();
      const startX = e.clientX;
      const downAt = performance.now();
      const startDuration = layer.frameDurationAt(frameIndex);
      handle.setPointerCapture(e.pointerId);
      cell.classList.add('resizing');

      // floating "N тиков · X с" above the handle while dragging
      const tip = document.createElement('div');
      tip.className = 'tl-resize-tip';
      document.body.appendChild(tip);

      const liveDuration = dx => {
        const deltaTicks = Math.round(dx / this.pxPerTick);
        return Math.max(1, startDuration + deltaTicks);
      };
      const show = d => {
        cell.style.width = `${d * this.pxPerTick}px`;
        this._setBadge(cell, d);
        tip.textContent = ticksLabel(d);
        const r = handle.getBoundingClientRect();
        tip.style.left = `${r.left + r.width / 2}px`;
        tip.style.top = `${r.top}px`;
      };
      show(startDuration);

      const onMove = ev => show(liveDuration(ev.clientX - startX));
      const onUp = ev => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        tip.remove();
        cell.classList.remove('resizing');
        // held without pulling: picked (as anywhere on the frame)
        if (Math.abs(ev.clientX - startX) <= DRAG_THRESHOLD) {
          cell.style.width = `${startDuration * this.pxPerTick}px`;
          this._setBadge(cell, startDuration);
          if (ev.type === 'pointerup' && e.pointerType !== 'mouse' && performance.now() - downAt >= SELECT_HOLD_MS) {
            this._toggleMulti(layer, layer.frames[frameIndex]);
          }
          return;
        }
        const d = liveDuration(ev.clientX - startX);
        if (d > startDuration && this.onStretch) {
          // longer: new frames (copies), each one can be changed on its own
          this.onStretch(layer, frameIndex, d - startDuration);
        } else {
          layer.setFrameDuration(frameIndex, d);
          this.onDurationChange();
        }
        this.render();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
  }

  // A frame under the finger: a tap selects it (or, frames being picked,
  // adds it / takes it off). Held and moved: dragged to another tick — with
  // the other picked frames, if it's one of them. Held and let go where it
  // is: picked (a selection of frames starts). A swipe scrolls the strip.
  _wireCellDrag(cell, layer, frameIndex) {
    cell.addEventListener('pointerdown', e => {
      // a touch that stops a flung timeline is only that, not a tap
      if (this._caught) return;
      const frame = layer.frames[frameIndex];
      const selected = layer === this.layerManager.activeLayer && !layer.ended && frameIndex === layer.currentFrameIndex;
      const touchLike = e.pointerType !== 'mouse';
      const scrollEl = this.scrollEl;
      const startX = e.clientX;
      const startY = e.clientY;
      const startScroll = scrollEl ? scrollEl.scrollLeft : 0;
      const downAt = performance.now();
      let lastX = startX;
      let moved = false;
      // pending: not decided yet / held: pressed long enough to drag or
      // pick / drag: lifted / ignore: a swipe of the strip
      let state = 'pending';
      cell.setPointerCapture(e.pointerId);
      // dragged along: the picked frames, if this is one of them
      const group = this.multi?.has(frame) && this.multiLayer === layer
        ? (layer._tlCells || []).filter((c, i) => this.multi.has(layer.frames[i]))
        : [cell];

      // where it starts now (tick)
      let origin = layer.start;
      for (let i = 0; i < frameIndex; i++) origin += layer.frameDurationAt(i);
      const px = this.pxPerTick;
      // the frames carried along, and every frame's tick now (for the preview)
      const dragged = group.length > 1 ? [...this.multi] : [frame];
      const starts = new Map();
      {
        let t = layer.start;
        layer.frames.forEach((f, i) => {
          starts.set(f, { t, cell: layer._tlCells?.[i] });
          t += f.duration;
        });
      }
      const draggedSet = new Set(dragged);
      const firstDragged = dragged.reduce((a, f) => (starts.get(f).t < starts.get(a).t ? f : a));
      const blockStart = starts.get(firstDragged).t;
      const blockTicks = dragged.reduce((m, f) => Math.max(m, starts.get(f).t + f.duration), 0) - blockStart;
      // which tick of the frame the finger holds — it lands with that tick
      // under the finger
      const grab = Math.floor((startX - cell.getBoundingClientRect().left) / px);
      let delta = 0; // ticks along, where it would land
      let shown = false;

      const scrollDelta = () => (scrollEl ? scrollEl.scrollLeft - startScroll : 0);

      // the dragged frames follow the finger; the others make room as they
      // would on a drop, and the landing place is outlined
      const updateDrag = () => {
        const shift = lastX - startX + scrollDelta();
        for (const c of group) c.style.transform = `translateX(${shift}px)`;
        const under = Math.floor((lastX - this.innerEl.getBoundingClientRect().left) / px);
        const next = Math.max(-blockStart, under - grab - origin);
        if (next === delta && shown) return;
        delta = next;
        shown = true;
        const plan = delta ? this.planDrop(layer, dragged, delta) : null;
        for (const [f, st] of starts) {
          if (draggedSet.has(f) || !st.cell) continue;
          const to = plan?.get(f);
          st.cell.classList.add('shifting');
          st.cell.style.transform = to == null || to === st.t ? '' : `translateX(${(to - st.t) * px}px)`;
        }
        this._placeDrop(layer._tlRow, plan ? plan.get(firstDragged) : null, blockTicks);
      };

      let autoRaf = 0;
      // near either edge: the strip scrolls, gently
      const autoScroll = () => {
        autoRaf = 0;
        if (state !== 'drag' || !scrollEl) return;
        const r = scrollEl.getBoundingClientRect();
        const zone = 40;
        let v = 0;
        if (lastX < r.left + zone) v = -Math.min(6, Math.ceil((r.left + zone - lastX) / 10));
        else if (lastX > r.right - zone) v = Math.min(6, Math.ceil((lastX - (r.right - zone)) / 10));
        if (v) {
          scrollEl.scrollLeft += v;
          updateDrag();
        }
        autoRaf = requestAnimationFrame(autoScroll);
      };

      const lift = () => {
        state = 'drag';
        this._cellDragging = true;
        for (const c of group) c.classList.add('dragging');
        updateDrag();
        autoRaf = requestAnimationFrame(autoScroll);
      };

      // held: it lifts a little (ready to drag); held longer: ready to be picked
      const holdTimer = touchLike
        ? setTimeout(() => {
          if (state !== 'pending' || moved) return;
          state = 'held';
          this._cellDragging = true; // (the strip mustn't scroll under it now)
          cell.classList.add('held');
        }, HOLD_MS)
        : null;
      const pickTimer = touchLike
        ? setTimeout(() => { if (state === 'held' && !moved) cell.classList.add('pick-ready'); }, SELECT_HOLD_MS)
        : null;

      const onMove = ev => {
        lastX = ev.clientX;
        if (Math.abs(ev.clientX - startX) > DRAG_THRESHOLD || Math.abs(ev.clientY - startY) > DRAG_THRESHOLD) moved = true;
        if (!moved) return;
        if (state === 'held') lift();
        else if (state === 'pending') {
          if (selected && !touchLike) lift();
          // a swipe: the timeline's own swipe handling scrolls it
          else state = 'ignore';
        }
        if (state === 'drag') updateDrag();
      };
      const onUp = ev => {
        clearTimeout(holdTimer);
        clearTimeout(pickTimer);
        cancelAnimationFrame(autoRaf);
        cell.removeEventListener('pointermove', onMove);
        cell.removeEventListener('pointerup', onUp);
        cell.removeEventListener('pointercancel', onUp);
        for (const c of group) {
          c.classList.remove('dragging');
          c.style.transform = '';
        }
        for (const st of starts.values()) {
          if (!st.cell) continue;
          st.cell.classList.remove('shifting');
          st.cell.style.transform = '';
        }
        this._placeDrop(null, null);
        cell.classList.remove('held', 'pick-ready');
        this._cellDragging = false;
        if (ev.type !== 'pointerup') return;
        const shortTap = !moved && performance.now() - downAt < SELECT_HOLD_MS;
        const pickKey = !touchLike && (ev.shiftKey || ev.ctrlKey || ev.metaKey);
        if (state === 'drag') {
          if (!delta) return;
          if (group.length > 1) this.onGroupDrop(layer, dragged, delta);
          else this.onFrameDrop(layer, frameIndex, origin + delta);
        } else if ((state === 'pending' || state === 'held') && !moved) {
          if (pickKey || (!shortTap && touchLike) || (this.multi && this.multiLayer === layer)) this._toggleMulti(layer, frame);
          else this.onSelect(layer, frameIndex);
        }
      };
      cell.addEventListener('pointermove', onMove);
      cell.addEventListener('pointerup', onUp);
      cell.addEventListener('pointercancel', onUp);
    });
  }

  _wireRuler() {
    const tickAt = clientX => {
      const rect = this.innerEl.getBoundingClientRect();
      return Math.max(0, Math.round((clientX - rect.left) / this.pxPerTick));
    };

    this.rulerEl.addEventListener('pointerdown', e => {
      this.rulerEl.setPointerCapture(e.pointerId);
      this.onScrub(tickAt(e.clientX));

      const onMove = ev => this.onScrub(tickAt(ev.clientX));
      const onUp = () => {
        this.rulerEl.removeEventListener('pointermove', onMove);
        this.rulerEl.removeEventListener('pointerup', onUp);
        this.rulerEl.removeEventListener('pointercancel', onUp);
      };
      this.rulerEl.addEventListener('pointermove', onMove);
      this.rulerEl.addEventListener('pointerup', onUp);
      this.rulerEl.addEventListener('pointercancel', onUp);
    });
  }

  // Scrolling by finger is done here, not by the browser. Sideways only a
  // deliberate swipe moves the frames (SWIPE_START), so a tap or a slip of
  // the finger leaves them where they are. Up/down too: let the browser do
  // it and a downward swipe near the bottom of an iPhone screen can set off
  // the system's Reachability (the whole screen slides down).
  // target: the tracks, or the names column (up/down only)
  _wireSwipe(target = this.scrollEl, sideways = true) {
    const el = this.scrollEl;
    let g = null;
    target.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' || g) return;
      if (e.target.closest('.time-ruler')) return; // the ruler scrubs
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, left0: el.scrollLeft, top0: el.scrollTop, axis: null, samples: [] };
    });
    target.addEventListener('pointermove', e => {
      if (!g || e.pointerId !== g.id) return;
      if (this._cellDragging) {
        g = null;
        return;
      }
      const dx = e.clientX - g.x0;
      const dy = e.clientY - g.y0;
      if (!g.axis) {
        if (Math.abs(dy) > VSWIPE_START && Math.abs(dy) > Math.abs(dx)) {
          g.axis = 'y';
          g.y0 = e.clientY;
        } else if (sideways && Math.abs(dx) >= SWIPE_START && Math.abs(dx) >= 2 * Math.abs(dy)) {
          g.axis = 'x';
          g.x0 = e.clientX; // carry on from here, no jump
        } else {
          return;
        }
        this._swiped = true;
      }
      const p = g.axis === 'x' ? e.clientX : e.clientY;
      g.samples.push({ t: e.timeStamp, p });
      if (g.samples.length > 8) g.samples.shift();
      if (g.axis === 'x') {
        el.scrollLeft = g.left0 - (e.clientX - g.x0);
      } else {
        el.scrollTop = g.top0 - (e.clientY - g.y0);
        this.labelListEl.scrollTop = el.scrollTop;
      }
    });
    const end = e => {
      if (!g || e.pointerId !== g.id) return;
      if (g.axis && e.type === 'pointerup') this._fling(g.axis, -fingerSpeed(g.samples, e.timeStamp));
      g = null;
    };
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
    if (!sideways) return;
    // a finger coming down stops a flung timeline (before anything under
    // it sees the touch)
    for (const t of [this.scrollEl, this.labelListEl]) {
      t.addEventListener('pointerdown', () => { this._caught = this._stopFling(); }, true);
    }
    // the names column: a swipe over a name, or a touch that stopped the
    // timeline, isn't a tap on it
    this.labelListEl.addEventListener('pointerdown', () => { this._swiped = false; }, true);
    this.labelListEl.addEventListener('click', e => {
      if (!this._swiped && !this._caught) return;
      this._swiped = false;
      this._caught = false;
      e.stopPropagation();
    }, true);
    this._wireSwipe(this.labelListEl, false);
    // mouse / trackpad: sideways (or shift) wheel
    el.addEventListener('wheel', e => {
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (!d) return;
      e.preventDefault();
      el.scrollLeft += d;
    }, { passive: false });
  }

  _stopFling() {
    if (!this._flingRaf) return false;
    cancelAnimationFrame(this._flingRaf);
    this._flingRaf = 0;
    return true;
  }

  // keeps the timeline going after the finger let go, slowing down until
  // it stops (or hits an end). v: scroll speed, px/ms
  _fling(axis, v) {
    this._stopFling();
    if (Math.abs(v) < 0.2) return;
    const el = this.scrollEl;
    const max = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    let pos = axis === 'x' ? el.scrollLeft : el.scrollTop;
    let last = performance.now();
    const step = now => {
      const dt = Math.min(32, now - last);
      last = now;
      pos += v * dt;
      const atEnd = pos <= 0 || pos >= max;
      pos = Math.max(0, Math.min(max, pos));
      if (axis === 'x') {
        el.scrollLeft = pos;
      } else {
        el.scrollTop = pos;
        this.labelListEl.scrollTop = pos;
      }
      v *= FLING_DECAY ** dt;
      if (atEnd || Math.abs(v) < 0.02) {
        this._flingRaf = 0;
        return;
      }
      this._flingRaf = requestAnimationFrame(step);
    };
    this._flingRaf = requestAnimationFrame(step);
  }

  // a scrollbar under the tracks: the thumb shows which part of the
  // animation is in view; drag it to move along, tap the bar to jump there
  _makeScrollbar() {
    const el = this.scrollEl;
    const bar = document.createElement('div');
    bar.className = 'track-scrollbar';
    const thumb = document.createElement('div');
    thumb.className = 'track-scrollbar-thumb';
    bar.appendChild(thumb);
    el.closest('.tracks-container').after(bar);
    this.scrollbarEl = bar;
    this.thumbEl = thumb;

    el.addEventListener('scroll', () => this._updateScrollbar(), { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this._updateScrollbar());
      ro.observe(el);
      ro.observe(this.innerEl);
    }

    // scroll px per bar px
    const ratio = () => el.scrollWidth / Math.max(1, bar.clientWidth);
    bar.addEventListener('pointerdown', e => {
      e.preventDefault();
      this._stopFling();
      bar.setPointerCapture(e.pointerId);
      const r = thumb.getBoundingClientRect();
      // a tap beside the thumb brings that part into view first
      if (e.clientX < r.left || e.clientX > r.right) {
        const br = bar.getBoundingClientRect();
        el.scrollLeft = (e.clientX - br.left - bar.clientLeft) * ratio() - el.clientWidth / 2; // (from inside its left border)
      }
      const x0 = e.clientX;
      const s0 = el.scrollLeft;
      thumb.classList.add('active');
      const onMove = ev => { el.scrollLeft = s0 + (ev.clientX - x0) * ratio(); };
      const onUp = () => {
        thumb.classList.remove('active');
        bar.removeEventListener('pointermove', onMove);
        bar.removeEventListener('pointerup', onUp);
        bar.removeEventListener('pointercancel', onUp);
      };
      bar.addEventListener('pointermove', onMove);
      bar.addEventListener('pointerup', onUp);
      bar.addEventListener('pointercancel', onUp);
    });
  }

  _updateScrollbar() {
    if (!this.thumbEl) return;
    const el = this.scrollEl;
    const w = this.scrollbarEl.clientWidth;
    const total = Math.max(1, el.scrollWidth);
    const thumbW = Math.max(28, Math.min(w, (el.clientWidth / total) * w));
    const maxScroll = el.scrollWidth - el.clientWidth;
    const x = maxScroll > 0 ? (el.scrollLeft / maxScroll) * (w - thumbW) : 0;
    this.thumbEl.style.width = `${thumbW}px`;
    this.thumbEl.style.transform = `translateX(${x}px)`;
    this.scrollbarEl.classList.toggle('idle', maxScroll <= 0);
  }
}

// how fast the finger was moving when it let go (px/ms along the swipe;
// 0 if it had stopped first)
function fingerSpeed(samples, now) {
  const last = samples[samples.length - 1];
  if (!last || now - last.t > 60) return 0;
  const first = samples.find(s => last.t - s.t <= 100) ?? last;
  const dt = last.t - first.t;
  return dt > 0 ? (last.p - first.p) / dt : 0;
}
