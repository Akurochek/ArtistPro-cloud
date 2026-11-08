//! Pixel loops for Artist, called from js/wasmCore.js. Each one does
//! exactly what its JavaScript twin does (js/BlobKey.js hashBytes,
//! js/floodFill.js floodFillPixels, js/Warp.js warpPixels) — the same keys,
//! the same filled pixels, the same transformed picture — only faster.

use std::alloc::{alloc as raw_alloc, dealloc as raw_dealloc, Layout};

// small results (a hash, a box) are left here for JavaScript to read
static mut OUT: [u32; 8] = [0; 8];

#[no_mangle]
pub extern "C" fn out_ptr() -> *const u32 {
    core::ptr::addr_of!(OUT) as *const u32
}

#[no_mangle]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return core::ptr::null_mut();
    }
    unsafe { raw_alloc(Layout::from_size_align_unchecked(size, 8)) }
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, size: usize) {
    if !ptr.is_null() && size != 0 {
        raw_dealloc(ptr, Layout::from_size_align_unchecked(size, 8));
    }
}

unsafe fn put_out(vals: &[u32]) {
    let out = &mut *core::ptr::addr_of_mut!(OUT);
    out[..vals.len()].copy_from_slice(vals);
}

// ---- hashBytes: four 32-bit sums; JavaScript turns them into the key ----

#[no_mangle]
pub unsafe extern "C" fn hash(ptr: *const u8, len: usize) {
    let bytes = core::slice::from_raw_parts(ptr, len);
    let (mut h1, mut h2, mut h3, mut h4) = (0xdeadbeef_u32, 0x41c6ce57_u32, 0x9e3779b9_u32, 0x85ebca6b_u32);
    for &c in bytes {
        let c = c as u32;
        h1 = (h1 ^ c).wrapping_mul(2654435761);
        h2 = (h2 ^ c).wrapping_mul(1597334677);
        h3 = (h3 ^ c).wrapping_mul(2246822507);
        h4 = (h4 ^ c).wrapping_mul(3266489909);
    }
    let fin = |a: u32, b: u32| (a ^ (a >> 16)).wrapping_mul(2246822507) ^ (b ^ (b >> 13)).wrapping_mul(3266489909);
    put_out(&[fin(h1, h2), fin(h2, h3), fin(h3, h4), fin(h4, h1)]);
}

// ---- floodFillPixels ----

#[inline]
fn matches(d: &[u8], i4: usize, c: [u8; 4], tol: i32) -> bool {
    (d[i4] as i32 - c[0] as i32).abs() <= tol
        && (d[i4 + 1] as i32 - c[1] as i32).abs() <= tol
        && (d[i4 + 2] as i32 - c[2] as i32).abs() <= tol
        && (d[i4 + 3] as i32 - c[3] as i32).abs() <= tol
}

