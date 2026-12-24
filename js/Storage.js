import { blobKey, rememberKey, hashBytes } from './BlobKey.js';

const DB_NAME = 'artist-db';
const DB_VERSION = 4;
const STORE = 'projects';
// pictures, one entry each, keyed by a hash of their content (BlobKey) —
// shared by every project (and every frame) that holds the same picture
const BLOBS = 'blobs';
// a layer's frames, CHUNK at a time, keyed by a hash of their content —
// like the pictures: written once, shared, gone when nothing refers to it
const CHUNKS = 'chunks';
const CHUNK = 256;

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
      if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS);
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
  const tx = d.transaction([STORE, BLOBS, CHUNKS], 'readonly');
  const req = tx.objectStore(STORE).get(id);
  let got = null;
  let record = null;
  let lengths = null; // chunk key -> its frames
  req.onsuccess = () => {
    if (!req.result) return;
    // its layers' frames first (stored apart, a chunk at a time), then the pictures
    readChunks(tx, req.result, (rec, chunks) => {
      record = rec;
      lengths = chunks;
      const keys = new Set();
      eachRef(rec, k => keys.add(k));
      got = readBlobs(tx, keys);
    });
  };
  await done(tx);
  if (!record) return null;
  let inline = false;
  mapBlobs(record, b => { inline = true; return b; });
  const out = { ...resolveRefs(record, got), inlinePictures: inline };
  // the chunks just read are stored already: their frame records known as
  // such (the first save after opening then writes nothing it needn't)
  out.layers?.forEach((l, i) => {
    const keys = req.result.layers?.[i]?.chunks;
    if (!keys || !Array.isArray(l.frames)) return;
    let at = 0;
    for (const key of keys) {
      const frames = l.frames.slice(at, at += lengths?.get(key)?.length ?? 0);
      if (frames.length) chunkMemo.set(frames[0], { frames, key });
    }
  });
  return out;
}

// the record with each layer's frames put back together from its chunks
// (in the same transaction), then then(record)
function readChunks(tx, rec, then) {
  const keys = [...new Set((rec.layers ?? []).flatMap(l => l.chunks ?? []))];
  if (!keys.length) {
    then(rec);
    return;
  }
  const store = tx.objectStore(CHUNKS);
  const chunks = new Map();
  let left = keys.length;
  for (const key of keys) {
    const r = store.get(key);
    r.onsuccess = () => {
      chunks.set(key, r.result ?? []);
      if (--left) return;
      then({
        ...rec,
        layers: rec.layers.map(l => {
          if (!l.chunks) return l;
          const { chunks: list, ...rest } = l;
          return { ...rest, frames: list.flatMap(k => chunks.get(k) ?? []) };
        }),
      }, chunks);
    };
  }
}

// what's known stored: a chunk's first frame record -> { frames, key } —
// the frames records come back the same objects while unchanged
// (ProjectLayers.js), so an unchanged chunk is recognised without
// looking inside it
const chunkMemo = new WeakMap();

// the stored chunk whose frames are exactly those from `at` on, or null
function chunkAt(frames, at) {
  const m = chunkMemo.get(frames[at]);
  if (!m || at + m.frames.length > frames.length) return null;
  for (let i = 0; i < m.frames.length; i++) if (m.frames[i] !== frames[at + i]) return null;
  return m;
}

// a layer's frames as chunks [{ frames, key }] (key null: still to store).
// The stored ones are found wherever they are now — a frame added near the
// start moves an hour's worth of others, and only the chunk it went into is
// written again
function chunksOf(frames) {
  const list = [];
  let from = 0; // of what isn't stored
  const flush = to => {
    for (; from < to; from += CHUNK) list.push({ frames: frames.slice(from, Math.min(to, from + CHUNK)), key: null });
    from = to;
  };
  for (let i = 0; i < frames.length;) {
    const m = chunkAt(frames, i);
    if (!m) {
      i++;
      continue;
    }
    flush(i);
    list.push({ frames: m.frames, key: m.key });
    from = i += m.frames.length;
  }
  flush(frames.length);
  // (after very many small changes: too many little ones, cut anew)
  if (list.length <= 32 + (2 * frames.length) / CHUNK) return list;
  list.length = 0;
  from = 0;
  flush(frames.length);
  return list;
}

