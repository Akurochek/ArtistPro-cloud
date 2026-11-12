// Runs pixel work on the background thread (compute.worker.js) so the page
// keeps responding meanwhile. Where a worker can't be started, the same
// code (computeOps.js) runs right here instead — slower to the eye, same result.

import { OPS } from './computeOps.js';
import { floodFillPixels } from './floodFill.js';
import { warpPixels } from './Warp.js';
import { hashBytes } from './hash.js';
import { dlog } from './DebugLog.js';

let seq = 0;
const waiting = new Map(); // id -> { resolve, reject }

// a background thread: { worker, ready (promise: true once loaded, false if
// it can't), busy (jobs sent, not answered) }
function startWorker(logEngine) {
  const slot = { worker: null, ready: null, busy: 0 };
  slot.ready = new Promise(resolve => {
    try {
      slot.worker = new Worker(new URL('./compute.worker.js', import.meta.url), { type: 'module' });
    } catch {
      resolve(false);
      return;
    }
    // (a worker that never says it's there: not waited for forever)
    const timer = setTimeout(() => resolve(false), 5000);
    slot.worker.onmessage = e => {
      if (e.data?.ready) {
        clearTimeout(timer);
        if (logEngine) dlog('compute-engine', { engine: e.data.engine });
        resolve(true);
        return;
      }
      const { id, result, error } = e.data;
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      slot.busy--;
      if (error) w.reject(new Error(error));
      else w.resolve(result);
    };
    slot.worker.onerror = () => {
      clearTimeout(timer);
      resolve(false);
      for (const [id, w] of waiting) {
        if (w.slot !== slot) continue;
        w.reject(new Error('фоновый поток остановился'));
        waiting.delete(id);
      }
      slot.worker = null;
      slot.ready = Promise.resolve(false);
    };
  });
  return slot;
}

// the main background thread: everything; tile pictures (made and read
// a lot, one by one) are also spread over a few more, so a frame's tiles
// are read side by side — as the browser does with PNG
let main = null;
let tilePool = null;
const TILE_OPS = new Set(['encodeTile', 'decodeTile', 'mergeTile']);

// how many: all the cores but the page's own and the main background
// thread's, at most 5 (a phone has 6)
export function tilePoolSize() {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(1, Math.min(5, cores - 2));
}

function tileSlot() {
  if (!tilePool) {
    const n = tilePoolSize();
    tilePool = [];
    for (let i = 0; i < n; i++) tilePool.push(startWorker(false));
  }
  return tilePool.reduce((a, b) => (b.busy < a.busy ? b : a));
}

const local = async (op, args) => (await OPS[op](args, { floodFillPixels, warpPixels, hashBytes })).result;

// op: a name in computeOps.js; transfer: buffers in args handed over to the
// worker (unusable here afterwards — pass copies if they're still needed)
export async function compute(op, args, transfer = []) {
  if (!main) main = startWorker(true);
  let slot = TILE_OPS.has(op) ? tileSlot() : main;
  if (!(await slot.ready)) {
    slot = main;
    if (!(await slot.ready)) return local(op, args);
  }
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject, slot });
    slot.busy++;
    slot.worker.postMessage({ id, op, args }, transfer);
  });
}
