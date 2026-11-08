import { blobKey, rememberKey } from './BlobKey.js';

const DB_NAME = 'artist-db';
const DB_VERSION = 3;
const STORE = 'projects';
// pictures, one entry each, keyed by a hash of their content (BlobKey) —
// shared by every project (and every frame) that holds the same picture
const BLOBS = 'blobs';

// A project is stored as a small record whose pictures are references
// ({ $blob: key }) to BLOBS. Saving writes only pictures not stored yet,
// so a save after one stroke writes a tile or two, not the whole animation
// again (which took seconds on a phone). A picture is written once and
// never rewritten — Safari would otherwise invalidate the Blob read from
// it while it's still in use — and goes only when no project refers to it
// any more (collectGarbage, run from the home screen).
// Records saved before (version 2) hold their pictures inline; they're
// read as they are and converted by their next save.

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
        store.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise = null;
function db() {
  dbPromise ??= openDB();
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

const isRef = v => v && typeof v === 'object' && typeof v.$blob === 'string' && Object.keys(v).length === 1;

// value with every Blob in it replaced by f(blob) (objects and arrays copied, the rest as is)
function mapBlobs(value, f) {
  if (value instanceof Blob) return f(value);
  if (Array.isArray(value)) return value.map(v => mapBlobs(v, f));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = mapBlobs(value[k], f);
    return out;
  }
  return value;
}

// every { $blob } reference in a stored record
function eachRef(value, f) {
  if (isRef(value)) f(value.$blob);
  else if (Array.isArray(value)) value.forEach(v => eachRef(v, f));
  else if (value && typeof value === 'object' && !(value instanceof Blob)) for (const k of Object.keys(value)) eachRef(value[k], f);
}

// the stored form's references back to Blobs (an inline Blob of an old record stays)
function resolveRefs(value, got) {
  if (isRef(value)) return got.get(value.$blob) ?? null;
  if (Array.isArray(value)) return value.map(v => resolveRefs(v, got));
  if (value && typeof value === 'object' && !(value instanceof Blob)) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = resolveRefs(value[k], got);
    return out;
  }
  return value;
}

// key -> Blob for the given keys (missing ones left out)
function readBlobs(tx, keys) {
  const store = tx.objectStore(BLOBS);
  const got = new Map();
  for (const key of keys) {
    const req = store.get(key);
    req.onsuccess = () => {
      if (req.result instanceof Blob) {
        rememberKey(req.result, key);
        got.set(key, req.result);
      }
    };
  }
  return got;
}

const done = tx => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new Error('запись прервана'));
});

