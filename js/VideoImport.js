// Turns a video file into a sequence of encoded frames by seeking a hidden
// <video> element to each moment and copying it onto a canvas — no demuxer
// or codec library needed, and it decodes whatever the browser itself can
// play (incl. HEVC .mov straight from an iPhone camera in Safari). (Caught
// while it played fast, some pictures were already the next one: frames got
// lost and others doubled.)
//
// Frames are JPEG-encoded from a single canvas, a few at a time, so the
// import never holds more than a few decoded frames in memory.

import { encodeCanvas } from './Frame.js';
import { drawPlaced } from './VideoPlacement.js';

const LOAD_TIMEOUT_MS = 20000;
const SEEK_TIMEOUT_MS = 10000;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// resolves on the first of `events`; rejects on a media error, or with
// `stage` in the message if nothing happens within timeoutMs
function waitFor(video, events, stage, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Видео не отвечает (${stage})`));
    }, timeoutMs);
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => {
      cleanup();
      reject(new Error(`Не удалось прочитать видео — формат не поддерживается? (${stage}, код ${video.error?.code ?? '?'})`));
    };
    function cleanup() {
      clearTimeout(timer);
      for (const ev of events) video.removeEventListener(ev, onOk);
      video.removeEventListener('error', onErr);
    }
    for (const ev of events) video.addEventListener(ev, onOk);
    video.addEventListener('error', onErr);
  });
}

// opens the file and reads its metadata; call close() when done
export async function openVideo(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.preload = 'auto';
  // iOS Safari only decodes frames for an element that's in the document
  // and not fully transparent
  video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none;';
  document.body.appendChild(video);
  const close = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  };
  try {
    const meta = waitFor(video, ['loadedmetadata'], 'загрузка', LOAD_TIMEOUT_MS);
    video.src = url;
    video.load();
    await meta;
    // iOS Safari ignores preload and fetches no picture data until playback
    // starts — kick it with a muted inline play (allowed without a gesture),
    // then pause; seeks after that get real frames
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      const data = waitFor(video, ['loadeddata', 'canplay'], 'первый кадр', LOAD_TIMEOUT_MS);
      try {
        await Promise.race([video.play(), sleep(3000)]);
      } catch {
        // autoplay refused — some browsers load data without it anyway
      }
      await data;
    }
    video.pause();
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error('Не удалось определить длину видео');
    }
    return { video, duration: video.duration, width: video.videoWidth, height: video.videoHeight, close };
  } catch (e) {
    close();
    throw e;
  }
}

export async function seekTo(video, t) {
  if (Math.abs(video.currentTime - t) < 1e-3 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const presented = 'requestVideoFrameCallback' in video
    ? new Promise(resolve => video.requestVideoFrameCallback(() => resolve()))
    : null;
  const seeked = waitFor(video, ['seeked'], `перемотка на ${t.toFixed(2)} с`, SEEK_TIMEOUT_MS);
  video.currentTime = t;
  try {
    await seeked;
  } catch (e) {
    // a missed 'seeked' isn't fatal if the element did land there
    if (video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) throw e;
  }
  // 'seeked' can fire before the new frame is actually presented — wait for
  // it when the browser can tell us (bounded: an identical frame never fires)
  if (presented) await Promise.race([presented, sleep(120)]);
}

// how many frames a piece gives, one every `step` seconds (a scrap of the
// last one, from a length a little over, isn't a frame)
export const sampleCount = (start, end, step) => Math.max(1, Math.ceil((end - start) / step - 0.2));

// seeks to t and says when the picture shown there begins (or t, when the
// browser doesn't tell)
async function pictureStart(video, t) {
  if (!('requestVideoFrameCallback' in video)) {
    await seekTo(video, t);
    return t;
  }
  let began = null;
  // (already there, nothing would be shown anew)
  if (Math.abs(video.currentTime - t) < 1e-3) await seekTo(video, t > 0.3 ? t - 0.3 : Math.min(t + 0.3, video.duration - 0.001));
  const id = video.requestVideoFrameCallback((_now, meta) => { began = meta.mediaTime; });
  await seekTo(video, t);
  if (began === null) video.cancelVideoFrameCallback(id);
  return began !== null && began <= t + 0.002 && t - began < 0.2 ? began : t;
}

// returns [{ blob, duration }] with duration in animation ticks.
// placement: from placeVideo(), in document units (docWidth wide);
// encoding: 'jpeg' when the placed video covers the whole canvas, 'png'
// (keeps the uncovered rest transparent) otherwise
export async function extractFrames(opened, { width, height, docWidth, placement, encoding, start, end, step, ticksPerFrame, onProgress, isCancelled }) {
  const { video } = opened;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Moments are counted from where the first picture begins, and each is
  // taken a little inside its picture: right on the border between two it
  // was now the one, now the other
  const first = await pictureStart(video, Math.min(start, video.duration - 0.001));
  const inside = Math.min(step / 2, 0.02);
  const times = Array.from({ length: sampleCount(first, end, step) }, (_, i) => Math.min(first + i * step + inside, video.duration - 0.001));

  // each frame's encoding runs on while the video goes to the next one (a
  // canvas is copied the moment encoding starts, so the same one is drawn
  // on again at once); a few at a time, so memory stays small
  const IN_FLIGHT = 3;
  const frames = new Array(times.length);
  const pending = new Set();
  const took = { seek: 0, encodeWait: 0 };
  let done = 0;
  // the video's picture now -> frame i
  const grab = i => {
    ctx.clearRect(0, 0, width, height);
    drawPlaced(ctx, video, placement, width / docWidth);
    const p = encodeCanvas(canvas, encoding).then(blob => {
      frames[i] = { blob, duration: ticksPerFrame };
      onProgress?.(++done, times.length);
    });
    pending.add(p);
    p.finally(() => pending.delete(p)).catch(() => {});
  };
  const drain = async (max) => {
    const t = performance.now();
    while (pending.size > max) await Promise.race(pending);
    took.encodeWait += performance.now() - t;
  };

  const t = performance.now();
  for (let i = 0; i < times.length; i++) {
    if (isCancelled?.()) { await Promise.allSettled(pending); return null; }
    await seekTo(video, times[i]);
    grab(i);
    await drain(IN_FLIGHT - 1);
  }
  took.seek = performance.now() - t;
  await drain(0);
  if (isCancelled?.()) return null;
  extractFrames.took = Object.fromEntries(Object.entries(took).map(([k, v]) => [k, Math.round(v)]));
  return frames;
}

// whether the video has see-through parts (a clip with a transparent
// background: HEVC with alpha .mov from an iPhone app, WebM with alpha) —
// looked at, small, at its start, middle and end
export async function hasTransparency(opened, start, end) {
  const { video } = opened;
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = Math.max(1, Math.round((96 * video.videoHeight) / Math.max(1, video.videoWidth)));
  const x = c.getContext('2d', { willReadFrequently: true });
  try {
    for (const t of [start, (start + end) / 2, end - 0.05]) {
      await seekTo(video, Math.max(0, Math.min(t, video.duration - 0.001)));
      x.clearRect(0, 0, c.width, c.height);
      x.drawImage(video, 0, 0, c.width, c.height);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
    }
  } catch {
    // can't tell: kept see-through (PNG) to be safe
    return true;
  }
  return false;
}
