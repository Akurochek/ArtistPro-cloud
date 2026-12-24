// own prefix: the computer version (artist-cache-*) may share the origin
const CACHE_PREFIX = 'artist-cloud-';
// bump with every change, here and in js/app.js (VERSION): a new version is
// fetched whole, in the background
const CACHE_NAME = `${CACHE_PREFIX}v130`;

const APP_SHELL = [
  './',
  './index.html',
  './css/style.css',
  './manifest.json',
  './js/BackgroundDialog.js',
  './js/BlobKey.js',
  './js/Compute.js',
  './js/DebugLog.js',
  './js/Display.js',
  './js/Easing.js',
  './js/ExportDialog.js',
  './js/Frame.js',
  './js/GestureMath.js',
  './js/History.js',
  './js/HomeScreen.js',
  './js/Icons.js',
  './js/Layer.js',
  './js/LayerManager.js',
  './js/LayerStack.js',
  './js/LayersPanel.js',
  './js/MergeLayers.js',
  './js/Mp4Muxer.js',
  './js/NewCanvasDialog.js',
  './js/ObjectLayer.js',
  './js/ProjectBackup.js',
  './js/ProjectFormat.js',
  './js/ProjectLayers.js',
  './js/Selection.js',
  './js/SelectionOverlay.js',
  './js/Storage.js',
  './js/SoftStroke.js',
  './js/MovSound.js',
  './js/Sound.js',
  './js/SoundFile.js',
  './js/SoundTrack.js',
  './js/Stroke.js',
  './js/TapFix.js',
  './js/Timeline.js',
  './js/VideoExport.js',
  './js/AnimExport.js',
  './js/Liquify.js',
  './js/VideoImport.js',
  './js/VideoImportDialog.js',
  './js/VideoEditor.js',
  './js/VideoPlacement.js',
  './js/ViewTransform.js',
  './js/Warp.js',
  './js/app.js',
  './js/compute.worker.js',
  './js/computeOps.js',
  './js/floodFill.js',
  './js/hash.js',
  './js/main.js',
  './js/ColorWheel.js',
  './js/LineScale.js',
  './js/TileCodec.js',
  './js/wasmCore.js',
  './js/wasm/artist_core.wasm',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

// a new version: every file fetched fresh (not from the browser's cache)
// into a cache of its own; then it waits until the page asks it to take
// over (index.html) — on the home screen only. Taking over while a project
// is open gave the old page new files, and they didn't fit together. Pages
// older than v114 can't ask: over those it takes over by itself
const ASKING_SINCE = 114;
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => caches.keys())
      .then(names => {
        const old = names.some(n => n.startsWith(CACHE_PREFIX) && Number(n.slice(CACHE_PREFIX.length + 1)) < ASKING_SINCE);
        return old ? self.skipWaiting() : undefined;
      }),
  );
});

// the page asks which version it's running (the debug log notes it)
self.addEventListener('message', event => {
  if (event.data === 'take-over') self.skipWaiting();
  if (event.data === 'version') event.ports[0]?.postMessage(CACHE_NAME.slice(CACHE_PREFIX.length));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(
        names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map(name => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

// Cache first: the app's files come from this version's cache at once, no
// waiting on the network — a reload is near instant. All of them from the
// same version: a newer one only arrives whole (install above), so old and
// new files never mix. Anything not in the list is fetched and kept.
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // the dev server's log (dev_server.py): always the live answer
  if (url.pathname.endsWith('/__log')) return;
  // what's asked to learn of a new version, and the page that brings it
  if (/\/(sw\.js|update\.html)$/.test(url.pathname)) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(cache => cache.match(event.request, { ignoreSearch: true }).then(hit => hit || fetch(event.request)
      .then(response => {
        if (response.ok) cache.put(event.request, response.clone());
        return response;
      })
      .catch(() => cache.match('./index.html')))),
  );
});
