// How the layers make one picture — the same for the screen, the exports,
// the thumbnails and the eyedropper.
//
// A layer can be tied to the one under it (layer.clip): it shows only where
// that one has something drawn — shading that never leaves the figure.
// Several tied layers in a row all belong to the first untied one under
// them, their base. The base's opacity and visibility are the group's.
//
// layer.blend: 'normal', or 'multiply' — darkens what's under it, as ink
// over a print (white changes nothing).

// tied, with something to be tied to
export const isClipped = (layers, i) => i > 0 && Boolean(layers[i]?.clip);

// the layer it's tied to, or null
export function baseOf(layers, i) {
  if (!isClipped(layers, i)) return null;
  while (isClipped(layers, i)) i--;
  return layers[i];
}

// the place right over layers[i] for a new, untied layer: past the layers
// tied to it (between them it would become their base)
export function placeAbove(layers, i) {
  let k = i + 1;
  while (k < layers.length && isClipped(layers, k)) k++;
  return k;
}

// the layers tied to layers[i] (all of them, hidden too)
export function tiedTo(layers, i) {
  return isClipped(layers, i) ? [] : layers.slice(i + 1, placeAbove(layers, i));
}

// Merging the picked layers (a Set) so that the picture stays the same:
// { parts, clip, blend, opacity } — the layers that go into one, bottom
// first, and how the merged one is laid — or { error }, in words.
// Hidden ones are left out. A tied layer looks the way it does only
// together with its base, so that goes in with it, and a base's tied ones
// too — unless all picked are tied to one base: then they become one tied
// layer.
export function planMerge(layers, picked) {
  const few = { error: 'Для объединения нужны хотя бы два видимых слоя' };
  const base = l => baseOf(layers, layers.indexOf(l));
  const seen = l => l.visible && (base(l)?.visible ?? true);
  const list = layers.filter(l => picked.has(l) && seen(l));
  if (list.length < 2) return few;
  const b0 = base(list[0]);
  if (b0 && list.every(l => base(l) === b0)) {
    if (list.some(l => l.blend !== list[0].blend)) return { error: 'У этих слоёв разное наложение — выделите вместе с ними и слой, к которому они привязаны' };
    return { parts: list, clip: true, blend: list[0].blend, opacity: 1 };
  }
  const bases = new Set(list.map(l => base(l) ?? l));
  const parts = layers.filter(l => seen(l) && bases.has(base(l) ?? l));
  if (parts.length < 2) return few;
  // one group: how it's laid over the rest stays as it was
  if (bases.size === 1) return { parts, clip: false, blend: parts[0].blend, opacity: parts[0].opacity };
  return { parts, clip: false, blend: [...bases].every(l => l.blend === 'multiply') ? 'multiply' : 'normal', opacity: 1 };
}

const operation = layer => (layer.blend === 'multiply' ? 'multiply' : 'source-over');

// the canvases a group is put together on, kept between pictures
export class StackPads {
  constructor() {
    this.canvases = [];
  }

  // the n-th one, w × h, empty
  get(n, w, h) {
    const c = this.canvases[n] ??= document.createElement('canvas');
    const ctx = c.getContext('2d');
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);
    return ctx;
  }

  release() {
    for (const c of this.canvases) c.width = c.height = 0;
    this.canvases = [];
  }
}

// the layers onto ctx, bottom to top. draws[i](ctx) draws layers[i] alone,
// with ctx's alpha and operation as they are and its own transform (from
// none) — or null: nothing to show. pads: StackPads
export function paintLayers(ctx, layers, draws, pads) {
  const shown = i => layers[i].visible && layers[i].opacity > 0 && Boolean(draws[i]);
  const { width: w, height: h } = ctx.canvas;
  let grouped = false;
  const lay = (to, draw, alpha, op) => {
    to.save();
    to.globalAlpha = alpha;
    to.globalCompositeOperation = op;
    draw(to);
    to.restore();
  };
  for (let i = 0; i < layers.length;) {
    let end = i + 1;
    while (end < layers.length && isClipped(layers, end)) end++;
    const base = i;
    i = end;
    if (!shown(base)) continue; // (nothing to be tied to)
    const tied = [];
    for (let k = base + 1; k < end; k++) if (shown(k)) tied.push(k);
    if (!tied.length) {
      lay(ctx, draws[base], layers[base].opacity, operation(layers[base]));
      continue;
    }
    grouped = true;
    const g = pads.get(0, w, h);
    lay(g, draws[base], 1, 'source-over');
    for (const k of tied) {
      const layer = layers[k];
      if (layer.blend !== 'multiply') {
        lay(g, draws[k], layer.opacity, 'source-atop');
        continue;
      }
      // (multiply paints past what's there: cut to the base first)
      const m = pads.get(1, w, h);
      lay(m, draws[k], 1, 'source-over');
      lay(m, c => c.drawImage(g.canvas, 0, 0), 1, 'destination-in');
      lay(g, c => c.drawImage(m.canvas, 0, 0), layer.opacity, 'multiply');
    }
    lay(ctx, c => {
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.drawImage(g.canvas, 0, 0);
    }, layers[base].opacity, operation(layers[base]));
  }
  if (!grouped && pads.canvases.length) pads.release();
}
