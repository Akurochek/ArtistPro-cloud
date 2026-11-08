// The colour panel. Three tabs at the bottom:
//  - RGB: a ring of hues with a diamond inside (top white, right the pure
//    hue, bottom black), the colour as #hex, and R, G, B sliders with − / +
//  - HSB: the same ring and diamond, with H, S, B sliders
//  - Palette: ready colours and the last ones used
// At the top: the new colour beside the one the panel opened with (a tap on
// that one brings it back). Changes apply while the finger moves
// (onChange(hex)); onCommit(hex) once it lifts.

const RECENT_KEY = 'artist-recent-colors';
const TAB_KEY = 'artist-color-tab';
const RECENT_MAX = 16;

const PALETTE = [
  '#000000', '#3a3a3a', '#7a7a7a', '#b4b4b4', '#e0e0e0', '#ffffff',
  '#7f1d1d', '#dc2626', '#f87171', '#fecaca', '#9a3412', '#f97316',
  '#fdba74', '#fde68a', '#a16207', '#eab308', '#fde047', '#fef9c3',
  '#14532d', '#16a34a', '#4ade80', '#bbf7d0', '#134e4a', '#14b8a6',
  '#5eead4', '#1e3a8a', '#2563eb', '#60a5fa', '#bfdbfe', '#4c1d95',
  '#7c3aed', '#a78bfa', '#831843', '#db2777', '#f472b6', '#fbcfe8',
  '#5b3a29', '#8b5e3c', '#c69c72', '#f1d3b3', '#ffe4d1', '#fff1e6',
];

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

// h 0..360, s and v 0..1
export function hsvToRgb(h, s, v) {
  const f = n => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}

export function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max ? d / max : 0, max];
}

const TAB_ICONS = {
  palette: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="5" height="5" rx="1"/><rect x="9.5" y="3" width="5" height="5" rx="1"/><rect x="16" y="3" width="5" height="5" rx="1"/><rect x="3" y="9.5" width="5" height="5" rx="1"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><rect x="16" y="9.5" width="5" height="5" rx="1"/><rect x="3" y="16" width="5" height="5" rx="1"/><rect x="9.5" y="16" width="5" height="5" rx="1"/><rect x="16" y="16" width="5" height="5" rx="1"/></svg>',
  rgb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8.5" r="5.5"/><circle cx="8.5" cy="14.5" r="5.5"/><circle cx="15.5" cy="14.5" r="5.5"/></svg>',
  hsb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4"><circle cx="12" cy="12" r="7.5"/></svg>',
};

