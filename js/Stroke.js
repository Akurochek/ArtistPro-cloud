// Touch positions come in whole steps and the hand trembles a little: drawn
// through as they are, a straight line comes out wavy — the more so the
// slower it's drawn (many samples close together). So each sample is moved
// onto a straight line fitted through its neighbours along the path (the
// near ones count more). How far along it looks is by distance, not by the
// number of samples, and as wide as the path there is straight: from the
// narrowest width up, a wider fit is taken only while the samples keep
// within about a pixel of it. Straight runs come out straight; small
// curves and corners keep their shape.
//
// All in screen pixels (`unit`: how many of the stroke's units one is).
const WIDTHS = [2, 4, 8, 16]; // how far a fit looks (the bell curve's sigma)
const REACH = 2.5; // sigmas: samples further than this don't count
const FIT_GOOD = 0.45; // off the fitted line (rms) by this much: taken whole
const FIT_BAD = 0.8; // by this much: not at all
// samples closer than this (screen px) to the previous one: nothing but jitter
const MIN_STEP = 0.5;
// a sample this far (along the path) behind the finger no longer moves
const SETTLED = REACH * WIDTHS[WIDTHS.length - 1];

// raw[i] smoothed. raw: { x, y, pressure, s: how far along the path }
function smoothed(raw, i, unit) {
  const c = raw[i];
  const out = { x: c.x, y: c.y, pressure: c.pressure };
  for (const width of WIDTHS) {
    const sigma = width * unit;
    const reach = REACH * sigma;
    let w = 0, t = 0, tt = 0, x = 0, y = 0, tx = 0, ty = 0, xx = 0, yy = 0, pr = 0;
    const add = q => {
      const d = q.s - c.s;
      const k = Math.exp((-d * d) / (2 * sigma * sigma));
      const qx = q.x - c.x;
      const qy = q.y - c.y;
      w += k; t += k * d; tt += k * d * d;
      x += k * qx; y += k * qy; tx += k * d * qx; ty += k * d * qy;
      xx += k * qx * qx; yy += k * qy * qy;
      pr += k * q.pressure;
    };
    for (let j = i; j >= 0 && c.s - raw[j].s <= reach; j--) add(raw[j]);
    for (let j = i + 1; j < raw.length && raw[j].s - c.s <= reach; j++) add(raw[j]);
    const vt = tt - (t * t) / w;
    if (vt < 1e-9) continue; // no neighbours this near
    const bx = (tx - (t * x) / w) / vt;
    const by = (ty - (t * y) / w) / vt;
    const off = (xx - (x * x) / w - bx * bx * vt + yy - (y * y) / w - by * by * vt) / w;
    const rms = Math.sqrt(Math.max(0, off)) / unit;
    const take = Math.max(0, Math.min(1, (FIT_BAD - rms) / (FIT_BAD - FIT_GOOD)));
    if (!take) break;
    out.x += (c.x + (x - bx * t) / w - out.x) * take;
    out.y += (c.y + (y - by * t) / w - out.y) * take;
    out.pressure += (pr / w - out.pressure) * take;
    if (take < 1) break;
  }
  return out;
}

// reflection of `b` through `a` — stands in for the missing neighbour
// before the first / after the last sample when there are only two
const reflect = (a, b) => ({ x: 2 * a.x - b.x, y: 2 * a.y - b.y, pressure: a.pressure });

// the point that would follow a, b, c if the line kept turning the way it
// turns at b — a better stand-in neighbour at the ends than a reflection,
// which would straighten the first and last segment of a curve
const MAX_TURN = Math.PI / 3;
function continueCurve(a, b, c) {
  const turn = Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x);
  const t = Math.max(-MAX_TURN, Math.min(MAX_TURN, Math.atan2(Math.sin(turn), Math.cos(turn))));
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  return { x: c.x + vx * cos - vy * sin, y: c.y + vx * sin + vy * cos, pressure: c.pressure };
}