// saves the record; returns its id (new or existing). Only pictures not
// stored yet are written; the record itself is small
export async function putProject(record) {
  // each layer's frames as chunks: unchanged ones (most) only referred to
  const fresh = []; // { frames, key: null } still to store
  const layerChunks = (record.layers ?? []).map(layer => {
    if (!Array.isArray(layer.frames) || !layer.frames.length || layer.kind === 'object') return null;
    const list = chunksOf(layer.frames);
    for (const c of list) if (!c.key) fresh.push(c);
    return list;
  });
  const top = {
    ...record,
    layers: (record.layers ?? []).map((layer, i) => {
      if (!layerChunks[i]) return layer;
      const { frames, ...rest } = layer;
      return { ...rest, chunks: layerChunks[i] };
    }),
  };
  // keys first: hashing reads bytes, and a transaction can't wait for that
  const blobs = new Map(); // key -> Blob
  const keyOf = new Map(); // Blob -> key
  const found = [];
  const seek = v => mapBlobs(v, b => { found.push(b); return b; });
  seek({ ...top, layers: top.layers.map(l => (l.chunks ? { ...l, chunks: null } : l)) });
  for (const c of fresh) seek(c.frames);
  for (const b of found) {
    if (keyOf.has(b)) continue;
    const key = await blobKey(b);
    keyOf.set(b, key);
    blobs.set(key, b);
  }
  const ref = b => ({ $blob: keyOf.get(b) });
  const enc = new TextEncoder();
  const chunkValues = new Map(); // key -> stored frames
  for (const c of fresh) {
    const stored = mapBlobs(c.frames, ref);
    c.key = `c${hashBytes(enc.encode(JSON.stringify(stored)))}`;
    chunkValues.set(c.key, stored);
  }
  const stored = mapBlobs(
    { ...top, layers: top.layers.map(l => (l.chunks ? { ...l, chunks: null } : l)) },
    ref,
  );
  stored.layers = stored.layers.map((l, i) => (layerChunks[i] ? { ...l, chunks: layerChunks[i].map(c => c.key) } : l));
  delete stored.inlinePictures;
  const d = await db();
  const tx = d.transaction([STORE, BLOBS, CHUNKS], 'readwrite');
  const bs = tx.objectStore(BLOBS);
  for (const [key, blob] of blobs) {
    // never over an existing one: the Blob read from it may be in use
    const req = bs.getKey(key);
    req.onsuccess = () => {
      if (req.result === undefined) bs.put(blob, key);
    };
  }
  const cs = tx.objectStore(CHUNKS);
  for (const [key, value] of chunkValues) {
    const req = cs.getKey(key);
    req.onsuccess = () => {
      if (req.result === undefined) cs.put(value, key);
    };
  }
  const put = tx.objectStore(STORE).put(stored);
  await done(tx);
  for (const c of fresh) chunkMemo.set(c.frames[0], { frames: c.frames, key: c.key });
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
  const tx = d.transaction([STORE, BLOBS, CHUNKS], 'readwrite');
  let removed = 0;
  const records = tx.objectStore(STORE).getAll();
  records.onsuccess = () => {
    const usedChunks = new Set();
    const used = new Set();
    for (const r of records.result) {
      eachRef(r, k => used.add(k));
      for (const l of r.layers ?? []) for (const k of l.chunks ?? []) usedChunks.add(k);
    }
    // chunks: the used ones' pictures count; the rest go
    const cur = tx.objectStore(CHUNKS).openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (c) {
        if (usedChunks.has(c.key)) eachRef(c.value, k => used.add(k));
        else {
          c.delete();
          removed++;
        }
        c.continue();
        return;
      }
      const keys = tx.objectStore(BLOBS).getAllKeys();
      keys.onsuccess = () => {
        const bs = tx.objectStore(BLOBS);
        for (const k of keys.result) {
          if (!used.has(k)) {
            bs.delete(k);
            removed++;
          }
        }
      };
    };
  };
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