export class ColorWheel {
  constructor({ panel, onChange, onCommit }) {
    this.panel = panel;
    this.onChange = onChange;
    this.onCommit = onCommit;
    this.h = 0;
    this.s = 0;
    this.v = 0;
    this.hex = '#000000';
    this.before = '#000000';
    this.size = 280; // the ring, css px
    this.recent = [];
    this.tab = 'rgb';
    try {
      const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      if (Array.isArray(saved)) this.recent = saved.filter(c => /^#[0-9a-f]{6}$/i.test(c)).slice(0, RECENT_MAX);
      const tab = localStorage.getItem(TAB_KEY);
      if (tab in TAB_ICONS) this.tab = tab;
    } catch {
      // nothing remembered
    }
    this._build();
    this._wireWheel();
    this._showTab();
  }

  _build() {
    const el = (tag, cls, parent) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      parent?.appendChild(e);
      return e;
    };
    const p = this.panel;
    p.innerHTML = '';

    const head = el('div', 'color-head', p);
    el('span', 'color-title', head).textContent = 'Цвет';
    const pair = el('div', 'color-pair', head);
    this.nowEl = el('span', 'color-pair-now', pair);
    this.beforeEl = el('button', 'color-pair-before', pair);
    this.beforeEl.title = 'Вернуть прежний цвет';
    this.beforeEl.addEventListener('click', () => this._pick(this.before));

    this.body = el('div', 'color-body', p);

    // ring + diamond, #hex, sliders
    this.wheelPart = el('div', 'color-wheel-part', this.body);
    this.canvas = el('canvas', 'color-wheel', this.wheelPart);
    this.canvas.style.width = this.canvas.style.height = this.size + 'px';
    this.hexEl = el('div', 'color-hex', this.wheelPart);
    this.sliders = el('div', 'color-sliders', this.wheelPart);
    this.rows = [0, 1, 2].map(i => {
      const row = el('div', 'color-row', this.sliders);
      const num = el('span', 'color-num', row);
      const minus = el('button', 'color-step', row);
      minus.textContent = '−';
      const range = el('input', 'color-range', row);
      range.type = 'range';
      range.min = '0';
      const plus = el('button', 'color-step', row);
      plus.textContent = '+';
      range.addEventListener('input', () => this._fromSlider(i, Number(range.value), false));
      range.addEventListener('change', () => this.onCommit(this.hex));
      this._repeat(minus, () => this._fromSlider(i, Number(range.value) - 1, true));
      this._repeat(plus, () => this._fromSlider(i, Number(range.value) + 1, true));
      return { num, range };
    });

    // the palette
    this.palettePart = el('div', 'color-palette-part', this.body);
    this.recentLabel = el('div', 'color-label', this.palettePart);
    this.recentLabel.textContent = 'Недавние';
    this.recentEl = el('div', 'color-grid', this.palettePart);
    el('div', 'color-label', this.palettePart).textContent = 'Палитра';
    const grid = el('div', 'color-grid', this.palettePart);
    for (const c of PALETTE) this._chip(c, grid);

    // the tabs
    const tabs = el('div', 'color-tabs', p);
    this.tabBtns = {};
    for (const [id, name] of [['palette', 'Палитра'], ['rgb', 'RGB'], ['hsb', 'HSB']]) {
      const b = el('button', 'color-tab', tabs);
      b.innerHTML = TAB_ICONS[id] + `<span>${name}</span>`;
      b.addEventListener('click', () => {
        this.tab = id;
        try {
          localStorage.setItem(TAB_KEY, id);
        } catch {
          // not remembered
        }
        this._showTab();
      });
      this.tabBtns[id] = b;
    }
    this._showRecent();
  }

  _chip(c, parent) {
    const b = document.createElement('button');
    b.className = 'color-chip';
    b.style.background = c;
    b.title = c;
    b.addEventListener('click', () => this._pick(c));
    parent.appendChild(b);
  }

  _pick(c) {
    this.setColor(c, true);
    this.onChange(this.hex);
    this.onCommit(this.hex);
  }

  _showTab() {
    for (const [id, b] of Object.entries(this.tabBtns)) b.classList.toggle('active', id === this.tab);
    this.wheelPart.style.display = this.tab === 'palette' ? 'none' : '';
    this.palettePart.style.display = this.tab === 'palette' ? '' : 'none';
    this.draw();
  }

  // opened: the colour now is also the one to go back to
  open(hex) {
    this.before = hex;
    this.setColor(hex);
  }

