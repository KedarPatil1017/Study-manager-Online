// Study Manager — Service Worker
// Strategy:
//  - App shell (index.html, manifest, icons): network-first, falling back to
//    cache when offline. You're actively iterating on index.html, so this
//    always serves the latest version when online, and the last-known-good
//    version when offline.
//  - CDN dependencies (Font Awesome, Google Fonts, pdf.js): cache-first.
//    These are versioned/pinned URLs that never change content, so once
//    cached they're served instantly and never re-fetched. This also
//    transparently catches the *sub-resources* those stylesheets reference
//    (the actual .woff2 font files, pdf.worker.min.js, etc.) the first time
//    each is requested — no need to know their exact dynamic URLs in advance.
//
// Bump CACHE_VERSION whenever index.html (or anything in APP_SHELL) changes,
// so returning visitors pick up the update instead of a stale cached copy.
const CACHE_VERSION = 'online-102';
// Every GitHub Pages repository of one account shares this storage, so the name
// carries this app's own address: copies in other repositories can't clear it.
const SHELL_PREFIX = `sm-shell:${self.registration.scope}:`;
const SHELL_CACHE = SHELL_PREFIX + CACHE_VERSION;
const CDN_CACHE = 'study-manager-cdn-v1'; // pinned libraries: kept across app updates
// Study files (PDFs, images) from Supabase storage. Every upload has its own unique address, so a cached
// copy is never out of date. Kept across app updates; the in-app 'Offline storage' dialog fills/clears it.
const FILE_CACHE = 'sm-files-v1';
const FILE_PREFIX = 'https://zljjldkcwzhszajioelb.supabase.co/storage/v1/object/public/';
// V2.0: the files are private on the server. The app keeps using the same file addresses (so saved copies and
// pictures keep working); here the address is swapped for the signed-in way of asking, with the person's login.
const AUTH_CACHE = 'sm-auth-v1';
const AUTH_URL = new URL('./__auth__', self.registration.scope).href;
let AUTH_MEM = null;
async function readAuth() {
  if (AUTH_MEM) return AUTH_MEM;
  try { const c = await caches.open(AUTH_CACHE); const r = await c.match(AUTH_URL); if (r) AUTH_MEM = await r.json(); } catch (e) {}
  return AUTH_MEM;
}
self.addEventListener('message', event => {
  const d = event.data || {};
  if (d.type !== 'sm-auth') return;
  event.waitUntil((async () => {
    AUTH_MEM = { token: d.token || null, exp: d.exp || 0, anon: d.anon || null };
    try { const c = await caches.open(AUTH_CACHE); await c.put(AUTH_URL, new Response(JSON.stringify(AUTH_MEM))); } catch (e) {}
  })());
});
async function fileFetch(url, init) {
  const a = await readAuth();
  if (!a || !a.anon) return fetch(url, init);   // not told yet: the plain address (works while the files are public)
  const real = url.replace('/storage/v1/object/public/', '/storage/v1/object/authenticated/');
  const go = bearer => {
    const h = new Headers((init && init.headers) || {}); h.set('Authorization', 'Bearer ' + bearer); h.set('apikey', a.anon);
    return fetch(real, Object.assign({}, init, { mode: 'cors', headers: h }));
  };
  const own = a.token && a.exp * 1000 > Date.now() + 5000 ? a.token : null;
  const res = await go(own || a.anon);
  if (own && (res.status === 401 || res.status === 403)) return go(a.anon);   // a login that ran out: ask as a visitor
  return res;
}

const APP_SHELL = [
  './',
  './index.html',
  './cloud.js',
  './admin-ui.js',
  './manifest.json',
  './icon-192-v2.png',
  './icon-512-v2.png',
];

// Known CDN entry points — precached up front so the very first offline
// visit (even before the user has opened every screen) already has icons,
// fonts, and the PDF library ready to go.
const CDN_SHELL = [
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js',
];

const CDN_ORIGINS = [
  'https://cdnjs.cloudflare.com',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://cdn.jsdelivr.net',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const shellCache = await caches.open(SHELL_CACHE);
    // Cache each shell file individually (not addAll) — addAll is all-or-nothing,
    // so a single missing/renamed file (e.g. during the icon-path mixup earlier)
    // would silently void caching for every other file too. This way, one
    // failure only skips that one file.
    await Promise.all(APP_SHELL.map(async path => {
      try {
        const res = await fetch(path, { cache: 'reload' }); // skip the HTTP cache
        if (res && res.ok) await shellCache.put(path, res.clone());
      } catch (err) {
        console.warn('[sw] shell precache skipped:', path);
      }
    }));

    const cdnCache = await caches.open(CDN_CACHE);
    // Fetch CDN entries individually (not addAll) so one failure — e.g. no
    // network on first install — doesn't abort caching the rest.
    await Promise.all(CDN_SHELL.map(async url => {
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (res && res.ok) await cdnCache.put(url, res.clone());
      } catch (err) {
        console.warn('[sw] CDN precache skipped (offline during install):', url);
      }
    }));

    self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        // only this app's own old versions
        .filter(key => key.startsWith(SHELL_PREFIX) && key !== SHELL_CACHE)
        .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

