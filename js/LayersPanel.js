import { readFrameImage, drawFrameImage } from './Frame.js';
import { setIcon } from './Icons.js';
import { isClipped, tiedTo, planMerge } from './LayerStack.js';

// a layer's color, one tap: blue, red, green, orange
const TINT_PRESETS = ['#2563eb', '#e11d48', '#16a34a', '#f59e0b'];

export class LayersPanel {
  // onChange: anything changed;
  // onStructureChange: layers added / removed / reordered / renamed;
  // onMerge(layers) / onCopy(layers) / onDelete(layers): do that with them;
  // onAddShade(layer): a shading layer wanted over that layer;
  // onTintChange: a layer's color was chosen or taken off;
  // onPick: a layer picked (its row tapped);
  // onRendered: the rows were drawn again;
  // onSelect(layers | null): layers being picked out — or no longer
  constructor(layerManager, listEl, on = {}) {
    this.layerManager = layerManager;
    this.listEl = listEl;
    const none = () => {};
    for (const k of ['onChange', 'onStructureChange', 'onMerge', 'onCopy', 'onDelete', 'onAddShade', 'onTintChange', 'onPick', 'onRendered', 'onSelect']) this[k] = on[k] ?? none;
    this.panelEl = listEl.closest('#layersPanel');
    const $ = id => document.getElementById(id);
    this.el = {
      name: $('layerNameInput'), clip: $('layerClipBtn'), multiply: $('layerMultiplyBtn'), shade: $('layerShadeBtn'),
      tint: $('layerTint'), copy: $('layerCopyBtn'), merge: $('layerMergeBtn'), del: $('layerDeleteBtn'),
    };
    this._held = false; // a row held or dragged: the list doesn't scroll
    listEl.addEventListener('touchmove', e => { if (this._held) e.preventDefault(); }, { passive: false });
    for (const b of this.panelEl.querySelectorAll('.lp-back')) b.addEventListener('click', () => this.showPage('list'));
    this._wirePage();
    // several layers picked out (a row held, then the others tapped): a Set
    // of them; null: not picking
    this.selected = null;
  }

  // ---- pages: 'list', 'layer' (the active layer's settings), 'more' ----

  showPage(page) {
    if (this.panelEl.dataset.page === page) return;
    this.el.name.blur();
    this.panelEl.dataset.page = page;
    if (page === 'list') this.render(); // (what was changed there)
    else if (page === 'layer') this._renderPage();
  }

  _wirePage() {
    const { el } = this;
    const layer = () => this.layerManager.activeLayer;
    el.name.addEventListener('keydown', e => {
      e.stopPropagation(); // (no shortcuts while typing)
      if (e.key === 'Enter') el.name.blur();
    });
    el.name.addEventListener('change', () => {
      const l = layer();
      l.name = el.name.value.trim() || l.name;
      el.name.value = l.name;
      this.onStructureChange();
      this.onChange();
    });
    const toggle = (btn, flip) => btn.addEventListener('click', () => {
      flip(layer());
      layer().applyVisualState();
      this._renderPage();
      this.onChange();
    });
    toggle(el.clip, l => { l.clip = !l.clip; });
    toggle(el.multiply, l => { l.blend = l.blend === 'multiply' ? 'normal' : 'multiply'; });
    el.shade.addEventListener('click', () => {
      this.onAddShade(layer());
      this.showPage('list');
    });
    el.copy.addEventListener('click', () => this.onCopy([layer()]));
    el.merge.addEventListener('click', () => this.onMerge([this._below(), layer()]));
    el.del.addEventListener('click', () => this.onDelete([layer()]));
  }

  _below() {
    const { layers, activeIndex } = this.layerManager;
    return layers[activeIndex - 1] ?? null;
  }

