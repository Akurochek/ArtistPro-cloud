// What a picture's bytes are, as a short string: two pictures with the
// same bytes get the same key. Names a file on the computer
// (ProjectFormat) and lets frames holding the same picture share it once
// it's decoded (Frame.js).

export { hashBytes } from './hash.js';

const keys = new WeakMap(); // Blob -> key (blobs never change)

// a blob whose key is already known (read back from where it was stored by it)
export function rememberKey(blob, key) {
  keys.set(blob, key);
}

export async function blobKey(blob) {
  let key = keys.get(blob);
  if (!key) {
    // (on the background thread — a big picture takes a while to hash)
    const bytes = await blob.arrayBuffer();
    const { compute } = await import('./Compute.js');
    key = await compute('hash', { bytes }, [bytes]);
    keys.set(blob, key);
  }
  return key;
}
