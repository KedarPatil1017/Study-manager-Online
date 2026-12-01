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
  const BUCKET       = 'materials';
  const MAX_FILE     = 50 * 1024 * 1024;
  const UPLOAD_PARALLEL = 4;
  const FILE_CACHE   = 'sm-files-v1';
  // localStorage keys the app uses for shared settings (titles, icons, subject order)
  const SYNC_KEYS = ['subjectsOrder', 'materialsIconData', 'headerIconData', 'homePageTitle', 'materialsPageTitle'];

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  const CloudDB = { sb, isAdmin: false, email: null, ready: false, onChange: null, FILE_CACHE };
  window.CloudDB = CloudDB;

  const origSet = Storage.prototype.setItem;
  const origRemove = Storage.prototype.removeItem;

  // ── helpers ───────────────────────────────────────────────────────────────
  const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const pubUrl = path => SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/');
  const PUB_PREFIX = SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/';
  const pathFromUrl = u => (typeof u === 'string' && u.startsWith(PUB_PREFIX)) ? decodeURIComponent(u.slice(PUB_PREFIX.length)) : null;
  const isData = s => typeof s === 'string' && s.startsWith('data:');
  const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic' };
  const toBlob = async dataUrl => (await fetch(dataUrl)).blob();
  const fail = msg => { const e = new Error(msg); e.name = 'CloudError'; return e; };
  const mb = n => (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
  const online = () => navigator.onLine !== false;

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
      '#cloudProg .cp-fill{height:100%;width:0;background:#4fc3f7;transition:width .25s ease}' +
      '#cloudProg.err .cp-fill{background:#ef5350}' +
      '#cloudOffline{position:fixed;bottom:calc(68px + env(safe-area-inset-bottom,0px));left:50%;transform:translateX(-50%);z-index:20000;background:#2a2a2a;border:1px solid #444;color:#ffcc80;font-size:.78rem;padding:6px 14px;border-radius:999px;display:none;pointer-events:none;white-space:nowrap}' +
      '.cloud-modal-body{font-size:.88rem;color:#ddd}' +
      '.cloud-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #2a2a2a}' +
      '.cloud-row:last-child{border-bottom:none}' +
      '.cloud-row .cr-main{flex:1;min-width:0}' +
      '.cloud-row .cr-title{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.cloud-row .cr-sub{font-size:.75rem;color:#888;margin-top:2px}' +
      '.cloud-btn{background:#4fc3f7;color:#000;border:none;border-radius:8px;padding:8px 12px;font-weight:600;font-size:.8rem;cursor:pointer;font-family:inherit;white-space:nowrap}' +
      '.cloud-btn.ghost{background:#2a2a2a;color:#ddd}' +
      '.cloud-btn:disabled{opacity:.5;cursor:default}' +
      '.cloud-pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:.78rem;background:#111;border:1px solid #2a2a2a;border-radius:8px;padding:10px;max-height:46vh;overflow:auto;color:#ddd}';
    document.head.appendChild(st);
    const p = document.createElement('div');
    p.id = 'cloudProg';
    p.innerHTML = '<div class="cp-top"><span id="cpText"></span><span id="cpPct"></span></div><div class="cp-bar"><div class="cp-fill" id="cpFill"></div></div>';
    document.body.appendChild(p);
    const o = document.createElement('div');
    o.id = 'cloudOffline';
    o.textContent = 'Offline - showing saved data';
    document.body.appendChild(o);
    refreshOfflinePill();
  }
  function refreshOfflinePill() {
    const o = document.getElementById('cloudOffline');
    if (o) o.style.display = online() ? 'none' : 'block';
  }
  window.addEventListener('online', () => { refreshOfflinePill(); bgSync(); });
  window.addEventListener('offline', refreshOfflinePill);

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

  async function uploadData(dataUrl, folder) {
    prog.total++; progRender();
    await upAcquire();
    try {
      const blob = await toBlob(dataUrl);
      if (blob.size > MAX_FILE) throw fail('File is larger than 50 MB (' + Math.round(blob.size / 1048576) + ' MB). Compress it and try again.');
      const ext = EXT[blob.type] || (blob.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
      const path = folder + '/' + rand() + '.' + ext;
      const { error } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || 'application/octet-stream', upsert: false, cacheControl: '31536000' });
      if (error) throw fail('Upload failed: ' + error.message);
      prog.done++; prog.bytes += blob.size; progRender();
      return { path, size: blob.size };
    } catch (e) {
      prog.failed++; progRender();
      throw e;
    } finally { upRelease(); }
  }
  const removeFiles = paths => {
    paths = (paths || []).filter(Boolean);
    if (paths.length) sb.storage.from(BUCKET).remove(paths).catch(() => {});
  };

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
      createdAt: r.created_at, subjectInfo: r.subject_info, categoryInfo: r.category_info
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
    if (syncing || pendingWrites > 0 || !online() || !CloudDB.ready) return;
    syncing = true;
    try { if (await loadCaches()) fireChange(); } catch (e) { /* offline or server busy: keep what we have */ }
    finally { syncing = false; }
  }
  CloudDB.sync = bgSync;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') bgSync(); });
  setInterval(() => { if (document.visibilityState === 'visible') bgSync(); }, 60000);

  // ── settings sync (titles, icons, subject order) ──────────────────────────
  const pushTimers = {};
  function pushSetting(key, value) {
    if (!CloudDB.isAdmin) return;
    clearTimeout(pushTimers[key]);
    pushTimers[key] = setTimeout(async () => {
      const { error } = await sb.from('settings').upsert({ key, value: value === null ? null : { v: value } });
      if (error) console.warn('[cloud] settings not saved:', key, error.message);
    }, 500);
  }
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
      const cur = localStorage.getItem(r.key);
      if (r.value && typeof r.value.v === 'string') { if (cur !== r.value.v) { origSet.call(localStorage, r.key, r.value.v); changed = true; } }
      else if (cur !== null) { origRemove.call(localStorage, r.key); changed = true; }
    });
    try { origSet.call(localStorage, 'smSettingsSeen', '1'); } catch (e) {}
    return changed;
  }

  let preloadPromise = null;
  CloudDB.preload = function () {
    if (!preloadPromise) preloadPromise = (async () => {
      try {
        const { data: { session } } = await sb.auth.getSession();
        CloudDB.email = session && session.user ? (session.user.email || '').toLowerCase() : null;
        CloudDB.isAdmin = CloudDB.email === ADMIN_EMAIL;
      } catch (e) { CloudDB.isAdmin = false; }
      document.documentElement.classList.toggle('visitor', !CloudDB.isAdmin);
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

  CloudDB.login = async (email, password) => {
    const { error } = await sb.auth.signInWithPassword({ email: String(email).trim(), password });
    if (error) throw error;
    location.reload();
  };
  CloudDB.logout = async () => { await sb.auth.signOut(); location.reload(); };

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
    abort() { this._abort(fail('Transaction aborted')); }
    _begin() { this._inflight++; }
    _end() {
      this._inflight--;
      if (this._inflight > 0 || this._done) return;
      setTimeout(async () => {
        if (this._inflight > 0 || this._done) return;
        this._done = true;
        if (this._needBump) { try { await sb.rpc('bump_sequences'); } catch (e) {} }
        if (this.oncomplete) try { this.oncomplete({ target: this }); } catch (e) { console.error(e); }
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
        if (this.name === 'subjects' && isData(rec.image)) prep = uploadData(rec.image, 'covers');
        else if (this.name === 'content' && rec.type !== 'text' && isData(rec.content)) prep = uploadData(rec.content, 'files/' + rec.subjectId);
        if (prep) prep.catch(() => {});
      }
      return this._req(() => enqueue(() => (this.name === 'subjects' ? putSubject(rec, isAdd, tx, prep) : putContent(rec, isAdd, tx, prep))), true);
    }
    async _delete(id) {
      if (this.name === 'subjects') {
        const paths = [(meta.subjects.get(id) || {}).path];
        content.forEach(c => { if (c.subjectId === id) paths.push((meta.content.get(c.id) || {}).path); });
        const { error } = await sb.from('subjects').delete().eq('id', id);
        if (error) throw fail('Could not delete: ' + error.message);
        subjects.delete(id); meta.subjects.delete(id);
        [...content.values()].forEach(c => { if (c.subjectId === id) { content.delete(c.id); meta.content.delete(c.id); } });
        removeFiles(paths);
      } else {
        const path = (meta.content.get(id) || {}).path;
        const { error } = await sb.from('content').delete().eq('id', id);
        if (error) throw fail('Could not delete: ' + error.message);
        content.delete(id); meta.content.delete(id);
        removeFiles([path]);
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
    const { id, title, subtitle, image, createdAt, subjectInfo, categoryInfo, ...extra } = rec;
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
      const { data, error } = await sb.from('subjects').insert(row).select('*').single();
      if (error) { if (isData(image)) removeFiles([path]); throw fail('Could not save subject: ' + error.message); }
      subjects.set(data.id, subjectFromRow(data)); newId = data.id;
    } else {
      if (!subjects.has(id)) tx._needBump = true;
      const { data, error } = await sb.from('subjects').upsert(Object.assign({ id }, row)).select('*').single();
      if (error) { if (isData(image)) removeFiles([path]); throw fail('Could not save subject: ' + error.message); }
      subjects.set(id, subjectFromRow(data));
    }
    if (oldPath && oldPath !== path) removeFiles([oldPath]);
    return newId;
  }

  async function putContent(rec, isAdd, tx, prep) {
    const { id, subjectId, type, content: body, name, order, createdAt, ...extra } = rec;
    const old = id !== undefined ? meta.content.get(id) : null;
    const oldPath = old ? old.path : null;
    let path = null, size = old ? old.size : 0, text = null;
    const uploaded = type !== 'text' && isData(body);
    if (type === 'text') { text = body == null ? '' : String(body); size = text.length; }
    else if (uploaded) { const up = await prep; path = up.path; size = up.size; }
    else if (body) path = pathFromUrl(body) || oldPath;
    const row = {
      subject_id: subjectId, type, name: name ?? null, text_body: text, file_path: path, size_bytes: size,
      sort_order: order ?? 0, created_at: createdAt || new Date().toISOString(), extra
    };
    let newId = id;
    if (id === undefined || id === null) {
      const { data, error } = await sb.from('content').insert(row).select('*').single();
      if (error) { if (uploaded) removeFiles([path]); throw fail('Could not save: ' + error.message); }
      content.set(data.id, contentFromRow(data)); newId = data.id;
    } else {
      if (!content.has(id)) tx._needBump = true;
      const { data, error } = await sb.from('content').upsert(Object.assign({ id }, row)).select('*').single();
      if (error) { if (uploaded) removeFiles([path]); throw fail('Could not save: ' + error.message); }
      content.set(id, contentFromRow(data));
    }
    if (oldPath && oldPath !== path) removeFiles([oldPath]);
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
    try { await loadCaches(); }
    catch (e) {
      throw fail(online() ? 'Could not load the library: ' + (e && e.message || e) : 'You are offline and this device has no saved copy yet. Open the app once with internet first.');
    }
    CloudDB.ready = true;
    return fakeDb;
  };

  // ── offline storage: save files on this device ───────────────────────────
  const filesOf = sid => {
    const out = [];
    content.forEach(c => { if (c.subjectId === sid && c.type !== 'text' && c.content) out.push({ url: c.content, size: (meta.content.get(c.id) || {}).size || 0 }); });
    const s = subjects.get(sid);
    if (s && s.image && /^https?:/.test(s.image)) out.push({ url: s.image, size: 0 });
    return out;
  };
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
      rows.push({ id: s.id, title: s.title, files: files.length, saved, bytes, savedBytes });
    }
    return rows;
  };
  CloudDB.saveOffline = async function (ids, onProgress) {
    if (!online()) throw fail('You are offline.');
    const cache = await cacheOpen();
    if (!cache) throw fail('This browser cannot store files for offline use.');
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
    const list = [];
    ids.forEach(id => filesOf(id).forEach(f => list.push(f)));
    let done = 0, failed = 0, i = 0;
    const worker = async () => {
      while (i < list.length) {
        const f = list[i++];
        try {
          if (!(await cache.match(f.url))) {
            const res = await fetch(f.url, { mode: 'cors' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            await cache.put(f.url, res);
          }
        } catch (e) { failed++; }
        done++;
        if (onProgress) onProgress(done, list.length, failed);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { total: list.length, failed };
  };
  CloudDB.clearOffline = async function () { if ('caches' in window) await caches.delete(FILE_CACHE); };

  // ── data check: counts, files really on the server, comparison with a backup ──
  CloudDB.check = async function (backupFile, onProgress) {
    const lines = [];
    const sRows = [...subjects.values()], cRows = [...content.values()];
    const byType = {}; cRows.forEach(c => { byType[c.type] = (byType[c.type] || 0) + 1; });
    let bytes = 0; meta.content.forEach(m => { bytes += m.size || 0; });
    lines.push('On the server now:');
    lines.push('  Subjects: ' + sRows.length);
    lines.push('  Content items: ' + cRows.length + '  (' + Object.keys(byType).map(k => k + ': ' + byType[k]).join(', ') + ')');
    lines.push('  Total file size: ' + mb(bytes));

    const files = cRows.filter(c => c.type !== 'text');
    const missing = []; let n = 0, i = 0;
    const worker = async () => {
      while (i < files.length) {
        const c = files[i++];
        let ok = false;
        if (c.content) { try { const r = await fetch(c.content, { method: 'HEAD', cache: 'no-store' }); ok = r.ok; } catch (e) { ok = false; } }
        if (!ok) missing.push(c);
        n++; if (onProgress) onProgress('Checking files ' + n + ' / ' + files.length);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    lines.push('');
    lines.push(missing.length ? 'FILES MISSING OR UNREACHABLE: ' + missing.length : 'All ' + files.length + ' files are present and reachable.');
    missing.slice(0, 25).forEach(c => lines.push('  - ' + (c.name || '(no name)') + '  [' + ((subjects.get(c.subjectId) || {}).title || 'subject ' + c.subjectId) + ']'));
    if (missing.length > 25) lines.push('  ... and ' + (missing.length - 25) + ' more');

    if (backupFile) {
      if (onProgress) onProgress('Reading the backup file...');
      let payload;
      try { payload = JSON.parse(await backupFile.text()); } catch (e) { lines.push('', 'Backup file could not be read as JSON.'); return lines.join('\n'); }
      if (!payload || !Array.isArray(payload.subjects) || !Array.isArray(payload.content)) { lines.push('', 'This file is not a Study Manager backup.'); return lines.join('\n'); }
      const title = id => ((payload.subjects.find(s => s.id === id) || {}).title || '').trim().toLowerCase();
      const keyOf = (t, c) => t + '|' + c.type + '|' + String(c.name || '').trim().toLowerCase();
      const serverSubjects = new Set(sRows.map(s => String(s.title || '').trim().toLowerCase()));
      const serverKeys = new Map();
      cRows.forEach(c => { const k = keyOf(String((subjects.get(c.subjectId) || {}).title || '').trim().toLowerCase(), c); serverKeys.set(k, (serverKeys.get(k) || 0) + 1); });
      const missSubj = payload.subjects.filter(s => !serverSubjects.has(String(s.title || '').trim().toLowerCase()));
      const missItems = []; const seen = new Map();
      payload.content.forEach(c => {
        const k = keyOf(title(c.subjectId), c);
        const used = (seen.get(k) || 0) + 1; seen.set(k, used);
        if ((serverKeys.get(k) || 0) < used) missItems.push(c);
      });
      lines.push('', 'Compared with the backup file:');
      lines.push('  Backup has ' + payload.subjects.length + ' subjects and ' + payload.content.length + ' content items.');
      lines.push(missSubj.length ? '  Subjects NOT on the server: ' + missSubj.length : '  Every subject in the backup is on the server.');
      missSubj.slice(0, 15).forEach(s => lines.push('    - ' + s.title));
      lines.push(missItems.length ? '  Items NOT on the server: ' + missItems.length : '  Every content item in the backup is on the server.');
      missItems.slice(0, 25).forEach(c => lines.push('    - ' + (c.name || '(no name)') + '  [' + (title(c.subjectId) || '?') + ']'));
      if (missItems.length > 25) lines.push('    ... and ' + (missItems.length - 25) + ' more');
    }
    return lines.join('\n');
  };

  // ── small dialogs for Offline storage and Data check ─────────────────────
  function modal(id, title, bodyHtml) {
    let m = document.getElementById(id);
    if (!m) {
      m = document.createElement('div');
      m.className = 'modal'; m.id = id;
      m.addEventListener('click', e => { if (e.target === m) m.classList.remove('show'); });
      m.innerHTML = '<div class="modal-content" style="max-width:480px"><div class="modal-header"><h2 class="modal-title"></h2><button class="close-btn" aria-label="Close"><i class="fas fa-times"></i><span style="display:none">x</span></button></div><div class="cloud-modal-body"></div></div>';
      m.querySelector('.close-btn').addEventListener('click', () => m.classList.remove('show'));
      document.body.appendChild(m);
    }
    m.querySelector('.modal-title').textContent = title;
    m.querySelector('.cloud-modal-body').innerHTML = bodyHtml;
    m.classList.add('show');
    return m;
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const CloudUI = window.CloudUI = {};
  CloudUI.openOffline = async function () {
    injectUi();
    const m = modal('cloudOfflineModal', 'Offline storage', '<div class="cr-sub">Loading...</div>');
    const body = m.querySelector('.cloud-modal-body');
    const render = async () => {
      const rows = await CloudDB.offlineInfo();
      const totB = rows.reduce((a, r) => a + r.bytes, 0), savB = rows.reduce((a, r) => a + r.savedBytes, 0);
      body.innerHTML =
        '<p class="cr-sub" style="margin-bottom:10px;line-height:1.5">Save files on this device so they open without internet. Files you open are also kept automatically.</p>' +
        '<div class="cloud-row"><div class="cr-main"><div class="cr-title">Everything</div><div class="cr-sub">' + rows.length + ' subjects, ' + mb(totB) + ' - saved here: ' + mb(savB) + '</div></div>' +
        '<button class="cloud-btn" data-all="1">Save all</button></div>' +
        rows.map(r => '<div class="cloud-row"><div class="cr-main"><div class="cr-title">' + esc(r.title) + '</div><div class="cr-sub">' +
          (r.files ? (r.saved >= r.files ? 'Saved (' + r.files + ' files)' : r.saved + ' of ' + r.files + ' files saved') + (r.bytes ? ' - ' + mb(r.bytes) : '') : 'No files') +
          '</div></div>' + (r.files && r.saved < r.files ? '<button class="cloud-btn ghost" data-id="' + r.id + '">Save</button>' : '') + '</div>').join('') +
        '<div style="margin-top:14px;display:flex;gap:10px;justify-content:space-between;align-items:center"><span id="cloudOffStatus" class="cr-sub"></span><button class="cloud-btn ghost" data-clear="1">Remove saved files</button></div>';
      const status = body.querySelector('#cloudOffStatus');
      const run = async ids => {
        body.querySelectorAll('button').forEach(b => b.disabled = true);
        try {
          const res = await CloudDB.saveOffline(ids, (d, t, f) => { status.textContent = 'Saving ' + d + ' of ' + t + (f ? ' (' + f + ' failed)' : '') + '...'; });
          status.textContent = res.failed ? 'Finished with ' + res.failed + ' failed file(s). Try again.' : 'Saved.';
        } catch (e) { status.textContent = e.message; }
        setTimeout(render, 900);
      };
      body.querySelector('[data-all]').onclick = () => run(rows.map(r => r.id));
      body.querySelectorAll('[data-id]').forEach(b => b.onclick = () => run([Number(b.dataset.id)]));
      body.querySelector('[data-clear]').onclick = async () => { await CloudDB.clearOffline(); render(); };
    };
    render();
  };
  CloudUI.openCheck = function () {
    injectUi();
    const m = modal('cloudCheckModal', 'Check data',
      '<p class="cr-sub" style="margin-bottom:10px;line-height:1.5">Counts what is on the server and checks that every file can be reached. Optionally choose a backup file to compare with.</p>' +
      '<input type="file" id="cloudCheckFile" accept=".json,application/json" style="margin-bottom:12px;max-width:100%;color:#ddd">' +
      '<div><button class="cloud-btn" id="cloudCheckGo">Run check</button></div><div id="cloudCheckOut" style="margin-top:12px"></div>');
    const out = m.querySelector('#cloudCheckOut'), go = m.querySelector('#cloudCheckGo');
    go.onclick = async () => {
      go.disabled = true; out.innerHTML = '<div class="cr-sub" id="cloudCheckStatus">Starting...</div>';
      try { await CloudDB.refresh(); } catch (e) {}
      try {
        const file = m.querySelector('#cloudCheckFile').files[0] || null;
        const text = await CloudDB.check(file, s => { const el = m.querySelector('#cloudCheckStatus'); if (el) el.textContent = s; });
        out.innerHTML = '<div class="cloud-pre">' + esc(text) + '</div>';
      } catch (e) { out.innerHTML = '<div class="cloud-pre">Check failed: ' + esc(e.message || e) + '</div>'; }
      go.disabled = false;
    };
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

  document.addEventListener('DOMContentLoaded', injectUi);
})();