  // the active layer's settings as they are
  _renderPage() {
    const { el } = this;
    const { layers, activeLayer: layer, activeIndex } = this.layerManager;
    if (!layer) return;
    const below = this._below();
    if (document.activeElement !== el.name) el.name.value = layer.name;
    const mark = (btn, on) => {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    };
    mark(el.clip, isClipped(layers, activeIndex));
    el.clip.disabled = !below;
    mark(el.multiply, layer.blend === 'multiply');
    el.shade.style.display = isClipped(layers, activeIndex) ? 'none' : '';
    el.merge.disabled = !below || Boolean(planMerge(layers, new Set([below, layer])).error);
    el.del.disabled = layers.length <= 1;
    this._renderTint(layer);
  }

  // everything on the layer shown in one color on screen (not in exports):
  // none, a few ready ones, any other
  _renderTint(layer) {
    const box = this.el.tint;
    box.innerHTML = '';
    const set = (tint, done) => {
      layer.tint = tint;
      layer.applyVisualState();
      if (!done) return;
      this._renderPage();
      this.onTintChange(layer);
    };
    const dot = (cls, title, chosen) => {
      const b = document.createElement('button');
      b.className = `lp-dot ${cls}${chosen ? ' chosen' : ''}`;
      b.title = title;
      box.appendChild(b);
      return b;
    };
    dot('none', 'Свои цвета', !layer.tint).addEventListener('click', () => set(null, true));
    for (const c of TINT_PRESETS) {
      const b = dot('', 'Цвет слоя', layer.tint === c);
      b.style.background = c;
      b.addEventListener('click', () => set(c, true));
    }
    const other = document.createElement('label');
    const own = layer.tint && !TINT_PRESETS.includes(layer.tint);
    other.className = `lp-dot any${own ? ' chosen' : ''}`;
    other.title = 'Другой цвет';
    const input = document.createElement('input');
    input.type = 'color';
    input.value = layer.tint || '#2563eb';
    input.addEventListener('input', () => set(input.value, false));
    input.addEventListener('change', () => set(input.value, true));
    other.appendChild(input);
    box.appendChild(other);
  }

  // ---- picking several ----

  // the picked ones, bottom first
  get picked() {
    return this.selected ? this.layerManager.layers.filter(l => this.selected.has(l)) : [];
  }

  startSelect(layers = []) {
    this.selected = new Set(layers);
    this.showPage('list');
    this._showSelected();
  }

  endSelect() {
    if (!this.selected) return;
    this.selected = null;
    this._showSelected();
  }

  toggleSelect(layer) {
    if (!this.selected.delete(layer)) this.selected.add(layer);
    this._showSelected();
  }

  selectAll() {
    const { layers } = this.layerManager;
    this.selected = new Set(this.picked.length === layers.length ? [] : layers);
    this._showSelected();
  }

  _showSelected() {
    const { layers } = this.layerManager;
    this.panelEl.classList.toggle('selecting', Boolean(this.selected));
    for (const l of layers) {
      const on = Boolean(this.selected?.has(l));
      l._rowEl?.classList.toggle('picked', on);
      l._rowEl?.setAttribute('aria-selected', String(on));
    }
    this.onSelect(this.selected ? this.picked : null);
  }

  // A row held still is picked (then the others by taps); held and then
  // pulled, it moves. Returns: was the last touch a hold, not a tap?
  _wireHold(row, layer) {
    const HOLD_MS = 380;
    const SLOP = 9;
    let timer = 0;
    let from = null;
    let held = false;
    let started = false; // this hold began the picking
    let drag = null;
    const stop = () => {
      clearTimeout(timer);
      timer = 0;
      row.classList.remove('holding');
    };
    row.addEventListener('pointerdown', e => {
      held = false;
      drag = null;
      if (!e.isPrimary || e.target.closest('button, .layer-grip')) return;
      from = { x: e.clientX, y: e.clientY };
      row.classList.add('holding');
      timer = setTimeout(() => {
        stop();
        held = true;
        this._held = true;
        navigator.vibrate?.(12);
        try {
          row.setPointerCapture(e.pointerId);
        } catch {
          // (the finger just lifted)
        }
        started = !this.selected;
        if (started) this.startSelect([layer]);
        row.classList.add('lifted');
      }, HOLD_MS);
    });
    row.addEventListener('pointermove', e => {
      if (!from) return;
      const far = Math.hypot(e.clientX - from.x, e.clientY - from.y) > SLOP;
      if (timer && far) stop(); // (the list scrolls)
      if (!held) return;
      if (!drag && far) {
        // pulled away: a move, not a pick
        if (started) this.endSelect();
        drag = this._drag(layer, e.clientY);
      }
      drag?.move(e.clientY);
    });
    const end = e => {
      stop();
      from = null;
      row.classList.remove('lifted');
      if (!held) return;
      this._held = false;
      if (drag) drag.end(e.type === 'pointerup');
      else if (!started && e.type === 'pointerup') this.toggleSelect(layer);
      drag = null;
    };
    row.addEventListener('pointerup', end);
    row.addEventListener('pointercancel', end);
    row.addEventListener('contextmenu', e => e.preventDefault());
    return () => {
      const was = held;
      held = false;
      return was;
    };
  }

