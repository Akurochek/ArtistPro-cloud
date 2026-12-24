// The app's entry: the home screen first. The editor (main.js and what it
// needs — most of the code) isn't needed there; it's fetched in the
// background meanwhile and started once a project is chosen.

import { dlog, perf } from './DebugLog.js';
import { applyIcons } from './Icons.js';
import { installTapFix } from './TapFix.js';
import { showHomeScreen } from './HomeScreen.js';

// how long the page took to come up (from the reload), and from where
function logLoad() {
  const nav = performance.getEntriesByType('navigation')[0];
  const res = performance.getEntriesByType('resource');
  const js = res.filter(r => /\.(js|wasm)$/.test(r.name));
  dlog('load', {
    shown: Math.round(performance.now()),
    html: nav ? Math.round(nav.responseEnd) : null,
    files: js.length,
    // (0: came from a cache, not the network)
    kb: Math.round(js.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
    lastFile: js.length ? Math.round(Math.max(...js.map(r => r.responseEnd))) : null,
    sw: Boolean(navigator.serviceWorker?.controller),
  });
}

// the version of these very files (the same as in sw.js). Not asked of the
// service worker: Safari can keep a stuck old one over new files
const VERSION = 'v131';

// what the service worker says it is (for the log), '?' without one
function workerVersion() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return Promise.resolve('?');
  return new Promise(resolve => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve('?'), 2000);
    ch.port1.onmessage = e => { clearTimeout(timer); resolve(String(e.data)); };
    sw.postMessage('version', [ch.port2]);
  });
}
const worker = workerVersion();
worker.then(w => dlog('version', { version: VERSION, worker: w }));

// A newer one on the server: normally it arrives by itself in a few seconds
// (index.html). When the browser's update is stuck it never does — so
// there's a button for it by the version on the home screen: looks for one
// at a tap, and says so itself once it knows of one
const versionEl = document.getElementById('homeVersion');
versionEl.textContent = VERSION;
const updateBtn = document.getElementById('updateBtn');
// the newest one's number on the server (0: none newer); throws offline
async function newerVersion() {
  // (a stuck service worker from before v116 keeps the answer: out with
  // it. Only then: done while a new version takes over, it blocked that)
  const w = Number((await worker).slice(1));
  if (w < 116) await (await caches.open(`artist-cloud-v${w}`)).delete(new URL('sw.js', location.href).href, { ignoreSearch: true });
  // (the address new each time: GitHub's own cache may lag for minutes)
  const res = await fetch(`sw.js?${Date.now()}`, { cache: 'no-store' });
  const latest = res.ok ? (await res.text()).match(/CACHE_NAME = .*v(\d+)/)?.[1] : null;
  if (!latest) throw new Error('нет ответа');
  return Number(latest) > Number(VERSION.slice(1)) ? Number(latest) : 0;
}
async function lookForNewer() {
  try {
    const latest = await newerVersion();
    if (!latest) return;
    dlog('newer', { version: VERSION, latest });
    updateBtn.textContent = `Обновить до v${latest}`;
    updateBtn.classList.add('newer');
  } catch {
    // offline
  }
}
let sayTimer = 0;
updateBtn.addEventListener('click', async () => {
  const say = text => {
    clearTimeout(sayTimer);
    updateBtn.textContent = text;
    updateBtn.disabled = false;
    sayTimer = setTimeout(() => { updateBtn.textContent = 'Обновить'; }, 2500);
  };
  clearTimeout(sayTimer);
  updateBtn.disabled = true;
  updateBtn.textContent = 'Проверяю…';
  try {
    if (await newerVersion()) location.href = 'update.html';
    else say('Уже последняя');
  } catch {
    say('Нет связи');
  }
});
if (navigator.serviceWorker?.controller) {
  // (time for it to arrive by itself first)
  const later = () => setTimeout(lookForNewer, 5000);
  later();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) later(); });
}

let editor = null;
function loadEditor() {
  if (!editor) {
    const t0 = performance.now();
    editor = import('./main.js');
    editor.then(() => {
      perf('editor-load', t0);
      // and what it asks for only when needed (import, export): in hand
      // from the start, so always of the page's own version
      for (const name of ['VideoImport', 'VideoImportDialog', 'VideoEditor', 'VideoExport', 'AnimExport', 'ProjectBackup']) import(`./${name}.js`).catch(() => {});
    }, () => {});
  }
  return editor;
}

// reduce the odds the OS clears IndexedDB storage under disk pressure —
// best-effort, browsers grant/deny silently on their own heuristics
navigator.storage?.persist?.().catch(() => {});
// what the app complained about, in the log too
const say = window.alert.bind(window);
window.alert = msg => {
  dlog('alert', { msg: String(msg).slice(0, 300) });
  say(msg);
};
applyIcons();
installTapFix();

const choice = await showHomeScreen(() => {
  logLoad();
  // the editor fetched while the list is looked at
  setTimeout(loadEditor, 200);
});
const t0 = performance.now();
try {
  const { startEditor } = await loadEditor();
  perf('editor-ready', t0);
  await startEditor(choice);
} catch (e) {
  dlog('editor-error', { msg: String(e?.message || e) });
  alert('Не удалось загрузить редактор: ' + (e?.message || e));
  location.reload();
}
