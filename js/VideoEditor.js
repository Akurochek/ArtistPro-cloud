// The first step of a video import: which piece of it, which part of its
// picture, how fast — seen as it will be. The video plays in a loop over
// the chosen piece; under it a strip of its pictures with a handle at each
// end. Placing it on the canvas comes after (VideoPlacement.js).

import { openVideo, seekTo, sampleCount } from './VideoImport.js';
import { setIcon } from './Icons.js';

const TICKS = 12; // the animation's ticks a second
const APPROX_FRAME_KB = 300; // typical JPEG frame at ~1080x1920
const WARN_FRAMES = 360;
const LONG_S = 20; // a longer video starts with only
const FIRST_S = 10; // this much of it chosen
const NUDGE_S = 1 / TICKS;
const EDGE = 26; // px around a crop edge / a trim handle that take hold of it
const MIN_CROP = 40; // px on screen
const FULL = { x: 0, y: 0, w: 1, h: 1 };

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function fmtTime(s) {
  const t = Math.round(s * 10);
  return `${Math.floor(t / 600)}:${String(Math.floor((t % 600) / 10)).padStart(2, '0')},${t % 10}`;
}

// a video's frame rate from the shortest gap between its pictures: the
// usual one nearest to it
const USUAL_FPS = [10, 12, 15, 20, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
function rateOf(gap) {
  const near = USUAL_FPS.reduce((a, b) => (Math.abs(b * gap - 1) < Math.abs(a * gap - 1) ? b : a));
  return Math.abs(near * gap - 1) < 0.05 ? near : 1 / gap;
}

// a crop rectangle resized by the edges held ({ l, r, t, b }) to point pt,
// inside W x H; ratio: width / height to keep, or 0
export function resizeCrop(c, held, pt, W, H, ratio, min = MIN_CROP) {
  let { x, y, w, h } = c;
  if (!ratio) {
    const r = x + w;
    const b = y + h;
    if (held.l) { x = clamp(pt.x, 0, Math.max(0, r - min)); w = r - x; }
    if (held.r) w = clamp(pt.x, Math.min(W, x + min), W) - x;
    if (held.t) { y = clamp(pt.y, 0, Math.max(0, b - min)); h = b - y; }
    if (held.b) h = clamp(pt.y, Math.min(H, y + min), H) - y;
    return { x, y, w, h };
  }
  // the opposite edge stays; with only one held, the other way grows from
  // the middle
  const ax = held.l ? x + w : held.r ? x : x + w / 2;
  const ay = held.t ? y + h : held.b ? y : y + h / 2;
  const sideX = held.l || held.r;
  const sideY = held.t || held.b;
  const roomX = held.l ? ax : held.r ? W - ax : 2 * Math.min(ax, W - ax);
  const roomY = held.t ? ay : held.b ? H - ay : 2 * Math.min(ay, H - ay);
  const wantX = sideX ? (held.l ? ax - pt.x : pt.x - ax) : 0;
  const wantY = sideY ? (held.t ? ay - pt.y : pt.y - ay) * ratio : 0;
  const most = Math.min(roomX, roomY * ratio);
  w = clamp(Math.max(wantX, wantY), Math.min(most, min), most);
  h = w / ratio;
  return {
    x: held.l ? ax - w : held.r ? ax : ax - w / 2,
    y: held.t ? ay - h : held.b ? ay : ay - h / 2,
    w,
    h,
  };
}

// resolves with { start, end, step (s of video per frame), ticks (of the
// animation per frame), crop, traceMode, … } or null
// if cancelled. crop: { x, y, w, h } as parts of the picture, or null — all
// of it. before: what an earlier call gave (back from the placing step)
export function openVideoEditor(opened, file, { canvasRatio, before = null }) {
  const { video, duration, width: vw, height: vh } = opened;
  const $ = id => document.getElementById(id);
  const root = $('videoEditor');
  const stage = $('veStage');
  const cropEl = $('veCrop');
  const playBtn = $('vePlayBtn');
  const strip = $('veStrip');
  const pics = $('vePics');
  const windowEl = $('veWindow');
  const headEl = $('veHead');
  const zoomBtn = $('veZoomBtn');
  const okBtn = $('veOkBtn');
  const traceBtn = $('veTraceBtn');

  const s = {
    start: 0,
    end: duration > LONG_S ? FIRST_S : duration,
    fps: 12, // or 'all': every picture of the video, one a tick (slower
    // than it was, when it has more than 12 a second)
    speed: 1,
    crop: null,
    cropMode: 'all', // 'all' | 'free' | 'canvas'
    traceMode: true,
    ...before,
  };
  let own = before?.own ?? 0; // the video's own frame rate, once it's known
  const step = () => (s.fps === 'all' ? 1 / Math.max(TICKS, own || 30) : s.speed / s.fps);
  const ticks = () => (s.fps === 'all' ? 1 : TICKS / s.fps);
  // how fast it's watched: as it will go
  const pace = () => (step() * TICKS) / ticks();
  const minLen = () => Math.min(duration, step());
  let shown = { a: 0, b: duration }; // the stretch of time the strip shows
  let closed = false;
  const off = []; // undoes every listener
  const on = (el, type, fn, opts) => {
    el.addEventListener(type, fn, opts);
    off.push(() => el.removeEventListener(type, fn, opts));
  };

  // ---- the picture ----

  // The <video> stays where it is in the page (moved, Safari may drop its
  // picture) and is only laid over the stage
  const hiddenCss = video.style.cssText;
  let box = { x: 0, y: 0, w: 1, h: 1 }; // the picture on screen
  let at = { x: 0, y: 0 }; // and in the stage
  function layout() {
    const r = stage.getBoundingClientRect();
    const pad = 14; // (room for the crop's edges)
    const k = Math.min((r.width - 2 * pad) / vw, (r.height - 2 * pad) / vh);
    const w = Math.max(1, vw * k);
    const h = Math.max(1, vh * k);
    box = { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, w, h };
    video.style.cssText = `position:fixed;left:${box.x}px;top:${box.y}px;width:${w}px;height:${h}px;object-fit:fill;z-index:101;pointer-events:none;`;
    $('veTouch').style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;`;
    at = { x: box.x - r.left, y: box.y - r.top };
    showCrop();
    showTrim();
  }

  // seeks one at a time: while one runs only the latest wish is kept
  let wish = null;
  function pump() {
    if (closed || wish === null || video.seeking) return;
    const t = wish;
    wish = null;
    if (Math.abs(video.currentTime - t) > 1e-3) video.currentTime = t;
  }
  function seek(t) {
    wish = clamp(t, 0, Math.max(0, duration - 0.001));
    headAt = wish;
    showHead();
    pump();
  }
  on(video, 'seeked', pump);

  let playing = false;
  let headAt = s.start;
  let raf = 0;
  function setPlaying(p) {
    playing = p;
    setIcon(playBtn, p ? 'pause' : 'play');
    playBtn.title = p ? 'Пауза' : 'Смотреть';
    cancelAnimationFrame(raf);
    if (!p) {
      video.pause();
      return;
    }
    video.playbackRate = pace();
    if (headAt < s.start || headAt > s.end - 0.05) seek(s.start);
    video.play().catch(() => { if (!closed && playing) setPlaying(false); });
    raf = requestAnimationFrame(tick);
  }
  function tick() {
    if (closed || !playing) return;
    if (!video.seeking && wish === null) {
      headAt = video.currentTime;
      if (headAt >= s.end - 0.01 || video.ended) {
        seek(s.start);
        if (video.paused) video.play().catch(() => {});
      }
      showHead();
    }
    raf = requestAnimationFrame(tick);
  }
  on(playBtn, 'click', () => setPlaying(!playing));

  // ---- cropping ----

  const cropPx = () => {
    const c = s.crop ?? FULL;
    return { x: c.x * box.w, y: c.y * box.h, w: c.w * box.w, h: c.h * box.h };
  };
  function showCrop() {
    const c = cropPx();
    cropEl.style.cssText = `left:${at.x + c.x}px;top:${at.y + c.y}px;width:${c.w}px;height:${c.h}px;`;
    for (const b of $('veCropMode').children) mark(b, b.dataset.v === s.cropMode);
  }
  function setCropMode(mode) {
    s.cropMode = mode;
    if (mode === 'all') s.crop = null;
    if (mode === 'canvas') {
      // the biggest one of the canvas's shape, about the middle of what was
      const k = (canvasRatio * vh) / vw; // its w / h, in parts of the picture
      const w = Math.min(1, k);
      const h = w / k;
      const c = s.crop ?? FULL;
      s.crop = { x: clamp(c.x + c.w / 2 - w / 2, 0, 1 - w), y: clamp(c.y + c.h / 2 - h / 2, 0, 1 - h), w, h };
    }
    showCrop();
  }
  let hold = null; // { id, held, from, c, moved }
  on($('veTouch'), 'pointerdown', e => {
    if (!e.isPrimary) return;
    e.preventDefault();
    const c = cropPx();
    const x = e.clientX - box.x;
    const y = e.clientY - box.y;
    const ex = Math.min(EDGE, c.w / 3);
    const ey = Math.min(EDGE, c.h / 3);
    const near = x > c.x - EDGE && x < c.x + c.w + EDGE && y > c.y - EDGE && y < c.y + c.h + EDGE;
    const held = near
      ? { l: x < c.x + ex, r: x > c.x + c.w - ex, t: y < c.y + ey, b: y > c.y + c.h - ey }
      : {};
    hold = { id: e.pointerId, held, edge: Object.values(held).some(Boolean), near, from: { x, y }, c, moved: false };
    $('veTouch').setPointerCapture(e.pointerId);
  });
  on($('veTouch'), 'pointermove', e => {
    if (hold?.id !== e.pointerId) return;
    const dx = e.clientX - box.x - hold.from.x;
    const dy = e.clientY - box.y - hold.from.y;
    if (!hold.moved && Math.hypot(dx, dy) < 6) return;
    hold.moved = true;
    const { c, held } = hold;
    let n;
    if (hold.edge) {
      // (from where the edge was, not from the finger: it doesn't jump)
      const pt = { x: (held.l ? c.x : c.x + c.w) + dx, y: (held.t ? c.y : c.y + c.h) + dy };
      if (s.cropMode === 'all') s.cropMode = 'free';
      n = resizeCrop(c, held, pt, box.w, box.h, s.cropMode === 'canvas' ? canvasRatio : 0);
    } else if (hold.near && s.crop) {
      n = { ...c, x: clamp(c.x + dx, 0, box.w - c.w), y: clamp(c.y + dy, 0, box.h - c.h) };
    } else return;
    s.crop = { x: n.x / box.w, y: n.y / box.h, w: n.w / box.w, h: n.h / box.h };
    showCrop();
  });
  const letGo = e => {
    if (hold?.id !== e.pointerId) return;
    // just a tap: play / pause
    if (!hold.moved && e.type === 'pointerup') setPlaying(!playing);
    hold = null;
  };
  on($('veTouch'), 'pointerup', letGo);
  on($('veTouch'), 'pointercancel', letGo);

  // ---- the strip ----

  const span = () => shown.b - shown.a;
  const xOf = t => ((t - shown.a) / span()) * pics.clientWidth;
  function showHead() {
    const x = xOf(headAt);
    headEl.style.transform = `translateX(${clamp(x, 0, pics.clientWidth)}px)`;
    headEl.style.visibility = headAt >= shown.a - 0.01 && headAt <= shown.b + 0.01 ? '' : 'hidden';
  }
  function showTrim() {
    const W = pics.clientWidth;
    const a = clamp(xOf(s.start), 0, W);
    const b = clamp(xOf(s.end), 0, W);
    windowEl.style.left = `${a}px`;
    windowEl.style.width = `${Math.max(0, b - a)}px`;
    $('veStartLabel').textContent = fmtTime(s.start);
    $('veEndLabel').textContent = fmtTime(s.end);
    const n = sampleCount(s.start, s.end, step());
    const mb = Math.max(1, Math.round((n * APPROX_FRAME_KB) / 1024));
    const info = $('veInfo');
    info.textContent = `${((n * ticks()) / TICKS).toFixed(1).replace('.', ',')} с · кадров: ${n} · ≈ ${mb} МБ`;
    info.classList.toggle('warn', n > WARN_FRAMES);
    okBtn.disabled = n < 1;
    // looking closer makes sense only for a small part of the video
    const zoomed = span() < duration - 1e-6;
    zoomBtn.style.visibility = zoomed || s.end - s.start < duration * 0.6 ? '' : 'hidden';
    zoomBtn.textContent = zoomed ? 'Всё видео' : 'Крупнее';
    showHead();
  }
  function setStart(t) {
    s.start = clamp(t, 0, s.end - minLen());
    seek(s.start);
    showTrim();
  }
  function setEnd(t) {
    s.end = clamp(t, s.start + minLen(), duration);
    seek(s.end - 0.02);
    showTrim();
  }
  let grip = null; // { id, what: 'start' | 'end' | 'head', dx, wasPlaying }
  on(strip, 'pointerdown', e => {
    if (!e.isPrimary) return;
    e.preventDefault();
    const x = e.clientX - pics.getBoundingClientRect().left;
    const a = xOf(s.start);
    const b = xOf(s.end);
    // the handles stand outside the piece; close together, the side decides
    const da = Math.abs(x - (a - 7));
    const db = Math.abs(x - (b + 7));
    let what = 'head';
    if (Math.min(da, db) < EDGE) what = da < db ? 'start' : 'end';
    // (a piece narrow on screen: its inside can still be scrubbed)
    if (what !== 'head' && x > a + 6 && x < b - 6 && Math.min(x - a, b - x) > 14) what = 'head';
    grip = { id: e.pointerId, what, dx: what === 'start' ? a - x : what === 'end' ? b - x : 0, wasPlaying: playing };
    setPlaying(false);
    strip.setPointerCapture(e.pointerId);
    pull(e);
  });
  function pull(e) {
    const x = e.clientX - pics.getBoundingClientRect().left + grip.dx;
    const t = clamp(shown.a + (x / pics.clientWidth) * span(), shown.a, shown.b);
    if (grip.what === 'start') setStart(t);
    else if (grip.what === 'end') setEnd(t);
    else seek(clamp(t, s.start, s.end));
  }
  on(strip, 'pointermove', e => { if (grip?.id === e.pointerId) pull(e); });
  const drop = e => {
    if (grip?.id !== e.pointerId) return;
    const { wasPlaying, what } = grip;
    grip = null;
    if (what === 'end' && wasPlaying) seek(s.start);
    if (wasPlaying) setPlaying(true);
  };
  on(strip, 'pointerup', drop);
  on(strip, 'pointercancel', drop);

  // one tick at a time, held — on and on
  function stepper(btn, step) {
    let timer = 0;
    let ran = false;
    const stop = () => { clearTimeout(timer); timer = 0; };
    const again = () => { ran = true; step(); timer = setTimeout(again, 90); };
    on(btn, 'pointerdown', () => { ran = false; stop(); timer = setTimeout(again, 400); });
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) on(btn, t, stop);
    on(btn, 'contextmenu', e => e.preventDefault());
    on(btn, 'click', () => {
      if (ran) { ran = false; return; }
      step();
    });
    off.push(stop);
  }
  const still = fn => () => { if (playing) setPlaying(false); fn(); inSight(); };
  // a piece moved out of the zoomed strip: the strip follows
  function inSight() {
    if (s.start >= shown.a && s.end <= shown.b) return;
    shown = { a: Math.min(shown.a, s.start), b: Math.max(shown.b, s.end) };
    showTrim();
    paintStrip();
  }
  stepper($('veStartLess'), still(() => setStart(s.start - NUDGE_S)));
  stepper($('veStartMore'), still(() => setStart(s.start + NUDGE_S)));
  stepper($('veEndLess'), still(() => setEnd(s.end - NUDGE_S)));
  stepper($('veEndMore'), still(() => setEnd(s.end + NUDGE_S)));

  on(zoomBtn, 'click', () => {
    if (span() < duration - 1e-6) shown = { a: 0, b: duration };
    else {
      const len = s.end - s.start;
      const pad = Math.max(len * 0.35, 0.5);
      shown = { a: Math.max(0, s.start - pad), b: Math.min(duration, s.end + pad) };
    }
    showTrim();
    paintStrip();
  });

  // the strip's pictures, from a second copy of the video (the one watched
  // isn't disturbed); without it the strip works, only empty
  let second = null;
  let painting = 0;
  const secondReady = openVideo(file).then(o => {
    if (closed) o.close();
    else second = o;
  }).catch(() => {});
  async function paintStrip() {
    const run = ++painting;
    await secondReady;
    if (run !== painting || closed || !second) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.round(pics.clientWidth * dpr);
    const H = Math.round(pics.clientHeight * dpr);
    if (!W || !H) return;
    pics.width = W; // (cleared)
    pics.height = H;
    const ctx = pics.getContext('2d');
    const n = clamp(Math.round(W / (H * clamp(vw / vh, 0.6, 1.6))), 5, 14);
    const { a, b } = shown;
    const cw = W / n;
    const k = Math.max(cw / vw, H / vh);
    const sw = cw / k;
    const sh = H / k;
    for (let i = 0; i < n; i++) {
      try {
        await seekTo(second.video, Math.min(a + ((i + 0.5) / n) * (b - a), duration - 0.001));
      } catch {
        return;
      }
      if (run !== painting || closed) return;
      ctx.drawImage(second.video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, Math.round(i * cw), 0, Math.ceil(cw), H);
    }
  }

  // ---- the choices ----

  function mark(b, isOn) {
    b.classList.toggle('active', isOn);
    b.setAttribute('aria-pressed', String(isOn));
  }
  function choice(id, get, set) {
    const show = () => { for (const b of $(id).children) mark(b, b.dataset.v === String(get())); };
    for (const b of $(id).children) on(b, 'click', () => { set(b.dataset.v); show(); });
    show();
  }
  choice('veCropMode', () => s.cropMode, setCropMode);
  choice('veSpeed', () => s.speed, v => {
    s.speed = Number(v);
    repace();
  });
  choice('veFps', () => s.fps, v => {
    s.fps = v === 'all' ? v : Number(v);
    repace();
  });
  function repace() {
    // (every picture on a tick of its own: there's no other speed)
    for (const b of $('veSpeed').children) b.disabled = s.fps === 'all';
    video.playbackRate = pace();
    showTrim();
  }
  repace();

  // the frame rate: from the pictures as they're shown
  if (!own && 'requestVideoFrameCallback' in video) {
    let last = null;
    let gap = Infinity;
    let seen = 0;
    const onPicture = (_now, meta) => {
      if (closed) return;
      const d = last === null ? 0 : meta.mediaTime - last;
      last = meta.mediaTime;
      if (playing && d > 0.004 && d < 0.5) {
        seen++;
        if (d < gap * 0.97) {
          gap = d;
          if (seen >= 4) learn();
        } else if (seen === 4) learn();
      }
      if (seen < 60) video.requestVideoFrameCallback(onPicture);
    };
    const learn = () => {
      own = rateOf(gap);
      if (s.fps === 'all') repace();
    };
    video.requestVideoFrameCallback(onPicture);
  }
  mark(traceBtn, s.traceMode);
  on(traceBtn, 'click', () => { s.traceMode = !s.traceMode; mark(traceBtn, s.traceMode); });

  root.classList.add('open');
  root.scrollTop = 0;
  layout();
  paintStrip();
  on(window, 'resize', () => { layout(); paintStrip(); });
  seek(s.start);
  setPlaying(true);

  return new Promise(resolve => {
    const finish = result => {
      closed = true;
      playing = false;
      cancelAnimationFrame(raf);
      video.pause();
      video.playbackRate = 1;
      video.style.cssText = hiddenCss;
      second?.close();
      for (const f of off) f();
      root.classList.remove('open');
      resolve(result);
    };
    on($('veCancelBtn'), 'click', () => finish(null));
    on(okBtn, 'click', () => finish({ ...s, own, step: step(), ticks: ticks() }));
  });
}