  // Rows on the move: the others make room as they pass; let go, they stay
  // where the gap is. With a layer go those tied to it — or, when it's one
  // of the picked ones, all of those. { move(y), end(keep) }
  _drag(layer, startY) {
    const lm = this.layerManager;
    const layers = lm.layers.slice();
    const i0 = layers.indexOf(layer);
    const block = this.selected?.has(layer) ? this.picked : [layer, ...tiedTo(layers, i0)];
    const rest = layers.filter(l => !block.includes(l));
    const centre = l => {
      const b = l._rowEl.getBoundingClientRect();
      return b.top + b.height / 2;
    };
    const y0 = layers.map(centre); // the bottom layer's first
    const step = layers.length > 1 ? (y0[0] - y0[layers.length - 1]) / (layers.length - 1) : layer._rowEl.offsetHeight;
    const slotY = s => y0[0] - s * step;
    const rank = block.indexOf(layer);
    let to = null;
    for (const l of block) l._rowEl.classList.add('dragging');
    return {
      move: fingerY => {
        const y = y0[i0] + fingerY - startY;
        to = lm.slotFor(rest, block, Math.round((y0[0] - y) / step) - rank);
        block.forEach((l, k) => {
          l._rowEl.style.transform = `translateY(${y - (k - rank) * step - y0[layers.indexOf(l)]}px)`;
        });
        rest.forEach((l, k) => {
          const shift = slotY(k < to ? k : k + block.length) - y0[layers.indexOf(l)];
          l._rowEl.style.transform = Math.abs(shift) > 0.5 ? `translateY(${shift}px)` : '';
        });
      },
      end: keep => {
        for (const l of layers) {
          l._rowEl.style.transform = '';
          l._rowEl.classList.remove('dragging');
        }
        if (to === null || !keep || !lm.moveLayers(block, to)) return;
        this.render();
        this.onStructureChange();
        this.onChange();
      },
    };
  }