// The direction of the line at b, between a and c: of the circle through the
// three. (By their distances alone — Catmull–Rom — a fast curve, a sample
// every 25° or so and unevenly apart, came out with corners at them.)
function directionAt(a, b, c) {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  const u = Math.hypot(ux, uy);
  const v = Math.hypot(vx, vy);
  if (u < 1e-6) return Math.atan2(vy, vx);
  if (v < 1e-6) return Math.atan2(uy, ux);
  // on that circle: turned from the first chord by half of its arc, which
  // is the angle at c
  const wx = c.x - a.x;
  const wy = c.y - a.y;
  const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const atC = Math.abs(Math.atan2(vx * wy - vy * wx, vx * wx + vy * wy));
  return Math.atan2(uy, ux) + Math.sign(turn) * Math.min(atC, Math.abs(turn));
}

// by how much the line turns at b
function turnAt(a, b, c) {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  return Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
}

const wrap = t => Math.atan2(Math.sin(t), Math.cos(t));

// how long a Bézier's arm is, in thirds of the chord, for the angles between
// the chord and the line's direction at this end and at the other (J. Hobby;
// arcs come out round)
function arm(t, f) {
  const st = Math.sin(t);
  const sf = Math.sin(f);
  const ct = Math.cos(t);
  const cf = Math.cos(f);
  const n = 2 + Math.SQRT2 * (st - sf / 16) * (sf - st / 16) * (ct - cf);
  const d = 1 + ((Math.sqrt(5) - 1) / 2) * ct + ((3 - Math.sqrt(5)) / 2) * cf;
  // (at a sharp corner: no loops)
  return Math.max(0, Math.min(1.6, n / Math.max(0.6, d)));
}

// Cubic Bézier control points for the centripetal Catmull–Rom segment
// p1→p2 (neighbours p0, p3): for sharp turns — it keeps them tight, with no
// overshooting or loops.
function cornerControls(p0, p1, p2, p3) {
  const d1 = Math.sqrt(Math.hypot(p1.x - p0.x, p1.y - p0.y));
  const d2 = Math.sqrt(Math.hypot(p2.x - p1.x, p2.y - p1.y));
  const d3 = Math.sqrt(Math.hypot(p3.x - p2.x, p3.y - p2.y));
  const c1 = d1 < 1e-6 ? p1 : {
    x: (d1 * d1 * p2.x - d2 * d2 * p0.x + (2 * d1 * d1 + 3 * d1 * d2 + d2 * d2) * p1.x) / (3 * d1 * (d1 + d2)),
    y: (d1 * d1 * p2.y - d2 * d2 * p0.y + (2 * d1 * d1 + 3 * d1 * d2 + d2 * d2) * p1.y) / (3 * d1 * (d1 + d2)),
  };
  const c2 = d3 < 1e-6 ? p2 : {
    x: (d3 * d3 * p1.x - d2 * d2 * p3.x + (2 * d3 * d3 + 3 * d3 * d2 + d2 * d2) * p2.x) / (3 * d3 * (d3 + d2)),
    y: (d3 * d3 * p1.y - d2 * d2 * p3.y + (2 * d3 * d3 + 3 * d3 * d2 + d2 * d2) * p2.y) / (3 * d3 * (d3 + d2)),
  };
  return [c1, c2];
}