/// data: RGBA w×h (changed in place); walls: w×h bytes or null; mask: w×h
/// bytes, zeroed, receives 1 (filled) / 2 (reached under the lines' rim).
/// Returns 1 and the box (minX, minY, maxX, maxY) in OUT, or 0: nothing.
#[no_mangle]
pub unsafe extern "C" fn fill(
    data: *mut u8, w: u32, h: u32, sx: u32, sy: u32,
    fr: u32, fg: u32, fb: u32, fa: u32, tol: i32,
    walls: *const u8, seep: u32, grow: u32, mask: *mut u8,
) -> u32 {
    let (w, h) = (w as usize, h as usize);
    let n = w * h;
    let d = core::slice::from_raw_parts_mut(data, n * 4);
    let walls = if walls.is_null() { None } else { Some(core::slice::from_raw_parts(walls, n)) };
    let vis = core::slice::from_raw_parts_mut(mask, n);
    let fill = [fr as u8, fg as u8, fb as u8, fa as u8];
    let start = sy as usize * w + sx as usize;
    let s4 = start * 4;
    let target = [d[s4], d[s4 + 1], d[s4 + 2], d[s4 + 3]];
    if matches(d, s4, fill, 0) {
        return 0;
    }
    if let Some(wl) = walls {
        if wl[start] != 0 {
            return 0;
        }
    }
    let wall = |i: usize| walls.map_or(false, |wl| wl[i] != 0);
    let (mut min_x, mut max_x, mut min_y, mut max_y) = (sx as usize, sx as usize, sy as usize, sy as usize);
    let mut stack: Vec<u32> = vec![start as u32];
    vis[start] = 1;
    while let Some(idx) = stack.pop() {
        let idx = idx as usize;
        let i4 = idx * 4;
        d[i4..i4 + 4].copy_from_slice(&fill);
        let x = idx % w;
        let y = idx / w;
        if x < min_x { min_x = x; }
        if x > max_x { max_x = x; }
        if y < min_y { min_y = y; }
        if y > max_y { max_y = y; }
        let try_push = |ni: usize, vis: &mut [u8], stack: &mut Vec<u32>| {
            if vis[ni] != 0 || wall(ni) {
                return;
            }
            if matches(d, ni * 4, target, tol) {
                vis[ni] = 1;
                stack.push(ni as u32);
            }
        };
        if x > 0 { try_push(idx - 1, vis, &mut stack); }
        if x < w - 1 { try_push(idx + 1, vis, &mut stack); }
        if y > 0 { try_push(idx - w, vis, &mut stack); }
        if y < h - 1 { try_push(idx + w, vis, &mut stack); }
    }

    // creep into the fill borders next to the area
    if walls.is_some() && seep > 0 {
        let mut front: Vec<u32> = (0..n).filter(|&i| vis[i] != 0).map(|i| i as u32).collect();
        let mut step = 0;
        while step < seep && !front.is_empty() {
            let mut next = Vec::new();
            for &idx in &front {
                let idx = idx as usize;
                let x = idx % w;
                let y = idx / w;
                let cand = [
                    if x > 0 { idx as isize - 1 } else { -1 },
                    if x < w - 1 { idx as isize + 1 } else { -1 },
                    if y > 0 { idx as isize - w as isize } else { -1 },
                    if y < h - 1 { (idx + w) as isize } else { -1 },
                ];
                for &c in &cand {
                    if c < 0 { continue; }
                    let c = c as usize;
                    if vis[c] != 0 || !wall(c) { continue; }
                    if !matches(d, c * 4, target, tol) { continue; }
                    vis[c] = 1;
                    next.push(c as u32);
                    d[c * 4..c * 4 + 4].copy_from_slice(&fill);
                    let (nx, ny) = (c % w, c / w);
                    if nx < min_x { min_x = nx; }
                    if nx > max_x { max_x = nx; }
                    if ny < min_y { min_y = ny; }
                    if ny > max_y { max_y = ny; }
                }
            }
            front = next;
            step += 1;
        }
    }

    // reach under the lines' soft rim (not the tapped colour, not borders)
    let mut front: Option<Vec<u32>> = None;
    for _ in 0..grow {
        let cur = front.take().unwrap_or_else(|| (0..n).filter(|&i| vis[i] != 0).map(|i| i as u32).collect());
        let mut next = Vec::new();
        for &idx in &cur {
            let idx = idx as usize;
            let x = (idx % w) as isize;
            let y = (idx / w) as isize;
            for dy in -1..=1isize {
                let ny = y + dy;
                if ny < 0 || ny >= h as isize { continue; }
                for dx in -1..=1isize {
                    let nx = x + dx;
                    if (dx == 0 && dy == 0) || nx < 0 || nx >= w as isize { continue; }
                    let c = ny as usize * w + nx as usize;
                    if vis[c] != 0 || wall(c) { continue; }
                    if matches(d, c * 4, target, tol) { continue; }
                    vis[c] = 2;
                    next.push(c as u32);
                    let (nx, ny) = (nx as usize, ny as usize);
                    if nx < min_x { min_x = nx; }
                    if nx > max_x { max_x = nx; }
                    if ny < min_y { min_y = ny; }
                    if ny > max_y { max_y = ny; }
                }
            }
        }
        front = Some(next);
    }

    put_out(&[min_x as u32, min_y as u32, max_x as u32, max_y as u32]);
    1
}

// ---- warpPixels: the per-pixel part (JavaScript works out the box and the
// inverse mapping A..I, as js/Warp.js squareToQuad) ----

#[inline]
fn to_u8(v: f64) -> u8 {
    // as a Uint8ClampedArray stores it: nearest, ties to even, 0..255
    let r = v.round_ties_even();
    if r <= 0.0 { 0 } else if r >= 255.0 { 255 } else { r as u8 }
}

