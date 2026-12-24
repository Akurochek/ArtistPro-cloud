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
    // the layer whose settings are open ("⋯" on its row) — one at a time,
    // the rest of the rows stay one line
    this.expanded = null;
    // several layers picked out (a row held, then the others tapped): a Set
    // of them; null: not picking
    this.selected = null;
  }

  // ---- picking several ----

  // the picked ones, bottom first
  get picked() {
    return this.selected ? this.layerManager.layers.filter(l => this.selected.has(l)) : [];
  }

  startSelect(layers = []) {
    this.selected = new Set(layers);
    if (this.expanded) {
      this.expanded = null;
      this.render();
    } else this._showSelected();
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
    this.listEl.classList.toggle('selecting', Boolean(this.selected));
    for (const l of layers) {
      const on = Boolean(this.selected?.has(l));
      l._rowEl?.classList.toggle('picked', on);
      l._rowEl?.setAttribute('aria-selected', String(on));
    }
    this.onSelect(this.selected ? this.picked : null);
  }

  // a row held still: it's picked, and picking goes on by taps
  _wireHold(row, layer) {
    const HOLD_MS = 420;
    const SLOP = 9;
    let timer = 0;
    let from = null;
    let held = false;
    const stop = () => {
      clearTimeout(timer);
      timer = 0;
      row.classList.remove('holding');
    };
    row.addEventListener('pointerdown', e => {
      held = false;
      if (this.selected || !e.isPrimary || e.target.closest('button, input, .layer-grip, .layer-details')) return;
      from = { x: e.clientX, y: e.clientY };
      row.classList.add('holding');
      timer = setTimeout(() => {
        stop();
        held = true;
        navigator.vibrate?.(12);
        this.startSelect([layer]);
      }, HOLD_MS);
    });
    row.addEventListener('pointermove', e => {
      if (timer && Math.hypot(e.clientX - from.x, e.clientY - from.y) > SLOP) stop();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(type, stop);
    row.addEventListener('contextmenu', e => e.preventDefault());
    // the finger lifting after the hold isn't a tap
    return () => {
      const was = held;
      held = false;
      return was;
    };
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

  // Dragging a row by its grip: the others make room as it passes them; on
  // release it goes where the gap is. With it go the layers tied to it — or,
  // when it's one of the picked ones, all of those.
  _wireDrag(grip, row, layer) {
    grip.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const lm = this.layerManager;
      const layers = lm.layers.slice();
      const i0 = layers.indexOf(layer);
      const block = this.selected?.has(layer) ? this.picked : [layer, ...tiedTo(layers, i0)];
      const rest = layers.filter(l => !block.includes(l));
      this.listEl.classList.add('dragging-rows'); // (open settings fold up: rows of one height)
      const centre = l => {
        const b = l._rowEl.getBoundingClientRect();
        return b.top + b.height / 2;
      };
      const y0 = layers.map(centre); // the bottom layer's first
      const step = layers.length > 1 ? (y0[0] - y0[layers.length - 1]) / (layers.length - 1) : row.offsetHeight;
      const slotY = s => y0[0] - s * step;
      const rank = block.indexOf(layer);
      const startY = e.clientY;
      let to = null;
      for (const l of block) l._rowEl.classList.add('dragging');

      const onMove = ev => {
        const y = y0[i0] + ev.clientY - startY;
        to = lm.slotFor(rest, block, Math.round((y0[0] - y) / step) - rank);
        block.forEach((l, k) => {
          l._rowEl.style.transform = `translateY(${y - (k - rank) * step - y0[layers.indexOf(l)]}px)`;
        });
        rest.forEach((l, k) => {
          const shift = slotY(k < to ? k : k + block.length) - y0[layers.indexOf(l)];
          l._rowEl.style.transform = Math.abs(shift) > 0.5 ? `translateY(${shift}px)` : '';
        });
      };
      const onUp = ev => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        grip.removeEventListener('pointercancel', onUp);
        this.listEl.classList.remove('dragging-rows');
        for (const l of layers) {
          l._rowEl.style.transform = '';
          l._rowEl.classList.remove('dragging');
        }
        if (to === null || ev.type === 'pointercancel') return;
        if (lm.moveLayers(block, to)) {
          this.render();
          this.onStructureChange();
          this.onChange();
        }
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
      grip.addEventListener('pointercancel', onUp);
    });
  }

  render() {
    const layers = this.layerManager.layers;
    this.listEl.innerHTML = '';

    for (const layer of layers) {
      const row = document.createElement('div');
      row.className = 'layer-row' + (layer === this.layerManager.activeLayer ? ' active' : '') + (isClipped(layers, layers.indexOf(layer)) ? ' clipped' : '');
      layer._rowEl = row;

      const thumbEl = document.createElement('canvas');
      thumbEl.className = 'thumb';
      thumbEl.width = 80;
      thumbEl.height = 80;
      layer._thumbEl = thumbEl;
      this.refreshThumbnail(layer);

      const main = document.createElement('div');
      main.className = 'layer-main';

      const nameEl = document.createElement('div');
      nameEl.className = 'layer-name';
      nameEl.textContent = layer.name;

      // the layer's color: everything on it shows in this one color on
      // screen (not in exports); ✕ — its own colors again
      const tintRow = document.createElement('div');
      tintRow.className = 'layer-tint' + (layer.tint ? ' on' : '');
      const tintInput = document.createElement('input');
      tintInput.type = 'color';
      tintInput.title = 'Цвет слоя';
      tintInput.value = layer.tint || layer._lastTint || '#2563eb';
      const tintOff = document.createElement('button');
      tintOff.className = 'layer-tint-off';
      tintOff.title = 'Убрать цвет слоя';
      setIcon(tintOff, 'x');
      tintOff.style.display = layer.tint ? '' : 'none';
      const setTint = (tint, done) => {
        layer.tint = tint;
        if (tint) layer._lastTint = tint;
        layer.applyVisualState();
        if (done) {
          this.render();
          this.onTintChange(layer);
        }
      };
      for (const el of [tintInput, tintOff]) {
        el.addEventListener('click', e => e.stopPropagation());
        el.addEventListener('pointerdown', e => e.stopPropagation());
      }
      tintInput.addEventListener('input', () => setTint(tintInput.value, false));
      tintInput.addEventListener('change', () => setTint(tintInput.value, true));
      tintOff.addEventListener('click', () => setTint(null, true));
      for (const c of TINT_PRESETS) {
        const b = document.createElement('button');
        b.className = 'layer-tint-preset' + (layer.tint === c ? ' chosen' : '');
        b.style.background = c;
        b.title = 'Цвет слоя';
        b.addEventListener('click', e => {
          e.stopPropagation();
          setTint(c, true);
        });
        b.addEventListener('pointerdown', e => e.stopPropagation());
        tintRow.appendChild(b);
      }
      // any other color
      if (layer.tint && !TINT_PRESETS.includes(layer.tint)) tintInput.classList.add('chosen');
      tintRow.appendChild(tintInput);
      tintRow.appendChild(tintOff);

      main.appendChild(nameEl);
      const tied = isClipped(layers, layers.indexOf(layer));
      const dark = layer.blend === 'multiply';
      const note = tied ? (dark ? '↓ умножение' : '↓ поверх нижнего') : dark ? 'умножение' : '';
      if (note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'layer-note';
        noteEl.textContent = note;
        main.appendChild(noteEl);
      }

      const controls = document.createElement('div');
      controls.className = 'layer-controls';

      const visBtn = document.createElement('button');
      setIcon(visBtn, layer.visible ? 'eye' : 'eye-off');
      visBtn.className = 'vis-btn' + (layer.visible ? '' : ' hidden-layer');
      visBtn.addEventListener('click', e => {
        e.stopPropagation();
        layer.visible = !layer.visible;
        layer.applyVisualState();
        this.render();
        this.onStructureChange(); // the timeline shows visibility too
        this.onChange();
      });

      const delBtn = document.createElement('button');
      setIcon(delBtn, 'trash-2');
      delBtn.insertAdjacentHTML('beforeend', '<span>Удалить</span>');
      delBtn.title = 'Удалить слой';
      delBtn.disabled = layers.length <= 1;
      delBtn.addEventListener('click', e => {
        e.stopPropagation();
        this.onDelete([layer]);
      });

      const copyBtn = document.createElement('button');
      setIcon(copyBtn, 'copy');
      copyBtn.insertAdjacentHTML('beforeend', '<span>Копия</span>');
      copyBtn.title = 'Копия слоя';
      copyBtn.addEventListener('click', e => {
        e.stopPropagation();
        this.onCopy([layer]);
      });

      // into the layer below — with those that belong to them (planMerge)
      const below = layers[layers.indexOf(layer) - 1];
      const mergeBtn = document.createElement('button');
      setIcon(mergeBtn, 'merge');
      mergeBtn.insertAdjacentHTML('beforeend', '<span>Слить</span>');
      mergeBtn.title = 'Слить со слоем ниже';
      mergeBtn.disabled = !below || Boolean(planMerge(layers, new Set([below, layer])).error);
      mergeBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (!mergeBtn.disabled) this.onMerge([below, layer]);
      });

      // its settings, opened under the row
      const open = this.expanded === layer;
      const moreBtn = document.createElement('button');
      setIcon(moreBtn, 'ellipsis');
      moreBtn.className = 'layer-more-btn' + (open ? ' open' : '');
      moreBtn.title = 'Настройки слоя';
      moreBtn.addEventListener('click', e => {
        e.stopPropagation();
        this.expanded = open ? null : layer;
        // (the opacity at the bottom of the panel is then this layer's)
        if (!open) this.layerManager.setActive(layer.id);
        this.render();
        this.onStructureChange();
        if (!open) layer._rowEl?.scrollIntoView({ block: 'nearest' });
      });

      const check = document.createElement('span');
      check.className = 'layer-check';
      setIcon(check, 'check');
      controls.appendChild(check);
      controls.appendChild(visBtn);
      controls.appendChild(moreBtn);

      const afterHold = this._wireHold(row, layer);
      row.addEventListener('click', () => {
        if (afterHold()) return;
        if (this.selected) {
          this.toggleSelect(layer);
          return;
        }
        this.layerManager.setActive(layer.id);
        this.render();
        this.onChange();
        this.onPick(layer);
      });

      // drag handle: pull the row up / down to restack the layer
      const grip = document.createElement('div');
      grip.className = 'layer-grip';
      grip.title = 'Перетащите, чтобы поменять порядок';
      setIcon(grip, 'grip-vertical');
      this._wireDrag(grip, row, layer);

      row.appendChild(grip);
      row.appendChild(thumbEl);
      row.appendChild(main);
      row.appendChild(controls);
      if (open) {
        // under the row, with words: opacity, colour, merge, delete
        const details = document.createElement('div');
        details.className = 'layer-details';
        details.addEventListener('click', e => e.stopPropagation());
        const line = (label, el) => {
          const l = document.createElement('div');
          l.className = 'layer-detail';
          const t = document.createElement('span');
          t.className = 'layer-detail-label';
          t.textContent = label;
          l.appendChild(t);
          l.appendChild(el);
          details.appendChild(l);
        };
        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'layer-name-input';
        nameInput.value = layer.name;
        nameInput.maxLength = 60;
        nameInput.enterKeyHint = 'done';
        nameInput.addEventListener('keydown', e => {
          e.stopPropagation(); // (no shortcuts while typing)
          if (e.key === 'Enter') nameInput.blur();
        });
        nameInput.addEventListener('change', () => {
          layer.name = nameInput.value.trim() || layer.name;
          nameInput.value = layer.name;
          nameEl.textContent = layer.name;
          this.onStructureChange();
          this.onChange();
        });
        line('Название', nameInput);
        // one of a few words, the one in use marked
        const choice = (options, value, set) => {
          const box = document.createElement('div');
          box.className = 'layer-choice';
          for (const [v, text] of options) {
            const b = document.createElement('button');
            b.textContent = text;
            b.classList.toggle('active', v === value);
            b.setAttribute('aria-pressed', String(v === value));
            b.addEventListener('click', () => {
              if (v === value) return;
              set(v);
              layer.applyVisualState();
              this.render();
              this.onChange();
            });
            box.appendChild(b);
          }
          return box;
        };
        if (below) line('Где видно', choice([[false, 'Везде'], [true, 'Поверх нижнего']], Boolean(layer.clip), v => { layer.clip = v; }));
        line('Наложение', choice([['normal', 'Обычное'], ['multiply', 'Умножение']], layer.blend, v => { layer.blend = v; }));
        if (!tied) {
          const shadeRow = document.createElement('div');
          shadeRow.className = 'layer-actions';
          const shadeBtn = document.createElement('button');
          shadeBtn.className = 'layer-shade-btn';
          shadeBtn.textContent = 'Слой для теней';
          shadeBtn.title = 'Новый слой: виден только поверх этого и затемняет его';
          shadeBtn.addEventListener('click', () => {
            this.expanded = null;
            this.onAddShade(layer);
          });
          shadeRow.appendChild(shadeBtn);
          details.appendChild(shadeRow);
        }
        line('Цвет на экране', tintRow);
        const actions = document.createElement('div');
        actions.className = 'layer-actions';
        actions.appendChild(copyBtn);
        actions.appendChild(mergeBtn);
        actions.appendChild(delBtn);
        details.appendChild(actions);
        row.appendChild(details);
      }
      this.listEl.appendChild(row);
    }
    if (this.selected) this.selected = new Set(this.picked); // (some may be gone: undo)
    this._showSelected();
    this.onRendered();
  }
}
