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

// the version the page runs (the service worker's — the files come from
// its cache), logged at the start and once it's known; '?' without one
function appVersion() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return Promise.resolve('?');
  return new Promise(resolve => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve('?'), 2000);
    ch.port1.onmessage = e => { clearTimeout(timer); resolve(String(e.data)); };
    sw.postMessage('version', [ch.port2]);
  });
}
appVersion().then(async version => {
  dlog('version', { version });
  // on the home screen too. No service worker yet (the very first start):
  // the files just came from the network, so the version there is this one
  if (version === '?') {
    const sw = await fetch('sw.js', { cache: 'no-store' }).then(r => r.text()).catch(() => '');
    version = sw.match(/CACHE_NAME = .*(v\d+)/)?.[1] ?? '';
  }
  const el = document.getElementById('homeVersion');
  el.textContent = version;
  // A newer one on the server: normally it arrives by itself in a few
  // seconds (index.html). When the browser's update is stuck it never does —
  // so there's a button for it
  if (!navigator.serviceWorker?.controller) return;
  const num = v => Number(String(v).match(/v(\d+)/)?.[1] ?? 0);
  const look = async () => {
    const sw = await fetch('sw.js', { cache: 'no-store' }).then(r => (r.ok ? r.text() : '')).catch(() => '');
    const latest = sw.match(/CACHE_NAME = .*(v\d+)/)?.[1];
    if (num(latest) <= num(version) || el.querySelector('a')) return;
    dlog('newer', { version, latest });
    const a = document.createElement('a');
    a.href = 'update.html';
    a.textContent = `Обновить до ${latest}`;
    el.append(' · ', a);
  };
  look();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) look(); });
});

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