#[no_mangle]
pub unsafe extern "C" fn warp(
    src: *const u8, sw: u32, sh: u32, out: *mut u8, ow: u32, oh: u32, x0: i32, y0: i32,
    a: f64, b: f64, c: f64, d: f64, e: f64, f: f64, g: f64, hh: f64, i: f64,
) {
    let (sw, sh, ow, oh) = (sw as usize, sh as usize, ow as usize, oh as usize);
    let s = core::slice::from_raw_parts(src, sw * sh * 4);
    let o = core::slice::from_raw_parts_mut(out, ow * oh * 4);
    let (swf, shf) = (sw as f64, sh as f64);
    for y in 0..oh {
        let py = y0 as f64 + y as f64 + 0.5;
        let px0 = x0 as f64 + 0.5;
        let mut sw0 = a * px0 + b * py + c;
        let mut tw0 = d * px0 + e * py + f;
        let mut w0 = g * px0 + hh * py + i;
        for x in 0..ow {
            let ss = sw0 / w0;
            let tt = tw0 / w0;
            sw0 += a;
            tw0 += d;
            w0 += g;
            if !(ss > -0.01 && ss < 1.01 && tt > -0.01 && tt < 1.01) {
                continue;
            }
            let u = ss * swf - 0.5;
            let v = tt * shf - 0.5;
            let ui = u.floor();
            let vi = v.floor();
            let fu = u - ui;
            let fv = v - vi;
            let (ui, vi) = (ui as i64, vi as i64);
            let (mut r, mut gg, mut bb, mut al) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
            for k in 0..4 {
                let px = ui + (k & 1);
                let py = vi + (k >> 1);
                if px < 0 || py < 0 || px >= sw as i64 || py >= sh as i64 {
                    continue;
                }
                let wgt = (if k & 1 != 0 { fu } else { 1.0 - fu }) * (if k >> 1 != 0 { fv } else { 1.0 - fv });
                let idx = (py as usize * sw + px as usize) * 4;
                let aw = s[idx + 3] as f64 * wgt;
                r += s[idx] as f64 * aw;
                gg += s[idx + 1] as f64 * aw;
                bb += s[idx + 2] as f64 * aw;
                al += aw;
            }
            if al <= 0.0 {
                continue;
            }
            let j = (y * ow + x) * 4;
            o[j] = to_u8(r / al);
            o[j + 1] = to_u8(gg / al);
            o[j + 2] = to_u8(bb / al);
            o[j + 3] = to_u8(al);
        }
    }
}

// ---- smoothUp: lines bigger with smooth crisp edges (js/LineScale.js) ----

// [1 2 1]² / 16 blur in premultiplied colour, back to plain RGBA
fn soften(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    let n = w * h;
    let mut p = vec![0f32; n * 4];
    for i in 0..n {
        let j = i * 4;
        let a = src[j + 3];
        if a == 0 {
            continue;
        }
        let f = a as f32 / 255.0;
        p[j] = src[j] as f32 * f;
        p[j + 1] = src[j + 1] as f32 * f;
        p[j + 2] = src[j + 2] as f32 * f;
        p[j + 3] = a as f32;
    }
    let mut tmp = vec![0f32; n * 4];
    for y in 0..h {
        for x in 0..w {
            let j = (y * w + x) * 4;
            let l = if x > 0 { j - 4 } else { j };
            let r = if x + 1 < w { j + 4 } else { j };
            for c in 0..4 {
                tmp[j + c] = (p[l + c] + 2.0 * p[j + c] + p[r + c]) * 0.25;
            }
        }
    }
    let mut out = vec![0u8; n * 4];
    let row = w * 4;
    // (rounded as JavaScript's Uint8ClampedArray does: halves to even)
    let clamp = |v: f32| -> u8 { if v <= 0.0 { 0 } else if v >= 255.0 { 255 } else { (v as f64).round_ties_even() as u8 } };
    for y in 0..h {
        for x in 0..w {
            let j = (y * w + x) * 4;
            let u = if y > 0 { j - row } else { j };
            let d = if y + 1 < h { j + row } else { j };
            let a = (tmp[u + 3] + 2.0 * tmp[j + 3] + tmp[d + 3]) * 0.25;
            if a < 0.5 {
                continue;
            }
            let f = 255.0 / a;
            out[j] = clamp((tmp[u] + 2.0 * tmp[j] + tmp[d]) * 0.25 * f);
            out[j + 1] = clamp((tmp[u + 1] + 2.0 * tmp[j + 1] + tmp[d + 1]) * 0.25 * f);
            out[j + 2] = clamp((tmp[u + 2] + 2.0 * tmp[j + 2] + tmp[d + 2]) * 0.25 * f);
            out[j + 3] = clamp(a);
        }
    }
    out
}