  setColor(hex, keepBefore = true) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
    const [h, s, v] = rgbToHsv(...hexToRgb(hex));
    // grey or black has no hue of its own: keep the one there was
    if (s > 0 && v > 0) this.h = h;
    if (v > 0) this.s = s;
    this.v = v;
    this.hex = hex.toLowerCase();
    if (!keepBefore) this.before = this.hex;
    this.draw();
  }

  // the colour used: to the front of the recent ones
  remember(hex) {
    this.recent = [hex, ...this.recent.filter(c => c !== hex)].slice(0, RECENT_MAX);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(this.recent));
    } catch {
      // not remembered — still shown now
    }
    this._showRecent();
  }

  _showRecent() {
    this.recentEl.innerHTML = '';
    for (const c of this.recent) this._chip(c, this.recentEl);
    this.recentEl.style.display = this.recentLabel.style.display = this.recent.length ? '' : 'none';
  }

  // a slider moved (or − / +): RGB or HSB
  _fromSlider(i, value, commit) {
    if (this.tab === 'hsb') {
      const max = [359, 100, 100][i];
      value = Math.max(0, Math.min(max, value));
      if (i === 0) this.h = value;
      if (i === 1) this.s = value / 100;
      if (i === 2) this.v = value / 100;
      this.hex = rgbToHex(...hsvToRgb(this.h, this.s, this.v));
    } else {
      const rgb = hexToRgb(this.hex);
      rgb[i] = Math.max(0, Math.min(255, value));
      this.hex = rgbToHex(...rgb);
      const [h, s, v] = rgbToHsv(...rgb);
      if (s > 0 && v > 0) this.h = h;
      if (v > 0) this.s = s;
      this.v = v;
    }
    this.draw();
    this.onChange(this.hex);
    if (commit) this.onCommit(this.hex);
  }

  // − / +: a tap steps once, holding keeps stepping
  _repeat(btn, act) {
    let wait = null;
    let timer = null;
    let repeated = false;
    const stop = () => {
      clearTimeout(wait);
      clearInterval(timer);
      wait = timer = null;
    };
    btn.addEventListener('pointerdown', () => {
      stop();
      repeated = false;
      wait = setTimeout(() => {
        timer = setInterval(() => {
          repeated = true;
          act();
        }, 50);
      }, 400);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(type, stop);
    btn.addEventListener('click', () => {
      if (repeated) repeated = false;
      else act();
    });
  }

  // the geometry, css px from the canvas' top left
  get geo() {
    const c = this.size / 2;
    const outer = c - 2;
    const inner = outer - 34;
    const half = (inner - 10) / Math.SQRT2; // the diamond: a square turned 45°
    return { c, outer, inner, half };
  }

  // a point in the diamond for s, v (top white, right the hue, bottom black)
  _diamondPoint(s, v) {
    const { c, half } = this.geo;
    const x = (s * 2 - 1) * half;
    const y = (1 - v) * 2 * half - half;
    const k = Math.SQRT1_2;
    return [c + (x - y) * k, c + (x + y) * k];
  }

  // the ring once: a hue for every angle (red at the right, going round
  // anticlockwise: yellow, green at the top left, cyan at the left, blue…)
  _ring(px) {
    const { c, outer, inner } = this.geo;
    const n = Math.round(this.size * px);
    const img = new ImageData(n, n);
    const d = img.data;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = x / px - c;
        const dy = y / px - c;
        const r = Math.hypot(dx, dy);
        if (r > outer + 1 || r < inner - 1) continue;
        const [R, G, B] = hsvToRgb(((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360, 1, 1);
        const i = (y * n + x) * 4;
        d[i] = R; d[i + 1] = G; d[i + 2] = B;
        d[i + 3] = 255 * Math.max(0, Math.min(1, outer + 0.5 - r, r - inner + 0.5));
      }
    }
    const cv = document.createElement('canvas');
    cv.width = cv.height = n;
    cv.getContext('2d').putImageData(img, 0, 0);
    return cv;
  }

  draw() {
    this.nowEl.style.background = this.hex;
    this.beforeEl.style.background = this.before;
    this.hexEl.textContent = this.hex.toUpperCase();
    this._showSliders();
    if (this.tab === 'palette' || !this.panel.classList.contains('open')) return;

    const px = Math.min(3, window.devicePixelRatio || 1);
    const n = Math.round(this.size * px);
    if (this.canvas.width !== n) {
      this.canvas.width = this.canvas.height = n;
      this.ringImage = null;
    }
    if (!this.ringImage) this.ringImage = this._ring(px);
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, n, n);
    ctx.drawImage(this.ringImage, 0, 0);
    const { c, outer, inner, half } = this.geo;

    // the diamond: a square, whiter to its left, darker downwards, turned 45°
    ctx.setTransform(px, 0, 0, px, 0, 0);
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate(Math.PI / 4);
    const side = half * 2;
    ctx.fillStyle = `hsl(${this.h}, 100%, 50%)`;
    ctx.fillRect(-half, -half, side, side);
    let g = ctx.createLinearGradient(-half, 0, half, 0);
    g.addColorStop(0, '#fff');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(-half, -half, side, side);
    g = ctx.createLinearGradient(0, -half, 0, half);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, '#000');
    ctx.fillStyle = g;
    ctx.fillRect(-half, -half, side, side);
    ctx.restore();

    // markers: on the ring at the hue, in the diamond at the colour
    const a = (this.h * Math.PI) / 180;
    const rm = (outer + inner) / 2;
    this._marker(ctx, c + Math.cos(a) * rm, c - Math.sin(a) * rm, 12, `hsl(${this.h}, 100%, 50%)`);
    const [mx, my] = this._diamondPoint(this.s, this.v);
    this._marker(ctx, mx, my, 10, this.hex);
  }

  _showSliders() {
    const hsb = this.tab === 'hsb';
    const rgb = hexToRgb(this.hex);
    const vals = hsb ? [Math.round(this.h), Math.round(this.s * 100), Math.round(this.v * 100)] : rgb;
    const maxes = hsb ? [359, 100, 100] : [255, 255, 255];
    const pure = rgbToHex(...hsvToRgb(this.h, this.s, 1));
    const grey = rgbToHex(...hsvToRgb(this.h, 0, this.v));
    const tracks = hsb
      ? [
        'linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)',
        `linear-gradient(to right, ${grey}, ${rgbToHex(...hsvToRgb(this.h, 1, this.v))})`,
        `linear-gradient(to right, #000, ${pure})`,
      ]
      : [0, 1, 2].map(i => {
        const lo = [...rgb];
        const hi = [...rgb];
        lo[i] = 0;
        hi[i] = 255;
        return `linear-gradient(to right, ${rgbToHex(...lo)}, ${rgbToHex(...hi)})`;
      });
    this.rows.forEach((row, i) => {
      row.range.max = String(maxes[i]);
      row.range.value = String(vals[i]);
      row.num.textContent = String(vals[i]);
      row.range.style.setProperty('--track', tracks[i]);
    });
  }

  _marker(ctx, x, y, r, fill) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(0,0,0,0.45)';
    ctx.beginPath();
    ctx.arc(x, y, r + 2, 0, Math.PI * 2);
    ctx.stroke();
  }

  _wireWheel() {
    let part = null;
    const at = e => {
      const r = this.canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    // the point in the diamond's own (unturned) square, -half..half
    const local = (x, y) => {
      const { c } = this.geo;
      const dx = x - c;
      const dy = y - c;
      const k = Math.SQRT1_2;
      return [(dx + dy) * k, (dy - dx) * k];
    };
    const apply = (x, y) => {
      const { c, half } = this.geo;
      if (part === 'ring') {
        this.h = ((Math.atan2(-(y - c), x - c) * 180) / Math.PI + 360) % 360;
      } else {
        const [lx, ly] = local(x, y);
        this.s = Math.max(0, Math.min(1, (lx + half) / (half * 2)));
        this.v = 1 - Math.max(0, Math.min(1, (ly + half) / (half * 2)));
      }
      this.hex = rgbToHex(...hsvToRgb(this.h, this.s, this.v));
      this.draw();
      this.onChange(this.hex);
    };
    this.canvas.addEventListener('pointerdown', e => {
      const [x, y] = at(e);
      const { c, inner, half } = this.geo;
      const [lx, ly] = local(x, y);
      const r = Math.hypot(x - c, y - c);
      if (Math.abs(lx) <= half + 8 && Math.abs(ly) <= half + 8) part = 'diamond';
      else if (r >= inner - 14) part = 'ring';
      else return;
      e.preventDefault();
      this.canvas.setPointerCapture(e.pointerId);
      apply(x, y);
    });
    this.canvas.addEventListener('pointermove', e => {
      if (part) apply(...at(e));
    });
    const end = () => {
      if (!part) return;
      part = null;
      this.onCommit(this.hex);
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
  }
}