// Cubic Bézier control points for the piece p1→p2 (neighbours p0, p3). The
// curve goes through every sample, in one direction from both sides there:
// round where the line bends, tight where it turns sharply.
const ROUND = (55 * Math.PI) / 180; // turning up to this at a sample: a curve
const SHARP = (95 * Math.PI) / 180; // from this: a corner
function segmentControls(p0, p1, p2, p3) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [p1, p2];
  const chord = Math.atan2(dy, dx);
  const tight = cornerControls(p0, p1, p2, p3);
  const turn = Math.max(turnAt(p0, p1, p2), turnAt(p1, p2, p3));
  const c = Math.max(0, Math.min(1, (turn - ROUND) / (SHARP - ROUND)));
  if (c === 1) return tight;
  const a = directionAt(p0, p1, p2);
  const b = directionAt(p1, p2, p3);
  const t = wrap(a - chord);
  const f = wrap(chord - b);
  const l1 = (len * arm(t, f)) / 3;
  const l2 = (len * arm(f, t)) / 3;
  const mix = (r, q) => ({ x: r.x + (q.x - r.x) * c, y: r.y + (q.y - r.y) * c });
  return [
    mix({ x: p1.x + Math.cos(a) * l1, y: p1.y + Math.sin(a) * l1 }, tight[0]),
    mix({ x: p2.x - Math.cos(b) * l2, y: p2.y - Math.sin(b) * l2 }, tight[1]),
  ];
}

// Draws a stroke incrementally as it comes in, as a smooth curve
// through the samples. A segment needs the sample after it to know its
// shape, and a sample moves a little while more come after it (smoothed):
// with `whole` the last bit, up to the finger, is drawn anew with every
// sample; without it drawing runs that bit behind and end() draws it.
// (The previous approach — straight first piece, then curves between
// midpoints — showed a straight bit and a corner at the start of fast
// strokes, where samples are far apart.)
//
// paint(box, draw): the surface. box is the document-space area the piece
// can touch ({ x0, y0, x1, y1 }); draw(ctx) draws it on a context in
// document units with the stroke's color / blend mode already set (it may
// be called once per tile the box spans).
// widths this close (4%) are drawn as one: pieces of one width make one
// shape, so their soft edges don't add up where they meet
const widthKey = w => Math.round(Math.log(Math.max(0.05, w)) / Math.log(1.04));
const widthOf = key => Math.pow(1.04, key);

export class StrokeRenderer {
  // whole: each new piece redraws the stroke there as one shape over what
  // was under it before the stroke — paint(box, draw) is then told
  // (box.redraw) to put that back first (the caller knows it). Without it
  // pieces are drawn one over another and their soft edges add up at the
  // joins: a small bump on the edge at each one.
  constructor(paint, { whole = false, unit = 1 } = {}) {
    this.paint = paint;
    this.unit = unit; // a screen pixel in the stroke's units
    this.whole = whole;
    this.raw = []; // as they came
    this.points = []; // smoothed
    this.settled = 0; // points before this one are final
    this.segs = [];
    this.baseWidth = 1;
    // set: every piece this wide, whatever the pressure (fill borders)
    this.fixedWidth = null;
  }

