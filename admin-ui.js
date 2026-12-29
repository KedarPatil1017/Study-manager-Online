/* Study Manager Online - admin screens (Manage users, requests, password change)
   Works with admin-system.sql and the admin-manage server function. If those are not installed yet,
   the screens say so and everything else in the app keeps working as before. */
window._smUiBuild = 151;
(function () {
  'use strict';
  const D = window.CloudDB;
  if (!D) return;
  const sb = D.sb;
  const { sheet, openSheet, closeSheet, esc } = D.ui;
  const $ = (r, s) => r.querySelector(s);
  const shw = e => (D.show ? D.show(e) : e);   // a mobile login is shown as its number
  const rdId = (root, p, kind) => {            // the login ID typed in an Email | Mobile box
    if (kind === 'phone') { const d = D.normPhone(($(root, '#' + p + 'Phone') || {}).value); return d ? { id: D.phoneId(d) } : { err: 'Enter a valid 10-digit mobile number.' }; }
    return { id: String((($(root, '#' + p + 'Email') || {}).value) || '').trim().toLowerCase() };
  };
  const idHtml = (p, kind, email, phone) =>
    '<div class="am-seg"><button type="button" data-id="email" class="' + (kind === 'email' ? 'on' : '') + '">Email</button><button type="button" data-id="phone" class="' + (kind === 'phone' ? 'on' : '') + '">Mobile</button></div>' +
    '<div style="margin-top:8px">' + (kind === 'phone'
      ? '<div class="am-row2" style="margin-top:0"><span class="am-pre">+91</span><input class="am-input" id="' + p + 'Phone" type="tel" inputmode="numeric" autocomplete="off" maxlength="18" value="' + esc(phone || '') + '" placeholder="98765 43210" style="flex:1"></div>'
      : '<input class="am-input" id="' + p + 'Email" type="email" value="' + esc(email || '') + '" placeholder="name@example.com" autocapitalize="off">') + '</div>';
  const NOT_INSTALLED = 'The admin system is not installed on the server yet. Run admin-system.sql in Supabase first.';
  const FN_MISSING = 'The server function "admin-manage" is not deployed yet.';
  const fmt = t => { if (!t) return 'never'; const d = new Date(t); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
  const ago = t => { if (!t) return 'never'; const m = Math.round((Date.now() - new Date(t)) / 60000); if (m < 2) return 'just now'; if (m < 60) return m + ' min ago'; if (m < 1440) return Math.round(m / 60) + ' h ago'; return Math.round(m / 1440) + ' days ago'; };
  const info = (t, m) => { try { showInfoDialog(t, m); } catch (e) { alert(m); } };
  const confirmBox = (t, m, ok, fn) => { try { showConfirmDialog(t, m, ok, fn); } catch (e) { if (confirm(m)) fn(); } };
  const missing = e => /does not exist|schema cache|could not find|not found|404/i.test((e && e.message) || '');
  const NO_NET = 'Internet connection is required. Please connect to the internet and try again.';
  const netWords = m => (navigator.onLine === false || /failed to fetch|networkerror|load failed|network request failed|failed to send/i.test(m || '')) ? NO_NET : m;
  const rpcErr = e => (/row-level security|permission denied/i.test(e.message) ? "You don't have permission to do that." : netWords(e.message));

  // call the server function
  async function fn(body) {
    if (navigator.onLine === false) throw new Error(NO_NET);
    const { data, error } = await sb.functions.invoke('admin-manage', { body });
    if (error) {
      let msg = error.message || 'Request failed';
      try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) { /* not json */ }
      if (navigator.onLine === false) throw new Error(NO_NET);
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
.nt-btn{display:flex;align-items:center;gap:12px;width:calc(100% - 32px);margin:12px 16px 6px;padding:0 16px;height:54px;border-radius:18px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.05);color:#fff;font:inherit;font-size:.95rem;font-weight:600;cursor:pointer;position:relative;text-align:left}
    .nt-btn svg{flex-shrink:0}.nt-btn em{margin-left:auto;font-style:normal;color:#6f6f75;font-size:1.3rem}
    .nt-dot{position:absolute;top:-7px;right:-3px;min-width:24px;height:24px;line-height:20px;border-radius:12px;background:#ff453a;color:#fff;font-style:normal;font-size:.72rem;font-weight:700;text-align:center;padding:0 6px;border:2px solid #000;box-sizing:border-box}
    .nt-filters{flex:0 0 auto;display:flex;gap:6px;padding:10px 16px 12px;overflow-x:auto;scrollbar-width:none}.nt-filters::-webkit-scrollbar{display:none}
    .nt-chip{white-space:nowrap;padding:7px 12px;border-radius:18px;border:none;background:rgba(255,255,255,.07);color:#c9c9ce;font:inherit;font-size:.8rem;font-weight:600;cursor:pointer}.nt-chip.on{background:#fff;color:#000}
    .nt-day{font-size:.7rem;font-weight:700;letter-spacing:.07em;color:#6f6f75;padding:12px 16px 6px}
    .nt-row{position:relative;padding:12px 16px 12px 16px;border-bottom:1px solid #151517;display:flex;flex-wrap:wrap;gap:12px}.nt-row.un{background:#0f0f11}
    .nt-row.un .nt-av{position:relative}.nt-row.un .nt-av::after{content:'';position:absolute;right:-1px;bottom:-1px;width:11px;height:11px;border-radius:50%;background:#fff;border:2px solid #0f0f11;box-sizing:border-box}
    .nt-av{width:40px;height:40px;border-radius:50%;background:#2c2c31;border:1px solid rgba(255,255,255,.1);color:#f2f2f7;font-weight:700;font-size:.9rem;display:flex;align-items:center;justify-content:center;flex-shrink:0}
    .nt-ic{width:36px;height:36px;border-radius:12px;background:transparent;color:rgba(255,255,255,.7);display:flex;align-items:center;justify-content:center;flex-shrink:0}
    .nt-main{flex:1;min-width:0}.nt-t{font-size:.88rem;line-height:1.35;color:#e6e6ea;overflow-wrap:anywhere;word-break:break-word}.nt-row{overflow:hidden}#cloudAdminNotifs .home-select-sheet-list,#cloudAdminNotifs .am-body{overflow-x:hidden}.nt-s{overflow-wrap:anywhere}.nt-t b{color:#fff}.nt-s{font-size:.74rem;color:#7c7c82;margin-top:3px}
    .nt-tg{margin-top:6px;padding:0;border:none;background:none;color:#fff;font:inherit;font-size:.78rem;font-weight:700;cursor:pointer}
    .nt-ex{flex:1 0 100%;border-radius:16px;background:#161618;padding:4px 12px}
    .nt-f{display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid #202023}.nt-f:last-child{border:0}.nt-f.go{cursor:pointer}
    .nt-f b{font-size:.82rem;font-weight:600;display:block;word-break:break-word}.nt-f small{color:#7c7c82;font-size:.7rem}
.nt-fi{width:40px;height:44px;display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,.85);flex-shrink:0}
    .nt-pvb{width:44px;height:54px;border-radius:9px;background:#2a2a2e;border:1px solid #3a3a3e;overflow:hidden;flex-shrink:0;display:flex}.nt-pvb.go{cursor:pointer}
    .nt-pvb.big{width:100%;height:120px;border-radius:10px}.nt-pvb.cov{width:46px;height:58px}
    .pv{display:flex;align-items:center;justify-content:center;width:100%;height:100%;overflow:hidden;color:rgba(255,255,255,.85)}
    .pv img{width:100%;height:100%;object-fit:cover;object-position:top;display:block}.pv[data-pvk="pdf"].pv-on{background:#fff}
    .pv-txt{font-size:.56rem;line-height:1.25;color:#aaa;padding:5px;display:block;text-align:left;word-break:break-word}
    .nt-pvb.big .pv-txt{font-size:.7rem}
    .nt-fi.cov{border-radius:9px;background:#2a2a2e;border:1px solid #3a3a3e;overflow:hidden;width:46px;height:58px}.nt-fi.cov img{width:100%;height:100%;object-fit:cover}
    .nt-fi.big{width:100%;height:70px;border-radius:10px;background:#2a2a2e}
    .nt-more{border:none;background:none;color:#fff;font:inherit;font-size:.74rem;font-weight:700;padding:8px 0;cursor:pointer}
    .nt-vs{flex:1 0 100%;display:flex;gap:8px}.nt-vs>div{flex:1;border-radius:14px;background:#161618;padding:8px;text-align:center}.nt-vs small{display:block;margin-top:6px;color:#8a8a90;font-size:.7rem;line-height:1.35;word-break:break-word}
    .nt-btns{flex:1 0 100%;display:flex;gap:8px}.nt-b{padding:8px 14px;border-radius:16px;border:none;background:rgba(255,255,255,.09);color:#e6e6ea;font:inherit;font-size:.78rem;font-weight:700;cursor:pointer}.nt-b.pri{background:#fff;color:#000}.nt-b:disabled{opacity:.5}
    .nt-done{flex:1 0 100%;color:#b8b8be;font-size:.76rem;font-weight:700}
    [id^="cloudAdmin"] .home-select-sheet-cancel-btn{background:rgba(255,255,255,.07);color:#c7c7cc}
    [id^="cloudAdmin"] .home-select-sheet-cancel-btn:active{background:rgba(255,255,255,.12)}
    [id^="cloudAdmin"] .home-select-sheet-item:active{background:rgba(255,255,255,.05)}
    .am-tab.on{color:var(--accent,#e2e2e6);border-bottom-color:var(--accent,#e2e2e6)}
    .side-drawer #manageAdminsBtn.has-n .dm-chev{display:none}.side-drawer #manageAdminsBtn .am-badge{min-width:22px;height:22px;line-height:22px;border-radius:11px;font-size:.74rem;font-weight:700}
    .am-badge{display:inline-block;min-width:18px;height:18px;line-height:18px;border-radius:9px;background:#e53935;color:#fff;font-size:.68rem;text-align:center;margin-left:5px;padding:0 5px}
    .am-ava{width:44px;height:44px;border-radius:50%;background:#2c2c31;border:1px solid rgba(255,255,255,.1);color:#f2f2f7;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:1.05rem}
    .am-ava.off{background:#242428;color:#9a9aa2}
    .am-chip{display:inline-block;font-size:.68rem;padding:2px 8px;border-radius:9px;background:#2a2a2a;color:#bbb;margin-left:6px;vertical-align:middle}
    .am-chip.ok{background:#2a2a2d;color:#8fd6a4}.am-chip.warn{background:rgba(255,183,77,.16);color:#ffb74d}.am-chip.bad{background:#2a2a2d;color:#ff6961}
    .am-pad{padding:14px 16px}
    .am-label{display:block;font-size:.72rem;font-weight:700;letter-spacing:.5px;color:#888;text-transform:uppercase;margin:14px 0 6px}
    .am-input{width:100%;padding:12px;background:#121212;border:1px solid #333;border-radius:10px;color:#eee;font:inherit;font-size:16px;-webkit-user-select:text;user-select:text}
    .am-input:focus{outline:none;border-color:var(--accent,#e2e2e6)}
    .am-seg{display:flex;background:#121212;border:1px solid #333;border-radius:10px;overflow:hidden}
    .am-seg button{flex:1;padding:10px 4px;background:none;border:none;color:#aaa;font:inherit;font-size:.85rem;font-weight:600;cursor:pointer}
    .am-seg button.on{background:var(--accent,#e2e2e6);color:#000}
    .am-sw{display:flex;align-items:center;justify-content:space-between;padding:11px 0;border-bottom:1px solid #222;gap:12px}
    .am-sw span small{display:block;color:#777;font-size:.74rem;margin-top:2px}
    .am-toggle{width:46px;height:27px;border-radius:14px;background:#3a3a3a;position:relative;flex-shrink:0;cursor:pointer;border:none;transition:background .15s}
    .am-toggle::after{content:'';position:absolute;top:3px;left:3px;width:21px;height:21px;border-radius:50%;background:#fff;transition:transform .15s}
    .am-toggle.on{background:#2e9d4f}.am-toggle.on::after{transform:translateX(19px)}
    .am-note{font-size:.8rem;color:#999;line-height:1.45;margin-top:8px}
    .am-qr{background:#fff;padding:14px;border-radius:14px;width:190px;height:190px;margin:14px auto 8px;box-sizing:content-box}.am-qr svg{width:100%;height:100%;display:block}
    .am-box{background:#121212;border:1px solid #333;border-radius:10px;padding:12px;word-break:break-all;font-size:.82rem;color:#ddd;margin:8px 0;-webkit-user-select:text;user-select:text}
    .am-row2{display:flex;gap:8px;margin-top:8px}.am-row2>*{flex:1}.am-row2>.am-pre{flex:0 0 auto;display:flex;align-items:center;padding:0 12px;background:#121212;border:1px solid #333;border-radius:10px;color:#aaa;font-weight:600}
    .am-btn{padding:12px 10px;border-radius:10px;border:none;font:inherit;font-weight:600;font-size:.9rem;cursor:pointer;background:#2a2a2a;color:#ddd}
    .am-btn.pri{background:var(--accent,#e2e2e6);color:#000}.am-btn.red{background:#2a2a2d;color:#ff6961}.am-btn.grn{background:#2a2a2d;color:#8fd6a4}
    .am-btn:disabled{opacity:.5}
    .am-empty{padding:34px 20px;text-align:center;color:#777;font-size:.9rem}
    .am-warn{margin:14px 16px;padding:12px 14px;border-radius:10px;background:rgba(255,183,77,.12);color:#ffb74d;font-size:.85rem;line-height:1.45}
    .am-hchips{display:flex;gap:7px;padding:12px 16px 2px;overflow-x:auto}.am-hchips button{flex:none;font:inherit;font-size:.78rem;font-weight:500;height:28px;padding:0 12px;border-radius:14px;border:1px solid #2c2c2f;background:none;color:#a1a1a6;cursor:pointer}.am-hchips button.on{background:#2a2a2d;color:#fff;border-color:#2a2a2d}
    .am-hday{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:#8e8e93;font-weight:600;margin:14px 18px 2px}
    .am-hrow{display:flex;gap:12px;padding:12px 16px!important;border-bottom:1px solid #222225!important}
    .am-hic{width:34px;height:34px;border-radius:50%;background:#222225;display:flex;align-items:center;justify-content:center;flex:none;color:#d8d8dc}
    .am-hbody{min-width:0;flex:1}.am-htx{font-size:.86rem;line-height:1.38;color:#c7c7cc;overflow-wrap:anywhere}.am-htx b{color:#f2f2f4;font-weight:600}
    .am-hmail{display:block;font-size:.76rem;color:#8e8e93}
    .am-hbody small{display:flex!important;gap:8px;align-items:center;flex-wrap:wrap;color:#8e8e93!important;font-size:.72rem!important;margin-top:4px!important}
    .am-hbody small u{text-decoration:none;border:1px solid #333;border-radius:9px;padding:1px 8px;font-size:.66rem;color:#a1a1a6}
    .am-asub{color:#8e8e93}
    #cloudAdminSheet .home-select-sheet-row2:has(> #amClose){display:none!important}
        .home-select-sheet-item:has(> .am-ava){background:#1c1c1e;border:1px solid #2a2a2d;border-radius:18px;margin:10px 16px 0;padding:14px}
    .am-more::before{content:''!important;display:block;width:18px;height:18px;background:currentColor;-webkit-mask:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22black%22%3E%3Ccircle cx=%225.5%22 cy=%2212%22 r=%221.8%22/%3E%3Ccircle cx=%2212%22 cy=%2212%22 r=%221.8%22/%3E%3Ccircle cx=%2218.5%22 cy=%2212%22 r=%221.8%22/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22black%22%3E%3Ccircle cx=%225.5%22 cy=%2212%22 r=%221.8%22/%3E%3Ccircle cx=%2212%22 cy=%2212%22 r=%221.8%22/%3E%3Ccircle cx=%2218.5%22 cy=%2212%22 r=%221.8%22/%3E%3C/svg%3E") center/contain no-repeat}
    .am-more{font-size:0!important;display:flex;align-items:center}
    .am-rqtop{display:flex;gap:12px;align-items:center}.am-rqtxt{min-width:0;flex:1;word-break:break-word}.am-rqtop .am-ava{flex:none}.am-tbar{display:flex;align-items:center;gap:10px;padding:2px 2px 12px}.am-tcount{flex:1;color:#a1a1a6;font-size:.86rem}
.am-tb{background:#2a2a2d;color:#f2f2f4;border:none;border-radius:12px;height:36px;padding:0 16px;font-weight:600;font-size:.86rem;font-family:inherit;cursor:pointer}
.am-selrow{display:flex;align-items:center;gap:12px;cursor:pointer}.am-selrow>*:not(.am-ck){min-width:0}.am-selrow .am-row2{display:none}.am-selrow .am-pvrow{flex:1;min-width:0}
.am-selrow.on{border-color:#e5e5ea!important}
.am-ck{flex:none;width:26px;height:26px;border-radius:50%;border:1.6px solid #5a5a5e;display:flex;align-items:center;justify-content:center;color:transparent}
.am-selrow.on .am-ck{background:#e5e5ea;border-color:#e5e5ea;color:#000}.am-ck svg{width:15px;height:15px}
.am-hist{padding:11px 16px;border-bottom:1px solid #222;font-size:.86rem;line-height:1.4}.am-hist small{display:block;color:#777;font-size:.74rem;margin-top:2px}
    .am-sub{display:flex;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid #1f1f1f;cursor:pointer}
    .am-sub img,.am-sub .ph{width:48px;height:48px;border-radius:10px;object-fit:cover;background:#222;flex-shrink:0;display:flex;align-items:center;justify-content:center}
    .am-chk{width:24px;height:24px;border-radius:50%;border:1.5px solid #4a4a50;margin-left:auto;flex-shrink:0;display:flex;align-items:center;justify-content:center;color:#000;box-sizing:border-box;transition:background .15s,border-color .15s}
    .am-sub.on .am-chk{background:var(--accent,#e2e2e6);border-color:var(--accent,#e2e2e6)}.am-sub.on .am-chk svg{animation:amPop .18s ease-out}
    @keyframes amPop{from{transform:scale(.4);opacity:0}to{transform:scale(1);opacity:1}}
    .am-sub.lk{cursor:default}.am-sub.lk .am-chk{border:none;width:auto;color:#8e8e93;background:none}
    #cloudAdminSheet .home-select-sheet,#cloudAdminForm .home-select-sheet,#cloudRequestSheet .home-select-sheet{max-width:560px}
    #cloudAdminSheet .home-select-sheet-list,#cloudAdminForm .home-select-sheet-list,#cloudRequestSheet .home-select-sheet-list{min-height:240px}
    @media (min-width:1024px) and (pointer:fine){#cloudAdminSheet .home-select-sheet{max-width:720px}}
    html.foreign .am-never{display:none}
    .am-pvrow{display:flex;gap:12px;align-items:flex-start}.am-pvtxt{flex:1;min-width:0}
    .am-pv{width:64px;height:64px;flex:0 0 64px;border-radius:12px;background:#1b1b1b;border:1px solid #2a2a2a;overflow:hidden;display:flex;align-items:center;justify-content:center}
    .am-pv[data-open]{cursor:pointer}.am-pv img{width:100%;height:100%;object-fit:cover;display:block}
    .am-pv-ic{font-weight:700;font-size:.8rem;color:#9ab;letter-spacing:.03em}.am-pv-tx{font-size:.62rem;line-height:1.25;color:#aaa;padding:6px;display:block;max-height:100%;overflow:hidden;word-break:break-word}
    /* parts of the app an admin may not use (the server also refuses them) */
    html.not-main .main-only{display:none!important}
    html.not-main #importDirectBtn,html.not-main #exportAccordionBtn,html.not-main #exportSubmenu{display:none!important}
    html.no-add button[onclick="openAddContentMenu()"],html.no-addsubject [data-testid="header-add-btn"]{display:none!important}
    html.no-editsubject .detail-overlay-btn[title="Edit subject"]{display:none!important}
    /* home screen: ordering, the app title/icon and exporting belong to the Main Admin; an admin only gets the tools that fit their rights and subjects */
    html.not-main .drag-handle-card,html.not-main #matPencilBtn,html.not-main #homeSelectExportBtn,
    html.not-main #headerEditPopupMenu > :not(:first-child){display:none!important}
    html.not-main.no-delete #headerPencilBtn,html.no-delete #homeSelectDeleteBtn{display:none!important}
    .subject-card.x-ed .subject-actions [data-testid^="edit-subject"],.subject-card.x-dl .subject-actions .action-icon.delete{display:none!important}
    html.not-main .subject-card.x-ed.x-dl .subject-actions,.subject-card.foreign .subject-actions{display:none!important}
    html.no-edit #matPencilBtn{display:none!important}
    html.s-noedit .drag-handle{display:none!important}
    /* each material follows the rights in ITS OWN subject (set on the item by the app), so nothing leaks from one subject to another */
    .xi-ed .drag-handle,
    .xi-ed .edit-action-panel > *:not([onclick^="downloadContent"]):not(.edit-panel-rename-row):not(label.edit-panel-btn),
    .xi-ed .mat-edit-panel > *:not([onclick*="downloadContent"]):not(label.edit-panel-btn):not([onclick*="openCopyMaterialModal"]){display:none!important}
    .xi-ad .edit-action-panel > label.edit-panel-btn,.xi-ad .mat-edit-panel > label.edit-panel-btn,.xi-ad .mat-edit-panel > [onclick*="openCopyMaterialModal"]{display:none!important}
    .xi-dl .content-action-btn.delete,.xi-dl .material-action-btn.delete{display:none!important}
    html.no-delete .content-select-action-btn.delete{display:none!important}
    html.foreign button[onclick="openAddContentMenu()"],html.foreign .detail-overlay-btn[title="Edit subject"],
    html.foreign .drag-handle,html.foreign .drag-handle-card,html.foreign .content-action-btn.delete,
    html.foreign .edit-action-panel > *:not([onclick^="downloadContent"]):not(.edit-panel-rename-row),
    html.foreign .content-select-action-btn.delete{display:none!important}
    .subject-card.foreign .subject-actions,.material-item.foreign .material-action-btn.delete,.material-item.foreign .mat-menu-btn{display:none!important}
    /* the open subject: only the tools that fit this admin's rights in THIS subject (own subject, chosen subject, or locked) */
    html.s-noadd button[onclick="openAddContentMenu()"]{display:none!important}
    html.s-noeditsub .detail-overlay-btn[title="Edit subject"]{display:none!important}
    html.s-nodel .content-select-action-btn.delete{display:none!important}
    .am-lim{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:2px 0 8px;padding:11px 14px;background:#161618;border:1px solid #262628;border-radius:14px}
    .am-lim span{font-size:.92rem;color:#eee}.am-lim span small{display:block;color:#777;font-size:.74rem;margin-top:2px}
    .am-pick{display:inline-flex;align-items:center;gap:8px;background:#26262a;color:#fff;border:1px solid #3a3a3f;border-radius:999px;padding:8px 12px 8px 16px;font:inherit;font-size:.92rem;font-weight:700;cursor:pointer;white-space:nowrap;transition:background .15s}
    .am-pick:active{background:#303036}.am-pick svg{width:12px;height:12px;opacity:.7}
    .am-chips{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;padding:18px 18px 8px}
    .am-chipn{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;height:72px;border-radius:16px;background:#1c1c1e;border:1px solid #2e2e32;color:#fff;font:inherit;font-size:1.55rem;font-weight:700;cursor:pointer;transition:background .15s,transform .1s}
    .am-chipn small{font-size:.7rem;font-weight:500;color:#8a8a90}
    .am-chipn:active{transform:scale(.97)}
    .am-chipn.on{background:var(--accent,#e2e2e6);border-color:var(--accent,#e2e2e6);color:#000}.am-chipn.on small{color:rgba(0,0,0,.65)}
    .am-chipn.wide{grid-column:1/-1;flex-direction:row;height:56px;font-size:1rem;gap:10px}
    /* the four tools of the Main Admin (drag, edit, delete, lock) stay inside the tile: two rows of two on a phone */
    @media (max-width:700px){.subject-actions.am-4{max-width:94px;flex-wrap:wrap;justify-content:flex-end}}
    /* lock */
    .action-icon.am-lock{display:none}html:not(.not-main) .action-icon.am-lock{display:flex}
    .action-icon.am-lock.on{background:rgba(255,255,255,.9)!important;color:#111!important}
    .subject-card.is-locked::before{content:"";position:absolute;top:8px;left:8px;width:26px;height:26px;border-radius:50%;z-index:3;background:rgba(0,0,0,.62) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='5' y='11' width='14' height='9' rx='2'/%3E%3Cpath d='M8 11V8a4 4 0 0 1 8 0v3'/%3E%3C/svg%3E") center/15px no-repeat;pointer-events:none}
    /* private subject (only the Main Admin sees it): a small eye badge beside the lock badge */
    .subject-card.is-private::after{content:"";position:absolute;top:8px;left:8px;width:26px;height:26px;border-radius:50%;z-index:3;background:rgba(0,0,0,.62) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M17.9 17.9A10.1 10.1 0 0 1 12 20c-6.5 0-10-8-10-8a18.5 18.5 0 0 1 5.1-6.1M9.9 4.2A9.1 9.1 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2'/%3E%3Cpath d='M2 2l20 20'/%3E%3C/svg%3E") center/15px no-repeat;pointer-events:none}
    .subject-card.is-locked.is-private::after{left:40px}
    .am-priv-item{display:none}html:not(.not-main) .am-priv-item{display:flex}
  `;
  function injectCss() { if (document.getElementById('amStyle')) return; const st = document.createElement('style'); st.id = 'amStyle'; st.textContent = CSS; document.head.appendChild(st); }
  injectCss();

  // closing a small pop-up: it fades out the same way the app's other pop-ups do, then goes
  function amGone(m) { try { m.classList.add('hiding'); } catch (e) {} setTimeout(() => { try { m.remove(); } catch (e) {} }, 170); }
  // small text-input popup
  function askText(title, placeholder, okLabel) {
    return new Promise(res => {
      const m = document.createElement('div'); m.className = 'modal show'; m.style.zIndex = 10600;
      m.innerHTML = '<div class="modal-content"><div class="modal-header"><h2 class="modal-title"></h2></div><textarea class="am-input" rows="3" style="resize:none"></textarea><div class="am-row2" style="margin-top:14px"><button class="am-btn" data-n>Cancel</button><button class="am-btn pri" data-y></button></div></div>';
      $(m, '.modal-title').textContent = title; $(m, 'textarea').placeholder = placeholder || ''; $(m, '[data-y]').textContent = okLabel || 'OK';
      const done = v => { amGone(m); res(v); };
      $(m, '[data-n]').onclick = () => done(null); $(m, '[data-y]').onclick = () => done($(m, 'textarea').value.trim());
      document.body.appendChild(m); setTimeout(() => $(m, 'textarea').focus(), 100);
    });
  }

  // QR code maker (qrcode-generator 1.4.4, MIT licence, Kazuhiko Arase), kept inside this file so it works with no extra download
  const qrcode = (function () { var module = undefined, exports = undefined, define = undefined; var qrcode=function(){var t=function(t,r){var e=t,n=g[r],o=null,i=0,a=null,u=[],f={},c=function(t,r){o=function(t){for(var r=new Array(t),e=0;e<t;e+=1){r[e]=new Array(t);for(var n=0;n<t;n+=1)r[e][n]=null}return r}(i=4*e+17),l(0,0),l(i-7,0),l(0,i-7),s(),h(),d(t,r),e>=7&&v(t),null==a&&(a=p(e,n,u)),w(a,r)},l=function(t,r){for(var e=-1;e<=7;e+=1)if(!(t+e<=-1||i<=t+e))for(var n=-1;n<=7;n+=1)r+n<=-1||i<=r+n||(o[t+e][r+n]=0<=e&&e<=6&&(0==n||6==n)||0<=n&&n<=6&&(0==e||6==e)||2<=e&&e<=4&&2<=n&&n<=4)},h=function(){for(var t=8;t<i-8;t+=1)null==o[t][6]&&(o[t][6]=t%2==0);for(var r=8;r<i-8;r+=1)null==o[6][r]&&(o[6][r]=r%2==0)},s=function(){for(var t=B.getPatternPosition(e),r=0;r<t.length;r+=1)for(var n=0;n<t.length;n+=1){var i=t[r],a=t[n];if(null==o[i][a])for(var u=-2;u<=2;u+=1)for(var f=-2;f<=2;f+=1)o[i+u][a+f]=-2==u||2==u||-2==f||2==f||0==u&&0==f}},v=function(t){for(var r=B.getBCHTypeNumber(e),n=0;n<18;n+=1){var a=!t&&1==(r>>n&1);o[Math.floor(n/3)][n%3+i-8-3]=a}for(n=0;n<18;n+=1){a=!t&&1==(r>>n&1);o[n%3+i-8-3][Math.floor(n/3)]=a}},d=function(t,r){for(var e=n<<3|r,a=B.getBCHTypeInfo(e),u=0;u<15;u+=1){var f=!t&&1==(a>>u&1);u<6?o[u][8]=f:u<8?o[u+1][8]=f:o[i-15+u][8]=f}for(u=0;u<15;u+=1){f=!t&&1==(a>>u&1);u<8?o[8][i-u-1]=f:u<9?o[8][15-u-1+1]=f:o[8][15-u-1]=f}o[i-8][8]=!t},w=function(t,r){for(var e=-1,n=i-1,a=7,u=0,f=B.getMaskFunction(r),c=i-1;c>0;c-=2)for(6==c&&(c-=1);;){for(var g=0;g<2;g+=1)if(null==o[n][c-g]){var l=!1;u<t.length&&(l=1==(t[u]>>>a&1)),f(n,c-g)&&(l=!l),o[n][c-g]=l,-1==(a-=1)&&(u+=1,a=7)}if((n+=e)<0||i<=n){n-=e,e=-e;break}}},p=function(t,r,e){for(var n=A.getRSBlocks(t,r),o=b(),i=0;i<e.length;i+=1){var a=e[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var u=0;for(i=0;i<n.length;i+=1)u+=n[i].dataCount;if(o.getLengthInBits()>8*u)throw"code length overflow. ("+o.getLengthInBits()+">"+8*u+")";for(o.getLengthInBits()+4<=8*u&&o.put(0,4);o.getLengthInBits()%8!=0;)o.putBit(!1);for(;!(o.getLengthInBits()>=8*u||(o.put(236,8),o.getLengthInBits()>=8*u));)o.put(17,8);return function(t,r){for(var e=0,n=0,o=0,i=new Array(r.length),a=new Array(r.length),u=0;u<r.length;u+=1){var f=r[u].dataCount,c=r[u].totalCount-f;n=Math.max(n,f),o=Math.max(o,c),i[u]=new Array(f);for(var g=0;g<i[u].length;g+=1)i[u][g]=255&t.getBuffer()[g+e];e+=f;var l=B.getErrorCorrectPolynomial(c),h=k(i[u],l.getLength()-1).mod(l);for(a[u]=new Array(l.getLength()-1),g=0;g<a[u].length;g+=1){var s=g+h.getLength()-a[u].length;a[u][g]=s>=0?h.getAt(s):0}}var v=0;for(g=0;g<r.length;g+=1)v+=r[g].totalCount;var d=new Array(v),w=0;for(g=0;g<n;g+=1)for(u=0;u<r.length;u+=1)g<i[u].length&&(d[w]=i[u][g],w+=1);for(g=0;g<o;g+=1)for(u=0;u<r.length;u+=1)g<a[u].length&&(d[w]=a[u][g],w+=1);return d}(o,n)};f.addData=function(t,r){var e=null;switch(r=r||"Byte"){case"Numeric":e=M(t);break;case"Alphanumeric":e=x(t);break;case"Byte":e=m(t);break;case"Kanji":e=L(t);break;default:throw"mode:"+r}u.push(e),a=null},f.isDark=function(t,r){if(t<0||i<=t||r<0||i<=r)throw t+","+r;return o[t][r]},f.getModuleCount=function(){return i},f.make=function(){if(e<1){for(var t=1;t<40;t++){for(var r=A.getRSBlocks(t,n),o=b(),i=0;i<u.length;i++){var a=u[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var g=0;for(i=0;i<r.length;i++)g+=r[i].dataCount;if(o.getLengthInBits()<=8*g)break}e=t}c(!1,function(){for(var t=0,r=0,e=0;e<8;e+=1){c(!0,e);var n=B.getLostPoint(f);(0==e||t>n)&&(t=n,r=e)}return r}())},f.createTableTag=function(t,r){t=t||2;var e="";e+='<table style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: "+(r=void 0===r?4*t:r)+"px;",e+='">',e+="<tbody>";for(var n=0;n<f.getModuleCount();n+=1){e+="<tr>";for(var o=0;o<f.getModuleCount();o+=1)e+='<td style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: 0px;",e+=" width: "+t+"px;",e+=" height: "+t+"px;",e+=" background-color: ",e+=f.isDark(n,o)?"#000000":"#ffffff",e+=";",e+='"/>';e+="</tr>"}return e+="</tbody>",e+="</table>"},f.createSvgTag=function(t,r,e,n){var o={};"object"==typeof arguments[0]&&(t=(o=arguments[0]).cellSize,r=o.margin,e=o.alt,n=o.title),t=t||2,r=void 0===r?4*t:r,(e="string"==typeof e?{text:e}:e||{}).text=e.text||null,e.id=e.text?e.id||"qrcode-description":null,(n="string"==typeof n?{text:n}:n||{}).text=n.text||null,n.id=n.text?n.id||"qrcode-title":null;var i,a,u,c,g=f.getModuleCount()*t+2*r,l="";for(c="l"+t+",0 0,"+t+" -"+t+",0 0,-"+t+"z ",l+='<svg version="1.1" xmlns="http://www.w3.org/2000/svg"',l+=o.scalable?"":' width="'+g+'px" height="'+g+'px"',l+=' viewBox="0 0 '+g+" "+g+'" ',l+=' preserveAspectRatio="xMinYMin meet"',l+=n.text||e.text?' role="img" aria-labelledby="'+y([n.id,e.id].join(" ").trim())+'"':"",l+=">",l+=n.text?'<title id="'+y(n.id)+'">'+y(n.text)+"</title>":"",l+=e.text?'<description id="'+y(e.id)+'">'+y(e.text)+"</description>":"",l+='<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>',l+='<path d="',a=0;a<f.getModuleCount();a+=1)for(u=a*t+r,i=0;i<f.getModuleCount();i+=1)f.isDark(a,i)&&(l+="M"+(i*t+r)+","+u+c);return l+='" stroke="transparent" fill="black"/>',l+="</svg>"},f.createDataURL=function(t,r){t=t||2,r=void 0===r?4*t:r;var e=f.getModuleCount()*t+2*r,n=r,o=e-r;return I(e,e,function(r,e){if(n<=r&&r<o&&n<=e&&e<o){var i=Math.floor((r-n)/t),a=Math.floor((e-n)/t);return f.isDark(a,i)?0:1}return 1})},f.createImgTag=function(t,r,e){t=t||2,r=void 0===r?4*t:r;var n=f.getModuleCount()*t+2*r,o="";return o+="<img",o+=' src="',o+=f.createDataURL(t,r),o+='"',o+=' width="',o+=n,o+='"',o+=' height="',o+=n,o+='"',e&&(o+=' alt="',o+=y(e),o+='"'),o+="/>"};var y=function(t){for(var r="",e=0;e<t.length;e+=1){var n=t.charAt(e);switch(n){case"<":r+="&lt;";break;case">":r+="&gt;";break;case"&":r+="&amp;";break;case'"':r+="&quot;";break;default:r+=n}}return r};return f.createASCII=function(t,r){if((t=t||1)<2)return function(t){t=void 0===t?2:t;var r,e,n,o,i,a=1*f.getModuleCount()+2*t,u=t,c=a-t,g={"██":"█","█ ":"▀"," █":"▄","  ":" "},l={"██":"▀","█ ":"▀"," █":" ","  ":" "},h="";for(r=0;r<a;r+=2){for(n=Math.floor((r-u)/1),o=Math.floor((r+1-u)/1),e=0;e<a;e+=1)i="█",u<=e&&e<c&&u<=r&&r<c&&f.isDark(n,Math.floor((e-u)/1))&&(i=" "),u<=e&&e<c&&u<=r+1&&r+1<c&&f.isDark(o,Math.floor((e-u)/1))?i+=" ":i+="█",h+=t<1&&r+1>=c?l[i]:g[i];h+="\n"}return a%2&&t>0?h.substring(0,h.length-a-1)+Array(a+1).join("▀"):h.substring(0,h.length-1)}(r);t-=1,r=void 0===r?2*t:r;var e,n,o,i,a=f.getModuleCount()*t+2*r,u=r,c=a-r,g=Array(t+1).join("██"),l=Array(t+1).join("  "),h="",s="";for(e=0;e<a;e+=1){for(o=Math.floor((e-u)/t),s="",n=0;n<a;n+=1)i=1,u<=n&&n<c&&u<=e&&e<c&&f.isDark(o,Math.floor((n-u)/t))&&(i=0),s+=i?g:l;for(o=0;o<t;o+=1)h+=s+"\n"}return h.substring(0,h.length-1)},f.renderTo2dContext=function(t,r){r=r||2;for(var e=f.getModuleCount(),n=0;n<e;n++)for(var o=0;o<e;o++)t.fillStyle=f.isDark(n,o)?"black":"white",t.fillRect(n*r,o*r,r,r)},f};t.stringToBytes=(t.stringToBytesFuncs={default:function(t){for(var r=[],e=0;e<t.length;e+=1){var n=t.charCodeAt(e);r.push(255&n)}return r}}).default,t.createStringToBytes=function(t,r){var e=function(){for(var e=S(t),n=function(){var t=e.read();if(-1==t)throw"eof";return t},o=0,i={};;){var a=e.read();if(-1==a)break;var u=n(),f=n()<<8|n();i[String.fromCharCode(a<<8|u)]=f,o+=1}if(o!=r)throw o+" != "+r;return i}(),n="?".charCodeAt(0);return function(t){for(var r=[],o=0;o<t.length;o+=1){var i=t.charCodeAt(o);if(i<128)r.push(i);else{var a=e[t.charAt(o)];"number"==typeof a?(255&a)==a?r.push(a):(r.push(a>>>8),r.push(255&a)):r.push(n)}}return r}};var r,e,n,o,i,a=1,u=2,f=4,c=8,g={L:1,M:0,Q:3,H:2},l=0,h=1,s=2,v=3,d=4,w=5,p=6,y=7,B=(r=[[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90],[6,28,50,72,94],[6,26,50,74,98],[6,30,54,78,102],[6,28,54,80,106],[6,32,58,84,110],[6,30,58,86,114],[6,34,62,90,118],[6,26,50,74,98,122],[6,30,54,78,102,126],[6,26,52,78,104,130],[6,30,56,82,108,134],[6,34,60,86,112,138],[6,30,58,86,114,142],[6,34,62,90,118,146],[6,30,54,78,102,126,150],[6,24,50,76,102,128,154],[6,28,54,80,106,132,158],[6,32,58,84,110,136,162],[6,26,54,82,110,138,166],[6,30,58,86,114,142,170]],e=1335,n=7973,i=function(t){for(var r=0;0!=t;)r+=1,t>>>=1;return r},(o={}).getBCHTypeInfo=function(t){for(var r=t<<10;i(r)-i(e)>=0;)r^=e<<i(r)-i(e);return 21522^(t<<10|r)},o.getBCHTypeNumber=function(t){for(var r=t<<12;i(r)-i(n)>=0;)r^=n<<i(r)-i(n);return t<<12|r},o.getPatternPosition=function(t){return r[t-1]},o.getMaskFunction=function(t){switch(t){case l:return function(t,r){return(t+r)%2==0};case h:return function(t,r){return t%2==0};case s:return function(t,r){return r%3==0};case v:return function(t,r){return(t+r)%3==0};case d:return function(t,r){return(Math.floor(t/2)+Math.floor(r/3))%2==0};case w:return function(t,r){return t*r%2+t*r%3==0};case p:return function(t,r){return(t*r%2+t*r%3)%2==0};case y:return function(t,r){return(t*r%3+(t+r)%2)%2==0};default:throw"bad maskPattern:"+t}},o.getErrorCorrectPolynomial=function(t){for(var r=k([1],0),e=0;e<t;e+=1)r=r.multiply(k([1,C.gexp(e)],0));return r},o.getLengthInBits=function(t,r){if(1<=r&&r<10)switch(t){case a:return 10;case u:return 9;case f:case c:return 8;default:throw"mode:"+t}else if(r<27)switch(t){case a:return 12;case u:return 11;case f:return 16;case c:return 10;default:throw"mode:"+t}else{if(!(r<41))throw"type:"+r;switch(t){case a:return 14;case u:return 13;case f:return 16;case c:return 12;default:throw"mode:"+t}}},o.getLostPoint=function(t){for(var r=t.getModuleCount(),e=0,n=0;n<r;n+=1)for(var o=0;o<r;o+=1){for(var i=0,a=t.isDark(n,o),u=-1;u<=1;u+=1)if(!(n+u<0||r<=n+u))for(var f=-1;f<=1;f+=1)o+f<0||r<=o+f||0==u&&0==f||a==t.isDark(n+u,o+f)&&(i+=1);i>5&&(e+=3+i-5)}for(n=0;n<r-1;n+=1)for(o=0;o<r-1;o+=1){var c=0;t.isDark(n,o)&&(c+=1),t.isDark(n+1,o)&&(c+=1),t.isDark(n,o+1)&&(c+=1),t.isDark(n+1,o+1)&&(c+=1),0!=c&&4!=c||(e+=3)}for(n=0;n<r;n+=1)for(o=0;o<r-6;o+=1)t.isDark(n,o)&&!t.isDark(n,o+1)&&t.isDark(n,o+2)&&t.isDark(n,o+3)&&t.isDark(n,o+4)&&!t.isDark(n,o+5)&&t.isDark(n,o+6)&&(e+=40);for(o=0;o<r;o+=1)for(n=0;n<r-6;n+=1)t.isDark(n,o)&&!t.isDark(n+1,o)&&t.isDark(n+2,o)&&t.isDark(n+3,o)&&t.isDark(n+4,o)&&!t.isDark(n+5,o)&&t.isDark(n+6,o)&&(e+=40);var g=0;for(o=0;o<r;o+=1)for(n=0;n<r;n+=1)t.isDark(n,o)&&(g+=1);return e+=Math.abs(100*g/r/r-50)/5*10},o),C=function(){for(var t=new Array(256),r=new Array(256),e=0;e<8;e+=1)t[e]=1<<e;for(e=8;e<256;e+=1)t[e]=t[e-4]^t[e-5]^t[e-6]^t[e-8];for(e=0;e<255;e+=1)r[t[e]]=e;var n={glog:function(t){if(t<1)throw"glog("+t+")";return r[t]},gexp:function(r){for(;r<0;)r+=255;for(;r>=256;)r-=255;return t[r]}};return n}();function k(t,r){if(void 0===t.length)throw t.length+"/"+r;var e=function(){for(var e=0;e<t.length&&0==t[e];)e+=1;for(var n=new Array(t.length-e+r),o=0;o<t.length-e;o+=1)n[o]=t[o+e];return n}(),n={getAt:function(t){return e[t]},getLength:function(){return e.length},multiply:function(t){for(var r=new Array(n.getLength()+t.getLength()-1),e=0;e<n.getLength();e+=1)for(var o=0;o<t.getLength();o+=1)r[e+o]^=C.gexp(C.glog(n.getAt(e))+C.glog(t.getAt(o)));return k(r,0)},mod:function(t){if(n.getLength()-t.getLength()<0)return n;for(var r=C.glog(n.getAt(0))-C.glog(t.getAt(0)),e=new Array(n.getLength()),o=0;o<n.getLength();o+=1)e[o]=n.getAt(o);for(o=0;o<t.getLength();o+=1)e[o]^=C.gexp(C.glog(t.getAt(o))+r);return k(e,0).mod(t)}};return n}var A=function(){var t=[[1,26,19],[1,26,16],[1,26,13],[1,26,9],[1,44,34],[1,44,28],[1,44,22],[1,44,16],[1,70,55],[1,70,44],[2,35,17],[2,35,13],[1,100,80],[2,50,32],[2,50,24],[4,25,9],[1,134,108],[2,67,43],[2,33,15,2,34,16],[2,33,11,2,34,12],[2,86,68],[4,43,27],[4,43,19],[4,43,15],[2,98,78],[4,49,31],[2,32,14,4,33,15],[4,39,13,1,40,14],[2,121,97],[2,60,38,2,61,39],[4,40,18,2,41,19],[4,40,14,2,41,15],[2,146,116],[3,58,36,2,59,37],[4,36,16,4,37,17],[4,36,12,4,37,13],[2,86,68,2,87,69],[4,69,43,1,70,44],[6,43,19,2,44,20],[6,43,15,2,44,16],[4,101,81],[1,80,50,4,81,51],[4,50,22,4,51,23],[3,36,12,8,37,13],[2,116,92,2,117,93],[6,58,36,2,59,37],[4,46,20,6,47,21],[7,42,14,4,43,15],[4,133,107],[8,59,37,1,60,38],[8,44,20,4,45,21],[12,33,11,4,34,12],[3,145,115,1,146,116],[4,64,40,5,65,41],[11,36,16,5,37,17],[11,36,12,5,37,13],[5,109,87,1,110,88],[5,65,41,5,66,42],[5,54,24,7,55,25],[11,36,12,7,37,13],[5,122,98,1,123,99],[7,73,45,3,74,46],[15,43,19,2,44,20],[3,45,15,13,46,16],[1,135,107,5,136,108],[10,74,46,1,75,47],[1,50,22,15,51,23],[2,42,14,17,43,15],[5,150,120,1,151,121],[9,69,43,4,70,44],[17,50,22,1,51,23],[2,42,14,19,43,15],[3,141,113,4,142,114],[3,70,44,11,71,45],[17,47,21,4,48,22],[9,39,13,16,40,14],[3,135,107,5,136,108],[3,67,41,13,68,42],[15,54,24,5,55,25],[15,43,15,10,44,16],[4,144,116,4,145,117],[17,68,42],[17,50,22,6,51,23],[19,46,16,6,47,17],[2,139,111,7,140,112],[17,74,46],[7,54,24,16,55,25],[34,37,13],[4,151,121,5,152,122],[4,75,47,14,76,48],[11,54,24,14,55,25],[16,45,15,14,46,16],[6,147,117,4,148,118],[6,73,45,14,74,46],[11,54,24,16,55,25],[30,46,16,2,47,17],[8,132,106,4,133,107],[8,75,47,13,76,48],[7,54,24,22,55,25],[22,45,15,13,46,16],[10,142,114,2,143,115],[19,74,46,4,75,47],[28,50,22,6,51,23],[33,46,16,4,47,17],[8,152,122,4,153,123],[22,73,45,3,74,46],[8,53,23,26,54,24],[12,45,15,28,46,16],[3,147,117,10,148,118],[3,73,45,23,74,46],[4,54,24,31,55,25],[11,45,15,31,46,16],[7,146,116,7,147,117],[21,73,45,7,74,46],[1,53,23,37,54,24],[19,45,15,26,46,16],[5,145,115,10,146,116],[19,75,47,10,76,48],[15,54,24,25,55,25],[23,45,15,25,46,16],[13,145,115,3,146,116],[2,74,46,29,75,47],[42,54,24,1,55,25],[23,45,15,28,46,16],[17,145,115],[10,74,46,23,75,47],[10,54,24,35,55,25],[19,45,15,35,46,16],[17,145,115,1,146,116],[14,74,46,21,75,47],[29,54,24,19,55,25],[11,45,15,46,46,16],[13,145,115,6,146,116],[14,74,46,23,75,47],[44,54,24,7,55,25],[59,46,16,1,47,17],[12,151,121,7,152,122],[12,75,47,26,76,48],[39,54,24,14,55,25],[22,45,15,41,46,16],[6,151,121,14,152,122],[6,75,47,34,76,48],[46,54,24,10,55,25],[2,45,15,64,46,16],[17,152,122,4,153,123],[29,74,46,14,75,47],[49,54,24,10,55,25],[24,45,15,46,46,16],[4,152,122,18,153,123],[13,74,46,32,75,47],[48,54,24,14,55,25],[42,45,15,32,46,16],[20,147,117,4,148,118],[40,75,47,7,76,48],[43,54,24,22,55,25],[10,45,15,67,46,16],[19,148,118,6,149,119],[18,75,47,31,76,48],[34,54,24,34,55,25],[20,45,15,61,46,16]],r=function(t,r){var e={};return e.totalCount=t,e.dataCount=r,e},e={};return e.getRSBlocks=function(e,n){var o=function(r,e){switch(e){case g.L:return t[4*(r-1)+0];case g.M:return t[4*(r-1)+1];case g.Q:return t[4*(r-1)+2];case g.H:return t[4*(r-1)+3];default:return}}(e,n);if(void 0===o)throw"bad rs block @ typeNumber:"+e+"/errorCorrectionLevel:"+n;for(var i=o.length/3,a=[],u=0;u<i;u+=1)for(var f=o[3*u+0],c=o[3*u+1],l=o[3*u+2],h=0;h<f;h+=1)a.push(r(c,l));return a},e}(),b=function(){var t=[],r=0,e={getBuffer:function(){return t},getAt:function(r){var e=Math.floor(r/8);return 1==(t[e]>>>7-r%8&1)},put:function(t,r){for(var n=0;n<r;n+=1)e.putBit(1==(t>>>r-n-1&1))},getLengthInBits:function(){return r},putBit:function(e){var n=Math.floor(r/8);t.length<=n&&t.push(0),e&&(t[n]|=128>>>r%8),r+=1}};return e},M=function(t){var r=a,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+2<r.length;)t.put(o(r.substring(n,n+3)),10),n+=3;n<r.length&&(r.length-n==1?t.put(o(r.substring(n,n+1)),4):r.length-n==2&&t.put(o(r.substring(n,n+2)),7))}},o=function(t){for(var r=0,e=0;e<t.length;e+=1)r=10*r+i(t.charAt(e));return r},i=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);throw"illegal char :"+t};return n},x=function(t){var r=u,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+1<r.length;)t.put(45*o(r.charAt(n))+o(r.charAt(n+1)),11),n+=2;n<r.length&&t.put(o(r.charAt(n)),6)}},o=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);if("A"<=t&&t<="Z")return t.charCodeAt(0)-"A".charCodeAt(0)+10;switch(t){case" ":return 36;case"$":return 37;case"%":return 38;case"*":return 39;case"+":return 40;case"-":return 41;case".":return 42;case"/":return 43;case":":return 44;default:throw"illegal char :"+t}};return n},m=function(r){var e=f,n=t.stringToBytes(r),o={getMode:function(){return e},getLength:function(t){return n.length},write:function(t){for(var r=0;r<n.length;r+=1)t.put(n[r],8)}};return o},L=function(r){var e=c,n=t.stringToBytesFuncs.SJIS;if(!n)throw"sjis not supported.";!function(){var t=n("友");if(2!=t.length||38726!=(t[0]<<8|t[1]))throw"sjis not supported."}();var o=n(r),i={getMode:function(){return e},getLength:function(t){return~~(o.length/2)},write:function(t){for(var r=o,e=0;e+1<r.length;){var n=(255&r[e])<<8|255&r[e+1];if(33088<=n&&n<=40956)n-=33088;else{if(!(57408<=n&&n<=60351))throw"illegal char at "+(e+1)+"/"+n;n-=49472}n=192*(n>>>8&255)+(255&n),t.put(n,13),e+=2}if(e<r.length)throw"illegal char at "+(e+1)}};return i},D=function(){var t=[],r={writeByte:function(r){t.push(255&r)},writeShort:function(t){r.writeByte(t),r.writeByte(t>>>8)},writeBytes:function(t,e,n){e=e||0,n=n||t.length;for(var o=0;o<n;o+=1)r.writeByte(t[o+e])},writeString:function(t){for(var e=0;e<t.length;e+=1)r.writeByte(t.charCodeAt(e))},toByteArray:function(){return t},toString:function(){var r="";r+="[";for(var e=0;e<t.length;e+=1)e>0&&(r+=","),r+=t[e];return r+="]"}};return r},S=function(t){var r=t,e=0,n=0,o=0,i={read:function(){for(;o<8;){if(e>=r.length){if(0==o)return-1;throw"unexpected end of file./"+o}var t=r.charAt(e);if(e+=1,"="==t)return o=0,-1;t.match(/^\s$/)||(n=n<<6|a(t.charCodeAt(0)),o+=6)}var i=n>>>o-8&255;return o-=8,i}},a=function(t){if(65<=t&&t<=90)return t-65;if(97<=t&&t<=122)return t-97+26;if(48<=t&&t<=57)return t-48+52;if(43==t)return 62;if(47==t)return 63;throw"c:"+t};return i},I=function(t,r,e){for(var n=function(t,r){var e=t,n=r,o=new Array(t*r),i={setPixel:function(t,r,n){o[r*e+t]=n},write:function(t){t.writeString("GIF87a"),t.writeShort(e),t.writeShort(n),t.writeByte(128),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(255),t.writeByte(255),t.writeByte(255),t.writeString(","),t.writeShort(0),t.writeShort(0),t.writeShort(e),t.writeShort(n),t.writeByte(0);var r=a(2);t.writeByte(2);for(var o=0;r.length-o>255;)t.writeByte(255),t.writeBytes(r,o,255),o+=255;t.writeByte(r.length-o),t.writeBytes(r,o,r.length-o),t.writeByte(0),t.writeString(";")}},a=function(t){for(var r=1<<t,e=1+(1<<t),n=t+1,i=u(),a=0;a<r;a+=1)i.add(String.fromCharCode(a));i.add(String.fromCharCode(r)),i.add(String.fromCharCode(e));var f,c,g,l=D(),h=(f=l,c=0,g=0,{write:function(t,r){if(t>>>r!=0)throw"length over";for(;c+r>=8;)f.writeByte(255&(t<<c|g)),r-=8-c,t>>>=8-c,g=0,c=0;g|=t<<c,c+=r},flush:function(){c>0&&f.writeByte(g)}});h.write(r,n);var s=0,v=String.fromCharCode(o[s]);for(s+=1;s<o.length;){var d=String.fromCharCode(o[s]);s+=1,i.contains(v+d)?v+=d:(h.write(i.indexOf(v),n),i.size()<4095&&(i.size()==1<<n&&(n+=1),i.add(v+d)),v=d)}return h.write(i.indexOf(v),n),h.write(e,n),h.flush(),l.toByteArray()},u=function(){var t={},r=0,e={add:function(n){if(e.contains(n))throw"dup key:"+n;t[n]=r,r+=1},size:function(){return r},indexOf:function(r){return t[r]},contains:function(r){return void 0!==t[r]}};return e};return i}(t,r),o=0;o<r;o+=1)for(var i=0;i<t;i+=1)n.setPixel(i,o,e(i,o));var a=D();n.write(a);for(var u=function(){var t=0,r=0,e=0,n="",o={},i=function(t){n+=String.fromCharCode(a(63&t))},a=function(t){if(t<0);else{if(t<26)return 65+t;if(t<52)return t-26+97;if(t<62)return t-52+48;if(62==t)return 43;if(63==t)return 47}throw"n:"+t};return o.writeByte=function(n){for(t=t<<8|255&n,r+=8,e+=1;r>=6;)i(t>>>r-6),r-=6},o.flush=function(){if(r>0&&(i(t<<6-r),t=0,r=0),e%3!=0)for(var o=3-e%3,a=0;a<o;a+=1)n+="="},o.toString=function(){return n},o}(),f=a.toByteArray(),c=0;c<f.length;c+=1)u.writeByte(f[c]);return u.flush(),"data:image/gif;base64,"+u};return t}();qrcode.stringToBytesFuncs["UTF-8"]=function(t){return function(t){for(var r=[],e=0;e<t.length;e++){var n=t.charCodeAt(e);n<128?r.push(n):n<2048?r.push(192|n>>6,128|63&n):n<55296||n>=57344?r.push(224|n>>12,128|n>>6&63,128|63&n):(e++,n=65536+((1023&n)<<10|1023&t.charCodeAt(e)),r.push(240|n>>18,128|n>>12&63,128|n>>6&63,128|63&n))}return r}(t)},function(t){"function"==typeof define&&define.amd?define([],t):"object"==typeof exports&&(module.exports=t())}(function(){return qrcode}); return qrcode; })();
  const qrSvg = text => { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); };

  // ── forced password change (new admins, or after a reset) ─────────────
  function passwordModal() {
    if (document.getElementById('amPwModal')) return;
    const m = document.createElement('div'); m.className = 'modal show'; m.id = 'amPwModal'; m.style.zIndex = 10700;
    m.innerHTML = '<div class="modal-content"><div class="modal-header"><h2 class="modal-title">Choose your password</h2><button class="modal-close" id="amPwX" aria-label="Close" style="background:#2a2a2d;border:none;color:#f2f2f4;width:34px;height:34px;border-radius:50%;font-size:1.1rem;cursor:pointer">&times;</button></div>' +
      '<p class="am-note" style="margin:0 0 6px">Welcome' + (D.role.name ? ', ' + esc(D.role.name) : '') + '. Choose a password of your own before you start. At least 8 characters.</p>' +
      '<label class="am-label">New password</label><input class="am-input" type="password" id="amPw1" autocomplete="new-password">' +
      '<label class="am-label">Repeat password</label><input class="am-input" type="password" id="amPw2" autocomplete="new-password">' +
      '<div id="amPwErr" style="color:#ef5350;font-size:.85rem;margin-top:10px;display:none"></div>' +
      '<button class="am-btn pri" id="amPwGo" style="width:100%;margin-top:16px;min-height:46px">Save password</button>' +
      '<button class="am-btn" id="amPwOther" style="width:100%;margin-top:10px;min-height:42px">Not you? Log in with a different account</button></div>';
    document.body.appendChild(m);
    $(m, '#amPwOther').onclick = () => D.logout();
    $(m, '#amPwX').onclick = () => { D.pwSkipped = true; amGone(m); try { D.ui.flashPill('You can choose your password later from the menu', 3500); } catch (e) {} syncDrawer(); };
    $(m, '#amPwGo').onclick = async () => {
      const a = $(m, '#amPw1').value, b = $(m, '#amPw2').value, err = $(m, '#amPwErr'), btn = $(m, '#amPwGo');
      err.style.display = 'none';
      if (a.length < 8) { err.textContent = 'Use at least 8 characters.'; err.style.display = 'block'; return; }
      if (a !== b) { err.textContent = 'The two passwords are not the same.'; err.style.display = 'block'; return; }
      btn.disabled = true; btn.textContent = 'Saving...';
      const who = D.email;
      D.holdAuth = true;   // choosing a password ends the old login on the server: do not treat that as "logged out"
      try {
        await fn({ action: 'set_own_password', password: a });
        // sign in again with the new password so this device keeps a valid login
        let ok = false;
        for (let i = 0; i < 2 && !ok; i++) { try { const r = await sb.auth.signInWithPassword({ email: who, password: a }); ok = !r.error; } catch (e) { /* retry once */ } }
        if (!ok) { D.holdAuth = false; err.textContent = 'Your password is saved, but this device could not sign in again. Close this and log in with your new password.'; err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Save password'; return; }
        amGone(m);
        await D.refreshRole(true); D.holdAuth = false; if (D.role.must_change) location.reload();
        D.ui.flashPill('Password saved. You are logged in as ' + shw(who), 3500);
        window.dispatchEvent(new CustomEvent('cloud-role'));
      } catch (e) { err.textContent = netWords(e.message); err.style.display = 'block'; btn.disabled = false; btn.textContent = 'Save password'; }
      finally { setTimeout(() => { D.holdAuth = false; }, 5000); }
    };
  }

  // ── what the person sees in the menu ──────────────────────────────────
  function syncDrawer() {
    const r = D.role, show = (id, on) => { const el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; };
    const manage = D.isMain && !r.legacy;
    show('manageAdminsBtn', manage); show('notifBtn', manage); show('trashBtn', manage); if (manage) setTimeout(() => { try { ntRefresh(); } catch (e) {} }, 400);
    applyAmBadge(); try { pushSync(); } catch (e) {}
    show('adminRequestsBtn', D.isAdmin && !D.isMain && D.perms.request);
    try {
      const acc = document.querySelector('.dm-account'); let pb = document.getElementById('amPwDrawerBtn');
      const need = r.kind === 'admin' && r.must_change && D.pwSkipped;
      if (need && acc && !pb) { pb = document.createElement('button'); pb.id = 'amPwDrawerBtn'; pb.className = 'drawer-menu-item'; pb.innerHTML = '<span style="flex:1;text-align:left;font-weight:600">Choose your password</span>'; pb.onclick = () => { try { closeDrawer(); } catch (e) {} D.pwSkipped = false; passwordModal(); }; acc.insertBefore(pb, acc.firstChild); }
      else if (!need && pb) pb.remove();
    } catch (e) {}
    // the account card at the bottom of the menu
    const who = document.getElementById('adminWhoLine');
    if (who) {
      who.style.display = D.email ? '' : 'none';
      if (D.email) {
        const name = D.isMain ? (r.name && r.name !== 'Main Admin' ? r.name : 'Main Admin') : (r.name || D.email.split('@')[0]);
        const role = D.isMain ? 'Main Admin' : (r.kind === 'admin' ? 'Admin' : r.kind === 'suspended' ? 'Suspended' : r.kind === 'revoked' ? 'No admin access' : 'Logged in');
        const ini = (name.match(/[A-Za-z0-9]+/g) || ['?']).slice(0, 2).map(w => w[0]).join('').toUpperCase();
        const set = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
        set('dmAvatar', ini); set('dmName', name); set('dmSub', role + ' · ' + shw(D.email));
      }
    }
    const t = document.getElementById('adminLoginBtnText'); if (t) t.textContent = D.email ? 'Log out' : 'Admin login';
    const lb = document.getElementById('adminLoginBtn'); if (lb) lb.classList.toggle('out', !!D.email);
    try { if (window._dmTidy) _dmTidy(); } catch (e) { /* menu tidy is cosmetic */ }
  }

  // ── "foreign" subjects: ones this admin may not manage ────────────────
  function markForeign() {
    const on = D.limited;
    document.querySelectorAll('.subject-card').forEach(c => {
      const sid = Number(c.getAttribute('data-subject-id'));
      c.classList.toggle('foreign', on && !D.inScope(sid));
      c.classList.toggle('x-ed', !D.can('editsubject', sid));   // no edit icon on a subject they may not edit
      c.classList.toggle('x-dl', !D.can('delete', sid));        // no delete icon on a subject they may not delete
      const lk = !!(D.subjectLocked && D.subjectLocked(sid));
      c.classList.toggle('is-locked', lk && !!D.isAdmin);   // the lock badge is for the Main Admin and admins; visitors do not see it
      c.classList.toggle('is-private', !!(D.isPrivate && D.isPrivate(sid)));
      if (D.isMain) {   // the lock button (Main Admin only)
        const acts = c.querySelector('.subject-actions');
        let b = acts && acts.querySelector('.am-lock');
        if (acts) acts.classList.add('am-4');
        if (acts && !b) { b = document.createElement('button'); b.className = 'action-icon am-lock'; b.type = 'button'; b.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path class="am-lk" d=""/></svg>'; acts.insertBefore(b, acts.firstChild); }
        if (b) { b.classList.toggle('on', lk); b.title = lk ? 'Locked: tap to unlock' : 'Lock this subject'; b.dataset.sid = sid; const pth = b.querySelector('.am-lk'); if (pth) pth.setAttribute('d', lk ? 'M8 11V8a4 4 0 0 1 8 0v3' : 'M8 11V8a4 4 0 0 1 7.5-2'); }
      }
    });
    let cur = null; try { cur = typeof currentSubjectId !== 'undefined' ? currentSubjectId : null; } catch (e) {}
    document.querySelectorAll('.material-item, .content-item-wrapper').forEach(c => {
      let sid = D.subjectOfContent(c.dataset.id); if (sid == null && c.classList.contains('content-item-wrapper')) sid = cur;
      if (c.classList.contains('material-item')) c.classList.toggle('foreign', on && sid != null && !D.inScope(Number(sid)));
      c.classList.toggle('xi-ed', !D.isMain && !D.can('edit', sid)); c.classList.toggle('xi-ad', !D.isMain && !D.can('add', sid)); c.classList.toggle('xi-dl', !D.isMain && !D.can('delete', sid));
    });
    const detail = document.querySelector('.subject-detail.show');
    document.documentElement.classList.toggle('foreign', !!(on && detail && cur != null && !D.inScope(Number(cur))));
    const inD = !!(detail && cur != null && !D.isMain && D.isAdmin);
    const root = document.documentElement.classList;
    root.toggle('s-noadd', inD && !D.can('add', cur)); root.toggle('s-noedit', inD && !D.can('edit', cur));
    root.toggle('s-noeditsub', inD && !D.can('editsubject', cur)); root.toggle('s-nodel', inD && !D.can('delete', cur));
  }
  // at the subject limit: say so instead of opening the form
  function guardAddSubject() {
    if (typeof window.openAddSubjectModal !== 'function' || window.openAddSubjectModal._am) return;
    const orig = window.openAddSubjectModal;
    window.openAddSubjectModal = function () {
      const q = D.subjectQuota && D.subjectQuota();
      if (q && q.made >= q.max) { try { D.noteBlocked('limit'); } catch (e) {} info('Subject limit reached', 'You can have ' + q.max + ' subject' + (q.max === 1 ? '' : 's') + ' at a time and you have made ' + q.made + '. Ask the Main Admin to raise the limit.'); return; }
      return orig.apply(this, arguments);
    };
    window.openAddSubjectModal._am = true;
  }
  guardAddSubject(); window.addEventListener('load', guardAddSubject);
  // Private subject (Main Admin): an item at the end of the subject's Edit menu
  const EYE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M17.9 17.9A10.1 10.1 0 0 1 12 20c-6.5 0-10-8-10-8a18.5 18.5 0 0 1 5.1-6.1M9.9 4.2A9.1 9.1 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2"/><path d="M2 2l20 20"/></svg>';
  let privBusy = false;
  const curSub = () => { try { return typeof currentSubjectId !== 'undefined' && currentSubjectId != null ? Number(currentSubjectId) : null; } catch (e) { return null; } };
  function privMenu() {
    const menu = document.getElementById('subjectEditPopupMenu'); if (!menu || !D.isMain) return;
    let b = menu.querySelector('.am-priv-item');
    if (!b) { b = document.createElement('button'); b.type = 'button'; b.className = 'subject-edit-popup-item am-priv-item'; b.addEventListener('click', onPriv); menu.appendChild(b); }
    const pv = D.isPrivate(curSub()); b.innerHTML = EYE_SVG + '<span>' + (pv ? 'Make public' : 'Make private') + '<small>' + (pv ? 'Visible to everyone again' : 'Only the Main Admin sees it') + '</small></span><b class="am-tg' + (pv ? ' on' : '') + '"></b>';
  }
  function onPriv() {
    const sid = curSub(); if (sid == null || privBusy) return;
    const now = !D.isPrivate(sid), t = ((D.subjectList().find(x => x.id === sid)) || {}).title || 'this subject';
    try { closeSubjectEditPopup(); } catch (e) {}
    const msg = now
      ? '“' + t + '” and everything in it will be hidden from visitors and from every other admin, even the ones ticked for it. Its files move to a private folder and get new links, so old links stop working. Only you will see it.'
      : '“' + t + '” will be visible to everyone again. Its files get new public links.';
    confirmBox(now ? 'Make private' : 'Make public', msg, now ? 'Make private' : 'Make public', async () => {
      privBusy = true;
      try {
        D.ui.flashPill('Working…', 4000);
        await D.setPrivate(sid, now, (n, tot) => { try { D.ui.flashPill('Moving files ' + n + ' of ' + tot + '…', 4000); } catch (e) {} });
        markForeign(); D.ui.flashPill(now ? 'Private. Only you can see this subject.' : 'Public again.', 3200);
      } catch (e) { info(now ? 'Make private' : 'Make public', (e && e.message) || 'Could not change this. Nothing was moved.'); }
      privBusy = false;
    });
  }
  function bindPriv() {
    const pop = document.getElementById('subjectEditPopup'); if (!pop || pop._amPriv) return; pop._amPriv = true;
    new MutationObserver(() => { if (pop.classList.contains('open')) privMenu(); }).observe(pop, { attributes: true, attributeFilter: ['class'] });
  }
  bindPriv(); window.addEventListener('load', bindPriv);
  // the lock button on a subject card
  document.addEventListener('click', ev => {
    const b = ev.target.closest && ev.target.closest('.am-lock'); if (!b) return;
    ev.stopPropagation(); ev.preventDefault();
    const sid = Number(b.dataset.sid), now = !(D.subjectLocked && D.subjectLocked(sid));
    D.setLocked(sid, now).then(() => { markForeign(); try { D.ui.flashPill(now ? 'Subject locked. Admins cannot change it.' : 'Subject unlocked.', 2600); } catch (e) {} },
      e => info('Lock', e.message || 'Could not change the lock.'));
  }, true);
  // the Select sheet: an admin only sees (and can only delete) subjects they have the right to delete
  const hsList = document.getElementById('homeSelectSheetList');
  if (hsList) new MutationObserver(() => { if (D.isMain) return; hsList.querySelectorAll('.home-select-sheet-item').forEach(it => { it.style.display = D.can('delete', Number(it.dataset.id)) ? '' : 'none'; }); }).observe(hsList, { childList: true });
  let mfT = null; const mf = () => { clearTimeout(mfT); mfT = setTimeout(markForeign, 60); };
  new MutationObserver(mf).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: false });

  // ── Manage admins ─────────────────────────────────────────────────────
  const state = { tab: 'admins', admins: [], reqs: [], hist: [], trash: [], err: '', nUnread: null };
  async function loadTab(tab) {
    state.err = '';
    const q = (t, o) => o(sb.from(t).select('*')).then(r => { if (r.error) throw r.error; return r.data || []; });
    try {
      if (tab === 'admins') { state.admins = await q('admins', x => x.order('created_at', { ascending: true })); }
      if (tab === 'requests') { await sb.rpc('my_role'); state.reqs = await q('admin_requests', x => x.order('created_at', { ascending: false }).limit(60));
        try { await sb.rpc('expire_member_requests'); } catch (e) {} try { state.mreqs = (await q('members', x => x.order('requested_at', { ascending: false }).limit(100))).filter(x => x.status === 'pending' || x.status === 'rejected'); } catch (e) { state.mreqs = []; } }
      if (tab === 'members') { try { await sb.rpc('expire_member_requests'); } catch (e) {} state.members = await q('members', x => x.order('requested_at', { ascending: false }).limit(400));
        try { const ac = await sb.from('access_config').select('login_required').eq('id', 1).maybeSingle(); state.loginReq = !!(ac && ac.data && ac.data.login_required); } catch (e) { state.loginReq = !!state.loginReq; } }
      if (tab === 'history') state.hist = await q('audit_log', x => x.order('id', { ascending: false }).limit(150));
      if (tab === 'trash') { try { const { data: old } = await sb.rpc('trash_purge_old'); if (old && old.length) D.removePaths(old.concat(old.map(p => D.thumbPathOf ? D.thumbPathOf(p) : null).filter(Boolean))); } catch (e) { /* older server: skip */ } }
      if (tab === 'trash') state.trash = await q('trash', x => x.order('deleted_at', { ascending: false }).limit(100));
    } catch (e) { state.err = missing(e) ? NOT_INSTALLED : netWords(e.message); }
  }
  const statusChip = a => a.status === 'suspended' ? '<span class="am-chip bad">Suspended</span>' : a.status === 'revoked' ? '<span class="am-chip warn">Revoked</span>' : a.must_change ? '<span class="am-chip warn">Not started</span>' : '<span class="am-chip ok">Active</span>';
  const presetText = a => (a.preset === 'trial' ? 'Trial' : a.preset === 'full' ? 'Full' : 'Custom') + (a.can_add_subject !== false && a.max_subjects ? ' · made ' + D.subjectList().filter(s => s.owner && s.owner === a.user_id).length + ' of ' + a.max_subjects + ' new' : '') + (a.all_subjects ? ' · all subjects' : ' · ' + (a.subject_ids || []).length + ' subject' + ((a.subject_ids || []).length === 1 ? '' : 's'));
  const ACT = {
    request_made: 'asked to add', request_approved: 'approved the request for', request_rejected: 'rejected the request for', request_withdrawn: 'withdrew the request for',
    admin_added: 'added admin', admin_revoked: 'revoked', admin_reinstated: 'made an admin again:', admin_suspended: 'suspended', admin_restored: 'restored', admin_removed: 'removed',
    permissions_changed: 'changed the permissions of', password_set: 'chose a new password', password_reset: 'reset the password of',
    material_added: 'added material', material_renamed: 'renamed material', material_replaced: 'replaced the file of', material_deleted: 'deleted material', subject_added: 'added subject', subject_renamed: 'renamed subject', subject_locked: 'locked subject', subject_unlocked: 'unlocked subject', subject_private: 'made private', subject_public: 'made public', subject_deleted: 'deleted subject',
    member_requested: 'asked for access', member_approved: 'approved', member_rejected: 'rejected the request of', member_blocked: 'blocked', member_unblocked: 'unblocked', member_devices: 'changed the device limit of', member_removed: 'removed member', member_password_reset: 'reset the password of', login_required_on: 'switched login on', login_required_off: 'switched login off',
    restored_from_trash: 'restored from trash:', purged_from_trash: 'deleted for good:',
  };

  // ── real previews: the picture itself, the first page of a PDF, the first lines of a note ──
  const PV_IMG = /^(jpe?g|png|webp|avif|bmp|gif|heic)$/i;
  const pvCache = new Map(); const pvQ = []; let pvActive = 0;
  const pvSleep = ms => new Promise(r => setTimeout(r, ms));
  async function pvRenderPdf(url) {
    for (let i = 0; i < 50 && typeof pdfjsLib === 'undefined'; i++) await pvSleep(200);
    if (typeof pdfjsLib === 'undefined') throw new Error('no pdf');
    try { if (typeof _initPdfWorker === 'function') _initPdfWorker(); else pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'; } catch (e) {}
    const pdf = await pdfjsLib.getDocument({ url, disableFontFace: true, cMapPacked: true, useWorkerFetch: false }).promise;
    try {
      const page = await pdf.getPage(1), v0 = page.getViewport({ scale: 1 }), v = page.getViewport({ scale: Math.min(2.5, 360 / v0.width) });
      const cv = document.createElement('canvas'); cv.width = Math.ceil(v.width); cv.height = Math.ceil(v.height);
      const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvasContext: cx, viewport: v }).promise; page.cleanup();
      return cv.toDataURL('image/jpeg', 0.82);
    } finally { try { pdf.destroy(); } catch (e) {} }
  }
  function pvPdf(url, id) {
    if (pvCache.has(url)) return pvCache.get(url);
    const p = new Promise((resolve, reject) => {
      const run = async () => {
        pvActive++;
        try {
          resolve(await pvRenderPdf(url));
        } catch (e) { reject(e); }
        finally { pvActive--; const n = pvQ.shift(); if (n) n(); }
      };
      if (pvActive < 2) run(); else pvQ.push(run);
    });
    pvCache.set(url, p); p.catch(() => pvCache.delete(url));
    return p;
  }
  const pvIcon = (kind, w) => '<span class="pv-ic">' + ntSvg(NT_IC[kind === 'img' ? 'img' : kind === 'txt' ? 'note' : 'page'], w || 26) + '</span>';
  // d: { name, type, path, url, text, id }  ->  a small box that fills itself in
  function pvHtml(d) {
    const name = String(d.name || ''), ext = String((d.path || d.url || name).split('?')[0].split('.').pop() || '').toLowerCase(), type = String(d.type || '').toLowerCase();
    const url = d.url || (d.path ? D.fileUrl(d.path) : '');
    if (!url && (type === 'text' || d.text)) return '<span class="pv pv-txt">' + esc(String(d.text || '').slice(0, 120) || 'Empty note') + '</span>';
    if (url && (type === 'image' || PV_IMG.test(ext))) { const th = d.path ? D.thumbOf(d.path) : (D.thumbUrl ? D.thumbUrl(url) : ''); return '<span class="pv" data-pvk="img" data-url="' + esc(url) + '" data-th="' + esc(th || '') + '">' + pvIcon('img') + '</span>'; }
    if (url && (type === 'pdf' || ext === 'pdf')) return '<span class="pv" data-pvk="pdf" data-url="' + esc(url) + '"' + (d.id != null ? ' data-id="' + esc(d.id) + '"' : '') + '>' + pvIcon('pdf') + '</span>';
    return '<span class="pv">' + pvIcon('doc') + '</span>';
  }
  // fill in the pictures (called after the boxes are on the page)
  function pvHydrate(root) {
    root.querySelectorAll('.pv[data-pvk]:not([data-done])').forEach(el => {
      el.dataset.done = '1';
      const put = src => { const im = new Image(); im.alt = ''; im.decoding = 'async'; im.onload = () => { if (el.isConnected) { el.innerHTML = ''; el.appendChild(im); el.classList.add('pv-on'); } }; im.src = src; return im; };
      if (el.dataset.pvk === 'img') { const full = el.dataset.url, th = el.dataset.th; const im = put(th || full); im.onerror = () => { if (th && im.src !== full) { const i2 = put(full); i2.onerror = () => {}; } }; }
      else if (el.dataset.pvk === 'pdf') pvPdf(el.dataset.url, el.dataset.id).then(put).catch(() => {});
    });
  }

  // ── Notifications (Main Admin only) ───────────────────────────────────
  // Built from the History and the Trash. Uploads or deletions by the same admin in the same subject
  // within one minute of each other show as a single line.
  const NT_ACTS = ['material_added', 'material_deleted', 'material_replaced', 'subject_added', 'subject_deleted', 'subject_renamed', 'blocked_attempt', 'request_made', 'member_requested'];
  const NT_FILTERS = [['all', 'All'], ['del', 'Deleted'], ['rep', 'Replaced'], ['add', 'Added'], ['adm', 'Admins']];
  const NT_OF = { material_deleted: 'del', subject_deleted: 'del', material_replaced: 'rep', material_added: 'add', subject_added: 'add', subject_renamed: 'add', blocked_attempt: 'adm', request_made: 'adm', member_requested: 'adm' };
  const NT_GAP = 60 * 1000;
  const ntSvg = (p, w) => '<svg viewBox="0 0 24 24" width="' + (w || 20) + '" height="' + (w || 20) + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
  const NT_IC = {
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
    swap: '<path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2M20 4v5h-5M4 20v-5h5"/>',
    subj: '<path d="M4 5h16v14H4zM4 9h16"/>', lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    warn: '<path d="M12 8v5M12 17h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    page: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 14h6M9 17h4"/>',
    img: '<rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.4"/><path d="m4 17 5-4 4 3 3-2 4 3"/>',
    note: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/>',
    book: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
  };
  const ntFileIc = (name, type) => { const ext = String(name || '').split('.').pop().toLowerCase(), t = String(type || '').toLowerCase(); return t === 'text' ? 'note' : (t === 'image' || /^(jpe?g|png|webp|avif|bmp|gif|heic)$/.test(ext)) ? 'img' : 'page'; };
  const ntTime = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const ntDay = t => { const d = new Date(t), n = new Date(), a = new Date(d.getFullYear(), d.getMonth(), d.getDate()), b = new Date(n.getFullYear(), n.getMonth(), n.getDate()), k = Math.round((b - a) / 864e5); return k <= 0 ? 'Today' : k === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };
  const ntStamp = t => { const d = ntDay(t); return d === 'Today' ? ntTime(t) : d + ' ' + ntTime(t); };
  const keepGet = () => { try { return JSON.parse(localStorage.getItem('smNotifKeep') || '[]'); } catch (e) { return []; } };
  const keepAdd = id => { try { const k = keepGet(); k.push(id); localStorage.setItem('smNotifKeep', JSON.stringify(k.slice(-200))); } catch (e) {} };

  // turn history lines (any order) into lines for the list: newest group first
  function ntGroup(rows, seen) {
    const asc = [...rows].filter(r => NT_ACTS.includes(r.action)).sort((a, b) => a.id - b.id), out = [], open = {};
    // a subject that was renamed later shows under its newest name everywhere, also in lines written before the rename
    const rn = asc.filter(r => r.action === 'subject_renamed' && r.details && r.details.was);
    asc.forEach(r => {
      if (r.action === 'subject_renamed') return;
      if (r.note0 === undefined) r.note0 = r.note || '';
      if (r.target0 === undefined) r.target0 = r.target_name || '';
      let nn = r.note0, tt = r.target0;
      rn.forEach(m => { if (m.id > r.id) { if (nn && nn === m.details.was) nn = m.target_name; if ((r.action === 'subject_added' || r.action === 'subject_deleted') && tt === m.details.was) tt = m.target_name; } });
      r.note = nn; r.target_name = tt;
    });
    asc.forEach(r => {
      if (String(r.actor_email || '').toLowerCase() === 'kedarp8494@gmail.com') return;   // the Main Admin's own actions are not notifications
      const t = Date.parse(r.at) || 0;
      const groupable = r.action === 'material_added' || r.action === 'material_deleted' || r.action === 'material_replaced';
      const key = groupable ? r.action + '|' + (r.actor_email || r.actor_name || '') + '|' + (r.note || '') : null;
      let g = key ? open[key] : null;
      if (g && t - g.last <= NT_GAP) { g.rows.push(r); g.last = t; g.maxId = Math.max(g.maxId, r.id); }
      else { g = { action: r.action, actor: r.actor_name || 'Someone', subject: r.note || '', rows: [r], first: t, last: t, maxId: r.id, kind: NT_OF[r.action] }; out.push(g); if (key) open[key] = g; }
    });
    out.forEach(g => { g.unread = g.rows.some(r => r.id > seen); g.at = g.rows[g.rows.length - 1].at; g.firstAt = g.rows[0].at; });
    return out.reverse();
  }
  const ntMissing = e => missing(e) || /function .* does not exist|notif_seen/i.test((e && e.message) || '');
  // the number in the red circle: lines (not single files) that are new since the panel was last opened
  async function ntUnread() {
    try {
      const s = await sb.rpc('notif_seen_get'); if (s.error) return null;
      const seen = Number(s.data) || 0;
      const r = await sb.from('audit_log').select('id,at,action,actor_name,actor_email,note').in('action', NT_ACTS).gt('id', seen).order('id', { ascending: true }).limit(500);
      if (r.error) return null;
      return ntGroup((r.data || []).filter(x => x.id > seen), seen).length;
    } catch (e) { return null; }
  }
  async function ntLoad() {
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const [lg, tr, sn] = await Promise.all([
      sb.from('audit_log').select('*').in('action', NT_ACTS.concat(['restored_from_trash'])).gte('at', since).order('id', { ascending: false }).limit(500),
      sb.from('trash').select('*').order('deleted_at', { ascending: false }).limit(300),
      sb.rpc('notif_seen_get'),
    ]);
    if (lg.error) throw lg.error;
    if (sn.error) throw sn.error;
    return { log: lg.data || [], trash: tr.data || [], seen: Number(sn.data) || 0 };
  }
  // the Trash rows that belong to a group (same title and subject, deleted at about the same time)
  function ntTrashFor(g, trash, used) {
    const kind = g.action === 'material_replaced' ? 'file' : g.action === 'subject_deleted' ? 'subject' : 'content', out = [];
    g.rows.forEach(r => {
      const t = Date.parse(r.at) || 0;
      const hit = trash.find(x => !used.has(x.id) && x.kind === kind && (x.title || '') === (r.target_name || '') && (kind === 'subject' || (x.subject_title || '') === (r.note || '') || (x.subject_title || '') === (r.note0 || '')) && Math.abs((Date.parse(x.deleted_at) || 0) - t) < 15000);
      if (hit) { used.add(hit.id); out.push({ row: r, trash: hit }); } else out.push({ row: r, trash: null });
    });
    return out;
  }
  const ntSize = n => !n ? '' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  function ntText(g) {
    const n = g.rows.length, first = g.rows[0], who = '<b>' + esc(g.actor) + '</b>', sj = g.subject ? ' <b>' + esc(g.subject) + '</b>' : '';
    const what = n === 1 ? '<b>' + esc(first.target_name || 'a file') + '</b>' : n + ' files';
    switch (g.action) {
      case 'material_added': return who + ' added ' + what + (g.subject ? ' to' + sj : '');
      case 'material_deleted': return who + ' deleted ' + what + (g.subject ? ' in' + sj : '');
      case 'material_replaced': return who + ' replaced ' + (n === 1 ? 'a file' : n + ' files') + (g.subject ? ' in' + sj : '');
      case 'subject_added': return who + ' created subject <b>' + esc(first.target_name || '') + '</b>';
      case 'subject_deleted': return who + ' deleted subject <b>' + esc(first.target_name || '') + '</b>';
      case 'subject_renamed': return who + ' renamed subject <b>' + esc((first.details && first.details.was) || '') + '</b> to <b>' + esc(first.target_name || '') + '</b>';
      case 'member_requested': return '<b>' + esc(first.target_name || 'Someone') + '</b> asked for access to the library';
      case 'request_made': return who + ' asked to add admin <b>' + esc(first.target_name || '') + '</b>';
      case 'blocked_attempt': {
        const s = first.target_name ? '<b>' + esc(first.target_name) + '</b>' : '';
        return who + ({ locked: ' tried to change ' + (s || 'a subject') + ', which is locked', limit: ' reached their subject limit' + (s ? ' (' + s + ')' : ''), noaccess: ' tried to change ' + (s || 'a subject') + ' they no longer have access to', denied: ' tried to do something they are not allowed to' + (s ? ' in ' + s : '') }[first.note] || ' was blocked');
      }
    }
    return who + ' ' + esc(g.action);
  }
  const ntIcon = g => g.action === 'material_added' ? 'plus' : g.kind === 'del' ? 'trash' : g.kind === 'rep' ? 'swap' : (g.action === 'subject_added' || g.action === 'subject_renamed') ? 'subj' : (g.action === 'request_made' || g.action === 'member_requested') ? 'user' : (g.rows[0].note === 'locked' ? 'lock' : 'warn');

  async function openNotifications() {
    const nm = sheet('cloudAdminNotifs', 'Notifications');
    const list = $(nm, '.home-select-sheet-list'), foot = $(nm, '.home-select-sheet-footer'), label = $(nm, '.home-select-sheet-label');
    label.textContent = 'What your admins did in the last 30 days';
    let bar = $(nm, '.nt-filters');
    if (!bar) { bar = document.createElement('div'); bar.className = 'nt-filters'; $(nm, '.home-select-sheet-header').after(bar); }
    const st = { f: 'all', data: null, groups: [], open: {} };
    foot.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="ntClose" style="flex:1">Close</button></div>';
    $(foot, '#ntClose').onclick = () => closeSheet(nm);
    const closeAfter = () => { ntRefresh(); };
    if (!nm._ntObs) { nm._ntObs = new MutationObserver(() => { if (!nm.classList.contains('show') && nm._ntWas) { nm._ntWas = false; closeAfter(); } else if (nm.classList.contains('show')) nm._ntWas = true; }); nm._ntObs.observe(nm, { attributes: true, attributeFilter: ['class'] }); }
    openSheet(nm);
    list.innerHTML = '<div class="am-empty">Loading...</div>'; bar.innerHTML = '';
    try { st.data = await ntLoad(); }
    catch (e) { list.innerHTML = '<div class="am-warn">' + esc(ntMissing(e) ? 'Notifications are not installed on the server yet. Run admin-notifications-v9.sql in Supabase first.' : netWords(e.message)) + '</div>'; return; }
    st.groups = ntGroup(st.data.log, st.data.seen);
    const maxId = st.data.log.reduce((m, r) => Math.max(m, r.id), 0);
    // opening the list clears the red circle; the dots stay until you leave
    if (maxId > st.data.seen) sb.rpc('notif_seen_set', { p_id: maxId }).then(() => {}, () => {});
    function draw() {
      bar.innerHTML = NT_FILTERS.map(([k, t]) => '<button class="nt-chip' + (st.f === k ? ' on' : '') + '" data-f="' + k + '">' + t + '</button>').join('');
      const used = new Set(), restored = st.data.log.filter(r => r.action === 'restored_from_trash');
      const gs = st.groups.filter(g => st.f === 'all' || g.kind === st.f);
      if (!gs.length) { list.innerHTML = '<div class="am-empty">' + (st.f === 'all' ? 'Nothing yet.<br>You will see what your admins do here.' : 'Nothing here.') + '</div>'; return; }
      list.innerHTML = ''; let day = '';
      gs.forEach((g, gi) => {
        const d = ntDay(g.at); if (d !== day) { day = d; const h = document.createElement('div'); h.className = 'nt-day'; h.textContent = d.toUpperCase(); list.appendChild(h); }
        const el = document.createElement('div'); el.className = 'nt-row' + (g.unread ? ' un' : '');
        const key = g.maxId, isDel = g.kind === 'del', isRep = g.kind === 'rep', isAdd = g.action === 'material_added';
        const tm = g.rows.length > 1 && ntTime(g.firstAt) !== ntTime(g.at) ? ntTime(g.firstAt) + ' · ' + ntTime(g.at) : ntStamp(g.at);
        let body = '', toggle = '';
        const links = (isDel || isRep) ? ntTrashFor(g, st.data.trash, used) : null;
        if (isAdd && !(g.rows.length === 1 && false)) toggle = st.open[key] ? 'Hide files' : (g.rows.length === 1 ? 'Show file' : 'Show files');
        if (links) toggle = st.open[key] ? 'Hide preview' : 'Show preview';
        if (st.open[key]) {
          const row = (d, name, sub, url) => '<div class="nt-f' + (url ? ' go' : '') + '"' + (url ? ' data-open="' + esc(url) + '"' : '') + '><span class="nt-pvb">' + pvHtml(d) + '</span><div><b>' + esc(name || '') + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</div></div>';
          const cur = (name, subj) => {
            const c = D.findContent ? D.findContent(name, subj) : null;
            if (c) return { d: { name, type: c.type, path: c.path, url: c.url, text: c.text, id: c.id }, url: c.url, size: c.size };
            const t = (st.data.trash || []).find(x => x.kind === 'content' && (x.title || '') === (name || '') && (x.subject_title || '') === (subj || '')), p = t && t.payload;
            return p ? { d: { name, type: p.type, path: p.file_path, text: p.text_body, id: p.id }, url: p.file_path ? D.fileUrl(p.file_path) : '', size: p.size_bytes || 0 } : { d: { name, type: '' }, url: '', size: 0 };
          };
          if (isAdd) {
            const all = st.open[key] === 'all', rows = all ? g.rows : g.rows.slice(0, 4);
            body = '<div class="nt-ex">' + rows.map(r => { const c = cur(r.target_name, g.subject); if (!c.d.type && r.details && r.details.type) c.d.type = r.details.type; return row(c.d, r.target_name, ntSize(c.size), c.url); }).join('') +
              (g.rows.length > 4 && !all ? '<button class="nt-more" data-more>+ ' + (g.rows.length - 4) + ' more files</button>' : '') + '</div>';
          } else if (links && g.action === 'subject_deleted') {
            const { row: r0, trash: t } = links[0], n = t ? (t.payload.content || []).length : 0, sj = t ? t.payload.subject || {} : {};
            body = '<div class="nt-ex"><div class="nt-f"><span class="nt-pvb cov">' + (t && sj.image_path ? pvHtml({ name: r0.target_name, type: 'image', path: sj.image_path }) : pvIcon('doc')) + '</span><div><b>' + esc(r0.target_name || '') + '</b><small>' + (t ? 'Subject · ' + n + ' material' + (n === 1 ? '' : 's') : 'Subject') + '</small></div></div></div>';
          } else if (links && isDel) {
            body = '<div class="nt-ex">' + links.map(({ row: r0, trash: t }) => { const p = (t && t.payload) || {}, ext = (p.file_path || '').split('.').pop().toUpperCase().slice(0, 4);
              return row({ name: r0.target_name, type: p.type || (r0.details && r0.details.type), path: p.file_path, text: p.text_body, id: p.id }, r0.target_name, [ext && p.file_path ? ext : '', ntSize(p.size_bytes)].filter(Boolean).join(' · ') || (t ? (p.text_body ? 'Note' : '') : 'No longer in Trash'), p.file_path ? D.fileUrl(p.file_path) : ''); }).join('') + '</div>';
          } else if (links && isRep) {
            const { row: r0, trash: t } = links[0], p = (t && t.payload) || {}, nw = cur(r0.target_name, g.subject);
            const box = (d, label, sub, url) => '<div><span class="nt-pvb big' + (url ? ' go' : '') + '"' + (url ? ' data-open="' + esc(url) + '"' : '') + '>' + pvHtml(d) + '</span><small>' + label + ' · ' + esc(r0.target_name || '') + (sub ? '<br>' + sub : '') + '</small></div>';
            body = '<div class="nt-vs">' + box({ name: p.name || r0.target_name, type: p.type, path: p.file_path, id: p.content_id }, 'Old', ntSize(p.size_bytes), p.file_path ? D.fileUrl(p.file_path) : '') + box(nw.d, 'New', ntSize(nw.size), nw.url) + '</div>';
          }
        }
        // buttons for deleted / replaced items that are still in the Trash
        let btns = '';
        if (links && st.open[key]) {
          const live = links.filter(x => x.trash);
          if (live.length) {
            if (isRep) btns = keepGet().includes(key) ? '<span class="nt-done">Kept the new file</span>' : '<div class="nt-btns"><button class="nt-b pri" data-rest>Restore old version</button><button class="nt-b" data-keep>Keep new</button></div>';
            else btns = '<div class="nt-btns"><button class="nt-b pri" data-rest>' + (g.action === 'subject_deleted' ? 'Restore subject' : live.length > 1 ? 'Restore all' : 'Restore') + '</button><button class="nt-b" data-trash>Open Trash</button></div>';
          } else {
            const done = restored.some(r => (links.some(x => (x.row.target_name || '') === (r.target_name || ''))) && Date.parse(r.at) >= g.firstAt);
            btns = '<span class="nt-done">' + (done ? 'Restored by you' : 'No longer in the Trash') + '</span>';
          }
        }
        el.innerHTML = '<span class="nt-av">' + esc(String(g.actor || '?').trim().charAt(0).toUpperCase()) + '</span><div class="nt-main"><div class="nt-t">' + ntText(g) + '</div><div class="nt-s">' + esc(tm) + '</div>' + (toggle ? '<button class="nt-tg" data-tg>' + toggle + '</button>' : '') + '</div><span class="nt-ic">' + ntSvg(NT_IC[ntIcon(g)]) + '</span>' + body + btns;
        // the preview and buttons use the full width, below the icon
        const main = $(el, '.nt-main');
        el.querySelectorAll('.nt-ex,.nt-vs,.nt-btns,.nt-done').forEach(x => el.appendChild(x));
        const tg = $(el, '[data-tg]'); if (tg) tg.onclick = () => { st.open[key] = st.open[key] ? 0 : 1; draw(); };
        const mo = $(el, '[data-more]'); if (mo) mo.onclick = () => { st.open[key] = 'all'; draw(); };
        el.querySelectorAll('.nt-f.go,.nt-pvb.go').forEach(f => { f.onclick = () => D.openFile(f.dataset.open); });
        const tb = $(el, '[data-trash]'); if (tb) tb.onclick = () => { closeSheet(nm); setTimeout(() => openManage('trash', true), 150); };
        const kp = $(el, '[data-keep]'); if (kp) kp.onclick = () => { keepAdd(key); draw(); };
        const rs = $(el, '[data-rest]'); if (rs) rs.onclick = async () => {
          rs.disabled = true; let failed = null;
          for (const x of links.filter(y => y.trash)) { const { error } = await sb.rpc('trash_restore', { p_id: x.trash.id }); if (error) { failed = rpcErr(error); break; } }
          try { await D.refresh(); } catch (e) {} window.dispatchEvent(new Event('cloud-data'));
          if (failed) info('Could not restore', failed); else D.ui.flashPill('Restored', 2000);
          try { st.data = await ntLoad(); st.groups = ntGroup(st.data.log, st.data.seen); } catch (e) {}
          draw();
        };
        list.appendChild(el);
      });
      pvHydrate(list);
    }
    bar.onclick = ev => { const b = ev.target.closest('.nt-chip'); if (b) { st.f = b.dataset.f; draw(); } };
    draw();
  }
  D.openNotifications = openNotifications;
  // open a stored file in a new tab: the files are private, so they are fetched with the person's login and shown from this device
  D.openFile = async function (url) {
    let w = null; try { w = window.open('', '_blank'); } catch (e) {}
    try {
      const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status);
      const b = await r.blob(), u = URL.createObjectURL(b);
      if (w && !w.closed) w.location.href = u; else window.location.href = u;
      setTimeout(() => URL.revokeObjectURL(u), 120000);
    } catch (e) { try { if (w) w.close(); } catch (x) {} D.ui.flashPill('Could not open the file', 2200); }
  };
  // access requests + admin requests the Main Admin has not looked at yet (the red circle clears once the Requests tab has been opened)
  function applyAmBadge() {
    const badge = document.getElementById('amBadge'), manage = D.isMain && D.role && !D.role.legacy;
    if (!badge) return; const bn = D.reqUnseen || 0;
    badge.style.display = manage && bn ? '' : 'none'; badge.textContent = bn > 99 ? '99+' : bn || '';
    const mb = document.getElementById('manageAdminsBtn'); if (mb) mb.classList.toggle('has-n', !!(manage && bn));
  }
  const reqSeen = () => { try { return new Set(JSON.parse(localStorage.getItem('smReqSeen') || '[]')); } catch (e) { return new Set(); } };
  function reqMarkSeen(ids) { try { localStorage.setItem('smReqSeen', JSON.stringify(ids)); } catch (e) {} D.reqUnseen = 0; applyAmBadge(); }
  async function reqRefresh() {
    try {
      const safe = p => Promise.resolve(p).catch(() => ({ data: [], error: true }));
      const [ra, rm] = await Promise.all([safe(sb.from('admin_requests').select('id').eq('status', 'pending')), safe(sb.from('members').select('id').eq('status', 'pending'))]);
      const L = r => (r && !r.error && Array.isArray(r.data)) ? r.data : [];
      const ids = [].concat(L(ra).map(x => 'a' + x.id), L(rm).map(x => 'm' + x.id));
      D.memberPending = L(rm).length; D.reqIds = ids;
      const seen = reqSeen(); D.reqUnseen = ids.filter(i => !seen.has(i)).length;
      applyAmBadge();
    } catch (e) {}
  }
  // the red circle in the side menu (it replaces the arrow while something is unread)
  let ntBusy = false;
  async function ntRefresh() {
    try {
      const btn = document.getElementById('notifBtn'), bd = document.getElementById('ntBadge');
      if (!btn || !bd || !D.isMain || (D.role && D.role.legacy) || ntBusy) return;
      ntBusy = true; let n = 0; try { await reqRefresh(); n = await ntUnread(); } finally { ntBusy = false; }
      bd.textContent = n > 99 ? '99+' : n || ''; bd.style.display = n ? '' : 'none'; btn.classList.toggle('has-n', !!n);
      // how many things are waiting in the Trash (a quiet grey count in place of the arrow)
      const tb = document.getElementById('trashBtn'), tc = document.getElementById('trBadge');
      if (tb && tc) {
        const r = await sb.from('trash').select('deleted_at').order('deleted_at', { ascending: false }).limit(300);
        let seenT = ''; try { seenT = localStorage.getItem('smTrashSeen') || ''; } catch (e) {}
        const c = r && !r.error ? (r.data || []).filter(x => !seenT || String(x.deleted_at) > seenT).length : null;
        tc.textContent = c > 99 ? '99+' : c || ''; tc.style.display = c ? '' : 'none'; tb.classList.toggle('has-n', !!c);
      }
    } catch (e) { ntBusy = false; console.warn('[notif]', e && e.message); }
  }
  // every 10 s (Main Admin): one tiny check; the full list is only rebuilt when something new was logged or the Trash count changed
  let ntKey = null;
  async function ntPoll() {
    if (!D.isMain || document.hidden || ntBusy || (D.role && D.role.legacy)) return;
    try {
      syncDrawer();   // picks up a new request count that the role check just fetched
      const [a, t] = await Promise.all([sb.from('audit_log').select('id').order('id', { ascending: false }).limit(1), sb.from('trash').select('id', { count: 'exact' }).limit(1)]);
      if (a.error) return;
      const key = (a.data && a.data[0] ? a.data[0].id : 0) + '|' + (t && t.count != null ? t.count : '');
      if (key === ntKey) return; ntKey = key; ntRefresh();
    } catch (e) { /* try again in 10 s */ }
  }
  setInterval(ntPoll, 10000);
  window.addEventListener('focus', () => setTimeout(ntRefresh, 300));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(ntRefresh, 300); });
  (function wrapDrawer() { const o = window.openDrawer; if (typeof o !== 'function' || o._nt) { if (!o) setTimeout(wrapDrawer, 600); return; } const w = function () { ntRefresh(); return o.apply(this, arguments); }; w._nt = true; window.openDrawer = w; })();

  function openManage(tab, solo) {
    const m = sheet(solo ? 'cloudAdminTrash' : 'cloudAdminSheet', solo ? 'Trash' : 'Manage users');
    if (!solo && !$(m, '.am-tabs')) {
      const tabs = document.createElement('div'); tabs.className = 'am-tabs';
      tabs.innerHTML = ['admins:Admins', 'requests:Requests', 'members:Members', 'history:History'].map(x => { const [k, t] = x.split(':'); return '<button class="am-tab" data-t="' + k + '">' + t + '<span class="am-badge" data-b="' + k + '" style="display:none"></span></button>'; }).join('');
      $(m, '.home-select-sheet-header').after(tabs);
      tabs.addEventListener('click', e => { const b = e.target.closest('.am-tab'); if (b) { state.tab = b.dataset.t; render(); } });
    }
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    async function render() {
      m.querySelectorAll('.am-tab').forEach(b => b.classList.toggle('on', b.dataset.t === state.tab));
      list.innerHTML = '<div class="am-empty">Loading...</div>'; foot.innerHTML = '';
      await loadTab(state.tab);
      const pend = state.tab === 'requests' ? state.reqs.filter(r => r.status === 'pending').length : (D.role.pending || 0);
      const mpend = state.tab === 'requests' ? (state.mreqs || []).filter(r => r.status === 'pending').length : (D.memberPending || 0);
      const bd = $(m, '[data-b="requests"]'); if (bd) { bd.textContent = pend + mpend; bd.style.display = pend + mpend ? 'inline-block' : 'none'; }
      D.role.pending = pend; D.memberPending = mpend;
      if (state.tab === 'requests') reqMarkSeen([].concat(state.reqs.filter(r => r.status === 'pending').map(r => 'a' + r.id), (state.mreqs || []).filter(r => r.status === 'pending').map(r => 'm' + r.id)));
      if (state.tab === 'trash') { try { const t0 = state.trash && state.trash[0]; if (t0) localStorage.setItem('smTrashSeen', String(t0.deleted_at)); } catch (e) {} }
      syncDrawer(); if (state.tab === 'trash') setTimeout(() => { try { ntRefresh(); } catch (e) {} }, 600);
      label.textContent = ({ admins: 'Everyone who can manage the material', requests: 'Access requests and requests from other admins', members: 'People who can open the library', history: 'A private record of what happens', trash: 'Deleted and replaced items wait here for 30 days' })[state.tab];
      if (state.err) { list.innerHTML = '<div class="am-warn">' + esc(state.err) + '</div>'; foot.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>'; $(foot, '#amClose').onclick = () => closeSheet(m); return; }
      ({ admins: renderAdmins, requests: renderRequests, members: renderMembers, history: renderHistory, trash: renderTrash })[state.tab]();
    }
    function footer(primary) {
      foot.innerHTML = (primary ? '<button class="home-select-sheet-export-btn" id="amPrimary">' + primary + '</button>' : '') + '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>';
      $(foot, '#amClose').onclick = () => closeSheet(m);
    }
    // newest first: the admin you opened last, or who was active last, is at the top
    function recentMap() { try { return JSON.parse(localStorage.getItem('smAmRecent') || '{}'); } catch (e) { return {}; } }
    function markRecent(id) { try { const m = recentMap(); m[id] = Date.now(); localStorage.setItem('smAmRecent', JSON.stringify(m)); } catch (e) {} }
    function renderAdmins() {
      list.innerHTML = state.admins.length ? '' : '<div class="am-empty">No admins yet.<br>Tap "Add admin" to invite the first one.</div>';
      const recent = recentMap();
      const stamp = a => Math.max(recent[a.id] || 0, Date.parse(a.last_active || '') || 0);
      [...state.admins].sort((x, y) => stamp(y) - stamp(x) || String(x.name).localeCompare(String(y.name))).forEach(a => {
        const el = document.createElement('div'); el.className = 'home-select-sheet-item';
        el.innerHTML = '<div class="am-ava' + (a.status !== 'active' ? ' off' : '') + '">' + esc((a.name || '?').trim().charAt(0).toUpperCase()) + '</div>' +
          '<div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + esc(a.name) + statusChip(a) + '</span>' +
          '<span class="home-select-sheet-item-sub">' + esc(shw(a.email)) + '</span><span class="home-select-sheet-item-sub am-asub">' + presetText(a) + ' · active ' + ago(a.last_active) + '</span></div><i class="fas fa-chevron-right am-more" style="color:#a1a1a6"></i>';
        el.onclick = () => { markRecent(a.id); adminActions(a); setTimeout(() => { if (state.tab === 'admins') renderAdmins(); }, 400); };
        list.appendChild(el);
      });
      footer('<i class="fas fa-user-plus"></i>&nbsp; Add admin'); $(foot, '#amPrimary').onclick = () => openForm(null);
    }
    function renderRequests() {
      const pend = state.reqs.filter(r => r.status === 'pending'), past = state.reqs.filter(r => r.status !== 'pending').slice(0, 15);
      const mpend = (state.mreqs || []).filter(x => x.status === 'pending'), mpast = (state.mreqs || []).filter(x => x.status === 'rejected').slice(0, 10);
      list.innerHTML = '';
      const ini = n => esc((n || '?').trim().charAt(0).toUpperCase());
      if (mpend.length) { const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '4px 0 0'; h.textContent = 'Access requests'; list.appendChild(h); }
      mpend.forEach(r => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<div class="am-rqtop"><div class="am-ava">' + ini(r.name) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.login_id)) + '</span><small>Asked ' + fmt(r.requested_at) + '</small>' +
          (r.note ? '<div style="color:#bbb;margin-top:4px">“' + esc(r.note) + '”</div>' : '') + '</div></div><div class="am-row2"><button class="am-btn red" data-rej>Reject</button><button class="am-btn grn" data-ok>Approve</button></div>';
        $(el, '[data-ok]').onclick = async () => { const { error } = await sb.rpc('decide_member', { p_id: r.id, p_action: 'approve', p_note: null }); if (error) info('Could not approve', rpcErr(error)); else D.ui.flashPill(r.name + ' approved', 2000); render(); };
        $(el, '[data-rej]').onclick = async () => {
          const note = await askText('Reject request', 'Add a short note for them (optional)', 'Reject'); if (note === null) return;
          const { error } = await sb.rpc('decide_member', { p_id: r.id, p_action: 'reject', p_note: note || null }); if (error) info('Could not reject', rpcErr(error)); render();
        };
        list.appendChild(el);
      });
      if (pend.length && mpend.length) { const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '10px 0 0'; h.textContent = 'Admin requests'; list.appendChild(h); }
      if (!pend.length && !mpend.length) list.innerHTML = '<div class="am-empty">No requests waiting.</div>';
      pend.forEach(r => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<div class="am-rqtop"><div class="am-ava">' + esc((r.name || '?').trim().charAt(0).toUpperCase()) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.email)) + '</span><small>Asked by ' + esc(r.requester_name || shw(r.requester_email)) + ' · ' + fmt(r.created_at) + ' · expires ' + fmt(r.expires_at) + '</small>' +
          (r.reason ? '<div style="color:#bbb;margin-top:4px">“' + esc(r.reason) + '”</div>' : '') + '</div></div>' +
          '<div class="am-row2"><button class="am-btn red" data-rej>Reject</button><button class="am-btn grn" data-ok>Approve</button></div>';
        $(el, '[data-ok]').onclick = () => openForm(null, r);
        $(el, '[data-rej]').onclick = async () => {
          const note = await askText('Reject request', 'Add a short note (optional)', 'Reject'); if (note === null) return;
          const { error } = await sb.rpc('reject_admin_request', { p_id: r.id, p_note: note || null });
          if (error) info('Could not reject', rpcErr(error)); render();
        };
        list.appendChild(el);
      });
      if (mpast.length) {
        const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '10px 0 0'; h.textContent = 'Earlier access requests'; list.appendChild(h);
        mpast.forEach(r => { const el = document.createElement('div'); el.className = 'am-hist'; el.innerHTML = '<div class="am-rqtop"><div class="am-ava off">' + ini(r.name) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.login_id)) + '</span> <span class="am-chip bad">Rejected</span><small>' + fmt(r.requested_at) + '</small></div></div>'; list.appendChild(el); });
      }
      if (past.length) {
        const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '6px 0 0'; h.textContent = 'Earlier'; list.appendChild(h);
        past.forEach(r => { const el = document.createElement('div'); el.className = 'am-hist'; el.innerHTML = '<div class="am-rqtop"><div class="am-ava off">' + esc((r.name || '?').trim().charAt(0).toUpperCase()) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.email)) + '</span> <span class="am-chip ' + (r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : '') + '">' + esc(r.status) + '</span><small>' + esc(r.requester_name || '') + ' · ' + fmt(r.decided_at || r.created_at) + (r.decision_note ? ' · “' + esc(r.decision_note) + '”' : '') + '</small></div></div>'; list.appendChild(el); });
      }
      footer(null);
    }

    // Members (people who asked for access to the library): requests first, then everyone with a login
    function renderMembers() {
      const all = state.members || [], pend = all.filter(x => x.status === 'pending'), people = all.filter(x => x.status === 'approved' || x.status === 'blocked'), past = all.filter(x => x.status === 'rejected').slice(0, 15);
      const view = 'all'; state.mview = view;
      const chips = [['req', 'Requests' + (pend.length ? ' (' + pend.length + ')' : '')], ['all', 'Members (' + people.length + ')']];
      list.innerHTML = '<div class="am-sw" style="margin:0 14px 8px;padding:12px 0"><span>Require login<small>' + (state.loginReq ? 'On: only approved members and admins can open the library.' : 'Off: the library is open to everyone, as before.') + '</small></span><button class="am-toggle' + (state.loginReq ? ' on' : '') + '" id="amLoginSw" aria-label="Require login"></button></div><div class="am-hchips">' + chips.map(c => '<button type="button" data-mv="' + c[0] + '" class="' + (view === c[0] ? 'on' : '') + '">' + c[1] + '</button>').join('') + '</div>';
      $(list, '#amLoginSw').onclick = () => {
        const on = !state.loginReq;
        confirmBox(on ? 'Switch login on?' : 'Switch login off?', on ? 'From now on everyone must log in and be approved to open the library. Admins are not affected. Run lock-materials-v1.sql first, so the files are private too.' : 'The library opens for everyone again, without login. Members keep their accounts.', on ? 'Switch on' : 'Switch off', async () => {
          const { error } = await sb.rpc('set_login_required', { p_on: on });
          if (error) { info('Could not do that', /function|schema|not find/i.test(error.message || '') ? 'Run members-v1.sql in Supabase first.' : rpcErr(error)); return; }
          state.loginReq = on; D.ui.flashPill(on ? 'Login is on' : 'Login is off', 2200); renderMembers();
        });
      };
      list.querySelector('.am-hchips').style.display = 'none';
      const ini = n => esc((n || '?').trim().charAt(0).toUpperCase());
      if (view === 'req') {
        if (!pend.length) { const em = document.createElement('div'); em.className = 'am-empty'; em.textContent = 'No requests waiting.'; list.appendChild(em); }
        pend.forEach(r => {
          const el = document.createElement('div'); el.className = 'am-hist';
          el.innerHTML = '<div class="am-rqtop"><div class="am-ava">' + ini(r.name) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.login_id)) + '</span><small>Asked ' + fmt(r.requested_at) + '</small>' +
            (r.note ? '<div style="color:#bbb;margin-top:4px">“' + esc(r.note) + '”</div>' : '') + '</div></div><div class="am-row2"><button class="am-btn red" data-rej>Reject</button><button class="am-btn grn" data-ok>Approve</button></div>';
          $(el, '[data-ok]').onclick = async () => { const { error } = await sb.rpc('decide_member', { p_id: r.id, p_action: 'approve', p_note: null }); if (error) info('Could not approve', rpcErr(error)); else D.ui.flashPill(r.name + ' approved', 2000); render(); };
          $(el, '[data-rej]').onclick = async () => {
            const note = await askText('Reject request', 'Add a short note for them (optional)', 'Reject'); if (note === null) return;
            const { error } = await sb.rpc('decide_member', { p_id: r.id, p_action: 'reject', p_note: note || null }); if (error) info('Could not reject', rpcErr(error)); render();
          };
          list.appendChild(el);
        });
        if (past.length) {
          const h = document.createElement('div'); h.className = 'am-label am-pad'; h.style.margin = '6px 0 0'; h.textContent = 'Earlier'; list.appendChild(h);
          past.forEach(r => { const el = document.createElement('div'); el.className = 'am-hist'; el.innerHTML = '<div class="am-rqtop"><div class="am-ava off">' + ini(r.name) + '</div><div class="am-rqtxt"><b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.login_id)) + '</span> <span class="am-chip bad">Rejected</span><small>' + fmt(r.decided_at || r.requested_at) + (r.decision_note ? ' · ' + esc(r.decision_note) : '') + '</small></div></div>'; list.appendChild(el); });
        }
      } else {
        const q = document.createElement('div'); q.style.cssText = 'padding:2px 14px 10px';
        q.innerHTML = '<input type="search" id="amMq" placeholder="Search name, email or mobile" autocomplete="off" style="width:100%;height:42px;border-radius:12px;border:1px solid #2c2c2f;background:#111112;color:#fff;padding:0 14px;font:inherit;font-size:16px;outline:none">';
        list.appendChild(q);
        const box = document.createElement('div'); list.appendChild(box);
        const draw = () => {
          const t = ($(q, 'input').value || '').trim().toLowerCase(); box.innerHTML = '';
          const rows = people.filter(x => !t || String(x.name).toLowerCase().includes(t) || String(x.login_id).toLowerCase().includes(t) || String(shw(x.login_id)).replace(/\s/g, '').includes(t.replace(/\s/g, '')));
          if (!rows.length) { box.innerHTML = '<div class="am-empty">' + (people.length ? 'Nobody matches.' : 'No members yet.<br>Approved people appear here.') + '</div>'; return; }
          rows.forEach(x => {
            const el = document.createElement('div'); el.className = 'home-select-sheet-item';
            el.innerHTML = '<div class="am-ava' + (x.status === 'blocked' ? ' off' : '') + '">' + ini(x.name) + '</div><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + esc(x.name) + (x.status === 'blocked' ? '<span class="am-chip bad">Blocked</span>' : '<span class="am-chip">Approved</span>') + '</span><span class="home-select-sheet-item-sub">' + esc(shw(x.login_id)) + '</span><span class="home-select-sheet-item-sub am-asub">Joined ' + fmt(x.decided_at || x.requested_at) + ' · active ' + ago(x.last_check) + '</span></div><i class="fas fa-chevron-right am-more" style="color:#a1a1a6"></i>';
            el.onclick = () => memberActions(x); box.appendChild(el);
          });
        };
        $(q, 'input').oninput = draw; draw();
      }
      footer(null);
    }
    function deviceLimit(x) {
      const am = sheet('cloudAdminActions', 'Devices for ' + x.name);
      $(am, '.home-select-sheet-label').textContent = 'A new sign-in over the limit logs out the oldest device';
      const l = $(am, '.home-select-sheet-list'), f = $(am, '.home-select-sheet-footer'), cur = x.device_limit == null ? 2 : x.device_limit;
      l.innerHTML = '';
      [[1, '1 device'], [2, '2 devices (standard)'], [3, '3 devices'], [5, '5 devices'], [0, 'No limit']].forEach(([n, t]) => {
        const el = document.createElement('div'); el.className = 'home-select-sheet-item';
        el.innerHTML = '<div class="am-ava off" style="font-size:1rem"><i class="fas ' + (n === cur ? 'fa-check' : 'fa-mobile-alt') + '"></i></div><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name">' + t + '</span></div>';
        el.onclick = async () => { closeSheet(am); const { error } = await sb.rpc('set_member_devices', { p_id: x.id, p_limit: n }); if (error) info('Could not do that', /function|schema|not find/i.test(error.message || '') ? 'Run members-v2.sql in Supabase first.' : rpcErr(error)); else D.ui.flashPill('Saved', 1800); render(); };
        l.appendChild(el);
      });
      f.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="aaClose" style="flex:1">Close</button></div>'; $(f, '#aaClose').onclick = () => closeSheet(am);
      openSheet(am);
    }
    function memberActions(x) {
      const am = sheet('cloudAdminActions', x.name);
      $(am, '.home-select-sheet-label').textContent = shw(x.login_id) + ' · ' + (x.status === 'blocked' ? 'Blocked' : 'Approved');
      const l = $(am, '.home-select-sheet-list'), f = $(am, '.home-select-sheet-footer');
      const dec = (action, title, msg, ok) => confirmBox(title, msg, ok, async () => { const { error } = await sb.rpc('decide_member', { p_id: x.id, p_action: action, p_note: null }); if (error) info('Could not do that', rpcErr(error)); else D.ui.flashPill('Done', 1800); render(); });
      const items = [
        x.status === 'blocked'
          ? ['fa-play-circle', 'Unblock', 'Let them open the library again', () => dec('unblock', 'Unblock ' + x.name + '?', 'They can open the library again within a few seconds.', 'Unblock')]
          : ['fa-pause-circle', 'Block', 'Close the library for them. Their login stays and can be unblocked', () => dec('block', 'Block ' + x.name + '?', 'They see a paused screen within about 15 seconds. You can unblock them any time.', 'Block')],
        ['fa-user-shield', 'Make admin', 'Let them help manage the library. They keep their login', () => { closeSheet(am); openForm(null, null, x); }],
        ['fa-mobile-alt', 'Devices', 'Signed in on up to ' + (x.device_limit === 0 ? 'any number of' : (x.device_limit || 2)) + ' devices at a time', () => deviceLimit(x)],
        ['fa-key', 'Reset password', 'Give them a new password', () => { const pw = genPassword(); confirmBox('Reset password', 'A new password is created for ' + x.name + '. Their old password stops working.', 'Reset', async () => { try { const r = await fn({ action: 'reset_member_password', id: x.id, password: pw }); showResult({ email: r.email, password: r.password, name: x.name, member: true }); } catch (e) { info('Could not do that', e.message); } }); }],
        ['fa-trash', 'Remove', 'Delete their login for good. Their name stays in History', () => confirmBox('Remove ' + x.name + ' permanently?', 'This deletes their login and access and cannot be undone. They can send a new request later.', 'Remove', async () => { const { error } = await sb.rpc('remove_member', { p_id: x.id }); if (error) info('Could not do that', rpcErr(error)); else D.ui.flashPill('Removed', 1800); render(); })],
      ];
      l.innerHTML = '';
      items.forEach(([ic, t, sb2, go]) => { const el = document.createElement('div'); el.className = 'home-select-sheet-item'; el.innerHTML = '<div class="am-ava off" style="font-size:1rem"><i class="fas ' + ic + '"></i></div><div class="home-select-sheet-item-info"><span class="home-select-sheet-item-name"' + (t === 'Remove' ? ' style="color:#ef5350"' : '') + '>' + t + '</span><span class="home-select-sheet-item-sub">' + sb2 + '</span></div><i class="fas fa-chevron-right am-more" style="color:#a1a1a6"></i>'; el.onclick = () => { closeSheet(am); setTimeout(go, 200); }; l.appendChild(el); });
      f.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="aaClose" style="flex:1">Close</button></div>'; $(f, '#aaClose').onclick = () => closeSheet(am);
      openSheet(am);
    }
    // History: grouped by day, one small icon per kind of event, filter chips (look only: same rows, same text)
    const HI = (p) => '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + p + '</svg>';
    const HICON = { add: HI('<path d="M12 5v14M5 12h14"/>'), del: HI('<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7"/>'), edit: HI('<path d="M4 20h4L19 9l-4-4L4 16v4z"/>'), block: HI('<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>'),
      key: HI('<circle cx="8" cy="15" r="3.5"/><path d="M10.5 12.5L19 4M16 7l2.5 2.5"/>'), eye: HI('<path d="M3 3l18 18M10.6 6.2A9.8 9.8 0 0112 6c5 0 8.5 4.2 9.5 6-.4.8-1.3 2-2.6 3.2M6.5 7.6C4.4 9 3 11 2.5 12c1 1.8 4.5 6 9.5 6 1.5 0 2.8-.4 4-1M9.9 10a3 3 0 004.1 4.1"/>'),
      lock: HI('<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 018 0v3"/>'), user: HI('<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0114 0"/>'), undo: HI('<path d="M4 9h11a5 5 0 010 10H8M8 5L4 9l4 4"/>'), dot: HI('<circle cx="12" cy="12" r="2"/>') };
    function histIcon(a) {
      if (a === 'blocked_attempt' || a === 'member_blocked') return 'block';
      if (a === 'member_removed') return 'del';
      if (a === 'member_password_reset') return 'key';
      if (/^member_|^login_required/.test(a)) return 'user';
      if (/_added$/.test(a) || a === 'request_made') return 'add';
      if (/_deleted$|_removed$|purged|_revoked$/.test(a)) return 'del';
      if (/_renamed$|_replaced$/.test(a)) return 'edit';
      if (a === 'subject_private' || a === 'subject_public') return 'eye';
      if (/locked$/.test(a)) return 'lock';
      if (/permissions|password|admin_|request_/.test(a)) return a.indexOf('admin_') === 0 ? 'user' : 'key';
      if (/restored/.test(a)) return 'undo';
      return 'dot';
    }
    const histGroup = a => a === 'blocked_attempt' ? 'blocked' : /^member_|^login_required/.test(a) ? 'members' : /^(material|subject)_/.test(a) ? 'materials' : /permissions|password|admin_|request_/.test(a) ? 'permissions' : 'other';
    function dayLabel(t) {
      const d = new Date(t), n = new Date(), s0 = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), diff = Math.round((s0(n) - s0(d)) / 864e5);
      return diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
    }
    function renderHistory() {
      const flt = state.hf || 'all';
      list.innerHTML = '<div class="am-hchips">' + [['all', 'All'], ['materials', 'Materials'], ['permissions', 'Permissions'], ['members', 'Members'], ['blocked', 'Blocked']].map(c => '<button type="button" data-hf="' + c[0] + '" class="' + (flt === c[0] ? 'on' : '') + '">' + c[1] + '</button>').join('') + '</div>';
      list.querySelector('.am-hchips').addEventListener('click', e => { const b = e.target.closest('[data-hf]'); if (b) { state.hf = b.dataset.hf; renderHistory(); } });
      const rows = state.hist.filter(h => flt === 'all' || histGroup(h.action) === flt);
      if (!rows.length) { const em = document.createElement('div'); em.className = 'am-empty'; em.textContent = state.hist.length ? 'Nothing here.' : 'Nothing recorded yet.'; list.appendChild(em); }
      let lastDay = '';
      rows.forEach(h => {
        const dl = dayLabel(h.at);
        if (dl !== lastDay) { lastDay = dl; const g = document.createElement('div'); g.className = 'am-hday'; g.textContent = dl; list.appendChild(g); }
        const el = document.createElement('div'); el.className = 'am-hist am-hrow';
        const verb = ACT[h.action] || h.action.replace(/_/g, ' ');
        const target = h.target_name ? ' <b>' + esc(h.target_name) + '</b>' + (h.target_email ? ' <span class="am-hmail">' + esc(shw(h.target_email)) + '</span>' : '') : '';
        const extra = [h.note ? esc(h.note) : '', h.details && h.details.was ? 'was “' + esc(h.details.was) + '”' : '', h.details && h.details.method ? esc(h.details.method) : ''].filter(Boolean);
        const tm = new Date(h.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        el.innerHTML = '<div class="am-hic">' + HICON[histIcon(h.action)] + '</div><div class="am-hbody"><div class="am-htx">' + (h.action === 'member_requested' ? target.trim() + ' ' + esc(verb) : '<b>' + esc(h.actor_name || 'Someone') + '</b> ' + esc(verb) + target) + '</div>' +
          '<small>' + tm + extra.map(x => '<u>' + x + '</u>').join('') + '</small></div>';
        list.appendChild(el);
      });
      footer(null);
    }
    // what a Trash row shows so you can tell what it was: the picture, the cover, the first lines of a note, or the file type
    const sizeTxt = n => !n ? '' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    function trashPreview(t) {
      const p = t.payload || {}, box = (inner, url) => '<div class="am-pv"' + (url ? ' data-open="' + esc(url) + '" title="Open"' : '') + '>' + inner + '</div>';
      if (t.kind === 'subject') { const sj = p.subject || {}, n = (p.content || []).length; return { html: box(sj.image_path ? pvHtml({ name: t.title, type: 'image', path: sj.image_path }) : pvIcon('doc', 28), sj.image_path ? D.fileUrl(sj.image_path) : ''), info: n + ' material' + (n === 1 ? '' : 's') }; }
      const path = p.file_path, ext = path ? (path.split('.').pop() || '').toUpperCase().slice(0, 4) : '';
      const info = [ext, sizeTxt(p.size_bytes)].filter(Boolean).join(' · ');
      if (!path && (String(p.type || '').toLowerCase() === 'text' || p.text_body)) return { html: box(pvHtml({ name: t.title, type: 'text', text: p.text_body })), info: 'Note' };
      return { html: box(pvHtml({ name: p.name || t.title, type: p.type, path, id: p.content_id != null ? p.content_id : p.id }), path ? D.fileUrl(path) : ''), info };
    }
    function renderTrash() {
      list.innerHTML = state.trash.length ? '' : '<div class="am-empty">The trash is empty.<br>Anything deleted or replaced waits here for 30 days.</div>';
      const sel = state.tsel || (state.tsel = new Set()); const selMode = !!state.tselMode;
      if (!state.trash.length) { state.tselMode = false; sel.clear(); }
      else {
        sel.forEach(id => { if (!state.trash.some(x => x.id === id)) sel.delete(id); });
        const tb = document.createElement('div'); tb.className = 'am-tbar';
        tb.innerHTML = selMode
          ? '<button class="am-tb" id="amSelAll">' + (sel.size === state.trash.length ? 'Clear all' : 'Select all') + '</button><span class="am-tcount">' + (sel.size ? sel.size + ' selected' : 'Tap items to select') + '</span><button class="am-tb" id="amSelDone">Done</button>'
          : '<span class="am-tcount">' + state.trash.length + (state.trash.length === 1 ? ' item' : ' items') + '</span><button class="am-tb" id="amSelOn">Select</button>';
        list.appendChild(tb);
        const on = $(tb, '#amSelOn'); if (on) on.onclick = () => { state.tselMode = true; renderTrash(); };
        const dn = $(tb, '#amSelDone'); if (dn) dn.onclick = () => { state.tselMode = false; sel.clear(); renderTrash(); };
        const al = $(tb, '#amSelAll'); if (al) al.onclick = () => { if (sel.size === state.trash.length) sel.clear(); else state.trash.forEach(x => sel.add(x.id)); renderTrash(); };
      }
      state.trash.forEach(t => {
        const el = document.createElement('div'); el.className = 'am-hist' + (selMode ? ' am-selrow' + (sel.has(t.id) ? ' on' : '') : '');
        const pv = trashPreview(t);
        el.innerHTML = '<div class="am-pvrow">' + pv.html + '<div class="am-pvtxt">' + '<b>' + esc(t.title || '(untitled)') + '</b> <span class="am-chip">' + (t.kind === 'subject' ? 'Subject' : t.kind === 'file' ? 'Replaced file' : 'Material') + '</span>' +
          '<small>' + (t.kind !== 'subject' && t.subject_title ? 'in ' + esc(t.subject_title) + ' · ' : '') + (t.kind === 'file' ? 'replaced by ' : 'deleted by ') + esc(t.deleted_by_name || '?') + ' · ' + fmt(t.deleted_at) + ' · ' + Math.max(0, 30 - Math.floor((Date.now() - new Date(t.deleted_at).getTime()) / 864e5)) + ' days left</small>' + (pv.info ? '<small>' + esc(pv.info) + (t.kind === 'file' ? ' · the old file' : '') + '</small>' : '') + '</div></div>' +
          '<div class="am-row2"><button class="am-btn red" data-del>Delete for good</button><button class="am-btn grn" data-res>Restore</button></div>';
        const pvEl = $(el, '.am-pv[data-open]'); if (pvEl && selMode) { pvEl.removeAttribute('data-open'); pvEl.removeAttribute('title'); pvEl.style.cursor = 'default'; } else if (pvEl) pvEl.onclick = () => D.openFile(pvEl.dataset.open);
        $(el, '[data-res]').onclick = async () => {
          const { error } = await sb.rpc('trash_restore', { p_id: t.id }); if (error) { info('Could not restore', rpcErr(error)); return; }
          try { await D.refresh(); } catch (e) {} window.dispatchEvent(new Event('cloud-data')); D.ui.flashPill('Restored', 2000); render();
        };
        $(el, '[data-del]').onclick = () => confirmBox('Delete for good', 'This permanently deletes "' + (t.title || 'this item') + '"' + (t.kind === 'file' ? ' (the old file)' : ' and its files') + '. It cannot be undone.', 'Delete', async () => {
          const { data, error } = await sb.rpc('trash_purge', { p_id: t.id }); if (error) { info('Could not delete', rpcErr(error)); return; }
          const paths = data || []; D.removePaths(paths.concat(paths.map(p => D.thumbPathOf ? D.thumbPathOf(p) : null).filter(Boolean))); render();
        });
        if (selMode) {
          const ck = document.createElement('div'); ck.className = 'am-ck'; ck.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'; el.insertBefore(ck, el.firstChild);
          el.onclick = () => { if (sel.has(t.id)) sel.delete(t.id); else sel.add(t.id); renderTrash(); };
        }
        list.appendChild(el);
      });
      pvHydrate(list);
      if (selMode) trashSelFooter(); else footer(null);
    }
    function trashSelFooter() {
      const n = state.tsel.size;
      foot.innerHTML = '<button class="home-select-sheet-export-btn" id="amTRes"' + (n ? '' : ' disabled') + '>' + (n ? 'Restore ' + n + (n === 1 ? ' item' : ' items') : 'Restore') + '</button><div class="home-select-sheet-row2"><button class="home-select-sheet-delete-btn" id="amTDel"' + (n ? '' : ' disabled') + ' style="flex:1">Delete for good</button><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>';
      $(foot, '#amClose').onclick = () => closeSheet(m);
      $(foot, '#amTRes').onclick = async () => {
        const ids = [...state.tsel]; let bad = 0;
        for (const id of ids) { const { error } = await sb.rpc('trash_restore', { p_id: id }); if (error) bad++; }
        try { await D.refresh(); } catch (e) {} window.dispatchEvent(new Event('cloud-data'));
        if (bad) info('Some items could not be restored', bad + ' of ' + ids.length + ' failed. Try again.'); else D.ui.flashPill('Restored ' + ids.length, 2000);
        state.tsel.clear(); state.tselMode = false; render();
      };
      $(foot, '#amTDel').onclick = () => confirmBox('Delete for good', 'This permanently deletes ' + n + (n === 1 ? ' item' : ' items') + ' and their files. It cannot be undone.', 'Delete', async () => {
        const ids = [...state.tsel]; let bad = 0, all = [];
        for (const id of ids) { const { data, error } = await sb.rpc('trash_purge', { p_id: id }); if (error) bad++; else all = all.concat(data || []); }
        D.removePaths(all.concat(all.map(p => D.thumbPathOf ? D.thumbPathOf(p) : null).filter(Boolean)));
        if (bad) info('Some items could not be deleted', bad + ' of ' + ids.length + ' failed. Try again.');
        state.tsel.clear(); state.tselMode = false; render();
      });
    }
    function adminActions(a) {
      const am = sheet('cloudAdminActions', a.name);
      $(am, '.home-select-sheet-label').textContent = shw(a.email) + ' · ' + presetText(a);
      const l = $(am, '.home-select-sheet-list'), f = $(am, '.home-select-sheet-footer');
      const items = [
        ['fa-sliders-h', 'Edit permissions', 'Change what they can do and which subjects', () => openForm(a)],
        a.status === 'suspended'
          ? ['fa-play-circle', 'Restore', 'Let them log in again with the same permissions', () => act('unsuspend', a, 'Restore ' + a.name + '?', 'They will be able to log in again with the same permissions.', 'Restore')]
          : ['fa-pause-circle', 'Suspend', 'Block their login. Everything stays and can be restored', () => act('suspend', a, 'Suspend ' + a.name + '?', 'They are logged out and cannot log in again until you restore them. Their account and content stay.', 'Suspend')],
        a.status === 'revoked'
          ? ['fa-user-check', 'Make admin again', 'Give back their admin powers', () => rpcAct('reinstate_admin', a, 'Make ' + a.name + ' an admin again?', 'They get their admin powers back.', 'Make admin')]
          : ['fa-user-minus', 'Revoke admin', 'Take away admin powers. The account stays as a normal login', () => rpcAct('revoke_admin', a, 'Revoke admin powers?', a.name + ' loses all admin powers immediately. Their pending requests are cancelled. You can make them an admin again later.', 'Revoke')],
        ...(a.must_change && a.status === 'active' ? [['fa-link', 'New invitation link', 'For someone who has not joined yet. The old link stops working', () => newInvite(a)]] : []),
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
    async function newInvite(a) {
      try { const r = await fn({ action: 'new_invite', id: a.id }); showResult({ email: r.email, name: r.name || a.name, link: redirectUrl() + '?invite=' + encodeURIComponent(r.code) }); }
      catch (e) { info('Could not do that', netWords(e.message)); }
    }
    function resetPw(a) {
      const pw = genPassword();
      confirmBox('Reset password', 'A new temporary password is created for ' + a.name + '. They must choose their own at the next login.', 'Reset', async () => {
        try { const r = await fn({ action: 'reset_password', id: a.id, password: pw }); showResult({ email: r.email, password: r.password, name: a.name }); } catch (e) { info('Could not do that', e.message); }
      });
    }
    state.tab = solo ? 'trash' : (tab && tab !== 'trash' ? tab : (state.tab && state.tab !== 'trash' ? state.tab : 'admins'));
    D._amRender = render;
    openSheet(m); render();
  }

  // ── add / edit an admin ───────────────────────────────────────────────
  const genPassword = () => { const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let p = ''; const r = crypto.getRandomValues(new Uint32Array(12)); r.forEach(x => { p += c[x % c.length]; }); return p; };
  const redirectUrl = () => location.origin + location.pathname.replace(/[^/]*$/, '');
  const PRESETS = { trial: { addsub: true, limit: 1, add: true, editsub: false, edit: false, delete: false, request: false }, full: { addsub: true, limit: 'unl', add: true, editsub: true, edit: true, delete: true, request: true } };
  const limText = l => l === 0 ? 'None' : l === 'unl' ? 'Unlimited' : String(l);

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

  // the "how many subjects" menu: None, 1 to 6, Unlimited
  function limitMenu(cur, pick) {
    const lm = sheet('cloudAdminLimit', 'How many subjects they can add');
    $(lm, '.home-select-sheet-label').textContent = 'At one time. Lowering it keeps the subjects they already have.';
    const l = $(lm, '.home-select-sheet-list'), ft = $(lm, '.home-select-sheet-footer');
    l.innerHTML = '<div class="am-chips">' + [1, 2, 3, 4, 5, 6].map(n => '<button class="am-chipn' + (cur === n ? ' on' : '') + '" data-v="' + n + '" type="button">' + n + '<small>' + (n === 1 ? 'subject' : 'subjects') + '</small></button>').join('') +
      '<button class="am-chipn wide' + (cur === 'unl' ? ' on' : '') + '" data-v="unl" type="button"><span style="font-size:1.3rem;line-height:1">&infin;</span> Unlimited</button></div>';
    l.onclick = ev => { const r = ev.target.closest('[data-v]'); if (!r) return; const raw = r.dataset.v; closeSheet(lm); pick(raw === 'unl' ? 'unl' : Number(raw)); };
    ft.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="lmClose" style="flex:1">Cancel</button></div>'; $(ft, '#lmClose').onclick = () => closeSheet(lm);
    openSheet(lm);
  }
  function openForm(a, req, mem) {
    const edit = !!a;
    if (mem) req = null;
    const m = sheet('cloudAdminForm', edit ? 'Edit permissions' : (mem ? 'Make admin' : (req ? 'Approve request' : 'Add admin')));
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    label.textContent = edit ? a.name + ' · ' + shw(a.email) : mem ? mem.name + ' · ' + shw(mem.login_id) : 'Choose how they get in and what they may do';
    const f = { method: 'invite', pw: genPassword(), preset: edit ? a.preset : 'trial', all: edit ? a.all_subjects : true, subs: new Set(edit ? a.subject_ids : []), name: edit ? a.name : (req ? req.name : ''), email: edit ? a.email : (req && !D.isPhoneId(req.email) ? req.email : ''), kind: req && D.isPhoneId(req.email) ? 'phone' : 'email', phone: req && D.isPhoneId(req.email) ? shw(req.email).replace('+91 ', '') : '',
      own: true, limit: edit ? (a.max_subjects != null ? Number(a.max_subjects) : ((a.can_add_subject != null ? a.can_add_subject : a.can_add) ? 'unl' : 1)) : 1, addsub: edit ? (a.can_add_subject != null ? a.can_add_subject : a.can_add) : true, add: edit ? a.can_add : true, editsub: edit ? (a.can_edit_subject != null ? a.can_edit_subject : a.can_edit) : false, editp: edit ? a.can_edit : false, del: edit ? a.can_delete : false, request: edit ? a.can_request : false };
    const subjects = D.subjectList();   // a private subject is listed like a locked one (eye instead of lock): it can never be ticked
    const subRow = s => '<div class="am-sub' + ((s.locked || s.priv) ? ' lk' : (f.subs.has(s.id) ? ' on' : '')) + '" data-sid="' + s.id + '"><img alt="" decoding="async" data-full="' + esc(s.image || '') + '" src="' + esc(s.image ? (D.thumbUrl(s.image) || s.image) : PH) + '"><span>' + esc(s.title) + (s.priv ? '<small style="display:block;color:#888;font-size:.74rem;margin-top:2px">Private: only you can see it</small>' : s.locked ? '<small style="display:block;color:#888;font-size:.74rem;margin-top:2px">Locked: admins cannot change it</small>' : '') + '</span><span class="am-chk">' + (s.priv ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M17.9 17.9A10.1 10.1 0 0 1 12 20c-6.5 0-10-8-10-8a18.5 18.5 0 0 1 5.1-6.1M9.9 4.2A9.1 9.1 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2"/><path d="M2 2l20 20"/></svg>' : (s.locked ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2.2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>' : (f.subs.has(s.id) ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 12.8l4.2 4.2L18.5 8"/></svg>' : ''))) + '</span></div>';
    imgFallback(list);
    function draw() {
      const sw = (k, t, s) => '<div class="am-sw"><span>' + t + '<small>' + s + '</small></span><button class="am-toggle' + (f[k] ? ' on' : '') + '" data-k="' + k + '" aria-label="' + t + '"></button></div>';
      list.innerHTML = '<div class="am-pad">' +
        (edit ? '' : mem ? '<p class="am-note" style="margin-top:0">' + esc(mem.name) + ' keeps the same login and password. Choose what they may do as an admin.</p>' : '<label class="am-label" style="margin-top:0">Full name</label><input class="am-input" id="fmName" value="' + esc(f.name) + '" placeholder="Their name">' +
          '<label class="am-label">Email or mobile number</label>' + idHtml('fm', f.kind, f.email, f.phone) +
          '<p class="am-note">The name is only a label to help you recognise them. The email or mobile number is what identifies the person and what they log in with.</p>' +
          '<label class="am-label">How do they get in?</label><div class="am-seg"><button data-m="invite" class="' + (f.method === 'invite' ? 'on' : '') + '">Invitation link</button><button data-m="password" class="' + (f.method === 'password' ? 'on' : '') + '">Login details</button></div>' +
          (f.method === 'invite'
            ? '<p class="am-note"><b>Recommended.</b> You get a link to send them. They open it and choose their own password, so you never handle it.</p>'
            : '<p class="am-note">You create the login using their email or mobile number and a temporary password. They must choose a new password the first time they log in.</p><div class="am-row2" style="margin-top:6px"><input class="am-input" id="fmPw" value="' + esc(f.pw) + '" style="flex:3"><button class="am-btn" id="fmGen" style="flex:1">New</button></div>')) +
        '<label class="am-label">Permissions</label><div class="am-seg">' + ['trial:Trial', 'full:Full', 'custom:Custom'].map(x => { const [k, t] = x.split(':'); return '<button data-p="' + k + '" class="' + (f.preset === k ? 'on' : '') + '">' + t + '</button>'; }).join('') + '</div>' +
        '<div style="margin-top:6px">' + sw('addsub', 'Add subjects', 'Create new subjects. Each one they create is ticked for them automatically') + (f.addsub ? '<div class="am-lim"><span>How many subjects they can add<small>At one time. You can change it later</small></span><button class="am-pick" id="fmLim" type="button">' + limText(f.limit) + '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></button></div>' : '') + sw('add', 'Add material', 'Upload files and notes, and replace files (the old file goes to Trash)') + sw('editsub', 'Edit subject', 'Change a subject\'s picture, name and info') + sw('editp', 'Edit materials', 'Rename materials, edit notes and reorder materials') + sw('del', 'Delete', 'Remove subjects or material (goes to your Trash)') + sw('request', 'Request new admins', 'Suggest people for you to approve') + '</div>' +
        '<label class="am-label">Subjects</label><div class="am-seg"><button data-s="all" class="' + (f.all ? 'on' : '') + '">All subjects</button><button data-s="some" class="' + (!f.all ? 'on' : '') + '">Chosen subjects</button></div>' +
        (f.all ? '' : (f.addsub && f.subs.size === 0 ? '<p class="am-note" style="margin-top:8px">No subject chosen: they can only work in subjects they create (each is ticked for them automatically).</p>' : '') + '<div style="margin-top:8px">' + (subjects.length ? subjects.map(subRow).join('') : '<p class="am-note">No subjects yet.</p>') + '</div>') +
        '<p class="am-note">Import and Export, approving admins, and managing other admins always stay with you alone.</p></div>';
      const keep = () => { const n = $(list, '#fmName'), e = $(list, '#fmEmail'), ph = $(list, '#fmPhone'), p = $(list, '#fmPw'); if (n) f.name = n.value; if (e) f.email = e.value; if (ph) f.phone = ph.value; if (p) f.pw = p.value; };
      list.onclick = ev => {
        const t = ev.target.closest('[data-k],[data-m],[data-p],[data-s],[data-sid],[data-id],#fmGen,#fmLim'); if (!t) return; keep();
        if (t.id === 'fmLim') { limitMenu(f.limit, v => { f.limit = v; f.preset = 'custom'; draw(); }); return; }
        if (t.dataset.id) f.kind = t.dataset.id;
        else if (t.id === 'fmGen') f.pw = genPassword();
        else if (t.dataset.k) { f[t.dataset.k] = !f[t.dataset.k]; f.preset = 'custom'; if (t.dataset.k === 'addsub' && f.addsub && !f.limit) f.limit = 1; }
        else if (t.dataset.m) f.method = t.dataset.m;
        else if (t.dataset.p) { f.preset = t.dataset.p; if (PRESETS[f.preset]) { const p = PRESETS[f.preset]; f.addsub = p.addsub; f.limit = p.limit; f.add = p.add; f.editsub = p.editsub; f.editp = p.edit; f.del = p.delete; f.request = p.request; f.all = true; } }
        else if (t.dataset.s) { f.all = t.dataset.s === 'all'; if (!f.all) f.preset = 'custom'; }
        else if (t.dataset.sid) { if (t.classList.contains('lk')) return; const id = Number(t.dataset.sid); f.subs.has(id) ? f.subs.delete(id) : f.subs.add(id); }
        draw();
      };
    }
    foot.innerHTML = '<button class="home-select-sheet-export-btn" id="fmGo"></button><div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="fmCancel" style="flex:1">Cancel</button></div>';
    $(foot, '#fmGo').textContent = edit ? 'Save changes' : mem ? 'Make admin' : (req ? 'Approve and add' : 'Add admin');
    $(foot, '#fmCancel').onclick = () => closeSheet(m);
    $(foot, '#fmGo').onclick = async () => {
      { const n = $(list, '#fmName'), e = $(list, '#fmEmail'), ph = $(list, '#fmPhone'), p = $(list, '#fmPw'); if (n) f.name = n.value; if (e) f.email = e.value; if (ph) f.phone = ph.value; if (p) f.pw = p.value; }
      let loginId = '';
      if (!edit && !mem) { const got = rdId(list, 'fm', f.kind); if (got.err) { info('Mobile number', got.err); return; } loginId = got.id; }
      // no chosen subjects is fine for an admin who may add subjects and works in their own (owner rights); otherwise they would have nothing to work in
      if (!f.all && f.subs.size === 0 && !f.addsub) { info('Choose subjects', 'Pick at least one subject, or switch to "All subjects".'); return; }
      const btn = $(foot, '#fmGo'); btn.disabled = true; const label0 = btn.textContent; btn.textContent = 'Working...';
      const flags = { max_subjects: f.addsub && typeof f.limit === 'number' && f.limit > 0 ? f.limit : null, can_add_subject: f.addsub, can_add: f.add, can_edit_subject: f.editsub, can_edit: f.editp, can_delete: f.del, can_request: f.request, all_subjects: f.all, own_subjects: f.own, subject_ids: [...f.subs] };
      try {
        if (edit) {
          const { error } = await sb.rpc('set_admin_permissions', { p_id: a.id, p_preset: f.preset, p_add: f.add, p_add_subject: f.addsub, p_edit_subject: f.editsub, p_edit: f.editp, p_delete: f.del, p_request: f.request, p_all: f.all, p_own_subjects: true, p_max_subjects: f.addsub && typeof f.limit === 'number' && f.limit > 0 ? f.limit : null, p_subjects: [...f.subs] });
          if (error) throw new Error(rpcErr(error));
          closeSheet(m); D.ui.flashPill('Saved', 1800); if (D._amRender) D._amRender();
        } else if (mem) {
          await fn({ action: 'promote_member', id: mem.id, user_id: mem.user_id, login_id: mem.login_id, preset: f.preset, ...flags });
          closeSheet(m); D.ui.flashPill(mem.name + ' is now an admin', 2200); if (D._amRender) D._amRender();
        } else {
          const r = await fn({ action: 'create_admin', name: f.name, email: loginId, method: f.method, password: f.method === 'password' ? f.pw : undefined, preset: f.preset, ...flags, request_id: req ? req.id : undefined });
          showResult({ name: f.name, email: r.email || loginId, link: r.code ? redirectUrl() + '?invite=' + encodeURIComponent(r.code) : null, password: r.password });
          closeSheet(m); if (D._amRender) D._amRender();
        }
      } catch (err) { info('Could not save', netWords(err.message)); btn.disabled = false; btn.textContent = label0; }
    };
    draw(); openSheet(m);
  }

  // shows the invitation link, or the login details, with Copy / Share
  function showResult(r) {
    const m = sheet('cloudAdminResult', r.password ? 'Login details' : 'Admin added');
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer');
    $(m, '.home-select-sheet-label').textContent = r.name + ' · ' + shw(r.email);
    const text = r.link ? 'You are invited to help manage Study Manager. Open this link and choose your password:\n' + r.link
      : r.password ? 'Study Manager login\n' + (D.isPhoneId(r.email) ? 'Mobile: ' : 'Email: ') + shw(r.email) + '\nPassword: ' + r.password + (r.member ? '' : '\nYou will be asked to choose a new password the first time you log in.') : '';
    list.innerHTML = '<div class="am-pad">' +
      (r.link ? '<label class="am-label" style="margin-top:0">Invitation link</label><div class="am-box">' + esc(r.link) + '</div>' : '') +
      (r.link ? '<div class="am-qr" id="amQr"></div><p class="am-note" style="text-align:center">Scan with the phone camera to open the link.</p><p class="am-note">The link works once and stays valid for 7 days. To try it yourself, open it in a private window, otherwise you will be logged out here.</p>' : '') +
      (r.password ? '<label class="am-label" style="margin-top:0">Login (' + (D.isPhoneId(r.email) ? 'mobile number' : 'email') + ')</label><div class="am-box">' + esc(shw(r.email)) + '</div><label class="am-label">' + (r.member ? 'New password' : 'Temporary password') + '</label><div class="am-box">' + esc(r.password) + '</div>' : '') +
      (r.link || r.password ? '<div class="am-warn" style="margin:12px 0">' + (r.link ? 'Send it only in a private chat with the person, never in a group. Whoever opens the link first becomes this admin, and it works only once. It expires after a short time, so send it when they are ready.' : 'Share these only with the person, in a private chat. ' + (r.member ? 'This password is shown only now.' : 'They must choose a new password at first login. This password is shown only now.') + '') + '</div>' : '') + '</div>';
    foot.innerHTML = (text ? '<div class="am-row2" style="margin:0 0 8px"><button class="am-btn" id="rsCopy">Copy ' + (r.link ? 'link' : 'details') + '</button><button class="am-btn pri" id="rsShare">Share</button></div>' : '') + '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="rsDone" style="flex:1">Done</button></div>';
    $(foot, '#rsDone').onclick = () => closeSheet(m);
    const qb = $(list, '#amQr'); if (qb && r.link) { try { qb.innerHTML = qrSvg(r.link); } catch (e) { qb.remove(); } }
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
    let rqKind = 'email', rqEmail = '', rqPhone = '';
    async function draw() {
      const { data, error } = await sb.from('admin_requests').select('*').order('created_at', { ascending: false }).limit(30);
      const mine = error ? [] : (data || []);
      list.innerHTML = '<div class="am-pad"><label class="am-label" style="margin-top:0">Full name</label><input class="am-input" id="rqName" placeholder="Their name">' +
        '<label class="am-label">Email or mobile number</label><div id="rqIdBox">' + idHtml('rq', rqKind, rqEmail, rqPhone) + '</div>' +
        '<label class="am-label">Reason (optional)</label><input class="am-input" id="rqWhy" placeholder="e.g. Helps me manage Physics notes">' +
        '<p class="am-note">You can have up to 3 requests waiting. Requests expire after 7 days if nobody answers.</p></div>' +
        '<div class="am-label am-pad" style="margin:0">My requests</div>' + (mine.length ? '' : '<div class="am-empty" style="padding:18px">No requests yet.</div>');
      mine.forEach(r => {
        const el = document.createElement('div'); el.className = 'am-hist';
        el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.email)) + '</span> <span class="am-chip ' + (r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : r.status === 'pending' ? 'warn' : '') + '">' + esc(r.status) + '</span><small>' + fmt(r.created_at) + (r.decision_note ? ' · “' + esc(r.decision_note) + '”' : '') + '</small>' + (r.status === 'pending' ? '<div class="am-row2"><button class="am-btn" data-w>Withdraw</button></div>' : '');
        const w = $(el, '[data-w]'); if (w) w.onclick = async () => { const { error: e2 } = await sb.rpc('withdraw_admin_request', { p_id: r.id }); if (e2) info('Could not withdraw', rpcErr(e2)); draw(); };
        list.appendChild(el);
      });
      if (error && missing(error)) list.insertAdjacentHTML('afterbegin', '<div class="am-warn">' + NOT_INSTALLED + '</div>');
      const box = $(list, '#rqIdBox');
      if (box) box.onclick = ev => {
        const t = ev.target.closest('[data-id]'); if (!t) return;
        const ee = $(box, '#rqEmail'), pp = $(box, '#rqPhone'); if (ee) rqEmail = ee.value; if (pp) rqPhone = pp.value;
        rqKind = t.dataset.id; box.innerHTML = idHtml('rq', rqKind, rqEmail, rqPhone);
      };
    }
    $(foot, '#rqGo').onclick = async () => {
      const got = rdId(list, 'rq', rqKind); if (got.err) { info('Mobile number', got.err); return; }
      const n = $(list, '#rqName').value, e = got.id, w = $(list, '#rqWhy').value;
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
    const r = D.role; lastKind = r.kind;
    if (D.inviteError) { info('Invitation link', D.inviteError); D.inviteError = null; }
    if (D.inviteNote) { const n = D.inviteNote; D.inviteNote = null; try { D.ui.flashPill('You are already logged in as ' + shw(n.email), 3500); } catch (e) {} }
    if (D.inviteUsed) {
      const u = D.inviteUsed; D.inviteUsed = null;
      if (!u.loggedIn && u.email) { try { showConfirmDialog('Invitation already used', 'This invitation was already used. Log in with ' + shw(u.email) + ' and the password you chose.', 'Log in', () => { openAdminLogin(); if (window._fillLogin) window._fillLogin(u.email); }); } catch (e) {} }
      else info('Invitation already used', 'This invitation was already used.' + (u.loggedIn ? ' Someone is already logged in on this device.' : ' Log in with your email or mobile number and the password you chose.'));
    }
    if (D.inviteAsk) {
      const ask = D.inviteAsk; D.inviteAsk = null;
      try { showConfirmDialog('Open this invitation?', 'You are logged in here as ' + shw(ask.email) + '. Opening the invitation logs that account out on this device and signs in the invited person. Continue?', 'Continue', () => D.switchToInvite(ask.code)); } catch (e) {}
    }
    if (D.restoredFrom && r.kind === 'admin' && !r.must_change) { info('Access restored', 'Your admin access has been restored. Welcome back.'); D.restoredFrom = null; }
    if (r.kind === 'admin' && r.must_change) { if (!D.pwSkipped) passwordModal(); return; }
    if (r.kind === 'suspended') info('Account suspended', 'Your account is suspended. Please contact the Main Admin.');
    if (r.kind === 'revoked') info('No admin access', 'Your admin access has been removed. You can still read everything as a visitor.');
    if (r.news && r.news.length) {
      const lines = r.news.map(n => (n.status === 'approved' ? 'Approved: ' : n.status === 'rejected' ? '✗ Rejected: ' : '• ' + n.status + ': ') + n.name + (n.note ? ' (“' + n.note + '”)' : ''));
      info('Your requests', lines.join('\n'));
      sb.rpc('ack_requests').then(() => {}, () => {});
    }
    if (D.isMain && !r.legacy) { try { const { data } = await sb.rpc('my_role'); if (data && data.pending != null) { D.role.pending = data.pending; syncDrawer(); } } catch (e) { /* ignore */ } }
  }
  let lastKind = null;
  window.addEventListener('cloud-role', ev => {
    syncDrawer(); markForeign();
    const r = D.role, was = (ev && ev.detail && ev.detail.prev) || lastKind; lastKind = r.kind;
    if (r.kind === 'admin' && r.must_change) { if (!D.pwSkipped) passwordModal(); }
    else if (r.kind === 'admin' && (was === 'revoked' || was === 'suspended')) info('Access restored', 'Your admin access has been restored. Welcome back.');
    else if (r.kind === 'suspended') info('Account suspended', 'Your account has been suspended. Please contact the Main Admin.');
    else if (r.kind === 'revoked') info('Admin access removed', 'Your admin access has been removed. You can still read everything.');
    else if (r.kind === 'admin') D.ui.flashPill('Your permissions were updated', 3000);
  });

  // ── V2.9.27: alerts for new access requests (per device) ─────────────────
  const PUSH_KEY = 'BKXiMk6BzInyd563CsSPb7IE2juEqAaTReVbdkahEUQT9o-2bJ0C_-V9fhyiWb2jp4-02nTiSN0bYbYudKqOKt8';
  const pushOk = () => !!(navigator.serviceWorker && window.PushManager && window.Notification);
  const canPush = () => !!(D.email && D.role && !D.role.legacy && (D.isMain || (D.isAdmin && D.role.can_approve_users)));
  const b64u = k => { const p = '='.repeat((4 - k.length % 4) % 4), r = atob((k + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(r, c => c.charCodeAt(0)); };
  const pushSub = async () => { try { const reg = await navigator.serviceWorker.getRegistration(); return reg ? await reg.pushManager.getSubscription() : null; } catch (e) { return null; } };
  const pushLabel = () => { const u = navigator.userAgent || ''; return (/Android/i.test(u) ? 'Android' : /iPhone|iPad/i.test(u) ? 'iPhone/iPad' : /Windows/i.test(u) ? 'Windows' : /Mac/i.test(u) ? 'Mac' : 'Device') + ' ' + (/Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'browser'); };
  const pushSave = async sub => { const j = sub.toJSON(), k = j.keys || {}; const { error } = await sb.rpc('push_subscribe', { p_endpoint: j.endpoint, p_p256dh: k.p256dh, p_auth: k.auth, p_label: pushLabel() }); if (error) throw error; };
  // the row shows one short status line under its title; the panel (openPush) has the real button
  let pushState = 'off';
  const PUSH_TXT = { on: 'On for this device', off: 'Off', busy: 'Working…', blocked: 'Blocked in phone settings', na: 'Not available here' };
  const pushSet = v => { pushState = v; const st = document.getElementById('pushState'); if (st) { st.dataset.s = v; st.textContent = PUSH_TXT[v] || ''; } try { if (pushPanelRefresh) pushPanelRefresh(); } catch (e) {} };
  let pushPanelRefresh = null;
  async function pushSync() {
    const row = document.getElementById('pushBtn'); if (!row) return;
    const on = canPush(); row.style.display = on ? '' : 'none'; if (!on) return;
    if (pushBusy) return;
    if (!pushOk()) { pushSet('na'); return; }
    if (Notification.permission === 'denied') { pushSet('blocked'); return; }
    pushSet((await pushSub()) ? 'on' : 'off');
  }
  let pushBusy = false;
  const within = (pr, ms, msg) => Promise.race([pr, new Promise((_, rj) => setTimeout(() => rj(new Error(msg)), ms))]);
  async function togglePush() {
    if (pushBusy) return;
    if (!pushOk()) { info('Alerts not available', 'This browser cannot show alerts. On an iPhone, add Study Manager to the Home Screen first, then open it from there.'); return; }
    pushBusy = true;
    try {
      const cur = await pushSub();
      if (cur) {
        pushSet('busy');
        try { await within(sb.rpc('push_unsubscribe', { p_endpoint: cur.endpoint }), 6000, 'slow'); } catch (e) {}
        await cur.unsubscribe(); D.ui.flashPill('Request alerts are off on this device', 2500);
      } else {
        if (navigator.onLine === false) { info('No internet', NO_NET); return; }
        const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (perm !== 'granted') { info('Alerts are blocked', 'Allow notifications for Study Manager in your browser or phone settings, then try again.'); return; }
        pushSet('busy');
        const reg = await within(navigator.serviceWorker.ready, 8000, 'The app is still starting. Close it fully, open it again and retry.');
        const sub = await within(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(PUSH_KEY) }), 20000, 'Your phone did not answer in time. Check the internet and try again.');
        try { await within(pushSave(sub), 10000, 'The server did not answer in time.'); } catch (e) { try { await sub.unsubscribe(); } catch (e2) {} throw e; }
        // send one test alert so a problem shows up now, with its reason, instead of on the day a request arrives
        let res = null; try { const r = await within(sb.functions.invoke('send-push', { body: { test: true, endpoint: sub.endpoint } }), 15000, 'The alert server did not answer.'); res = r.data || null; if (r.error && !res) res = { ok: false, error: r.error.message }; } catch (e) { res = { ok: false, error: e.message }; }
        if (res && res.ok) D.ui.flashPill('Alerts are on. A test alert was sent', 3500);
        else info('Alerts are on, but the test failed', 'Reason: ' + ((res && res.error) || 'no answer from the alert server') + '\n\nCheck that the send-push function is deployed with Verify JWT turned OFF.');
      }
    } catch (e) {
      info('Could not change alerts', missing(e) ? 'The alert setup is not installed on the server yet. Run push-v1.sql in Supabase first.' : rpcErr(e));
    } finally { pushBusy = false; pushSync(); }
  }
  async function openPush() {
    if (!canPush()) return;
    await pushSync();
    const nm = sheet('cloudPushPanel', 'Request alerts');
    const list = $(nm, '.home-select-sheet-list'), foot = $(nm, '.home-select-sheet-footer'), label = $(nm, '.home-select-sheet-label');
    label.textContent = 'On this device';
    list.innerHTML = '<div class="am-empty" style="text-align:left;padding:4px 2px 12px">Get a notification on this device whenever someone asks for access.</div>' +
      '<div class="pg-card"><span>Status on this device</span><b id="pgStatus"></b></div><div class="pg-note" id="pgNote"></div>';
    foot.innerHTML = '<button class="home-select-sheet-export-btn" id="pgBtn"></button><div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="pgClose" style="flex:1">Close</button></div>';
    const btn = $(foot, '#pgBtn'), stEl = $(list, '#pgStatus'), note = $(list, '#pgNote');
    $(foot, '#pgClose').onclick = () => { pushPanelRefresh = null; closeSheet(nm); };
    const draw = () => {
      const v = pushState;
      stEl.textContent = v === 'on' ? 'On' : v === 'busy' ? 'Working…' : v === 'blocked' ? 'Blocked' : v === 'na' ? 'Not available' : 'Off';
      btn.disabled = v === 'busy' || v === 'na' || v === 'blocked';
      btn.textContent = v === 'on' ? 'Turn off' : v === 'busy' ? 'Please wait…' : 'Turn on';
      note.textContent = v === 'blocked' ? 'Notifications are blocked for this app. Allow them in your phone settings, then come back.' : v === 'na' ? 'This browser cannot show alerts. On an iPhone, add Study Manager to the Home Screen and open it from there.' : '';
    };
    pushPanelRefresh = draw; draw();
    btn.onclick = async () => { if (btn.disabled) return; await togglePush(); draw(); };
    const obs = new MutationObserver(() => { if (!nm.classList.contains('show')) { pushPanelRefresh = null; obs.disconnect(); } });
    obs.observe(nm, { attributes: true, attributeFilter: ['class'] });
    openSheet(nm);
  }
  // a different person (or nobody) is now logged in here: stop sending this device their alerts
  async function pushGuard() {
    if (!pushOk()) return; const sub = await pushSub(); if (!sub) return;
    if (!canPush()) { try { sb.rpc('push_unsubscribe', { p_endpoint: sub.endpoint }).then(() => {}, () => {}); } catch (e) {} try { await sub.unsubscribe(); } catch (e) {} }
    else { try { await pushSave(sub); } catch (e) {} }
  }
  const openRequestsFromAlert = () => { if (canPush()) { try { closeDrawer(); } catch (e) {} openManage('requests'); } };
  window.addEventListener('cloud-role', () => { setTimeout(() => { pushSync(); pushGuard(); }, 300); });
  try { if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'sm-open-requests') openRequestsFromAlert(); }); } catch (e) {}
  try {
    if (/[?&]sm=requests\b/.test(location.search)) {
      const go = () => { if (canPush()) { openRequestsFromAlert(); try { history.replaceState(history.state, '', location.pathname + location.hash); } catch (e) {} } else return false; return true; };
      let tries = 0; const t = setInterval(() => { if (go() || ++tries > 40) clearInterval(t); }, 500);
    }
  } catch (e) {}
  window.AdminUI = { togglePush, openPush, openManage, openTrash: () => openManage('trash', true), openRequests, openNotifications, syncDrawer, passwordModal };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterLogin); else afterLogin();
})();
