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
const CACHE_VERSION = 'online-170';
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
const ANON_KEY = 'sb_publishable_m7AzH_z5XszRXlxw8J82TA_JBpezsSC';
let WAITERS = [];
// wait (briefly) for the page to tell us who is signed in, instead of asking the server with an old or missing login
// needValid: only a renewed login (or a clear 'signed out') counts; an old saved one does not end the wait
function freshAuth(ms, needValid) {
  return new Promise(res => {
    const done = a => { if (needValid && a && a.token && !tokenOk(a)) return; clearTimeout(t); WAITERS = WAITERS.filter(f => f !== done); res(a); };
    const t = setTimeout(() => { WAITERS = WAITERS.filter(f => f !== done); res(null); }, ms);
    WAITERS.push(done);
  });
}
// V2.9.27: alert for new access requests (sent by the server even while the app is closed)
self.addEventListener('push', event => {
  let d = {}; try { d = event.data ? event.data.json() : {}; } catch (e) { try { d = { body: event.data.text() }; } catch (e2) {} }
  event.waitUntil(self.registration.showNotification(d.title || 'Study Manager', {
    body: d.body || 'New access request', tag: d.tag || 'sm-requests', renotify: true,
    icon: new URL('./icon-192-v2.png', self.registration.scope).href, badge: new URL('./icon-192-v2.png', self.registration.scope).href,
    data: { url: d.url || './?sm=requests' }
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || './?sm=requests', self.registration.scope).href;
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.indexOf(self.registration.scope) === 0) {
        try { c.postMessage({ type: 'sm-open-requests' }); await c.focus(); return; } catch (e) {}
      }
    }
    await self.clients.openWindow(target);
  })());
});

self.addEventListener('message', event => {
  const d = event.data || {};
  if (d.type === 'sm-warm') {   // the page opened a subject: save its PDFs on this device quietly, so tapping one opens it at once
    event.waitUntil(warmFiles((d.urls || []).filter(u => typeof u === 'string' && u.startsWith(FILE_PREFIX)).slice(0, 40)));
    return;
  }
  if (d.type === 'sm-presign') {   // the page lists the PDFs it may be asked for: sign them now, in one call, so opening one does not wait for the signing round trips
    event.waitUntil((async () => {
      try {
        const au = await readAuth(); if (!au || !au.anon) return;
        const bearer = tokenOk(au) ? au.token : au.anon;
        (d.urls || []).slice(0, 200).forEach(u => {
          if (typeof u !== 'string' || !u.startsWith(FILE_PREFIX)) return;
          const rest = decodeURIComponent(new URL(u).pathname.slice('/storage/v1/object/public/'.length));
          const i = rest.indexOf('/'); if (i < 1) return;
          const h = SIGNED.get(rest); if (h && h.exp > Date.now() + 5 * 60 * 1000) return;
          signOne(rest.slice(0, i), rest.slice(i + 1), bearer, au.anon).catch(() => {});
        });
        await new Promise(r => setTimeout(r, 1500));
      } catch (e) {}
    })());
    return;
  }
  if (d.type !== 'sm-auth') return;
  event.waitUntil((async () => {
    AUTH_MEM = { token: d.token || null, exp: d.exp || 0, anon: d.anon || null };
    WAITERS.slice().forEach(f => { try { f(AUTH_MEM); } catch (e) {} });
    try { const c = await caches.open(AUTH_CACHE); await c.put(AUTH_URL, new Response(JSON.stringify(AUTH_MEM))); } catch (e) {}
  })());
});
const tokenOk = a => !!(a && a.token && a.exp * 1000 > Date.now() + 5000);
// ── Signed addresses: a file is asked for with a one-off link, so the browser sends a plain request
// (no extra "permission check" round trip per file, which was what made pictures and PDF previews crawl).
// Many files asked at nearly the same moment are signed together in ONE call.
const SIGNED = new Map();          // 'bucket/path' -> { url, exp } | { missing: true, exp }
const BATCH = {};
let SIGN_FAILS = 0, SIGN_OFF_UNTIL = 0;
const SB_BASE = 'https://zljjldkcwzhszajioelb.supabase.co';
function signOne(bucket, path, bearer, anon) {
  let b = BATCH[bucket];
  if (!b || b.paths.size >= 100) {
    b = { paths: new Set() }; BATCH[bucket] = b;
    b.p = new Promise(r => setTimeout(r, 25)).then(async () => {
      if (BATCH[bucket] === b) delete BATCH[bucket];
      const paths = [...b.paths];
      const res = await fetch(SB_BASE + '/storage/v1/object/sign/' + bucket, { method: 'POST', mode: 'cors', headers: { Authorization: 'Bearer ' + bearer, apikey: anon, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600, paths }) });
      if (!res.ok) throw new Error('sign ' + res.status);
      const arr = await res.json(); const exp = Date.now() + 50 * 60 * 1000;
      (Array.isArray(arr) ? arr : []).forEach(x => {
        if (!x || !x.path) return;
        if (x.signedURL && !x.error) SIGNED.set(bucket + '/' + x.path, { url: SB_BASE + '/storage/v1' + x.signedURL, exp });
        else if (/not.?found/i.test(String(x.error || ''))) SIGNED.set(bucket + '/' + x.path, { missing: true, exp: Date.now() + 60 * 1000 });
      });
    });
  }
  b.paths.add(path);
  return b.p;
}
async function signedFetch(url, init, bearer, anon) {
  if (Date.now() < SIGN_OFF_UNTIL) return null;
  const u = new URL(url);
  const rest = decodeURIComponent(u.pathname.slice('/storage/v1/object/public/'.length));
  const i = rest.indexOf('/'); if (i < 1) return null;
  const bucket = rest.slice(0, i), path = rest.slice(i + 1), key = rest;
  let hit = SIGNED.get(key);
  if (!hit || hit.exp < Date.now()) {
    try { await signOne(bucket, path, bearer, anon); SIGN_FAILS = 0; }
    catch (e) { if (++SIGN_FAILS >= 3) SIGN_OFF_UNTIL = Date.now() + 10 * 60 * 1000; return null; }
    hit = SIGNED.get(key);
  }
  if (!hit) return null;
  if (hit.missing) return new Response(null, { status: 404 });
  const hd = {}; const r0 = init && init.headers && (init.headers.get ? init.headers.get('Range') : init.headers.Range);
  if (r0) hd.Range = r0;
  const r = await fetch(hit.url, { mode: 'cors', headers: hd });
  if (r.ok) return r;
  if (r.status === 400 || r.status === 401 || r.status === 403) SIGNED.delete(key);
  if (r.status === 404) return r;
  return null;
}
// a shaky phone connection drops a request now and then: try again a few times before giving up
async function fileFetch(url, init) {
  let last;
  for (let i = 0; i < 4; i++) {
    try { const r = await fileFetchOnce(url, init); if (r.status < 500 || i === 3) return r; last = r; }
    catch (e) { last = e; if (i === 3) throw e; }
    await new Promise(r => setTimeout(r, 500 * (i + 1)));
  }
  if (last instanceof Response) return last; throw last;
}
async function fileFetchOnce(url, init) {
  let a = await readAuth();
  if (!a) { const n = await freshAuth(2500); if (n) a = n; }                       // not told yet: give the page a moment
  else if (a.token && !tokenOk(a)) { const n = await freshAuth(15000, true); if (n) a = n; } // a login that ran out: wait for the renewed one (slow connections need time)
  if (!a || !a.anon) return fetch(url, init);   // still nothing: the plain address (works while the files are public)
  const real = url.replace('/storage/v1/object/public/', '/storage/v1/object/authenticated/');
  const go = (bearer, key) => {
    const h = new Headers((init && init.headers) || {}); h.set('Authorization', 'Bearer ' + bearer); h.set('apikey', key || a.anon);
    return fetch(real, Object.assign({}, init, { mode: 'cors', headers: h }));
  };
  const own = tokenOk(a) ? a.token : null;
  if (!(init && init.method === 'HEAD')) { try { const sr = await signedFetch(url, init, own || a.anon, a.anon); if (sr) return sr; } catch (e) {} }
  let res = await go(own || a.anon);
  if (res.status === 401 || res.status === 403) {
    if (own) { const r2 = await go(a.anon); if (r2.ok) return r2; }               // a login that ran out: ask as a visitor
  }
  return res;
}

