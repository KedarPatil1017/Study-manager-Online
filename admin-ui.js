/* Study Manager Online - admin screens (Manage admins, requests, password change)
   Works with admin-system.sql and the admin-manage server function. If those are not installed yet,
   the screens say so and everything else in the app keeps working as before. */
(function () {
  'use strict';
  const D = window.CloudDB;
  if (!D) return;
  const sb = D.sb;
  const { sheet, openSheet, closeSheet, esc } = D.ui;
  const $ = (r, s) => r.querySelector(s);
  const NOT_INSTALLED = 'The admin system is not installed on the server yet. Run admin-system.sql in Supabase first.';
  const FN_MISSING = 'The server function "admin-manage" is not deployed yet.';
  const fmt = t => { if (!t) return 'never'; const d = new Date(t); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  const ago = t => { if (!t) return 'never'; const m = Math.round((Date.now() - new Date(t)) / 60000); if (m < 2) return 'just now'; if (m < 60) return m + ' min ago'; if (m < 1440) return Math.round(m / 60) + ' h ago'; return Math.round(m / 1440) + ' days ago'; };
  const info = (t, m) => { try { showInfoDialog(t, m); } catch (e) { alert(m); } };
  const confirmBox = (t, m, ok, fn) => { try { showConfirmDialog(t, m, ok, fn); } catch (e) { if (confirm(m)) fn(); } };
  const missing = e => /does not exist|schema cache|could not find|not found|404/i.test((e && e.message) || '');
  const rpcErr = e => (/row-level security|permission denied/i.test(e.message) ? "You don't have permission to do that." : e.message);

  // call the server function
  async function fn(body) {
    const { data, error } = await sb.functions.invoke('admin-manage', { body });
    if (error) {
      let msg = error.message || 'Request failed';
      try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) { /* not json */ }
      if (/Failed to send|NetworkError|Failed to fetch|FunctionsFetchError|not found/i.test(msg) && !/^[A-Z]/.test(msg.replace(/^.*?:\s*/, ''))) msg = FN_MISSING;
      throw new Error(msg);
    }
    if (data && data.ok === false) throw new Error(data.error || 'Request failed');
    return data;
  }

  // ── small helpers ─────────────────────────────────────────────────────
  const CSS = `
    .am-tabs{flex:0 0 auto;min-height:44px;display:flex;gap:4px;padding:8px 16px 0;border-bottom:1px solid var(--border-pop,#2a2a2a);overflow-x:auto}
    .am-tab{flex:1;white-space:nowrap;background:none;border:none;color:#888;font:inherit;font-size:.85rem;font-weight:600;padding:10px 6px;border-bottom:2px solid transparent;cursor:pointer;position:relative}
    .am-tab.on{color:var(--accent,#4fc3f7);border-bottom-color:var(--accent,#4fc3f7)}
    .am-badge{display:inline-block;min-width:18px;height:18px;line-height:18px;border-radius:9px;background:#e53935;color:#fff;font-size:.68rem;text-align:center;margin-left:5px;padding:0 5px}
    .am-ava{width:44px;height:44px;border-radius:50%;background:linear-gradient(135deg,#0288d1,#4fc3f7);color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:1.05rem}
    .am-ava.off{background:#444}
    .am-chip{display:inline-block;font-size:.68rem;padding:2px 8px;border-radius:9px;background:#2a2a2a;color:#bbb;margin-left:6px;vertical-align:middle}
    .am-chip.ok{background:rgba(102,187,106,.16);color:#66bb6a}.am-chip.warn{background:rgba(255,183,77,.16);color:#ffb74d}.am-chip.bad{background:rgba(229,57,53,.16);color:#ef5350}
    .am-pad{padding:14px 16px}
    .am-label{display:block;font-size:.72rem;font-weight:700;letter-spacing:.5px;color:#888;text-transform:uppercase;margin:14px 0 6px}
    .am-input{width:100%;padding:12px;background:#121212;border:1px solid #333;border-radius:10px;color:#eee;font:inherit;font-size:16px;-webkit-user-select:text;user-select:text}
    .am-input:focus{outline:none;border-color:var(--accent,#4fc3f7)}
    .am-seg{display:flex;background:#121212;border:1px solid #333;border-radius:10px;overflow:hidden}
    .am-seg button{flex:1;padding:10px 4px;background:none;border:none;color:#aaa;font:inherit;font-size:.85rem;font-weight:600;cursor:pointer}
    .am-seg button.on{background:var(--accent,#4fc3f7);color:#000}
    .am-sw{display:flex;align-items:center;justify-content:space-between;padding:11px 0;border-bottom:1px solid #222;gap:12px}
    .am-sw span small{display:block;color:#777;font-size:.74rem;margin-top:2px}
    .am-toggle{width:46px;height:27px;border-radius:14px;background:#3a3a3a;position:relative;flex-shrink:0;cursor:pointer;border:none;transition:background .15s}
    .am-toggle::after{content:'';position:absolute;top:3px;left:3px;width:21px;height:21px;border-radius:50%;background:#fff;transition:transform .15s}
    .am-toggle.on{background:#2e9d4f}.am-toggle.on::after{transform:translateX(19px)}
    .am-note{font-size:.8rem;color:#999;line-height:1.45;margin-top:8px}
    .am-box{background:#121212;border:1px solid #333;border-radius:10px;padding:12px;word-break:break-all;font-size:.82rem;color:#ddd;margin:8px 0;-webkit-user-select:text;user-select:text}
    .am-row2{display:flex;gap:8px;margin-top:8px}.am-row2>*{flex:1}
    .am-btn{padding:12px 10px;border-radius:10px;border:none;font:inherit;font-weight:600;font-size:.9rem;cursor:pointer;background:#2a2a2a;color:#ddd}
    .am-btn.pri{background:var(--accent,#4fc3f7);color:#000}.am-btn.red{background:rgba(229,57,53,.15);color:#ef5350}.am-btn.grn{background:rgba(102,187,106,.18);color:#66bb6a}
    .am-btn:disabled{opacity:.5}
    .am-empty{padding:34px 20px;text-align:center;color:#777;font-size:.9rem}
    .am-warn{margin:14px 16px;padding:12px 14px;border-radius:10px;background:rgba(255,183,77,.12);color:#ffb74d;font-size:.85rem;line-height:1.45}
    .am-hist{padding:11px 16px;border-bottom:1px solid #222;font-size:.86rem;line-height:1.4}.am-hist small{display:block;color:#777;font-size:.74rem;margin-top:2px}
    .am-sub{display:flex;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid #1f1f1f;cursor:pointer}
    .am-sub img,.am-sub .ph{width:48px;height:48px;border-radius:10px;object-fit:cover;background:#222;flex-shrink:0;display:flex;align-items:center;justify-content:center}
    .am-chk{width:22px;height:22px;border-radius:50%;border:2px solid #444;margin-left:auto;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:11px;color:#000}
    .am-sub.on .am-chk{background:var(--accent,#4fc3f7);border-color:var(--accent,#4fc3f7)}
    #cloudAdminSheet .home-select-sheet,#cloudAdminForm .home-select-sheet,#cloudRequestSheet .home-select-sheet{max-width:560px}
    #cloudAdminSheet .home-select-sheet-list,#cloudAdminForm .home-select-sheet-list,#cloudRequestSheet .home-select-sheet-list{min-height:240px}
    @media (min-width:1024px) and (pointer:fine){#cloudAdminSheet .home-select-sheet{max-width:720px}}
    html.foreign .am-never{display:none}
    /* parts of the app an admin may not use (the server also refuses them) */
    html.not-main .main-only{display:none!important}
    html.not-main #importDirectBtn,html.not-main #exportAccordionBtn,html.not-main #exportSubmenu{display:none!important}
    html.no-add button[onclick="openAddContentMenu()"],html.no-addsubject [data-testid="header-add-btn"]{display:none!important}
    html.no-edit #headerPencilBtn,html.no-edit #matPencilBtn,html.no-edit .detail-overlay-btn[title="Edit subject"],
    html.no-edit .drag-handle,html.no-edit .drag-handle-card,html.no-edit .subject-actions,
    html.no-edit .edit-action-panel > *:not([onclick^="downloadContent"]):not(.edit-panel-rename-row),
    html.no-edit .mat-edit-panel > *:not([onclick*="downloadContent"]){display:none!important}
    html.no-delete .content-action-btn.delete,html.no-delete .material-action-btn.delete,html.no-delete .content-select-action-btn.delete{display:none!important}
    html.foreign button[onclick="openAddContentMenu()"],html.foreign .detail-overlay-btn[title="Edit subject"],
    html.foreign .drag-handle,html.foreign .drag-handle-card,html.foreign .content-action-btn.delete,
    html.foreign .edit-action-panel > *:not([onclick^="downloadContent"]):not(.edit-panel-rename-row),
    html.foreign .content-select-action-btn.delete{display:none!important}
    .subject-card.foreign .subject-actions,.material-item.foreign .material-action-btn.delete,.material-item.foreign .mat-menu-btn{display:none!important}
  `;
  function injectCss() { if (document.getElementById('amStyle')) return; const st = document.createElement('style'); st.id = 'amStyle'; st.textContent = CSS; document.head.appendChild(st); }
  injectCss();

  // small text-input popup
  function askText(title, placeholder, okLabel) {
    return new Promise(res => {
      const m = document.createElement('div'); m.className = 'modal show'; m.style.zIndex = 10600;
      m.innerHTML = '<div class="modal-content"><div class="modal-header"><h2 class="modal-title"></h2></div><textarea class="am-input" rows="3" style="resize:none"></textarea><div class="am-row2" style="margin-top:14px"><button class="am-btn" data-n>Cancel</button><button class="am-btn pri" data-y></button></div></div>';
      $(m, '.modal-title').textContent = title; $(m, 'textarea').placeholder = placeholder || ''; $(m, '[data-y]').textContent = okLabel || 'OK';
      const done = v => { m.remove(); res(v); };
      $(m, '[data-n]').onclick = () => done(null); $(m, '[data-y]').onclick = () => done($(m, 'textarea').value.trim());
      document.body.appendChild(m); setTimeout(() => $(m, 'textarea').focus(), 100);
    });
  }

  // ── forced password change (new admins, or after a reset) ─────────────
  function passwordModal() {
    if (document.getElementById('amPwModal')) return;
    const m = document.createElement('div'); m.className = 'modal show'; m.id = 'amPwModal'; m.style.zIndex = 10700;
    m.innerHTML = '<div class="modal-content"><div class="modal-header"><h2 class="modal-title">Choose your password</h2></div>' +
      '<p class="am-note" style="margin:0 0 6px">Welcome' + (D.role.name ? ', ' + esc(D.role.name) : '') + '. Choose a password of your own before you start. At least 8 characters.</p>' +
      '<label class="am-label">New password</label><input class="am-input" type="password" id="amPw1" autocomplete="new-password">' +
      '<label class="am-label">Repeat password</label><input class="am-input" type="password" id="amPw2" autocomplete="new-password">' +
      '<div id="amPwErr" style="color:#ef5350;font-size:.85rem;margin-top:10px;display:none"></div>' +
      '<button class="am-btn pri" id="amPwGo" style="width:100%;margin-top:16px;min-height:46px">Save password</button></div>';
    document.body.appendChild(m);
    $(m, '#amPwGo').onclick = async () => {
      const a = $(m, '#amPw1').value, b = $(m, '#amPw2').value, err = $(m, '#amPwErr'), btn = $(m, '#amPwGo');
      err.style.display = 'none';
      if (a.length < 8) { err.textContent = 'Use at least 8 characters.'; err.style.display = 'block'; return; }
      if (a !== b) { err.textContent = 'The two passwords are not the same.'; err.style.display = 'block'; return; }
      btn.disabled = true; btn.textContent = 'Saving...';
      try {
        await fn({ action: 'set_own_password', password: a });
        await sb.auth.refreshSession().catch(() => {});
        m.remove();
        await D.refreshRole(); if (D.role.must_change) location.reload();
        D.ui.flashPill('Password saved', 2500);
        window.dispatchEvent(new CustomEvent('cloud-role'));
      } catch (e) { err.textContent = e.message; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Save password'; }
    };
  }

  // ── what the person sees in the menu ──────────────────────────────────
  function syncDrawer() {
    const r = D.role, show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
    const manage = D.isMain && !r.legacy;
    show('manageAdminsBtn', manage);
    const badge = document.getElementById('amBadge');
    if (badge) { badge.style.display = manage && r.pending ? '' : 'none'; badge.textContent = r.pending || ''; }
    show('adminRequestsBtn', D.isAdmin && !D.isMain && D.perms.request);
    // the account card at the bottom of the menu
    const who = document.getElementById('adminWhoLine');
    if (who) {
      who.style.display = D.email ? '' : 'none';
      if (D.email) {
        const name = D.isMain ? (r.name && r.name !== 'Main Admin' ? r.name : 'Main Admin') : (r.name || D.email.split('@')[0]);
        const role = D.isMain ? 'Main Admin' : (r.kind === 'admin' ? 'Admin' : r.kind === 'suspended' ? 'Suspended' : r.kind === 'revoked' ? 'No admin access' : 'Logged in');
        const ini = (name.match(/[A-Za-z0-9]+/g) || ['?']).slice(0, 2).map(w => w[0]).join('').toUpperCase();
        const set = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
        set('dmAvatar', ini); set('dmName', name); set('dmSub', role + ' · ' + D.email);
      }
    }
    const t = document.getElementById('adminLoginBtnText'); if (t) t.textContent = D.email ? 'Log out' : 'Admin login';
    const lb = document.getElementById('adminLoginBtn'); if (lb) lb.classList.toggle('out', !!D.email);
    try { if (window._dmTidy) _dmTidy(); } catch (e) { /* menu tidy is cosmetic */ }
  }

  // ── "foreign" subjects: ones this admin may not manage ────────────────
  function markForeign() {
    const on = D.limited;
    document.querySelectorAll('.subject-card').forEach(c => c.classList.toggle('foreign', on && !D.mySubjects.has(Number(c.getAttribute('data-subject-id')))));
    document.querySelectorAll('.material-item').forEach(c => { const sid = D.subjectOfContent(c.dataset.id); c.classList.toggle('foreign', on && sid != null && !D.mySubjects.has(Number(sid))); });
    let cur = null; try { cur = typeof currentSubjectId !== 'undefined' ? currentSubjectId : null; } catch (e) {}
    const detail = document.querySelector('.subject-detail.show');
    document.documentElement.classList.toggle('foreign', !!(on && detail && cur != null && !D.mySubjects.has(Number(cur))));
  }
  let mfT = null; const mf = () => { clearTimeout(mfT); mfT = setTimeout(markForeign, 60); };
  new MutationObserver(mf).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: false });

  // ── Manage admins ─────────────────────────────────────────────────────
  const state = { tab: 'admins', admins: [], reqs: [], hist: [], trash: [], err: '' };
  async function loadTab(tab) {
    state.err = '';
    const q = (t, o) => o(sb.from(t).select('*')).then(r => { if (r.error) throw r.error; return r.data || []; });
    try {
      if (tab === 'admins') state.admins = await q('admins', x => x.order('created_at', { ascending: true }));
      if (tab === 'requests') { await sb.rpc('my_role'); state.reqs = await q('admin_requests', x => x.order('created_at', { ascending: false }).limit(60)); }
      if (tab === 'history') state.hist = await q('audit_log', x => x.order('id', { ascending: false }).limit(150));
      if (tab === 'trash') state.trash = await q('trash', x => x.order('deleted_at', { ascending: false }).limit(100));
    } catch (e) { state.err = missing(e) ? NOT_INSTALLED : e.message; }
  }
  const statusChip = a => a.status === 'suspended' ? '<span class="am-chip bad">Suspended</span>' : a.status === 'revoked' ? '<span class="am-chip warn">Revoked</span>' : a.must_change ? '<span class="am-chip warn">Not started</span>' : '<span class="am-chip ok">Active</span>';
  const presetText = a => (a.preset === 'trial' ? 'Trial' : a.preset === 'full' ? 'Full' : 'Custom') + (a.all_subjects ? ' · all subjects' : ' · ' + (a.subject_ids || []).length + ' subject' + ((a.subject_ids || []).length === 1 ? '' : 's'));
  const ACT = {
    request_made: 'asked to add', request_approved: 'approved the request for', request_rejected: 'rejected the request for', request_withdrawn: 'withdrew the request for',
    admin_added: 'added admin', admin_revoked: 'revoked', admin_reinstated: 'made an admin again:', admin_suspended: 'suspended', admin_restored: 'restored', admin_removed: 'removed',
    permissions_changed: 'changed the permissions of', password_set: 'chose a new password', password_reset: 'reset the password of',
    material_added: 'added material', material_renamed: 'renamed material', material_deleted: 'deleted material', subject_added: 'added subject', subject_renamed: 'renamed subject', subject_deleted: 'deleted subject',
    restored_from_trash: 'restored from trash:', purged_from_trash: 'deleted for good:',
  };

  function openManage(tab) {
    const m = sheet('cloudAdminSheet', 'Manage admins');
    if (!$(m, '.am-tabs')) {
      const tabs = document.createElement('div'); tabs.className = 'am-tabs';
      tabs.innerHTML = ['admins:Admins', 'requests:Requests', 'history:History', 'trash:Trash'].map(x => { const [k, t] = x.split(':'); return '<button class="am-tab" data-t="' + k + '">' + t + '<span class="am-badge" data-b="' + k + '" style="display:none"></span></button>'; }).join('');
      $(m, '.home-select-sheet-header').after(tabs);
      tabs.addEventListener('click', e => { const b = e.target.closest('.am-tab'); if (b) { state.tab = b.dataset.t; render(); } });
    }
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    async function render() {
      m.querySelectorAll('.am-tab').forEach(b => b.classList.toggle('on', b.dataset.t === state.tab));
      list.innerHTML = '<div class="am-empty">Loading...</div>'; foot.innerHTML = '';
      await loadTab(state.tab);
      const pend = state.tab === 'requests' ? state.reqs.filter(r => r.status === 'pending').length : (D.role.pending || 0);
      const bd = $(m, '[data-b="requests"]'); if (bd) { bd.textContent = pend; bd.style.display = pend ? 'inline-block' : 'none'; }
      D.role.pending = pend; syncDrawer();
      label.textContent = ({ admins: 'Everyone who can manage the material', requests: 'Requests from other admins', history: 'A private record of what happens', trash: 'Deleted by other admins - restore or remove for good' })[state.tab];
      if (state.err) { list.innerHTML = '<div class="am-warn">' + esc(state.err) + '</div>'; foot.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>'; $(foot, '#amClose').onclick = () => closeSheet(m); return; }
      ({ admins: renderAdmins, requests: renderRequests, history: renderHistory, trash: renderTrash })[state.tab]();
    }
    function footer(primary) {
      foot.innerHTML = (primary ? '<button class="home-select-sheet-export-btn" id="amPrimary">' + primary + '</button>' : '') + '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>';
      $(foot, '#amClose').onclick = () => closeSheet(m);
    }
    function renderAdmins() {
      list.innerHTML = state.admins.length ? '' : '<div class="am-empty">No admins yet.<br>Tap "Add admin" to invite the first one.</div>';
      state.admins.forEach(a => {
        const el = document.createElement('div'); el.className = 'home-select-sheet-item';
        el.innerHTML = '<div class="am-ava' + (a.status !== 'active' ? ' off' : '') + '">' + esc((a.name || '?').trim().charAt(0).toUpperCase()) + '</div>' +
          '<div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + esc(a.name) + statusChip(a) + '</span>' +
          '<span class="home-select-sheet-item-sub">' + esc(a.email) + '</span><span class="home-select-sheet-item-sub">' + presetText(a) + ' · active ' + ago(a.last_active) + '</span></div><i class="fas fa-chevron-right" style="color:#555;font-size:.8rem"></i>';
        el.onclick = () => adminActions(a);
        list.appendChild(el);
      });
      footer('<i class="fas fa-user-plus"></i>&nbsp; Add admin'); $(foot, '#amPrimary').onclick = () => openForm(null);
    }
    function renderRequests() {
      const pend = state.reqs.filter(r => r.status === 'pending'), past = state.reqs.filter(r => r.status !== 'pending').slice(0, 15);
      list.innerHTML = '';
      if (!pend.length) list.innerHTML = '<div class="am-empty">No requests waiting.</div>';
      pend.forEach(r => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(r.email) + '</span><small>Asked by ' + esc(r.requester_name || r.requester_email) + ' · ' + fmt(r.created_at) + ' · expires ' + fmt(r.expires_at) + '</small>' +
          (r.reason ? '<div style="color:#bbb;margin-top:4px">“' + esc(r.reason) + '”</div>' : '') +
          '<div class="am-row2"><button class="am-btn red" data-rej>Reject</button><button class="am-btn grn" data-ok>Approve</button></div>';
        $(el, '[data-ok]').onclick = () => openForm(null, r);
        $(el, '[data-rej]').onclick = async () => {
          const note = await askText('Reject request', 'Add a short note (optional)', 'Reject'); if (note === null) return;
          const { error } = await sb.rpc('reject_admin_request', { p_id: r.id, p_note: note || null });
          if (error) info('Could not reject', rpcErr(error)); render();
        };
        list.appendChild(el);
      });
      if (past.length) {
        const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '6px 0 0'; h.textContent = 'Earlier'; list.appendChild(h);
        past.forEach(r => { const el = document.createElement('div'); el.className = 'am-hist'; el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(r.email) + '</span> <span class="am-chip ' + (r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : '') + '">' + esc(r.status) + '</span><small>' + esc(r.requester_name || '') + ' · ' + fmt(r.decided_at || r.created_at) + (r.decision_note ? ' · “' + esc(r.decision_note) + '”' : '') + '</small>'; list.appendChild(el); });
      }
      footer(null);
    }
    function renderHistory() {
      list.innerHTML = state.hist.length ? '' : '<div class="am-empty">Nothing recorded yet.</div>';
      state.hist.forEach(h => {
        const el = document.createElement('div'); el.className = 'am-hist';
        const verb = ACT[h.action] || h.action.replace(/_/g, ' ');
        const target = h.target_name ? ' <b>' + esc(h.target_name) + '</b>' + (h.target_email ? ' <span style="color:#888">(' + esc(h.target_email) + ')</span>' : '') : '';
        const extra = [h.note ? esc(h.note) : '', h.details && h.details.was ? 'was “' + esc(h.details.was) + '”' : '', h.details && h.details.method ? esc(h.details.method) : ''].filter(Boolean).join(' · ');
        el.innerHTML = '<b>' + esc(h.actor_name || 'Someone') + '</b> ' + esc(verb) + target + '<small>' + fmt(h.at) + (extra ? ' · ' + extra : '') + '</small>';
        list.appendChild(el);
      });
      footer(null);
    }
    function renderTrash() {
      list.innerHTML = state.trash.length ? '' : '<div class="am-empty">The trash is empty.<br>When another admin deletes something, it waits here.</div>';
      state.trash.forEach(t => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<b>' + esc(t.title || '(untitled)') + '</b> <span class="am-chip">' + (t.kind === 'subject' ? 'Subject' : 'Material') + '</span>' +
          '<small>' + (t.kind === 'content' && t.subject_title ? 'in ' + esc(t.subject_title) + ' · ' : '') + 'deleted by ' + esc(t.deleted_by_name || '?') + ' · ' + fmt(t.deleted_at) + '</small>' +
          '<div class="am-row2"><button class="am-btn red" data-del>Delete for good</button><button class="am-btn grn" data-res>Restore</button></div>';
        $(el, '[data-res]').onclick = async () => {
          const { error } = await sb.rpc('trash_restore', { p_id: t.id }); if (error) { info('Could not restore', rpcErr(error)); return; }
          try { await D.refresh(); } catch (e) {} window.dispatchEvent(new Event('cloud-data')); D.ui.flashPill('Restored', 2000); render();
        };
        $(el, '[data-del]').onclick = () => confirmBox('Delete for good', 'This permanently deletes "' + (t.title || 'this item') + '" and its files. It cannot be undone.', 'Delete', async () => {
          const { data, error } = await sb.rpc('trash_purge', { p_id: t.id }); if (error) { info('Could not delete', rpcErr(error)); return; }
          const paths = data || []; D.removePaths(paths.concat(paths.map(p => D.thumbPathOf ? D.thumbPathOf(p) : null).filter(Boolean))); render();
        });
        list.appendChild(el);
      });
      footer(null);
    }
    function adminActions(a) {
      const am = sheet('cloudAdminActions', a.name);
      $(am, '.home-select-sheet-label').textContent = a.email + ' · ' + presetText(a);
      const l = $(am, '.home-select-sheet-list'), f = $(am, '.home-select-sheet-footer');
      const items = [
        ['fa-sliders-h', 'Edit permissions', 'Change what they can do and which subjects', () => openForm(a)],
        a.status === 'suspended'
          ? ['fa-play-circle', 'Restore', 'Let them log in again with the same permissions', () => act('unsuspend', a, 'Restore ' + a.name + '?', 'They will be able to log in again with the same permissions.', 'Restore')]
          : ['fa-pause-circle', 'Suspend', 'Block their login. Everything stays and can be restored', () => act('suspend', a, 'Suspend ' + a.name + '?', 'They are logged out and cannot log in again until you restore them. Their account and content stay.', 'Suspend')],
        a.status === 'revoked'
          ? ['fa-user-check', 'Make admin again', 'Give back their admin powers', () => rpcAct('reinstate_admin', a, 'Make ' + a.name + ' an admin again?', 'They get their admin powers back.', 'Make admin')]
          : ['fa-user-minus', 'Revoke admin', 'Take away admin powers. The account stays as a normal login', () => rpcAct('revoke_admin', a, 'Revoke admin powers?', a.name + ' loses all admin powers immediately. Their pending requests are cancelled. You can make them an admin again later.', 'Revoke')],
        ['fa-key', 'Reset password', 'Give them a new temporary password', () => resetPw(a)],
        ['fa-trash', 'Remove', 'Delete the account for good. Their uploaded content stays', () => act('remove', a, 'Remove ' + a.name + ' permanently?', 'This permanently deletes the account and cannot be undone. The content they uploaded stays in the app, and the history keeps their name and email.', 'Remove', true)],
      ];
      l.innerHTML = '';
      items.forEach(([ic, t, s, go]) => { const el = document.createElement('div'); el.className = 'home-select-sheet-item'; el.innerHTML = '<div class="am-ava off" style="font-size:1rem"><i class="fas ' + ic + '"></i></div><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name"' + (t === 'Remove' || t === 'Revoke admin' ? ' style="color:#ef5350"' : '') + '>' + t + '</span><span class="home-select-sheet-item-sub">' + s + '</span></div>'; el.onclick = () => { closeSheet(am); setTimeout(go, 120); }; l.appendChild(el); });
      f.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="aaClose" style="flex:1">Close</button></div>'; $(f, '#aaClose').onclick = () => closeSheet(am);
      openSheet(am);
    }
    const act = (action, a, title, msg, ok, bad) => confirmBox(title, msg, ok, async () => { try { await fn({ action, id: a.id }); D.ui.flashPill('Done', 1800); } catch (e) { info('Could not do that', e.message); } render(); });
    const rpcAct = (name, a, title, msg, ok) => confirmBox(title, msg, ok, async () => { const { error } = await sb.rpc(name, { p_id: a.id }); if (error) info('Could not do that', rpcErr(error)); else D.ui.flashPill('Done', 1800); render(); });
    function resetPw(a) {
      const pw = genPassword();
      confirmBox('Reset password', 'A new temporary password is created for ' + a.name + '. They must choose their own at the next login.', 'Reset', async () => {
        try { const r = await fn({ action: 'reset_password', id: a.id, password: pw }); showResult({ email: r.email, password: r.password, name: a.name }); } catch (e) { info('Could not do that', e.message); }
      });
    }
    state.tab = tab || state.tab || 'admins';
    D._amRender = render;
    openSheet(m); render();
  }

  // ── add / edit an admin ───────────────────────────────────────────────
  const genPassword = () => { const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let p = ''; const r = crypto.getRandomValues(new Uint32Array(12)); r.forEach(x => { p += c[x % c.length]; }); return p; };
  const redirectUrl = () => location.origin + location.pathname.replace(/[^/]*$/, '');
  const PRESETS = { trial: { addsub: true, add: true, edit: false, delete: false, request: false }, full: { addsub: true, add: true, edit: true, delete: true, request: true } };

  // neutral picture shown when a subject has no cover, or its cover cannot be loaded (no emoji, so it looks the same everywhere)
  const PH = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#26262b"/><path d="M13 14h9c1.7 0 2 .6 2 2v18c0-1-.8-2-2-2h-9zM35 14h-9c-1.7 0-2 .6-2 2v18c0-1 .8-2 2-2h9z" fill="none" stroke="#7d7d86" stroke-width="2" stroke-linejoin="round"/></svg>');
  function imgFallback(root) {
    root.addEventListener('error', ev => {
      const im = ev.target; if (!im || im.tagName !== 'IMG' || !im.closest('.am-sub')) return;
      const full = im.dataset.full;
      if (full && im.src !== full && !im.dataset.tried) { im.dataset.tried = '1'; im.src = full; }   // thumbnail missing: use the full picture
      else if (im.src !== PH) im.src = PH;
    }, true);
  }

  function openForm(a, req) {
    const edit = !!a;
    const m = sheet('cloudAdminForm', edit ? 'Edit permissions' : (req ? 'Approve request' : 'Add admin'));
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    label.textContent = edit ? a.name + ' · ' + a.email : 'Choose how they get in and what they may do';
    const f = { method: 'invite', pw: genPassword(), mail: false, preset: edit ? a.preset : 'trial', all: edit ? a.all_subjects : true, subs: new Set(edit ? a.subject_ids : []), name: edit ? a.name : (req ? req.name : ''), email: edit ? a.email : (req ? req.email : ''),
      addsub: edit ? (a.can_add_subject != null ? a.can_add_subject : a.can_add) : true, add: edit ? a.can_add : true, editp: edit ? a.can_edit : false, del: edit ? a.can_delete : false, request: edit ? a.can_request : false };
    const subjects = D.subjectList();
    imgFallback(list);
    function draw() {
      const sw = (k, t, s) => '<div class="am-sw"><span>' + t + '<small>' + s + '</small></span><button class="am-toggle' + (f[k] ? ' on' : '') + '" data-k="' + k + '" aria-label="' + t + '"></button></div>';
      list.innerHTML = '<div class="am-pad">' +
        (edit ? '' : '<label class="am-label" style="margin-top:0">Full name</label><input class="am-input" id="fmName" value="' + esc(f.name) + '" placeholder="Their name">' +
          '<label class="am-label">Email</label><input class="am-input" id="fmEmail" type="email" value="' + esc(f.email) + '" placeholder="name@example.com" autocapitalize="off">' +
          '<p class="am-note">The name is only a label to help you recognise them. The email is what identifies the person.</p>' +
          '<label class="am-label">How do they get in?</label><div class="am-seg"><button data-m="invite" class="' + (f.method === 'invite' ? 'on' : '') + '">Invitation link</button><button data-m="password" class="' + (f.method === 'password' ? 'on' : '') + '">Login details</button></div>' +
          (f.method === 'invite'
            ? '<p class="am-note"><b>Recommended.</b> You get a link to send them. They open it and choose their own password, so you never handle it.</p><div class="am-sw" style="border:none"><span>Also send it by email<small>Needs an email service set up in Supabase. Otherwise copy the link.</small></span><button class="am-toggle' + (f.mail ? ' on' : '') + '" data-k="mail"></button></div>'
            : '<p class="am-note">You create the login using their email and a temporary password. They must choose a new password the first time they log in.</p><div class="am-row2" style="margin-top:6px"><input class="am-input" id="fmPw" value="' + esc(f.pw) + '" style="flex:3"><button class="am-btn" id="fmGen" style="flex:1">New</button></div>')) +
        '<label class="am-label">Permissions</label><div class="am-seg">' + ['trial:Trial', 'full:Full', 'custom:Custom'].map(x => { const [k, t] = x.split(':'); return '<button data-p="' + k + '" class="' + (f.preset === k ? 'on' : '') + '">' + t + '</button>'; }).join('') + '</div>' +
        '<div style="margin-top:6px">' + sw('addsub', 'Add subjects', 'Create new subjects') + sw('add', 'Add material', 'Upload files and add notes inside subjects') + sw('editp', 'Rename and edit', 'Change titles, pictures and details') + sw('del', 'Delete', 'Remove subjects or material (goes to your Trash)') + sw('request', 'Request new admins', 'Suggest people for you to approve') + '</div>' +
        '<label class="am-label">Subjects</label><div class="am-seg"><button data-s="all" class="' + (f.all ? 'on' : '') + '">All subjects</button><button data-s="some" class="' + (!f.all ? 'on' : '') + '">Chosen subjects</button></div>' +
        (f.all ? '' : '<div style="margin-top:8px">' + (subjects.length ? subjects.map(s => '<div class="am-sub' + (f.subs.has(s.id) ? ' on' : '') + '" data-sid="' + s.id + '">' + '<img alt="" decoding="async" data-full="' + esc(s.image || '') + '" src="' + esc(s.image ? (D.thumbUrl(s.image) || s.image) : PH) + '">' + '<span>' + esc(s.title) + '</span><span class="am-chk">' + (f.subs.has(s.id) ? '✓' : '') + '</span></div>').join('') : '<p class="am-note">No subjects yet.</p>') + '</div>') +
        '<p class="am-note">Import and Export, approving admins, and managing other admins always stay with you alone.</p></div>';
      const keep = () => { const n = $(list, '#fmName'), e = $(list, '#fmEmail'), p = $(list, '#fmPw'); if (n) f.name = n.value; if (e) f.email = e.value; if (p) f.pw = p.value; };
      list.onclick = ev => {
        const t = ev.target.closest('[data-k],[data-m],[data-p],[data-s],[data-sid],#fmGen'); if (!t) return; keep();
        if (t.id === 'fmGen') f.pw = genPassword();
        else if (t.dataset.k) { f[t.dataset.k] = !f[t.dataset.k]; if (t.dataset.k !== 'mail') f.preset = 'custom'; }
        else if (t.dataset.m) f.method = t.dataset.m;
        else if (t.dataset.p) { f.preset = t.dataset.p; if (PRESETS[f.preset]) { const p = PRESETS[f.preset]; f.addsub = p.addsub; f.add = p.add; f.editp = p.edit; f.del = p.delete; f.request = p.request; f.all = true; } }
        else if (t.dataset.s) { f.all = t.dataset.s === 'all'; if (!f.all) f.preset = 'custom'; }
        else if (t.dataset.sid) { const id = Number(t.dataset.sid); f.subs.has(id) ? f.subs.delete(id) : f.subs.add(id); }
        draw();
      };
    }
    foot.innerHTML = '<button class="home-select-sheet-export-btn" id="fmGo"></button><div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="fmCancel" style="flex:1">Cancel</button></div>';
    $(foot, '#fmGo').textContent = edit ? 'Save changes' : (req ? 'Approve and add' : 'Add admin');
    $(foot, '#fmCancel').onclick = () => closeSheet(m);
    $(foot, '#fmGo').onclick = async () => {
      const n = $(list, '#fmName'), e = $(list, '#fmEmail'), p = $(list, '#fmPw'); if (n) f.name = n.value; if (e) f.email = e.value; if (p) f.pw = p.value;
      if (!f.all && f.subs.size === 0) { info('Choose subjects', 'Pick at least one subject, or switch to "All subjects".'); return; }
      const btn = $(foot, '#fmGo'); btn.disabled = true; const label0 = btn.textContent; btn.textContent = 'Working...';
      const flags = { can_add_subject: f.addsub, can_add: f.add, can_edit: f.editp, can_delete: f.del, can_request: f.request, all_subjects: f.all, subject_ids: [...f.subs] };
      try {
        if (edit) {
          const { error } = await sb.rpc('set_admin_permissions', { p_id: a.id, p_preset: f.preset, p_add: f.add, p_add_subject: f.addsub, p_edit: f.editp, p_delete: f.del, p_request: f.request, p_all: f.all, p_subjects: [...f.subs] });
          if (error) throw new Error(rpcErr(error));
          closeSheet(m); D.ui.flashPill('Saved', 1800); if (D._amRender) D._amRender();
        } else {
          const r = await fn({ action: 'create_admin', name: f.name, email: f.email, method: f.method, password: f.method === 'password' ? f.pw : undefined, send_email: f.method === 'invite' && f.mail, preset: f.preset, ...flags, redirect: redirectUrl(), request_id: req ? req.id : undefined });
          showResult({ name: f.name, email: r.email || f.email.trim().toLowerCase(), link: r.link, emailed: r.emailed, password: r.password });
          closeSheet(m); if (D._amRender) D._amRender();
        }
      } catch (err) { info('Could not save', err.message); btn.disabled = false; btn.textContent = label0; }
    };
    draw(); openSheet(m);
  }

  // shows the invitation link, or the login details, with Copy / Share
  function showResult(r) {
    const m = sheet('cloudAdminResult', r.password ? 'Login details' : 'Admin added');
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer');
    $(m, '.home-select-sheet-label').textContent = r.name + ' · ' + r.email;
    const text = r.link ? 'You are invited to help manage Study Manager. Open this link and choose your password:\n' + r.link
      : r.password ? 'Study Manager login\nEmail: ' + r.email + '\nTemporary password: ' + r.password + '\nYou will be asked to choose a new password the first time you log in.' : '';
    list.innerHTML = '<div class="am-pad">' +
      (r.emailed ? '<div class="am-note" style="color:#66bb6a;font-size:.92rem">The invitation was emailed to ' + esc(r.email) + '.</div>' : '') +
      (r.link ? '<label class="am-label" style="margin-top:0">Invitation link</label><div class="am-box">' + esc(r.link) + '</div>' : '') +
      (r.password ? '<label class="am-label" style="margin-top:0">Login (email)</label><div class="am-box">' + esc(r.email) + '</div><label class="am-label">Temporary password</label><div class="am-box">' + esc(r.password) + '</div>' : '') +
      (r.link || r.password ? '<div class="am-warn" style="margin:12px 0">' + (r.link ? 'Send it only in a private chat with the person, never in a group. Whoever opens the link first becomes this admin, and it works only once. It expires after a short time, so send it when they are ready.' : 'Share these only with the person, in a private chat. They must choose a new password at first login. This password is shown only now.') + '</div>' : '') + '</div>';
    foot.innerHTML = (text ? '<div class="am-row2" style="margin:0 0 8px"><button class="am-btn" id="rsCopy">Copy ' + (r.link ? 'link' : 'details') + '</button><button class="am-btn pri" id="rsShare">Share</button></div>' : '') + '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="rsDone" style="flex:1">Done</button></div>';
    $(foot, '#rsDone').onclick = () => closeSheet(m);
    if (text) {
      $(foot, '#rsCopy').onclick = async () => { try { await navigator.clipboard.writeText(text); } catch (e) { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); } D.ui.flashPill('Copied', 1800); };
      $(foot, '#rsShare').onclick = async () => { if (navigator.share) { try { await navigator.share({ text }); } catch (e) { /* cancelled */ } } else $(foot, '#rsCopy').click(); };
    }
    openSheet(m);
  }

  // ── an admin asks for someone to be added ─────────────────────────────
  function openRequests() {
    const m = sheet('cloudRequestSheet', 'Request a new admin');
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    label.textContent = 'The Main Admin decides. Nothing happens until they approve.';
    foot.innerHTML = '<button class="home-select-sheet-export-btn" id="rqGo">Send request</button><div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="rqClose" style="flex:1">Close</button></div>';
    $(foot, '#rqClose').onclick = () => closeSheet(m);
    async function draw() {
      const { data, error } = await sb.from('admin_requests').select('*').order('created_at', { ascending: false }).limit(30);
      const mine = error ? [] : (data || []);
      list.innerHTML = '<div class="am-pad"><label class="am-label" style="margin-top:0">Full name</label><input class="am-input" id="rqName" placeholder="Their name">' +
        '<label class="am-label">Email</label><input class="am-input" id="rqEmail" type="email" placeholder="name@example.com" autocapitalize="off">' +
        '<label class="am-label">Reason (optional)</label><input class="am-input" id="rqWhy" placeholder="e.g. Helps me manage Physics notes">' +
        '<p class="am-note">You can have up to 3 requests waiting. Requests expire after 7 days if nobody answers.</p></div>' +
        '<div class="am-label am-pad" style="margin:0">My requests</div>' + (mine.length ? '' : '<div class="am-empty" style="padding:18px">No requests yet.</div>');
      mine.forEach(r => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(r.email) + '</span> <span class="am-chip ' + (r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : r.status === 'pending' ? 'warn' : '') + '">' + esc(r.status) + '</span><small>' + fmt(r.created_at) + (r.decision_note ? ' · “' + esc(r.decision_note) + '”' : '') + '</small>' + (r.status === 'pending' ? '<div class="am-row2"><button class="am-btn" data-w>Withdraw</button></div>' : '');
        const w = $(el, '[data-w]'); if (w) w.onclick = async () => { const { error: e2 } = await sb.rpc('withdraw_admin_request', { p_id: r.id }); if (e2) info('Could not withdraw', rpcErr(e2)); draw(); };
        list.appendChild(el);
      });
      if (error && missing(error)) list.insertAdjacentHTML('afterbegin', '<div class="am-warn">' + NOT_INSTALLED + '</div>');
    }
    $(foot, '#rqGo').onclick = async () => {
      const n = $(list, '#rqName').value, e = $(list, '#rqEmail').value, w = $(list, '#rqWhy').value;
      const { error } = await sb.rpc('submit_admin_request', { p_name: n, p_email: e, p_reason: w || null });
      if (error) { info('Could not send', rpcErr(error)); return; }
      D.ui.flashPill('Request sent', 2200); draw();
    };
    openSheet(m); draw();
  }

  // ── startup: password change, news about requests, menu ───────────────
  async function afterLogin() {
    await D.preload();
    syncDrawer(); markForeign();
    const r = D.role;
    if (r.kind === 'admin' && r.must_change) { passwordModal(); return; }
    if (r.kind === 'suspended') info('Account suspended', 'Your account is suspended. Please contact the Main Admin.');
    if (r.kind === 'revoked') info('No admin access', 'Your admin access has been removed. You can still read everything as a visitor.');
    if (r.news && r.news.length) {
      const lines = r.news.map(n => (n.status === 'approved' ? '✓ Approved: ' : n.status === 'rejected' ? '✗ Rejected: ' : '• ' + n.status + ': ') + n.name + (n.note ? ' (“' + n.note + '”)' : ''));
      info('Your requests', lines.join('\n'));
      sb.rpc('ack_requests').then(() => {}, () => {});
    }
    if (D.isMain && !r.legacy) { try { const { data } = await sb.rpc('my_role'); if (data && data.pending != null) { D.role.pending = data.pending; syncDrawer(); } } catch (e) { /* ignore */ } }
  }
  window.addEventListener('cloud-role', () => {
    syncDrawer(); markForeign();
    const r = D.role;
    if (r.kind === 'admin' && r.must_change) passwordModal();
    else if (r.kind === 'suspended') info('Account suspended', 'Your account has been suspended. Please contact the Main Admin.');
    else if (r.kind === 'revoked') info('Admin access removed', 'Your admin access has been removed. You can still read everything.');
    else if (r.kind === 'admin') D.ui.flashPill('Your permissions were updated', 3000);
  });
  window.AdminUI = { openManage, openRequests, syncDrawer };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterLogin); else afterLogin();
})();