function isCdnRequest(url) {
  return CDN_ORIGINS.some(origin => url.startsWith(origin));
}

// Parks shared files in their own cache (the page imports them), then opens the app.
// Nothing is uploaded anywhere: this request never leaves the device.
async function receiveShare(request) {
  const scope = self.registration.scope;
  let result = '1';
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter(f => typeof f !== 'string' && f.size);
    const cache = await caches.open('sm-share:' + scope);
    const stamp = Date.now();
    await Promise.all(files.map((file, i) => cache.put(
      new URL(`./__shared__/${stamp}-${i}`, scope).href,
      new Response(file, { headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name || ''),
      } })
    )));
  } catch (err) {
    result = 'error';
  }
  return Response.redirect(new URL('./index.html?share=' + result, scope).href, 303);
}

self.addEventListener('fetch', event => {
  const req = event.request;
  // Android Share menu → this app (see "share_target" in manifest.json)
  if (req.method === 'POST') {
    const target = new URL('./share-target', self.registration.scope);
    const url = new URL(req.url);
    if (url.origin === target.origin && url.pathname === target.pathname) event.respondWith(receiveShare(req));
    return;
  }
  if (req.method === 'HEAD' && req.url.startsWith(FILE_PREFIX)) { event.respondWith(fileFetch(req.url, { method: 'HEAD' })); return; }
  if (req.method !== 'GET') return; // never intercept writes

  const url = req.url;

  // ── Study files: cache-first, saved on first use so they open offline later ──
  if (url.startsWith(FILE_PREFIX)) {
    if (req.headers.has('range')) { event.respondWith(fileFetch(url, { headers: { Range: req.headers.get('range') } })); return; } // partial requests (PDF page streaming) go to the network, with the login
    event.respondWith((async () => {
      const cache = await caches.open(FILE_CACHE);
      const hit = await cache.match(url);
      if (hit) return hit;
      const res = await fileFetch(url, { mode: 'cors' }); // a readable (non-opaque) copy, so it can be cached cheaply
      if (res && res.ok && res.status === 200) event.waitUntil(cache.put(url, res.clone()).catch(() => {}));
      return res;
    })());
    return;
  }

  // ── CDN assets: cache-first (they're pinned/versioned, content never changes) ──
  if (isCdnRequest(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const res = await fetch(req, { mode: req.mode === 'navigate' ? 'same-origin' : 'cors' });
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (err) {
        // Truly offline and never cached — let it fail; the app's own
        // Unicode icon fallback and system-font fallback take over from here.
        throw err;
      }
    })());
    return;
  }

  // ── App shell (same-origin): stale-while-revalidate ──
  // Serve the cached shell instantly when we have one (this is what makes
  // both online AND offline loads fast — no waiting on a network round-trip
  // before the page can paint), while a fetch runs in the background to
  // refresh the cache for the *next* load. Previously this was network-first,
  // which meant every single load — even on a fast connection — blocked on a
  // full network fetch of index.html before anything showed up; any network
  // slowness directly became load-time slowness. Freshness is unaffected:
  // the background fetch still updates the cache every time, so updates are
  // picked up on the very next load, same as before.
  if (url.startsWith(self.location.origin)) {
    event.respondWith((async () => {
      const cache  = await caches.open(SHELL_CACHE);
      const cached = await cache.match(req, { ignoreSearch: true });

      // 'no-cache' = always revalidate with the server, so the page, cloud.js and admin-ui.js can never come from
      // different versions (a mix of old and new files was one cause of a stuck black screen)
      const networkFetch = fetch(req, { cache: 'no-cache' }).then(res => {
        if (res && res.ok && !res.redirected) cache.put(req, res.clone());
        return res;
      }).catch(() => null);

      if (cached) {
        // Don't block the response on the network — update happens silently.
        event.waitUntil(networkFetch);
        return cached;
      }

      // Nothing cached yet (e.g. very first load): must wait on the network.
      const res = await networkFetch;
      if (res) return res;
      // Navigations fall back to the cached app shell (SPA-style)
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      throw new Error('[sw] shell fetch failed and nothing cached for: ' + url);
    })());
  }
});