const APP_SHELL = [
  './',
  './index.html',
  './cloud.js',
  './admin-ui.js',
  './supabase.min.js',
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

const WARMING = new Map();            // url -> promise of a file that is being saved right now (a tap on it waits for the same download)
let WARM_BYTES = 0;
async function warmFiles(urls) {
  try {
    const cache = await caches.open(FILE_CACHE);
    let i = 0;
    const lane = async () => {
      while (i < urls.length) {
        const url = urls[i++];
        if (WARM_BYTES > 200 * 1048576 || WARMING.has(url)) continue;
        try { if (await cache.match(url)) continue; } catch (e) { continue; }
        const job = (async () => {
          const res = await fileFetch(url, { mode: 'cors' });
          if (!res || !res.ok || res.status !== 200) return;
          const len = +res.headers.get('content-length') || 0;
          if (len > 30 * 1048576) { try { res.body && res.body.cancel(); } catch (e) {} return; }   // very big files are only saved when they are opened
          WARM_BYTES += len;
          await cache.put(url, res);
        })();
        WARMING.set(url, job);
        try { await job; } catch (e) {} finally { WARMING.delete(url); }
      }
    };
    await Promise.all([lane(), lane()]);
  } catch (e) {}
}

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

    // A new version whose own files did not all arrive must not take over: the current version keeps running
    // and this one is tried again on the next visit (a half-saved update showed "CloudDB is not defined")
    for (const must of ['./index.html', './cloud.js', './admin-ui.js']) {
      if (!(await shellCache.match(must))) { await caches.delete(SHELL_CACHE); throw new Error('[sw] update incomplete: ' + must); }
    }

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
      const warming = WARMING.get(url);
      if (warming) { try { await Promise.race([warming, new Promise(r => setTimeout(r, 25000))]); } catch (e) {} }   // already being saved: wait for that same download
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
      if (res && res.ok) return res;
      // The network failed or answered with an error (a site update still spreading): an older saved copy of this
      // same file is better than a broken page ("CloudDB is not defined")
      try {
        for (const key of await caches.keys()) {
          if (!key.startsWith(SHELL_PREFIX) || key === SHELL_CACHE) continue;
          const old = await (await caches.open(key)).match(req, { ignoreSearch: true });
          if (old) return old;
        }
      } catch (e) { /* fall through */ }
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
