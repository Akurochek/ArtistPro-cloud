// The colour panel: a ring of hues with a square inside it (to the right:
// more saturated, up: brighter), the colour as #hex, and the last colours
// used. Changes apply while the finger moves (onChange(hex)); onCommit(hex)
// once it lifts.

const RECENT_KEY = 'artist-recent-colors';
const RECENT_MAX = 8;

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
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

export class ColorWheel {
  constructor({ panel, onChange, onCommit }) {
    this.panel = panel;
    this.onChange = onChange;
    this.onCommit = onCommit;
    this.h = 0;
    this.s = 0;
    this.v = 0;
    this.hex = '#000000';
    this.size = 248; // css px
    this.recent = [];
    try {
      const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      if (Array.isArray(saved)) this.recent = saved.filter(c => /^#[0-9a-f]{6}$/i.test(c)).slice(0, RECENT_MAX);
    } catch {
      // none remembered
    }

    panel.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'color-head';
    this.swatch = document.createElement('span');
    this.swatch.className = 'color-now';
    this.hexEl = document.createElement('span');
    this.hexEl.className = 'color-hex';
    head.append(this.swatch, this.hexEl);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'color-wheel';
    this.canvas.style.width = this.canvas.style.height = this.size + 'px';

    this.recentEl = document.createElement('div');
    this.recentEl.className = 'color-recent';

    panel.append(head, this.canvas, this.recentEl);
    this.ringImage = null;
    this._wire();
    this._showRecent();
  }

  // the geometry, css px from the canvas' top left
  get geo() {
    const c = this.size / 2;
    const outer = c - 2;
    const inner = outer - 26;
    const half = Math.floor((inner - 8) / Math.SQRT2);
    return { c, outer, inner, half };
  }

  setColor(hex) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
    const [h, s, v] = rgbToHsv(...hexToRgb(hex));
    // grey or black has no hue of its own: keep the one there was
    if (s > 0 && v > 0) this.h = h;
    this.s = s;
    this.v = v;
    this.hex = hex.toLowerCase();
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
    for (const c of this.recent) {
      const b = document.createElement('button');
      b.className = 'color-chip';
      b.style.background = c;
      b.title = c;
      b.addEventListener('click', () => {
        this.setColor(c);
        this.onChange(this.hex);
        this.onCommit(this.hex);
      });
      this.recentEl.appendChild(b);
    }
    this.recentEl.style.display = this.recent.length ? '' : 'none';
  }

  // the ring once: a hue for every angle (0° = red, at the right, clockwise)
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
        const [R, G, B] = hsvToRgb(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360, 1, 1);
        const i = (y * n + x) * 4;
        d[i] = R; d[i + 1] = G; d[i + 2] = B;
        // soft edges
        d[i + 3] = 255 * Math.max(0, Math.min(1, outer + 0.5 - r, r - inner + 0.5));
      }
    }
    const cv = document.createElement('canvas');
    cv.width = cv.height = n;
    cv.getContext('2d').putImageData(img, 0, 0);
    return cv;
  }

  draw() {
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
    ctx.setTransform(px, 0, 0, px, 0, 0);
    const { c, outer, inner, half } = this.geo;
    // the square: the hue, whiter to the left, darker downwards
    const x0 = c - half;
    const y0 = c - half;
    const side = half * 2;
    ctx.fillStyle = `hsl(${this.h}, 100%, 50%)`;
    ctx.fillRect(x0, y0, side, side);
    let g = ctx.createLinearGradient(x0, 0, x0 + side, 0);
    g.addColorStop(0, '#fff');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x0, y0, side, side);
    g = ctx.createLinearGradient(0, y0, 0, y0 + side);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, '#000');
    ctx.fillStyle = g;
    ctx.fillRect(x0, y0, side, side);
    // markers: on the ring at the hue, in the square at the colour
    const a = (this.h * Math.PI) / 180;
    const rm = (outer + inner) / 2;
    this._marker(ctx, c + Math.cos(a) * rm, c + Math.sin(a) * rm, 11, `hsl(${this.h}, 100%, 50%)`);
    this._marker(ctx, x0 + this.s * side, y0 + (1 - this.v) * side, 9, this.hex);

    this.swatch.style.background = this.hex;
    this.hexEl.textContent = this.hex.toUpperCase();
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
    ctx.strokeStyle = 'rgba(0,0,0,0.5)';
    ctx.beginPath();
    ctx.arc(x, y, r + 2, 0, Math.PI * 2);
    ctx.stroke();
  }

  _wire() {
    let part = null;
    const at = e => {
      const r = this.canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const apply = (x, y) => {
      const { c, half } = this.geo;
      if (part === 'ring') {
        this.h = ((Math.atan2(y - c, x - c) * 180) / Math.PI + 360) % 360;
      } else {
        this.s = Math.max(0, Math.min(1, (x - (c - half)) / (half * 2)));
        this.v = 1 - Math.max(0, Math.min(1, (y - (c - half)) / (half * 2)));
      }
      this.hex = rgbToHex(...hsvToRgb(this.h, this.s, this.v));
      this.draw();
      this.onChange(this.hex);
    };
    this.canvas.addEventListener('pointerdown', e => {
      const [x, y] = at(e);
      const { c, inner, half } = this.geo;
      const r = Math.hypot(x - c, y - c);
      if (Math.abs(x - c) <= half + 10 && Math.abs(y - c) <= half + 10) part = 'square';
      else if (r >= inner - 12) part = 'ring';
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
