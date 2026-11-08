// The background thread: pixel work that would otherwise hold up the
// page (the fill, a transform's ✓, picture hashes). Messages come from
// Compute.js: { id, op, args } in, { id, result } or { id, error } out.
// The work itself is the Rust module (wasmCore.js) where it loads, else
// the same in JavaScript.

import { floodFillPixels } from './floodFill.js';
import { warpPixels } from './Warp.js';
import { hashBytes } from './hash.js';
import { OPS } from './computeOps.js';
import { loadWasmCore } from './wasmCore.js';

let impl = { floodFillPixels, warpPixels, hashBytes };

self.onmessage = async e => {
  const { id, op, args } = e.data;
  try {
    const { result, transfer } = await OPS[op](args, impl);
    self.postMessage({ id, result }, transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};

// loaded (with Rust or without): the page can start sending work
loadWasmCore().then(core => {
  if (core) impl = core;
  self.postMessage({ ready: true, engine: core ? 'rust' : 'js' });
});
