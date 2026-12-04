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
    .am-qr{background:#fff;padding:14px;border-radius:14px;width:190px;height:190px;margin:14px auto 8px;box-sizing:content-box}.am-qr svg{width:100%;height:100%;display:block}
    .am-box{background:#121212;border:1px solid #333;border-radius:10px;padding:12px;word-break:break-all;font-size:.82rem;color:#ddd;margin:8px 0;-webkit-user-select:text;user-select:text}
    .am-row2{display:flex;gap:8px;margin-top:8px}.am-row2>*{flex:1}.am-row2>.am-pre{flex:0 0 auto;display:flex;align-items:center;padding:0 12px;background:#121212;border:1px solid #333;border-radius:10px;color:#aaa;font-weight:600}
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
    .am-chipn.on{background:var(--accent,#4fc3f7);border-color:var(--accent,#4fc3f7);color:#000}.am-chipn.on small{color:rgba(0,0,0,.65)}
    .am-chipn.wide{grid-column:1/-1;flex-direction:row;height:56px;font-size:1rem;gap:10px}
    /* the four tools of the Main Admin (drag, edit, delete, lock) stay inside the tile: two rows of two on a phone */
    @media (max-width:700px){.subject-actions.am-4{max-width:94px;flex-wrap:wrap;justify-content:flex-end}}
    /* lock */
    .action-icon.am-lock{display:none}html:not(.not-main) .action-icon.am-lock{display:flex}
    .action-icon.am-lock.on{background:rgba(255,255,255,.9)!important;color:#111!important}
    .subject-card.is-locked::before{content:"";position:absolute;top:8px;left:8px;width:26px;height:26px;border-radius:50%;z-index:3;background:rgba(0,0,0,.62) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='5' y='11' width='14' height='9' rx='2'/%3E%3Cpath d='M8 11V8a4 4 0 0 1 8 0v3'/%3E%3C/svg%3E") center/15px no-repeat;pointer-events:none}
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

  // QR code maker (qrcode-generator 1.4.4, MIT licence, Kazuhiko Arase), kept inside this file so it works with no extra download
  const qrcode = (function () { var module = undefined, exports = undefined, define = undefined; var qrcode=function(){var t=function(t,r){var e=t,n=g[r],o=null,i=0,a=null,u=[],f={},c=function(t,r){o=function(t){for(var r=new Array(t),e=0;e<t;e+=1){r[e]=new Array(t);for(var n=0;n<t;n+=1)r[e][n]=null}return r}(i=4*e+17),l(0,0),l(i-7,0),l(0,i-7),s(),h(),d(t,r),e>=7&&v(t),null==a&&(a=p(e,n,u)),w(a,r)},l=function(t,r){for(var e=-1;e<=7;e+=1)if(!(t+e<=-1||i<=t+e))for(var n=-1;n<=7;n+=1)r+n<=-1||i<=r+n||(o[t+e][r+n]=0<=e&&e<=6&&(0==n||6==n)||0<=n&&n<=6&&(0==e||6==e)||2<=e&&e<=4&&2<=n&&n<=4)},h=function(){for(var t=8;t<i-8;t+=1)null==o[t][6]&&(o[t][6]=t%2==0);for(var r=8;r<i-8;r+=1)null==o[6][r]&&(o[6][r]=r%2==0)},s=function(){for(var t=B.getPatternPosition(e),r=0;r<t.length;r+=1)for(var n=0;n<t.length;n+=1){var i=t[r],a=t[n];if(null==o[i][a])for(var u=-2;u<=2;u+=1)for(var f=-2;f<=2;f+=1)o[i+u][a+f]=-2==u||2==u||-2==f||2==f||0==u&&0==f}},v=function(t){for(var r=B.getBCHTypeNumber(e),n=0;n<18;n+=1){var a=!t&&1==(r>>n&1);o[Math.floor(n/3)][n%3+i-8-3]=a}for(n=0;n<18;n+=1){a=!t&&1==(r>>n&1);o[n%3+i-8-3][Math.floor(n/3)]=a}},d=function(t,r){for(var e=n<<3|r,a=B.getBCHTypeInfo(e),u=0;u<15;u+=1){var f=!t&&1==(a>>u&1);u<6?o[u][8]=f:u<8?o[u+1][8]=f:o[i-15+u][8]=f}for(u=0;u<15;u+=1){f=!t&&1==(a>>u&1);u<8?o[8][i-u-1]=f:u<9?o[8][15-u-1+1]=f:o[8][15-u-1]=f}o[i-8][8]=!t},w=function(t,r){for(var e=-1,n=i-1,a=7,u=0,f=B.getMaskFunction(r),c=i-1;c>0;c-=2)for(6==c&&(c-=1);;){for(var g=0;g<2;g+=1)if(null==o[n][c-g]){var l=!1;u<t.length&&(l=1==(t[u]>>>a&1)),f(n,c-g)&&(l=!l),o[n][c-g]=l,-1==(a-=1)&&(u+=1,a=7)}if((n+=e)<0||i<=n){n-=e,e=-e;break}}},p=function(t,r,e){for(var n=A.getRSBlocks(t,r),o=b(),i=0;i<e.length;i+=1){var a=e[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var u=0;for(i=0;i<n.length;i+=1)u+=n[i].dataCount;if(o.getLengthInBits()>8*u)throw"code length overflow. ("+o.getLengthInBits()+">"+8*u+")";for(o.getLengthInBits()+4<=8*u&&o.put(0,4);o.getLengthInBits()%8!=0;)o.putBit(!1);for(;!(o.getLengthInBits()>=8*u||(o.put(236,8),o.getLengthInBits()>=8*u));)o.put(17,8);return function(t,r){for(var e=0,n=0,o=0,i=new Array(r.length),a=new Array(r.length),u=0;u<r.length;u+=1){var f=r[u].dataCount,c=r[u].totalCount-f;n=Math.max(n,f),o=Math.max(o,c),i[u]=new Array(f);for(var g=0;g<i[u].length;g+=1)i[u][g]=255&t.getBuffer()[g+e];e+=f;var l=B.getErrorCorrectPolynomial(c),h=k(i[u],l.getLength()-1).mod(l);for(a[u]=new Array(l.getLength()-1),g=0;g<a[u].length;g+=1){var s=g+h.getLength()-a[u].length;a[u][g]=s>=0?h.getAt(s):0}}var v=0;for(g=0;g<r.length;g+=1)v+=r[g].totalCount;var d=new Array(v),w=0;for(g=0;g<n;g+=1)for(u=0;u<r.length;u+=1)g<i[u].length&&(d[w]=i[u][g],w+=1);for(g=0;g<o;g+=1)for(u=0;u<r.length;u+=1)g<a[u].length&&(d[w]=a[u][g],w+=1);return d}(o,n)};f.addData=function(t,r){var e=null;switch(r=r||"Byte"){case"Numeric":e=M(t);break;case"Alphanumeric":e=x(t);break;case"Byte":e=m(t);break;case"Kanji":e=L(t);break;default:throw"mode:"+r}u.push(e),a=null},f.isDark=function(t,r){if(t<0||i<=t||r<0||i<=r)throw t+","+r;return o[t][r]},f.getModuleCount=function(){return i},f.make=function(){if(e<1){for(var t=1;t<40;t++){for(var r=A.getRSBlocks(t,n),o=b(),i=0;i<u.length;i++){var a=u[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var g=0;for(i=0;i<r.length;i++)g+=r[i].dataCount;if(o.getLengthInBits()<=8*g)break}e=t}c(!1,function(){for(var t=0,r=0,e=0;e<8;e+=1){c(!0,e);var n=B.getLostPoint(f);(0==e||t>n)&&(t=n,r=e)}return r}())},f.createTableTag=function(t,r){t=t||2;var e="";e+='<table style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: "+(r=void 0===r?4*t:r)+"px;",e+='">',e+="<tbody>";for(var n=0;n<f.getModuleCount();n+=1){e+="<tr>";for(var o=0;o<f.getModuleCount();o+=1)e+='<td style="',e+=" border-width: 0px; border-style: none;",e+=" border-collapse: collapse;",e+=" padding: 0px; margin: 0px;",e+=" width: "+t+"px;",e+=" height: "+t+"px;",e+=" background-color: ",e+=f.isDark(n,o)?"#000000":"#ffffff",e+=";",e+='"/>';e+="</tr>"}return e+="</tbody>",e+="</table>"},f.createSvgTag=function(t,r,e,n){var o={};"object"==typeof arguments[0]&&(t=(o=arguments[0]).cellSize,r=o.margin,e=o.alt,n=o.title),t=t||2,r=void 0===r?4*t:r,(e="string"==typeof e?{text:e}:e||{}).text=e.text||null,e.id=e.text?e.id||"qrcode-description":null,(n="string"==typeof n?{text:n}:n||{}).text=n.text||null,n.id=n.text?n.id||"qrcode-title":null;var i,a,u,c,g=f.getModuleCount()*t+2*r,l="";for(c="l"+t+",0 0,"+t+" -"+t+",0 0,-"+t+"z ",l+='<svg version="1.1" xmlns="http://www.w3.org/2000/svg"',l+=o.scalable?"":' width="'+g+'px" height="'+g+'px"',l+=' viewBox="0 0 '+g+" "+g+'" ',l+=' preserveAspectRatio="xMinYMin meet"',l+=n.text||e.text?' role="img" aria-labelledby="'+y([n.id,e.id].join(" ").trim())+'"':"",l+=">",l+=n.text?'<title id="'+y(n.id)+'">'+y(n.text)+"</title>":"",l+=e.text?'<description id="'+y(e.id)+'">'+y(e.text)+"</description>":"",l+='<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>',l+='<path d="',a=0;a<f.getModuleCount();a+=1)for(u=a*t+r,i=0;i<f.getModuleCount();i+=1)f.isDark(a,i)&&(l+="M"+(i*t+r)+","+u+c);return l+='" stroke="transparent" fill="black"/>',l+="</svg>"},f.createDataURL=function(t,r){t=t||2,r=void 0===r?4*t:r;var e=f.getModuleCount()*t+2*r,n=r,o=e-r;return I(e,e,function(r,e){if(n<=r&&r<o&&n<=e&&e<o){var i=Math.floor((r-n)/t),a=Math.floor((e-n)/t);return f.isDark(a,i)?0:1}return 1})},f.createImgTag=function(t,r,e){t=t||2,r=void 0===r?4*t:r;var n=f.getModuleCount()*t+2*r,o="";return o+="<img",o+=' src="',o+=f.createDataURL(t,r),o+='"',o+=' width="',o+=n,o+='"',o+=' height="',o+=n,o+='"',e&&(o+=' alt="',o+=y(e),o+='"'),o+="/>"};var y=function(t){for(var r="",e=0;e<t.length;e+=1){var n=t.charAt(e);switch(n){case"<":r+="&lt;";break;case">":r+="&gt;";break;case"&":r+="&amp;";break;case'"':r+="&quot;";break;default:r+=n}}return r};return f.createASCII=function(t,r){if((t=t||1)<2)return function(t){t=void 0===t?2:t;var r,e,n,o,i,a=1*f.getModuleCount()+2*t,u=t,c=a-t,g={"██":"█","█ ":"▀"," █":"▄","  ":" "},l={"██":"▀","█ ":"▀"," █":" ","  ":" "},h="";for(r=0;r<a;r+=2){for(n=Math.floor((r-u)/1),o=Math.floor((r+1-u)/1),e=0;e<a;e+=1)i="█",u<=e&&e<c&&u<=r&&r<c&&f.isDark(n,Math.floor((e-u)/1))&&(i=" "),u<=e&&e<c&&u<=r+1&&r+1<c&&f.isDark(o,Math.floor((e-u)/1))?i+=" ":i+="█",h+=t<1&&r+1>=c?l[i]:g[i];h+="\n"}return a%2&&t>0?h.substring(0,h.length-a-1)+Array(a+1).join("▀"):h.substring(0,h.length-1)}(r);t-=1,r=void 0===r?2*t:r;var e,n,o,i,a=f.getModuleCount()*t+2*r,u=r,c=a-r,g=Array(t+1).join("██"),l=Array(t+1).join("  "),h="",s="";for(e=0;e<a;e+=1){for(o=Math.floor((e-u)/t),s="",n=0;n<a;n+=1)i=1,u<=n&&n<c&&u<=e&&e<c&&f.isDark(o,Math.floor((n-u)/t))&&(i=0),s+=i?g:l;for(o=0;o<t;o+=1)h+=s+"\n"}return h.substring(0,h.length-1)},f.renderTo2dContext=function(t,r){r=r||2;for(var e=f.getModuleCount(),n=0;n<e;n++)for(var o=0;o<e;o++)t.fillStyle=f.isDark(n,o)?"black":"white",t.fillRect(n*r,o*r,r,r)},f};t.stringToBytes=(t.stringToBytesFuncs={default:function(t){for(var r=[],e=0;e<t.length;e+=1){var n=t.charCodeAt(e);r.push(255&n)}return r}}).default,t.createStringToBytes=function(t,r){var e=function(){for(var e=S(t),n=function(){var t=e.read();if(-1==t)throw"eof";return t},o=0,i={};;){var a=e.read();if(-1==a)break;var u=n(),f=n()<<8|n();i[String.fromCharCode(a<<8|u)]=f,o+=1}if(o!=r)throw o+" != "+r;return i}(),n="?".charCodeAt(0);return function(t){for(var r=[],o=0;o<t.length;o+=1){var i=t.charCodeAt(o);if(i<128)r.push(i);else{var a=e[t.charAt(o)];"number"==typeof a?(255&a)==a?r.push(a):(r.push(a>>>8),r.push(255&a)):r.push(n)}}return r}};var r,e,n,o,i,a=1,u=2,f=4,c=8,g={L:1,M:0,Q:3,H:2},l=0,h=1,s=2,v=3,d=4,w=5,p=6,y=7,B=(r=[[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90],[6,28,50,72,94],[6,26,50,74,98],[6,30,54,78,102],[6,28,54,80,106],[6,32,58,84,110],[6,30,58,86,114],[6,34,62,90,118],[6,26,50,74,98,122],[6,30,54,78,102,126],[6,26,52,78,104,130],[6,30,56,82,108,134],[6,34,60,86,112,138],[6,30,58,86,114,142],[6,34,62,90,118,146],[6,30,54,78,102,126,150],[6,24,50,76,102,128,154],[6,28,54,80,106,132,158],[6,32,58,84,110,136,162],[6,26,54,82,110,138,166],[6,30,58,86,114,142,170]],e=1335,n=7973,i=function(t){for(var r=0;0!=t;)r+=1,t>>>=1;return r},(o={}).getBCHTypeInfo=function(t){for(var r=t<<10;i(r)-i(e)>=0;)r^=e<<i(r)-i(e);return 21522^(t<<10|r)},o.getBCHTypeNumber=function(t){for(var r=t<<12;i(r)-i(n)>=0;)r^=n<<i(r)-i(n);return t<<12|r},o.getPatternPosition=function(t){return r[t-1]},o.getMaskFunction=function(t){switch(t){case l:return function(t,r){return(t+r)%2==0};case h:return function(t,r){return t%2==0};case s:return function(t,r){return r%3==0};case v:return function(t,r){return(t+r)%3==0};case d:return function(t,r){return(Math.floor(t/2)+Math.floor(r/3))%2==0};case w:return function(t,r){return t*r%2+t*r%3==0};case p:return function(t,r){return(t*r%2+t*r%3)%2==0};case y:return function(t,r){return(t*r%3+(t+r)%2)%2==0};default:throw"bad maskPattern:"+t}},o.getErrorCorrectPolynomial=function(t){for(var r=k([1],0),e=0;e<t;e+=1)r=r.multiply(k([1,C.gexp(e)],0));return r},o.getLengthInBits=function(t,r){if(1<=r&&r<10)switch(t){case a:return 10;case u:return 9;case f:case c:return 8;default:throw"mode:"+t}else if(r<27)switch(t){case a:return 12;case u:return 11;case f:return 16;case c:return 10;default:throw"mode:"+t}else{if(!(r<41))throw"type:"+r;switch(t){case a:return 14;case u:return 13;case f:return 16;case c:return 12;default:throw"mode:"+t}}},o.getLostPoint=function(t){for(var r=t.getModuleCount(),e=0,n=0;n<r;n+=1)for(var o=0;o<r;o+=1){for(var i=0,a=t.isDark(n,o),u=-1;u<=1;u+=1)if(!(n+u<0||r<=n+u))for(var f=-1;f<=1;f+=1)o+f<0||r<=o+f||0==u&&0==f||a==t.isDark(n+u,o+f)&&(i+=1);i>5&&(e+=3+i-5)}for(n=0;n<r-1;n+=1)for(o=0;o<r-1;o+=1){var c=0;t.isDark(n,o)&&(c+=1),t.isDark(n+1,o)&&(c+=1),t.isDark(n,o+1)&&(c+=1),t.isDark(n+1,o+1)&&(c+=1),0!=c&&4!=c||(e+=3)}for(n=0;n<r;n+=1)for(o=0;o<r-6;o+=1)t.isDark(n,o)&&!t.isDark(n,o+1)&&t.isDark(n,o+2)&&t.isDark(n,o+3)&&t.isDark(n,o+4)&&!t.isDark(n,o+5)&&t.isDark(n,o+6)&&(e+=40);for(o=0;o<r;o+=1)for(n=0;n<r-6;n+=1)t.isDark(n,o)&&!t.isDark(n+1,o)&&t.isDark(n+2,o)&&t.isDark(n+3,o)&&t.isDark(n+4,o)&&!t.isDark(n+5,o)&&t.isDark(n+6,o)&&(e+=40);var g=0;for(o=0;o<r;o+=1)for(n=0;n<r;n+=1)t.isDark(n,o)&&(g+=1);return e+=Math.abs(100*g/r/r-50)/5*10},o),C=function(){for(var t=new Array(256),r=new Array(256),e=0;e<8;e+=1)t[e]=1<<e;for(e=8;e<256;e+=1)t[e]=t[e-4]^t[e-5]^t[e-6]^t[e-8];for(e=0;e<255;e+=1)r[t[e]]=e;var n={glog:function(t){if(t<1)throw"glog("+t+")";return r[t]},gexp:function(r){for(;r<0;)r+=255;for(;r>=256;)r-=255;return t[r]}};return n}();function k(t,r){if(void 0===t.length)throw t.length+"/"+r;var e=function(){for(var e=0;e<t.length&&0==t[e];)e+=1;for(var n=new Array(t.length-e+r),o=0;o<t.length-e;o+=1)n[o]=t[o+e];return n}(),n={getAt:function(t){return e[t]},getLength:function(){return e.length},multiply:function(t){for(var r=new Array(n.getLength()+t.getLength()-1),e=0;e<n.getLength();e+=1)for(var o=0;o<t.getLength();o+=1)r[e+o]^=C.gexp(C.glog(n.getAt(e))+C.glog(t.getAt(o)));return k(r,0)},mod:function(t){if(n.getLength()-t.getLength()<0)return n;for(var r=C.glog(n.getAt(0))-C.glog(t.getAt(0)),e=new Array(n.getLength()),o=0;o<n.getLength();o+=1)e[o]=n.getAt(o);for(o=0;o<t.getLength();o+=1)e[o]^=C.gexp(C.glog(t.getAt(o))+r);return k(e,0).mod(t)}};return n}var A=function(){var t=[[1,26,19],[1,26,16],[1,26,13],[1,26,9],[1,44,34],[1,44,28],[1,44,22],[1,44,16],[1,70,55],[1,70,44],[2,35,17],[2,35,13],[1,100,80],[2,50,32],[2,50,24],[4,25,9],[1,134,108],[2,67,43],[2,33,15,2,34,16],[2,33,11,2,34,12],[2,86,68],[4,43,27],[4,43,19],[4,43,15],[2,98,78],[4,49,31],[2,32,14,4,33,15],[4,39,13,1,40,14],[2,121,97],[2,60,38,2,61,39],[4,40,18,2,41,19],[4,40,14,2,41,15],[2,146,116],[3,58,36,2,59,37],[4,36,16,4,37,17],[4,36,12,4,37,13],[2,86,68,2,87,69],[4,69,43,1,70,44],[6,43,19,2,44,20],[6,43,15,2,44,16],[4,101,81],[1,80,50,4,81,51],[4,50,22,4,51,23],[3,36,12,8,37,13],[2,116,92,2,117,93],[6,58,36,2,59,37],[4,46,20,6,47,21],[7,42,14,4,43,15],[4,133,107],[8,59,37,1,60,38],[8,44,20,4,45,21],[12,33,11,4,34,12],[3,145,115,1,146,116],[4,64,40,5,65,41],[11,36,16,5,37,17],[11,36,12,5,37,13],[5,109,87,1,110,88],[5,65,41,5,66,42],[5,54,24,7,55,25],[11,36,12,7,37,13],[5,122,98,1,123,99],[7,73,45,3,74,46],[15,43,19,2,44,20],[3,45,15,13,46,16],[1,135,107,5,136,108],[10,74,46,1,75,47],[1,50,22,15,51,23],[2,42,14,17,43,15],[5,150,120,1,151,121],[9,69,43,4,70,44],[17,50,22,1,51,23],[2,42,14,19,43,15],[3,141,113,4,142,114],[3,70,44,11,71,45],[17,47,21,4,48,22],[9,39,13,16,40,14],[3,135,107,5,136,108],[3,67,41,13,68,42],[15,54,24,5,55,25],[15,43,15,10,44,16],[4,144,116,4,145,117],[17,68,42],[17,50,22,6,51,23],[19,46,16,6,47,17],[2,139,111,7,140,112],[17,74,46],[7,54,24,16,55,25],[34,37,13],[4,151,121,5,152,122],[4,75,47,14,76,48],[11,54,24,14,55,25],[16,45,15,14,46,16],[6,147,117,4,148,118],[6,73,45,14,74,46],[11,54,24,16,55,25],[30,46,16,2,47,17],[8,132,106,4,133,107],[8,75,47,13,76,48],[7,54,24,22,55,25],[22,45,15,13,46,16],[10,142,114,2,143,115],[19,74,46,4,75,47],[28,50,22,6,51,23],[33,46,16,4,47,17],[8,152,122,4,153,123],[22,73,45,3,74,46],[8,53,23,26,54,24],[12,45,15,28,46,16],[3,147,117,10,148,118],[3,73,45,23,74,46],[4,54,24,31,55,25],[11,45,15,31,46,16],[7,146,116,7,147,117],[21,73,45,7,74,46],[1,53,23,37,54,24],[19,45,15,26,46,16],[5,145,115,10,146,116],[19,75,47,10,76,48],[15,54,24,25,55,25],[23,45,15,25,46,16],[13,145,115,3,146,116],[2,74,46,29,75,47],[42,54,24,1,55,25],[23,45,15,28,46,16],[17,145,115],[10,74,46,23,75,47],[10,54,24,35,55,25],[19,45,15,35,46,16],[17,145,115,1,146,116],[14,74,46,21,75,47],[29,54,24,19,55,25],[11,45,15,46,46,16],[13,145,115,6,146,116],[14,74,46,23,75,47],[44,54,24,7,55,25],[59,46,16,1,47,17],[12,151,121,7,152,122],[12,75,47,26,76,48],[39,54,24,14,55,25],[22,45,15,41,46,16],[6,151,121,14,152,122],[6,75,47,34,76,48],[46,54,24,10,55,25],[2,45,15,64,46,16],[17,152,122,4,153,123],[29,74,46,14,75,47],[49,54,24,10,55,25],[24,45,15,46,46,16],[4,152,122,18,153,123],[13,74,46,32,75,47],[48,54,24,14,55,25],[42,45,15,32,46,16],[20,147,117,4,148,118],[40,75,47,7,76,48],[43,54,24,22,55,25],[10,45,15,67,46,16],[19,148,118,6,149,119],[18,75,47,31,76,48],[34,54,24,34,55,25],[20,45,15,61,46,16]],r=function(t,r){var e={};return e.totalCount=t,e.dataCount=r,e},e={};return e.getRSBlocks=function(e,n){var o=function(r,e){switch(e){case g.L:return t[4*(r-1)+0];case g.M:return t[4*(r-1)+1];case g.Q:return t[4*(r-1)+2];case g.H:return t[4*(r-1)+3];default:return}}(e,n);if(void 0===o)throw"bad rs block @ typeNumber:"+e+"/errorCorrectionLevel:"+n;for(var i=o.length/3,a=[],u=0;u<i;u+=1)for(var f=o[3*u+0],c=o[3*u+1],l=o[3*u+2],h=0;h<f;h+=1)a.push(r(c,l));return a},e}(),b=function(){var t=[],r=0,e={getBuffer:function(){return t},getAt:function(r){var e=Math.floor(r/8);return 1==(t[e]>>>7-r%8&1)},put:function(t,r){for(var n=0;n<r;n+=1)e.putBit(1==(t>>>r-n-1&1))},getLengthInBits:function(){return r},putBit:function(e){var n=Math.floor(r/8);t.length<=n&&t.push(0),e&&(t[n]|=128>>>r%8),r+=1}};return e},M=function(t){var r=a,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+2<r.length;)t.put(o(r.substring(n,n+3)),10),n+=3;n<r.length&&(r.length-n==1?t.put(o(r.substring(n,n+1)),4):r.length-n==2&&t.put(o(r.substring(n,n+2)),7))}},o=function(t){for(var r=0,e=0;e<t.length;e+=1)r=10*r+i(t.charAt(e));return r},i=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);throw"illegal char :"+t};return n},x=function(t){var r=u,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+1<r.length;)t.put(45*o(r.charAt(n))+o(r.charAt(n+1)),11),n+=2;n<r.length&&t.put(o(r.charAt(n)),6)}},o=function(t){if("0"<=t&&t<="9")return t.charCodeAt(0)-"0".charCodeAt(0);if("A"<=t&&t<="Z")return t.charCodeAt(0)-"A".charCodeAt(0)+10;switch(t){case" ":return 36;case"$":return 37;case"%":return 38;case"*":return 39;case"+":return 40;case"-":return 41;case".":return 42;case"/":return 43;case":":return 44;default:throw"illegal char :"+t}};return n},m=function(r){var e=f,n=t.stringToBytes(r),o={getMode:function(){return e},getLength:function(t){return n.length},write:function(t){for(var r=0;r<n.length;r+=1)t.put(n[r],8)}};return o},L=function(r){var e=c,n=t.stringToBytesFuncs.SJIS;if(!n)throw"sjis not supported.";!function(){var t=n("友");if(2!=t.length||38726!=(t[0]<<8|t[1]))throw"sjis not supported."}();var o=n(r),i={getMode:function(){return e},getLength:function(t){return~~(o.length/2)},write:function(t){for(var r=o,e=0;e+1<r.length;){var n=(255&r[e])<<8|255&r[e+1];if(33088<=n&&n<=40956)n-=33088;else{if(!(57408<=n&&n<=60351))throw"illegal char at "+(e+1)+"/"+n;n-=49472}n=192*(n>>>8&255)+(255&n),t.put(n,13),e+=2}if(e<r.length)throw"illegal char at "+(e+1)}};return i},D=function(){var t=[],r={writeByte:function(r){t.push(255&r)},writeShort:function(t){r.writeByte(t),r.writeByte(t>>>8)},writeBytes:function(t,e,n){e=e||0,n=n||t.length;for(var o=0;o<n;o+=1)r.writeByte(t[o+e])},writeString:function(t){for(var e=0;e<t.length;e+=1)r.writeByte(t.charCodeAt(e))},toByteArray:function(){return t},toString:function(){var r="";r+="[";for(var e=0;e<t.length;e+=1)e>0&&(r+=","),r+=t[e];return r+="]"}};return r},S=function(t){var r=t,e=0,n=0,o=0,i={read:function(){for(;o<8;){if(e>=r.length){if(0==o)return-1;throw"unexpected end of file./"+o}var t=r.charAt(e);if(e+=1,"="==t)return o=0,-1;t.match(/^\s$/)||(n=n<<6|a(t.charCodeAt(0)),o+=6)}var i=n>>>o-8&255;return o-=8,i}},a=function(t){if(65<=t&&t<=90)return t-65;if(97<=t&&t<=122)return t-97+26;if(48<=t&&t<=57)return t-48+52;if(43==t)return 62;if(47==t)return 63;throw"c:"+t};return i},I=function(t,r,e){for(var n=function(t,r){var e=t,n=r,o=new Array(t*r),i={setPixel:function(t,r,n){o[r*e+t]=n},write:function(t){t.writeString("GIF87a"),t.writeShort(e),t.writeShort(n),t.writeByte(128),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(255),t.writeByte(255),t.writeByte(255),t.writeString(","),t.writeShort(0),t.writeShort(0),t.writeShort(e),t.writeShort(n),t.writeByte(0);var r=a(2);t.writeByte(2);for(var o=0;r.length-o>255;)t.writeByte(255),t.writeBytes(r,o,255),o+=255;t.writeByte(r.length-o),t.writeBytes(r,o,r.length-o),t.writeByte(0),t.writeString(";")}},a=function(t){for(var r=1<<t,e=1+(1<<t),n=t+1,i=u(),a=0;a<r;a+=1)i.add(String.fromCharCode(a));i.add(String.fromCharCode(r)),i.add(String.fromCharCode(e));var f,c,g,l=D(),h=(f=l,c=0,g=0,{write:function(t,r){if(t>>>r!=0)throw"length over";for(;c+r>=8;)f.writeByte(255&(t<<c|g)),r-=8-c,t>>>=8-c,g=0,c=0;g|=t<<c,c+=r},flush:function(){c>0&&f.writeByte(g)}});h.write(r,n);var s=0,v=String.fromCharCode(o[s]);for(s+=1;s<o.length;){var d=String.fromCharCode(o[s]);s+=1,i.contains(v+d)?v+=d:(h.write(i.indexOf(v),n),i.size()<4095&&(i.size()==1<<n&&(n+=1),i.add(v+d)),v=d)}return h.write(i.indexOf(v),n),h.write(e,n),h.flush(),l.toByteArray()},u=function(){var t={},r=0,e={add:function(n){if(e.contains(n))throw"dup key:"+n;t[n]=r,r+=1},size:function(){return r},indexOf:function(r){return t[r]},contains:function(r){return void 0!==t[r]}};return e};return i}(t,r),o=0;o<r;o+=1)for(var i=0;i<t;i+=1)n.setPixel(i,o,e(i,o));var a=D();n.write(a);for(var u=function(){var t=0,r=0,e=0,n="",o={},i=function(t){n+=String.fromCharCode(a(63&t))},a=function(t){if(t<0);else{if(t<26)return 65+t;if(t<52)return t-26+97;if(t<62)return t-52+48;if(62==t)return 43;if(63==t)return 47}throw"n:"+t};return o.writeByte=function(n){for(t=t<<8|255&n,r+=8,e+=1;r>=6;)i(t>>>r-6),r-=6},o.flush=function(){if(r>0&&(i(t<<6-r),t=0,r=0),e%3!=0)for(var o=3-e%3,a=0;a<o;a+=1)n+="="},o.toString=function(){return n},o}(),f=a.toByteArray(),c=0;c<f.length;c+=1)u.writeByte(f[c]);return u.flush(),"data:image/gif;base64,"+u};return t}();qrcode.stringToBytesFuncs["UTF-8"]=function(t){return function(t){for(var r=[],e=0;e<t.length;e++){var n=t.charCodeAt(e);n<128?r.push(n):n<2048?r.push(192|n>>6,128|63&n):n<55296||n>=57344?r.push(224|n>>12,128|n>>6&63,128|63&n):(e++,n=65536+((1023&n)<<10|1023&t.charCodeAt(e)),r.push(240|n>>18,128|n>>12&63,128|n>>6&63,128|63&n))}return r}(t)},function(t){"function"==typeof define&&define.amd?define([],t):"object"==typeof exports&&(module.exports=t())}(function(){return qrcode}); return qrcode; })();
  const qrSvg = text => { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); };

  // ── forced password change (new admins, or after a reset) ─────────────
  function passwordModal() {
    if (document.getElementById('amPwModal')) return;
    const m = document.createElement('div'); m.className = 'modal show'; m.id = 'amPwModal'; m.style.zIndex = 10700;
    m.innerHTML = '<div class="modal-content"><div class="modal-header"><h2 class="modal-title">Choose your password</h2></div>' +
      '<p class="am-note" style="margin:0 0 6px">Welcome' + (D.role.name ? ', ' + esc(D.role.name) : '') + '. Choose a password of your own before you start. At least 8 characters.</p>' +
      '<label class="am-label">New password</label><input class="am-input" type="password" id="amPw1" autocomplete="new-password">' +
      '<label class="am-label">Repeat password</label><input class="am-input" type="password" id="amPw2" autocomplete="new-password">' +
      '<div id="amPwErr" style="color:#ef5350;font-size:.85rem;margin-top:10px;display:none"></div>' +
      '<button class="am-btn pri" id="amPwGo" style="width:100%;margin-top:16px;min-height:46px">Save password</button>' +
      '<button class="am-btn" id="amPwOther" style="width:100%;margin-top:10px;min-height:42px">Not you? Log in with a different account</button></div>';
    document.body.appendChild(m);
    $(m, '#amPwOther').onclick = () => D.logout();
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
        m.remove();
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
      c.classList.toggle('is-locked', lk);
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
      if (q && q.made >= q.max) { info('Subject limit reached', 'You can have ' + q.max + ' subject' + (q.max === 1 ? '' : 's') + ' at a time and you have made ' + q.made + '. Ask the Main Admin to raise the limit.'); return; }
      return orig.apply(this, arguments);
    };
    window.openAddSubjectModal._am = true;
  }
  guardAddSubject(); window.addEventListener('load', guardAddSubject);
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
  const state = { tab: 'admins', admins: [], reqs: [], hist: [], trash: [], err: '' };
  async function loadTab(tab) {
    state.err = '';
    const q = (t, o) => o(sb.from(t).select('*')).then(r => { if (r.error) throw r.error; return r.data || []; });
    try {
      if (tab === 'admins') state.admins = await q('admins', x => x.order('created_at', { ascending: true }));
      if (tab === 'requests') { await sb.rpc('my_role'); state.reqs = await q('admin_requests', x => x.order('created_at', { ascending: false }).limit(60)); }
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
    material_added: 'added material', material_renamed: 'renamed material', material_replaced: 'replaced the file of', material_deleted: 'deleted material', subject_added: 'added subject', subject_renamed: 'renamed subject', subject_locked: 'locked subject', subject_unlocked: 'unlocked subject', subject_deleted: 'deleted subject',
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
      label.textContent = ({ admins: 'Everyone who can manage the material', requests: 'Requests from other admins', history: 'A private record of what happens', trash: 'Deleted and replaced items wait here for 30 days' })[state.tab];
      if (state.err) { list.innerHTML = '<div class="am-warn">' + esc(state.err) + '</div>'; foot.innerHTML = '<div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="amClose" style="flex:1">Close</button></div>'; $(foot, '#amClose').onclick = () => closeSheet(m); return; }
      ({ admins: renderAdmins, requests: renderRequests, history: renderHistory, trash: renderTrash })[state.tab]();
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
          '<span class="home-select-sheet-item-sub">' + esc(shw(a.email)) + '</span><span class="home-select-sheet-item-sub">' + presetText(a) + ' · active ' + ago(a.last_active) + '</span></div><i class="fas fa-chevron-right" style="color:#555;font-size:.8rem"></i>';
        el.onclick = () => { markRecent(a.id); adminActions(a); setTimeout(() => { if (state.tab === 'admins') renderAdmins(); }, 400); };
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
        el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.email)) + '</span><small>Asked by ' + esc(r.requester_name || shw(r.requester_email)) + ' · ' + fmt(r.created_at) + ' · expires ' + fmt(r.expires_at) + '</small>' +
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
        past.forEach(r => { const el = document.createElement('div'); el.className = 'am-hist'; el.innerHTML = '<b>' + esc(r.name) + '</b> <span style="color:#999">' + esc(shw(r.email)) + '</span> <span class="am-chip ' + (r.status === 'approved' ? 'ok' : r.status === 'rejected' ? 'bad' : '') + '">' + esc(r.status) + '</span><small>' + esc(r.requester_name || '') + ' · ' + fmt(r.decided_at || r.created_at) + (r.decision_note ? ' · “' + esc(r.decision_note) + '”' : '') + '</small>'; list.appendChild(el); });
      }
      footer(null);
    }
    function renderHistory() {
      list.innerHTML = state.hist.length ? '' : '<div class="am-empty">Nothing recorded yet.</div>';
      state.hist.forEach(h => {
        const el = document.createElement('div'); el.className = 'am-hist';
        const verb = ACT[h.action] || h.action.replace(/_/g, ' ');
        const target = h.target_name ? ' <b>' + esc(h.target_name) + '</b>' + (h.target_email ? ' <span style="color:#888">(' + esc(shw(h.target_email)) + ')</span>' : '') : '';
        const extra = [h.note ? esc(h.note) : '', h.details && h.details.was ? 'was “' + esc(h.details.was) + '”' : '', h.details && h.details.method ? esc(h.details.method) : ''].filter(Boolean).join(' · ');
        el.innerHTML = '<b>' + esc(h.actor_name || 'Someone') + '</b> ' + esc(verb) + target + '<small>' + fmt(h.at) + (extra ? ' · ' + extra : '') + '</small>';
        list.appendChild(el);
      });
      footer(null);
    }
    // what a Trash row shows so you can tell what it was: the picture, the cover, the first lines of a note, or the file type
    const sizeTxt = n => !n ? '' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    function trashPreview(t) {
      const p = t.payload || {}, box = (inner, url) => '<div class="am-pv"' + (url ? ' data-open="' + esc(url) + '" title="Open"' : '') + '>' + inner + '</div>';
      const img = path => '<img alt="" loading="lazy" decoding="async" src="' + esc(D.thumbOf(path) || D.fileUrl(path)) + '" data-full="' + esc(D.fileUrl(path)) + '">';
      if (t.kind === 'subject') { const sj = p.subject || {}, n = (p.content || []).length; return { html: box(sj.image_path ? img(sj.image_path) : '<span class="am-pv-ic">📚</span>', sj.image_path ? D.fileUrl(sj.image_path) : ''), info: n + ' material' + (n === 1 ? '' : 's') }; }
      const path = p.file_path, type = String(p.type || '').toLowerCase(), ext = path ? (path.split('.').pop() || '').toUpperCase().slice(0, 4) : '';
      const info = [ext, sizeTxt(p.size_bytes)].filter(Boolean).join(' · ');
      if (!path && (type === 'text' || p.text_body)) return { html: box('<span class="am-pv-tx">' + esc(String(p.text_body || '').slice(0, 110) || 'Empty note') + '</span>'), info: 'Note' };
      if (path && (type === 'image' || /^(JPE?G|PNG|WEBP|AVIF|BMP|GIF)$/.test(ext))) return { html: box(img(path), D.fileUrl(path)), info };
      return { html: box('<span class="am-pv-ic">' + esc(ext || 'FILE') + '</span>', path ? D.fileUrl(path) : ''), info };
    }
    function renderTrash() {
      list.innerHTML = state.trash.length ? '' : '<div class="am-empty">The trash is empty.<br>Anything deleted or replaced waits here for 30 days.</div>';
      state.trash.forEach(t => {
        const el = document.createElement('div'); el.className = 'am-hist';
        const pv = trashPreview(t);
        el.innerHTML = '<div class="am-pvrow">' + pv.html + '<div class="am-pvtxt">' + '<b>' + esc(t.title || '(untitled)') + '</b> <span class="am-chip">' + (t.kind === 'subject' ? 'Subject' : t.kind === 'file' ? 'Replaced file' : 'Material') + '</span>' +
          '<small>' + (t.kind !== 'subject' && t.subject_title ? 'in ' + esc(t.subject_title) + ' · ' : '') + (t.kind === 'file' ? 'replaced by ' : 'deleted by ') + esc(t.deleted_by_name || '?') + ' · ' + fmt(t.deleted_at) + ' · ' + Math.max(0, 30 - Math.floor((Date.now() - new Date(t.deleted_at).getTime()) / 864e5)) + ' days left</small>' + (pv.info ? '<small>' + esc(pv.info) + (t.kind === 'file' ? ' · the old file' : '') + '</small>' : '') + '</div></div>' +
          '<div class="am-row2"><button class="am-btn red" data-del>Delete for good</button><button class="am-btn grn" data-res>Restore</button></div>';
        const pvEl = $(el, '.am-pv[data-open]'); if (pvEl) pvEl.onclick = () => { try { window.open(pvEl.dataset.open, '_blank', 'noopener'); } catch (e) {} };
        const pvImg = $(el, '.am-pv img'); if (pvImg) pvImg.onerror = () => { if (pvImg.dataset.full && pvImg.src !== pvImg.dataset.full) pvImg.src = pvImg.dataset.full; else pvImg.replaceWith(Object.assign(document.createElement('span'), { className: 'am-pv-ic', textContent: 'FILE' })); };
        $(el, '[data-res]').onclick = async () => {
          const { error } = await sb.rpc('trash_restore', { p_id: t.id }); if (error) { info('Could not restore', rpcErr(error)); return; }
          try { await D.refresh(); } catch (e) {} window.dispatchEvent(new Event('cloud-data')); D.ui.flashPill('Restored', 2000); render();
        };
        $(el, '[data-del]').onclick = () => confirmBox('Delete for good', 'This permanently deletes "' + (t.title || 'this item') + '"' + (t.kind === 'file' ? ' (the old file)' : ' and its files') + '. It cannot be undone.', 'Delete', async () => {
          const { data, error } = await sb.rpc('trash_purge', { p_id: t.id }); if (error) { info('Could not delete', rpcErr(error)); return; }
          const paths = data || []; D.removePaths(paths.concat(paths.map(p => D.thumbPathOf ? D.thumbPathOf(p) : null).filter(Boolean))); render();
        });
        list.appendChild(el);
      });
      footer(null);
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
    state.tab = tab || state.tab || 'admins';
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
  function openForm(a, req) {
    const edit = !!a;
    const m = sheet('cloudAdminForm', edit ? 'Edit permissions' : (req ? 'Approve request' : 'Add admin'));
    const list = $(m, '.home-select-sheet-list'), foot = $(m, '.home-select-sheet-footer'), label = $(m, '.home-select-sheet-label');
    label.textContent = edit ? a.name + ' · ' + shw(a.email) : 'Choose how they get in and what they may do';
    const f = { method: 'invite', pw: genPassword(), preset: edit ? a.preset : 'trial', all: edit ? a.all_subjects : true, subs: new Set(edit ? a.subject_ids : []), name: edit ? a.name : (req ? req.name : ''), email: edit ? a.email : (req && !D.isPhoneId(req.email) ? req.email : ''), kind: req && D.isPhoneId(req.email) ? 'phone' : 'email', phone: req && D.isPhoneId(req.email) ? shw(req.email).replace('+91 ', '') : '',
      own: true, limit: edit ? (a.max_subjects != null ? Number(a.max_subjects) : ((a.can_add_subject != null ? a.can_add_subject : a.can_add) ? 'unl' : 1)) : 1, addsub: edit ? (a.can_add_subject != null ? a.can_add_subject : a.can_add) : true, add: edit ? a.can_add : true, editsub: edit ? (a.can_edit_subject != null ? a.can_edit_subject : a.can_edit) : false, editp: edit ? a.can_edit : false, del: edit ? a.can_delete : false, request: edit ? a.can_request : false };
    const subjects = D.subjectList();
    const subRow = s => '<div class="am-sub' + (f.subs.has(s.id) ? ' on' : '') + '" data-sid="' + s.id + '"><img alt="" decoding="async" data-full="' + esc(s.image || '') + '" src="' + esc(s.image ? (D.thumbUrl(s.image) || s.image) : PH) + '"><span>' + esc(s.title) + (s.locked ? '<svg class="am-lk" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="margin-left:7px;vertical-align:-2px;opacity:.75"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg><small style="display:block;color:#888;font-size:.74rem;margin-top:2px">Locked: admins cannot change it</small>' : '') + '</span><span class="am-chk">' + (f.subs.has(s.id) ? '✓' : '') + '</span></div>';
    imgFallback(list);
    function draw() {
      const sw = (k, t, s) => '<div class="am-sw"><span>' + t + '<small>' + s + '</small></span><button class="am-toggle' + (f[k] ? ' on' : '') + '" data-k="' + k + '" aria-label="' + t + '"></button></div>';
      list.innerHTML = '<div class="am-pad">' +
        (edit ? '' : '<label class="am-label" style="margin-top:0">Full name</label><input class="am-input" id="fmName" value="' + esc(f.name) + '" placeholder="Their name">' +
          '<label class="am-label">Email or mobile number</label>' + idHtml('fm', f.kind, f.email, f.phone) +
          '<p class="am-note">The name is only a label to help you recognise them. The email or mobile number is what identifies the person and what they log in with.</p>' +
          '<label class="am-label">How do they get in?</label><div class="am-seg"><button data-m="invite" class="' + (f.method === 'invite' ? 'on' : '') + '">Invitation link</button><button data-m="password" class="' + (f.method === 'password' ? 'on' : '') + '">Login details</button></div>' +
          (f.method === 'invite'
            ? '<p class="am-note"><b>Recommended.</b> You get a link to send them. They open it and choose their own password, so you never handle it.</p>'
            : '<p class="am-note">You create the login using their email or mobile number and a temporary password. They must choose a new password the first time they log in.</p><div class="am-row2" style="margin-top:6px"><input class="am-input" id="fmPw" value="' + esc(f.pw) + '" style="flex:3"><button class="am-btn" id="fmGen" style="flex:1">New</button></div>')) +
        '<label class="am-label">Permissions</label><div class="am-seg">' + ['trial:Trial', 'full:Full', 'custom:Custom'].map(x => { const [k, t] = x.split(':'); return '<button data-p="' + k + '" class="' + (f.preset === k ? 'on' : '') + '">' + t + '</button>'; }).join('') + '</div>' +
        '<div style="margin-top:6px">' + sw('addsub', 'Add subjects', 'Create new subjects. Each one they create is ticked for them automatically') + (f.addsub ? '<div class="am-lim"><span>How many subjects they can add<small>At one time. You can change it later</small></span><button class="am-pick" id="fmLim" type="button">' + limText(f.limit) + '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></button></div>' : '') + sw('add', 'Add material', 'Upload files and notes, and replace files (the old file goes to Trash)') + sw('editsub', 'Edit subject', 'Change a subject\'s picture, name and info') + sw('editp', 'Edit materials', 'Rename materials and edit notes') + sw('del', 'Delete', 'Remove subjects or material (goes to your Trash)') + sw('request', 'Request new admins', 'Suggest people for you to approve') + '</div>' +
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
        else if (t.dataset.sid) { const id = Number(t.dataset.sid); f.subs.has(id) ? f.subs.delete(id) : f.subs.add(id); }
        draw();
      };
    }
    foot.innerHTML = '<button class="home-select-sheet-export-btn" id="fmGo"></button><div class="home-select-sheet-row2"><button class="home-select-sheet-cancel-btn" id="fmCancel" style="flex:1">Cancel</button></div>';
    $(foot, '#fmGo').textContent = edit ? 'Save changes' : (req ? 'Approve and add' : 'Add admin');
    $(foot, '#fmCancel').onclick = () => closeSheet(m);
    $(foot, '#fmGo').onclick = async () => {
      { const n = $(list, '#fmName'), e = $(list, '#fmEmail'), ph = $(list, '#fmPhone'), p = $(list, '#fmPw'); if (n) f.name = n.value; if (e) f.email = e.value; if (ph) f.phone = ph.value; if (p) f.pw = p.value; }
      let loginId = '';
      if (!edit) { const got = rdId(list, 'fm', f.kind); if (got.err) { info('Mobile number', got.err); return; } loginId = got.id; }
      // no chosen subjects is fine for an admin who may add subjects and works in their own (owner rights); otherwise they would have nothing to work in
      if (!f.all && f.subs.size === 0 && !f.addsub) { info('Choose subjects', 'Pick at least one subject, or switch to "All subjects".'); return; }
      const btn = $(foot, '#fmGo'); btn.disabled = true; const label0 = btn.textContent; btn.textContent = 'Working...';
      const flags = { max_subjects: f.addsub && typeof f.limit === 'number' && f.limit > 0 ? f.limit : null, can_add_subject: f.addsub, can_add: f.add, can_edit_subject: f.editsub, can_edit: f.editp, can_delete: f.del, can_request: f.request, all_subjects: f.all, own_subjects: f.own, subject_ids: [...f.subs] };
      try {
        if (edit) {
          const { error } = await sb.rpc('set_admin_permissions', { p_id: a.id, p_preset: f.preset, p_add: f.add, p_add_subject: f.addsub, p_edit_subject: f.editsub, p_edit: f.editp, p_delete: f.del, p_request: f.request, p_all: f.all, p_own_subjects: true, p_max_subjects: f.addsub && typeof f.limit === 'number' && f.limit > 0 ? f.limit : null, p_subjects: [...f.subs] });
          if (error) throw new Error(rpcErr(error));
          closeSheet(m); D.ui.flashPill('Saved', 1800); if (D._amRender) D._amRender();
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
      : r.password ? 'Study Manager login\n' + (D.isPhoneId(r.email) ? 'Mobile: ' : 'Email: ') + shw(r.email) + '\nTemporary password: ' + r.password + '\nYou will be asked to choose a new password the first time you log in.' : '';
    list.innerHTML = '<div class="am-pad">' +
      (r.link ? '<label class="am-label" style="margin-top:0">Invitation link</label><div class="am-box">' + esc(r.link) + '</div>' : '') +
      (r.link ? '<div class="am-qr" id="amQr"></div><p class="am-note" style="text-align:center">Scan with the phone camera to open the link.</p><p class="am-note">The link works once and stays valid for 7 days. To try it yourself, open it in a private window, otherwise you will be logged out here.</p>' : '') +
      (r.password ? '<label class="am-label" style="margin-top:0">Login (' + (D.isPhoneId(r.email) ? 'mobile number' : 'email') + ')</label><div class="am-box">' + esc(shw(r.email)) + '</div><label class="am-label">Temporary password</label><div class="am-box">' + esc(r.password) + '</div>' : '') +
      (r.link || r.password ? '<div class="am-warn" style="margin:12px 0">' + (r.link ? 'Send it only in a private chat with the person, never in a group. Whoever opens the link first becomes this admin, and it works only once. It expires after a short time, so send it when they are ready.' : 'Share these only with the person, in a private chat. They must choose a new password at first login. This password is shown only now.') + '</div>' : '') + '</div>';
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
  let lastKind = null;
  window.addEventListener('cloud-role', ev => {
    syncDrawer(); markForeign();
    const r = D.role, was = (ev && ev.detail && ev.detail.prev) || lastKind; lastKind = r.kind;
    if (r.kind === 'admin' && r.must_change) passwordModal();
    else if (r.kind === 'admin' && (was === 'revoked' || was === 'suspended')) info('Access restored', 'Your admin access has been restored. Welcome back.');
    else if (r.kind === 'suspended') info('Account suspended', 'Your account has been suspended. Please contact the Main Admin.');
    else if (r.kind === 'revoked') info('Admin access removed', 'Your admin access has been removed. You can still read everything.');
    else if (r.kind === 'admin') D.ui.flashPill('Your permissions were updated', 3000);
  });
  window.AdminUI = { openManage, openRequests, syncDrawer, passwordModal };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterLogin); else afterLogin();
})();
