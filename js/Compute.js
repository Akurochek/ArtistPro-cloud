// Runs pixel work on the background thread (compute.worker.js) so the page
// keeps responding meanwhile. Where a worker can't be started, the same
// code (computeOps.js) runs right here instead — slower to the eye, same result.

import { OPS } from './computeOps.js';
import { floodFillPixels } from './floodFill.js';
import { warpPixels } from './Warp.js';
import { hashBytes } from './hash.js';
import { dlog } from './DebugLog.js';

let worker = null;
let ready = null; // resolves true once the worker has loaded, false if it can't
let seq = 0;
const waiting = new Map(); // id -> { resolve, reject }

function startWorker() {
  ready = new Promise(resolve => {
    try {
      worker = new Worker(new URL('./compute.worker.js', import.meta.url), { type: 'module' });
    } catch {
      resolve(false);
      return;
    }
    // (a worker that never says it's there: not waited for forever)
    const timer = setTimeout(() => resolve(false), 5000);
    worker.onmessage = e => {
      if (e.data?.ready) {
        clearTimeout(timer);
        dlog('compute-engine', { engine: e.data.engine });
        resolve(true);
        return;
      }
      const { id, result, error } = e.data;
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      if (error) w.reject(new Error(error));
      else w.resolve(result);
    };
    worker.onerror = () => {
      clearTimeout(timer);
      resolve(false);
      for (const [, w] of waiting) w.reject(new Error('фоновый поток остановился'));
      waiting.clear();
      worker = null;
      ready = Promise.resolve(false);
    };
  });
}

const local = async (op, args) => (await OPS[op](args, { floodFillPixels, warpPixels, hashBytes })).result;

// op: a name in computeOps.js; transfer: buffers in args handed over to the
// worker (unusable here afterwards — pass copies if they're still needed)
export async function compute(op, args, transfer = []) {
  if (!ready) startWorker();
  if (!(await ready)) return local(op, args);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, op, args }, transfer);
  });
}
