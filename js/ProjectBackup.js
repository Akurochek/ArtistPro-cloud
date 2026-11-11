// Whole-project backup: one file that can be saved outside the browser
// (Files app, cloud drive) and imported later as a new project — so work
// doesn't depend only on this origin's storage surviving.
//
// The file (version 2): "ARTBAK2\n", 4 bytes (little end first): the
// length of the description, the description (JSON: the saved project as
// doSave() builds it, every picture replaced by { $p: n }, plus
// pictures: [{ type, size }]), then the pictures one after another, each
// once however many frames use it. Made from the pictures as they are (no
// copying, no text encoding) and read back as slices of the file — a
// project of hours of animation fits. Version 1 files (one JSON with
// pictures as data: URLs) are still read.

import { serializeLayers } from './ProjectLayers.js';
import { decodeImage } from './Frame.js';
import { blobKey, rememberKey } from './BlobKey.js';

const FORMAT_VERSION = 1;

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function dataURLToBlob(dataURL) {
  const res = await fetch(dataURL);
  return res.blob();
}

const tilesToData = tiles => Promise.all(tiles.map(async t => ({ x: t.x, y: t.y, image: await blobToDataURL(t.blob), ...(t.base ? { base: await blobToDataURL(t.base) } : {}) })));
const tilesFromData = tiles => Promise.all(tiles.map(async t => ({ x: t.x, y: t.y, blob: await dataURLToBlob(t.image), ...(t.base ? { base: await dataURLToBlob(t.base) } : {}) })));

const MAGIC = 'ARTBAK2\n';

// value with every Blob in it replaced by f(blob) (objects/arrays copied)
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

// the saved form of the project -> the backup file
export async function exportProjectBackup(layerManager, meta) {
  const layers = await serializeLayers(layerManager);
  const project = {
    docWidth: meta.docWidth,
    docHeight: meta.docHeight,
    name: meta.name,
    playhead: layerManager.playhead,
    startTime: layerManager.startTime ?? null,
    endTime: layerManager.endTime ?? null,
    backgroundMode: layerManager.backgroundMode,
    backgroundColor: layerManager.backgroundColor,
    backgroundImageBlob: layerManager.backgroundMode === 'image' ? layerManager.backgroundImageBlob ?? null : null,
    layers,
  };
  // each picture once (the same Blob is used by many frames)
  const index = new Map();
  const pictures = [];
  const described = mapBlobs(project, b => {
    let n = index.get(b);
    if (n === undefined) {
      n = pictures.length;
      index.set(b, n);
      pictures.push(b);
    }
    return { $p: n };
  });
  // with each picture's key (known for every stored one): importing then
  // needn't read them all to work it out
  described.pictures = await Promise.all(pictures.map(async b => ({ type: b.type, size: b.size, key: await blobKey(b) })));
  const json = new TextEncoder().encode(JSON.stringify(described));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length, true);
  return new Blob([MAGIC, len, json, ...pictures], { type: 'application/octet-stream' });
}

// a version 2 file -> a project record ready for putProject()
async function importV2(file) {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const len = new DataView(head.buffer).getUint32(8, true);
  let data;
  try {
    data = JSON.parse(await file.slice(12, 12 + len).text());
  } catch {
    throw new Error('Файл повреждён');
  }
  // the pictures: slices of the file, read when needed
  let at = 12 + len;
  const pics = (data.pictures ?? []).map(p => {
    const b = file.slice(at, at + p.size, p.type);
    at += p.size;
    if (p.key) rememberKey(b, p.key);
    return b;
  });
  if (at > file.size) throw new Error('Файл обрезан — картинок не хватает');
  const isPic = v => v && typeof v === 'object' && typeof v.$p === 'number' && Object.keys(v).length === 1;
  const back = v => {
    if (isPic(v)) return pics[v.$p] ?? null;
    if (Array.isArray(v)) return v.map(back);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) out[k] = back(v[k]);
      return out;
    }
    return v;
  };
  const p = back(data);
  return {
    docWidth: p.docWidth,
    docHeight: p.docHeight,
    activeLayerIndex: 0,
    layers: p.layers,
    thumbnail: null, // made on its first save in the editor
    playhead: p.playhead || 0,
    startTime: p.startTime ?? null,
    endTime: p.endTime ?? null,
    backgroundMode: p.backgroundMode || 'color',
    backgroundColor: p.backgroundColor || '#ffffff',
    backgroundImageBlob: p.backgroundImageBlob ?? null,
    name: `${p.name || 'Без названия'} (импорт)`,
    updatedAt: Date.now(),
  };
}

