// Diagnostics while testing on a phone. When the app is run by the dev
// server (dev_server.py: POST __log → artist-log.txt) entries are kept in
// memory, copied to localStorage at most once a second (and when the page
// is hidden), and dropped once the server confirmed them — so what happened
// right before a crash is sent on the next load. Copying the whole buffer
// on every entry made the log itself stall the page. Anywhere else (the
// real site) nothing is logged at all.

const KEY = 'artist-debug-log';
const MAX_LINES = 3000;
const FLUSH_MS = 1500;
const PERSIST_MS = 1000;
const HEARTBEAT_MS = 1000;

const sid = Math.random().toString(36).slice(2, 7);
// next to the page, so it works from a sub-folder too
const LOG_URL = new URL('__log', location.href).href;
// is the dev server there: until it's known, entries are kept; once it's
// known not to be, logging stops
let enabled = null;
const probe = fetch(LOG_URL, { cache: 'no-store' })
  .then(r => { enabled = r.status === 204; })
  .catch(() => { enabled = false; })
  .then(() => {
    if (enabled) watchFrames();
    if (!enabled) {
      pending = [];
      try {
        localStorage.removeItem(KEY);
      } catch {
        // storage unavailable
      }
    }
  });
const t0 = performance.now();
let stateProvider = null;
let flushTimer = 0;
let flushing = false;

function readStored() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '[]');
  } catch {
    return [];
  }
}

// not sent yet: what a previous session left, then this one's
let pending = readStored();
let persistTimer = 0;

function persist() {
  clearTimeout(persistTimer);
  persistTimer = 0;
  if (pending.length > MAX_LINES) pending = pending.slice(-MAX_LINES);
  try {
    localStorage.setItem(KEY, JSON.stringify(pending));
  } catch {
    // storage full / unavailable — the live send still goes out
  }
}

function persistSoon() {
  if (!persistTimer) persistTimer = setTimeout(persist, PERSIST_MS);
}

export function dlog(type, data = {}) {
  if (enabled === false) return;
  let json;
  try {
    json = JSON.stringify(data);
  } catch {
    json = '"?"';
  }
  pending.push(`${sid} +${Math.round(performance.now() - t0)}ms ${type} ${json}`);
  persistSoon();
  if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
}

async function flush() {
  flushTimer = 0;
  await probe;
  if (!enabled) return;
  if (flushing) {
    flushTimer = setTimeout(flush, FLUSH_MS);
    return;
  }
  const all = pending;
  if (!all.length) return;
  // a part at a time: a keepalive request may carry at most 64 KB — one
  // big body fails every time, and the log never leaves the phone
  const lines = [];
  let size = 0;
  for (const l of all) {
    if (lines.length && size + l.length > 48000) break;
    lines.push(l);
    size += l.length + 1;
  }
  flushing = true;
  try {
    const res = await fetch(LOG_URL, { method: 'POST', body: lines.join('\n'), keepalive: size < 60000 });
    if (res.ok) {
      // drop what was sent; keep anything logged meanwhile
      pending = pending.slice(lines.length);
      persistSoon();
      if (pending.length && !flushTimer) flushTimer = setTimeout(flush, 50);
    }
  } catch {
    // server down — keep them for later
  } finally {
    flushing = false;
  }
}

// called once a second; returns an object to log (view, memory, ...)
export function setStateProvider(fn) {
  stateProvider = fn;
}

// ---- timings ----

// one operation: logged as `perf` { op, ms, ...data }; t0 from performance.now()
export function perf(op, t0, data = {}) {
  if (enabled === false) return;
  dlog('perf', { op, ms: Math.round(performance.now() - t0), ...data });
}

// something that happens many times a second (a render, a finger move, a
// playback tick): summed up, logged once a second as `perf-sec`
// { name: [count, average ms, worst ms] }
const sums = new Map();
export function perfAdd(name, ms) {
  if (enabled === false) return;
  let a = sums.get(name);
  if (!a) sums.set(name, (a = { n: 0, sum: 0, max: 0 }));
  a.n++;
  a.sum += ms;
  if (ms > a.max) a.max = ms;
}

