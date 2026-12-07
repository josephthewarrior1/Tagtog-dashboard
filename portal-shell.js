(() => {
  'use strict';
  window.renderTagtogSettingsNavigation = (session, hasEms) => {
    const embedded = document.getElementById('embedded-settings-nav');
    const office = document.getElementById('office-nav');
    const officeInSettings = session?.embeddedSettingsOfficeUsers === true;
    if (embedded) {
      embedded.hidden = !session?.embeddedSettingsApps?.length && !officeInSettings;
      if (officeInSettings && document.body.classList.contains('office-page')) {
        embedded.classList.add('active');
        embedded.setAttribute('aria-current', 'location');
      }
    }
    if (office && session) office.hidden = officeInSettings || !(session.officeStaffEnabled && session.user?.officeAdmin);
    const nav = document.querySelector('.application-settings-nav');
    if (!nav) return;
    const fullMenu = session?.officeEmsRegistryEnabled === true;
    const roleMenu = session?.officeEmsRoleAdminEnabled === true;
    const settingsLink = session?.officeEmsSettingsEnabled === true;
    nav.hidden = !hasEms || session?.embeddedSettingsApps?.includes('ems') === true ||
      !(fullMenu || roleMenu || settingsLink);
    if (nav.hidden) {
      nav.replaceChildren();
      return;
    }
    const settingsIcon = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h7m4 0h5M4 17h3m4 0h9"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>';
    if (!fullMenu && !roleMenu) {
      if (!nav.querySelector('a[href="/office/ems"]')) {
        nav.innerHTML = `<a class="nav-item" href="/office/ems">${settingsIcon}<span>Pengaturan EMS</span></a>`;
      }
      return;
    }
    if (!nav.querySelector('details')) {
      nav.innerHTML = `<details><summary class="nav-item">
        ${settingsIcon}
        <span>Pengaturan EMS</span><svg class="icon group-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </summary><div class="application-settings-links">
        <a class="nav-item" href="/office/ems/" data-full-menu>Portal</a>
        <a class="nav-item" href="/office/ems/admin/users">Users</a>
        <a class="nav-item" href="/office/ems/admin/roles">Roles</a>
        <a class="nav-item" href="/office/ems/admin/registry" data-full-menu>Registry</a>
        </div></details>`;
    }
    for (const link of nav.querySelectorAll('[data-full-menu]')) link.hidden = !fullMenu;
  };

  // Mobile drawer on pages that use the shared shell.
  const sidebar = document.querySelector('.sidebar#sidebar, .integration-sidebar#sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const buttons = [...document.querySelectorAll('[data-shell-menu]')];
  if (!sidebar || !backdrop || !buttons.length) return;
  const mobile = window.matchMedia('(max-width: 760px)');
  const content = document.querySelector('[data-shell-content]') || document.querySelector('main');
  // A workspace wrapper can contain the topbar/menu trigger. Inert only main content.
  const main = content && !content.contains(sidebar) && !buttons.some(button => content.contains(button)) && !sidebar.contains(content) ? content : null;
  const labels = new Map(buttons.map(button => [button, button.getAttribute('aria-label')]));
  let opened = false, returnFocus = null, priorOverflow = '', priorInert = false;
  let priorRole = null, priorModal = null;

  function visible(element) {
    return element instanceof HTMLElement && element.isConnected && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden' && !element.closest('[hidden], [inert]');
  }
  function focusables() {
    return [...sidebar.querySelectorAll('a[href], button:not([disabled]), summary, input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(element => element.tabIndex >= 0 && visible(element));
  }
  function firstFocus() {
    const closeButton = sidebar.querySelector('[data-shell-close]');
    return visible(closeButton) ? closeButton : focusables()[0] || sidebar;
  }
  function restoreAttribute(name, value) {
    if (value === null) sidebar.removeAttribute(name); else sidebar.setAttribute(name, value);
  }
  function close({restoreFocus = true} = {}) {
    const wasOpen = opened, previous = returnFocus;
    opened = false; returnFocus = null;
    sidebar.classList.remove('mobile-open'); backdrop.hidden = true;
    buttons.forEach(button => {
      button.setAttribute('aria-expanded', 'false');
      const label = labels.get(button); if (label !== null) button.setAttribute('aria-label', label);
    });
    sidebar.inert = mobile.matches;
    if (!wasOpen) return;
    if (main) main.inert = priorInert;
    document.body.style.overflow = priorOverflow;
    restoreAttribute('role', priorRole); restoreAttribute('aria-modal', priorModal);
    if (restoreFocus) {
      const target = visible(previous) ? previous : buttons.find(visible) || sidebar.querySelector('[aria-current="page"], [aria-selected="true"]') || main;
      if (visible(target)) target.focus({preventScroll: true});
    }
  }
  function open(trigger) {
    if (!mobile.matches || opened) return;
    returnFocus = visible(trigger) ? trigger : document.activeElement;
    priorOverflow = document.body.style.overflow;
    priorInert = main?.inert === true;
    priorRole = sidebar.getAttribute('role'); priorModal = sidebar.getAttribute('aria-modal');
    opened = true; sidebar.inert = false;
    if (!sidebar.hasAttribute('tabindex')) sidebar.setAttribute('tabindex', '-1');
    sidebar.classList.add('mobile-open'); sidebar.setAttribute('role', 'dialog'); sidebar.setAttribute('aria-modal', 'true');
    backdrop.hidden = false;
    buttons.forEach(button => { button.setAttribute('aria-expanded', 'true'); button.setAttribute('aria-label', 'Tutup navigasi'); });
    if (main) main.inert = true;
    document.body.style.overflow = 'hidden';
    firstFocus().focus({preventScroll: true});
  }
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-shell-menu]');
    if (trigger && buttons.includes(trigger)) { if (opened) close(); else open(trigger); return; }
    if (event.target.closest('[data-shell-close]') && sidebar.contains(event.target)) { close(); return; }
    if (event.target === backdrop) { close(); return; }
    if (opened && sidebar.contains(event.target) && event.target.closest('a[href], button[data-tab]')) close({restoreFocus: false});
  });
  document.addEventListener('keydown', event => {
    if (!opened || !mobile.matches) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key !== 'Tab') return;
    const targets = focusables(), first = targets[0], last = targets.at(-1), active = document.activeElement;
    if (!first) { event.preventDefault(); sidebar.focus(); return; }
    if (!sidebar.contains(active) || (event.shiftKey && (active === first || active === sidebar))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || active === sidebar)) { event.preventDefault(); first.focus(); }
  });
  document.addEventListener('focusin', event => {
    if (opened && !sidebar.contains(event.target)) firstFocus().focus({preventScroll: true});
  });
  function viewportChanged() {
    if (!mobile.matches) close();
    sidebar.inert = mobile.matches && !opened;
  }
  buttons.forEach(button => { button.setAttribute('aria-controls', sidebar.id); button.setAttribute('aria-expanded', 'false'); });
  mobile.addEventListener('change', viewportChanged);
  window.addEventListener('pagehide', () => close({restoreFocus: false}));
  window.addEventListener('pageshow', viewportChanged);
  close({restoreFocus: false});
  viewportChanged();
})();