// version 1: one JSON, pictures as data: URLs
export async function exportProjectBackupV1(layerManager, meta) {
  // same encoded frames autosave uses (only changed ones get re-encoded);
  // a blank frame is image: null
  const serialized = await serializeLayers(layerManager);
  const layers = await Promise.all(serialized.map(async layer => ({
    name: layer.name,
    opacity: layer.opacity,
    visible: layer.visible,
    tint: layer.tint ?? null,
    encoding: layer.encoding,
    // an object layer: its picture and key poses
    kind: layer.kind,
    start: layer.start,
    object: layer.object
      ? { piece: { image: await blobToDataURL(layer.object.piece.blob), w: layer.object.piece.w, h: layer.object.piece.h }, keys: layer.object.keys }
      : undefined,
    frames: await Promise.all(layer.frames.map(async f => ({
      ...(f.tiles
        ? {
          duration: f.duration,
          tileSize: f.tileSize,
          tiles: await tilesToData(f.tiles),
        }
        : {
          duration: f.duration,
          image: f.blob ? await blobToDataURL(f.blob) : null,
          rect: f.rect,
        }),
      // fill borders
      guide: f.guide ? await tilesToData(f.guide) : undefined,
    }))),
  })));

  const backgroundImage = layerManager.backgroundMode === 'image' && layerManager.backgroundImageBlob
    ? await blobToDataURL(layerManager.backgroundImageBlob)
    : null;

  const data = {
    formatVersion: FORMAT_VERSION,
    docWidth: meta.docWidth,
    docHeight: meta.docHeight,
    // the camera in layer pixels — where tiles sit relative to it
    cameraPixels: meta.cameraPixels,
    name: meta.name,
    playhead: layerManager.playhead,
    backgroundMode: layerManager.backgroundMode,
    backgroundColor: layerManager.backgroundColor,
    backgroundImage,
    layers,
  };

  return new Blob([JSON.stringify(data)], { type: 'application/json' });
}

async function makeBackupThumbnail(data, maxSize = 300) {
  const scale = Math.min(maxSize / data.docWidth, maxSize / data.docHeight, 1);
  const w = Math.max(1, Math.round(data.docWidth * scale));
  const h = Math.max(1, Math.round(data.docHeight * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');

  if (data.backgroundMode === 'image' && data.backgroundImage) {
    const bitmap = await createImageBitmap(await dataURLToBlob(data.backgroundImage));
    ctx.drawImage(bitmap, 0, 0, w, h);
  } else {
    ctx.fillStyle = data.backgroundColor || '#ffffff';
    ctx.fillRect(0, 0, w, h);
  }

  for (const layer of data.layers) {
    const f = layer.frames[0];
    if (!layer.visible || !f) continue;
    ctx.globalAlpha = layer.opacity;
    if (f.tiles && data.cameraPixels) {
      const [pw, ph] = data.cameraPixels;
      const size = f.tileSize || 512;
      for (const t of f.tiles) {
        const x = t.x * size;
        const y = t.y * size;
        if (x >= pw || y >= ph || x + size <= 0 || y + size <= 0) continue;
        const bitmap = await decodeImage(await dataURLToBlob(t.image), t.base ? await dataURLToBlob(t.base) : null);
        ctx.drawImage(bitmap, (x / pw) * w, (y / ph) * h, (size / pw) * w, (size / ph) * h);
      }
    } else if (f.image) {
      const bitmap = await decodeImage(await dataURLToBlob(f.image));
      const r = f.rect ?? { x: 0, y: 0, w: 1, h: 1 };
      ctx.drawImage(bitmap, r.x * w, r.y * h, r.w * w, r.h * h);
    }
  }
  ctx.globalAlpha = 1;

  return new Promise(resolve => c.toBlob(resolve, 'image/png'));
}

// parses a backup file and returns a project record ready for putProject()
// — i.e. the same shape doSave() in main.js builds, so it opens exactly like
// any other saved project.
export async function importProjectBackup(file) {
  const magic = await file.slice(0, MAGIC.length).text();
  if (magic === MAGIC) return importV2(file);
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Файл повреждён или это не бэкап Artist');
  }
  if (!data || data.formatVersion !== FORMAT_VERSION) {
    throw new Error('Не похоже на файл бэкапа Artist (неизвестная версия)');
  }

  const layers = await Promise.all(data.layers.map(async layer => ({
    name: layer.name,
    opacity: layer.opacity,
    visible: layer.visible,
    tint: layer.tint ?? null,
    encoding: layer.encoding || 'png',
    kind: layer.kind,
    start: layer.start ?? 0,
    object: layer.object
      ? { piece: { blob: await dataURLToBlob(layer.object.piece.image), w: layer.object.piece.w, h: layer.object.piece.h }, keys: layer.object.keys }
      : undefined,
    frames: await Promise.all(layer.frames.map(async f => ({
      ...(f.tiles
        ? {
          duration: f.duration,
          tileSize: f.tileSize,
          tiles: await tilesFromData(f.tiles),
        }
        : {
          blob: f.image ? await dataURLToBlob(f.image) : null,
          duration: f.duration,
          rect: f.rect ?? null,
        }),
      guide: f.guide ? await tilesFromData(f.guide) : undefined,
    }))),
  })));

  const backgroundImageBlob = data.backgroundMode === 'image' && data.backgroundImage
    ? await dataURLToBlob(data.backgroundImage)
    : null;

  const thumbnail = await makeBackupThumbnail(data);

  return {
    docWidth: data.docWidth,
    docHeight: data.docHeight,
    activeLayerIndex: 0,
    layers,
    thumbnail,
    playhead: data.playhead || 0,
    backgroundMode: data.backgroundMode || 'color',
    backgroundColor: data.backgroundColor || '#ffffff',
    backgroundImageBlob,
    name: `${data.name || 'Без названия'} (импорт)`,
    updatedAt: Date.now(),
  };
}