// the home screen's list: name, dates, thumbnail — not the pictures
export async function listProjects() {
  const d = await db();
  const tx = d.transaction([STORE, BLOBS], 'readonly');
  const req = tx.objectStore(STORE).getAll();
  let got = null;
  req.onsuccess = () => {
    got = readBlobs(tx, req.result.filter(r => isRef(r.thumbnail)).map(r => r.thumbnail.$blob));
  };
  await done(tx);
  return req.result
    .map(r => ({ id: r.id, name: r.name, updatedAt: r.updatedAt, thumbnail: isRef(r.thumbnail) ? got.get(r.thumbnail.$blob) ?? null : r.thumbnail ?? null }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// the whole project, its pictures as Blobs. inlinePictures: it's a record
// from before pictures were stored apart (they came inline)
export async function getProject(id) {
  const d = await db();
  const tx = d.transaction([STORE, BLOBS], 'readonly');
  const req = tx.objectStore(STORE).get(id);
  let got = null;
  req.onsuccess = () => {
    if (!req.result) return;
    const keys = new Set();
    eachRef(req.result, k => keys.add(k));
    got = readBlobs(tx, keys);
  };
  await done(tx);
  if (!req.result) return null;
  let inline = false;
  mapBlobs(req.result, b => { inline = true; return b; });
  return { ...resolveRefs(req.result, got), inlinePictures: inline };
}

// saves the record; returns its id (new or existing). Only pictures not
// stored yet are written; the record itself is small
export async function putProject(record) {
  // keys first: hashing reads bytes, and a transaction can't wait for that
  const blobs = new Map(); // key -> Blob
  const keyOf = new Map(); // Blob -> key
  const found = [];
  mapBlobs(record, b => { found.push(b); return b; });
  for (const b of found) {
    if (keyOf.has(b)) continue;
    const key = await blobKey(b);
    keyOf.set(b, key);
    blobs.set(key, b);
  }
  const stored = mapBlobs(record, b => ({ $blob: keyOf.get(b) }));
  delete stored.inlinePictures;
  const d = await db();
  const tx = d.transaction([STORE, BLOBS], 'readwrite');
  const bs = tx.objectStore(BLOBS);
  for (const [key, blob] of blobs) {
    // never over an existing one: the Blob read from it may be in use
    const req = bs.getKey(key);
    req.onsuccess = () => {
      if (req.result === undefined) bs.put(blob, key);
    };
  }
  const put = tx.objectStore(STORE).put(stored);
  await done(tx);
  return put.result;
}

export async function deleteProject(id) {
  const d = await db();
  const tx = d.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(id);
  await done(tx);
}

// a second project with the same contents and its own name — the pictures
// are shared, nothing is copied. Returns the new id
export async function duplicateProject(id, name) {
  const d = await db();
  const tx = d.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  const req = store.get(id);
  let added = null;
  req.onsuccess = () => {
    if (!req.result) return;
    const copy = { ...req.result, name, updatedAt: Date.now() };
    delete copy.id;
    added = store.add(copy);
  };
  await done(tx);
  return added?.result ?? null;
}

// pictures no project refers to any more (strokes undone and saved over,
// deleted projects): removed, all in one transaction so a save can't
// slip in between. Returns how many went
export async function collectGarbage() {
  const d = await db();
  const tx = d.transaction([STORE, BLOBS], 'readwrite');
  const records = tx.objectStore(STORE).getAll();
  const keys = tx.objectStore(BLOBS).getAllKeys();
  let removed = 0;
  const sweep = () => {
    if (records.readyState !== 'done' || keys.readyState !== 'done') return;
    const used = new Set();
    for (const r of records.result) eachRef(r, k => used.add(k));
    const bs = tx.objectStore(BLOBS);
    for (const k of keys.result) {
      if (!used.has(k)) {
        bs.delete(k);
        removed++;
      }
    }
  };
  records.addEventListener('success', sweep);
  keys.addEventListener('success', sweep);
  await done(tx);
  return removed;
}

// Safari keeps a Blob read out of IndexedDB as a reference to the stored
// file — and deletes that file when the record is written again (every
// autosave). The opened project's pictures would then be unreadable ("The
// object can not be found here"): saves and backups fail. So right after a
// project is read, every picture is copied into memory. Returns how many
// couldn't be read (already lost before this point).
export async function detachBlobs(record) {
  let failed = 0;
  const copy = async b => {
    if (!(b instanceof Blob)) return b;
    try {
      return new Blob([await b.arrayBuffer()], { type: b.type });
    } catch {
      failed++;
      return b;
    }
  };
  const tiles = list => Promise.all((list ?? []).map(async t => (t.base ? { ...t, blob: await copy(t.blob), base: await copy(t.base) } : { ...t, blob: await copy(t.blob) })));
  for (const layer of record.layers ?? []) {
    for (const f of layer.frames) {
      if (f.tiles) f.tiles = await tiles(f.tiles);
      if (f.blob) f.blob = await copy(f.blob);
      if (f.guide) f.guide = await tiles(f.guide);
    }
    if (layer.object) layer.object.piece = { ...layer.object.piece, blob: await copy(layer.object.piece.blob) };
    for (const m of layer.motions ?? []) {
      m.piece = { ...m.piece, blob: await copy(m.piece.blob) };
      m.template = await tiles(m.template);
    }
  }
  if (record.backgroundImageBlob) record.backgroundImageBlob = await copy(record.backgroundImageBlob);
  if (record.thumbnail) record.thumbnail = await copy(record.thumbnail);
  return failed;
}
