const prefix = 'english-studio-' + self.registration.scope;
const version = prefix + 'v8.0.15';
const assets = [
  './',
  'index.html',
  'app.js',
  'app.js?v=8.0.15',
  'core.js',
  'core.js?v=8.0.14',
  'security.js',
  'vault.js',
  'pairing.js',
  'study.js',
  'study.js?v=8.0.13',
  'pdf-jobs.js',
  'player.js',
  'storage.js',
  'classroom.js',
  'classroom.js?v=8.0.13',
  'recording-upload.js',
  'mobile.js',
  'sync.js',
  'sync.js?v=8.0.13',
  'onedrive.js',
  'onedrive.js?v=8.0.15',
  'vendor/msal-browser.min.js',
  'vendor/mediabunny.min.mjs',
  'provider.js',
  'style.css',
  'style.css?v=8.0.13',
  'icon.svg',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
  'manifest.webmanifest',
  'vendor/qr.js',
  'vendor/jsqr.js',
  'vendor/fflate.js',
  'vendor/pdf.min.mjs',
  'vendor/pdf.worker.min.mjs',
];
const urls = assets.map((path) => new URL(path, self.location.href).href);
self.addEventListener('install', (e) =>
  e.waitUntil(
    caches
      .open(version)
      .then((c) =>
        c.addAll(urls.map((url) => new Request(url, { cache: 'no-cache' }))),
      ),
  ),
);
self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(prefix) && k !== version)
            .map((k) => caches.delete(k)),
        ),
      ),
  ),
);
self.addEventListener('fetch', (e) => {
  if (
    e.request.headers.has('authorization') ||
    e.request.method !== 'GET' ||
    !urls.includes(e.request.url)
  )
    return;
  e.respondWith(
    caches.open(version).then(async (cache) => {
      try {
        // Revalidate the HTML (including CSP) and scripts even within Pages' HTTP cache lifetime.
        const res = await fetch(e.request, {
          cache: e.request.cache === 'default' ? 'no-cache' : e.request.cache,
        });
        if (res.ok) await cache.put(e.request, res.clone());
        return res;
      } catch {
        return cache.match(e.request);
      }
    }),
  );
});
