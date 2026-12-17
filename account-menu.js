(() => {
  'use strict';

  const icons = {
    chevron: '<path d="m7 10 5 5 5-5"/>',
    close: '<path d="m6 6 12 12M6 18 18 6"/>',
    profile: '<circle cx="12" cy="8" r="3.3"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/>',
    company: '<circle cx="9" cy="7" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3m3-14a3 3 0 0 1 0 6m1 3a5 5 0 0 1 2 4"/>',
    password: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4m-4 4v2"/>',
    logout: '<path d="M10 5H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h5m5-12 5 5-5 5M9 12h11"/>',
    ems: '<path d="M4 4h16v5a3 3 0 0 0 0 6v5H4v-5a3 3 0 0 0 0-6V4Z"/><path d="M9 7h6M9 12h6M9 17h4"/>',
    'ems-scanner': '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M3 12h18M8 7v2m4-2v2m4-2v2M8 15v2m4-2v2m4-2v2"/>',
    pms: '<path d="m12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
    crm: '<path d="M14 15H8l-4 3V7a4 4 0 0 1 4-4h7a4 4 0 0 1 4 4v3"/><path d="M11 8H7m7 3H7m9 10-3-3h-1a3 3 0 0 1-3-3v-1a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v7l-3-2"/>',
  };
  const icon = (name, extra = '') => `<svg class="icon ${extra}" viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
  const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
  const identity = user => {
    const name = user.fullName?.trim() || user.email || 'Akun TAGTOG';
    const words = (user.fullName?.trim() || user.email?.split('@')[0] || '').split(/\s+/).filter(Boolean);
    const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase() || '?';
    return { name, initials, email: user.email || '—', company: user.company?.name || null };
  };
  const appIds = session => ['ems', 'ems-scanner', 'pms', 'crm'].filter(id => session.apps?.some(app => app.id === id));
  const portalRole = session => session.isAdmin ? 'Super Admin TAGTOG'
    : session.isTagtogAdmin ? 'Admin TAGTOG'
    : session.officeAdmin || session.user.officeAdmin ? 'Admin Kantor' : '';
  const logoutLabel = session => session.browserLogout ? 'Keluar' : session.hasWorkspaceApplications === false ? 'Keluar dari TAGTOG' : 'Keluar dari semua aplikasi';
  const sameSession = (before, after) => before?.user?.id === after?.user?.id
    && before?.user?.email === after?.user?.email && before?.csrfToken === after?.csrfToken;
  const profileKey = session => JSON.stringify([
    session.user.fullName, session.user.company?.id, session.user.company?.name,
    session.user.status, portalRole(session), appIds(session),
  ]);

  window.createTagtogAccountMenu = function (root, { returnTo = '/', beforeOpen, beforeDialog } = {}) {
    root.innerHTML = `
      <button class="profile-button" type="button" aria-label="Menu akun" aria-controls="account-menu" aria-expanded="false" disabled>
        <span class="avatar" aria-hidden="true">?</span><span class="profile-copy"><strong>Akun TAGTOG</strong><small>Memuat akun…</small></span>${icon('chevron', 'account-chevron')}
      </button>
      <section id="account-menu" class="account-menu" aria-label="Menu akun" hidden>
        <div class="account-menu-identity">
          <div class="account-identity">
            <span class="account-monogram" aria-hidden="true"></span>
            <div class="account-identity-copy"><strong></strong><p></p></div>
          </div>
          <p class="account-menu-company">${icon('company')}<span></span></p>
        </div>
        <div class="account-menu-actions">
          <button class="account-action" type="button" data-account-action="profile">${icon('profile')}<span>Profil saya</span></button>
          <button class="account-action" type="button" data-account-action="password" hidden>${icon('password')}<span>Ubah password</span></button>
        </div>
        <div class="account-menu-exit">
          <button class="account-action account-action-exit" type="button" data-account-action="logout">${icon('logout')}<span>Keluar</span></button>
        </div>
      </section>`;
    const find = selector => root.querySelector(selector);
    const trigger = find('.profile-button');
    const menu = find('#account-menu');
    const dialog = document.createElement('dialog');
    dialog.className = 'account-dialog';
    dialog.setAttribute('aria-labelledby', 'account-dialog-title');
    dialog.innerHTML = `<button class="icon-button dialog-close" type="button" aria-label="Tutup dialog">${icon('close')}</button><div class="account-dialog-content"></div>`;
    const content = dialog.querySelector('.account-dialog-content');
    dialog.querySelector('button').addEventListener('click', () => dialog.close());
    document.body.append(dialog);
    let session = null;
    let panel = null;
    let focusTarget = null;

    function closeMenu(restoreFocus = false) {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus({preventScroll: true});
    }

    function setSession(next) {
      if (!next?.user || !sameSession(session, next)
        || (panel === 'password' && next.canChangePassword !== true)
        || (panel === 'logout' && logoutLabel(session) !== logoutLabel(next))
        || (panel === 'profile' && profileKey(session) !== profileKey(next))) {
        closeMenu();
        if (dialog.open) dialog.close();
      }
      session = next?.user ? next : null;
      trigger.disabled = !session;
      const {name, initials, email, company} = identity(session?.user || {});
      const scope = session ? company || portalRole(session) || 'Company belum ditetapkan' : 'Memuat akun…';
      trigger.setAttribute('aria-label', session ? 'Menu akun ' + name : 'Menu akun');
      find('.avatar').textContent = initials;
      find('.profile-copy strong').textContent = name;
      find('.profile-copy small').textContent = scope;
      find('.account-identity-copy strong').textContent = name;
      find('.account-identity-copy p').textContent = email;
      find('.account-monogram').textContent = initials;
      find('.account-menu-company span').textContent = scope;
      find('[data-account-action="password"]').hidden = session?.canChangePassword !== true;
      find('[data-account-action="logout"] span').textContent = session ? logoutLabel(session) : 'Keluar';
      return name;
    }

    function openDialog(kind, body, returnFocus = trigger) {
      beforeDialog?.();
      closeMenu();
      panel = kind;
      focusTarget = returnFocus;
      dialog.classList.toggle('account-profile-dialog', kind === 'profile');
      if (typeof body === 'string') content.innerHTML = body;
      else content.replaceChildren(body);
      dialog.showModal();
      content.querySelector('[data-autofocus]')?.focus({preventScroll: true});
    }

    function showProfile(returnFocus) {
      if (!session || dialog.open) return;
      const {name, initials, email, company} = identity(session.user);
      const status = {ACTIVE: 'Aktif', INACTIVE: 'Nonaktif'}[session.user.status];
      const role = portalRole(session);
      const apps = appIds(session);
      const appList = apps.length
        ? `<ul class="account-app-list" aria-label="Akses aplikasi">${apps.map(id => `<li>${icon(id)}<span>${id === 'ems-scanner' ? 'Scanner EMS' : id.toUpperCase()}</span></li>`).join('')}</ul>`
        : '<span class="account-muted">Belum ada aplikasi tersedia</span>';
      openDialog('profile', `
        <header class="account-profile-heading">
          <h2 id="account-dialog-title" tabindex="-1" data-autofocus>Profil saya</h2>
          <div class="account-identity">
            <span class="account-monogram" aria-hidden="true">${escapeHtml(initials)}</span>
            <div class="account-identity-copy"><strong>${escapeHtml(name)}</strong><p>${escapeHtml(email)}</p></div>
          </div>
        </header>
        <dl class="account-profile-data">
          <div><dt>Company</dt><dd>${escapeHtml(company || (role ? 'TAGTOG' : 'Belum ditetapkan'))}</dd></div>
          ${role ? '<div><dt>Peran portal</dt><dd>' + role + '</dd></div>' : ''}
          ${status ? `<div><dt>Status akun</dt><dd>${status}</dd></div>` : ''}
          <div><dt>Aplikasi tersedia</dt><dd>${appList}</dd></div>
        </dl>`, returnFocus);
    }

    function confirmLogout() {
      const current = session;
      const notice = current.browserLogout
        ? 'Kamu akan keluar dari TAGTOG dan aplikasi yang dibuka lewat sesi ini. Perangkat lain tetap masuk.'
        : current.hasWorkspaceApplications === false ? 'Sesi TAGTOG ini akan berakhir.'
        : 'Sesi TAGTOG dan aplikasi yang terhubung akan berakhir.';
      openDialog('logout', `
        <h2 id="account-dialog-title">${logoutLabel(current)}?</h2>
        <p class="account-logout-copy" aria-live="polite">${notice}</p>
        ${current.browserLogout ? '<label class="logout-all-devices"><input type="checkbox" data-all-devices> Keluar juga dari semua perangkat lain</label>' : ''}
        <p class="account-logout-error" role="alert" hidden></p>
        <div class="account-logout-actions">
          <button class="secondary-button" type="button" data-autofocus>Batal</button>
          <button class="primary-button" type="button">Keluar</button>
        </div>`);
      content.querySelector('[data-autofocus]').addEventListener('click', () => dialog.close());
      const submit = content.querySelector('.primary-button');
      const errorMessage = content.querySelector('[role="alert"]');
      const allDevices = current.browserLogout ? content.querySelector('[data-all-devices]') : null;
      allDevices?.addEventListener('change', () => {
        content.querySelector('.account-logout-copy').textContent = allDevices.checked
          ? 'Kamu akan keluar dari TAGTOG dan aplikasi yang terhubung di semua perangkat.' : notice;
        submit.textContent = allDevices.checked ? 'Keluar di semua perangkat' : 'Keluar';
      });
      submit.addEventListener('click', async () => {
        if (!sameSession(current, session)) { dialog.close(); return; }
        submit.disabled = true;
        errorMessage.hidden = true;
        try {
          if (allDevices) allDevices.disabled = true;
          const here = allDevices && !allDevices.checked;
          const response = await fetch(here ? '/api/auth/logout-browser' : '/api/auth/logout', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-CSRF-Token': current.csrfToken},
            body: '{}',
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error?.message || 'Belum bisa keluar. Coba lagi.');
          location.assign('/login');
        } catch (error) {
          errorMessage.textContent = error.message;
          errorMessage.hidden = false;
          if (allDevices) allDevices.disabled = false;
          submit.disabled = false;
        }
      });
    }

    trigger.addEventListener('click', () => {
      if (!session) return;
      if (!menu.hidden) { closeMenu(true); return; }
      beforeOpen?.();
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    });
    menu.addEventListener('click', event => {
      const action = event.target.closest('[data-account-action]');
      if (!session || !action || action.hidden || dialog.open) return;
      if (action.dataset.accountAction === 'profile') showProfile();
      if (action.dataset.accountAction === 'password' && session.canChangePassword === true) {
        openDialog('password', window.createTagtogPasswordForm(dialog, session, returnTo));
      }
      if (action.dataset.accountAction === 'logout') confirmLogout();
    });
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !menu.hidden) {
        event.preventDefault();
        closeMenu(true);
      }
    });
    function dismissOutside(event) {
      if (!root.contains(event.target)) closeMenu();
    }
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      panel = null;
      if (focusTarget?.isConnected) focusTarget.focus({preventScroll: true});
    });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
    window.addEventListener('pagehide', () => setSession(null));
    return { setSession, closeMenu, showProfile, get dialogOpen() { return dialog.open; } };
  };
})();