// the strongest alpha within r of each pixel (a square)
fn max_around(src: &[u8], w: usize, h: usize, r: usize) -> Vec<u8> {
    let n = w * h;
    let mut t = vec![0u8; n];
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let xa = x.saturating_sub(r);
            let xb = (x + r).min(w - 1);
            let mut m = 0u8;
            for xx in xa..=xb {
                let a = src[(row + xx) * 4 + 3];
                if a > m {
                    m = a;
                }
            }
            t[row + x] = m;
        }
    }
    let mut out = vec![0u8; n];
    for y in 0..h {
        let ya = y.saturating_sub(r);
        let yb = (y + r).min(h - 1);
        for x in 0..w {
            let mut m = 0u8;
            for yy in ya..=yb {
                let a = t[yy * w + x];
                if a > m {
                    m = a;
                }
            }
            out[y * w + x] = m;
        }
    }
    out
}

#[no_mangle]
pub unsafe extern "C" fn smooth_up(src_ptr: *const u8, w: usize, h: usize, k: f64, out_ptr: *mut u8, ow: usize, oh: usize) {
    let src0 = core::slice::from_raw_parts(src_ptr, w * h * 4);
    let out = core::slice::from_raw_parts_mut(out_ptr, ow * oh * 4);
    let src = soften(src0, w, h);
    let near = max_around(&src, w, h, 2);
    let slope = k * 0.85;
    let sx = w as f64 / ow as f64;
    let sy = h as f64 / oh as f64;
    let wi = w as i64;
    let hi = h as i64;
    let clamp = |v: f64| -> u8 { if v <= 0.0 { 0 } else if v >= 255.0 { 255 } else { v.round_ties_even() as u8 } };
    for yy in 0..oh {
        let fy = (yy as f64 + 0.5) * sy - 0.5;
        let fl = fy.floor();
        let ty = fy - fl;
        let mut y0 = fl as i64;
        let mut y1 = y0 + 1;
        if y0 < 0 { y0 = 0; }
        if y1 > hi - 1 { y1 = hi - 1; }
        if y0 > hi - 1 { y0 = hi - 1; }
        let r0 = y0 as usize * w;
        let r1 = y1 as usize * w;
        for xx in 0..ow {
            let fx = (xx as f64 + 0.5) * sx - 0.5;
            let flx = fx.floor();
            let tx = fx - flx;
            let mut x0 = flx as i64;
            let mut x1 = x0 + 1;
            if x0 < 0 { x0 = 0; }
            if x1 > wi - 1 { x1 = wi - 1; }
            if x0 > wi - 1 { x0 = wi - 1; }
            let (x0, x1) = (x0 as usize, x1 as usize);
            let i00 = (r0 + x0) * 4;
            let i01 = (r0 + x1) * 4;
            let i10 = (r1 + x0) * 4;
            let i11 = (r1 + x1) * 4;
            let a00 = src[i00 + 3];
            let a01 = src[i01 + 3];
            let a10 = src[i10 + 3];
            let a11 = src[i11 + 3];
            let o = (yy * ow + xx) * 4;
            let max4 = a00.max(a01).max(a10).max(a11);
            if max4 == 0 {
                out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 0;
                continue;
            }
            let max = near[r0 + x0].max(near[r0 + x1]).max(near[r1 + x0]).max(near[r1 + x1]) as f64;
            let w00 = (1.0 - tx) * (1.0 - ty);
            let w01 = tx * (1.0 - ty);
            let w10 = (1.0 - tx) * ty;
            let w11 = tx * ty;
            let p00 = a00 as f64 * w00;
            let p01 = a01 as f64 * w01;
            let p10 = a10 as f64 * w10;
            let p11 = a11 as f64 * w11;
            let a = p00 + p01 + p10 + p11;
            let alpha = if a00 == a01 && a00 == a10 && a00 == a11 && a00 as f64 == max {
                max
            } else if max < 24.0 {
                a
            } else {
                let n = a / max;
                let mut e = (n - 0.5) * slope + 0.5;
                if e < 0.0 { e = 0.0; } else if e > 1.0 { e = 1.0; }
                e * max
            };
            if a > 0.0 {
                for c in 0..3 {
                    out[o + c] = clamp((src[i00 + c] as f64 * p00 + src[i01 + c] as f64 * p01 + src[i10 + c] as f64 * p10 + src[i11 + c] as f64 * p11) / a);
                }
            } else {
                let j = if a00 != 0 { i00 } else if a01 != 0 { i01 } else if a10 != 0 { i10 } else { i11 };
                out[o] = src[j]; out[o + 1] = src[j + 1]; out[o + 2] = src[j + 2];
            }
            out[o + 3] = clamp(alpha);
        }
    }
}
