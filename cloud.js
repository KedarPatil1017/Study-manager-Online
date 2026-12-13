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
  async function loadCaches() {
    const [s, c] = await Promise.all([fetchAll('subjects', 'id'), fetchAll('content', 'id')]);
    const sig = JSON.stringify([s, c]);
    const changed = sig !== lastSig;
    applyRows(s, c); lastSig = sig;
    if (changed) snapPut({ subjects: s, content: c, ts: Date.now() });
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
    try { origRemove.call(localStorage, GATE_KEY); } catch (e) {}
  }
  CloudDB.wipeDeviceCopy = wipeDeviceCopy;
  CloudDB.logout = async () => {
    loggingOut = true;
    try { const g = gateRead(); if (g && g.req && !g.admin && !CloudDB.isAdmin) await wipeDeviceCopy(); } catch (e) {}
    try { swSend(null); } catch (e) {}
    // show the logged-out screen at once and clear every overlay, so nothing dim or black is left on screen while the login is cleared
    try {
      ['confirmDialog', 'infoDialog', 'adminLoginModal'].forEach(id => { const e = document.getElementById(id); if (e) e.classList.remove('show', 'hiding'); });
      const dr = document.getElementById('sideDrawer'), ov = document.getElementById('drawerOverlay'); if (dr) dr.classList.remove('open'); if (ov) ov.classList.remove('open');
      CloudDB.email = null; applyRole({ kind: 'visitor' });
      fireChange(); window.dispatchEvent(new CustomEvent('cloud-role', { detail: { role: { kind: 'visitor' } } }));
    } catch (e) { /* the reload below still finishes the job */ }
    try { await Promise.race([sb.auth.signOut({ scope: 'local' }), new Promise(r => setTimeout(r, 1500))]); } catch (e) { /* ignore: we wipe it ourselves below */ }
    wipeLocalLogin();      // even if the server could not be reached, this device is logged out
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
      applyRows(snap.subjects, snap.content);
      lastSig = JSON.stringify([snap.subjects, snap.content]);
      CloudDB.ready = true;
      CloudDB.fromSavedCopy = true;
      setTimeout(bgSync, 50);
      return fakeDb;
    }
    try { await Promise.race([loadCaches(), new Promise((_, rj) => setTimeout(() => rj(new Error('The server is taking too long. Pull to refresh or try again.')), 20000))]); }
    catch (e) {
      throw fail(online() ? 'Could not load the library: ' + (e && e.message || e) : 'You are offline and this device has no saved copy yet. Open the app once with internet first.');
    }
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
    '#accessGate *{box-sizing:border-box}',
    '#accessGate .ag-bg{display:none}',
    '#accessGate .ag-phone{position:relative;width:100%;height:100%;background:#000;overflow:hidden}',
    '@media (min-width:700px) and (max-width:899px){#accessGate .ag-bg{display:block;position:absolute;inset:0;width:100%;height:100%}#accessGate .ag-phone{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:430px;height:min(860px,94vh);border-radius:52px;border:3px solid #4a4a4f;box-shadow:0 0 0 2px #1c1c1e,0 30px 80px rgba(0,0,0,.75),0 0 60px rgba(255,255,255,.05)}}',
    '#accessGate .ag-art{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}',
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
    '#accessGate .ag-art,#accessGate .ag-doodle{display:none}',
    '#accessGate .ag-brand{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;position:relative;flex:0 0 44%;padding:36px;background:radial-gradient(120% 90% at 20% 0%,#232326 0%,#0e0e10 60%);border-right:1px solid #222226}',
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
    root.querySelectorAll('[data-go]').forEach(b => b.onclick = () => render(b.dataset.go));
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
        catch (e) { render('waiting'); const mg = gq('stMsg'); if (mg) mg.textContent = 'Could not cancel the request. Please try again.'; }
      };
    };
  }
  function render(state) {
    G.state = state; const d = gateDom(), m = G.mem || {}; let body = '', wave = 'lo';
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
      '<div class="ag-lbl">' + sv(P.note) + 'Note for the admin (optional)</div><div class="ag-f" style="min-height:52px;padding:6px 16px"><div class="ag-fi"><textarea id="agNote" placeholder="e.g. Class 12, Goa" maxlength="300"></textarea></div></div>' +
      '<div class="ag-err" id="agErr"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send request</button><div class="ag-cap">' + sv(P.shield) + 'You’ll get access only after approval.</div></div></form>';
    else if (state === 'forgot') body = backBtn('login') + doodle('cap') + '<div style="margin-top:34px"><h1 style="font-size:34px">' + tt('Reset', 'password') + '</h1><p class="ag-sub">' + (ph ? 'Mobile logins cannot reset by themselves. Please ask the Main Admin to reset your password.' : 'Enter your email and we will send you a link to choose a new password.') + '</p></div>' + seg() +
      (ph ? '' : '<form data-act="forgot" novalidate>' + idField() + '<div class="ag-err" id="agErr"></div><div class="ag-ok" id="agOk"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send reset link</button></div></form>');
    else if (state === 'recover') body = doodle('cap') + '<div style="margin-top:96px"><h1>' + tt('New', 'password') + '</h1><p class="ag-sub">Pick a password of at least 8 characters.</p></div><form data-act="recover" novalidate style="margin-top:22px">' + pwField('New password', 'agPw', 'new-password') + '<div class="ag-err" id="agErr"></div><div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.shield) + 'Save password</button></div></form>';
    else if (state === 'waiting' || state === 'rejected' || state === 'approved' || state === 'blocked') { wave = ''; body = stBody(state, m); }
    else if (state === 'again' || state === 'none') body = (state === 'again' ? backBtn('rejected') : '') + doodle('doc') + '<div style="margin-top:' + (state === 'again' ? 22 : 96) + 'px"><h1>' + tt(state === 'again' ? 'Ask' : 'Request', state === 'again' ? 'again' : 'access') + '</h1><p class="ag-sub">' + (state === 'again' ? 'Send a new request to the Main Admin.' : 'This login has not asked for access yet. Send a request to the Main Admin.') + '</p></div>' +
      '<form data-act="again" novalidate style="margin-top:20px">' + fld('agName', 'Full name', 'user', inp('agName', 'text', 'name', 'Your full name', 80)) + '<div class="ag-lbl">' + sv(P.note) + 'Note for the admin (optional)</div><div class="ag-f" style="min-height:52px;padding:6px 16px"><div class="ag-fi"><textarea id="agNote" placeholder="e.g. Class 12, Goa" maxlength="300"></textarea></div></div><div class="ag-err" id="agErr"></div>' +
      '<div class="ag-low" style="padding-top:8px"><button class="ag-btn w" type="submit">' + sv(P.send) + 'Send request</button>' + outBtn() + '</div></form>';
    else if (state === 'offline') body = '<svg class="ag-doodle" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width=".9" stroke-linecap="round" stroke-linejoin="round">' + P.wifi + '</svg><div style="margin-top:96px"><h1>' + tt('No', 'connection') + '</h1><p class="ag-sub">Connect to the internet to check your access.</p></div><div class="ag-low"><button class="ag-btn w" type="button" id="agRetry">Try again</button>' + outBtn() + '</div>';
    d.classList.remove('gone');
    d.innerHTML = PAGE_ART + '<div class="ag-phone"><div class="ag-brand"><div class="ag-logo"><img src="icon-512-v2.png" alt=""></div><h1>' + tt('Study', 'Manager') + '</h1><div class="ag-tag">Your personal study library</div><div class="ag-cr">' + sv('<circle cx="12" cy="12" r="9.2"/><path d="M14.8 9.6a3.6 3.6 0 100 4.8"/>') + 'Kedar Patil</div><div class="ag-info">' + sv(P.lock) + 'Open to approved Users Only.</div></div><svg class="ag-art" viewBox="0 0 432 884" preserveAspectRatio="none">' + (G.art || '') + (WAVES[wave] || '') + '</svg><div class="ag-scr"><div class="ag-in">' + (state === 'welcome' ? '<div class="ag-dh"><h1>' + tt('Get', 'started') + '</h1><p class="ag-sub">Log in, or ask the admin for access.</p></div>' : '') + body + '</div></div></div>';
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
    const go = () => { if (G.recovery) { render('recover'); } else if (c && c.req && !(c.admin || (c.st === 'approved' && Date.now() - (c.t || 0) < 7 * 864e5))) render('checking'); };
    go();
    if (typeof sb.auth.onAuthStateChange === 'function') sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY') { G.recovery = true; gateCheck(); } });
    gateTimer = setInterval(() => { if (document.visibilityState === 'visible' && !(CloudDB.holdAuth)) gateCheck(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') gateCheck(); });
  })();

  document.addEventListener('DOMContentLoaded', () => { injectUi(); if (!online()) setTimeout(() => flashPill('Offline - showing saved data', 3500), 700); });
})();