  // the grip (while picking): moves at once, without holding
  _wireGrip(grip, layer) {
    grip.addEventListener('pointerdown', e => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      this._held = true;
      const drag = this._drag(layer, e.clientY);
      const onMove = ev => drag.move(ev.clientY);
      const onUp = ev => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        grip.removeEventListener('pointercancel', onUp);
        this._held = false;
        drag.end(ev.type === 'pointerup');
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
      grip.addEventListener('pointercancel', onUp);
    });
    grip.addEventListener('click', e => e.stopPropagation());
  }

  refreshThumbnail(layer) {
    const thumb = layer._thumbEl;
    if (!thumb) return;
    const tctx = thumb.getContext('2d');
    // an object layer: its picture, fitted
    if (layer.kind === 'object') {
      layer.ready().then(() => {
        const { canvas, w, h } = layer.piece;
        const k = Math.min(thumb.width / w, thumb.height / h) * 0.9;
        tctx.clearRect(0, 0, thumb.width, thumb.height);
        const tint = this.layerManager.tintOf(layer);
        tctx.drawImage(canvas, (thumb.width - w * k) / 2, (thumb.height - h * k) / 2, w * k, h * k);
        if (tint) {
          tctx.globalCompositeOperation = 'source-in';
          tctx.fillStyle = tint;
          tctx.fillRect(0, 0, thumb.width, thumb.height);
          tctx.globalCompositeOperation = 'source-over';
        }
      }).catch(() => {});
      return;
    }
    const token = {};
    thumb._thumbToken = token;
    // the camera in its own proportions, in the middle of the square
    const k = Math.min(thumb.width / layer.pixelWidth, thumb.height / layer.pixelHeight);
    const w = Math.max(1, Math.round(layer.pixelWidth * k));
    const h = Math.max(1, Math.round(layer.pixelHeight * k));
    readFrameImage(layer.currentFrame, { width: w, height: h }).then(src => {
      if (thumb._thumbToken !== token) {
        src?.release();
        return;
      }
      tctx.clearRect(0, 0, thumb.width, thumb.height);
      if (src) {
        tctx.save();
        tctx.translate(Math.round((thumb.width - w) / 2), Math.round((thumb.height - h) / 2));
        drawFrameImage(tctx, src, w, h, this.layerManager.tintOf(layer));
        tctx.restore();
        src.release();
      }
    }).catch(() => {});
  }

  // the active layer's row in sight
  reveal() {
    this.layerManager.activeLayer?._rowEl?.scrollIntoView({ block: 'nearest' });
  }

  render() {
    const { layers, activeLayer } = this.layerManager;
    this.listEl.innerHTML = '';
    const part = (tag, cls, parent) => {
      const e = document.createElement(tag);
      e.className = cls;
      parent.appendChild(e);
      return e;
    };
    layers.forEach((layer, i) => {
      const tied = isClipped(layers, i);
      const active = layer === activeLayer;
      const row = part('div', `layer-row${active ? ' active' : ''}${tied ? ' clipped' : ''}${layer.visible ? '' : ' off'}`, this.listEl);
      layer._rowEl = row;

      setIcon(part('span', 'layer-check', row), 'check');
      if (tied) setIcon(part('span', 'layer-tie', row), 'corner-left-down');
      const thumb = part('canvas', 'thumb', row);
      thumb.width = thumb.height = 80;
      layer._thumbEl = thumb;
      this.refreshThumbnail(layer);

      const main = part('div', 'layer-main', row);
      part('div', 'layer-name', main).textContent = layer.name;
      // only what's out of the ordinary
      const note = [layer.blend === 'multiply' && 'Умножение', layer.opacity < 1 && `${Math.round(layer.opacity * 100)}%`].filter(Boolean).join(' · ');
      if (note) part('div', 'layer-note', main).textContent = note;

      // its settings: on the layer in use
      if (active) {
        const more = part('button', 'lp-icon layer-more-btn', row);
        more.title = 'Настройки слоя';
        setIcon(more, 'ellipsis');
        more.addEventListener('click', e => {
          e.stopPropagation();
          this.showPage('layer');
        });
      }
      const eye = part('button', 'lp-icon vis-btn', row);
      eye.title = layer.visible ? 'Скрыть' : 'Показать';
      setIcon(eye, layer.visible ? 'eye' : 'eye-off');
      eye.addEventListener('click', e => {
        e.stopPropagation();
        layer.visible = !layer.visible;
        layer.applyVisualState();
        this.render();
        this.onStructureChange(); // the timeline shows visibility too
        this.onChange();
      });
      const grip = part('div', 'layer-grip', row);
      setIcon(grip, 'grip-vertical');
      this._wireGrip(grip, layer);

      const wasHold = this._wireHold(row, layer);
      row.addEventListener('click', () => {
        if (wasHold()) return;
        if (this.selected) {
          this.toggleSelect(layer);
          return;
        }
        // the one in use tapped again: its settings
        if (layer === this.layerManager.activeLayer) {
          this.showPage('layer');
          return;
        }
        this.layerManager.setActive(layer.id);
        this.render();
        this.onChange();
        this.onPick(layer);
      });
    });
    if (this.selected) this.selected = new Set(this.picked); // (some may be gone: undo)
    this._showSelected();
    if (this.panelEl.dataset.page === 'layer') this._renderPage();
    this.onRendered();
  }
}
