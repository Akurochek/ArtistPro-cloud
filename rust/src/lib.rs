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

// ---- tile pictures: planes (js/TileCodec.js packPlanes / unpackPlanes) ----
// RGBA (n pixels) -> four planes A, R, G, B of n bytes each. Where a pixel
// is fully transparent its colour is the last colour seen (so the colour
// planes are long runs of one value); then each plane holds the change
// from the byte before. Compressed afterwards, drawings shrink a lot.

#[no_mangle]
pub unsafe extern "C" fn pack_planes(src_ptr: *const u8, n: usize, out_ptr: *mut u8) {
    let src = core::slice::from_raw_parts(src_ptr, n * 4);
    let out = core::slice::from_raw_parts_mut(out_ptr, n * 4);
    let (mut pr, mut pg, mut pb) = (0u8, 0u8, 0u8);
    let (mut la, mut lr, mut lg, mut lb) = (0u8, 0u8, 0u8, 0u8);
    for i in 0..n {
        let j = i * 4;
        let a = src[j + 3];
        if a != 0 {
            pr = src[j];
            pg = src[j + 1];
            pb = src[j + 2];
        }
        out[i] = a.wrapping_sub(la);
        out[n + i] = pr.wrapping_sub(lr);
        out[2 * n + i] = pg.wrapping_sub(lg);
        out[3 * n + i] = pb.wrapping_sub(lb);
        la = a;
        lr = pr;
        lg = pg;
        lb = pb;
    }
}

#[no_mangle]
pub unsafe extern "C" fn unpack_planes(src_ptr: *const u8, n: usize, out_ptr: *mut u8) {
    let src = core::slice::from_raw_parts(src_ptr, n * 4);
    let out = core::slice::from_raw_parts_mut(out_ptr, n * 4);
    let (mut a, mut r, mut g, mut b) = (0u8, 0u8, 0u8, 0u8);
    for i in 0..n {
        a = a.wrapping_add(src[i]);
        r = r.wrapping_add(src[n + i]);
        g = g.wrapping_add(src[2 * n + i]);
        b = b.wrapping_add(src[3 * n + i]);
        let j = i * 4;
        if a == 0 {
            out[j] = 0;
            out[j + 1] = 0;
            out[j + 2] = 0;
            out[j + 3] = 0;
        } else {
            out[j] = r;
            out[j + 1] = g;
            out[j + 2] = b;
            out[j + 3] = a;
        }
    }
}

// ---- the whole tile picture format in one go (js/TileCodec.js) ----
// "ATL1" w h + deflate(planes), or "ATD1" w h + deflate(planes - base's).
// Same bytes as the JavaScript version makes and reads.

extern crate alloc;
use alloc::vec::Vec;

const MAGIC_FULL: [u8; 4] = *b"ATL1";
const MAGIC_DELTA: [u8; 4] = *b"ATD1";

// the result of tile_encode, read by JavaScript via result_ptr / result_len
static mut RESULT: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    unsafe { (*core::ptr::addr_of!(RESULT)).as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    unsafe { (*core::ptr::addr_of!(RESULT)).len() }
}

fn header(magic: [u8; 4], w: usize, h: usize, body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(8 + body.len());
    v.extend_from_slice(&magic);
    v.push((w & 255) as u8);
    v.push((w >> 8) as u8);
    v.push((h & 255) as u8);
    v.push((h >> 8) as u8);
    v.extend_from_slice(body);
    v
}

fn planes_of(src: &[u8], n: usize) -> Vec<u8> {
    let mut out = alloc::vec![0u8; n * 4];
    unsafe { pack_planes(src.as_ptr(), n, out.as_mut_ptr()) };
    out
}

// a full tile's bytes -> its planes (None: not a full tile of n pixels)
fn inflate_full(bytes: &[u8], n: usize) -> Option<Vec<u8>> {
    if bytes.len() < 8 || bytes[..4] != MAGIC_FULL {
        return None;
    }
    let p = miniz_oxide::inflate::decompress_to_vec_with_limit(&bytes[8..], n * 4).ok()?;
    if p.len() == n * 4 { Some(p) } else { None }
}

const LEVEL: u8 = 4;

