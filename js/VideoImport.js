// Turns a video file into a sequence of encoded frames by playing a hidden
// <video> element fast and copying the right moments onto a canvas (the
// ones it skipped: sought one by one) — no demuxer or
// codec library needed, and it decodes whatever the browser itself can play
// (incl. HEVC .mov straight from an iPhone camera in Safari).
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

  const times = [];
  for (let i = 0; start + i * step < end - 1e-6; i++) times.push(start + i * step);

  // each frame's encoding runs on while the video goes to the next one (a
  // canvas is copied the moment encoding starts, so the same one is drawn
  // on again at once); a few at a time, so memory stays small
  const IN_FLIGHT = 3;
  const frames = new Array(times.length);
  const pending = new Set();
  const took = { play: 0, seek: 0, sought: 0, encodeWait: 0 };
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

  let t = performance.now();
  await seekTo(video, Math.min(times[0], video.duration - 0.001));
  grab(0);
  const got = new Set([0]);
  // the rest caught while the video plays fast (seeking to each frame is
  // what took the time: every seek decodes from the last key frame); the
  // ones it skipped past are then sought one by one
  if (times.length > 1) await catchWhilePlaying(video, times, got, grab, () => pending.size >= IN_FLIGHT, () => drain(IN_FLIGHT - 1), isCancelled);
  took.play = performance.now() - t;
  t = performance.now();
  for (let i = 1; i < times.length; i++) {
    if (got.has(i)) continue;
    if (isCancelled?.()) { await Promise.allSettled(pending); return null; }
    await seekTo(video, Math.min(times[i], video.duration - 0.001));
    grab(i);
    took.sought++;
    await drain(IN_FLIGHT - 1);
  }
  took.seek = performance.now() - t;
  await drain(0);
  if (isCancelled?.()) return null;
  extractFrames.took = Object.fromEntries(Object.entries(took).map(([k, v]) => [k, Math.round(v)]));
  return frames;
}

const PLAY_RATE = 2;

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

// plays the video from frame 0 (already shown) at PLAY_RATE and, for each
// picture shown, takes the frames whose moment falls in it — the very
// picture a seek to that moment shows. Frames the browser dropped stay out
// of `got`. Stops at the last frame, the end, or when no picture comes.
function catchWhilePlaying(video, times, got, grab, behind, drain, isCancelled) {
  if (!('requestVideoFrameCallback' in video)) return Promise.resolve();
  return new Promise(resolve => {
    let k = 1;
    let last = -1;
    let dur = 1 / 30; // a picture's length — the shortest gap seen
    let finished = false;
    let watchdog = 0;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      video.removeEventListener('ended', finish);
      video.pause();
      video.playbackRate = 1;
      resolve();
    };
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(finish, 1500);
    };
    const onFrame = async (_now, meta) => {
      if (finished) return;
      if (isCancelled?.()) return finish();
      const m = meta.mediaTime;
      if (last >= 0 && m > last) dur = Math.min(dur, m - last);
      last = Math.max(last, m);
      while (k < times.length && times[k] < m + dur - 1e-4) {
        if (times[k] >= m - 1e-4) {
          grab(k);
          got.add(k);
        }
        k++;
      }
      if (k >= times.length) return finish();
      video.requestVideoFrameCallback(onFrame);
      if (!video.paused) arm();
      // encoding behind: the video waits for it
      if (behind()) {
        video.pause();
        clearTimeout(watchdog);
        await drain();
        if (finished) return;
        arm();
        video.play().catch(finish);
      }
    };
    video.addEventListener('ended', finish);
    video.playbackRate = PLAY_RATE;
    video.requestVideoFrameCallback(onFrame);
    arm();
    video.play().catch(finish);
  });
}
