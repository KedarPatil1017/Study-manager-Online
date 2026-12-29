/* Study Manager Online - cloud data layer (v2: offline copy, parallel uploads)
 *
 * Makes Supabase look like the local IndexedDB the app was written for, so the
 * existing app code keeps working unchanged. Visitors can read; only the admin
 * account can write (enforced by Supabase row-level security, not just by this file).
 *
 *   subjects  -> table public.subjects
 *   content   -> table public.content   (files live in the public "materials" bucket,
 *                                         records carry the file's public URL as .content)
 *   pdfThumbs -> small local IndexedDB (device cache only, regenerated when missing)
 *
 * Offline: the last copy of all subject/content records is kept on the device and used
 * to open the app instantly (then refreshed from the server in the background).
 * Files that were opened (or saved with "Offline storage") are kept by the service worker.
 */
window._smCloudBuild = 151;
(function () {
  'use strict';

  const SUPABASE_URL = 'https://zljjldkcwzhszajioelb.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_m7AzH_z5XszRXlxw8J82TA_JBpezsSC';
  const ADMIN_EMAIL  = 'kedarp8494@gmail.com';
  // A mobile number can be used instead of an email. It is kept as a hidden login ID (nothing is ever sent to it).
  const PHONE_DOMAIN = 'phone.studymanager.in';
  const PHONE_RE = new RegExp('^91(\\d{10})@' + PHONE_DOMAIN.replace(/\./g, '\\.') + '$', 'i');
  const BUCKET       = 'materials';
  const MAX_FILE     = 50 * 1024 * 1024;
  const UPLOAD_PARALLEL = 6;
  const FILE_CACHE   = 'sm-files-v1';
  // localStorage keys the app uses for shared settings (titles, icons, subject order)
  const SYNC_KEYS = ['subjectsOrder', 'materialsIconData', 'headerIconData', 'homePageTitle', 'materialsPageTitle'];

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: {
      persistSession: true, autoRefreshToken: true, detectSessionInUrl: true,
      // If another tab or the installed app window holds the login lock for too long, carry on instead of freezing
      lock: async (name, acquireTimeout, fn) => {
        if (!navigator.locks) return fn();
        const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 3000);
        try { return await navigator.locks.request(name, { signal: ac.signal }, async () => { clearTimeout(t); return fn(); }); }
        catch (e) { clearTimeout(t); if (e && e.name === 'AbortError') return fn(); throw e; }
      }
    }
  });

  const CloudDB = { sb, isAdmin: false, email: null, ready: false, onChange: null, FILE_CACHE };
  window.CloudDB = CloudDB;

  const origSet = Storage.prototype.setItem;
  const origRemove = Storage.prototype.removeItem;

  // ── helpers ───────────────────────────────────────────────────────────────
  const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const isPrivSubj = sid => { const s = subjects.get(Number(sid)); return !!(s && s.isPrivate); };   // (subjects is defined further down; only called later)
  const pubUrl = path => SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/');
  const PUB_PREFIX = SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/';
  const pathFromUrl = u => (typeof u === 'string' && u.startsWith(PUB_PREFIX)) ? decodeURIComponent(u.slice(PUB_PREFIX.length)) : null;
  const isData = s => typeof s === 'string' && s.startsWith('data:');
  const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic' };
  const toBlob = async dataUrl => (await fetch(dataUrl)).blob();
  const fail = msg => { const e = new Error(msg); e.name = 'CloudError'; return e; };
  const mb = n => (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
  const online = () => navigator.onLine !== false;
  // turn server refusals into plain words
  // a request that gets no answer must not freeze every later save: give up after a while with a clear message
  const tmo = (p, ms) => { let t; return Promise.race([Promise.resolve(p), new Promise((_, rej) => { t = setTimeout(() => rej(fail('The server did not answer. Check your internet connection and try again.')), ms); })]).finally(() => clearTimeout(t)); };
  // tell the Main Admin (quietly) that an admin ran into a rule. Never blocks or breaks anything.
  let lastBlocked = '';
  CloudDB.noteBlocked = (kind, title) => {
    try {
      if (!CloudDB.isAdmin || CloudDB.isMain || !sb) return;
      const k = kind + '|' + (title || ''), now = Date.now();
      if (k === lastBlocked.k && now - lastBlocked.t < 20000) return;
      lastBlocked = { k, t: now };
      Promise.resolve(sb.rpc('note_blocked', { p_kind: kind, p_subject: title || null })).then(() => {}, () => {});
    } catch (x) {}
  };
  const why = e => {
    const m = (e && e.message) || String(e || '');
    if (/Subject limit reached/i.test(m)) { CloudDB.noteBlocked('limit'); return m.slice(m.search(/Subject limit reached/i)); }
    if (/row-level security|permission denied|not allowed/i.test(m)) {
      let cur = null; try { cur = typeof currentSubjectId !== 'undefined' ? currentSubjectId : null; } catch (x) {}
      const s = cur != null ? subjects.get(Number(cur)) : null;
      if (s && !CloudDB.isMain && s.locked) { CloudDB.noteBlocked('locked', s.title); return 'This subject is locked by the Main Admin.'; }
      if (s && !CloudDB.isMain && CloudDB.isAdmin && !CloudDB.inScope(cur)) { CloudDB.noteBlocked('noaccess', s.title); return 'You no longer have access to this subject.'; }
      CloudDB.noteBlocked('denied', s ? s.title : '');
      return "You don't have permission to do that.";
    }
    return m;
  };

  // ── upload progress (bar at the bottom while files are going up) ──────────
  const prog = { total: 0, done: 0, failed: 0, bytes: 0 };
  let pendingWrites = 0;
  let progHideTimer = null, lastChangeFire = 0;

  function injectUi() {
    if (document.getElementById('cloudUiStyle')) return;
    const st = document.createElement('style');
    st.id = 'cloudUiStyle';
    st.textContent =
      '#cloudProg{position:fixed;left:12px;right:12px;bottom:calc(68px + env(safe-area-inset-bottom,0px));max-width:460px;margin:0 auto;z-index:20000;background:#1e1e1e;border:1px solid #333;border-radius:14px;padding:12px 14px;box-shadow:0 8px 30px rgba(0,0,0,.6);color:#e5e5e5;font-size:.85rem;display:none}' +
      '#cloudProg .cp-top{display:flex;justify-content:space-between;gap:10px;margin-bottom:8px}' +
      '#cloudProg .cp-bar{height:6px;border-radius:3px;background:#333;overflow:hidden}' +
      '#cloudProg .cp-fill{height:100%;width:0;background:#e2e2e6;transition:width .25s ease}' +
      '#cloudProg.err .cp-fill{background:#ef5350}' +
      '#cloudOffline{position:fixed;bottom:calc(68px + env(safe-area-inset-bottom,0px));left:50%;transform:translateX(-50%);z-index:20000;background:#2a2a2a;border:1px solid #444;color:#ffcc80;font-size:.78rem;padding:6px 14px;border-radius:999px;display:none;opacity:0;transition:opacity .25s ease;pointer-events:none;white-space:nowrap}' +
      '.cloud-modal-body{font-size:.88rem;color:#ddd}' +
      '.cloud-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #2a2a2a}' +
      '.cloud-row:last-child{border-bottom:none}' +
      '.cloud-row .cr-main{flex:1;min-width:0}' +
      '.cloud-row .cr-title{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.cloud-row .cr-sub{font-size:.75rem;color:#888;margin-top:2px}' +
      '.cloud-btn{background:#e2e2e6;color:#000;border:none;border-radius:8px;padding:8px 12px;font-weight:600;font-size:.8rem;cursor:pointer;font-family:inherit;white-space:nowrap}' +
      '.cloud-btn.ghost{background:#2a2a2a;color:#ddd}' +
      '.cloud-btn:disabled{opacity:.5;cursor:default}' +
      '.cloud-ok{color:#66bb6a}.cloud-part{color:#ffb74d}.cloud-no{color:#888}' +
      '.home-select-sheet-item-check.cloud-done{background:#2e9d4f;border-color:#2e9d4f;color:#fff;font-size:11px}' +
      '.home-select-sheet-item.selected .home-select-sheet-item-check.cloud-done{background:var(--accent,#e2e2e6);border-color:var(--accent,#e2e2e6);color:#000}' +
      '.home-select-sheet-item.selected .home-select-sheet-item-check.cloud-done i{display:none}' +
      '.home-select-sheet-item-thumb{position:relative}' +
      '.home-select-sheet-item-thumb.cloud-logo{background:#000;border-radius:12px}' +
      '.home-select-sheet-item-thumb.cloud-logo img{object-fit:contain}' +
      '.cloud-dim{opacity:.45;pointer-events:none}.cloud-static{cursor:default}' +
      '.cloud-spin{border-color:#444 !important;border-top-color:#e2e2e6 !important;animation:cloudspin .8s linear infinite}' +
      '@keyframes cloudspin{to{transform:rotate(360deg)}}' +
      '.cloud-allsaved{display:flex;align-items:center;justify-content:center;gap:8px;padding:14px;border-radius:10px;background:rgba(102,187,106,.12);color:#66bb6a;font-weight:600;font-size:.92rem}' +
      '.cloud-mark{width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:.72rem;flex-shrink:0}' +
      '.cloud-mark.ok{background:rgba(102,187,106,.18);color:#66bb6a}.cloud-mark.bad{background:rgba(255,183,77,.18);color:#ffb74d}.cloud-mark.idle{border:2px solid #444}' +
      '.cloud-more{margin-top:8px;font-size:.78rem;color:#bbb}.cloud-more summary{cursor:pointer;color:#e2e2e6;margin-bottom:6px}.cloud-more div{padding:3px 0;border-top:1px solid #262626;word-break:break-word}' +
      '.home-select-sheet-footer .home-select-sheet-export-btn:disabled{opacity:1}';
    document.head.appendChild(st);
    const p = document.createElement('div');
    p.id = 'cloudProg';
    p.innerHTML = '<div class="cp-top"><span id="cpText"></span><span id="cpPct"></span></div><div class="cp-bar"><div class="cp-fill" id="cpFill"></div></div>';
    document.body.appendChild(p);
    const o = document.createElement('div');
    o.id = 'cloudOffline';
    o.textContent = '';
    document.body.appendChild(o);
  }
  // The notice appears briefly when the connection drops, or when the app is opened offline - never permanently
  let pillTimer = null;
  function flashPill(text, ms) {
    injectUi();
    const o = document.getElementById('cloudOffline');
    if (!o) return;
    o.textContent = text;
    o.style.display = 'block';
    requestAnimationFrame(() => { o.style.opacity = '1'; });
    clearTimeout(pillTimer);
    pillTimer = setTimeout(() => { o.style.opacity = '0'; setTimeout(() => { if (o.style.opacity === '0') o.style.display = 'none'; }, 250); }, ms);
  }
  CloudDB.flashPill = flashPill;
  window.addEventListener('online', () => { flashPill('Back online', 2000); bgSync(); if (CloudDB.flushSettings) CloudDB.flushSettings(); });
  window.addEventListener('offline', () => flashPill("You're offline - saved data is still available", 3500));

  function fireChange() {
    lastChangeFire = Date.now();
    try { if (typeof CloudDB.onChange === 'function') CloudDB.onChange(); } catch (e) { console.error(e); }
  }
  function progRender() {
    injectUi();
    const el = document.getElementById('cloudProg');
    if (!el) return;
    const finished = prog.done + prog.failed;
    if (prog.total === 0) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    el.classList.toggle('err', prog.failed > 0);
    const pct = Math.round((finished / prog.total) * 100);
    document.getElementById('cpFill').style.width = pct + '%';
    document.getElementById('cpPct').textContent = pct + '%';
    const allDone = finished >= prog.total;
    document.getElementById('cpText').textContent = allDone
      ? (prog.failed ? 'Finished: ' + prog.done + ' uploaded, ' + prog.failed + ' failed' : 'Done - ' + prog.done + ' file' + (prog.done === 1 ? '' : 's') + ' uploaded (' + mb(prog.bytes) + ')')
      : 'Uploading ' + (finished + 1) + ' of ' + prog.total + ' (' + mb(prog.bytes) + ' sent) - keep this page open';
    clearTimeout(progHideTimer);
    if (allDone) {
      progHideTimer = setTimeout(() => {
        if (prog.done + prog.failed >= prog.total) { prog.total = prog.done = prog.failed = prog.bytes = 0; progRender(); }
      }, prog.failed ? 8000 : 2500);
      fireChange();
    } else if (Date.now() - lastChangeFire > 4000) fireChange();
  }
  window.addEventListener('beforeunload', e => {
    if (prog.total > prog.done + prog.failed || pendingWrites > 0) { e.preventDefault(); e.returnValue = ''; }
  });

  // ── uploads: several at once, ordered database writes afterwards ─────────
  let upActive = 0; const upWait = [];
  const upAcquire = () => new Promise(res => { if (upActive < UPLOAD_PARALLEL) { upActive++; res(); } else upWait.push(res); });
  const upRelease = () => { const n = upWait.shift(); if (n) n(); else upActive--; };

  // ── small copies (thumbnails) of pictures, stored next to the originals ──
  // thumbs/<same path>.webp - the app shows these in lists and on the home screen
  // and only fetches the full picture when it is opened.
  const THUMB_SIDE = 640;
  const THUMB_OK = /\.(jpe?g|png|webp|avif|bmp)$/i;
  const thumbPathOf = path => 'thumbs/' + path.replace(/\.[^./]+$/, '') + '.webp';
  CloudDB.thumbPathOf = thumbPathOf;
  CloudDB.fileUrl = path => (path ? pubUrl(path) : '');                                   // public link of a stored file
  CloudDB.thumbOf = path => (path && THUMB_OK.test(path) ? pubUrl(thumbPathOf(path)) : '');   // its small picture, for images
  CloudDB.thumbUrl = url => {
    const p = pathFromUrl(url);
    return p && !p.startsWith('thumbs/') && THUMB_OK.test(p) ? pubUrl(thumbPathOf(p)) : null;
  };
  // PDFs: a small first-page picture stored next to the file (made once by an admin's device, used by everybody)
  const PDF_RE = /\.pdf$/i;
  const pdfThumbPath = p => 'thumbs/' + p + '.jpg';
  CloudDB.pdfThumbUrl = url => { const p = pathFromUrl(url); return p && !p.startsWith('thumbs/') && PDF_RE.test(p) ? pubUrl(pdfThumbPath(p)) : null; };
  CloudDB.putPdfThumb = async function (url, dataUrl) {
    try {
      if (!CloudDB.isAdmin || !online()) return false;
      const p = pathFromUrl(url); if (!p || !PDF_RE.test(p)) return false;
      const blob = await (await fetch(dataUrl)).blob();
      await tmo(sb.storage.from(BUCKET).upload(pdfThumbPath(p), blob, { contentType: 'image/jpeg', upsert: true, cacheControl: '31536000' }), 20000);
      return true;
    } catch (e) { return false; }
  };
  async function makeThumb(blob) {
    const bmp = await createImageBitmap(blob);
    try {
      const k = Math.min(1, THUMB_SIDE / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
      if (typeof OffscreenCanvas !== 'undefined') {
        const c = new OffscreenCanvas(w, h); c.getContext('2d').drawImage(bmp, 0, 0, w, h);
        return await c.convertToBlob({ type: 'image/webp', quality: 0.78 });
      }
      const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      return await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('no blob')), 'image/webp', 0.78));
    } finally { bmp.close && bmp.close(); }
  }
  async function putThumb(path, blob) {
    try {
      const t = await makeThumb(blob);
      await tmo(sb.storage.from(BUCKET).upload(thumbPathOf(path), t, { contentType: 'image/webp', upsert: true, cacheControl: '31536000' }), 20000);   // the thumbnail may be late, never blocking
      return true;
    } catch (e) { return false; }     // a missing thumbnail is never fatal: the app falls back to the full picture
  }

  async function uploadData(dataUrl, folder) {
    prog.total++; progRender();
    await upAcquire();
    try {
      const blob = await toBlob(dataUrl);
      if (blob.size > MAX_FILE) throw fail('File is larger than 50 MB (' + Math.round(blob.size / 1048576) + ' MB). Compress it and try again.');
      const ext = EXT[blob.type] || (blob.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
      const path = folder + '/' + rand() + '.' + ext;
      const { error } = await tmo(sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || 'application/octet-stream', upsert: false, cacheControl: '31536000' }), 45000 + Math.round(blob.size / 20));
      if (error) throw fail('Upload failed: ' + why(error));
      if (THUMB_OK.test(path) && blob.size > 30000) await putThumb(path, blob);
      prog.done++; prog.bytes += blob.size; progRender();
      return { path, size: blob.size };
    } catch (e) {
      prog.failed++; progRender();
      throw e;
    } finally { upRelease(); }
  }
  const removeFiles = paths => {
    paths = (paths || []).filter(Boolean);
    paths = paths.concat(paths.filter(p => THUMB_OK.test(p)).map(thumbPathOf));
    paths = paths.concat(paths.filter(p => PDF_RE.test(p) && !p.startsWith('thumbs/')).map(pdfThumbPath));
    if (!paths.length) return;
    // SAFETY (update 113): a file is deleted only after the server confirms that no material, no subject picture and no other
    // Trash entry still uses it (a copied material shares its file with the original). If anything is unclear, nothing is deleted.
    guardedPaths(paths).then(ok => { if (ok.length) sb.storage.from(BUCKET).remove(ok).catch(() => {}); }).catch(() => {});
  };
  async function guardedPaths(paths) {
    const base = [...new Set(paths.filter(p => p && !p.startsWith('thumbs/')))];
    const used = new Set();
    const chunk = async (table, col) => {
      for (let i = 0; i < base.length; i += 100) {
        const { data, error } = await sb.from(table).select(col).in(col, base.slice(i, i + 100));
        if (error) throw new Error('check failed');
        (data || []).forEach(r => { if (r && r[col]) used.add(r[col]); });
      }
    };
    await chunk('content', 'file_path'); await chunk('subjects', 'image_path');
    if (CloudDB.isMain) {
      const { data, error } = await sb.from('trash').select('payload');
      if (error) throw new Error('check failed');
      (data || []).forEach(t => {
        const pl = t.payload || {};
        if (pl.file_path) used.add(pl.file_path);
        if (pl.subject && pl.subject.image_path) used.add(pl.subject.image_path);
        (Array.isArray(pl.content) ? pl.content : []).forEach(c => { if (c && c.file_path) used.add(c.file_path); });
      });
    }
    const keep = new Set();
    used.forEach(u => { keep.add(u); keep.add(thumbPathOf(u)); keep.add(pdfThumbPath(u)); });
    return paths.filter(p => p && !keep.has(p));
  }

  // ── caches ────────────────────────────────────────────────────────────────
  const subjects = new Map(); // id -> record (app shape)
  const content  = new Map();
  const meta     = { subjects: new Map(), content: new Map() }; // id -> {path, size}
  let lastSig = '';

  function subjectFromRow(r) {
    const extra = r.extra || {};
    meta.subjects.set(r.id, { path: r.image_path || null });
    return Object.assign({}, extra, {
      id: r.id, title: r.title, subtitle: r.subtitle,
      image: r.image_path ? pubUrl(r.image_path) : null,
      createdAt: r.created_at, subjectInfo: r.subject_info, categoryInfo: r.category_info,
      createdBy: r.created_by || null, createdByName: r.created_by_name || null, locked: !!r.locked, isPrivate: !!r.is_private
    });
  }
  function contentFromRow(r) {
    const extra = r.extra || {};
    meta.content.set(r.id, { path: r.file_path || null, size: r.size_bytes || 0 });
    return Object.assign({}, extra, {
      id: r.id, subjectId: r.subject_id, type: r.type, name: r.name, order: r.sort_order,
      createdAt: r.created_at,
      content: r.type === 'text' ? (r.text_body || '') : (r.file_path ? pubUrl(r.file_path) : '')
    });
  }
  async function fetchAll(table, order) {
    const out = []; const page = 1000;
    for (let from = 0; ; from += page) {
      const { data, error } = await sb.from(table).select('*').order(order, { ascending: true }).range(from, from + page - 1);
      if (error) throw fail('Could not load ' + table + ': ' + error.message);
      out.push(...data);
      if (data.length < page) break;
    }
    return out;
  }
  function applyRows(s, c) {
    subjects.clear(); content.clear(); meta.subjects.clear(); meta.content.clear();
    s.forEach(r => subjects.set(r.id, subjectFromRow(r)));
    c.forEach(r => content.set(r.id, contentFromRow(r)));
  }
  // returns true when the server's data differs from what the screen was built from
  let lastRows = null;
  async function loadCaches() {
    const [s, c] = await Promise.all([fetchAll('subjects', 'id'), fetchAll('content', 'id')]);
    const sig = JSON.stringify([s, c]);
    const changed = sig !== lastSig;
    applyRows(s, c); lastSig = sig;
    if (changed) snapPut({ subjects: s, content: c, ts: Date.now() });
    lastRows = { subjects: s, content: c };
    if (!CloudDB.loadedOnce) { CloudDB.loadedOnce = true; try { window.dispatchEvent(new CustomEvent('cloud-loaded', { detail: { changed } })); } catch (e) {} }
    return changed;
  }

  // background refresh: only when no write is in flight, so nothing optimistic is lost
  let syncing = false;
  async function bgSync() {
    if (syncing || pendingWrites > 0 || !online() || !CloudDB.ready) return false;
    syncing = true; let ok = false;
    try { if (await loadCaches()) fireChange(); ok = true; } catch (e) { /* offline or server busy: keep what we have */ }
    finally { syncing = false; }
    return ok;
  }
  // every few seconds: ask the server for one tiny value; the whole library is downloaded only when that value changed
  let stampBad = false, lastStamp = null, slowTick = 0;
  async function quickSync() {
    if (document.visibilityState !== 'visible' || syncing || pendingWrites > 0 || !online() || !CloudDB.ready) return;
    try { if (await fetchSettings()) fireChange(); } catch (e) { /* settings are checked on every round, like new subjects: the order, titles and icons follow within seconds */ }
    if (stampBad) { if (++slowTick % 5 === 0) await bgSync(); return; }      // admin-private-v10.sql not installed yet: the old way, about once a minute
    let data = null;
    try { const r = await sb.rpc('library_stamp'); if (r.error || typeof r.data !== 'string') { stampBad = true; return; } data = r.data; } catch (e) { return; }
    if (data === lastStamp) return;
    if (await bgSync()) lastStamp = data;
  }
  CloudDB.quickSync = quickSync;
  CloudDB.sync = bgSync;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') bgSync(); });
  (function tick() { setTimeout(async () => { try { await quickSync(); } catch (e) {} tick(); }, CloudDB.isAdmin ? 10000 : 15000); })();

  // ── settings sync (titles, icons, subject order) ──────────────────────────
  const pushTimers = {};
  const dirtyGet = () => { try { return JSON.parse(localStorage.getItem('smSettingsDirty') || '[]'); } catch (e) { return []; } };
  const dirtySet = l => { try { origSet.call(localStorage, 'smSettingsDirty', JSON.stringify(l)); } catch (e) {} };
  const dirtyAdd = k => { const l = dirtyGet(); if (!l.includes(k)) { l.push(k); dirtySet(l); } };
  const dirtyDel = k => dirtySet(dirtyGet().filter(x => x !== k));
  function pushSetting(key, value) {
    if (!CloudDB.canSettings) return;
    dirtyAdd(key);
    clearTimeout(pushTimers[key]);
    pushTimers[key] = setTimeout(() => sendSetting(key, value), 500);
  }
  async function sendSetting(key, value) {
    if (!online()) return;                       // stays marked "not sent yet"; retried when back online
    const { error } = await sb.from('settings').upsert({ key, value: value === null ? null : { v: value } });
    if (error) console.warn('[cloud] settings not saved:', key, error.message);
    else { if (localStorage.getItem(key) === value || (value === null && localStorage.getItem(key) === null)) dirtyDel(key); }
  }
  function flushSettings() {
    if (!CloudDB.canSettings || !online()) return;
    dirtyGet().forEach(k => { const v = localStorage.getItem(k); sendSetting(k, v === null ? null : v); });
  }
  CloudDB.flushSettings = flushSettings;
  Storage.prototype.setItem = function (k, v) {
    origSet.call(this, k, v);
    if (this === window.localStorage && SYNC_KEYS.includes(k)) pushSetting(k, String(v));
  };
  Storage.prototype.removeItem = function (k) {
    origRemove.call(this, k);
    if (this === window.localStorage && SYNC_KEYS.includes(k)) pushSetting(k, null);
  };

  async function fetchSettings() {
    let changed = false;
    const { data, error } = await sb.from('settings').select('*');
    if (error) throw error;
    (data || []).forEach(r => {
      if (!SYNC_KEYS.includes(r.key)) return;
      if (CloudDB.canSettings && dirtyGet().includes(r.key)) return;   // our newer change has not reached the server yet
      const cur = localStorage.getItem(r.key);
      if (r.value && typeof r.value.v === 'string') { if (cur !== r.value.v) { origSet.call(localStorage, r.key, r.value.v); changed = true; } }
      else if (cur !== null) { origRemove.call(localStorage, r.key); changed = true; }
    });
    try { origSet.call(localStorage, 'smSettingsSeen', '1'); } catch (e) {}
    flushSettings();
    return changed;
  }

  // ── who is logged in, and what may they do ─────────────────────────────
  // The server (my_role) decides. If the admin system has not been installed on the server yet,
  // the old rule applies: the Main Admin's email is the only admin.
  CloudDB.role = { kind: 'visitor' };
  CloudDB.isMain = false; CloudDB.canSettings = false; CloudDB.limited = false;
  CloudDB.perms = { add: false, edit: false, delete: false, request: false };
  CloudDB.mySubjects = new Set();
  const html = document.documentElement;
  const ROLE_KEY = 'smRole';
  function applyRole(role) {
    const k = role.kind;
    const main = k === 'main';
    const working = main || (k === 'admin' && !role.must_change);
    CloudDB.role = role; CloudDB.isMain = main; CloudDB.isAdmin = working;
    CloudDB.realPerms = { add: main || (working && !!role.add), addsubject: main || (working && (role.add_subject != null ? !!role.add_subject : !!role.add)), editsubject: main || (working && (role.edit_subject != null ? !!role.edit_subject : !!role.edit)), edit: main || (working && !!role.edit), delete: main || (working && !!role.delete), request: !main && working && !!role.request };
    // owner rights: an admin who may add subjects also adds / replaces / edits inside the subjects they create (unless "review first" is on)
    CloudDB.ownerOK = !main && working && CloudDB.realPerms.addsubject;
    CloudDB.perms = Object.assign({}, CloudDB.realPerms);

    CloudDB.limited = working && !main && role.all_subjects === false;
    CloudDB.mySubjects = new Set((role.subject_ids || []).map(Number));
    CloudDB.canSettings = main;
    html.classList.toggle('visitor', !working);
    html.classList.toggle('not-main', !main);
    html.classList.toggle('no-add', !CloudDB.perms.add);
    html.classList.toggle('no-addsubject', !CloudDB.perms.addsubject);
    html.classList.toggle('no-edit', !CloudDB.perms.edit);
    html.classList.toggle('no-editsubject', !CloudDB.perms.editsubject);
    html.classList.toggle('no-delete', !CloudDB.perms.delete);
    html.classList.toggle('limited', CloudDB.limited);
  }
  // may I do <act> on subject <sid>?  (the server checks again; this only decides what the app shows)
  CloudDB.can = (act, sid) => {
    if (!CloudDB.isAdmin) return false;
    if (CloudDB.isMain) return true;
    if (act === 'request') return CloudDB.perms.request;
    const s = sid == null ? null : subjects.get(Number(sid));
    if (s && s.locked) return false;   // locked by the Main Admin: nobody else can change it
    if (!CloudDB.realPerms[act]) return false;
    return sid == null || CloudDB.inScope(sid);
  };
  // how many subjects this admin may still create ({max, made}), or null when there is no limit
  CloudDB.subjectQuota = () => {
    if (CloudDB.isMain || !CloudDB.isAdmin) return null;
    const max = CloudDB.role.max_subjects; if (max == null) return null;
    const uid = CloudDB.role.uid; let made = 0; subjects.forEach(s => { if (uid && s.createdBy === uid) made++; });
    return { max: Number(max), made };
  };
  CloudDB.subjectLocked = sid => { const s = subjects.get(Number(sid)); return !!(s && s.locked); };
  // Main Admin: lock or unlock a subject
  CloudDB.setLocked = async (sid, on) => {
    const { error } = await sb.rpc('set_subject_lock', { p_id: Number(sid), p_locked: !!on });
    if (error) throw new Error(/function|schema|not find/i.test(error.message || '') ? 'Run admin-scope-v4.sql in Supabase first.' : error.message);
    const s = subjects.get(Number(sid)); if (s) s.locked = !!on;
    try { fireChange(); } catch (e) {}
  };
  CloudDB.isPrivate = sid => isPrivSubj(sid);
  CloudDB.sizeOf = id => ((meta.content.get(id) || {}).size) || 0;
  // Main Admin: make a subject private (only the Main Admin sees it) or public again.
  // Its files move to a hidden folder with new names (old links stop working); the new names are saved in one step on the server.
  CloudDB.setPrivate = async (sid, on, progress) => {
    sid = Number(sid); on = !!on;
    if (!CloudDB.isMain) throw fail('Only the Main Admin can do this.');
    const sub = subjects.get(sid); if (!sub) throw fail('Subject not found.');
    if (!online()) throw fail('You are offline. Try again when you are connected.');
    const st = sb.storage.from(BUCKET);
    const wrong = p => p && (on ? !p.startsWith('private/') : p.startsWith('private/'));
    const jobs = new Map();      // old path -> { to, copy }
    const shared = new Set();    // paths that another subject's material also uses: those are copied, never moved
    content.forEach(c => { const m = meta.content.get(c.id); if (m && m.path && c.subjectId !== sid) shared.add(m.path); });
    const want = (p, folder) => {
      if (!wrong(p) || jobs.has(p)) return;
      const ext = (p.match(/\.[^./]+$/) || [''])[0];
      jobs.set(p, { to: (on ? 'private/' : '') + folder + rand() + ext, copy: shared.has(p) });
    };
    content.forEach(c => { if (c.subjectId === sid) { const m = meta.content.get(c.id); if (m) want(m.path, 'files/' + sid + '/'); } });
    const cp = (meta.subjects.get(sid) || {}).path;                       // a picture of its own (not one of the built-in covers)
    if (cp && !/(^|\/)c\d+\.(png|jpe?g|webp)$/i.test(cp)) want(cp, 'covers/');
    try {                                                                  // files of its deleted items, so Restore still works
      const { data: tr } = await sb.from('trash').select('kind,payload').in('kind', ['content', 'file']);
      (tr || []).forEach(t => { const p = t.payload || {}; if (Number(p.subject_id) === sid && p.file_path) want(p.file_path, 'files/' + sid + '/'); });
    } catch (e) { /* no Trash access: nothing to add */ }
    const done = [];                                                       // for undo if anything fails
    const total = jobs.size; let n = 0;
    const undo = async () => { for (const d of done.reverse()) { try { if (d.copy) await st.remove([d.to]); else await st.move(d.to, d.from); } catch (e) {} } };
    try {
      for (const [from, j] of jobs) {
        const r = j.copy ? await st.copy(from, j.to) : await st.move(from, j.to);
        if (r.error) {
          // a record whose file is no longer in storage (nothing to protect): leave it as it is and carry on with the rest
          const er = r.error, gone = /not.?found|no such|does not exist/i.test((er.message || '') + ' ' + (er.error || '')) || String(er.statusCode || er.status || '') === '404';
          if (gone) { j.skip = true; n++; if (progress) try { progress(n, total); } catch (e) {} continue; }
          throw fail('Could not move a file: ' + why(er));
        }
        done.push({ from, to: j.to, copy: j.copy });
        if (THUMB_OK.test(from)) {                                         // its small picture goes along (optional)
          try { const t = j.copy ? await st.copy(thumbPathOf(from), thumbPathOf(j.to)) : await st.move(thumbPathOf(from), thumbPathOf(j.to)); if (!t.error) done.push({ from: thumbPathOf(from), to: thumbPathOf(j.to), copy: j.copy }); } catch (e) {}
        }
        n++; if (progress) try { progress(n, total); } catch (e) {}
      }
      const map = {}; jobs.forEach((j, from) => { if (!j.skip) map[from] = j.to; });
      const { error } = await sb.rpc('set_subject_private', { p_id: sid, p_private: on, p_map: map });
      if (error) throw new Error(/function|schema|not find/i.test(error.message || '') ? 'Run admin-private-v10.sql in Supabase first.' : why(error));
    } catch (e) { await undo(); throw e; }
    await loadCaches(); try { lastStamp = null; fireChange(); } catch (e) {}
    return total;
  };
  // is this subject one of mine? (all subjects, a chosen one, or one I created while "Subjects they create" is on)
  CloudDB.inScope = sid => {
    if (CloudDB.isMain) return true;
    if (!CloudDB.isAdmin) return false;
    if (!CloudDB.limited) return true;
    sid = Number(sid);
    return CloudDB.mySubjects.has(sid);   // a subject they create is added to this list at once; the Main Admin unticking it removes their access
  };
  async function loadRole(session) {
    const email = session && session.user ? (session.user.email || '').toLowerCase() : null;
    const legacy = () => (email === ADMIN_EMAIL ? { kind: 'main', legacy: true, name: 'Main Admin', email } : { kind: 'visitor' });
    if (!session) { try { localStorage.removeItem(ROLE_KEY); } catch (e) {} return { kind: 'visitor' }; }
    const cached = () => { try { const c = JSON.parse(localStorage.getItem(ROLE_KEY) || 'null'); return c && c.uid === session.user.id ? c.role : null; } catch (e) { return null; } };
    if (!online()) return cached() || legacy();
    try {
      let { data, error } = await Promise.race([sb.rpc('my_role'), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 3500))]);
      if (error && /jwt|token|expired|401/i.test((error.message || '') + (error.code || '') + (error.status || ''))) {
        // the login token ran out: renew it quietly and ask again
        try {
          const rr = await sb.auth.refreshSession();
          // the server clearly refused to renew (account suspended or deleted): this device must not stay logged in
          if (rr && rr.error && !/failed to fetch|network|timeout|retryable|load failed/i.test(rr.error.message || '') && (rr.error.status === 400 || rr.error.status === 401 || rr.error.status === 403 || rr.error.status === 404 || /banned|invalid|not found|revoked|already used/i.test(rr.error.message || ''))) return { kind: 'visitor', gone: true };
          ({ data, error } = await sb.rpc('my_role'));
        } catch (e) { /* keep going */ }
      }
      if (error || !data || !data.kind) return cached() || legacy();   // not a clear answer: keep what we knew
      // a clear answer from the server: a suspended account, or a login whose admin record was deleted, is signed out here
      if (data.kind === 'visitor' && email !== ADMIN_EMAIL) {
        // a person who asked for access (a member) is a normal visitor with a login: keep them signed in
        if (G.recovery) return { kind: 'visitor' };   // choosing a new password from an emailed link: do not sign out
        let mem = null; try { const r = await sb.rpc('my_member'); mem = r && !r.error && r.data && r.data.status; } catch (e) {}
        if (mem && mem !== 'none') return { kind: 'visitor', member: true };
      }
      if (data.kind === 'suspended' || (data.kind === 'visitor' && email !== ADMIN_EMAIL)) return { kind: 'visitor', gone: true, was: data.kind };
      try { origSet.call(localStorage, ROLE_KEY, JSON.stringify({ uid: session.user.id, role: data })); } catch (e) {}
      return data;
    } catch (e) { return cached() || legacy(); }
  }
  // the account was suspended or removed: sign this device out right away and say why
  async function dropDevice(role) {
    if (role && role.was === 'suspended') rememberSuspended(CloudDB.email);
    loggingOut = true;
    try { await Promise.race([sb.auth.signOut({ scope: 'local' }), new Promise(r => setTimeout(r, 2000))]); } catch (e) {}
    wipeLocalLogin();
    CloudDB.email = null;
    applyRole({ kind: 'visitor' });
    loggingOut = false;
    try { fireChange(); window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role: { kind: 'visitor' } } })); } catch (e) {}
    try { if (CloudDB.gateCheck) CloudDB.gateCheck(); } catch (e) {}   // show the login screen at once, not at the next 15 s check
    const msg = role && role.was === 'suspended' ? 'Your account has been suspended. Please contact the Main Admin.' : 'Your access was removed, so you were logged out on this device.';
    const show = () => { try { showInfoDialog(role && role.was === 'suspended' ? 'Account suspended' : 'Logged out', msg); } catch (e) {} };
    setTimeout(show, 300);
  }
  // check again from time to time: access can be taken away while the app is open
  let roleBusy = false;
  CloudDB.refreshRole = async function (force) {
    if (roleBusy || (CloudDB.holdAuth && !force) || !online() || !CloudDB.email) return;
    roleBusy = true;
    try {
      const { data: { session } } = await sb.auth.getSession();
      const prevKind = CloudDB.role && CloudDB.role.kind;
      const before = JSON.stringify([CloudDB.role.kind, CloudDB.role.must_change, CloudDB.perms, [...CloudDB.mySubjects], CloudDB.limited]);
      const role = await loadRole(session);
      if (role.gone) { await dropDevice(role); return; }
      applyRole(role);
      const after = JSON.stringify([CloudDB.role.kind, CloudDB.role.must_change, CloudDB.perms, [...CloudDB.mySubjects], CloudDB.limited]);
      if (before !== after) {
        fireChange();
        window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role, prev: prevKind } }));
        if (role.kind === 'revoked' || role.kind === 'suspended') { try { if (CloudDB.gateCheck) CloudDB.gateCheck(); } catch (e) {} }   // access was just taken away: no empty library while waiting for the next check
      }
    } catch (e) { /* offline or busy: keep what we have */ }
    finally { roleBusy = false; }
  };
  setInterval(() => { if (document.visibilityState === 'visible') CloudDB.refreshRole(); }, 10000);
  // a suspended account that the Main Admin has restored: tell the person, who then logs in again
  let restoredBusy = false;
  // anything in the Trash for more than 30 days is removed for good (checked once a day, by the Main Admin's app)
  CloudDB.purgeOldTrash = async function () {
    if (!CloudDB.isMain || !online()) return;
    try {
      const last = Number(localStorage.getItem('smTrashPurge')) || 0;
      if (Date.now() - last < 864e5) return;
      const { data, error } = await sb.rpc('trash_purge_old');
      if (error) return;
      origSet.call(localStorage, 'smTrashPurge', String(Date.now()));
      if (data && data.length) removeFiles(data);
    } catch (e) { /* try again next time */ }
  };
  CloudDB.checkRestored = async function () {
    if (restoredBusy || !online() || CloudDB.email) return;
    let m = null; try { m = JSON.parse(localStorage.getItem(SUSP_KEY) || 'null'); } catch (e) {}
    if (!m || !m.id) return;
    if (Date.now() - (m.t || 0) > 7 * 864e5) { forgetSuspended(); return; }
    restoredBusy = true;
    try {
      const { data, error } = await Promise.race([sb.functions.invoke('admin-manage', { body: { action: 'account_status', email: m.id } }), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 6000))]);
      if (!error && data && data.restored) {
        forgetSuspended();
        try { showConfirmDialog('Account restored', 'Your account has been restored. You can log in again now.', 'Log in', () => { openAdminLogin(); if (window._fillLogin) window._fillLogin(m.id); }); } catch (e) {}
      }
    } catch (e) { /* offline or slow: try again later */ }
    finally { restoredBusy = false; }
  };
  setInterval(() => { if (document.visibilityState === 'visible') CloudDB.checkRestored(); }, 15000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') CloudDB.checkRestored(); });
  setTimeout(() => CloudDB.checkRestored(), 2500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') CloudDB.refreshRole(); });

  // An invitation link looks like  <site>/?invite=<code> (valid 7 days). The code signs the new admin in; the page then asks them to choose a password.
  async function acceptInvite() {
    const u = new URL(location.href), tok = u.searchParams.get('invite');
    if (!tok) return;
    if (!online()) { CloudDB.inviteError = 'Internet connection is required to open this invitation. Please connect to the internet and open the link again.'; return; }
    u.searchParams.delete('invite');
    try { history.replaceState(history.state, '', u.pathname + u.search + u.hash); } catch (e) {}
    const expired = 'This invitation link has expired or was already used. Please ask the Main Admin for a new one.';
    // what is this invitation? A link that was already used (e.g. scanned a second time) is not an invitation any more:
    // the person just needs to log in, so say that instead of touching any login on this device.
    let st = 'unknown', invEmail = null;
    try {
      const { data } = await Promise.race([sb.functions.invoke('admin-manage', { body: { action: 'invite_info', code: tok } }), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 6000))]);
      if (data && data.state) { st = data.state; invEmail = data.email || null; }
    } catch (e) { /* unknown: carry on the normal way */ }
    if (st === 'used') {
      const cur0 = storedSession();
      const same = !!(cur0 && cur0.user && invEmail && (cur0.user.email || '').toLowerCase() === String(invEmail).toLowerCase());
      if (same) CloudDB.inviteNote = { email: invEmail }; else CloudDB.inviteUsed = { email: invEmail, loggedIn: !!(cur0 && cur0.user) };
      return;
    }
    if (st === 'expired' || st === 'invalid') { CloudDB.inviteError = expired; return; }
    // someone who is already logged in here (and has finished setting up) is asked before being replaced by the invited person
    const cur = storedSession();
    if (cur && cur.user && !CloudDB.skipInviteAsk) {
      let unfinished = false; try { const c = JSON.parse(localStorage.getItem(ROLE_KEY) || 'null'); unfinished = !!(c && c.role && c.role.must_change); } catch (e) {}
      if (!unfinished) { CloudDB.inviteAsk = { email: (cur.user.email || '').toLowerCase(), code: tok }; return; }
    }
    try { await sb.auth.signOut({ scope: 'local' }); } catch (e) {}
    wipeLocalLogin();
    try {
      // the link's code (valid 7 days) is swapped on the server for a fresh one-time login
      const { data, error } = await sb.functions.invoke('admin-manage', { body: { action: 'accept_invite', code: tok } });
      if (error || !data || !data.token) { CloudDB.inviteError = expired; return; }
      const r = await sb.auth.verifyOtp({ token_hash: data.token, type: 'magiclink' });
      if (r.error) CloudDB.inviteError = expired; else CloudDB.invited = true;
    } catch (e) { CloudDB.inviteError = 'Internet connection is required to open this invitation. Please connect to the internet and open the link again.'; }
  }
  // the login Supabase keeps in this browser (read straight from storage, no network)
  function storedSession() {
    try {
      const k = Object.keys(localStorage).find(x => /^sb-.*-auth-token$/.test(x));
      const o = k && JSON.parse(localStorage.getItem(k) || 'null');
      return o && o.user && o.user.id ? o : null;
    } catch (e) { return null; }
  }
  // the background worker asks for the private files with the person's login: tell it who is signed in
  function swSend(session) {
    try {
      if (!('serviceWorker' in navigator)) return;
      const msg = { type: 'sm-auth', token: (session && session.access_token) || null, exp: (session && session.expires_at) || 0, anon: SUPABASE_KEY };
      const t = navigator.serviceWorker.controller; if (t) t.postMessage(msg);
      navigator.serviceWorker.ready.then(r => { if (r.active && r.active !== t) r.active.postMessage(msg); }).catch(() => {});
    } catch (e) {}
  }
  CloudDB.swSend = swSend;
  // update 142: before a PDF is opened or shared, make sure the saved login is still valid, so the worker never waits for a renewed one
  CloudDB.warm = async function () {
    try {
      if (!sb || !online()) return;
      const st = storedSession(); const exp = (st && st.expires_at) || 0;
      if (exp * 1000 > Date.now() + 90000) return;
      const r = await tmo(sb.auth.getSession(), 8000);
      if (r && r.data && r.data.session) swSend(r.data.session);
    } catch (e) {}
  };
  // sign the PDF addresses ahead of time (one call), so tapping a PDF does not first wait for the signing round trips
  let lastPresign = 0;
  function presignPdfs() {
    try {
      if (!online() || !('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;
      if (Date.now() - lastPresign < 40 * 60 * 1000) return;
      const urls = [];
      content.forEach(r => { if (r && r.type === 'pdf' && /^https?:/.test(r.content || '')) urls.push(r.content); });
      if (!urls.length) return;
      lastPresign = Date.now();
      navigator.serviceWorker.controller.postMessage({ type: 'sm-presign', urls: urls.slice(0, 200) });
    } catch (e) {}
  }
  // opening a subject: its PDFs are saved on this device in the background (not on a slow or data-saving connection)
  CloudDB.warmSubject = function (sid) {
    try {
      if (!online() || !('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return;
      const c = navigator.connection;
      if (c && (c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || ''))) return;
      const rows = [];
      content.forEach(r => { if (r && r.type === 'pdf' && Number(r.subjectId) === Number(sid) && /^https?:/.test(r.content || '')) rows.push(r); });
      rows.sort((x, y) => (x.order || 0) - (y.order || 0));
      const urls = rows.map(r => r.content).slice(0, 40);
      if (urls.length) navigator.serviceWorker.controller.postMessage({ type: 'sm-warm', urls });
    } catch (e) {}
  };
  window.addEventListener('cloud-loaded', () => setTimeout(presignPdfs, 2500));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(presignPdfs, 1500); });
  // a picture that did not arrive (shaky phone connection) is asked for again a few times, quietly
  document.addEventListener('error', ev => {
    const im = ev.target;
    if (!im || im.tagName !== 'IMG' || !im.src || im.src.indexOf('/storage/v1/object/') < 0) return;
    const src = im.src, n = (im._smTry || 0) + 1;
    if (n > 4) return; im._smTry = n;
    setTimeout(() => { try { if (im.isConnected && im.src === src && !(im.complete && im.naturalWidth)) { im.removeAttribute('src'); im.src = src; } } catch (e) {} }, 700 * n * n);
  }, true);
  try { swSend(storedSession()); } catch (e) {}   // tell the worker right away, before the first pictures are asked for
  try {
    sb.auth.onAuthStateChange((ev, session) => {
      swSend(session);
      // pictures that were refused while the login was still being renewed: ask for them again
      if (session && (ev === 'TOKEN_REFRESHED' || ev === 'SIGNED_IN' || ev === 'INITIAL_SESSION')) setTimeout(() => {
        try { document.querySelectorAll('img').forEach(im => { if (im.complete && !im.naturalWidth && im.src && im.src.indexOf('/storage/v1/object/public/') > -1) { const u = im.src; im.removeAttribute('src'); im.src = u; } }); } catch (e) {}
      }, 600);
    });
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('controllerchange', () => { sb.auth.getSession().then(r => swSend(r && r.data && r.data.session)).catch(() => {}); });
  } catch (e) {}
  let preloadPromise = null;
  CloudDB.preload = function () {
    if (!preloadPromise) preloadPromise = (async () => {
      let session = null;
      await acceptInvite();
      // Starting must never wait for the network: with no connection (or a dead one) Supabase's own session check can
      // spend up to 30 seconds trying to renew an old login. Use the login saved on this device and carry on.
      try {
        if (online()) {
          const got = await Promise.race([sb.auth.getSession().then(r => r && r.data && r.data.session), new Promise(res => setTimeout(() => res(undefined), 2500))]);
          session = got === undefined ? storedSession() : got;          // undefined = too slow: use the saved login
        } else session = storedSession();
      } catch (e) { session = storedSession(); }
      CloudDB.email = session && session.user ? (session.user.email || '').toLowerCase() : null;
      swSend(session);
      let prevSaved = null; try { const c = JSON.parse(localStorage.getItem(ROLE_KEY) || 'null'); prevSaved = c && session && c.uid === session.user.id ? c.role.kind : null; } catch (e) {}
      const first = await loadRole(session);
      if (first.kind === 'admin' && (prevSaved === 'revoked' || prevSaved === 'suspended')) CloudDB.restoredFrom = prevSaved;   // restored while this device was closed
      if (first.gone) { await dropDevice(first); return; }
      applyRole(first);
      if (CloudDB.isAdmin && online()) sb.rpc('touch_admin').then(() => {}, () => {});
      try { CloudDB.gateCheck && CloudDB.gateCheck(); } catch (e) {}
      // start downloading the library right away (while the settings below are still loading); open() picks this up
      try { if (session && first.kind !== 'visitor' && online() && !localStorage.getItem('smHasCopy')) { CloudDB.early = loadCaches(); CloudDB.early.then(ch => { if (ch && CloudDB.ready) fireChange(); }, () => {}); } } catch (e) {}
      if (CloudDB.isMain) setTimeout(() => CloudDB.purgeOldTrash(), 4000);
      let seen = null; try { seen = localStorage.getItem('smSettingsSeen'); } catch (e) {}
      if (!online()) return;
      if (seen) {
        // titles/icons/order are already on this device: show them now, update quietly
        fetchSettings().then(ch => { if (ch) fireChange(); }).catch(() => {});
      } else {
        try { await Promise.race([fetchSettings(), new Promise(res => setTimeout(res, 4000))]); } catch (e) { console.warn('[cloud] settings not loaded', e); }
      }
    })();
    return preloadPromise;
  };

  // 10-digit Indian mobile number from whatever was typed (+91, 91, 0, spaces and dashes are fine), or null
  CloudDB.normPhone = v => { let d = String(v == null ? '' : v).replace(/\D/g, ''); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); else if (d.length === 11 && d.startsWith('0')) d = d.slice(1); return /^[6-9]\d{9}$/.test(d) ? d : null; };
  CloudDB.phoneId = d => '91' + d + '@' + PHONE_DOMAIN;
  CloudDB.isPhoneId = e => PHONE_RE.test(String(e || ''));
  // what to show for a login ID: the number for a mobile login, the email otherwise
  CloudDB.show = e => { const m = PHONE_RE.exec(String(e || '')); return m ? '+91 ' + m[1].slice(0, 5) + ' ' + m[1].slice(5) : e; };
  CloudDB.loginId = (input, mode) => {
    const t = String(input == null ? '' : input).trim();
    if (mode === 'phone' || (!t.includes('@') && /^[+\d\s()-]+$/.test(t))) { const d = CloudDB.normPhone(t); if (!d) throw new Error('Enter a valid 10-digit mobile number.'); return CloudDB.phoneId(d); }
    return t;
  };
  // a suspended account is remembered on this device (only the login ID) so it can be told when it is restored
  const SUSP_KEY = 'smSuspendedId';
  function rememberSuspended(id) { try { if (id) origSet.call(localStorage, SUSP_KEY, JSON.stringify({ id: String(id).toLowerCase(), t: Date.now() })); } catch (e) {} }
  function forgetSuspended() { try { origRemove.call(localStorage, SUSP_KEY); } catch (e) {} }

  CloudDB.login = async (email, password, mode) => {
    const NO_NET = 'Internet connection is required to log in. Please connect and try again.';
    const id = CloudDB.loginId(email, mode);
    if (!online()) throw new Error(NO_NET);
    let res;
    try { res = await sb.auth.signInWithPassword({ email: id, password }); }
    catch (e) { throw new Error(NO_NET); }
    const error = res.error;
    if (error && /failed to fetch|networkerror|load failed|network request failed|retryable/i.test(error.message || '')) throw new Error(NO_NET);
    if (error) {
      if (/banned|suspend/i.test(error.message)) { rememberSuspended(id); throw new Error('This account is suspended. Please contact the Main Admin.'); }
      throw error;
    }
    forgetSuspended();
    location.reload();
  };
  function wipeLocalLogin() {
    try { Object.keys(localStorage).filter(k => /^sb-.*-auth-token/.test(k) || k === ROLE_KEY).forEach(k => origRemove.call(localStorage, k)); } catch (e) {}
  }
  // the app believes someone is logged in but no login is stored on this device: clear the stale state (no log-out question for nobody)
  CloudDB.forgetDeadLogin = () => {
    if (!CloudDB.email || storedSession()) return false;
    wipeLocalLogin(); CloudDB.email = null; applyRole({ kind: 'visitor' });
    try { fireChange(); window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role: { kind: 'visitor' } } })); } catch (e) {}
    return true;
  };
  // log this device out, then open the invitation link (used after the person agrees to be replaced)
  CloudDB.switchToInvite = async code => {
    loggingOut = true;
    try { await Promise.race([sb.auth.signOut({ scope: 'local' }), new Promise(r => setTimeout(r, 2500))]); } catch (e) {}
    wipeLocalLogin();
    location.href = location.pathname + '?invite=' + encodeURIComponent(code);
  };
  // a member's log out leaves nothing behind on a shared phone: saved files, covers and the saved copy of the library
  async function wipeDeviceCopy() {
    try { await Promise.race([caches.delete(FILE_CACHE), new Promise(r => setTimeout(r, 1500))]); } catch (e) {}
    try { if (thumbDB) for (const n of Array.from(thumbDB.objectStoreNames)) thumbDB.transaction(n, 'readwrite').objectStore(n).clear(); } catch (e) {}
    try { origRemove.call(localStorage, 'smHasCopy'); } catch (e) {}
    try { origRemove.call(localStorage, GATE_KEY); } catch (e) {}
  }
  CloudDB.wipeDeviceCopy = wipeDeviceCopy;
  CloudDB.logout = async () => {
    loggingOut = true;
    let wiping = Promise.resolve(), gateUp = false;
    try { const g = gateRead(); if (g && g.req && !g.admin && !CloudDB.isAdmin) wiping = wipeDeviceCopy(); } catch (e) {}
    try { swSend(null); } catch (e) {}
    // login is required here: bring the login panel up at once with a quick slide-and-fade, while the clean-up finishes behind it
    try {
      const g0 = gateRead();
      if (g0 && g0.req && typeof render === 'function') {
        // hide the library at once so only the login screen is seen (no ghost of the library while the login fades in)
        if (!document.getElementById('smOutCss')) { const st = document.createElement('style'); st.id = 'smOutCss'; st.textContent = 'html.sm-out body > *:not(#accessGate){visibility:hidden!important}'; document.head.appendChild(st); }
        document.documentElement.classList.add('sm-out');
        G.mem = null; render('welcome');
        if (G.el) { G.el.classList.remove('ag-enter'); void G.el.offsetWidth; G.el.classList.add('ag-enter'); }
        gateUp = !!G.el;
      }
    } catch (e) {}
    // show the logged-out screen at once and clear every overlay, so nothing dim or black is left on screen while the login is cleared
    try {
      ['confirmDialog', 'infoDialog', 'adminLoginModal'].forEach(id => { const e = document.getElementById(id); if (e) e.classList.remove('show', 'hiding'); });
      const dr = document.getElementById('sideDrawer'), ov = document.getElementById('drawerOverlay'); if (dr) dr.classList.remove('open'); if (ov) ov.classList.remove('open');
      CloudDB.email = null; applyRole({ kind: 'visitor' });
      fireChange(); window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role: { kind: 'visitor' } } }));
    } catch (e) { /* the reload below still finishes the job */ }
    try { await Promise.all([wiping, Promise.race([sb.auth.signOut({ scope: 'local' }), new Promise(r => setTimeout(r, 900))])]); } catch (e) { /* ignore: we wipe it ourselves below */ }
    wipeLocalLogin();      // even if the server could not be reached, this device is logged out
    // the login screen is already showing and the library is hidden: no page reload (it only re-drew the splash and the library behind it).
    // The next login reloads the page anyway, which clears everything that is still in memory.
    if (gateUp) { window._smLoggedOut = true; return; }
    location.reload();
    setTimeout(() => { try { location.replace(location.pathname); } catch (e) {} }, 1800);   // if the reload was ignored, load the page again
  };
  let loggingOut = false;
  // the session ended in another tab, or could not be renewed: show the visitor view and say so (no silent half-logged-in state)
  sb.auth.onAuthStateChange((event) => {
    if (event !== 'SIGNED_OUT' || loggingOut || CloudDB.holdAuth || !CloudDB.email) return;
    wipeLocalLogin();
    CloudDB.email = null;
    applyRole({ kind: 'visitor' });
    try { fireChange(); window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role: { kind: 'visitor' } } })); } catch (e) {}
    try { showInfoDialog('Logged out', 'You were logged out on this device. Log in again to continue.'); } catch (e) {}
  });

  // ── IndexedDB-compatible request / transaction / store ───────────────────
  class Req {
    constructor(tx) { this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; this.transaction = tx; this.readyState = 'pending'; }
  }
  class Tx {
    constructor(names, mode) {
      this.objectStoreNames = names; this.mode = mode;
      this.oncomplete = null; this.onabort = null; this.onerror = null; this.error = null;
      this._inflight = 0; this._done = false; this._needBump = false;
    }
    objectStore(name) { return new Store(this, name); }
    // the app also listens with addEventListener('complete' | 'abort' | 'error'), like a real IndexedDB transaction
    addEventListener(type, fn) { (this._ls || (this._ls = {}))[type] = (this._ls[type] || []).concat(fn); }
    removeEventListener(type, fn) { if (this._ls && this._ls[type]) this._ls[type] = this._ls[type].filter(f => f !== fn); }
    _emit(type) { ((this._ls && this._ls[type]) || []).forEach(f => { try { f({ target: this, type }); } catch (e) { console.error(e); } }); }
    abort() { this._abort(fail('Transaction aborted')); }
    _begin() { this._inflight++; }
    _end() {
      this._inflight--;
      if (this._inflight > 0 || this._done) return;
      setTimeout(async () => {
        if (this._inflight > 0 || this._done) return;
        this._done = true;
        if (this._needBump && CloudDB.isMain) { try { await sb.rpc('bump_sequences'); } catch (e) {} }
        if (this.oncomplete) try { this.oncomplete({ target: this }); } catch (e) { console.error(e); }
        this._emit('complete');
      }, 0);
    }
    _abort(err) {
      if (this._done) return;
      this._done = true; this.error = err;
      console.error('[cloud]', err);
      CloudDB.lastError = err;
      if (online()) loadCaches().then(ch => ch && fireChange()).catch(() => {}); // drop optimistic changes that did not reach the server
      if (this.onerror) try { this.onerror({ target: this }); } catch (e) {}
      if (this.onabort) try { this.onabort({ target: this }); } catch (e) {}
      this._emit('error'); this._emit('abort');
      try { window.dispatchEvent(new CustomEvent('cloud-error', { detail: err })); } catch (e) {}
    }
  }

  // global write queue: database writes reach the server in order
  let writeChain = Promise.resolve();
  const enqueue = fn => {
    pendingWrites++;
    const p = writeChain.then(fn);
    writeChain = p.then(() => { pendingWrites--; }, () => { pendingWrites--; });
    return p;
  };

  const cmpId = (a, b) => a.id - b.id;
  const rangeKey = r => (r && typeof r === 'object' && 'lower' in r) ? r.lower : r;
  const clone = r => (r ? Object.assign({}, r) : r);

  class Store {
    constructor(tx, name) { this.tx = tx; this.name = name; this.keyPath = 'id'; }
    _req(run, write) {
      const tx = this.tx, req = new Req(tx);
      tx._begin();
      const finish = (ok, val) => {
        req.readyState = 'done';
        if (ok) { req.result = val; if (req.onsuccess) try { req.onsuccess({ target: req, type: 'success' }); } catch (e) { console.error(e); } }
        else { req.error = val; if (req.onerror) try { req.onerror({ target: req, type: 'error' }); } catch (e) {} tx._abort(val); }
        tx._end();
      };
      if (write && this.name !== 'pdfThumbs') {
        if (!CloudDB.isAdmin) { Promise.resolve().then(() => finish(false, fail('Admin login required to change data.'))); return req; }
        if (!online()) { Promise.resolve().then(() => finish(false, fail('You are offline. Connect to the internet to make changes.'))); return req; }
      }
      Promise.resolve().then(() => {
        let out;
        try { out = run(); } catch (e) { return finish(false, e); }
        Promise.resolve(out).then(v => finish(true, v), e => finish(false, e));
      });
      return req;
    }
    _map() { return this.name === 'subjects' ? subjects : content; }

    get(id) {
      if (this.name === 'pdfThumbs') return thumbOp('get', id, this);
      return this._req(() => clone(this._map().get(id)));
    }
    getAll() {
      if (this.name === 'pdfThumbs') return thumbOp('getAll', undefined, this);
      return this._req(() => [...this._map().values()].sort(cmpId).map(clone));
    }
    getAllKeys() { return this._req(() => [...this._map().keys()].sort((a, b) => a - b)); }
    count() { return this._req(() => this._map().size); }
    index(name) { return new Index(this, name); }
    openCursor() { return cursorReq(this, () => [...this._map().values()].sort(cmpId)); }
    put(rec) { return this._write(rec, false); }
    add(rec) { return this._write(rec, true); }
    delete(id) {
      if (this.name === 'pdfThumbs') return thumbOp('delete', id, this);
      return this._req(() => enqueue(() => this._delete(id)), true);
    }
    clear() { return this._req(() => enqueue(async () => { for (const id of [...this._map().keys()]) await this._delete(id); }), true); }
    _write(rec, isAdd) {
      if (this.name === 'pdfThumbs') return thumbOp('put', rec, this);
      const tx = this.tx;
      // start the (slow) file upload right away, in parallel with other files;
      // the database row is written afterwards, in order
      let prep = null;
      if (CloudDB.isAdmin && online()) {
        if (this.name === 'subjects' && isData(rec.image)) prep = uploadData(rec.image, (rec.isPrivate ? 'private/' : '') + 'covers');
        else if (this.name === 'content' && rec.type !== 'text' && isData(rec.content)) prep = uploadData(rec.content, (isPrivSubj(rec.subjectId) ? 'private/' : '') + 'files/' + rec.subjectId);
        if (prep) prep.catch(() => {});
      }
      return this._req(() => enqueue(() => (this.name === 'subjects' ? putSubject(rec, isAdd, tx, prep) : putContent(rec, isAdd, tx, prep))), true);
    }
    async _delete(id) {
      const toTrash = !CloudDB.role.legacy;   // everything deleted waits in the Trash for 30 days (the Main Admin's too)
      if (this.name === 'subjects') {
        const paths = [(meta.subjects.get(id) || {}).path];
        content.forEach(c => { if (c.subjectId === id) paths.push((meta.content.get(c.id) || {}).path); });
        const { error } = toTrash ? await sb.rpc('trash_delete', { p_kind: 'subject', p_id: id }) : await sb.from('subjects').delete().eq('id', id);
        if (error) throw fail('Could not delete: ' + why(error));
        subjects.delete(id); meta.subjects.delete(id);
        [...content.values()].forEach(c => { if (c.subjectId === id) { content.delete(c.id); meta.content.delete(c.id); } });
        if (!toTrash) removeFiles(paths);          // files of trashed items are kept so they can be restored
      } else {
        const path = (meta.content.get(id) || {}).path;
        const { error } = toTrash ? await sb.rpc('trash_delete', { p_kind: 'content', p_id: id }) : await sb.from('content').delete().eq('id', id);
        if (error) throw fail('Could not delete: ' + why(error));
        content.delete(id); meta.content.delete(id);
        if (!toTrash) removeFiles([path]);
      }
    }
  }

  class Index {
    constructor(store, name) { this.store = store; this.name = name; }
    _rows(range) {
      const k = rangeKey(range);
      let rows = [...content.values()];
      if (k !== undefined && k !== null) rows = rows.filter(r => r.subjectId === k);
      return rows.sort((a, b) => (a.subjectId - b.subjectId) || (a.id - b.id));
    }
    getAll(range) { return this.store._req(() => this._rows(range).map(clone)); }
    getAllKeys(range) { return this.store._req(() => this._rows(range).map(r => r.id)); }
    count(range) { return this.store._req(() => this._rows(range).length); }
    openCursor(range) { return cursorReq(this.store, () => this._rows(range)); }
  }

  function cursorReq(store, listFn) {
    const tx = store.tx, req = new Req(tx);
    tx._begin();
    let list = null, i = 0;
    const fire = () => {
      const rec = list[i];
      if (!rec) { req.result = null; }
      else {
        req.result = {
          value: clone(rec), key: rec.id, primaryKey: rec.id,
          delete() { return store._req(() => enqueue(() => store._delete(rec.id)), true); },
          update(v) { return store._write(v, false); },
          continue() { i++; Promise.resolve().then(() => { tx._begin(); fire(); tx._end(); }); }
        };
      }
      if (req.onsuccess) try { req.onsuccess({ target: req, type: 'success' }); } catch (e) { console.error(e); }
    };
    Promise.resolve().then(() => { list = listFn(); fire(); tx._end(); });
    return req;
  }

  // ── writes ────────────────────────────────────────────────────────────────
  async function putSubject(rec, isAdd, tx, prep) {
    const { id, title, subtitle, image, createdAt, subjectInfo, categoryInfo, createdBy, createdByName, locked, isPrivate, ...extra } = rec;
    const old = id !== undefined ? meta.subjects.get(id) : null;
    let path = null;
    const oldPath = old ? old.path : null;
    if (isData(image)) path = (await prep).path;
    else if (image) path = pathFromUrl(image) || oldPath;
    const row = {
      title, subtitle: subtitle ?? null, subject_info: subjectInfo ?? null, category_info: categoryInfo ?? null,
      image_path: path, created_at: createdAt || new Date().toISOString(), extra
    };
    let newId = id;
    if (id === undefined || id === null) {
      const { data, error } = await tmo(sb.from('subjects').insert(row).select('*').single(), 30000);
      if (error) { if (isData(image)) removeFiles([path]); throw fail('Could not save subject: ' + why(error)); }
      subjects.set(data.id, subjectFromRow(data)); newId = data.id;
      if (!CloudDB.isMain && CloudDB.isAdmin) { CloudDB.mySubjects.add(Number(data.id)); try { CloudDB.role.subject_ids = [...CloudDB.mySubjects]; } catch (e) {} }
    } else {
      if (!subjects.has(id)) tx._needBump = true;
      // an existing subject is UPDATED (an upsert also runs the insert checks, such as the subject limit)
      const q = subjects.has(id) ? sb.from('subjects').update(row).eq('id', id) : sb.from('subjects').upsert(Object.assign({ id }, row));
      const { data, error } = await tmo(q.select('*').single(), 30000);
      if (error) { if (isData(image)) removeFiles([path]); throw fail('Could not save subject: ' + why(error)); }
      subjects.set(id, subjectFromRow(data));
    }
    if (oldPath && oldPath !== path) removeFiles([oldPath]);
    return newId;
  }

  async function rehome(path, sid) {
    const want = isPrivSubj(sid), has = path.startsWith('private/');
    if (want === has) return path;
    const ext = (path.match(/\.[^./]+$/) || [''])[0];
    const np = (want ? 'private/' : '') + 'files/' + sid + '/' + rand() + ext;
    const { error } = await sb.storage.from(BUCKET).copy(path, np);
    if (error) throw fail('Could not copy the file: ' + why(error));
    if (THUMB_OK.test(path)) { try { await sb.storage.from(BUCKET).copy(thumbPathOf(path), thumbPathOf(np)); } catch (e) { /* thumbnail is optional */ } }
    return np;
  }
  async function putContent(rec, isAdd, tx, prep) {
    const { id, subjectId, type, content: body, name, order, createdAt, ...extra } = rec;
    const old = id !== undefined ? meta.content.get(id) : null;
    const oldPath = old ? old.path : null;
    const oldSubj = (id !== undefined && id !== null && content.get(id)) ? content.get(id).subjectId : undefined;
    let path = null, size = old ? old.size : 0, text = null;
    const uploaded = type !== 'text' && isData(body);
    if (type === 'text') { text = body == null ? '' : String(body); size = text.length; }
    else if (uploaded) { const up = await prep; path = up.path; size = up.size; }
    else if (body) path = pathFromUrl(body) || oldPath;
    // a file that is copied or moved between a private and a public subject changes folder, so private files never sit in public ones
    if (!uploaded && type !== 'text' && path && CloudDB.isMain) path = await rehome(path, subjectId);
    const row = {
      subject_id: subjectId, type, name: name ?? null, text_body: text, file_path: path, size_bytes: size,
      sort_order: order ?? 0, created_at: createdAt || new Date().toISOString(), extra
    };
    let newId = id;
    if (id === undefined || id === null) {
      const { data, error } = await tmo(sb.from('content').insert(row).select('*').single(), 30000);
      if (error) { if (uploaded) removeFiles([path]); throw fail('Could not save: ' + why(error)); }
      content.set(data.id, contentFromRow(data)); newId = data.id;
    } else {
      if (!content.has(id)) tx._needBump = true;
      const { data, error } = await tmo(sb.from('content').upsert(Object.assign({ id }, row)).select('*').single(), 30000);
      if (error) { if (uploaded) removeFiles([path]); throw fail('Could not save: ' + why(error)); }
      content.set(id, contentFromRow(data));
    }
    // a replaced file is kept: the server moves it to the Trash (30 days) so it can be restored.
    // a moved file that was re-homed (public <-> private) leaves its old copy behind: remove it unless another record still uses it
    try {
      if (oldPath && path && oldPath !== path && oldSubj !== undefined && oldSubj !== subjectId && !uploaded) {
        let used = false; meta.content.forEach((m, cid) => { if (cid !== newId && m && m.path === oldPath) used = true; });
        if (!used) removeFiles([oldPath]);
      }
    } catch (e) {}
    return newId;
  }

  // ── local database: PDF thumbnails + last copy of the records ────────────
  let thumbDB = null;
  const thumbOpen = () => new Promise(resolve => {
    try {
      const r = indexedDB.open('SMCloudThumbs', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('pdfThumbs')) d.createObjectStore('pdfThumbs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('snapshot')) d.createObjectStore('snapshot');
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
      setTimeout(() => resolve(null), 3000);   // a stuck local database must never hold the app on a black screen
    } catch (e) { resolve(null); }
  });
  function snapPut(obj) {
    if (!thumbDB) return;
    try { localStorage.setItem('smHasCopy', '1'); } catch (e) {}
    try { thumbDB.transaction('snapshot', 'readwrite').objectStore('snapshot').put(obj, 'main'); } catch (e) {}
  }
  const snapGet = () => new Promise(resolve => {
    if (!thumbDB) return resolve(null);
    try {
      const r = thumbDB.transaction('snapshot', 'readonly').objectStore('snapshot').get('main');
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 3000);
    } catch (e) { resolve(null); }
  });
  function thumbOp(kind, arg, store) {
    return store._req(() => new Promise(resolve => {
      if (!thumbDB) return resolve(kind === 'getAll' ? [] : undefined);
      try {
        const t = thumbDB.transaction('pdfThumbs', kind === 'get' || kind === 'getAll' ? 'readonly' : 'readwrite');
        const s = t.objectStore('pdfThumbs');
        const r = kind === 'get' ? s.get(arg) : kind === 'getAll' ? s.getAll() : kind === 'put' ? s.put(arg) : s.delete(arg);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(kind === 'getAll' ? [] : undefined);
      } catch (e) { resolve(kind === 'getAll' ? [] : undefined); }
    }), false);
  }

  // ── the "db" object the app uses ──────────────────────────────────────────
  const fakeDb = {
    objectStoreNames: { contains: n => ['subjects', 'content', 'pdfThumbs'].includes(n) },
    transaction(names, mode) { return new Tx([].concat(names), mode || 'readonly'); },
    addEventListener() {}, close() {}
  };
  CloudDB.db = fakeDb;

  CloudDB.open = async function () {
    await CloudDB.preload();
    thumbDB = await thumbOpen();
    const snap = await snapGet();
    if (snap && Array.isArray(snap.subjects) && Array.isArray(snap.content)) {
      // instant start from the saved copy; the server copy arrives a moment later
      try { localStorage.setItem('smHasCopy', '1'); } catch (e) {}
      applyRows(snap.subjects, snap.content);
      lastSig = JSON.stringify([snap.subjects, snap.content]);
      CloudDB.ready = true;
      CloudDB.fromSavedCopy = true;
      setTimeout(bgSync, 50);
      return fakeDb;
    }
    try { await Promise.race([CloudDB.early || loadCaches(), new Promise((_, rj) => setTimeout(() => rj(new Error('The server is taking too long. Pull to refresh or try again.')), 20000))]); }
    catch (e) {
      throw fail(online() ? 'Could not load the library: ' + (e && e.message || e) : 'You are offline and this device has no saved copy yet. Open the app once with internet first.');
    }
    if (lastRows) snapPut({ subjects: lastRows.subjects, content: lastRows.content, ts: Date.now() });   // the library finished loading before the local copy was open: save it now
    CloudDB.ready = true;
    return fakeDb;
  };

  // ── offline storage: save files on this device ───────────────────────────
  // "files" = the study files of a subject (what Offline storage counts and removes);
  // covers are always saved along with them so the home screen looks right offline.
  const filesOf = sid => {
    const out = [];
    content.forEach(c => { if (c.subjectId === sid && c.type !== 'text' && c.content) out.push({ url: c.content, size: (meta.content.get(c.id) || {}).size || 0 }); });
    return out;
  };
  const coverOf = sid => { const s = subjects.get(sid); return s && s.image && /^https?:/.test(s.image) ? { url: s.image, size: 0 } : null; };
  const cacheOpen = () => ('caches' in window ? caches.open(FILE_CACHE) : Promise.resolve(null));

  CloudDB.offlineInfo = async function () {
    const cache = await cacheOpen();
    const rows = [];
    for (const s of [...subjects.values()].sort(cmpId)) {
      const files = filesOf(s.id);
      let saved = 0, bytes = 0, savedBytes = 0;
      for (const f of files) {
        bytes += f.size;
        if (cache && await cache.match(f.url)) { saved++; savedBytes += f.size; }
      }
      rows.push({ id: s.id, title: s.title, subtitle: s.subtitle || '', image: s.image || '', files: files.length, saved, bytes, savedBytes });
    }
    return rows;
  };

  // small bar at the bottom while files are being saved (continues if the sheet is closed)
  function dlRender(d, t, failed, done) {
    injectUi();
    let el = document.getElementById('cloudDl');
    if (!el) {
      el = document.createElement('div'); el.id = 'cloudDl';
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(68px + env(safe-area-inset-bottom,0px));max-width:460px;margin:0 auto;z-index:20000;background:#1e1e1e;border:1px solid #333;border-radius:14px;padding:12px 14px;box-shadow:0 8px 30px rgba(0,0,0,.6);color:#e5e5e5;font-size:.85rem;display:none';
      el.innerHTML = '<div style="display:flex;justify-content:space-between;margin-bottom:8px"><span id="dlText"></span><span id="dlPct"></span></div><div style="height:6px;border-radius:3px;background:#333;overflow:hidden"><div id="dlFill" style="height:100%;width:0;background:#e2e2e6;transition:width .25s ease"></div></div>';
      document.body.appendChild(el);
    }
    if (done) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    const pct = t ? Math.round((d / t) * 100) : 0;
    document.getElementById('dlFill').style.width = pct + '%';
    document.getElementById('dlPct').textContent = pct + '%';
    document.getElementById('dlText').textContent = 'Saving for offline: ' + d + ' of ' + t + (failed ? ' (' + failed + ' failed)' : '');
  }

  CloudDB.saving = false;
  CloudDB.saveOffline = async function (ids, onProgress) {
    if (!online()) throw fail('You are offline.');
    if (CloudDB.saving) throw fail('Already saving.');
    const cache = await cacheOpen();
    if (!cache) throw fail('This browser cannot store files for offline use.');
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
    const list = [];
    const addThumb = u => { const t = CloudDB.thumbUrl(u); if (t) list.push({ url: t, size: 0, optional: true }); };
    ids.forEach(id => {
      filesOf(id).forEach(f => { list.push(f); addThumb(f.url); });
      const c = coverOf(id); if (c) { list.push(c); addThumb(c.url); }
    });
    let done = 0, failed = 0, i = 0, bytes = 0;
    CloudDB.saving = true; CloudDB._stop = false;
    const tick = () => { if (onProgress) onProgress(done, list.length, failed, bytes); dlRender(done, list.length, failed, false); };
    tick();
    const worker = async () => {
      while (i < list.length && !CloudDB._stop) {
        const f = list[i++];
        try {
          if (!(await cache.match(f.url))) {
            const res = await fetch(f.url, { mode: 'cors' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            await cache.put(f.url, res);
          }
          bytes += f.size;
        } catch (e) { if (!f.optional) failed++; }
        done++; tick();
      }
    };
    try { await Promise.all([worker(), worker(), worker()]); }
    finally { CloudDB.saving = false; dlRender(0, 0, 0, true); }
    return { total: list.length, done, failed, stopped: !!CloudDB._stop };
  };
  CloudDB.removeOffline = async function (ids) {
    const cache = await cacheOpen();
    if (!cache) return;
    for (const id of ids) for (const f of filesOf(id)) await cache.delete(f.url);
  };

  // ── data check: counts, files really on the server, comparison with a backup ──
  CloudDB.checkData = async function (backupFile, onProgress) {
    const sRows = [...subjects.values()], cRows = [...content.values()];
    const byType = {}; cRows.forEach(c => { byType[c.type] = (byType[c.type] || 0) + 1; });
    let bytes = 0; meta.content.forEach(m => { bytes += m.size || 0; });
    const R = { subjects: sRows.length, items: cRows.length, byType, bytes, files: 0, missing: [], backup: null };

    const files = cRows.filter(c => c.type !== 'text'); R.files = files.length;
    let n = 0, i = 0;
    const worker = async () => {
      while (i < files.length) {
        const c = files[i++];
        let ok = false;
        if (c.content) { try { const r = await fetch(c.content, { method: 'HEAD', cache: 'no-store' }); ok = r.ok; } catch (e) { ok = false; } }
        if (!ok) R.missing.push({ name: c.name || '(no name)', subject: (subjects.get(c.subjectId) || {}).title || ('subject ' + c.subjectId) });
        n++; if (onProgress) onProgress('Checking files ' + n + ' of ' + files.length + '...');
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);

    if (backupFile) {
      if (onProgress) onProgress('Reading the backup file...');
      let payload;
      try { payload = JSON.parse(await backupFile.text()); } catch (e) { R.backup = { error: 'The file could not be read as JSON.' }; return R; }
      if (!payload || !Array.isArray(payload.subjects) || !Array.isArray(payload.content)) { R.backup = { error: 'This file is not a Study Manager backup.' }; return R; }
      const norm = x => String(x || '').trim().toLowerCase();
      const titleOf = id => norm((payload.subjects.find(s => s.id === id) || {}).title);
      const keyOf = (t, c) => t + '|' + c.type + '|' + norm(c.name);
      const serverSubjects = new Set(sRows.map(s => norm(s.title)));
      const serverKeys = new Map();
      cRows.forEach(c => { const k = keyOf(norm((subjects.get(c.subjectId) || {}).title), c); serverKeys.set(k, (serverKeys.get(k) || 0) + 1); });
      const missSubj = payload.subjects.filter(s => !serverSubjects.has(norm(s.title))).map(s => s.title);
      const missItems = []; const seen = new Map();
      payload.content.forEach(c => {
        const k = keyOf(titleOf(c.subjectId), c);
        const used = (seen.get(k) || 0) + 1; seen.set(k, used);
        if ((serverKeys.get(k) || 0) < used) missItems.push({ name: c.name || '(no name)', subject: (payload.subjects.find(s => s.id === c.subjectId) || {}).title || '?' });
      });
      R.backup = { subjects: payload.subjects.length, items: payload.content.length, missSubj, missItems };
    }
    return R;
  };
  // Pictures without a small copy yet (older uploads), and creating them
  CloudDB.thumbsMissing = async function (onProgress) {
    const items = [];
    subjects.forEach(sv => { const p = pathFromUrl(sv.image || ''); if (p && THUMB_OK.test(p)) items.push(p); });
    content.forEach(c => { if (c.type === 'image') { const p = pathFromUrl(c.content || ''); if (p && THUMB_OK.test(p)) items.push(p); } });
    const uniq = [...new Set(items)], missing = []; let i = 0, n = 0;
    const worker = async () => {
      while (i < uniq.length) {
        const p = uniq[i++];
        let ok = false;
        try { ok = (await fetch(pubUrl(thumbPathOf(p)), { method: 'HEAD', cache: 'no-store' })).ok; } catch (e) { ok = true; /* unknown: do not count */ }
        if (!ok) missing.push(p);
        n++; if (onProgress) onProgress('Checking pictures ' + n + ' of ' + uniq.length + '...');
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    return { total: uniq.length, missing };
  };
  CloudDB.createThumbs = async function (paths, onProgress) {
    if (!CloudDB.isAdmin) throw fail('Only the admin can do this.');
    if (!online()) throw fail('You are offline.');
    let i = 0, done = 0, failed = 0;
    const worker = async () => {
      while (i < paths.length) {
        const p = paths[i++];
        try {
          const r = await fetch(pubUrl(p), { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const ok = await putThumb(p, await r.blob());
          if (!ok) throw new Error('thumb');
        } catch (e) { failed++; }
        done++; if (onProgress) onProgress(done, paths.length, failed);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { done, failed };
  };

  // plain-text version (used by tests)
  CloudDB.check = async function (file, onProgress) {
    const R = await CloudDB.checkData(file, onProgress), L = [];
    L.push('Subjects: ' + R.subjects, 'Content items: ' + R.items + ' (' + Object.keys(R.byType).map(k => k + ': ' + R.byType[k]).join(', ') + ')', 'Total file size: ' + mb(R.bytes));
    L.push(R.missing.length ? 'FILES MISSING OR UNREACHABLE: ' + R.missing.length : 'All ' + R.files + ' files are present and reachable.');
    R.missing.forEach(m => L.push('  - ' + m.name + '  [' + m.subject + ']'));
    if (R.backup) {
      if (R.backup.error) L.push(R.backup.error);
      else { L.push('Backup: ' + R.backup.subjects + ' subjects, ' + R.backup.items + ' items; not on server: ' + R.backup.missSubj.length + ' subjects, ' + R.backup.missItems.length + ' items'); }
    }
    return L.join('\n');
  };

  // ── bottom sheets (same look and behaviour as the Select Subjects sheet) ──
  const esc = x => String(x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function sheet(id, title) {
    let m = document.getElementById(id);
    if (!m) {
      m = document.createElement('div'); m.className = 'home-select-modal'; m.id = id;
      m.innerHTML = '<div class="home-select-sheet"><div class="home-select-sheet-header"><div><div class="home-select-sheet-title"></div><div class="home-select-sheet-label"></div></div>' +
        '<button class="home-select-sheet-close" aria-label="Close"><i class="fas fa-times"></i></button></div><div class="home-select-sheet-list"></div><div class="home-select-sheet-footer"></div></div>';
      m.addEventListener('click', e => { if (e.target === m) closeSheet(m); });
      m.querySelector('.home-select-sheet-close').addEventListener('click', () => closeSheet(m));
      document.body.appendChild(m);
    }
    m.querySelector('.home-select-sheet-title').textContent = title;
    return m;
  }
  const openSheet = m => { m.classList.remove('hiding'); m.classList.add('show'); };
  function closeSheet(m) {
    if (!m.classList.contains('show')) return;
    m.classList.add('hiding'); m.classList.remove('show');
    setTimeout(() => m.classList.remove('hiding'), 200);
  }
  const thumbHtml = (src, fallback) => {
    if (!src) return '<span class="home-select-sheet-item-thumb-fallback">' + fallback + '</span>';
    const t = CloudDB.thumbUrl(src) || src;
    return '<img alt="" draggable="false" decoding="async" loading="lazy" src="' + esc(t) + '" data-full="' + esc(src) + '" ' +
      'onerror="if(this.dataset.full&&this.src!==this.dataset.full){this.src=this.dataset.full}else{this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'home-select-sheet-item-thumb-fallback\',textContent:\'' + fallback + '\'}))}">';
  };
  const TICK = '<i class="fas fa-check"></i>';
  const CloudUI = window.CloudUI = {};
  CloudDB.ui = { sheet, openSheet, closeSheet, esc, mb, flashPill };
  CloudDB.subjectList = () => [...subjects.values()].sort(cmpId).map(x => ({ id: x.id, title: x.title, image: x.image || '', by: x.createdByName || '', owner: x.createdBy || null, priv: !!x.isPrivate, locked: !!x.locked }));
  // look a material up by name inside a subject (the newest one), for previews
  CloudDB.findContent = (name, subjectTitle) => {
    let best = null;
    content.forEach(x => { if (x.name === name) { const s = subjects.get(x.subjectId); if (!subjectTitle || (s && s.title === subjectTitle)) { if (!best || x.id > best.id) best = x; } } });
    if (!best) return null;
    const m = meta.content.get(best.id) || {};
    return { id: best.id, name: best.name, type: best.type, path: m.path || null, size: m.size || 0, url: best.type === 'text' ? '' : (best.content || ''), text: best.type === 'text' ? (best.content || '') : '' };
  };
  CloudDB.subjectOfContent = id => { const c = content.get(Number(id)); return c ? c.subjectId : null; };
  CloudDB.thumbsOf = (url) => CloudDB.thumbUrl(url);
  CloudDB.removePaths = paths => removeFiles(paths);

  CloudUI.openOffline = async function () {
    injectUi();
    const m = sheet('cloudOfflineSheet', 'Offline storage');
    const list = m.querySelector('.home-select-sheet-list'), foot = m.querySelector('.home-select-sheet-footer'), label = m.querySelector('.home-select-sheet-label');
    let rows = [], sel = new Set(), prog = null, note = '';
    const usable = r => r.files > 0;
    const state = r => !usable(r) ? 'none' : r.saved >= r.files ? 'saved' : r.saved > 0 ? 'part' : 'no';
    const stateText = r => ({
      none: 'No files',
      saved: r.files + ' file' + (r.files === 1 ? '' : 's') + ' · ' + mb(r.bytes) + ' · <span class="cloud-ok">Saved</span>',
      part: r.saved + ' of ' + r.files + ' saved · ' + mb(r.bytes) + ' · <span class="cloud-part">Partly saved</span>',
      no: r.files + ' file' + (r.files === 1 ? '' : 's') + ' · ' + mb(r.bytes) + ' · <span class="cloud-no">Not saved</span>'
    }[state(r)]);

    function renderList() {
      const total = rows.reduce((a, r) => a + r.bytes, 0), allSaved = rows.filter(usable).every(r => r.saved >= r.files);
      const selectable = rows.filter(usable);
      const allSel = selectable.length > 0 && selectable.every(r => sel.has(r.id));
      const frag = document.createDocumentFragment();
      const mk = (cls, html, onclick) => { const d = document.createElement('div'); d.className = 'home-select-sheet-item' + cls; d.innerHTML = html; if (onclick) d.addEventListener('click', onclick); return d; };
      frag.appendChild(mk(allSel ? ' selected' : '',
        '<div class="home-select-sheet-item-thumb cloud-logo' + (allSaved ? ' is-saved' : '') + '"><img alt="" src="icon-192-v2.png">' + '</div>' +
        '<div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">All subjects</span><span class="home-select-sheet-item-sub">' +
        rows.length + ' subject' + (rows.length === 1 ? '' : 's') + ' · ' + mb(total) + (allSaved && rows.length ? ' · <span class="cloud-ok">All saved</span>' : '') + '</span></div>' +
        '<div class="home-select-sheet-item-check' + (allSaved && rows.length ? ' cloud-done' : '') + '">' + (allSaved && rows.length ? TICK : '') + '</div>',
        () => { if (prog) return; if (allSel) sel.clear(); else selectable.forEach(r => sel.add(r.id)); renderList(); renderFoot(); }));
      rows.forEach(r => {
        const isSaving = prog && prog.ids.has(r.id);
        const el = mk((sel.has(r.id) ? ' selected' : '') + (usable(r) ? '' : ' cloud-dim'),
          '<div class="home-select-sheet-item-thumb">' + thumbHtml(r.image, '📚') + '</div>' +
          '<div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + esc(r.title) + '</span><span class="home-select-sheet-item-sub">' + stateText(r) + '</span></div>' +
          '<div class="home-select-sheet-item-check' + (isSaving ? ' cloud-spin' : state(r) === 'saved' ? ' cloud-done' : '') + '">' + (!isSaving && state(r) === 'saved' ? TICK : '') + '</div>',
          () => { if (prog || !usable(r)) return; if (sel.has(r.id)) sel.delete(r.id); else sel.add(r.id); renderList(); renderFoot(); });
        frag.appendChild(el);
      });
      list.replaceChildren(frag);
      const saved = rows.reduce((a, r) => a + r.savedBytes, 0);
      label.textContent = note || (saved ? mb(saved) + ' saved on this device · Tap to select' : 'Tap to select');
    }

    function renderFoot() {
      const unsaved = rows.filter(r => sel.has(r.id) && r.saved < r.files);
      const savedSel = rows.filter(r => sel.has(r.id) && r.saved > 0);
      const allSaved = rows.filter(usable).every(r => r.saved >= r.files);
      const unsavedBytes = unsaved.reduce((a, r) => a + (r.bytes - r.savedBytes), 0);
      let primary;
      if (prog) {
        const pct = prog.t ? Math.round(prog.d / prog.t * 100) : 0;
        primary = '<button class="home-select-sheet-export-btn" disabled style="background:linear-gradient(to right,#5a5a5a ' + pct + '%,#2a2a2a ' + pct + '%);color:#fff">Saving ' + prog.d + ' of ' + prog.t + ' · ' + mb(prog.bytes) + '</button>';
      } else if (allSaved && rows.length) {
        primary = '<div class="cloud-allsaved"><i class="fas fa-check-circle"></i> Everything is available offline</div>';
      } else {
        primary = '<button class="home-select-sheet-export-btn" id="csSave"' + (unsaved.length ? '' : ' disabled') + '>' +
          (unsaved.length ? 'Save offline · ' + unsaved.length + ' subject' + (unsaved.length === 1 ? '' : 's') + (unsavedBytes ? ' · ' + mb(unsavedBytes) : '') : 'Save offline') + '</button>';
      }
      foot.innerHTML = primary + '<div class="home-select-sheet-row2"><button class="home-select-sheet-delete-btn" id="csRemove"' + ((savedSel.length && !prog) ? '' : ' disabled') + '>Remove' + (savedSel.length ? ' (' + savedSel.length + ')' : '') + '</button>' +
        '<button class="home-select-sheet-cancel-btn" id="csClose">' + (prog ? 'Stop' : 'Close') + '</button></div>';
      const $ = id => foot.querySelector(id);
      $('#csClose').onclick = () => { if (prog) { CloudDB._stop = true; $('#csClose').textContent = 'Stopping...'; } else closeSheet(m); };
      if ($('#csSave')) $('#csSave').onclick = async () => {
        const ids = unsaved.map(r => r.id);
        prog = { ids: new Set(ids), d: 0, t: 0, bytes: 0 }; note = ''; renderList(); renderFoot();
        try {
          const res = await CloudDB.saveOffline(ids, (d, t, f, b) => { if (prog) { prog.d = d; prog.t = t; prog.bytes = b; renderFoot(); } });
          note = res.stopped ? 'Stopped' : res.failed ? res.failed + ' file(s) could not be saved - try again' : '';
        } catch (e) { note = e.message || 'Could not save'; }
        prog = null; sel.clear(); await load();
      };
      if ($('#csRemove')) $('#csRemove').onclick = () => {
        const ids = savedSel.map(r => r.id);
        const msg = 'Remove ' + ids.length + ' subject' + (ids.length === 1 ? '' : 's') + ' from this device? Nothing is deleted from the server, and you can save them again any time.';
        const go = async () => { await CloudDB.removeOffline(ids); sel.clear(); note = ''; await load(); };
        if (typeof showConfirmDialog === 'function') showConfirmDialog('Remove from device', msg, 'Remove', go); else go();
      };
    }

    async function load() { rows = await CloudDB.offlineInfo(); renderList(); renderFoot(); }
    list.innerHTML = '<div class="home-select-sheet-item"><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-sub">Loading...</span></div></div>';
    foot.innerHTML = '';
    openSheet(m);
    await load();
  };

  CloudUI.openCheck = function () {
    injectUi();
    const m = sheet('cloudCheckSheet', 'Check data');
    const list = m.querySelector('.home-select-sheet-list'), foot = m.querySelector('.home-select-sheet-footer'), label = m.querySelector('.home-select-sheet-label');
    let file = null, R = null, busy = '', T = null, made = '';
    const ICON = { ok: '<span class="cloud-mark ok"><i class="fas fa-check"></i></span>', bad: '<span class="cloud-mark bad"><i class="fas fa-exclamation"></i></span>', idle: '<span class="cloud-mark idle"></span>' };
    const row = (icon, name, sub, extra) => '<div class="home-select-sheet-item cloud-static"><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + name + '</span><span class="home-select-sheet-item-sub">' + sub + '</span>' + (extra || '') + '</div>' + icon + '</div>';
    const more = (title, arr) => arr.length ? '<details class="cloud-more"><summary>' + title + '</summary>' + arr.slice(0, 40).map(x => '<div>' + esc(x) + '</div>').join('') + (arr.length > 40 ? '<div>... and ' + (arr.length - 40) + ' more</div>' : '') + '</details>' : '';
    function render() {
      label.textContent = busy || (file ? 'Backup: ' + file.name : 'Checks what is on the server');
      if (!R) {
        list.innerHTML = row('', 'Ready to check', 'Counts everything on the server and checks that every file can be opened. Choose your backup file as well to compare against it.');
      } else {
        let h = row(ICON.ok, 'Subjects', R.subjects + ' on the server');
        h += row(ICON.ok, 'Content', R.items + ' items · ' + mb(R.bytes) + ' (' + Object.keys(R.byType).map(k => R.byType[k] + ' ' + k).join(', ') + ')');
        h += R.missing.length
          ? row(ICON.bad, 'Files reachable', '<span class="cloud-part">' + R.missing.length + ' of ' + R.files + ' missing</span>', more('Show missing files', R.missing.map(x => x.name + ' — ' + x.subject)))
          : row(ICON.ok, 'Files reachable', 'All ' + R.files + ' files found');
        if (T) {
          h += T.missing.length
            ? row(ICON.bad, 'Thumbnails', '<span class="cloud-part">' + T.missing.length + ' of ' + T.total + ' pictures have no small copy yet</span>')
            : row(ICON.ok, 'Thumbnails', 'All ' + T.total + ' pictures have a small copy');
        }
        if (made) h += row(ICON.ok, 'Thumbnails created', esc(made));
        if (R.backup) {
          if (R.backup.error) h += row(ICON.bad, 'Backup comparison', '<span class="cloud-part">' + esc(R.backup.error) + '</span>');
          else {
            const miss = R.backup.missSubj.length + R.backup.missItems.length;
            h += miss
              ? row(ICON.bad, 'Backup comparison', '<span class="cloud-part">' + R.backup.missSubj.length + ' subjects and ' + R.backup.missItems.length + ' items not on the server</span>',
                  more('Show what is missing', R.backup.missSubj.map(t => 'Subject: ' + t).concat(R.backup.missItems.map(x => x.name + ' — ' + x.subject))))
              : row(ICON.ok, 'Backup comparison', 'Matches: all ' + R.backup.subjects + ' subjects and ' + R.backup.items + ' items are on the server');
          }
        }
        list.innerHTML = h;
      }
      foot.innerHTML = '<button class="home-select-sheet-export-btn" id="ccRun"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Checking...' : R ? 'Run again' : 'Run check') + '</button>' +
        (T && T.missing.length && !busy ? '<button class="home-select-sheet-export-btn" id="ccThumb" style="margin-bottom:8px">Create ' + T.missing.length + ' thumbnails</button>' : '') + '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="ccFile"' + (busy ? ' disabled' : '') + '>' + (file ? 'Change backup' : 'Choose backup') + '</button><button class="home-select-sheet-cancel-btn" id="ccClose">Close</button></div>' +
        '<input type="file" id="ccInput" accept=".json,application/json" style="display:none">';
      const $ = id => foot.querySelector(id);
      $('#ccClose').onclick = () => closeSheet(m);
      if ($('#ccThumb')) $('#ccThumb').onclick = async () => {
        const list = T.missing.slice(); busy = 'Creating thumbnails...'; render();
        try { const r = await CloudDB.createThumbs(list, (d, t, f) => { busy = 'Creating thumbnails ' + d + ' of ' + t + (f ? ' (' + f + ' failed)' : ''); label.textContent = busy; }); made = r.done - r.failed + ' created' + (r.failed ? ', ' + r.failed + ' failed' : ''); }
        catch (e) { made = e.message || 'Failed'; }
        busy = 'Checking...'; render();
        try { T = await CloudDB.thumbsMissing(); } catch (e) {}
        busy = ''; render();
      };
      $('#ccFile').onclick = () => $('#ccInput').click();
      $('#ccInput').onchange = e => { file = e.target.files[0] || null; R = null; render(); };
      $('#ccRun').onclick = async () => {
        busy = 'Starting...'; render();
        try { await CloudDB.refresh(); } catch (e) {}
        try { R = await CloudDB.checkData(file, s => { busy = s; label.textContent = s; }); }
        catch (e) { R = null; list.innerHTML = row(ICON.bad, 'Check failed', esc(e.message || e)); }
        try { T = await CloudDB.thumbsMissing(s => { busy = s; label.textContent = s; }); } catch (e) { T = null; }
        made = ''; busy = ''; render();
      };
    }
    render(); openSheet(m);
  };

  // For backups: replace file URLs with data URLs so an export is self-contained
  const toDataUrl = async url => {
    const blob = await (await fetch(url)).blob();
    return new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob); });
  };
  CloudDB.materialize = async function (records) {
    const out = [];
    for (const r of records) {
      if (r && typeof r.content === 'string' && r.type !== 'text' && /^https?:/.test(r.content)) out.push(Object.assign({}, r, { content: await toDataUrl(r.content) }));
      else out.push(r);
    }
    return out;
  };
  CloudDB.materializeSubjects = async function (records) {
    const out = [];
    for (const s of records) {
      if (s && typeof s.image === 'string' && /^https?:/.test(s.image)) out.push(Object.assign({}, s, { image: await toDataUrl(s.image) }));
      else out.push(s);
    }
    return out;
  };

  // Backup builder (update 131): downloads the files several at a time, retries a failed file, never keeps one giant text in memory
  // (each record becomes its own Blob straight away) and tells the caller how far it is. Files that cannot be fetched are
  // reported and left out instead of making the whole backup fail.
  CloudDB.buildBackup = async function (payload, onProgress) {
    const MARK = '"@@FILE@@"';
    const jobs = [];                       // { key, index, rec, field }
    const slots = {};                      // key -> array of Blob (one per record)
    Object.keys(payload).forEach(key => {
      slots[key] = new Array(payload[key].length);
      payload[key].forEach((rec, i) => {
        if (key === 'content' && rec && typeof rec.content === 'string' && rec.type !== 'text' && /^https?:/.test(rec.content)) jobs.push({ key, i, rec, field: 'content' });
        else if (key === 'subjects' && rec && typeof rec.image === 'string' && /^https?:/.test(rec.image)) jobs.push({ key, i, rec, field: 'image' });
        else slots[key][i] = new Blob([JSON.stringify(rec)]);
      });
    });
    const total = jobs.length; let done = 0, bytes = 0; const failed = [];
    const tick = () => { try { onProgress && onProgress(done, total, bytes); } catch (e) {} };
    tick();
    const fetchBlob = async url => {
      let last;
      for (let a = 0; a < 3; a++) {
        try { const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.blob(); }
        catch (e) { last = e; await new Promise(res => setTimeout(res, 400 * (a + 1))); }
      }
      throw last;
    };
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const j = jobs[next++];
        try {
          const blob = await fetchBlob(j.rec[j.field]);
          let url = await new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = () => rej(f.error); f.readAsDataURL(blob); });
          if (/^data:(application\/octet-stream)?;/.test(url) && j.rec.type === 'pdf') url = url.replace(/^data:[^;]*;/, 'data:application/pdf;');
          const tmp = JSON.stringify(Object.assign({}, j.rec, { [j.field]: '@@FILE@@' }));
          const at = tmp.indexOf(MARK);
          slots[j.key][j.i] = new Blob([tmp.slice(0, at) + '"', url, '"' + tmp.slice(at + MARK.length)]);
          bytes += blob.size;
        } catch (e) {
          failed.push({ key: j.key, name: j.rec.name || j.rec.title || ('#' + j.rec.id) });
          slots[j.key][j.i] = null;
        }
        done++; tick();
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, Math.max(1, total)) }, worker));
    const parts = [new Blob(['{"version":1,"exportedAt":' + JSON.stringify(new Date().toISOString())])];
    Object.keys(payload).forEach(key => {
      parts.push(new Blob([',' + JSON.stringify(key) + ':[']));
      let first = true;
      slots[key].forEach(b => { if (!b) return; if (!first) parts.push(new Blob([','])); first = false; parts.push(b); });
      parts.push(new Blob([']']));
    });
    parts.push(new Blob(['}']));
    return { blob: new Blob(parts, { type: 'application/json' }), failed, files: total - failed.length, bytes };
  };

  // Re-read everything from the server (used by the data check and after errors)
  CloudDB.refresh = loadCaches;

  // ── V2.0: login and request-access screens ─────────────────────────────────
  // Shown only when the Main Admin has switched "login required" on. Admins never see it. While it is off, nothing changes.
  const GATE_KEY = 'smGate';
  const gateRead = () => { try { return JSON.parse(localStorage.getItem(GATE_KEY) || 'null'); } catch (e) { return null; } };
  const gateSave = o => { try { origSet.call(localStorage, GATE_KEY, JSON.stringify(Object.assign({ t: Date.now() }, o))); } catch (e) {} };
  const G = { el: null, state: null, mode: 'email', mem: null, shownAt: 0, recovery: /type=recovery/.test(location.hash || '') };
  const gEsc = t => String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const SYMS = '<symbol id="ag-spark" viewBox="0 0 100 100"><path d=\'M50 6C52 38 62 48 94 50 62 52 52 62 50 94 48 62 38 52 6 50 38 48 48 38 50 6Z\' fill=\'currentColor\'/></symbol><symbol id="ag-book" viewBox="0 0 170 120"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><path d=\'M85 24C64 10 32 10 8 18V100C32 92 64 92 85 106Z\'/><path d=\'M85 24C106 10 138 10 162 18V100C138 92 106 92 85 106Z\'/><path d=\'M22 36C38 32 54 34 70 42M22 52C38 48 54 50 70 58M22 68C38 64 54 66 70 74M100 42C116 34 132 32 148 36M100 58C116 50 132 48 148 52M100 74C116 66 132 64 148 68\'/></g></symbol><symbol id="ag-cap" viewBox="0 0 100 100"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3.2\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><path d=\'M50 16 94 38 50 60 6 38Z\'/><path d=\'M24 50V72C24 84 76 84 76 72V50\'/><path d=\'M94 38V68\'/></g></symbol><symbol id="ag-pencil" viewBox="0 0 100 100"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><path d=\'M12 90 20 64 72 12 88 28 36 80Z\'/><path d=\'M20 64 36 80M62 22 78 38M12 90 24 86\'/></g></symbol><symbol id="ag-books" viewBox="0 0 180 120"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><rect x=\'8\' y=\'70\' width=\'150\' height=\'34\' rx=\'5\'/><path d=\'M8 82H158M30 70v34\'/><rect x=\'24\' y=\'34\' width=\'130\' height=\'34\' rx=\'5\'/><path d=\'M24 46H154M46 34v34\'/><path d=\'M44 12 126 6 132 32 50 34Z\'/></g></symbol><symbol id="ag-doc" viewBox="0 0 100 100"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><path d=\'M22 10H62L80 28V84H22Z\'/><path d=\'M62 10V28H80\'/><path d=\'M34 42H66M34 54H66M34 66H54\'/></g></symbol><symbol id="ag-cup" viewBox="0 0 100 100"><g fill=\'none\' stroke=\'currentColor\' stroke-width=\'3\' stroke-linejoin=\'round\' stroke-linecap=\'round\'><path d=\'M22 52H78L72 92H28Z\'/><path d=\'M34 52 30 18M50 52V10M66 52 72 20\'/></g></symbol>';
  const sv = (d, x) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"' + (x || '') + '>' + d + '</svg>';
  const P = {
    mail: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M4 8l8 6 8-6"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="3"/><path d="M11 18.5h2"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 018 0v3"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
    eye: '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeoff: '<path d="M3 3l18 18M10.6 6.2A9.5 9.5 0 0121 12a13 13 0 01-3 3.7M6.6 7.7A13 13 0 003 12s3.5 6 9 6a8.5 8.5 0 003.4-.7"/>',
    back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    login: '<path d="M14 4h5a1 1 0 011 1v14a1 1 0 01-1 1h-5M10 8l4 4-4 4M14 12H3"/>',
    addu: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20c0-3.6 3-6 6.5-6s6.5 2.4 6.5 6M19 6v6M16 9h6"/>',
    send: '<path d="M22 3 2 11l7 3 3 7zM9 14l13-11"/>',
    shield: '<path d="M12 3l7 3v5.5c0 4.3-2.9 8.1-7 9.5-4.1-1.4-7-5.2-7-9.5V6l7-3z"/>',
    note: '<path d="M5 4.5h14v15H5z"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    x: '<circle cx="12" cy="12" r="8.5"/><path d="M9 9l6 6M15 9l-6 6"/>',
    ban: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
    wifi: '<path d="M3 9.5a13 13 0 0118 0M6 13a8.5 8.5 0 0112 0M9.2 16.4a4 4 0 015.6 0"/><path d="M12 19.5h.01"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2.5 2.5"/>'
  };
  const ART = { clock: P.clock, x: P.x, ban: P.ban, wifi: P.wifi, key: P.key, note: P.note };
  const GATE_CSS = [
    '#accessGate{position:fixed;inset:0;z-index:20000;background:#0a0a0b;color:#f2f2f4;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;opacity:1;transition:opacity .2s;overflow:hidden}',
    '#accessGate.gone{opacity:0;pointer-events:none}',
    '#accessGate.ag-enter{animation:agEnter .28s ease-out both}',
    '#accessGate.ag-enter .ag-in{animation:agRise .38s cubic-bezier(.2,.8,.2,1) both}',
    '#accessGate .ag-in.ag-swap{animation:agRise .3s cubic-bezier(.2,.8,.2,1) both}#accessGate .ag-in.ag-out{opacity:0;transform:translateY(-8px);transition:opacity .11s ease-in,transform .11s ease-in}',
    '@keyframes agEnter{from{opacity:0}to{opacity:1}}',
    '@keyframes agRise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}',
    '#accessGate *{box-sizing:border-box}',
    '#accessGate .ag-bg{display:none}',
    '#accessGate .ag-phone{position:relative;width:100%;height:100%;background:#000;overflow:hidden}',
    '@media (min-width:700px) and (max-width:899px){#accessGate .ag-bg{display:block;position:absolute;inset:0;width:100%;height:100%}#accessGate .ag-phone{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:430px;height:min(860px,94vh);border-radius:52px;border:3px solid #4a4a4f;box-shadow:0 0 0 2px #1c1c1e,0 30px 80px rgba(0,0,0,.75),0 0 60px rgba(255,255,255,.05)}}',
    '#accessGate .ag-art{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;background:#050505 center top/cover no-repeat}#accessGate .ag-doodle{display:none}',
    '#accessGate .ag-scr{position:absolute;inset:0;display:flex;flex-direction:column;padding:max(18px,env(safe-area-inset-top)) 26px max(22px,env(safe-area-inset-bottom));overflow-y:auto;-webkit-overflow-scrolling:touch}',
    '#accessGate .ag-scr>*{flex:none}',
    '#accessGate .ag-back{width:48px;height:48px;border-radius:50%;border:1.5px solid #3a3a3d;background:#111;color:#f2f2f4;display:flex;align-items:center;justify-content:center;cursor:pointer;margin:8px 0 0;padding:0}',
    '#accessGate .ag-back svg{width:24px;height:24px}',
    '#accessGate .ag-doodle{position:absolute;right:14px;top:70px;width:110px;height:84px;color:#fff;opacity:.3;pointer-events:none}',
    '#accessGate h1{font-size:34px;font-weight:800;letter-spacing:-.7px;margin:0;line-height:1.1}',
    '#accessGate h1 i{font-style:normal;color:#8e8e93}',
    '#accessGate .ag-sub{color:#a1a1a6;font-size:16px;line-height:1.4;margin:10px 0 0}',
    '#accessGate .ag-hero{text-align:center;margin-top:max(44px,9vh)}',
    '#accessGate .ag-logo{position:relative;width:112px;height:112px;margin:0 auto 26px}',
    '#accessGate .ag-logo img{width:112px;height:112px;border-radius:30px;display:block;position:relative;box-shadow:0 0 60px rgba(255,255,255,.16),0 0 0 7px rgba(255,255,255,.05)}',
    '#accessGate .ag-logo:before,#accessGate .ag-logo:after{content:"";position:absolute;border-radius:50%;border:1px solid rgba(255,255,255,.07);left:50%;top:50%;transform:translate(-50%,-50%)}',
    '#accessGate .ag-logo:before{width:200px;height:200px}#accessGate .ag-logo:after{width:250px;height:250px;border-color:rgba(255,255,255,.045)}',
    '#accessGate .ag-tag{display:flex;align-items:center;justify-content:center;gap:12px;color:#a1a1a6;font-size:16px;margin-top:12px}',
    '#accessGate .ag-cr{display:inline-flex;align-items:center;gap:8px;font-size:14px;color:#8e8e93;font-weight:500;margin-top:14px}',
    '#accessGate .ag-cr svg{width:17px;height:17px}',
    '#accessGate .ag-low{margin-top:auto;padding-top:22px}',
    '#accessGate .ag-info{display:flex;align-items:center;justify-content:center;gap:8px;width:max-content;max-width:100%;margin:0 auto 18px;padding:8px 15px;border:1px solid #2a2a2e;border-radius:999px;background:#0f0f11;font-size:13.5px;line-height:1.2;color:#c7c7cc}',
    '#accessGate .ag-info svg{width:15px;height:15px;flex:none;color:#e5e5ea}',
    '#accessGate .ag-btn{width:100%;height:48px;border-radius:24px;display:flex;align-items:center;justify-content:center;gap:11px;font:inherit;font-size:16px;font-weight:600;cursor:pointer;border:none}',
    '#accessGate .ag-btn svg{width:20px;height:20px}',
    '#accessGate .ag-btn.w{background:linear-gradient(180deg,#f4f4f6,#d4d4d9);color:#000;box-shadow:0 10px 30px rgba(255,255,255,.14)}',
    '#accessGate .ag-btn.o{border:1.5px solid #3a3a3d;background:#0d0d0e;color:#f2f2f4;height:44px;font-size:15px;font-weight:600;margin-top:10px}',
    '#accessGate .ag-btn:disabled{opacity:.55}',
    '#accessGate .ag-cap{text-align:center;font-size:14.5px;color:#8e8e93;margin-top:16px;line-height:1.5}',
    '#accessGate .ag-cap u,#accessGate .ag-cap button{text-decoration:none;color:#fff;font-weight:600;background:none;border:none;font:inherit;font-weight:600;padding:0;cursor:pointer}',
    '#accessGate .ag-cap svg{width:15px;height:15px;vertical-align:-2px;margin-right:4px}',
    '#accessGate .ag-seg{display:flex;height:46px;border-radius:23px;background:#141416;border:1px solid #26262a;padding:4px;gap:4px;margin:20px 0 14px}',
    '#accessGate .ag-seg button{flex:1;border:none;border-radius:19px;background:transparent;color:#a1a1a6;font:inherit;font-size:15px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:7px;cursor:pointer}',
    '#accessGate .ag-seg button svg{width:17px;height:17px}',
    '#accessGate .ag-seg button.on{background:#e8e8ec;color:#000}',
    '#accessGate .ag-f{display:flex;align-items:center;gap:14px;min-height:66px;border-radius:20px;background:#141416;border:1px solid #26262a;padding:8px 16px;margin-bottom:12px}',
    '#accessGate .ag-f:focus-within{border-color:#4a4a4f}#accessGate .ag-f.bad{border-color:#ff453a}',
    '#accessGate .ag-f>svg{width:26px;height:26px;flex:none;color:#e5e5ea}',
    '#accessGate .ag-fi{flex:1;min-width:0}',
    '#accessGate .ag-fi small{display:block;font-size:12.5px;color:#8e8e93;margin-bottom:2px}',
    '#accessGate .ag-fi input,#accessGate .ag-fi textarea{display:block;width:100%;background:transparent;border:none;outline:none;color:#f2f2f4;font:inherit;font-size:16.5px;font-weight:500;padding:0;margin:0}',
    '#accessGate .ag-fi input::placeholder,#accessGate .ag-fi textarea::placeholder{color:#636366;font-weight:400}',
    '#accessGate .ag-fi textarea{height:42px;resize:none;line-height:1.35}',
    '#accessGate .ag-pre{font-weight:600;color:#a1a1a6;margin-right:6px}',
    '#accessGate .ag-fi .ag-r{display:flex;align-items:center}',
    '#accessGate .ag-eye{background:none;border:none;color:#a1a1a6;padding:4px;cursor:pointer;display:flex;flex:none}',
    '#accessGate .ag-eye svg{width:24px;height:24px}',
    '#accessGate .ag-lbl{display:flex;align-items:center;gap:10px;font-size:14px;color:#a1a1a6;margin:8px 0 8px 2px}',
    '#accessGate .ag-lbl svg{width:20px;height:20px}',
    '#accessGate .ag-err{color:#ff453a;font-size:14px;line-height:1.4;margin:2px 2px 12px;display:none}',
    '#accessGate .ag-ok{color:#30d158;font-size:14px;line-height:1.4;margin:2px 2px 12px;display:none}',
    '#accessGate .ag-link{background:none;border:none;color:#e5e5ea;font:inherit;font-size:16px;font-weight:600;padding:10px 2px;cursor:pointer;display:inline-flex;align-items:center;gap:8px}',
    '#accessGate .ag-box{background:#121214;border:1px solid #26262a;border-radius:18px;padding:14px 18px;margin:22px 0 0;font-size:15.5px;line-height:1.5;color:#d1d1d6}',
    '#accessGate .ag-box b{color:#fff;display:block}#accessGate .ag-box small{display:block;color:#8e8e93;font-size:13.5px;margin-top:2px}',
    '#accessGate .ag-spin{width:26px;height:26px;border:3px solid #2c2c2f;border-top-color:#e5e5ea;border-radius:50%;animation:agspin .8s linear infinite;margin:26px auto 0}',
    '@keyframes agspin{to{transform:rotate(360deg)}}',
    '#accessGate{color-scheme:dark}',
    '#accessGate input:-webkit-autofill,#accessGate input:-webkit-autofill:hover,#accessGate input:-webkit-autofill:focus,#accessGate input:-webkit-autofill:active{-webkit-text-fill-color:#f2f2f4!important;caret-color:#f2f2f4;-webkit-box-shadow:0 0 0 1000px #141416 inset!important;box-shadow:0 0 0 1000px #141416 inset!important;background-color:#141416!important;transition:background-color 99999s ease-out 0s}',
    '#accessGate input:autofill{-webkit-text-fill-color:#f2f2f4!important;box-shadow:0 0 0 1000px #141416 inset!important;background-color:#141416!important}',
    '#accessGate .ag-in{display:flex;flex-direction:column;flex:1 0 auto}',
    '#accessGate .ag-brand,#accessGate .ag-dh{display:none}',
    '@media (min-width:900px){#accessGate .ag-bg{display:block}#accessGate .ag-phone{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);display:flex;width:min(1020px,94vw);height:min(700px,94vh);border-radius:30px;border:1px solid #2c2c30;background:#0b0b0c;box-shadow:0 30px 90px rgba(0,0,0,.7),0 0 70px rgba(255,255,255,.04)}',
    '#accessGate .ag-art{right:auto;width:44%;background-position:center center;border-right:1px solid #222226}#accessGate .ag-brand,#accessGate .ag-scr{z-index:1}',
    '#accessGate .ag-brand{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;position:relative;flex:0 0 44%;padding:36px;background:none}',
    '#accessGate .ag-brand .ag-logo{margin-bottom:30px}#accessGate .ag-brand h1{font-size:38px}#accessGate .ag-brand .ag-info{position:absolute;bottom:30px;left:50%;transform:translateX(-50%);margin:0}',
    '#accessGate .ag-scr{position:relative;flex:1;inset:auto;padding:32px 48px;min-width:0}',
    '#accessGate .ag-in{flex:0 0 auto;margin:auto 0;width:100%;max-width:400px;align-self:center}',
    '#accessGate .ag-hero{margin-top:0}#accessGate .ag-hero>*:not(.ag-spin){display:none}',
    '#accessGate .ag-dh{display:block;margin-bottom:26px}#accessGate .ag-dh h1{font-size:32px}',
    '#accessGate .ag-low{margin-top:18px!important;padding-top:0!important}#accessGate .ag-scr .ag-info{display:none}',
    '#accessGate .ag-back{margin-top:0;margin-bottom:18px}#accessGate .ag-btn.w:hover{filter:brightness(1.06)}#accessGate .ag-btn,#accessGate .ag-back,#accessGate .ag-seg button{transition:filter .15s}}',
    '@media (min-width:900px) and (max-height:620px){#accessGate .ag-brand .ag-info{display:none}}',
    '@media (max-height:700px){#accessGate .ag-hero{margin-top:22px}#accessGate .ag-logo{width:88px;height:88px;margin-bottom:18px}#accessGate .ag-logo img{width:88px;height:88px;border-radius:24px}#accessGate .ag-logo:before{width:150px;height:150px}#accessGate .ag-logo:after{width:190px;height:190px}#accessGate .ag-info{display:none}}'
  ].join('');
  const PAGE_ART = '<svg class="ag-bg" viewBox="0 0 1672 941" preserveAspectRatio="xMidYMid slice"><defs><radialGradient id="agg1" cx=".12" cy=".05" r=".7"><stop offset="0" stop-color="#2a2a2d"/><stop offset="1" stop-color="#0a0a0b" stop-opacity="0"/></radialGradient><radialGradient id="agg2" cx=".92" cy=".95" r=".6"><stop offset="0" stop-color="#232326"/><stop offset="1" stop-color="#0a0a0b" stop-opacity="0"/></radialGradient><linearGradient id="agsh" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#202023"/><stop offset="1" stop-color="#0f0f10"/></linearGradient><pattern id="agdots" width="26" height="26" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="#fff" fill-opacity=".10"/></pattern><pattern id="agrul" width="40" height="34" patternUnits="userSpaceOnUse"><path d="M0 33H40" stroke="#fff" stroke-opacity=".07" stroke-width="1.2"/></pattern>' + SYMS + '</defs><rect width="1672" height="941" fill="#0a0a0b"/><rect width="1672" height="941" fill="url(#agg1)"/><rect width="1672" height="941" fill="url(#agg2)"/><rect width="1672" height="941" fill="url(#agdots)" opacity=".7"/><path d="M-40 330 C60 250 150 120 330 40 C380 22 410 4 430 -20 L-40 -20Z" fill="url(#agsh)" stroke="#2c2c30" stroke-width="1.5"/><path d="M1672 520 C1560 600 1500 720 1380 800 L1672 960Z" fill="url(#agsh)" stroke="#2c2c30" stroke-width="1.5"/><path d="M0 860 C140 800 220 880 330 840 L420 960 L0 960Z" fill="#131315" stroke="#26262a"/><rect x="1480" y="20" width="190" height="260" fill="url(#agrul)"/><rect x="20" y="640" width="150" height="200" fill="url(#agrul)" opacity=".8"/><path d="M0 560 C220 500 330 640 560 590 S900 470 1120 560 S1500 640 1672 540" fill="none" stroke="#fff" stroke-opacity=".05" stroke-width="2"/><g color="#fff" opacity=".22"><use href="#ag-spark" x="40" y="210" width="34" height="34"/><use href="#ag-spark" x="1590" y="150" width="44" height="44"/><use href="#ag-spark" x="1575" y="470" width="36" height="36"/><use href="#ag-spark" x="1595" y="670" width="40" height="40"/><use href="#ag-spark" x="590" y="60" width="26" height="26"/></g><g color="#fff" opacity=".28"><use href="#ag-pencil" x="8" y="640" width="110" height="110" transform="rotate(-8 60 700)"/><use href="#ag-books" x="-24" y="770" width="190" height="126"/><use href="#ag-cup" x="1560" y="860" width="70" height="70"/></g></svg>';
  // update 116: the three login backgrounds from the approved design (welcome / log in / request access), as small embedded pictures
  const GATE_BG = { 1: 'data:image/webp;base64,UklGRjpIAABXRUJQVlA4IC5IAACwoQKdASo8A+UGPhkMhUIhBBsLCAQAYS0t3/59p0KrASrZ9O8sRdH+37q0P7dKw3xH/q8D636xKtlfkDI35ovwT/+enr4V/4eWP47+f/s/y0+PrRv8Z4Lfzj8n/vfU/2y/MTQd/pP+O/LuT59GH/r0KH+74Fv+89Sn9tgHfQFnD8f+I2Hbm18wu8oP9V/OJ2sGT1AL+17/ga51QVBkY+PxeGz1eLxqRODuZLbSxCsy7IFf890p/rownfzmb3u18lu8irl73qJhyMbX2lNi7OLZbnIcGE+V91tb6L3/UY0CAUUFQecGGKb40EUD1TD3IP3ImoVQdBIeKl9wl/Lx6jL0EVADPRJOGLS1iQZuSwfcei+yaQjQk+23pRmrEO6nVk6o1NWggRNpea7Zy6fhifCdhz/X6VhPuMqdLA3cYJc6nKqTcy4yZHJxeJFT5P8AHBAk8VsZquhg0l6Z20VV64qYUACorJwegtTXnefPkW4l0DUUoU6IQjWvxuH2ERt8uki4S4AyoN52e1UnTQlFCDoODnaru4zH4pz7lxJXKaOTU9GeJpxX/4CJmZGkuYnFGPGsuZdlyIdqRURbbpQV9CwfjHFoykffBExariCuScOHX9sN2BahOk/XnLDnmiQKQVk/GmqSjg11HRSurjlqwIoesV4LzbEg3+J3oB+483BXdy/38oM7zlM77p1rbDQi7LmbSv+RnIiyrUcjXuD2jBmrNpyDWDWg1Oik6kWOMivE0D4yC5EDeAuLdD2AINl+IJezhvzr/OyYOw1jByT0zAJa4aBDrMt75Nt+wAZEcUG4tEtk6JjCRuYmxdNEcGtouwE11tLs5mBLxfCZvPwgQm++pYDnWoXiM9MUCWuk1b1mSQUpx/9i0yYBqSTPUEMWmdcy07JQ6d/w0sYGgRe3wDVmgjb9Mvl+JcOKhlrv+0GCn62/xxYKUjKzHU0Ty8t4oYanHvLOWZYC/BQp8k+xLF295ekr1OmoiSrwQQm8H6jzjGAWjXeIpaZw/uiPfwJIs96YJDhgqXZxEV6WZNbLuFQ+3+C92GWqGpob/sYO+z3HviX87Ey5DVnFX7SuV2NMJwDElGpNFb2BlfPdJgwf428Sx9NPSZeg+9A4IDWJUzkOC2fXsfsGSHsSqwTKr6S4qo9uCMBZRtCL6zzdTUx8EI4e+GAzmokrX7X2lHpZnE8zMppPQy5JLUoLV2LaMWDWr0F8FZj3+6YnqOdTdUrQtfaXl0IrBKf/+TZtMr+hHl//7049tMmbQjie8YjAWo3NpMBLohpdyfFMCFVma4Mr6iGFM0EMpLlYtrbDj8CtGeTUHt9A4viMaIzR+7fzYU37YMOw85rj3kluXv+1Ot1V30qh2mfUJbl1fcJVhorWKZbZA0o1OoVOVvE/sQIy8MS81su2/bGXSvF8Uo7bqa9miND5BrVLuzLTGP2XaC9Imsv6///xee6gvNdZb0ck0rFwxHBEnv3O8MLHHOww8/rj/M1SBLuZbl3rl51Qawsis4EzG8WUvsVd/5Jh+KdNhByEi5srHyHpeqBNXE5cy7UdpMty9+5l2XOwU4VuYwUoYi2KYSOCIPi9Ep1yXz6cwkscNYOBoxgGb+EgEDAS5c6nJgTmNkxSxGW6IuOV977hJrX6vGEMz3w2YogyP/m+8Hhbkf06Yd2paZk2FHU4+5UMWEaPbdzLjE3O05VDLcuZpRk2p77QN7RIUJkuEDp/2F6SJmqxix3wEOPinOquaJq1TaS5LO9v7F2XMuy+TL4BmTsIRbGPOZNfIbed7WiDz2HsM/s9Kn9UGsNgDENP+MG3nFeqKXZcy7GXM0q7vZfHdS7RIFFXzh4YJbpdQATQXEVY/OQrCPAZ6Xvk1lc6OJuZpV3lu/ffyG5crhXWpyqHbxolAOuZblsS5x2VL6NGqQY+BakWBQX9fAI8Udt1sFzRPekgQFB14vFMENLuF/KopOhmxgfjQGYYhONoUUwGpOwXNSoehGyyi7RpOOaimBLoTlzNeN7Ro06lK7ntxlHC/f2epiLsBZx0EOy+wJdzLcudqOYFkRcIvVFNq6DWh25v3uWUNZFPa6xgm8eU3h9G2VS7L6zGNUHL63LtEkq7y8SwEyAHXml+y9LJ2cuerqDpUmeccF63OKO4TZLlzLijuEu0N27nplVLN3+MuZdlysrBaoLbXzKX4S5OB9fuZdoklXd8s7brYKduANw+Cll3slu+lUMt0JwWOKUkjgSpiCh5omqDlzsFMuKO26rPCkC+AWqQ2BxLu0VjL5BNbKCZPNQwf+uJdQlLn/Ou+obXr9zsFv3M14y4cUoJczmiMWmbQ+LpZPulDL5PEw8UhVzAIzecjIPGHTHW0HSNpE0+rVooXjv/q0VQ6ky7LmXl8pMg8DdCMV1zRkFmedceAc9iaxt4p9ZFKvAqNsQKft2HHJm0HLmXl8SZdl0BSey+OpxX2jcVn6cpdYmqKSXaI8aDEu5luXMuL1WWXGKpmpU/sj2abXgTukWwOtQ8l2iSnStqCmXZZI3buZblzNUBeze/HkIn2NzCxO9RrGjkLUk8R/MjGCl3MtzsSPTLmW5cy4pcwqn8lrNu0Lbf8hFBReG5e/fRB4Zcy8vFKLsudiA0uJq4pMLFBSiOXd5TjITl8pVZ2RuyUDkJYjLcuZeyDvqE1RyWlpkP+hqcz/S3Xi/KGW6E6Kx9Y/UjL5fDijtunXty9xBBTLpHGiLFm8Urc0uy+XYxxlzLtGZOxAbcPqojM5LudTr8Aao3NoOiPFHcKbDQBcZfVW8OMgKCjfRvEF5lp0xOouT3NswbX1Zc2pyGtU2Hj8KeJvxNrCIWf5N5e96UBlzNewDMnYIDL6qFzLy8UqwU6nJdzqdfG/tzXjLdENuHx3U17L8TlIBCM924nRdP9PZ20g/Sjtuprx1stRXqimyYpYsF0BfSvvot3Kcs5Gol1jOy5lxg2mOKPTAN8VRuXaNH0UuFiaXY3qZATd2bbFGkqhmlF2XylHoVyt6lHp9kgxoaHyDcttihu3fL4cP6RqZboi5NjJuZqc0KLw+mPW5LEdny2MviTLy9uOYcy84nvGE5fJojAWpAmCLjRX4Z1OS7nS9JZ+/gg8gO0SVIEwQ4BgB8tl4r5tiJ1lfnA8Y1Jl5eHFLaezPpZQ8j/pOGiMBacy5kS+JO80t7LUu0V+dNqLdytld5EkCG2XSd6eyW1ikFrtuZrepj5YjNUgvxOie9JAgQIECBAgQFBOiSVYecuZr2aJ7RtUmAtSC/E6J70kCA+WIy4o7bqXaI7orOV/WRSi7Lma8Zb2wmAAGAlxitUJS8tYmxUbcUexE96Scrd0BKQHx23UuFjqrwIBC0J6WI6nWpdlzR60Vqrut4RP35tDeJFlUW7Z7/I7b7ctDtGvajA+OZDb4CYpbVBxlzLctIeXhuXy+G5ai7Lgek7MF0bUJl9b2IF9hx1ALnUnYKdTsLK8hiPt/LkIZbjtmrMMqGBjVw9QymWvqojM61r1LuF/OI0jmidwRgJcxgSFLYK6jFIuBywKAr47qXmgSbWveEO4TVviTLsuZeXizE67UPcXBczNGjstbIs/9sVELl79zLtEdy325eXxK+zuE7mW5cy3LlOulCVTbRmWlIjuD+VrSA+N2sn8E5NjfqYoS84rBm80rnl6A4y8g6mtmIOsbfGqEypwqmQr755ztmYJqXcQXmS7p4pmpzSxpJl8tEl7RVMI68yZeojmniMI948so//zBh485hg9rcmRu3o2fdYDeXvgUbP5s9t3Oz3C/Zcy9M2xKeq21x/ywv+FkmT/iWJdl2RJzKysC37Kl2o+uYKE77/gfC4LFfVGbs06oOYx/WKGxtVAi3H4EgEnqTTtuE0s7Q0eVCEknH15getQXkZcbScQ6dsFhoKbAdZPZN+Dp4P6W605tsGbkJoIpbyvZToS/3BknaGapdwXQj9ICKXAupqQlByIvApBlYgIQOSPzaIfGSzNv+e+QaXli60zbpyH4pX3McOjDPh+ptBoMQkoThI3ZGpbP/orTI8a+uND8Qbx2bxLIQuHD6eJA0fRZ3AlfcITP19v+USah0OobFEUyRnduYa2aVFnhxvtAfq+gheYLXrDEGGZnX4lBBFr0DZxtBNEd0EnqU7fKYlpPWokrJ3fhIOmzkSnZ7bemiMQWZdjhJYk5q0zXjLkUeKEIwnmHFHRQTZIKkJuFerjmlGHDz15cGupGecY8lFfmzbvfud15oKj1d8Fqa2XbdcUMlpGfCdERvS5ELnQT3VPBY3vJ5q3AwrkLRJUttmeXpt3v3OwU6nWpeWelk/ty7RJKOXIdlZ7zZA+QlXtMF8xLM4CXe/fJlzNMqTbOdTrUuy+oaky838OwI5XnO+T88ugTklzK6Hn3c+WDZzLsvkzUIvtu5S7LnYLl+JO82w6JBiS/lILt2zKT93jt0iPXslpLS8vicpBl5bBc0T3iuZbl8AkVnUxpMbtJg5lsuPJ9zUKsxfEHIkEGSsHrtxzwUj8VfGgqPFWlIZCKsikgIROiMVL4gvYKlkVj0lF4RxZ5cJQZhYeil2OQEPxZDAIwpnu/6ntMW9Doc6EwA9daDHbKZs9/b0sJlsu/VS32vTcnq9EMReWe1COZFM1ONkArZSexYiPUqhD/Idt/cArtDR5KlvHNfHnm2MAz1er1er0sf+RhMYUWiz/CmerOROc/4mXZC2sACUEy3T4OYnMSk7+AIZi4WJDhYmp09E3cWWq73fAJrnxRkeaGWiReb6N27nacr86dS9P0l22oQGEbVRhOfyeXYnahJIzZy1Syb0qi3p1TeysvuU5cuXLly6BjIGN6Xp1UCiSCKnMuZzV/+XLly4XZczaTAWpBhgfxxl8ntu7t3VDqtG0mAtOlHbfp8NmUsWltnOz3EGanLlxSPJl79ruZbojAWo3sFlGEGHwI+IwcQZqcLsudgr3tzNeM0ovKlxMgQIECBAgQIECA+PTAHzD56/G+XaG7dzLcudn05DcuXK1S7RJTpihGAJ1CuXK1TXjS15lzLsuZpy4bdzNKLtEdy+ASSi7Ro9xpBIsPH4U43S52nG8QAuZ8czaS5LWxm+PqreHFHpZOwAGtPnkUZq5+jX23U6Plklc2aTBhl2XQIk0vkfHoRssq7wPdYqZRLSQID44Xl6aLqs4ECCovCbHf6JDVssWICPx3CXDioQ4YwD44R72E5FrvxtmCIwNv1KWI6ort4E8KsCyAvptJQGXMuwlkhbBzJvH8z6qHtVWUb1UemN4+1MhozJmSdfvaRPofVXfRuppV5e9uaecTr5br3gPOjMoC+nfW4dTQnmhkUvLWxZgWvy+CMBLlzL+ZWXMwKy/HdSG5+0R3UHmMDHx3DW9NFXOy7hNllP3zZe7GJeEmJaxHUmXN0Jy52HnRHjE3Mt0Rf2Zqx3M14y4yBAgKENNnM14y4xQhpdww0jS7dpvRjj65FLwJo1NBwlFLsuZdo0fTxHuZdlzvLyl5fE/XA1W7zLKLtR2k7PpxupdlzNgoTr8Aiy+L6ht4sb+MubIA/BOWLyBAgQHyxZvDcvgElRvALUg2TcS6f/b1npSWFPnTptie8TonvSKCcudgp1J3f4keHx39uXnE96I9CuHPCVB8MUVEq53L9Sd5x00TrK9OGJrmBadKWxaNJyvVFMWjhfilLERlyHbdbBbMeLEUiH1V3xzu8t4Q9ROZFzuz1bMKIsZEQ36f+ZGKNeMuMgPkQdY28gZ/jy7hE5dvDjHxw6uvR7wKQZe6aOfo7bJ8jbgflizmNdzMAdOF+0SSrvFZzMUcrDmZaYblzs9t3KAK5+5XPt9C6rYDrHJI/qdk06SnJZlJvrL6qPEky7OZQdvMjeGGg5fW5ecRpKphEkovLwRAckGotzn9CuvNMLsO+nBpVOf2AEQJrpl9+0Y9I3qgxJ+2JrZsRlxibmW5cy3LmW5cy3L5ooyhq3hyIO0OLtoJJXQiN2SL1PHQQav+aMBokhJGXjrvwxl6kntXExFS6cBybknq5gJmD9j/WBkml8v0bu2/lzG/UtH2tEYU8R7mXm+ppkL8M+3zKzcufcf+PKgoAgBngzwdZRF7qsTrUB64C+HSho76Im/fY/aS/xda7Cm2HDaNZjGABOG2RD4c7As03Lv1bEBpuV6i7ghfY2DJF2jSZzI/ilhZWVPn0awmbb9/Z3aeWzOjZChTZvv03up8YjmjmZKwZVsDtHVqEiF0GseiMu2LBq7iqkdQAbgUXiqNzXsAjxR28gJvl8UmZBh9oAM8eH7Xw5FxPQnFvo1ELoGzLmvKGMT5nFd8uTGhuHK88QPCwuDwDdb71n2Dwm0Adt3wCSVeal9Mlu8yYlWLsM5HWWfYuQI2EA7N/MqqJg76FcWM1jIWa5s+t/mhrcMcMk3vS1OP5iMkDZLYUgdm0Kny/iBHMpp4Z/A5AgqH3PfWEn3GxN7IEJ+dxJojOKmQKNhRWXL2TQglWlTaXC4T0nIX1Nb32eHqJvjtu52e27mW9xKZFUgm6+XMkMkhl/BPEy3j7+iUjJm0yN5QTySKvP2DgIXMiLMwQ1YGYeObO11HuDwy5X5vIPb//0SXNm+wAofmxje5aLN+CGRE54I17RYb5V7oOLH9JkrYMSrWHsCkXZX6wBBzcU6wwcUriBI8WpJXz7ajkAuXw3NGvIROi8LpSBX4esS8X3BDqZ3p62Ji1b8S9/4xna2GXklP7tSTnoq8QC/OL7booxqzh2J//7eSv0n9+UB+9lCgRK7IpsblIlYR+/RxjguMM/XG141rQdFt6WlvsY8VLTfpBLxHTdhHnVHtwaaF+0TIDSCEHgGUHJ0w8QRDhf2XUSSpdozJsgFeR4PtVquzVTA4bXwgntwJzk1DrQXUNYXpqwmB2K+GlA5dWQGStG0mCiQZQWHlAB57+JL5bBQmqahlGOuY8d2qpeg/Po/W0XtWudM5I1KijbyXbPNwxQWiNIZAzx6Ctj7OdQN8FT1phc35Cz/ruENGB1WSWfjZsDJGgEy+eyjku1Lnv61TjZQBdj4X7DseyG39ymEeMevQ/aRrrgp+/+AHicoU0L6/B5lDvIiCToz/AX1Sz0FFomObBMRnNxR3XDP3NpId7y7we/hDChWsUkeQhu9lOYuE4LMbji4oCBZAykRObEHyBwDqXI+aBecs1Yu5FeMuMS8O5VX9no35AYglgVHGNAAnyc0TLjVQqM0AAAP7//lpl8taJbfbavJZBK319PxDvl+CBYmYjv7GPjRQvsxfP5RayhRTr3mMZKK8gNWGy+pPQfzPYsitQ5nteEmoqlS5P40OURIT2ZRcWsnIVjHyYpEA+Qdl/WyX/l+Wxmo3xLqHS18iK6JTRf+5eI8KIcF0AsqoP3vqsmv4Vp9qA8EPK0KmSPfcmgWCP4Y8aPduGeu7kB2R/RJYZqM+KK9D77+iTPTZX/nbTwHfGsLfkTCMtUyX4oSZI699qIJLjsX6xgHgya54XAPUG/BzeCLuH0gVG6WBmcP+jxVKOdvQ6E+9lCGOEN+PPt7PpDL8jtvqoaD+8OwAOeZmzWpXGJuBJy10gVTIYZbr/+ogtM/779etG255P+HDHFBg8WOiR3SnBdNG83YLvybRPLaHTJxQhJ9fQNohSrz94LIuuJ85uSfsLNnTe38QziWd/6bCN8RbicOMvFp8+b/EgFNeB47+sBlzeVgXxkrHZ/68SMGdjCE8LrQmp03ne4kiXNF98VwCzEY0HNv0CnY8clxrKIhk2heqz+PoKdD9b1w/P0ylMDWpxWRH8tAQnVhEOSdWS3cOgDyCvo7ycZMciFuyI4An+8OcupzfUtZDH7PYkOa5KRAWA2xjIS9vO5q9TDzMVpRVsZix/J3zM8a6OI/jUXgEUhND1B3tI2VntrOX/5BoWof5l8rPLBRBPK2i0JqZ3OCby7LwPre/K7au8tZfs4LaG0LAsV+WaCSkioWD3SpU8vJzhLilykiNzP6Gte8++W5AKMnOJCu2sfu1oj5Cz/7zIxchP0qTBzcZCsz4T24O0xlNlrU4mmbglb4oL9NVXWTQZtPAfkDgGl0FCX7+uCbqEVlfJXuBLkRFbaLKpsgPAvuQ2bn6QymTKAkQvkFxUrGJdFj3fd0kOAAQHA+v8m1DAJthYO/k4VYxIz9CpgB+MPJil2dpsFECIGp7+nmfEkZ9stD0b0NbXeI2DyhHqtgbE1V3AEgD1Ra0w3G0+Q2uj737Tn3B2RiivMEVsSTszie/ekdM7IMEDJPmFlsPcv0fVmi5d+beJeuBiIFYF3xBHx39cR7tAdiT2LYytSvqfZXUXzM5nuIuQKtpa2Phn4IPX0P/3yAYyn0evn6IsewVuvTY/hTVuWdFpxEdkL0QJAP1cBLFQ37e3g9iQTLccZHO306Ils7blGKrThcrmHLGsKpf1S0ujH33PkjN2CRD8ilvOUfTnDMa+8pLiEHO1tQRMJK7c2wMrSbpHLToNAZfpec+CaURY8LkehqMsJ2dqa9mZrdekfDICiQpxYwvAgc7EygYY4SGRYIhN3mNoLoZ44HZZXwFndja5u7oieIY4ihA2A8TFHyYlhNoL42g7sAbFPQc8d/gbBN/dEeqohnxH107dJumxtDBxRR56PN2qfSlZeUqHH7aLLKRLsa1nOmhTeIpdPv42YwoH7GLTHMzZ75Z8y4kKdNkmc7H/V1hS4W7iyoZRq4VJ3At7NjweyQgltl2FMYX1qys6bNqj4mxviJMKI/696u/uY1ZeFeZimvrtRXgByL6u1wZUSNAm7mSBE6W8+HTapYRbtZyinIlLXYp8EsxL1wAsnKb7+M+lGZB+2UcFyxxXIedyzmBRMgD7IfxOoLTnJs+BluR8Fwm7kWqGee4t0MCmfl/QjLrWQScPO98CG+82uJQGRE6HVccZLnovNWfzRIYXTFgTffGqx43oH64J56fdxtxjkpK49G0sJdZzqIzW9F4K9q6wr/L5UgZQ6X3uM7F+0z1CYfk+IajCA7PWYClsuLSO9opp1/oQlynoTx9Saj5EW9m7CMinB53bOAmM2yb8UFN7R4pdROQ186dlotQiZGe9t8vk5uKQbkYlco6AKU61G0BCMQYxht4s01E9R5/rkMN05GhkH70v0rIX6FZf7vO1k0z6efOedZt7HJG2s5+dqLqTZYbrTMeIXomKnf5yjuz5FcbTSDlQtlTIm7Ay2u08jTGypjMuWHLJvSwG9Btk9bCMDPxrLDi8xdUBEGLUxbdksWqZVjST1uvrSMD3/CXlc0jfg8+Esd1jN4bBTTXHjidQJ8hlF0+6q/IHgc03VOFUNnzPExlRE8gzqBHr6TsPwvUP5AJbb39S23CDwLlHXyVHfpG4naJl4wIedfOIaDNpjgUhq5qM20QwEM7cxUqVQP50j5bqGi5xctdoQnn3wn8H8OcZFJw3DlKfgpTCQu2T8f9+HXYtIWHlzvz9Y1ofL0LbVSGGQ0q0fasSyqkc75AvAqBzmS5OcDi37a/DjHdUKTXCQ+ZcITfvCWIgX86TdBl0epo6b464dCz4k6iijNutUPYP+zAOIJ2IgbsGZybJ6hY2am/aO6yddI7GzVI8hcg3ZaOkaiN5aCrdQNsX1tCes8OnacG/b6TaexsvPXaIQ2zzgoJSE8f21aTS3RbmbMFcon0eAn0EXcjvyHtWZu0cnGqM589DNNf70IEjxcgLcyNRIQ7+aYte/RXU2yTDzCAcd3p/2kQgQOqCJPDjdEum37d+pVJ37ev/XMBCXhLgMNfXH/ItOZS+kOLqzoI1km2NKuw9AQB/Ibw3rf4P1yGAGF/H1XHBMdsNt3g/nmd3injxT9fAU9JN64VsuJbhNT7JjvWcGj0pFSz1D3UFDLrX27obrFsHXIxIWeJnnyaZe8jm9yfl0QdAsY01V3KpMdlDn1i33/0+To06WNIn5XzxNkkr7HxBs8rG2v8Iou8VEzMdcnv6EEyv4/iQU9DDQV4kk1btth+aisvCfGPUJ/2gLRV0012oNzBNzL/w26sCgSGE/qs5ttiiKJbyBXaoZ4776FEUexsbWGB0LhmrtnWDaRiXEDN4Q6htrpFJjtLL9EzRK4rMFfCtI+C/isHIIzLc1Ky+oPTpmD6+l/w/j3HWl7ZW77QUw+1WhqwkbyL7qdQWikyFzzURb5v1vF2LRLX4Z/9o0GAUdj2XLkX0qpybvRNQh4C66V6F93a8U3/MQ5o7cWcnJi5N97GDDYtrPnO53G9OSapOX1KbgExKreH+8xKmm1fjSK3exsBImhKygsuu7zCNcwpEnk7TvYCoTn/W/3LkuPG93pw6RGNP9mr1VKHXvXHKzfDSLYN5hvPyIrSwKRn7tIRfMos15Yt6S2ALNukE5VoiwjsK/x2s/LfTm7HBh+QeW21CCTW5TzCXj2cki75taqGi2cGHAGnCZ0AOs2T8huzfSxJmzIZdJR15OeWWrWyYzd8vE+chkkbwRsUYhIcasw60c7vvODZ+u/uLVijHJ5HNUb3bhRgIZtk4ZV58MI3AvSG0206meAjbwT9iEQCFay4Dl5rFZqSAUDhFwe7QNhOvSbaXql2xe/J72B+qKs9hwyxnYa+5XYO6z6J0Rr9iTOcJPBiojPdP2b81yCkd5KfomJO1ahEd1geuHr+9Z3rTy30NEuqAvOmVWUEQxR83sXTnEdPKvDgT5RyW8KF/jhFNPAgPNhTbM6oLzsfspGTv3b8nTXS1pDDmJg/6wIAbpf85WS6Ch45Wg8SrJ9FTYAtHLiXpyjQzrFU2FW8aV5EEQCkGszAQsHXIbgO3i1KxfZ5QafIe13xfVBbTULcomLPgnWJNvBbCaguR600A0HUvN584LPpeZ5ZkoAEgEl2UhXA5ZU8WL/dEPvJFoSpdMe5g3qYt+Gy7ZOL2ZqQRi7+M2CuHD/wdW0UxfjL3bZ4Dxs110vTdOSd3xkmY1FoIlYZ0Uv0KA2YPYjKqCpdpZvgIbwAAkAZ4lQIZIjoJPuDiDsDQoWVYq44LEAp5t/yrV//pB4E9dSMmoI6nNgv7Y9knv3T8FBbgEZ9fEsH0DJ/K62EnmP5Lq3PR9mw8g0xaE+qMDDAEwee6tf9TxrQqw/GDP2AyMBFJ21yYnHYOuO2jF2dD9nrujkCgOh5IE0tu9NdIHjZGWy0pxPDPKEhrBAZVnecTHk/cy/AYNyOsHwTNP9noHqueHwhAvWhm1k7tFhM/2p25QPfsbaqZxu7Cj6z2dl+J/DQiHR5uVHT77a7MxHS4sCPKNyqOfr1+1y/l8GPqKlHolscdEDCre5Gyx+SIoNSKz4LpAIPS7bK3nZkHr6AB3PK9/ivdSMyn2ygtyuq571u9S8ekrxuxdd/4Ig8yUZPnxsN0/auf4H0jtCn4zXNJe+FL7SD+0cO327VINkCSmnjAvTJIYafBqYiO2RpE0swa96zBS2G5amxLaBrrF5JlLxetjM7bw6Lcd1OqAJA0iF7QICA1tcfq9tuPkw4ot/giHR5VOaC5HxKJsNtYuRGLdSxtE0hOHw51bIKnop0bY5q4E1Ovr3Z8fJ7tZuHBwdCP5+F9g4wz1krVPvAFYoRihP3lbCnr5ejK4AERrEcjziga4wNSRopn1bWJXJ9rxalAgJfFKZ9B0drKVuMfNH5YmhnPHZ4kNIlAaEi3NBm+/6lZiY3x0fAIGWYBNeLtSoUrTXpTErEm8Sm+sv6mo/jfLT6XOYe1OWguJEbbPcB8LmLOcsSJYhOzN75lCBrL1pcuy2tZnHjnByNYlytJtvgfiichdyJJui1a+OCJ2j5VFo9CRJ3k7F8+dyC+A5qUQJ6uuU67a3IAVkGzbig/AE2gAxWZxRgzBru+2F1aitm9Rd3gUh1cAABlJJwpOpMaGABK5FRor7sViHqeZfj5zI6hoUd8UFbGBWEMUTXGFJBHDrcON4OFbhw8fqJVtHrliUXev4NXvHmbW5Locr51KMzWA0+iPAbyjaYimMu1W+Amlxadx6W084zAT9gGD/qK76CwDvVxMHfhlECLk0+ZYu0DpuqibFLMhxzDpzlav+CMe+bKKUN5z3mi0bBTUx+yYJ7dRbD3o18BPSe/RYh02FJXiBQPBPGZq5wA5xGv0JUljRHirInUAiN08kHJHgFHmoVg1H8hsveYs2y/L0IYB0JvDcvvVnEp2Yd5AjUfoQZ8b3Dxd1WhWMFON59eheyLB+cV3nosG26NT9y4bxK6VthpKtyaulFpYS9Oc8YYi6I/jn24I+VTse7eDZH37qgnyW4fnHHnD9jZZSyuMBgnLDPWaCGbXuXBUHu0nMkmKLcHp5tjGWndYafDX9PNribgi7otmMCU4lv2JE1D3Xay6UowHSWHwkr5E1fxFMYsjGat7CeRi7ga5qDHIsyM6P3OkTO2j1HYTOeOoBQ/JCT5vhyOIsPeBJ+0MhQtQV2P0o0kY5vG8iJPqpnFrIOQnvitns75lOfHUtrmJwm1veCn0buFlO7NcrKU7xg6sSyLcXTB2Re9WOHv7A1K59PGeiQiJhcmgZ5cjTEA02T5cPyoJFaNadGEkEMl2lO+vWdnR7tjipZQYJPOip02sKSIwDMiUPFLiHSn46At5trvBT/QFG+m80lFS9GhuutYzAsfIuzM6jcyOarH25aaKqztgI5XwxxmmcONKQJBCzXQviajNi1SWNSz9XJB9npgDa63ZWA1WB2JviEZ2dzHPBamxAxvNuiXcONPIUS3Z2I64EYjH0HDF9xJpsRkqQAcy6BFIv339aMWCer9LnkHwKutIP1mHqSNKhPOP9D0PIFfURG1dFrCc+AooSKRxsP3oUa5ANbJDbpZ+nWyFHuWCxIRFyv9YVQM6cmoBKMfDvn1JRtbnLKNxgSH/Ehr9JQ3qJan03DUAzt7vnuS8kyTnUiHRIjIxu1fvCAFVE5CMOwUD0CeWp1xgyyziTon52qW7WRMKue7SvKiY1BFTJlUFtxTYCaBJFSAi8EKYl9JpsPj6moyDXMEGSVEtKqlsTkfEg5LisCMQh0LKZxN52gYBJF7U8PXLA7ZpauAsFQFPQFXBdkGnCzgzjXwlNm8dLimh2SZH/rb22iwR0CTnSp5AOWNWroSAbwrrKNQ4kkYFYAv33yydkEFRTfS831MvZZ8jI+s6CcAAAZp2q9SsCInM4iNelIVVkOuBSASpwfpVJ1wI+xZKsccXycCNwkuq+rT9Hg9WE/mPe53Dz2b7AHLcNreLileANRbXVPQAlDkadqKL0tadma8KipvUaO7h/q0pg37CsZINNF+0TENaqbkR89qFKKKO0sadVygK/buoJEl7MAAAATUk/MzI9Z3w6SvY+ELFfmiDczo2pC7Wq9W91HXoNbjS0SdjkBRVQxrNb+rkDjNbxavKMJkF6Yf0hCyQqyNiorctBIv6tp0gE922FR+fTqeKMVEcCn/XUlCDqVPktFXwLjbKcDDkF6TxGrdJfIgVrk9BozTgAmKZ0sSU16Ic3/QTtRdjLWelHiWVl3ttbBBlWuMQLv4otAGtPx+C2lJiJcXHVKB0miF/pB5XhMFgAAmn1mTrFWoUowJTridG56gDXVETHUCdrcQ/UvDauGUHnfvoXB8Ss8tVWsqSthm1R9oUG1xf5Yo527G9pU5wjIuGega8sq1xCYTa3h8gt9W2h49lZHMdXTpLxLTIia4+fIj3kPxTH6XbFsCdSAkxClgbNc+eHQmiHqKMXVASQuS31asNE8CFTVekyZECgJm51MTbplJfm+bjw3SyJms2JUPldpNSjnPNIG1/FVhKMGljfY53gbzsKgAgPLcI+GVTgzWT2kYd3JKUkUMZVYVOLp6Vezekjw05ul0icQbbCm1tGzF2+/fLXkOeeEVCJuHAtC/sAOibACk4xGEWEltk0WsbNPjjfNVfKc+jwEwh/pAqmfe97uy+nZ/eH9WasRLkDproFAXfXopunsZoZjCBZOsFgsNUvYjZpqAnXIVH714DXxqCsmF1JL1rGBoCSf2fWFiaUItsTLm8/bMO+I5JUzMEBY33CwrnOiABQh5RAbi+5xgLF7x7Z5cOzgYxePszX7jPX6Du5xM/R1Zy/R1aMbVmgtS0citare/dHTqHu9Lh6B9ydom/Kt+bvSCANiuiWapYnxlyKI8H9Tm+ESCVQTIH3lgL80BNAG6Rut2Bltzs+X9WLv83M/CyfjqMoAo3O2pER3Ooxu9mz8r9gPfzFyppUL1FX2NVWIEYGUgef3hepJfWvsaEBKgdTlYokdctwkamgucuCHEy8RvQ/0gzU5Y1wmS7hRgk35urfIo5VYztAqTvwBgQ5efeP0qobjE55cK6ndx3+AAL2AIOXrH5zrO563RUEYzFNqgTgvROEWYB3TAB8jPBijluxCFm6emjAHycHBa7zvxdwtiDKFktK7w4w2psrWD5C0jDOGDkFm7ZxShixGvudmPsIyDAmC1gD2XqtYd6gK7wAGtbh650QWnOTd7dezoDunDR43Y4ODhd4rV2wNTuL7vaKYQQkwLl9cjMvUN3eBUnQUyF+ozpLzs8UuyEME1aOh4gmEuSfo+/FeOQQMV7F2NE91pBlGarGo5qToAAAAAB1ehYBH7Jx6iSRP19Jl/5v+WjIoeUhADp6sAAC8xuvb8Xj2l/NWN/seyzx0KfEXzt5Uwot6AWECkToQUIoc+8VYS9el7Dji9n5fmu3bf3ft5MOjvenalFJCmTWUm5+4Z4pwHppXPgdrPaDFvmEsgdgZQhLWSrm/JpbozW++JdXHnc13bJxnZXRKgrNBqiI+fVIkhKnW+PT+28xIPazAB5gfiyhSBJEO8Ae6CzDc5CgOFUAR61gLUdJusYdm9hyexwvJwSq2HxQC5chPsv4evh44lkNXagqzyFcLqHxQrbX78eKthtz5Tbc9tGoVoJ1ZpXWz1zcfdEQjkvGmYn2V1t954RuoEYREFmuoAPUDdSwWKo+ItAAAOwGee8ww/xGMH2hMr3PpP1dW+Bp301qhmxZRegJc3C0dOldiaaBZk/wqnjY5NZQWKJkTIoSRQ4PZFsEiRe0sekSy48DFv2MXjHZ8mAbyxeJdJLSb+/DdWURsSQQ0pMiS5LXxEESfiwQdbYtC+2suAZrXZgPGxivhFQKWWexuCF2o+26qdZAPEinLZP2YEk0mwjpdMxmtYBfKKKxTfdcuryHAjEW2kh1NErTAofPmjen+PoKrPyQCD0Cpd9592HlNB4270MaoqdMx6c3EYgW3bBWh+QzXh6MR+Wig8PNXTdu7MQTOF8HBhe1oTue3+ZVs4DR3WQP9EcM8FyzI6NeBEoBjkS4MgTYqv72CKg/aTeFHO+wnoP4M9tUvJ8i5hrNdJ/vVdBsg7Rwp1ZJXLwmAQ1pVOUiAwM3zbxvkZ536HDdrjSqUN7E0AlZPmS91DDAHUmFG72JIUK3XEeiXJCjSSbiLpaENhtl+OOhIiALjdyVWm2KOIWKQTyG0XE3YEgXiipFsv/hBr8HDHNfRStlJKWbp5lo8G8Bh/oVC12bCVMzEatn4p0E+6e0EPeuYiueWQ9zgiZEWDw+vGZafolrS8TtY+PFDa6cWcfB8+CdMSBX4N7i547YvWyRtXpusNAkVJD2tL/Yp5KevuaFaf2s8tIyN2YFFUq2f/jT6QWPoPsU4CagNMVP4WOg9s6U7EDtQPJYunsaaLJXNDh92bPvIW1U2WUVIc9nwfibslj+avPn37EX/wUaP93NODkWehMLDtg9kMh3seUmaivPaxh0I49LE78dnOeeeKWdLJBkYkhYqyzdFwWK4MakDMNtQi9PlVxJe6hTR1amm1J9g5jOMdHaxXdwJJsgpRc4cuPWnXxjRNK3Vi/pD/jLIWBlYTUUy25Q2P5tHAO4RN46W1P8j3V86qoXe7uPLAfBUnxbr8RSHZZFlfXCnlcy8ZafoqlIKaaFS5LF1I7Ry3W3bCSD8WLrzq69Xn0Q/eORos2Zmu+OSyGHma7DlkzE2E1effWZ2NqpGeVK3E08st6mVu+YnxmcVmo61WbFxxf5vl9b7O09EGN+6jvJKgevK/Pc0Od2BjFCk/8nV3YOw6oGRr2jIQeD7HdBqeRSXm+wxd+L7H4ptNTJPvfEPDqybZPJZe/r2Ezz/VBdpZkCiegxO6FcM95T76UbOPSKV3GgMrQHo7cYaVlQWz6KDUfuG9zwoH2cT1mzGLFtNuVwr3laZYsEE+ZY3+0R3L2C8Ovf34ntST4F4ApjnMYMQ49Nr3jNtyvgRifjQoON8qCnHVCMLN0o8GI9YBY+GkB/K/Po0R6teO8DVRgwYm2Nhj94XVc21b8om1fEn53NjpfaAIxxHHcqPDATBiqFdb8TX2XEm9TKOfu3hnwerr3giRYdVRQDNY9jjBkLvJGbkYNRZ+hibvqABOIwrkSHa/3+yF3PHIVhWtfwwUvLIjJsS7lfW5GKUCEUTROv607IjvuL3RQCveabrYOGVBoEm6NE8HypzjQVoIUZl9JoC7h9w3XDyxxA7qcgpRUF8bimiw/u1bbG4J7HPQirt9f9QTxj2PSV8NpJ1jjmT6LlUScOX08sV4X7SAyk4i+1X8eB7K9MFkEHJOYnScTsPySJ13xWTVVoCOewNLr7Jiocb80ZUP8zvthbopxh8U1qqfpdEhvjW5Vt4GJRIVCUM1xxn8ozi/aGOs0dyIO970kORwJkzXyXwcY873welrGAu2l2IQAoeXxNI+sAzwkxZpMsLzcsMYsIR7ZUECncrfKQAGhgItEoHtzNS1N0G9FzLl45jaohzaf36EqAQ/JCXnnXzryOB8+NBWI3gnfI0IdfiO4NC4ue+qquEOCOJ9c7jvpKMWLpD1Ft59g4h6aD4Z79+G0qIsQ7T8k1UfTUHBiLVk8cmG0kIql6JApkH4oZEGncX2vcHKEKXph/lNPlHRpccKmv/yzC3rJXZlms+nsPK7Zf0c24BVfNYFHgQ5jsyLIwHFfhbNa/SRk4MGOtIzfKOEvnE5Uu7bHtLPnYYZ/fROLJIUW5TIpznVrYx/u+oDLie/BQaT4n5bAK/xLkXAG6Hks/Ami891xDzOr8eDJoPPYTlND3JbDCrnQV+p2iiVW9eynhQLaEzK+jkA2l7g21OO2rsY4BTxzemLqpXViE2c5gIxRHW4msG7PvpSx5kR5SwKyCAuOR+yK+CPhEAfuXmdQqmbEY1lY1l35IX/eqwe2CpGrYvi1sL3CwUc3Wzrch2aiuRtdlGxrmfRLR2mgJZajuy1w7qNM0hDjrBZCyYq6lplm9WiJIfJkwZUVju2zBoxjpsk1zfjc5OycGFuNTEjACGk3tWawiANreJitcRrcNBx8AClh0NrIX7Bxb46+av1tb3HxdpRd88+8De25AQ7s7/taQHMgJS15DMEaDy+wtoTCQ+/tvbz0OkTpBKdSysxURYvKrJuvET3PL+78G8um2YqhHc5SA79bo0oISG9Y9i/5uWfgFqhWmMyK0/qIhZHzsCIhdp+b9xftEzU4gBvQq0W0R3BSfpiy0exVswCtwnCqG+uteEdDtAFGioDsL+/fULRe1rSNJt1EBtjTJpgcxqTgHtRqIsR4Px0yu976sGdUVksR6Usc32Jv83SC+Ml6dFyShfngxxLJvFoA0KeU/RvE6KMAElZdMDnNNzpGMY3NCf8ZFhbOs6Qh99ov+16iuZHyQcKRWcKmu+qIcbDMngbycXVw4VRYZWIwlJk61W1DGmJDbZ5sPpQHbCypUfXtgjx6rPpz8l0HsbuYu0nEvypmoC9qevEcl/nvPoj8cG2fFJogv1msm0Ow9BtvLOt3fW83jcgvXi8CFlx0T2Zh2B8hMOGht74ANYGRnfYqT6dyy4VfE+iY8NK+tA9m4pAQMBTEzGAJpPyzTzbY6VVpy4P6goO1ALWoqzqpqag2QxCQgp5BlqyiwOyDma6k7zJrUw9evsH7JDvnyfE82yjmVJ256paplXJtu3/fm+vwI+9xsBLDEY3/NrZba73UA3jG+WkAKiQoxp9zhpocy3clqvl37BXLykLrpV6JfNPMiEgKEdWUgOItbhUA8yfAUsjVRsBMotMnZ3fNfD1R7R0eSV5S94bxDcAnGA6F2t6vhEvszvXwq6SKp/p9cdrgfULLGLZQoTezqVSnVsuH+1KHKQVwAqJWiGu+7wPLZpUroIFelB+7Jdih0sKbTM6llza8utMD2yIjNRI2uZOZXdXMDJUHCxi6uusFApiIJ7TSwPBMdVPcEbeAFxx0dAOJHMLWUAjsaClx1ZaC6jOF5eKpop845PSxsuoxktlfn0s3a3LOtz6Fs3cTjlOjbPkI1OBSuGlS4mrGorkIAAAWdOs7kIaHetrMW38fEz9lCTq/odUY7m2pI/gmoAWoZ/75pdWnJZQQMxmSYx11xGgGD0cLfzE18AjrocvuNqpOC/86fLDKRQAq/RkvXOIradEZFPcewxXz47tVKlz+eHvunPLOQEGwVqpkgN3QgsVMgKScsoUWHFuMx73SvA+Afo7EBF/VfRuOkqIlGtJWBm0+0CbzkRoojQ3wGJAD/yQE3T9UiFvon5G6d9ELUM9OirYAAei6vdAAAEO4GYLnG3xsVCqGqiyACM4In0mAAAGkqbvgS8ikbgTVGzDG+08hRDdn4vMk+3iAAABc1UD9CWDUx8LQAVMtEvbeiX+U2YAADWGNrjneCCiZgUkbgvkhRgFh6gkUAAwylwn0mG8fs2wMIngYVP/fCDswk3zRVsoPIPs+6HRPHBYjZf12Qz9fed2vZVvx4G8z2PH8BGwSqSk/wANWdUi8CnVb0kOAFVHLwQv2L69s/HZfRoq24ujDDSVfrFnJvOsgNt3P9hpvzZUGa7X12w6rwniz0eMUadz71DN75Qnprp+8sS/2eqER1ErPgXSfX7fe4DucT0xi1vHjru4rin10EHsddUJtPVxisOG406DPqBaQABnuIig5/0qRBLO4xTQAGregIdRoY9u4u0mjKtZfHL/R8vkIcbN3iqCfHNoaLT1LCpgGN1edWY0mTVpesL4o3NIh8mhWCpEes6IjT6VSD+RtRNldFu/asuubHnnmvCP+z/iCPCWJV1D7da9+AC0Slo6uAFti5JQPMUPKdjC2gpBDDevXfFRVye+DEsJ7FvAvcvhT+auSm6nQVmcAQb9sqEx0Ozdwca43QbzbjAz3R3YoAEm1fe5n9Z/WoD0RTN0SyVF9GLYYvrAKG7kh82kj7PY8htX6CECM2+F35bL8QqVcauvE/gWdD+LLtXwZWbzcDMMH+dJGf8bkhn29bce4ThoWXyCmvUWpyOj5drQbAPS0ihigTGMilOWbHW7HUqOkU8ZLj91QLS/+Jx9xi8snrdFPjqvyfblCixnUuR1cAOKBracNgNPSTDL2YOANEmqc1uG0Uj7Kp5g/uPohPmlMAA5JQxYI3C0wDqCBfIFEmPiP4XBlkhn7w4+UiPPM2Numg3xDj4HMgDOGhoRKePfyBFaTFT1NPMqQ9gGAQFAcdeO5/2NioFvpyOHcMukqXNdqnmR2C7KwWSteZ5YsUDTgAEGIAdgGJAMD8YEFN2nJkLAQy0T/z2t3X6kYDd4WMCDb1tQdQhUd/pplnb3ht2cEyZwzjsYcw1gHj3aeDYUldBFIftlLzsuMypeyHQLSlxo4rg+iUgeIqsSNkxUNt6ytDr3kLyB5AJspcQ/ftygZXTA+cmhr/SrKK8b+RQHbsJApCNKjicr9FpHCxZGtMLltxN70dfTcc8+QnG9+FBt7KtqDNp41qeAP9EZbCFG/jHaE13gTYDjhEu1Y4iHoyG7cUc7g5qnFs5lXnYAjIAICUmXQzND00rvyB0D5nQar4shcNJiAGHyUem7X4NVn6dZ+p2FogBSzgVpPm6mx5kxqbN5N1ErEsdNx3SwCCc49DXx8Q0WLuAUxgRQauyyLvG54CR+w6xkHf7d4/vn+7zxGutFOhe8JxhSkXRu7sLUPKp4GDvYAEi66BVrux7S/peecYJq3CF/JyOKHgE8yLpk+W6MwBwuvfzTjshKedJ3j8WQIjUty0asjUe+NhgWaNoRMsFacfpN4wl0uOlQu+d1rJqlfGOs5jiC1YPPSrdWPhoxkKjth0CB5r81dhs+zUog0Y8mdloaV73kxlQ5MBn2v5c1upMZInxp8XhI7lHgUpN6GqZn/NkrBvxEV2mrGL0XJ2z92HcFMtvlgKEOzGSdaEV+qfDm3K1vQbrutVkn3q2eoiyipty7M5KKPunzX9AWrTxOKH4zKMoVqzh+SAjZ0Fp6lP835E/hIFszzL+Jf8XqNocUK6LwzAFi9/dx5Ho1bA6HtFWvAryKCO5QK6A/gEdNQxcne4WP5i+u8Jj2tqswEyNvzJ1IFGe/eIp1CZCPJtlZhZeXRVWWvSAffl0/LgVLrCqxI6amLCrVsq0kuceurdTUMqvfYQzV0MGX3SKmb84eodlBqyKKXq4B8UkUwbnofT/FR54x1YKwPpkgV2QUMf80Fa4lN2tZCMjgK+8509wYztpTkcJ/ly2Aw7HcSbQz0LhwIQikR0NB/dySdhYvTd/hXB/S1VOwR0Aaksh8i40QnlTSv2gzWoC82qjm/8fB3mg7Ug7rvw7Lszf62ZEy6UTstnTBVwDKSY3Cb6IbObMtUoSDx7yQa/15e96NvWEwkByjHuVZfZrFfFTijAf/Rpcqbe+HDB4Ui7LBbanWWqnPy4KsoYTy3RGUrPw8QsVBRZqPd13rrtGpjTEenQ8gzuEnzSw9l3x1vcQ50raE0JVZXCcT5F4YxoLec2mKHd/2aSGq6+Ds3+Qr/jXnnTUo0AtPgLjbCaGEQYm35+nzGZ0MwKZ0HNNAJWmmmmQ3pateAU4zN5+cgTWsuCPIJjoLPTEZivVGEN+uPX95WClhZnzE+gWZQoDnARD3HXReHbIWocxKBJjrbt5WVD7hPoBF4P5eepA/jyFPqBu7gBNnfVoOq2BveJePwlQ0I5gsi6cSXOcQPfXafcMf4cIycEExw7bfLeZdvzAHLVtv0Pf0DITAsETmhb7fr57XWbS6JfF+m06qjJrNgasKHZtV6U6ZoDjpteCgejuX/rddvMRVu4i3Qb5iKhMx1gmhAniPbn+bNwwvXn2KPkLS5OYVZTdwS+qrIHv/6dERrpHSLDzzBWmh5c34b6aOwDhY5P34TeI0oalaYmu1sag4jMm1+jab89CmTxeYfJLredpre7V6XFt0dolnzmUGaijID/OPzz1K6+UDYaA1B7bDZSstBXEoiEFFJtiu2W0nNktN3292tYgDs5a54T0uwLK+7oOO9kS4XYdRe5ahD6RcTQC8Z8+PC1cvXOsV+WHkKIa5+XUPRjzmInbdfUDxU0XhNVUXRAOL+0OUcbTJV0kq1HvO8dZ4iskUUJoDQmIHl1iKAu4G77MMq6KCVNhm/qZEvGl9PhgN991eRwWqCTdUd7vPvEetsoXQzpVSL2KBSnJwrfqtIT9L7I3ruGjvBcKWWMRuzsusmFXmevprUDhID44BFO28FWoSRlGcUYD026WZrnt99AI4yrF6PUQ0MygoGUbJZhi0fyvBx0ngUuAM9yU141ElwaVJHc3VbORocVCJ1eX+N7eDDou4/bF6M5622oA9Ab2WBImlARY/QOX1bKoIJO0A30KexZpB4HcvOLUA6VO9/kolP8SbHG7gWOsdzPElkfNhy8pq30aSIWtrmBbccV+UQFq4SOULtOkHAoSCqKoxMRQmEdj+ZR+yGtl+SapNjClrupAFdtaJNFR8Z/Cy/YYlhY04kUFg90nvgq878PBSanyJsZJesnpt/aYRwwzKUi1yJvpylts6v1Lt4vYz7BpFvq2ZRwV8jesIrB7oTara7N2WBKcpgp9XXzgP5YkmSCMipEt2QzU2rp694cWfXXCiDWtis5nHNy4jnCoVzOyHiseN1/d1NB99TMh3MROAoD/Wsw4cIMvuQyBPlo1A+f9chG5hZQRY3ZjaD6xDAm0TNgT7KQOVrTO+iGoDuDNrwAV0DxJmXckVG1yE3+xhDda/WOTDebUxI2eFhvnyw5X42nwZVSDRkBIFiozHC77sjYWizQgg1SPhrq0kkl7CjT7NUGETYS3o26K3z23O+ohS/1i9tTLVW6oHBhjS9eAObEi/vjDVbwcd11zvXT5TMQ7/5y8+gFOaa0B4RkhaP51UB6gOraKL98+QBJzK7pd42aVrt0zajdbQX2VdAHLdWSFtcUp4abOwk8/pV53JVUy7AGlG1clEFwkASm65tpJJxnJ0ks/g+dtIAoTp4TTk5bfaoFEYdPdczk372FYQYAJfiwn50a1/zJ3ta04orb7pYnXsaORR4hAwMxo9YhodWkz/q6FUv8u09R2mR7L+W8dY9FS3otG5GqySQ+imuyKwW92lXD5Hv9I9oCJlfEk47kqiGkgG/7T+Hc/M9T5pm69hOfwbqIW+VJK0BmS8PM7y8ii1ex71BfF7EvykeB0birTSBAlxnKme+W+hYT+rm7mgvRbAi9u5TSTPFkXNoIwJYZ7NO1vjOCiwtnnbMZJ3p3voTfwAhIf4yr9mlvmoleXPvh6xtqQWsKFGPWLhXXukF2lpUV+b6iTVambwr0id4cvAHDhryfAnWAa9+BiimdN+u91aPLU/145w+rDBvqZD6b0olWhYw2mBl/aeP+6Hwdrrjj+g8YqYtHfNtf4HsZc379E2JRnzOdoW5MQ9GGkeT0ZMCZ3Qu4y9gk5N1qabfDzRjagT2U7Zr4Cp/QtlC6BIiwT7TcXNsunTYfDexrW4ixSneC3/ifKToZ614EA7sb9H+/tz+kGsvk1huolKM9yrg89JG1O/m3mkKLMzGxDTgKNvEXHhmknCPaP9a0qCmS9qDDPjcRiihbohQ9gIfCXmWtvh30wkL+RuojUeStewcRYFz8Uy5yLJkt6B1udHi/kJdjxIaYiU+pbedxjEJlAsSEX5riiqLaUTd1QjFebA5Tjyr1HUpN9O/DyTK1N278l1slqXcdb1qotV87kHtxGBafCO9na9lxmNT9bwlnCA7U/F7iMZv7HwH1k/IVrSN7goVIhwR/vnb7L2GokwVNKd/BKY4lFkK2/F4U+HQaHWUMdrKJcb8RmSG01dH8wSirMafaIqhcVxfmnlW1Ho4qd1QvnyLM/vL1MSAJ252gcIEcqTq8jkG8U2Jkai37Fwil24yuYQZ5bhXXDGQioZEMUFZ4bnxdzzclyTDruES/EtUXmESe8g5qbc3M/yKGcsA5B1jW4aQJjTq10vNA7BbQTz2k6bkPjhd9VlDdZl1E8JFpEqSJoM5R0RGAs21HoVopLcc1J8SjeV9BPNkiERu7i1rt2PhJSrj9IX+WYNMtpPqGhiLB3XWBPwlcpIua//CFm8E25cwA+Dhlza+8d4F2lXde5R4VH7pOT1yn6eiEu4MBiXFALC7Ds1pzRfwjfIbxRdBLFTYcWiSasR72aVtX9aPvXV/9HTc5Zwx9nOxdRVQAmxnEJWFJ3Sfw5vVgmyDl36rrEhLsOK9x2Ngi/xrFoK98m667lrD30aTZB4rabvyfgnog4+tUSIrAkAheN8zAgfL3tQ9A4+tUTt3ekf40iCB+YtryB3aJmiBer1400YnbyazuHnu6HSPH8Qbj5xhA98OJ1Vwr9OCxEb0fqH7X8uO9jsDZODR+xLRmjCnL6sc6ft3XHIvsFXniX9+1phPTdZtl37KREnqCdD9sDu8xPePtpTEqhWkxWUv0/KqPEdPSrbc1ctXei27YwaCDo/6XQiyRcBUJEVFanosLHOe/YiIXK9rT6VBG8MDmm28N5BhpKdFwLIsRLdlrkvJ6Gn9b+woWnkSZM/uol9CTf3XhjjphBQ5mAWfrDHP4Fh8+5MWx9iizFLXr/pOF8aemsinHA16lvDOw9XjaaTHAKbkH+HzzryidW5SETtGtx6aD5PAVolZvvtYzQp+j6PbpwiVY77fk3ghs8fSB5lsXBgO7tcvqTw0x0qM390D9ctlRAVvW3z1XJO0JBiAfbBf5GZOcwPMeXItLmFI4JE2OPVEhZ0ijT2fwBV7idw/pBKHmvmxvNDwwchOCcvnaKh89fVWejP+36mZyrng55QXZoatGJmLLornm4ISQ5DFAr+zEYNeJQtyShBvh1ShotDdUZg+iispWtkF22NioPWFKdmqVELCMT014+SksOZ0nVoPOA1gYtjtdM/EDLyUcZ9DkeR3fXvbbTRGidJN4KzTvT32bVEhxZi+wXkGjb1xix6JZ4HQZQ3AG+0yla10nXJTMW+RTsa8+7T0Ls8MfjSRiiaAyGURuolglukQWFDz/OvH4lz3jJjZTtf0uTBDB7o+pDhRGnypqfykA8gRoMyiCnyaFifD8hp9uIMW0YyQaJwjQs12ti1cXei5/i+tECZh/Y2WtqynrHrRG0CxYX4zP0bdZ1dNnWxTo32xSyBkT5rlA7kvY/h2GSyLrDwJWdyzYUKgIly+SGfy7iPUTdPFI14HfXt5OZp/aUMO3s/+0mJK9HubG/ZpJaqAvTaH812VNJFF/QAiyiNNbJQ7NwwtFxbkmqTewzKGG+NFzUa2APUffBT518PeAzFudXY8a2A0ZRnUeZJw0WgchKtpdfq56REXZ/nZ1IcQ4NfWv8me0jSrDfiakuHC3shXNlvz11SKDPmgWb6j8Tal7tLyogc4+mqXwGHjC+3sG00uVI+46tXZkYJAT6QXcwiYm6L/+m7m6gpdDqxzDig5XIE4gy7AAAA', 2: 'data:image/webp;base64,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', 3: 'data:image/webp;base64,UklGRigwAABXRUJQVlA4IBwwAABwFgKdASo8A+UGPhkMhEIhBBq4BABhLS3fjorIWwtAF/8Z+0caz1K8syjRyNFzlwPuOPJmRvzk/gX/+9THwj/08lfRJ8b0J93faXqHfMPwzkE5jPCXQv3acA+eq+fPFi+i12j4DxN6iD3c6wqvwGIO1Zafa6vcIVfb7s1Um7Vlu2Ez/pNGhJ8p7xEZfDvafPI5I5dyI5JT2Ay17aO+hEeIgH31cl69qGmZVRIX5TmEi9ahyzVbdwCDX8x6nz3InUSDKDLFmWvbVi9D9qGquB3dfeV+BRByUejdfLooi6MXQ2DU7LyxjPdvG8h95wUDoUqSk5sa9HGOUASNWf+yWZb0TxTVmj3KPhm2GBdXcYr5fLjfc3tCqu4wzKqSBLIe/eH51oUSQMqojZwsFMr0G0e6q+bsnJqL7soCzKum52mESF1KJUQzMM7T2e2SfMot5mVZlYN1fvrcRGNAjUd8i7rREUCEQJZOTQW4YosQzK0KtnoBoMByGY3Fh4ulWokAtojlLaMMIrsDoCKlZ1N11WNbA2H0ADWkumaUjrAPBxgV4wi2/9kKILUp0XWFGUMZlEQzWrMqoiy3egwD4API9sRz9q5ex1yEazHxDzzBkgYYQIruOIRR0invd/yDy+xFttKpYO/727YmqUi85wRyREdAPBUQ1a0NChATLLygCIhDKo/pyeFbhlZJTlbxKWAQJ/Uj1S/2x1Fjxy1XG+3H2ZHttRtIv0SdTclDxMvzhXc32CE0CGc3CHrR2leG3BKxghPw18NRIxh4oi0ZYRDHNvKvghATWYa38Tf4ARxbW34Hw47T1qjuFVhQ8pFyWpPtHZsRmAFr1UFDDZ3GeJUCyWZLOpUEwl0Inc/K1n0k62lfbSIZXzrXJzrxEbxJa/obTf5gJ1yr2wBAQfadN+CD1gHiVKqiNj6CrjjENsOAj26PWhLMEdc4sPdESJwqaIuBTyjJj7PMhkx7wrXZgbJ64sckMweh1nN6KtsfQiO/1OpGqjlYmNzUpba5Fhch89AELJiop8MHyp/sgvDT+anAX152oYDPmwLZWZlhjBgHuYM2WD6Fb2zqSaLdodI0UXTesZCiQHR3qmm8J/AWaCVuJLDVlmVURIMcdDFMLpXHS94PU/CDXnbwGYeoAgjMSwE99AqCFRYCDZt8E5JiC5xqzPqnwNtYplGCNLaNpHZtwgRPCpRLWihqq28TOV/VWr4c5a7pti4LqSGVURBnpW4whzQ34nUMyuxF0npTQfdM4aecmDjX5j5AnA4cvAqMUiGOedFiCTfVHViKSyjaCWT4XsxEXYWppK2qCF9SI33nPCLZ+PXAvtU7wY5vKXMNYweTgLYqde6RzvNF9uNlciT9Y4u6CNtP2apSs60AsC7Rs9MOQZABEzQYzNYT3ScMIZbn2ZnLKNr7kEndIqqIhmWK2JZwOwR/hEeaeD77yM43tb+cij6BcKSBimB+3fHgPcUMdn6UOeK7VrHYedLoJY1VRCPFe8gltz1SKL2ZavgzKqIYuDOQRYyVRJBLP9zLxTVjleWl0a40vCX4RWYaXbfml6gMR3SIDfsVZQ6xN3xmMVJ/gom3UjIP+XJo/p/Kf85NiGa1aKTRHKW3Aw1Z3TDDVltGG1pSTB6sDLzc/A45k4gjJH6sjTEgMsfv6A+Ijj4M51QfmU8fyVrvnB7byFyG14d002rq4iEL2ZVRDMqzuRDMqoiGZVaD5KGIhkjcOBDL5mKSu/A4Vjw/1J0V8f+1ddmKUg8YFBgCkkOO5CuHuBpUSL1mW4Z92mzH3MDDbHiiV1YWqRzFuVrRlpglrAhSUmgfr7drEmBQ3vygLj4Qy3k+BAOwQzKqIZlVLoohmVUR4e1P7rOkvGH+M9W3+GZw+Ek217XHGpxftJlGtBX6TigMRu1U2r7fdphXV7hCp9ITqSexb5qMpNZJXrGWhdg++CPs4PKcO9C5hmjhCr7fdphXV7gWI3ZIHDUDotOV3HWIyshlthC/71eMGzJs4g1ZbcIVfb7tMK6vcDDbFtaQxnvBxoBDwZM2/byG13xDMtezWra0QzX3p6ko9IgcMyqkhlufwSP5Fdrc+joT4cSMvYemzvKRbU99s7A0JS3PDbhCWNuerCc4TEqoiGZQkaoQIZQiIDKECG6SYw1JPhesy29VJIjRWK7wVO197W65+vEceUc7o94ilqIjNNDn5mKucSFNHzg1ZpGWZVSKPLkMylRDBb4aEhdQRD1cSJHPcobHUOiNmQ0yFX0+HQe7TCusE47Z/bJBjQ6L0Qw/MA4sDFfBmVXT6e11e2VWeg92mCF/Q+DMYyoiGCswhV9scRzBOmuUe4Pq3xL+l7ma+JvawFBtco9whU+4QJvhqjYZlVFqXEQzKqIZlVEQzKqI5JJ8F1EMyqiQxruDG9rq9s4se4Pq2ra0QzKqIbgzLVtiW0lyc4iGZVRDMqoiGZVRDNdwzKqIZlVEQzKqSEIC42CrwNBV3xHJI1URDNasyqiIZls93S+7P4m7lqRqoiGZVSP9cFVER0vu0wrq9whV9vdvEsS2PGSV1KkPft92mFdXuEKvt92mB6iIZlszPmX2VkTs9B7tMK6vcISxtz1kruGZVSQyrLbg+ra8p3IhmVURDMqohmVURDaMMyrPQd3YrWUZpRGqknwxvaUXvKdySGW6rwzLVsue2vgQNUfL5S2kQQLqIZlVEQzKqIZlVI1USL1uG5KEwHtxYtsqyzXw2ec60jG4w22foAqIknQNfE4eXermucDEM14MbjDNAsJSohmVUSL1mWv6H8EvDl8lw+MwRPY4Zlt7WKQ8jVRIXUQzKqIhtITqUuTsHEHGCtj2zd6ATMWnG2PeW77iGZVREMy2faaiGZbe1NXgzauvQe+qRRvVHwitezKsldwzLyEkbp7NLVHNGQsOdkRxJbHnPTAWIxdEa42x4zqdlsyiIbbkyrGpP81g8huuU9xOjKsttm8DGZSNWWZVRDMqy2ImlEsixUfMrCCRWGReSO3iV4L1mu4ZlWaCr7fdpXjobuGdXgb0559+DHrCZhmC2JRIYzMrmEKvp8Oh8lsetkJC3xZ+NrhsO9PUjW76MYakbKyc1yewzKqI8PVH8dVXwZr4pubfxrgHwbJkSX9LMqqrJKstpENj0iGVUosS2Oh66f4De7jbLsyKL+lzWa43YhmxLYsyrPQTOrNsxKXdAlTD2X7xoy1XrlHpDYLNYVXgaJn6q2fdt05r6Qrq4oDWQRKV/nFHnACrLbZXO/BRQqq2ZRIYr2R/H5O1LXhpURo3r0hR0nFMXR1ojpe9GF8YrZW/79Nlg3H7E+GMS/rm6KZIQ3EMFZKrB+9VRIwBFOF4GK2W38EoqpIHHQ+RZzTTGxF9yK+oRSBYtVsqz0EoiGZavg2rBOSPHSKSfVsXK733p1H8hKmJ+ZcSba156Ss927ENrSMYl/TBxj6ydktcyRz2/QyPJtiz/r92kY3qG+gIU7Ksldw22buG3pPtSSH09bB8gfg9OkpJY+LZGB0BD3ggaVUWCkX6I0tUk+DFfItRtWS27WdL1at6gBlq6H0XCr1vgLb2uO8BPKN7Uti4h5K/VB6JN6qQfJVHKjabeJQkaYMbY92piZXCFG9qWxLr5GYc5LEPOsOgvDt/WfKMtYjEM6YrbEqyzWvKW2zdx0Ob7lFSG4g/y+nsLKQSyycYaQplRYM2F2VZLH2zyLmt11ghwz8cDVPvCGO8hr7e5iqt9yCS22bwXvJB3KPTqGNzVswRO9bI0NfQ/gBpYXS6YUFbXG3Pq9aQupIZVdDv2e5oVlli23KYzNai/9GqLoUxYIGK+DaRIYFmN+GvDbZxY94JRjO2fg83eg92gphDd9mVZLEtjy9O8Vaiis6rkkEM9TurwJXgdVtOj/uQPBpJSeAnwYzMrnR/3YPZvBfCU/5A8v6VrcPt+TLS+qRrRHQ2j9TEqokYxTvXQn2yCb2KYHkSGjdzN2c+/h+PBK5cWw6s6qzznWiLqumSZ4c5Ysx7N51NnQxvUL2aATITOpT36ZOlErOTVC18PVRHKgY1a8BDTFuHh9rG2jgsndjsv6YJGkBG0Y7/ZJvIJLMTLFmNtnZo3q5r0iaPnEb4bkkP/L5lVJA4inSmVUjxflHJI3NWyw36sReTL+mY3VCL61sTe+zKIhmWre5fIetIxh3/fdHhUDdDg4d28aCWNsgdRlhYs2a7htIUb2p2V4667gCLT6vu6vu8wrwRygl7m1Ed/b2lmVZoJUQ0gzkJhlAxn3Z9ZlYOcsgvltNa/pZRBrCqkUb1UZyUn8dcPgS2Z2sJIZc3qKi9za0Ff6GyqkastuBhrmMWwXGpOJYIGJbFmxXx0rw9H1rHjOVEMyrJLcM+KJEUB5f3bRbJGPW+vgzXxOGyG7yN2I7/vElr2a+5BESHscEyUPaoWw9qY7wcjXtsojUR4hnxlVVZLFewzLXGBznCbd1o8Iij9KHS17PofPtDEWW2zeB3fWp7GdLxYle3iORBAxXrosVHyiOrJlqQbLwMZlEi95IkXrMtw8sCh41qNRQadb+XrJYtwBVksVfv8ZYaqSja2M5rPXvzdL1ThbNmCGITR/YMik9jjqgjL8tGgnikuDFbKqJGMNROqa0FAckVPqy7VtaCyorOktjypsIBoywoUPGVyjMZnV4GVnO7dOGSMDbrBEpZ7jygXUkEDFbKsttlVSYSXgHDbv8aJqEwS5dGdyCTsLqsYZgDIzYlseM5Uj5UvLquyqEQG0Deny+67i/Mw3VYCIkWNw5bdXuyQ2NrkJcx8c0gvXOBLD+Inh4eZOW67xi7ANJFg7mk/lXcZJueK1LTKIAmvwy1fCDekSq4YEXscyUVmX5fwiE3LkXTQunHYSWi0Mp+D5nKToXxrgwxYdCUY1EGvaPYUyBmTMp9osq6O/adBgpbM6f7Je8A8FSekw6lxMLIYy5WRzFVHJDCdr5oO/mCBHPMSbsAMVh3dhncL8EHRf3ZFF+7cYZq8S3yAq+2UspEJEoM1BfB94V9IYzWcIQy2nM6F2eAwiym9whV3zGA8syC+sCl0UR5aCyfZPc/LbjH1DhnxREBwyOkQzKqIbaayccY18TgBmSp50vnzLjDTam3tlbKayFWq9vKJKw5Zcg/ac5riW7MtuuBdFJPc1tORB2V4GM+7SvG+TOMplCIhjKpJZs1WcOg92mFJIJd+K4MNw6D3amSOjkxwSQrwNBbcqneEh+BZ7tMInQdPZcL3lNjieIeYV1bQgKoYgZR8IqIZtsKfpfdpghgLE/BUDiPK7hmVUjSmKB2YL9C6NcBERDbg+qqrqwNswiRvrUkxFN6hw76zPUBL2MOSNVYVsPqn+qum3jO2PdpghgDjvaP+VwItEM2HGbejnOyHRO5AZlCBBUQNyA0/ALmjXTChWH9ldw2kQQMXzc9/AT0EzlQaMHpUvFa1/fLDMC14mswkQZNOEj7W6xZsW+yvE6iI3jtSFbKf2ZX+bLCtf4EBQskt/obKqIjvi/ljSyPrALrey17Yew18NSnYuGVuDUHZ8cgHZAiABEG2yq4AiLWS7MUcqFi2tEM3Oj69whV9vu0wrrAtX1b72kjBIdwYlmuUNzcQN9nBSRUfgkYdHEuBN92mB7PQe7SvDNbUBK9mNtyIa2gnEZetKWPIJSoIb75nqc1CSmzKtsEfrWPcH1fg106qdzIVUSeA0gmAI29492oLHOJaLiKrW/WEzleIgAA/v6NXKpG/l4Lv26sa/WjbJWUC7UlwdMyUnHqAqC0H1P0maFBwWyIANBclNxEbswKdhG7a3XyCmONYy45IPSF2K6o4cTtz+RNntrbdFLlSeD6ErPKYbV9ggZV3hZZTTVBG7sajxzLKZ1waN1t4BWPJ7Fcdi3VXHcT6gzjbkMGsRbdIBeoyb+5iF8wuckzXV2BMiskpGMYPJrBmKRi8Oal1B83eRIR1vXZf4iSLLs4gB4qhv5t8ItuTqudF+4xNK+LFLZzBd3glYjGDaPCQHUxoFCf4ynKXsVqxUwks2hySMQaxLb6OSVa2azRCwFbGlsbURahXThzm2mcF5bx7d4QSiIURlEFzp5DqY4dSAa7b6UTkWaKUy7odDA9pSlHBd04aqZ3yMbpx8yIhzdadS/q+1Bu1YjWe/xymjdmyLF/VvwkcgM0kvtgjWoD1l2mCkD0wXNIl2KUQwYwHhJGJmsmq+qkiuYX0PCw6Bg013HnoVbMQ8KP2W+pOyfo78yMvoBvnWC+2mBdc/lQtpJ60F8l3CJqwQUBM4ZF92e5tmXDNXWGNwzEDTuIG7yjiruk8pUCTch6k80FNJmdPFE5zNE0ufDkNU1YrIMtWdvIQ24tSnO0N6nmU81Nx2iXypMXb7d+qEi8M5pEBmdYNRthQ73dRV6o8C+waN0V/gRtwBGcFWYxB9+Kx0D465RzcABSVEZRZDcWOoWBf/6y++wL6xil35lAUos7ljvrHrQDJQtO8tlEpU0+4TwA+2uUItxXMtp2tcFUpjfHk+1vq+6nVvY9AYiTj8ZzZsNe4mfqkzyTStUStPZzoBK7SWxzOK8H1LZMakC6b+2KFDkv9GZq/b0BZZFMnWdNIf9Gxlzl3QCsL6g1z8gkAmN+U6B0emEXcoQtwKe+OSM/KgWWN8sQLtpfFq7Wmm79l2qdKKDdnYyIjZwhFighKhCNdRvm92uH4GlG7qSapxlUvTkdrbhxZe0n+dsK/czuvj9tdz+/1axYCFxCcbabIqi4og4G9wXYpXg8VodCW42gajqxEXiI1m6W0F36o7MkstRQR6Pm3j5h2KYNnhJ//nLMsovLTO4NNoLvdye46Mfrf4RyZ6yd9bg6rxQrKJUmhuRwK4xbDYcIX7cMUhURbzhUWHeVIiwz2JVR1QwXB6Ci05H55S/VypRhuj5wuDW+mcwProkOFGJfkjQNRdbkmzKO2JUmlnsoaTsg6rC/rhPiNyTawVDw8IDcRDdND/vt1hFw13iRJiEzbgdrTTE7c1qGfujRg3FzI1wgNVz1xrm2sq+uRHag168o0W5P60IyclkSR77sgqkuUyXyozDZgcMF73Njfjbw49xoq2aZAkIG6TeH7QrLj548Ypx0br7Y140GYEqbI3WcYwtBuV+x18US+cuXJw4It6BqD2vI/zrFmtAD3EUASFRIMb2NL7J8XlM8ftjJNWfBq7wq6ewnBWJGkGKobsC0nUZPzjG9vE11azXQIt0ulQ66AzmeEazI95uWq1z53nhb3zsVBPwEL7IS25K5DfWq0lf13yurhCvKCkUnWGBZ6bORYeeFTjGpaYc9kbRI+H+9uNi1nA0YKqcGv0ZEBV6Q+xEcNZsuOh0taepOAGm3cD0neBtN95Ai6NI5F5Ci864cZJj5Sp1gc+GTE/vHuzSOb4tXHCgLjPXbcqPC0tFk8RfQfAndZ+I4n2LYMzPYf4j7U8sbja7otKjvr70XaSY5aU7sR1SdYyA5IX8Dab6qlFpnFaal8Dyk9MF9G90NwSvlZqszWkWHqKZw573kIFbT739AMmCmZ6UpwsGc5FZGv22juylOkpQMXqKLHoZtsQWKlL8nJe6PPi+tia5eYr1EF2GZXhb0C6z28tMRaxNe6dsl7HXl//EYx2HuLEHayJf+eR8sq/7fGCNmqVUN1tcNM/LwMobqNiwaKNviMMyNWMoS2ljcBUQpoWsam302DNd8oV+Wd5iWKqCHuX8wUpKUdd5V5meOfah76DALWSRKEAWLm1J5GvOJETnHXoREcrwLBXC9BOOayOvGOWoSuNHhN1Im8giTcc12C0IagkFqj/fTj9+XAHr9vdUHsjr6+xyw194/RxThIUH0XaSmhe54bjV1IrXHPy2inH9mR5vDhLQOajy+u+30aYAF6t0JApUQ8Gx4V16CeqMOKDVwBuX1cQ1X0uctD6mwU7Dgm8nNy6D3rn+KzcVFgvxocC7gyhVkQb/ph1XK1lUtYnbkAzQ9yVmTOf96h1gdrD7S0WpTANjhyPocKds6W8UCUwEDK1YifI86Fu+btK8Y8Mn5st9y3srEkhhBgRDMsgkpopEvOe8tPJCkh3PBHuBImda0SxPr/wzfv598u03DZrlRiNyJheeWFYEbx8Ja/j25v9vIu5PNAdGlUHQjD335t3x2zIbaf44qWwxieRY36CNMrw46ZPArUMfPSh1WRiycGhp67NYFwvvb8M6bFg23c55ysrXtE1RD456xFi0CPiQwEC5emLmy1WSAO0pYpDbG9/zFDfS/PmVWxAP3LsGUgMyl0qNVSJeRnMWQ9my2Lbnjund/j9Y1pGJJOkNtST5S0nkt01338fFwebjGbkVfqLrmQUIlgrXuB+q5VC3A9UKaJNbykOIF7W0H69zmSGZwpA4fbm3Ilks5H1au3VUKHxLoBw+r9TKSgj30NxM0HQ3l5Pw2zyCuv+lD0TCnuNLK8OMdAW+yAbGm01yqvVt04Ou7udhwlKLfoHMQV7rhZnm63X6wVnaDAazEAc/iJtMfwIcuICtIsVO5WS51KNJLv2KMOaVdcClu+X3dsHLo3k0RjbCMWx68UBPLXK1diOy+nRVImJEkBLTT/i0ZYRr0m6FnfBWBcU8YRc+rsRhhyhLlJWnXWXpgxOvD4Ui5UgrxTu1ldN3+lr9Ta4MYhCD3Jt/YjrD3rs6Yt26sEzA5ykVLFA020Tk77I9F3xr2piNtUxpCXhGKr6w1XXM472kxvQDwrzmjxb9/6vRenlNGHG0qfRYPijHDyxPxE5BgHzQcRbptxzkieSsymGw7e0E1evr60YzoHXcN3M91D4rZkV5pje7BKwyrp8oj0LDHxwyM9pKRMDzi7pIGm9vOYjh0vX10yzYQhl0fL1Z3mlLzogw9Y+inu/kREWe1NB0hJSaQRskjJMUjizpTDsnblpD89/PWHyZlT4YWJ3zOw/h6LF/2GjRc9magV+ZRgP3yq23Wz/bYOFWQI+Ib8uEasIoUWcsJ6c54m5GQCXy/TT5oo+DHm6Dm9PqqPb6YiY8LKFNUBnVcBq9X6xGCqtm4bBoueMBAmwKLCSzxJtVLkRy1ZBv4dsllgg8/dJIWyTp4jI0ygcFkkhdo63h0gT4owDwVFvj8psxEt3qstShzacOUzUHtjz+0B+8svpI00JtJqN5dvlfFL/Q9+xC4hM9gxGBaAxq5f4h/s8l6YgoGao8xZB4bW8DqB3c13uBTmrfAqacuspLOwzwSBGQacbkVO0jm57QxSMz2PaRcNBpVk5MtFhG9+7pqOW4UdOJnb0H0LGbYf/t2AdoEBImCkqsOJx88cUQyB3FjM6Du+v9iY8Yrukd6zldrhkmCIE0v56JRhgmnkG7g0ORTUtL+Za7MDvDpSIxpCgknQJg8A8RxsJJenaNGvhv5dCu7SzSWSG7wKvVBjr2hs/v1C65A/6XXto8JRb63G/jsWe2GSPNPAiLNRfcA/Xr9JMFszKjmJIMRFu5uxZkQiusoRPfboKO0SefWuUv/YESiVk25gONmgnvDUFhURB32Rpe7ohpjcZoVtxxthFaGn4SvzeD93WziC4AVUUQYMCrHkNVCBx9tpS1yUAudmEQLD0wQu4ijeK1sqa/9+wDwuvDEXz4VoZzSRBhSUvtD4hSxKghmp4cBYu6w+4XpkW8uYcGQQtcdZ1TLqFh1yXiV1wRSvypJCwkmVM8249mYhTvbwd3cvnw+ypywnbGRKnxl9SoPdmrLns2z+W/vNJrL0EFf02IrcbQnu/e/gDAiJztjiaRZW4BxhBVyEmgt5opKy5i6vtPWFwztj5JthkXWV6n0SNHIxruYR/+KpyWVBfNaqa9WOJN4fEpfssK1kaEi3v+qp5h8cwmG0G2rsOSplS4jSkREeebs0SWOO+CvprijlkOtjU0aTVXittPRYjwhnPUZiyrsT/8beAWUsMepBqlcfqFJ9Ye5fONcsF1GFqUzlRms1D6jkfZb1+MLb4Qp1HAYgUB8oeQ0/74fzwmRem26J1iqZkXoKk7oeSirdMRRxvhlpmtxnXk9REqMJ+X8YwmsLkpqodJ0h9Q8ZWS/583L5rNl+sIN2nUeBd8fhUFW1/WG6qRuM3dS74HdZQcA+CPLOmznPt619dzqItYbyjtGb/z33vUKb4OUH1VXpIlqQpRg6me3rCAgOnEaYznazLJKBS2BR26Awe4lpBr2Hb9e4pqjAWs2sw8l4J0Y4jq+eRl9yy66du6hWq6gdtmEVYHVrc8YNoHgCL8FPw13MSHW0RnrIiCn/hCWU/ZyawFP3Xhh382oDnhpkr0eTsudASlOHi9YVZHlOszKgqqVyZ8p9Z5y7GQ9txTZWjDgwPc6tS36BnX3pkFTg59NQOxYuX+TETmhxabGQ9b+iSvBgTMJT85Fv/ZrZakEIAymXvM9bdd5GsEKFEm7THJ1jPiBytk3tHhuIF7+TMZ3Y7KNfQGDHbmHzDREWZWcW0dLx1FHThfNmb6938NMobOSOaC4E6cBjePeHoFQWYjbQhjGL7XAe084xp7NGDFZqUJSMnecGiNsbQS3Fp9kY07kvGhVjCyL0Ql1WuX7no7PLJOFlBkX6dpLH88HN7UDFtBQ+ZXiWcCtKAS8BT4ml4lDeZBgWPGB7WwIgEhaqwJr0S6OWiZcyv+QcAoVGeWgHm0y+4CfO4HTdZHepO7UA9FrAWCQUngkQn/FgktWZmXxf2iBdrbGapf27bHJhAptFYyuhc9JVC1AfoTD0KrfFxLQCmCmyvj8FdiNrmcqSaZ5nwAoKFf86UIQLKmjLog3L+zJUJ3wThpp9qMMpZVrSDUuVlhy0UMWxyUT+kcMv0HBoDXraTqBIRDtIegXhkeadkqDe6yaHnjqo7KWQX5M2CVzTor2bQJ+Sq81FutdeNjZmnKh2QUVQ/spgNHsg76v/GYAbu9qGpO5oBVi4klHBUZONZyarVagi8eZ+Z7GEldYQyIZcIHIl+dCFQ/coMtZeK5/aB5WqNEDPwGzAqavgQkMgD7hIyjLrX/nWqXuGusgoahy0H3WfAXk56PB5b077gwmwYuGHbI4yihrSHWA7UNkVGpEE5J8WeRM9EhG41RuIvRhEGmVxf4v8l5QL22duxXGEYl3+J6LBZVnIfUs/oxop0MzBdX+Ny2rHL8A/S4SiaN0v4G/hIbMj0r/cpN/apgTRCBDAy8hHFdA0X3CerV6ja5qUxPkpEmH4urNquxKa5PJj6rdtwHjdRSDTtYIQywIC8gFW2DKQslPoIcpYg0TU+VSCAQtlWrVJP2FUV3fZhdb1orSzYpX9hivjW0uSZ7NLDwd+Fbkpcl+Gr9Zs1jDaNrMR3BDTEYlfb/A+4ZsElagl9C77Wa78JLAK2SmI6lVvUJeiW0CoNYPkrEZF5F9kArzlWZ1S0tS+wKNTRfa1bNNqm/zVPEDdknPiW11PN9KuI42AowVMeLNn/4XXwmSF0Lox0GMGv/9pW2qgcS9/bJEbwu2CDeSKdBcoQ+/FWTb3Y872Xo0Ute1KyiVcLK2k9flJ+HXmAvX4E6SqwMqlmyTZrkB+Rns58LJGlYiuqyayUrzXnjjIy+lsb9wzuuHgz9N88eRrE0hZGgP9XySvYdT1SWE4ccZXG/YVbl+bwF3MTFc5OPjshj4XL00EPI8I8WUAYwL/I44lVzTDpt5TFpr/X+B2fMhsz8RN/MaQ9zWzxncrTO+zV/b3LOmGGnwb5j335wTi6RGXVJdiPS95gDOZ5w27YPA3GGd8eWtWHPSHwAXr3Nf2637cJ5dB08WrNUzyiA4GfGPTnpAAYmRaK0LgrwmrCGt13vQzIRjQqaII/Bput1q6rDk8oTDiDF0z90X6ZN37AE0xfP30ovmgJkIIqSL4+YAJ8d+67deR63XLKzJd1a3w7KVdHMGyxK+zZeidRmBT7JL0nN55MmvvXQ23+5g2oqf+4dL3GTaumbJN12Al3tV5BBwze/RP9hrfsZrshblTofSxV1/zxEruqxBwwDx89EGKj3umkWd+jcmyAGbLe+2dMf7gHFGs1amxlHL+HKIgoZpucWEUP2AL/B3+QkTeBCEo+Zxm4WhAQHcI1XsojlLgNgayfAfCsrQU8xtsJgXzKdwY6x95d7XxmAUFZkRIwHsrpAG87ucNG3YbiOzEuLoophiVAAgIlj556P4A0v7kzZFStob4+a7AHbKcFNbH3BlK+wNlE+1dwOyHw0nwbF4tIRKrV9RikgEYUuOAXuQt/flxPvgosgYMoE9TBikRbzdAvS6GQhqQbxuQAI+ups3BZPOeRXEhW6E68Hu9w22SroyTExwjjA13KYanAfBcL0cfPnVHJRZdhqEDtDjveNqcF0AhQweT6gfHtX10MESvhhqnTv5WPWD6TVW9ipNcG7NuzpqhVfF7zPMj3UWR8aXXBd+r8SV0SnEWzcdGTljr6Fhpf2gDjzD3ynj20iGr/lABLHL5qAULlJ5AANNGKqDSEKwQBE6fsiSMj6QCdeqqAv5B93gHRBaUHktWqtdV8LBqPgB0vpbMK1IBvVbgn5CPpOdm6OtEs6A1WK4ZaB/DM8U0IYg4zof8hl2WqxYWoACGkQk6nkBUTzn8vQq68AAAAAGfZwDJctlk+SyeROqUARzUAfx3VLLNAj5IkIVU2RokMmNWb8/LawoYkKoIHH4EJ4pL1uiGkSIvW/ap1B94lcAnvZG9CdG+DJVFSR53AAKAz4AmrWnyZV5owKRP1o5hBhgrRHKecR41IkF/N+/Y7pQAAuCfSNG6QUhyuQSFZRJG8HJGTT3fzJ4qhK6QAA65szhEF04tXSBkOo5E9ctmSNZQPgcPv5Dn6BiuYIy9+bL6DmuGpB5XkABBBIWIGmODpn4Ubt6MV1k4gamHmwAo3k211JkadQV5L5XXEEprKugWcpYAvjqiiISG+EHCgAABKD03thVpY9cdPyPp4P43Wkeyr0vxgcA5wFvC0fXjh9OPic1MTKPcGob0BAX5fUsNNYYDcIq43Thf7QRS7XFgAzFw63LgaYSIF8i+uIg/D2zR9sYAj6ZYvdJ8t2O36holv8zKKDbHZtjUAXMBspKIoGfkv1WxpbwG3dAByw/qCV4KrEGpbNW9UoZAMKmo4lDCT1yYNsTGS0/WbrJjm9G3QQJbodfpfWUARHFUrhG5sItAqfC0ZlZiYRnGw5k2tZK2epOoAGF7+BtcgGcl89+4RnjOJGAc7tsfha3FOhCL3b88MdVIG6UURtoDadmPbAiHJM0kFXyIoJm50zlrNI70xMU9E8AavER43JrK7si/DQlu3KE0+lKSYwFMa1iXJ1UweEYsHsYE8c3VdgZBlFgwfthhoK5G8opBJMW0rzvqWEKyOnIFnYkpVeF6Xqd87TP247bDyx8c2lqrHTwe9KFQC+3MIUlO89Q9bQ6BjovrCVoE0cS6HlhgQpabzES93sGNDeL/TCm64nNBmzfkZPfucQVZePyBWEXSAH9d+vvXs2d68Yypz+ZnkW64wuXmqBQKMYLV7ImcGGrUt1aR7l0HdA7lD0EEBzqhG6/l4peSmIx5IXknbM/qZ/Gc2fR4AGCeic9wcXaJZkpsulUwQs6yJwFDdXqY5dx0+pOvKgHx6F8Wh2mT7/jl3+I8k2n2OAmjucBFoQQ9oFcbre9DBRV0QAAEMyEg//BxXWdbH+YnNLPv0Z34D+xreDVWwZZ1OZ5En/BwZWSCBIECSCtlDRtqo9HuJi7K+F7C1S2YrKlzC/67bkyFQribt4GBp4bm28mMeSBXMqiafE0nc+ASumRovwABQxba+LYEpfovdkQ/0hmJ8I34wLduHj1iR5LUHNjo9UBC2JcEUmTOeOFppB4HryGjDMGoP61B7ZU/8cnGkJUUNKVkYzPRhgowMFCnCPoDwu12WHBxJdtQBEx9QJgayOmQdLymQq6rShvgtmoTtn8CPjUB3S/75moF3d9/z0YdRgJK6wtI40tAAOkHbPg98uIKfGooMCMWUoHQeLrc1sAJgml54zTEF7MwOC36OITBJ75M48zWuCnwBYrUfVdh2+8+Np5ZWhp0adYZFIw1Sqj4fA/9S/a9KS7+0EStjrKJ6m3R2p4hTG+gKP6bEzSOdJb1gIjtOJ3Jp0HeymsDS4JBRdozsKsyIABi4DzaUzbvK1Q0Kxop8nQBMd05Wb5Ujk/mdZSg/lLIrqVg3Lwei9dAMI8wKBPj/F4b0VfwMmmpFJze9Z4jgH6PegNj13nJjVfgpqZEH/6qeE1M+wzUkbM/lPyvoAC8jFdgyQOvYdcUw+IaSD8Jj6gjO4qZ3hHGujeZkf1gBOKNACe2fuu8pJo9n9sDkccewGDdDlmruJmlB5X64bizJSrRoZEXlkUQyFM0EhO9hSlO00TJ1XSRmQh0eK4CaIdZG+h+pB245Wz/hq5YQyAshauYp9O2QnqKGlKpnumwi8ZWegxmecDwmP3grzgyb5Cftcasm9kk6PsvMA5GUCTuGDctBBQeNiG2+WQQeDreakeYxwWW9AqSiCnaj0rtg81zmMTC2TLKpCyseJ6wJw53pUuJeuqThsLC99RRWU2iE3XqLR9bJpTjlhfWHxIA8uzsvrmFHDgNN4rmyow2GS3nL2VPfhm8v2Uy1OrSUewGJmMIK/2gKWHq9YtMfgKIHeNnoReurrG38xSIqDZ3DkaY1opiOAGucXcMQOPQ8FwFbSkbHi/R3D7j6SkHipgfasWZUChHZUk1ESyezOmlrberBaLaqV3LRSQptI43uoDD+QGzwkfgANb02o+xr6WKxFgO4rLXj/0pWTZm0rvkW78aaAM8jIASJvQVfFTgCm1LA47AemRR8aEEmVO5Nt/DAhnvas5P0MbNtseV5u2cffDKkCSmeWYou3BmmZL00loK0YJb50nO3XcpvUcDspH510KTlA3YeVJUfulqf27OG67lVOSaKrGCAuGmKv4sfu/IXUA+KKckDQYQGrQYaJXpP2PXb+eub7ODrvjeZNYEEhzC9aWuKXeIsHYzKzB+p3oXu+hNs1S7UJ/BHxfz1sc1he5yS6r4yPvq1FTf3jEcK19MB8Vzfio+vRXcwbzyu69+5B9oEVWokiA8QX89cQLHrdE4Q/oGbW5xJ5Plwqe6ZeSyfn1rhEdZ01GKShFpHlPsSjIRYHfqbhyfGgkdjOrjYUNTnP3fFHrPMJVF1WLbG0NA7LLdqrMtFMLTCQMG4WaQeGmhsx2jbY8jBdUS/ZD+j97GWvVnOld8YdljLSeATbJ/kMZ48OzSQdgCWEDnSdpnn91auFG12z/gHUl8t0O0P7pdRROkukl1P7PBVqGDH/WAo+23T8OcZuEJAmB+mw2UCBYAdAxYVzPgmvqLnYxqlfft7qC9pa5uVeaAls6o5ChEEpAooqg3jcNwnaHsQFgNV1lUZyWGW4pHM9NUgr1MUnnlFJU6Ov93ahj8YYqkZ/qUGULhbY3Xj5FVzFPAMbj2qwwwmug8xfc4sB32i2YUBtC7vxOrmGykSRw8XOIaJiD+a+4zeKiLKWpXCiblULHpHn1B56RhirG4iUvldK+KwdMu3875fTbXhbWp7a6OES3mJfPghBQ3HtWMaRfwILx4r3lPkOq9sNA055ZGDIgELhG/Y/itMM8qELW+/yyeUFtbbFNrNlSzoueeCSROQQMQ0dNHlP+B6yUkBjabe4ZKxfGNBQeKYRVqACAk6T0ohpU4AExAsKd2Ym5GfyW1HmOIKA/J6WKse8JBafr5Sr/jEaiMKQotvskQtHY19fYAdEvG6g6TU+mjRG/LnBgY7+5JTV4eGk1aPzZggeeFCZvovwKVwBYB+TCx4aFjAenMpBCCK7pCk/sWKWzY81LoDwUcxlWxITCUGyvtf5oNdszAlFriOfhb5g0kwBvwS0iecF5oVg51WiVwAHR/13A0pA2FmkTFUKhIn6AsAENhizgXeJxUCAeqio1u21I3069TedeYfLz1maQEiWJnMw5jlkoSzoQeNs3Vm29EFBFu6aCccMuqQacqGcEVobnhYvaVDYQmIQMujVOwhB9ibjtRBySijdSiCWm/F5kPG7QQlmzgusTqpTLgg5e0HvEsaMhxvOj81YP/Pff9EmLcOnTTQw24rxogJWpwrBzqTCzvFnrXLZWH5SxMYFQfMPRE/sBUjrygQ34R8rpx+dMdVSXcRBXkXmKRIYZYa4ze+9YVOjZXPsWdtNxezz+mq2IxlMoCleDuHs2SxSa9BN667hCRmMlTzqJ0J+ot/418tTYsWy/ZM5sdhi3wAB0IuSI5iPVqSJn2gX+c2yoamkPd4FjKOQKL8gxvNOtgXVIBNAdOK0Szfnv3sKkLrtJULM1JnlvEc96m90aMAA80zxvlQIi+a+sdBCx6iwT10Wsfhs8Ili44zcDo12PisE725OUBDhdrXibOJFJ4M1zggAwIuu5nKBiOEDSelDkqOejuZxWRoZGtGDawl6Ahyjtj+sRHctQspn0FvpZrJ0SXitmu3CQBNp2KpD+uXACAAAA' };
  const WAVES = { hi: '<path d="M-10 470 C90 430 170 500 260 470 S400 420 450 450 V900 H-10Z" fill="#0e0e10" stroke="#222226"/><path d="M-10 800 C100 770 200 840 450 790 V900 H-10Z" fill="#161618" stroke="#2c2c30"/>', lo: '<path d="M-10 790 C120 770 190 800 290 770 S420 740 450 710 V900 H-10Z" fill="#111113" stroke="#26262a"/><path d="M-10 840 C150 810 300 850 450 800 V900 H-10Z" fill="#171719" stroke="#2c2c30"/>' };
  const gq = id => document.getElementById(id);
  const gErr = (m, ok) => { const e = gq(ok ? 'agOk' : 'agErr'), o = gq(ok ? 'agErr' : 'agOk'); if (o) o.style.display = 'none'; if (e) { e.textContent = m || ''; e.style.display = m ? 'block' : 'none'; } };
  const fmtWhen = t => { try { return new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); } catch (e) { return ''; } };
  function gateDom() {
    if (G.el) return G.el;
    if (!document.getElementById('agStyle')) { const st = document.createElement('style'); st.id = 'agStyle'; st.textContent = GATE_CSS; (document.head || document.documentElement).appendChild(st); }
    const d = document.createElement('div'); d.id = 'accessGate'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
    document.documentElement.appendChild(d); G.el = d; return d;
  }
  // one field in the approved look: round icon, small label above the value
  const fld = (id, label, ic, inner, extra) => '<div class="ag-f" id="' + id + 'F">' + sv(P[ic]) + '<div class="ag-fi"><small>' + label + '</small>' + inner + '</div>' + (extra || '') + '</div>';
  const inp = (id, type, ac, ph, max, im) => '<input id="' + id + '" type="' + type + '" autocomplete="' + ac + '" placeholder="' + ph + '" maxlength="' + max + '"' + (im ? ' inputmode="' + im + '"' : '') + '>';
  const seg = () => '<div class="ag-seg" id="agSeg"><button type="button" data-m="email" class="' + (G.mode === 'phone' ? '' : 'on') + '">' + sv(P.mail) + 'Email</button><button type="button" data-m="phone" class="' + (G.mode === 'phone' ? 'on' : '') + '">' + sv(P.phone) + 'Mobile</button></div>';
  const idField = () => G.mode === 'phone'
    ? fld('agId', 'Mobile number', 'phone', '<div class="ag-r"><span class="ag-pre">+91</span>' + inp('agId', 'tel', 'off', '98765 43210', 18, 'numeric') + '</div>')
    : fld('agId', 'Email', 'mail', inp('agId', 'email', 'email', 'name@example.com', 200, 'email'));
  const pwField = (label, id, ac) => fld(id, label, 'lock', inp(id, 'password', ac, ac === 'new-password' ? 'At least 8 characters' : 'Your password', 72), '<button type="button" class="ag-eye" data-eye="' + id + '" aria-label="Show password">' + sv(P.eyeoff) + '</button>');
  const tt = (a, b) => a + ' <i>' + b + '</i>';
  const backBtn = to => '<button type="button" class="ag-back" data-go="' + to + '" aria-label="Back">' + sv(P.back) + '</button>';
  const doodle = id => '<svg class="ag-doodle" viewBox="0 0 100 100"><use href="#ag-' + id + '"/></svg>';
  const outBtn = () => '<button class="ag-btn o" type="button" data-out="1">Log out</button>';
  function wire() {
    const root = G.el;
    root.querySelectorAll('#agSeg button').forEach(b => b.onclick = () => { G.mode = b.dataset.m; const keep = { n: (gq('agName') || {}).value, nt: (gq('agNote') || {}).value }; render(G.state); if (gq('agName') && keep.n) gq('agName').value = keep.n; if (gq('agNote') && keep.nt) gq('agNote').value = keep.nt; });
    root.querySelectorAll('[data-eye]').forEach(b => b.onclick = () => { const i = gq(b.dataset.eye); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; b.innerHTML = sv(show ? P.eye : P.eyeoff); });
    root.querySelectorAll('input,textarea').forEach(i => i.addEventListener('input', () => { gErr(''); root.querySelectorAll('.ag-f.bad').forEach(f => f.classList.remove('bad')); }));
    root.querySelectorAll('[data-go]').forEach(b => b.onclick = () => { const go = b.dataset.go, inn = root.querySelector('.ag-in'); if (!inn || G.leaving) return render(go); G.leaving = true; inn.classList.add('ag-out'); setTimeout(() => { G.leaving = false; render(go); }, 110); });
    root.querySelectorAll('[data-out]').forEach(b => b.onclick = () => { b.disabled = true; CloudDB.logout(); });
    const help = root.querySelector('[data-help]'); if (help) help.onclick = () => { const h = gq('agHelp'); if (h) h.style.display = h.style.display === 'block' ? 'none' : 'block'; };
    if (G.mode === 'phone') setTimeout(() => { const i = gq('agId'); if (i && /[@a-z]/i.test(i.value)) i.value = ''; }, 350);   // a saved email must not land in the mobile field
    const f = root.querySelector('form'); if (f) f.onsubmit = ev => { ev.preventDefault(); gateSubmit(f.dataset.act, f.querySelector('button[type=submit]')); };
    const first = root.querySelector('form input'); if (first && matchMedia('(min-width:700px)').matches) { try { first.focus(); } catch (e) {} }
  }
  // ── status screens (waiting / not approved / expired / welcome / blocked), as in the approved plan ──
  const STC = '#accessGate ';
  const ST_CSS = [
    '.st-top{display:flex;align-items:center;gap:12px;margin:10px 0 0;font-size:16px;font-weight:700}.st-top img{width:36px;height:36px;border-radius:10px}',
    '.st-ic{width:124px;height:124px;border-radius:50%;background:#101012;display:flex;align-items:center;justify-content:center;margin:34px auto 26px}',
    '.st-ic i{width:92px;height:92px;border-radius:50%;background:#1c1c1f;border:1px solid #2c2c30;display:flex;align-items:center;justify-content:center;color:#f2f2f4}',
    '.st-ic i svg{width:40px;height:40px}',
    '.st-ic.g{background:#12201a}.st-ic.g i{background:#1d3a29;border-color:#25472f;color:#30d158}',
    '.st-ic.r{background:#241211}.st-ic.r i{background:#3a1b1a;border-color:#4a2220;color:#ff453a}',
    '.st-h{font-size:28px;font-weight:800;text-align:center;letter-spacing:-.4px;margin:0}',
    '.st-p{font-size:15.5px;line-height:1.45;color:#8e8e93;text-align:center;margin:10px 8px 0}',
    '.st-steps{display:flex;align-items:flex-start;justify-content:space-between;position:relative;margin:30px 0 22px}',
    '.st-steps:before{content:"";position:absolute;left:12%;right:12%;top:19px;height:2px;background:#2c2c30}',
    '.st-s{position:relative;z-index:1;flex:1;text-align:center;font-size:12.5px;color:#6e6e73}',
    '.st-s b{display:flex;width:38px;height:38px;border-radius:50%;margin:0 auto 8px;background:#1c1c1f;align-items:center;justify-content:center;color:#6e6e73}',
    '.st-s b svg{width:19px;height:19px}',
    '.st-s.done{color:#30d158}.st-s.done b{background:#1d3a29;color:#30d158}',
    '.st-s.now{color:#f2f2f4;font-weight:600}.st-s.now b{background:#f2f2f4;color:#000}',
    '.st-card{background:#141416;border:1px solid #232326;border-radius:18px;padding:16px 18px;margin-top:4px}',
    '.st-card small{display:block;font-size:11.5px;letter-spacing:.9px;font-weight:600;color:#8e8e93;text-transform:uppercase;margin-bottom:6px}',
    '.st-row{display:flex;justify-content:space-between;gap:16px;padding:11px 0;border-top:1px solid #232326;font-size:14.5px;color:#8e8e93}',
    '.st-row:first-of-type{border-top:none}.st-row b{color:#f2f2f4;font-weight:600;text-align:right;word-break:break-all}',
    '.st-time{display:flex;justify-content:space-between;font-size:13.5px;color:#8e8e93;margin:18px 2px 8px}.st-time b{color:#f2f2f4}',
    '.st-bar{height:6px;border-radius:3px;background:#232326;overflow:hidden}.st-bar i{display:block;height:100%;background:#e8e8ec;border-radius:3px}',
    '.st-msg{text-align:center;font-size:13.5px;color:#8e8e93;min-height:18px;margin:12px 0 0}',
    '.st-links{display:flex;justify-content:center;gap:34px;margin-top:14px}',
    '.st-links button{background:none;border:none;color:#a1a1a6;font:inherit;font-size:14.5px;padding:6px;cursor:pointer}',
    '.st-ask{text-align:center;font-size:14px;color:#d1d1d6;margin-top:14px}.st-ask .st-links{margin-top:8px}.st-ask button.y{color:#ff453a;font-weight:600}',
    '.st-note{background:#141416;border:1px solid #232326;border-radius:16px;padding:14px 16px;margin-top:22px}.st-note small{display:block;font-size:11.5px;letter-spacing:.9px;font-weight:600;color:#8e8e93;margin-bottom:4px}.st-note div{font-size:15px;line-height:1.4}',
    '.st-dark{background:#141416!important;border:1px solid #2a2a2e!important;color:#f2f2f4!important;box-shadow:none!important}',
    '@media (min-width:900px){.st-top{display:none}.st-ic{margin-top:0}}'
  ].map(r => r.startsWith('@') ? r.replace('{.st-top', '{' + STC + '.st-top').replace(',.st-ic', ',' + STC + '.st-ic') : STC + r.replace(/\}(?=\.)/g, '}' + STC).replace(/,(?=\.)/g, ',' + STC)).join('');
  const ST_DESK = '@media (min-width:900px){#accessGate .st-ic{width:88px;height:88px;margin:0 auto 14px}#accessGate .st-ic i{width:66px;height:66px}#accessGate .st-ic i svg{width:28px;height:28px}#accessGate .st-steps{margin:18px 0 14px}#accessGate .st-h{font-size:26px}#accessGate .st-p{margin-top:6px}#accessGate .st-card{padding:12px 16px}#accessGate .st-row{padding:8px 0}#accessGate .st-time{margin:12px 2px 6px}#accessGate .st-ic.g,#accessGate .st-ic.r{margin-top:0}}';
  (function () { const e = document.createElement('style'); e.textContent = ST_CSS + ST_DESK; (document.head || document.documentElement).appendChild(e); })();
  const stIcon = (kind, svgd) => '<div class="st-ic ' + (kind || '') + '"><i>' + sv(svgd) + '</i></div>';
  const stTop = () => '<div class="st-top"><img src="icon-192-v2.png" alt="">Study Manager</div>';
  const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';
  const dayMonth = t => { try { return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }); } catch (e) { return ''; } };
  function stBody(state, m) {
    const lg = '<button type="button" data-out="1">Log out</button>';
    if (state === 'waiting') {
      const sent = m.requested_at ? new Date(m.requested_at).getTime() : Date.now();
      const left = Math.max(0, Math.min(7, Math.ceil((sent + 7 * 864e5 - Date.now()) / 864e5)));
      const used = Math.max(4, Math.min(100, Math.round((1 - (sent + 7 * 864e5 - Date.now()) / (7 * 864e5)) * 100)));
      const fn = firstName(m.name);
      return stTop() + stIcon('', '<path d="M6 3h12M6 21h12M7 3c0 5 3 6 5 9-2 3-5 4-5 9M17 3c0 5-3 6-5 9 2 3 5 4 5 9"/>') +
        '<h1 class="st-h">Request sent</h1><p class="st-p">Thanks' + (fn ? ', ' + gEsc(fn) : '') + '. Your request is waiting for approval.</p>' +
        '<div class="st-steps"><div class="st-s done"><b>' + sv('<path d="M5 12.5l4.5 4.5L19 7.5"/>') + '</b>Request sent</div><div class="st-s now"><b>' + sv(P.clock) + '</b>Under review</div><div class="st-s"><b></b>Access granted</div></div>' +
        '<div class="st-card"><small>Details you submitted</small><div class="st-row"><span>Name</span><b>' + gEsc(m.name || '') + '</b></div><div class="st-row"><span>' + (/^m\d/.test(CloudDB.email || '') || /@mobile\./i.test(CloudDB.email || '') ? 'Mobile' : 'Email') + '</span><b>' + gEsc(CloudDB.show(CloudDB.email || '')) + '</b></div>' + (m.requested_at ? '<div class="st-row"><span>Sent on</span><b>' + gEsc(dayMonth(m.requested_at)) + '</b></div>' : '') + '</div>' +
        '<div class="st-time"><span>Request stays active for 7 days</span><b>' + left + (left === 1 ? ' day left' : ' days left') + '</b></div><div class="st-bar"><i style="width:' + used + '%"></i></div>' +
        '<div class="st-msg" id="stMsg"></div>' +
        '<div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="button" id="stCheck">Check status</button><div id="stLinks" class="st-links">' + lg + '<button type="button" id="stCancel">Cancel request</button></div></div>';
    }
    if (state === 'approved') return stTop() + stIcon('g', '<path d="M5 12.5l4.5 4.5L19 7.5"/>') + '<h1 class="st-h">Welcome' + (firstName(m.name) ? ', ' + gEsc(firstName(m.name)) : '') + '!</h1><p class="st-p">Your request was approved. You now have access to the study material.</p><div class="ag-low"><button class="ag-btn w" type="button" id="stOpen">Open library</button></div>';
    if (state === 'blocked') return stTop() + stIcon('r', P.lock) + '<h1 class="st-h">Access blocked</h1><p class="st-p">Your access has been blocked. If you think this is a mistake, please contact your admin.</p><div class="ag-low"><button class="ag-btn st-dark" type="button" data-out="1">Log out</button></div>';
    // rejected, or closed after 7 days
    const exp = /expired/i.test(m.note || '');
    const wait = m.retry_at && new Date(m.retry_at).getTime() > Date.now();
    if (exp) return stTop() + stIcon('', P.clock) + '<h1 class="st-h">Request expired</h1><p class="st-p">Nobody answered within 7 days, so the request was closed. You can send a new one any time.</p>' + (wait ? '<p class="st-p">You can ask again after ' + gEsc(fmtWhen(m.retry_at)) + '.</p>' : '') + '<div class="ag-low">' + (wait ? '' : '<button class="ag-btn w" type="button" data-go="again">Request again</button>') + '<div class="st-links">' + lg + '</div></div>';
    return stTop() + stIcon('r', '<path d="M6 6l12 12M18 6L6 18"/>') + '<h1 class="st-h">Request not approved</h1><p class="st-p">Sorry, your request was not approved this time.' + (wait ? '' : ' You can apply again whenever you like.') + '</p>' +
      (m.note ? '<div class="st-note"><small>NOTE FROM ADMIN</small><div>' + gEsc(m.note) + '</div></div>' : '') + (wait ? '<p class="st-p">You can apply again after ' + gEsc(fmtWhen(m.retry_at)) + '.</p>' : '') +
      '<div class="ag-low">' + (wait ? '' : '<button class="ag-btn w" type="button" data-go="again">Apply again</button>') + '<div class="st-links">' + lg + '</div></div>';
  }
  function stWire() {
    const root = G.el, chk = gq('stCheck');
    root.querySelectorAll('.st-links [data-out]').forEach(b => b.onclick = () => { b.disabled = true; CloudDB.logout(); });
    const open = gq('stOpen'); if (open) open.onclick = () => { open.disabled = true; location.reload(); };
    if (chk) chk.onclick = async () => {
      const msg = gq('stMsg'); chk.disabled = true; chk.textContent = 'Checking…'; if (msg) msg.textContent = '';
      try { await gateCheck(true); } catch (e) {}
      const c = gq('stCheck'); if (c) { c.disabled = false; c.textContent = 'Check status'; const mg = gq('stMsg'); if (mg) mg.textContent = online() ? 'Still waiting for approval.' : 'You are offline. Showing the last known status.'; }
    };
    const cn = gq('stCancel');
    if (cn) cn.onclick = () => {
      const l = gq('stLinks'); if (!l) return;
      l.outerHTML = '<div class="st-ask" id="stAsk">Cancel this request?<div class="st-links"><button type="button" id="stKeep">Keep it</button><button type="button" class="y" id="stYes">Yes, cancel</button></div></div>';
      gq('stKeep').onclick = () => render('waiting');
      gq('stYes').onclick = async () => {
        const y = gq('stYes'); y.disabled = true; y.textContent = 'Cancelling…';
        try { const r = await sb.rpc('cancel_my_request'); if (r && r.error) throw r.error; G.mem = { status: 'none' }; gateSave({ req: true, st: 'none' }); render('none'); }
        catch (e) { render('waiting'); const mg = gq('stMsg'); if (mg) mg.textContent = online() ? 'Could not cancel the request' + (e && e.message ? ' (' + String(e.message).slice(0, 90) + ')' : '') + '. Please try again.' : 'You are offline. Connect to the internet to cancel the request.'; }
      };
    };
  }
  function render(state) {
    const prevState = G.state; G.state = state; const d = gateDom(), m = G.mem || {}; let body = '', wave = 'lo';
    const ph = G.mode === 'phone';
    if (state === 'checking') { wave = 'hi'; body = '<div class="ag-hero"><div class="ag-logo"><img src="icon-512-v2.png" alt=""></div><h1>' + tt('Study', 'Manager') + '</h1><div class="ag-spin"></div></div>'; }
    else if (state === 'welcome') { wave = 'hi'; body = '<div class="ag-hero"><div class="ag-logo"><img src="icon-512-v2.png" alt=""></div><h1>' + tt('Study', 'Manager') + '</h1><div class="ag-tag">Your personal study library</div><div class="ag-cr">' + sv('<circle cx="12" cy="12" r="9.2"/><path d="M14.8 9.6a3.6 3.6 0 100 4.8"/>') + 'Kedar Patil</div></div>' +
      '<div class="ag-low"><div class="ag-info">' + sv(P.lock) + 'Open to approved Users Only.</div>' +
      '<button class="ag-btn w" type="button" data-go="login">Log In</button><button class="ag-btn o" type="button" data-go="request">' + sv(P.addu) + 'Request Access</button>' +
      '<div class="ag-cap">Need help? <button type="button" data-help="1">Contact us</button> ' + sv(P.info) + '<div id="agHelp" style="display:none;margin-top:8px">Ask the Main Admin who shared this app with you.</div></div></div>'; }
    else if (state === 'login') body = backBtn('welcome') + doodle('book') + '<div style="margin-top:34px"><h1 style="font-size:36px">' + tt('Welcome', 'back') + '</h1><p class="ag-sub">Log in with your ' + (ph ? 'mobile number' : 'email') + ' and password.</p></div>' + seg() +
      '<form data-act="login" novalidate>' + idField() + pwField('Password', 'agPw', 'current-password') + '<button class="ag-link" type="button" data-go="forgot">Forgot password? <span style="font-size:20px;line-height:1">›</span></button>' +
      '<div class="ag-err" id="agErr"></div><div class="ag-low" style="padding-top:12px"><button class="ag-btn w" type="submit">Log In</button><div class="ag-cap">New here? <button type="button" data-go="request">Request access</button></div></div></form>';
    else if (state === 'request') body = backBtn('welcome') + doodle('doc') + '<div style="margin-top:22px"><h1 style="font-size:31px">' + tt('Request', 'access') + '</h1><p class="ag-sub" style="font-size:15.5px;max-width:330px">Fill in your details. An admin will check them and approve your request.</p></div>' + seg() +
      '<form data-act="signup" novalidate>' + fld('agName', 'Full name', 'user', inp('agName', 'text', 'name', 'Your full name', 80)) + idField() + pwField('Password', 'agPw', 'new-password') + pwField('Confirm password', 'agPw2', 'new-password') +
      '<div class="ag-lbl">' + sv(P.note) + 'Note for the admin (optional)</div><div class="ag-f" style="min-height:52px;padding:6px 16px"><div class="ag-fi"><textarea id="agNote" placeholder="Anything the admin should know (optional)" maxlength="300"></textarea></div></div>' +
      '<div class="ag-err" id="agErr"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send request</button><div class="ag-cap">' + sv(P.shield) + 'You’ll get access only after approval.</div></div></form>';
    else if (state === 'forgot') body = backBtn('login') + doodle('cap') + '<div style="margin-top:34px"><h1 style="font-size:34px">' + tt('Reset', 'password') + '</h1><p class="ag-sub">' + (ph ? 'Mobile logins cannot reset by themselves. Please ask the Main Admin to reset your password.' : 'Enter your email and we will send you a link to choose a new password.') + '</p></div>' + seg() +
      (ph ? '' : '<form data-act="forgot" novalidate>' + idField() + '<div class="ag-err" id="agErr"></div><div class="ag-ok" id="agOk"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send reset link</button></div></form>');
    else if (state === 'recover') body = doodle('cap') + '<div style="margin-top:96px"><h1>' + tt('New', 'password') + '</h1><p class="ag-sub">Pick a password of at least 8 characters.</p></div><form data-act="recover" novalidate style="margin-top:22px">' + pwField('New password', 'agPw', 'new-password') + '<div class="ag-err" id="agErr"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.shield) + 'Save password</button></div></form>';
    else if (state === 'waiting' || state === 'rejected' || state === 'approved' || state === 'blocked') { wave = ''; body = stBody(state, m); }
    else if (state === 'again' || state === 'none') body = (state === 'again' ? backBtn('rejected') : '') + doodle('doc') + '<div style="margin-top:' + (state === 'again' ? 22 : 96) + 'px"><h1>' + tt(state === 'again' ? 'Ask' : 'Request', state === 'again' ? 'again' : 'access') + '</h1><p class="ag-sub">' + (state === 'again' ? 'Send a new request to the Main Admin.' : 'This login has not asked for access yet. Send a request to the Main Admin.') + '</p></div>' +
      '<form data-act="again" novalidate style="margin-top:20px">' + fld('agName', 'Full name', 'user', inp('agName', 'text', 'name', 'Your full name', 80)) + '<div class="ag-lbl">' + sv(P.note) + 'Note for the admin (optional)</div><div class="ag-f" style="min-height:52px;padding:6px 16px"><div class="ag-fi"><textarea id="agNote" placeholder="Anything the admin should know (optional)" maxlength="300"></textarea></div></div><div class="ag-err" id="agErr"></div>' +
      '<div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send request</button>' + outBtn() + '</div></form>';
    else if (state === 'offline') body = '<svg class="ag-doodle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width=".9" stroke-linecap="round" stroke-linejoin="round">' + P.wifi + '</svg><div style="margin-top:96px"><h1>' + tt('No', 'connection') + '</h1><p class="ag-sub">Connect to the internet to check your access.</p></div><div class="ag-low"><button class="ag-btn w" type="button" id="agRetry">Try again</button>' + outBtn() + '</div>';
    d.classList.remove('gone');
    d.innerHTML = PAGE_ART + '<div class="ag-phone"><div class="ag-brand"><div class="ag-logo"><img src="icon-512-v2.png" alt=""></div><h1>' + tt('Study', 'Manager') + '</h1><div class="ag-tag">Your personal study library</div><div class="ag-cr">' + sv('<circle cx="12" cy="12" r="9.2"/><path d="M14.8 9.6a3.6 3.6 0 100 4.8"/>') + 'Kedar Patil</div><div class="ag-info">' + sv(P.lock) + 'Open to approved Users Only.</div></div><div class="ag-art" style="background-image:url(' + GATE_BG[state === 'welcome' ? 1 : (state === 'signup' || state === 'request' || state === 'again' || state === 'none') ? 3 : 2] + ')"></div><div class="ag-scr"><div class="ag-in">' + (state === 'welcome' ? '<div class="ag-dh"><h1>' + tt('Get', 'started') + '</h1><p class="ag-sub">Log in, or ask the admin for access.</p></div>' : '') + body + '</div></div></div>';
    if (prevState && prevState !== state && prevState !== 'checking') { const ni = d.querySelector('.ag-in'); if (ni) ni.classList.add('ag-swap'); }
    wire();
    if (['waiting', 'approved', 'blocked', 'rejected'].includes(state)) stWire();
    const r = gq('agRetry'); if (r) r.onclick = () => gateCheck(true);
    if (state === 'login') { try { if (localStorage.getItem('smKicked') === '1') { origRemove.call(localStorage, 'smKicked'); gErr('You were logged out here because this login was used on another device. Log in again to continue.'); } } catch (e) {} }
    if (state === 'blocked') { try { CloudDB.wipeDeviceCopy(); } catch (e) {} }
  }
  function hideGate() { if (!G.el) return; const e = G.el; e.classList.add('gone'); G.state = null; setTimeout(() => { if (G.el === e && e.classList.contains('gone')) { e.remove(); G.el = null; } }, 260); }
  const kickedFlag = () => { try { return localStorage.getItem('smKicked') === '1'; } catch (e) { return false; } };
  async function gateSubmit(act, btn) {
    const val = id => { const e = gq(id); return e ? e.value : ''; };
    const bad = (id, m) => { gErr(m); const f = gq(id + 'F') || gq(id).parentNode; if (f) f.classList.add('bad'); const i = gq(id); if (i) i.focus(); };
    const label = btn.textContent; const busy = t => { btn.disabled = !!t; btn.textContent = t || label; };
    try {
      if (act === 'login') {
        if (!val('agId').trim()) return bad('agId', G.mode === 'phone' ? 'Enter your mobile number.' : 'Enter your email.');
        if (!val('agPw')) return bad('agPw', 'Enter your password.');
        busy('Logging in...');
        try { origSet.call(localStorage, 'smNewLogin', '1'); } catch (e) {}
        try { await CloudDB.login(val('agId'), val('agPw'), G.mode); }
        catch (e) { busy(); try { origRemove.call(localStorage, 'smNewLogin'); } catch (x) {} const m = (e && e.message) || 'Login failed'; return gErr(/invalid|credential|incorrect|wrong/i.test(m) ? 'Wrong ' + (G.mode === 'phone' ? 'mobile number' : 'email') + ' or password. Please try again.' : m); }
      } else if (act === 'signup') {
        if (val('agName').trim().length < 2) return bad('agName', 'Enter your name.');
        let id; try { id = CloudDB.loginId(val('agId'), G.mode); } catch (e) { return bad('agId', e.message); }
        if (G.mode !== 'phone' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(id)) return bad('agId', 'Enter a valid email address.');
        if (val('agPw').length < 8) return bad('agPw', 'Choose a password of at least 8 characters.');
        if (val('agPw') !== val('agPw2')) return bad('agPw2', 'The two passwords do not match.');
        if (!online()) return gErr('Internet connection is required. Please connect and try again.');
        busy('Sending...');
        let out; try { out = await sb.functions.invoke('member-signup', { body: { name: val('agName'), id: val('agId'), mode: G.mode, password: val('agPw'), note: val('agNote') } }); } catch (e) { busy(); return gErr('Could not reach the server. Please try again.'); }
        let data = out && out.data;
        if (out && out.error && !data) { try { data = await out.error.context.json(); } catch (e) {} }
        if (!data || !data.ok) { busy(); return gErr(data && data.error === 'exists' ? 'This ' + (G.mode === 'phone' ? 'mobile number' : 'email') + ' already has a login. Please log in instead.' : (data && data.error) || 'Could not send the request. Please try again.'); }
        busy('Opening...');
        try { origSet.call(localStorage, 'smNewLogin', '1'); } catch (e) {}
        try { await CloudDB.login(val('agId'), val('agPw'), G.mode); } catch (e) { busy(); render('login'); gErr('Request sent. Please log in to see its status.', true); }
      } else if (act === 'again') {
        if (val('agName').trim().length < 2) return bad('agName', 'Enter your name.');
        busy('Sending...');
        const { data, error } = await sb.rpc('request_access', { p_name: val('agName'), p_note: val('agNote') });
        if (error) { busy(); return gErr(error.message || 'Could not send the request.'); }
        G.mem = data || G.mem; render((data && data.status) || 'waiting'); gateSave({ req: true, st: data && data.status });
      } else if (act === 'forgot') {
        const em = val('agId').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return bad('agId', 'Enter a valid email address.');
        if (!online()) return gErr('Internet connection is required. Please connect and try again.');
        busy('Sending...');
        const r = await sb.auth.resetPasswordForEmail(em, { redirectTo: location.origin + location.pathname });
        busy(); if (r.error) return gErr(/rate|seconds|too many/i.test(r.error.message || '') ? 'Please wait a minute before asking again.' : 'Could not send the link. Please try again.');
        gErr('If this email has a login, a reset link is on its way. Check your inbox.', true);
      } else if (act === 'recover') {
        if (val('agPw').length < 8) return bad('agPw', 'Choose a password of at least 8 characters.');
        busy('Saving...');
        const r = await sb.auth.updateUser({ password: val('agPw') });
        if (r.error) { busy(); return gErr(r.error.message || 'Could not save the password.'); }
        G.recovery = false; location.replace(location.pathname);
      }
    } catch (e) { busy(); gErr((e && e.message) || 'Something went wrong. Please try again.'); }
  }
  // this device's own id (the Main Admin's limit is on how many devices a member is signed in on)
  const DEV_KEY = 'smDevice';
  function deviceId() { try { let d = localStorage.getItem(DEV_KEY); if (!d) { d = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)); origSet.call(localStorage, DEV_KEY, d); } return d; } catch (e) { return 'unknown'; } }
  async function callMember() {
    const args = { p_device: deviceId() }; let fresh = false;
    try { fresh = localStorage.getItem('smNewLogin') === '1'; } catch (e) {}
    if (fresh) args.p_new = true;
    let r = await Promise.race([sb.rpc('my_member', args), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 5000))]);
    if (r && r.error && /function|not find|schema|candidate/i.test(r.error.message || '')) r = await sb.rpc('my_member');   // the server has no device limit yet
    if (fresh && r && !r.error) { try { origRemove.call(localStorage, 'smNewLogin'); } catch (e) {} }
    return r;
  }
  let gateBusy = false, gateTimer = null;
  async function gateCheck(show) {
    if (gateBusy) return; gateBusy = true;
    try {
      if (G.recovery) { if (G.state !== 'recover') render('recover'); return; }
      if (window._smLoggedOut) return;     // logged out on this page: the login screen stays exactly as it is until the next login reloads the app
      const c = gateRead(); let res = null;
      if (online()) {
        try { const r = await callMember(); if (r && !r.error && r.data) res = r.data; else if (r && r.error && /function|not find|schema/i.test(r.error.message || '')) res = { status: 'none', login_required: false }; } catch (e) {}
      }
      let req, st;
      if (res) { req = !!res.login_required; st = res.admin ? 'approved' : res.status; G.mem = res; gateSave({ req, st, admin: !!res.admin || CloudDB.isAdmin }); }
      else {
        // no answer from the server: use what this device knew, for up to 7 days
        const fresh = c && Date.now() - (c.t || 0) < 7 * 864e5;
        req = c ? !!c.req : false; st = c && fresh && (c.st === 'approved' || c.admin) && CloudDB.email ? 'approved' : null;
        if (req && !st) { if (!CloudDB.email) { if (!G.state || G.state === 'checking') render(kickedFlag() ? 'login' : 'welcome'); } else render('offline'); return; }
      }
      if (req && st === 'approved' && !CloudDB.isAdmin && res && res.device_ok === false) {
        try { origSet.call(localStorage, 'smKicked', '1'); } catch (e) {}
        CloudDB.logout(); return;
      }
      if (!req || CloudDB.isAdmin || st === 'approved') { const was = G.state; if (was === 'approved' && G.mem && G.mem.status === 'approved') return; if (G.mem && G.mem.status === 'approved' && was === 'waiting' && CloudDB.email) { render('approved'); return; } if (G.mem && G.mem.status === 'approved' && ['rejected', 'again', 'none', 'blocked'].includes(was) && CloudDB.email) { location.reload(); return; } hideGate(); return; }
      if (!CloudDB.email) { if (!['welcome', 'login', 'request', 'forgot'].includes(G.state)) render(kickedFlag() ? 'login' : 'welcome'); return; }
      if ((st === 'none' || !st) && online() && G.state !== 'again') {
        // a login that no longer exists (the Main Admin removed the member): sign this device out
        try { const u = await Promise.race([sb.auth.getUser(), new Promise(r => setTimeout(() => r(null), 4000))]); if (u && u.error && /not found|invalid|sub claim|does not exist/i.test(u.error.message || '')) { CloudDB.logout(); return; } } catch (e) {}
      }
      const next = st === 'pending' ? 'waiting' : st === 'rejected' ? 'rejected' : st === 'blocked' ? 'blocked' : 'none';
      if (G.state === 'again' && next === 'rejected') return;           // the person is typing a new request: do not interrupt
      if (G.state !== next || next === 'rejected') render(next);
    } finally { gateBusy = false; }
  }
  CloudDB.gateCheck = gateCheck;
  // start: if this device knows the switch is on, cover the app at once (no flash of the library), then confirm with the server
  (function () {
    const c = gateRead();
    const go = () => { if (G.recovery) { render('recover'); } else if (c && c.req && !(c.admin || (c.st === 'approved' && Date.now() - (c.t || 0) < 7 * 864e5))) render('checking'); else if (!c && online()) render('checking'); };   // brand-new device: it does not know yet whether a login is needed, so show the neutral cover (never an empty library) until the server answers
    go();
    if (typeof sb.auth.onAuthStateChange === 'function') sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY') { G.recovery = true; gateCheck(); } });
    gateTimer = setInterval(() => { if (document.visibilityState === 'visible' && !(CloudDB.holdAuth)) gateCheck(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') gateCheck(); });
  })();

  document.addEventListener('DOMContentLoaded', () => { injectUi(); if (!online()) setTimeout(() => flashPill('Offline - showing saved data', 3500), 700); });
})();