// rgba (w × h); base: a full tile's bytes or none (len 0). Returns 0: full
// tile in RESULT, 1: a difference from base in RESULT, 2: the same as base
#[no_mangle]
pub unsafe extern "C" fn tile_encode(rgba: *const u8, w: usize, h: usize, base: *const u8, base_len: usize) -> u32 {
    let n = w * h;
    let src = core::slice::from_raw_parts(rgba, n * 4);
    let planes = planes_of(src, n);
    let full = header(MAGIC_FULL, w, h, &miniz_oxide::deflate::compress_to_vec(&planes, LEVEL));
    let res = &mut *core::ptr::addr_of_mut!(RESULT);
    if base_len >= 8 {
        let b = core::slice::from_raw_parts(base, base_len);
        let bw = b[4] as usize | ((b[5] as usize) << 8);
        let bh = b[6] as usize | ((b[7] as usize) << 8);
        if bw == w && bh == h {
            if let Some(bp) = inflate_full(b, n) {
                let mut d = alloc::vec![0u8; n * 4];
                let mut any = 0u8;
                for i in 0..d.len() {
                    let v = planes[i].wrapping_sub(bp[i]);
                    d[i] = v;
                    any |= v;
                }
                if any == 0 {
                    *res = Vec::new();
                    return 2;
                }
                let delta = header(MAGIC_DELTA, w, h, &miniz_oxide::deflate::compress_to_vec(&d, LEVEL));
                if (delta.len() as f64) < full.len() as f64 * 0.7 {
                    *res = delta;
                    return 1;
                }
            }
        }
    }
    *res = full;
    0
}

// bytes (a tile, full or a difference) [+ its base] -> RGBA into out
// (w × h from the bytes). Returns 0, or < 0 when it can't be read
#[no_mangle]
pub unsafe extern "C" fn tile_decode(bytes: *const u8, len: usize, base: *const u8, base_len: usize, out: *mut u8) -> i32 {
    if len < 8 {
        return -1;
    }
    let b = core::slice::from_raw_parts(bytes, len);
    let w = b[4] as usize | ((b[5] as usize) << 8);
    let h = b[6] as usize | ((b[7] as usize) << 8);
    let n = w * h;
    let delta = b[..4] == MAGIC_DELTA;
    if !delta && b[..4] != MAGIC_FULL {
        return -2;
    }
    let mut planes = match miniz_oxide::inflate::decompress_to_vec_with_limit(&b[8..], n * 4) {
        Ok(p) if p.len() == n * 4 => p,
        _ => return -3,
    };
    if delta {
        if base_len < 8 {
            return -4;
        }
        let bp = match inflate_full(core::slice::from_raw_parts(base, base_len), n) {
            Some(p) => p,
            None => return -5,
        };
        for i in 0..planes.len() {
            planes[i] = planes[i].wrapping_add(bp[i]);
        }
    }
    unpack_planes(planes.as_ptr(), n, out);
    0
}

// ---- merging two tiles (js/MergeLayers.js) ----
// low and up: tile pictures (either may be absent: len 0), each with its
// base if it's a difference and its layer's opacity (0..1). up is laid over
// low. Returns 0: the merged tile's bytes in RESULT, 3: nothing there
// (all transparent), < 0: a picture couldn't be read.

unsafe fn read_tile(bytes: *const u8, len: usize, base: *const u8, base_len: usize, n: usize) -> Result<Vec<u8>, i32> {
    let mut out = alloc::vec![0u8; n * 4];
    if len == 0 {
        return Ok(out);
    }
    let r = tile_decode(bytes, len, base, base_len, out.as_mut_ptr());
    if r != 0 { Err(r) } else { Ok(out) }
}

#[no_mangle]
pub unsafe extern "C" fn tile_merge(
    low: *const u8, low_len: usize, low_base: *const u8, low_base_len: usize, low_op: f32,
    up: *const u8, up_len: usize, up_base: *const u8, up_base_len: usize, up_op: f32,
    w: usize, h: usize,
) -> i32 {
    let n = w * h;
    let a = match read_tile(low, low_len, low_base, low_base_len, n) { Ok(v) => v, Err(e) => return e };
    let b = match read_tile(up, up_len, up_base, up_base_len, n) { Ok(v) => v, Err(e) => return e };
    let mut out = alloc::vec![0u8; n * 4];
    let mut any = false;
    for i in 0..n {
        let j = i * 4;
        let al = a[j + 3] as f32 / 255.0 * low_op;
        let au = b[j + 3] as f32 / 255.0 * up_op;
        let ao = au + al * (1.0 - au);
        if ao <= 0.0 {
            continue;
        }
        any = true;
        let k = al * (1.0 - au);
        for c in 0..3 {
            let v = (b[j + c] as f32 * au + a[j + c] as f32 * k) / ao;
            out[j + c] = (v + 0.5).min(255.0) as u8;
        }
        out[j + 3] = (ao * 255.0 + 0.5).min(255.0) as u8;
    }
    let res = &mut *core::ptr::addr_of_mut!(RESULT);
    if !any || out.chunks_exact(4).all(|p| p[3] == 0) {
        *res = Vec::new();
        return 3;
    }
    let planes = planes_of(&out, n);
    *res = header(MAGIC_FULL, w, h, &miniz_oxide::deflate::compress_to_vec(&planes, LEVEL));
    0
}