function flushSums() {
  if (!sums.size) return;
  const out = {};
  for (const [name, a] of sums) out[name] = [a.n, +(a.sum / a.n).toFixed(1), Math.round(a.max)];
  sums.clear();
  dlog('perf-sec', out);
}

// what the app is doing (drawing, playing, …) — for the stalls below
let contextProvider = null;
export function setPerfContext(fn) {
  contextProvider = fn;
}

// stalls: the screen not refreshed for over 50 ms (a frame should take
// ~16) — counted per second with what was going on, logged as `jank`
let jank = null;
// the page was hidden since the last frame: the next gap is that, not a stall
let wasHidden = false;
// longer than this the page was asleep (screen locked, app switched — not
// always told), not stuck
const ASLEEP_MS = 5000;
function watchFrames() {
  let last = performance.now();
  const tick = now => {
    const gap = now - last;
    last = now;
    const skip = wasHidden || gap > ASLEEP_MS;
    wasHidden = false;
    // a hidden page doesn't refresh at all — that's not a stall
    if (gap > 50 && !skip && document.visibilityState === 'visible') {
      let ctx = '';
      try {
        ctx = contextProvider ? contextProvider() : '';
      } catch {
        // no context
      }
      jank ??= { n: 0, worst: 0, total: 0, ctx: {} };
      jank.n++;
      jank.total += gap;
      jank.worst = Math.max(jank.worst, gap);
      jank.ctx[ctx] = (jank.ctx[ctx] || 0) + 1;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function flushJank() {
  if (!jank) return;
  dlog('jank', { n: jank.n, worst: Math.round(jank.worst), total: Math.round(jank.total), ctx: jank.ctx });
  jank = null;
}

// what the page itself can see: every canvas in the document
export function domCanvasStats() {
  let n = 0;
  let px = 0;
  for (const c of document.getElementsByTagName('canvas')) {
    n++;
    px += c.width * c.height;
  }
  return { n, mpx: +(px / 1e6).toFixed(1) };
}

if (pending.length) dlog('previous-session-tail-above', { lines: pending.length });
dlog('start', {
  ua: navigator.userAgent,
  dpr: window.devicePixelRatio,
  screen: [screen.width, screen.height],
  inner: [innerWidth, innerHeight],
  standalone: Boolean(navigator.standalone),
  mem: navigator.deviceMemory ?? null,
});

addEventListener('error', e => dlog('error', { msg: e.message, src: `${e.filename}:${e.lineno}:${e.colno}`, stack: e.error?.stack?.slice(0, 600) }));
addEventListener('unhandledrejection', e => dlog('rejection', { msg: String(e.reason?.message ?? e.reason), stack: e.reason?.stack?.slice(0, 600) }));
addEventListener('pagehide', () => {
  dlog('pagehide');
  persist();
});
// which buttons get pressed (finger down / up and whether a click followed)
for (const type of ['pointerup', 'click']) {
  addEventListener(type, e => {
    const btn = e.target.closest?.('button');
    if (btn) dlog(type === 'click' ? 'btn-click' : 'btn-up', { id: btn.id || btn.dataset.icon || btn.textContent.slice(0, 20) });
  }, true);
}
document.addEventListener('visibilitychange', () => {
  wasHidden = true;
  dlog('visibility', { state: document.visibilityState });
  // the app may be killed in the background — keep what's not sent yet
  if (document.visibilityState === 'hidden') persist();
});

// state once a second — only when it changed (or every 30 s), so a phone
// left idle doesn't push the lines from before a crash out of the buffer
let lastState = '';
let lastStateAt = 0;
setInterval(() => {
  if (enabled === false) return;
  flushSums();
  flushJank();
  let state = {};
  try {
    state = stateProvider ? stateProvider() : {};
  } catch (e) {
    state = { providerError: e.message };
  }
  const json = JSON.stringify({ ...state, canvases: domCanvasStats() });
  if (json === lastState && performance.now() - lastStateAt < 30000) return;
  lastState = json;
  lastStateAt = performance.now();
  dlog('hb', JSON.parse(json));
}, HEARTBEAT_MS);
