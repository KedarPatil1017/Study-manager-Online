/* Study Manager Online - cloud data layer
 *
 * Makes Supabase look like the local IndexedDB the app was written for, so the
 * existing app code keeps working unchanged. Visitors can read; only the admin
 * account can write (enforced by Supabase row-level security, not just by this file).
 *
 *   subjects  -> table public.subjects
 *   content   -> table public.content   (files live in the public "materials" bucket,
 *                                         records carry the file's public URL as .content)
 *   pdfThumbs -> a small local IndexedDB (device cache only, regenerated when missing)
 */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://zljjldkcwzhszajioelb.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_m7AzH_z5XszRXlxw8J82TA_JBpezsSC';
  const ADMIN_EMAIL  = 'kedarp8494@gmail.com';
  const BUCKET       = 'materials';
  const MAX_FILE     = 50 * 1024 * 1024;
  // localStorage keys the app uses for shared settings (titles, icons, subject order)
  const SYNC_KEYS = ['subjectsOrder', 'materialsIconData', 'headerIconData', 'homePageTitle', 'materialsPageTitle'];

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  const CloudDB = { sb, isAdmin: false, email: null, ready: false };
  window.CloudDB = CloudDB;

  const origSet = Storage.prototype.setItem;
  const origRemove = Storage.prototype.removeItem;

  // ── helpers ───────────────────────────────────────────────────────────────
  const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const pubUrl = path => SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/');
  const PUB_PREFIX = SUPABASE_URL + '/storage/v1/object/public/' + BUCKET + '/';
  const pathFromUrl = u => (typeof u === 'string' && u.startsWith(PUB_PREFIX)) ? decodeURIComponent(u.slice(PUB_PREFIX.length)).split('/').map(x => x).join('/') : null;
  const isData = s => typeof s === 'string' && s.startsWith('data:');
  const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic' };
  const toBlob = async dataUrl => (await fetch(dataUrl)).blob();
  const fail = msg => { const e = new Error(msg); e.name = 'CloudError'; return e; };

  async function uploadData(dataUrl, folder) {
    const blob = await toBlob(dataUrl);
    if (blob.size > MAX_FILE) throw fail('File is larger than 50 MB (' + Math.round(blob.size / 1048576) + ' MB). Compress it and try again.');
    const ext = EXT[blob.type] || (blob.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
    const path = folder + '/' + rand() + '.' + ext;
    const { error } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || 'application/octet-stream', upsert: false, cacheControl: '31536000' });
    if (error) throw fail('Upload failed: ' + error.message);
    return { path, size: blob.size };
  }
  const removeFiles = paths => {
    paths = (paths || []).filter(Boolean);
    if (paths.length) sb.storage.from(BUCKET).remove(paths).catch(() => {});
  };

  // ── caches ────────────────────────────────────────────────────────────────
  const subjects = new Map(); // id -> record (app shape)
  const content  = new Map();
  const meta     = { subjects: new Map(), content: new Map() }; // id -> {path, size}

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
  async function loadCaches() {
    const [s, c] = await Promise.all([fetchAll('subjects', 'id'), fetchAll('content', 'id')]);
    subjects.clear(); content.clear();
    s.forEach(r => subjects.set(r.id, subjectFromRow(r)));
    c.forEach(r => content.set(r.id, contentFromRow(r)));
  }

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

  let preloadPromise = null;
  CloudDB.preload = function () {
    if (!preloadPromise) preloadPromise = (async () => {
      try {
        const { data: { session } } = await sb.auth.getSession();
        CloudDB.email = session && session.user ? (session.user.email || '').toLowerCase() : null;
        CloudDB.isAdmin = CloudDB.email === ADMIN_EMAIL;
      } catch (e) { CloudDB.isAdmin = false; }
      document.documentElement.classList.toggle('visitor', !CloudDB.isAdmin);
      try {
        const { data } = await sb.from('settings').select('*');
        (data || []).forEach(r => {
          if (!SYNC_KEYS.includes(r.key)) return;
          if (r.value && typeof r.value.v === 'string') origSet.call(localStorage, r.key, r.value.v);
          else origRemove.call(localStorage, r.key);
        });
      } catch (e) { console.warn('[cloud] settings not loaded', e); }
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
      loadCaches().catch(() => {}); // drop optimistic changes that did not reach the server
      if (this.onerror) try { this.onerror({ target: this }); } catch (e) {}
      if (this.onabort) try { this.onabort({ target: this }); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('cloud-error', { detail: err })); } catch (e) {}
    }
  }

  // global write queue: writes reach the server in order
  let writeChain = Promise.resolve();
  const enqueue = fn => { const p = writeChain.then(fn); writeChain = p.catch(() => {}); return p; };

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
      if (write && this.name !== 'pdfThumbs' && !CloudDB.isAdmin) {
        Promise.resolve().then(() => finish(false, fail('Admin login required to change data.')));
        return req;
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
    getAll(range) {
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
      return this._req(() => enqueue(() => (this.name === 'subjects' ? putSubject(rec, isAdd, tx) : putContent(rec, isAdd, tx))), true);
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
  async function putSubject(rec, isAdd, tx) {
    const { id, title, subtitle, image, createdAt, subjectInfo, categoryInfo, ...extra } = rec;
    const old = id !== undefined ? meta.subjects.get(id) : null;
    let path = null;
    const oldPath = old ? old.path : null;
    if (isData(image)) path = (await uploadData(image, 'covers')).path;
    else if (image) path = pathFromUrl(image) || oldPath;
    const row = {
      title, subtitle: subtitle ?? null, subject_info: subjectInfo ?? null, category_info: categoryInfo ?? null,
      image_path: path, created_at: createdAt || new Date().toISOString(), extra
    };
    let newId = id;
    if (id === undefined || id === null) {
      const { data, error } = await sb.from('subjects').insert(row).select('*').single();
      if (error) throw fail('Could not save subject: ' + error.message);
      subjects.set(data.id, subjectFromRow(data)); newId = data.id;
    } else {
      if (!subjects.has(id)) tx._needBump = true;
      const { data, error } = await sb.from('subjects').upsert(Object.assign({ id }, row)).select('*').single();
      if (error) throw fail('Could not save subject: ' + error.message);
      subjects.set(id, subjectFromRow(data));
    }
    if (oldPath && oldPath !== path) removeFiles([oldPath]);
    return newId;
  }

  async function putContent(rec, isAdd, tx) {
    const { id, subjectId, type, content: body, name, order, createdAt, ...extra } = rec;
    const old = id !== undefined ? meta.content.get(id) : null;
    const oldPath = old ? old.path : null;
    let path = null, size = old ? old.size : 0, text = null;
    if (type === 'text') { text = body == null ? '' : String(body); size = text.length; }
    else if (isData(body)) { const up = await uploadData(body, 'files/' + subjectId); path = up.path; size = up.size; }
    else if (body) path = pathFromUrl(body) || oldPath;
    const row = {
      subject_id: subjectId, type, name: name ?? null, text_body: text, file_path: path, size_bytes: size,
      sort_order: order ?? 0, created_at: createdAt || new Date().toISOString(), extra
    };
    let newId = id;
    if (id === undefined || id === null) {
      const { data, error } = await sb.from('content').insert(row).select('*').single();
      if (error) { removeFiles([path]); throw fail('Could not save: ' + error.message); }
      content.set(data.id, contentFromRow(data)); newId = data.id;
    } else {
      if (!content.has(id)) tx._needBump = true;
      const { data, error } = await sb.from('content').upsert(Object.assign({ id }, row)).select('*').single();
      if (error) { if (path !== oldPath) removeFiles([path]); throw fail('Could not save: ' + error.message); }
      content.set(id, contentFromRow(data));
    }
    if (oldPath && oldPath !== path) removeFiles([oldPath]);
    return newId;
  }

  // ── local thumbnail cache (pdfThumbs) ────────────────────────────────────
  let thumbDB = null;
  const thumbOpen = () => new Promise(resolve => {
    try {
      const r = indexedDB.open('SMCloudThumbs', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('pdfThumbs', { keyPath: 'id' });
      r.onsuccess = () => resolve(r.result);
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
    await loadCaches();
    CloudDB.ready = true;
    return fakeDb;
  };

  // For backups: replace file URLs with data URLs so an export is self-contained
  CloudDB.materialize = async function (records) {
    const out = [];
    for (const r of records) {
      if (r && typeof r.content === 'string' && r.type !== 'text' && /^https?:/.test(r.content)) {
        const blob = await (await fetch(r.content)).blob();
        const data = await new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob); });
        out.push(Object.assign({}, r, { content: data }));
      } else out.push(r);
    }
    return out;
  };
  CloudDB.materializeSubjects = async function (records) {
    const out = [];
    for (const s of records) {
      if (s && typeof s.image === 'string' && /^https?:/.test(s.image)) {
        const blob = await (await fetch(s.image)).blob();
        const data = await new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob); });
        out.push(Object.assign({}, s, { image: data }));
      } else out.push(s);
    }
    return out;
  };

  // Re-read everything from the server (used when another device changed data)
  CloudDB.refresh = loadCaches;
})();