  // every piece near box (document units) as one shape per width, in order
  _drawAll(ctx, box) {
    // (a little past the box: the caller puts back a pixel or two more)
    const x0 = box.x0 - 3;
    const y0 = box.y0 - 3;
    const x1 = box.x1 + 3;
    const y1 = box.y1 + 3;
    const near = this.segs.filter(s => s.box.x0 <= x1 && s.box.x1 >= x0 && s.box.y0 <= y1 && s.box.y1 >= y0);
    let key = null;
    let prev = null;
    const flush = () => {
      if (key !== null) {
        ctx.lineWidth = widthOf(key);
        ctx.stroke();
      }
    };
    for (const s of near) {
      if (s.key !== key) {
        flush();
        key = s.key;
        ctx.beginPath();
        prev = null;
      }
      if (s.dot) {
        ctx.moveTo(s.p.x, s.p.y);
        ctx.lineTo(s.p.x + 0.001, s.p.y);
        prev = null;
        continue;
      }
      if (prev !== s.i - 1) ctx.moveTo(s.p1.x, s.p1.y);
      ctx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, s.p2.x, s.p2.y);
      prev = s.i;
    }
    flush();
  }

  begin(point, baseWidth) {
    this.points = [point];
    this.raw = [{ ...point, s: 0 }];
    this.settled = 0;
    this.baseWidth = baseWidth;
    this.segs = [];
    if (this.whole) {
      const w = this.fixedWidth ?? baseWidth * point.pressure;
      const m = w / 2 + 2;
      const box = { x0: point.x - m, y0: point.y - m, x1: point.x + m, y1: point.y + m, redraw: true };
      this.segs.push({ dot: true, p: point, key: widthKey(w), i: -10, box });
      this.paint(box, ctx => this._drawAll(ctx, box));
      return;
    }
    const radius = (this.fixedWidth ?? baseWidth * point.pressure) / 2;
    const m = radius + 1;
    this.paint({ x0: point.x - m, y0: point.y - m, x1: point.x + m, y1: point.y + m }, ctx => {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
    });
  }

  extend(point, baseWidth) {
    const last = this.raw[this.raw.length - 1];
    if (!last) return;
    const step = Math.hypot(point.x - last.x, point.y - last.y);
    if (step < MIN_STEP * this.unit) return;
    this.baseWidth = baseWidth;
    this.raw.push({ ...point, s: last.s + step });
    this._update(false);
  }

  // smooths the samples that can still move and draws what's new
  _update(ended) {
    const { raw, points } = this;
    const n = raw.length;
    if (n < 2) return;
    const from = this.settled;
    // (what's drawn piece by piece starts at the dot already there)
    for (let i = from; i < n; i++) points[i] = i === 0 && !this.whole ? raw[0] : smoothed(raw, i, this.unit);
    const end = raw[n - 1].s - SETTLED * this.unit;
    while (this.settled < n && (ended || raw[this.settled].s < end)) this.settled++;
    if (!this.whole) {
      // only pieces whose four samples are final
      const upTo = ended ? n - 1 : this.settled - 2;
      for (let i = Math.max(0, from - 2); i < upTo; i++) this._segment(i);
      return;
    }
    // the pieces a moved sample shapes go (the dot too, once there's a
    // line) and are made again; the area of both is redrawn
    const first = Math.max(0, from - 2);
    const area = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, redraw: true };
    const cover = b => {
      area.x0 = Math.min(area.x0, b.x0);
      area.y0 = Math.min(area.y0, b.y0);
      area.x1 = Math.max(area.x1, b.x1);
      area.y1 = Math.max(area.y1, b.y1);
    };
    while (this.segs.length && (this.segs[this.segs.length - 1].dot || this.segs[this.segs.length - 1].i >= first)) cover(this.segs.pop().box);
    for (let i = first; i < n - 1; i++) cover(this._segment(i));
    this.paint(area, ctx => this._drawAll(ctx, area));
  }

  // draws samples[i] → samples[i + 1]
  _segment(i) {
    const pts = this.points;
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p0 = i > 0 ? pts[i - 1]
      : pts.length >= 3 ? continueCurve(pts[2], pts[1], pts[0]) : reflect(p1, p2);
    const p3 = i + 2 < pts.length ? pts[i + 2]
      : i >= 1 ? continueCurve(pts[i - 1], p1, p2) : reflect(p2, p1);
    const [c1, c2] = segmentControls(p0, p1, p2, p3);
    const lineWidth = this.fixedWidth ?? this.baseWidth * ((p1.pressure + p2.pressure) / 2);
    // a Bézier stays inside the box of its control points
    const m = lineWidth / 2 + 2;
    const xs = [p1.x, c1.x, c2.x, p2.x];
    const ys = [p1.y, c1.y, c2.y, p2.y];
    const box = { x0: Math.min(...xs) - m, y0: Math.min(...ys) - m, x1: Math.max(...xs) + m, y1: Math.max(...ys) + m };
    if (this.whole) {
      this.segs.push({ p1, c1, c2, p2, key: widthKey(lineWidth), i, box });
      return box; // (drawn by _update)
    }
    this.paint(box, ctx => {
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p2.x, p2.y);
      ctx.stroke();
    });
    return box;
  }

  // the finger lifted: what's left is drawn
  end() {
    if (!this.whole) this._update(true);
    this.raw = [];
    this.points = [];
  }
}
