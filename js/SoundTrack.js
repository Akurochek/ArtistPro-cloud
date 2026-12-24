// The sounds under the frames on the timeline: a row for each lane (clips
// at the same time go one under another), a clip with its waveform. A tap
// picks a clip; held (a mouse: just dragged) it moves; the picked one is
// trimmed by its edges. Everything lands on whole frames.
import { setIcon } from './Icons.js';
import { soundData, loadSound, fadeAt, clipEnd, PEAKS_PER_SEC } from './Sound.js';

const TICKS = 12;
const HOLD_MS = 250;
const MOVED = 8; // px
const LANE = 36; // px, as in the CSS
const LANES_SHOWN = 2;
const snap = t => Math.round(t * TICKS) / TICKS;
const seconds = t => `${t.toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} с`;

export class SoundTrack {
  // onPick(clip | null); onChange(new clip, old clip)
  constructor(timeline, layerManager, { onPick, onChange }) {
    this.timeline = timeline;
    this.lm = layerManager;
    this.onPick = onPick;
    this.onChange = onChange;
    this.pickedId = null;
    this.els = [];
    this.barEl = timeline.scrollEl.closest('.tracks-container');
    timeline.scrollEl.addEventListener('scroll', () => this._wavesSoon(), { passive: true });
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this._wavesSoon()).observe(timeline.scrollEl);
  }

  get picked() {
    return this.lm.sounds.find(c => c.id === this.pickedId) ?? null;
  }

  pick(id) {
    if (this.pickedId === id) return;
    this.pickedId = id;
    for (const el of this.els) el.classList.toggle('picked', el._clip.id === id);
    this.onPick(this.picked);
  }

  // which row each clip is in: its own, or the next one free
  _lanes() {
    const lanes = [];
    const of = new Map();
    for (const c of this.lm.sounds) {
      let n = c.lane || 0;
      while (lanes[n]?.some(o => o.at < clipEnd(c) - 1e-6 && c.at < clipEnd(o) - 1e-6)) n++;
      (lanes[n] ??= []).push(c);
      of.set(c, n);
    }
    // (rows nobody is in are left out)
    const used = [...new Set(of.values())].sort((a, b) => a - b);
    return { count: used.length, laneOf: c => used.indexOf(of.get(c)) };
  }

  // after the frames' row (Timeline.render)
  render() {
    const { innerEl, labelListEl } = this.timeline;
    const { count, laneOf } = this._lanes();
    this.barEl.style.setProperty('--sound-h', `${Math.min(LANES_SHOWN, count) * LANE}px`);
    this.els = [];
    const rows = [];
    for (let i = 0; i < count; i++) {
      const label = document.createElement('div');
      label.className = 'track-label sound-label';
      if (!i) {
        setIcon(label, 'music');
        label.append('Звук');
      }
      labelListEl.appendChild(label);
      const row = document.createElement('div');
      row.className = 'track-row sound-row';
      innerEl.appendChild(row);
      rows.push(row);
    }
    for (const c of this.lm.sounds) {
      const el = this._make(c);
      rows[laneOf(c)].appendChild(el);
      this.els.push(el);
    }
    if (this.pickedId && !this.picked) this.pick(null); // (undone)
    else if (this.pickedId) this.onPick(this.picked);
    this._waves();
  }

  _make(clip) {
    const el = document.createElement('div');
    el.className = 'sound-clip' + (clip.id === this.pickedId ? ' picked' : '');
    el._clip = clip;
    el._canvas = document.createElement('canvas');
    const name = document.createElement('span');
    name.className = 'sound-name';
    name.textContent = clip.name;
    el.append(el._canvas, name);
    for (const side of ['left', 'right']) {
      const h = document.createElement('i');
      h.className = `sound-edge ${side}`;
      h._side = side;
      el.appendChild(h);
    }
    this._place(el, clip);
    this._wire(el);
    if (!soundData(clip.blob)) {
      el.classList.add('loading');
      loadSound(clip.blob, { peaks: clip.peaks }).then(() => {
        el.classList.remove('loading');
        this._wavesSoon();
      }, () => {
        el.classList.replace('loading', 'broken');
        name.textContent = `${clip.name} — не открылся`;
      });
    }
    return el;
  }

  _place(el, c) {
    const k = this.timeline.pxPerTick * TICKS;
    el.style.left = `${c.at * k}px`;
    el.style.width = `${c.length * k}px`;
    el._shown = c;
  }

  // ---- the waveforms: only round what's on screen ----

  _wavesSoon() {
    this._raf ||= requestAnimationFrame(() => {
      this._raf = 0;
      this._waves();
    });
  }

  _waves() {
    const { scrollEl, innerEl } = this.timeline;
    const w = scrollEl.clientWidth || 400;
    const left = scrollEl.scrollLeft - innerEl.offsetLeft;
    for (const el of this.els) this._wave(el, left, w);
  }

  _wave(el, left, view) {
    const c = el._shown;
    const data = soundData(c.blob);
    if (!data) return;
    const k = this.timeline.pxPerTick * TICKS; // px a second
    const x = c.at * k;
    const width = c.length * k;
    // what's on screen of it, from its own left edge
    const a = Math.max(0, left - x);
    const b = Math.min(width, left + view - x);
    if (b <= a) return;
    const d = el._drawn;
    if (d && d.c === c && d.k === k && d.a <= a && d.b >= b) return;
    const from = Math.max(0, Math.floor(a - view));
    const to = Math.min(width, Math.ceil(b + view));
    el._drawn = { c, k, a: from, b: to };
    const pr = Math.min(2, window.devicePixelRatio || 1);
    const cv = el._canvas;
    const H = LANE - 6;
    cv.width = Math.max(1, Math.round((to - from) * pr));
    cv.height = H * pr;
    cv.style.width = `${to - from}px`;
    cv.style.left = `${from}px`;
    const g = cv.getContext('2d');
    g.fillStyle = 'rgba(214, 255, 240, 0.85)';
    const { peaks } = data;
    const mid = cv.height / 2;
    g.beginPath();
    for (let i = 0; i < cv.width; i++) {
      const t0 = (from + i / pr) / k; // seconds into the clip
      const p0 = Math.floor((c.offset + t0) * PEAKS_PER_SEC);
      const p1 = Math.max(p0 + 1, Math.ceil((c.offset + t0 + 1 / pr / k) * PEAKS_PER_SEC));
      let m = 0;
      for (let p = p0; p < p1 && p < peaks.length; p++) if (peaks[p] > m) m = peaks[p];
      const h = Math.max(0.5 * pr, Math.min(1, (m / 255) * c.volume * fadeAt(c, c.at + t0)) * (mid - 1));
      g.rect(i, mid - h, 1, h * 2);
    }
    g.fill();
  }

  // ---- by finger ----

  _wire(el) {
    el.addEventListener('pointerdown', e => {
      const tl = this.timeline;
      if (tl._caught) return; // (this touch only stopped the strip)
      const clip = el._clip;
      const isPicked = this.pickedId === clip.id;
      const side = isPicked ? e.target._side : null;
      const { scrollEl } = tl;
      const k = tl.pxPerTick * TICKS;
      const x0 = e.clientX;
      const y0 = e.clientY;
      const s0 = scrollEl.scrollLeft;
      let x = x0;
      let state = 'pending'; // → drag, or ignore (a swipe)
      let now = clip;
      let tip = null;
      let raf = 0;
      el.setPointerCapture(e.pointerId);

      const update = () => {
        const by = (x - x0 + scrollEl.scrollLeft - s0) / k;
        const min = 1 / TICKS;
        if (side === 'left') {
          // not before the file's start, nor the timeline's
          const at = Math.min(clipEnd(clip) - min, Math.max(clip.at - clip.offset, 0, snap(clip.at + by)));
          now = { ...clip, at, offset: clip.offset + at - clip.at, length: clipEnd(clip) - at };
        } else if (side === 'right') {
          const end = Math.min(clip.at + clip.total - clip.offset, Math.max(clip.at + min, snap(clipEnd(clip) + by)));
          now = { ...clip, length: end - clip.at };
        } else {
          now = { ...clip, at: Math.max(0, snap(clip.at + by)) };
        }
        this._place(el, now);
        this._waves();
        tip.textContent = side ? seconds(now.length) : `с ${seconds(now.at)}`;
        const r = el.getBoundingClientRect();
        const v = scrollEl.getBoundingClientRect();
        tip.style.left = `${Math.max(v.left + 30, Math.min(v.right - 30, side === 'right' ? r.right : r.left))}px`;
        tip.style.top = `${r.top}px`;
      };
      // near an edge the strip goes along
      const along = () => {
        const r = scrollEl.getBoundingClientRect();
        const v = x < r.left + 36 ? -5 : x > r.right - 36 ? 5 : 0;
        if (v) {
          scrollEl.scrollLeft += v;
          update();
        }
        raf = requestAnimationFrame(along);
      };
      const lift = () => {
        state = 'drag';
        tl._cellDragging = true;
        el.classList.add('dragging');
        tip = document.createElement('div');
        tip.className = 'tl-resize-tip';
        document.body.appendChild(tip);
        update();
        raf = requestAnimationFrame(along);
      };
      // (an edge is taken at once, and a mouse needn't wait)
      const hold = !side && e.pointerType !== 'mouse' ? setTimeout(() => { if (state === 'pending') lift(); }, HOLD_MS) : 0;
      if (side) lift();

      const onMove = ev => {
        x = ev.clientX;
        if (state === 'pending' && Math.hypot(x - x0, ev.clientY - y0) > MOVED) {
          if (e.pointerType === 'mouse') lift();
          else state = 'ignore';
        }
        if (state === 'drag') update();
      };
      const onUp = ev => {
        clearTimeout(hold);
        cancelAnimationFrame(raf);
        tip?.remove();
        el.classList.remove('dragging');
        tl._cellDragging = false;
        for (const [type, f] of [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]]) el.removeEventListener(type, f);
        const changed = now.at !== clip.at || now.length !== clip.length;
        if (ev.type !== 'pointerup') {
          this._place(el, clip);
          this._waves();
        } else if (state === 'drag' && changed) {
          this.pickedId = clip.id;
          this.onChange(now, clip);
        } else if (state !== 'ignore' && !side) {
          // (put down where it was after a hold: picked as well)
          if (state === 'pending' && isPicked) this.pick(null);
          else this.pick(clip.id);
        }
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
  }
}
