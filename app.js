(() => {
  "use strict";

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const search = $("#app-search");
  const results = $("#search-results");
  const dialog = $("#portal-dialog");
  const sidebar = $("#sidebar");
  const menuButton = $("[data-action='menu']");
  const backdrop = $("#sidebar-backdrop");
  const mobileQuery = window.matchMedia("(max-width: 760px)");
  const directoryView = document.body.dataset.workspaceView === "directory";
  const settingsView = document.body.dataset.workspaceView === "settings";
  const nestedWorkspaceView = directoryView || settingsView;
  const workspaceReturnTo = nestedWorkspaceView ? location.pathname + location.search : "/";
  const account = window.createTagtogAccountMenu($(".account-control"), {
    returnTo: workspaceReturnTo,
    beforeOpen: hideSearchResults,
    beforeDialog: () => { closeMenu(false); hideSearchResults(); },
  });
  let focusBeforeDialog = null;
  let focusBeforeMenu = null;
  let portalSession = null;
  let packageRefreshTimer = null;
  let sessionGeneration=0,sessionRequest=null;

  const applications = [
    {
      id: "ems",
      name: "EMS",
      fullName: "Event Management System",
      subtitle: "Event Management",
      icon: "event",
      description: "Plan, organize, and deliver meaningful events.",
      features: ["Events", "Participants", "Reports"]
    },
    {
      id: "ems-scanner",
      name: "Scanner EMS",
      fullName: "Scanner EMS",
      subtitle: "Check-in event",
      icon: "scanner",
      description: "Scan QR peserta di checkpoint yang ditugaskan ke akunmu.",
      features: ["Checkpoint", "Scan QR"]
    },
    {
      id: "pms",
      name: "PMS",
      fullName: "Project Management System",
      subtitle: "Project Management",
      icon: "project",
      description: "Turn ideas into real progress with your team.",
      features: ["Tasks", "Timeline", "Collaboration"]
    },
    {
      id: "crm",
      name: "CRM",
      fullName: "Customer Relationship Management",
      subtitle: "Customer Relationships",
      icon: "relationship",
      description: "Build stronger relationships and grow together.",
      features: ["Contacts", "Companies", "Activities"]
    }
  ];

  const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));

  const icon = name => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;

  const packageDate = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }).format(new Date(value)) + ' WIB' : '—';
  const packageLabel = value => ({ ACTIVE: 'Aktif', SCHEDULED: 'Belum mulai', EXPIRED: 'Masa aktif habis', SUSPENDED: 'Ditangguhkan' }[value?.effectiveStatus] || 'Belum ada paket');
  function renderPackage() {
    const target = $('#company-package'), company = portalSession?.user?.company;
    target.hidden = !company || portalSession.isAdmin;
    if (target.hidden) { target.replaceChildren(); return; }
    const value = company.package;
    const message = !value ? 'Hubungi administrator untuk memilih aplikasi dan masa aktif paket kantor ini.' : company.status !== 'ACTIVE' ? 'Company sedang tidak aktif. Hubungi administrator untuk mengaktifkan akses kantor.' : value.effectiveStatus === 'EXPIRED' ? 'Hubungi administrator untuk memperpanjang paket kantor ini.' : value.effectiveStatus === 'SCHEDULED' ? `Akses paket mulai ${packageDate(value.startsAt)}.` : value.effectiveStatus === 'SUSPENDED' ? 'Paket ditangguhkan. Hubungi administrator untuk mengaktifkannya kembali.' : 'Aplikasi yang dapat kamu buka juga mengikuti hak akses akunmu.';
    target.innerHTML = `<div class="package-heading"><div><p class="section-eyebrow">PAKET COMPANY</p><h2 id="package-title">${escapeHtml(value?.name || 'Belum ada paket')}</h2><p>${escapeHtml(company.name)}</p></div><span class="package-state ${value?.active && company.status === 'ACTIVE' ? 'active' : ''}">${escapeHtml(packageLabel(value))}</span></div>
      <div class="package-detail"><div class="package-apps" aria-label="Aplikasi dalam paket">${['CRM', 'PMS', 'EMS'].map(code => `<span class="package-app ${value?.applications?.includes(code) ? 'included' : ''}">${code}<small>${value?.applications?.includes(code) ? 'Termasuk paket' : 'Di luar paket'}</small></span>`).join('')}</div>${value ? `<p class="package-validity"><span>Mulai ${escapeHtml(packageDate(value.startsAt))}</span><strong>Sampai ${escapeHtml(packageDate(value.endsAt))}</strong></p>` : ''}</div><p class="package-note">${escapeHtml(message)}</p>`;
  }

  function emptyWorkspaceCopy(filtered) {
    if (filtered) return ['Tidak ada aplikasi yang cocok', 'Coba kata kunci lain atau kosongkan pencarian.'];
    if (portalSession?.isAdmin) return ['Administrasi platform', 'Buka Kantor & Pengguna untuk mengatur kantor, akun, dan paket.'];
    if (portalSession?.isTagtogAdmin) return ['Kantor yang ditangani', 'Buka paket atau daftar anggota sesuai izin akunmu.'];
    const company = portalSession?.user?.company;
    if (!company) return ['Company belum ditetapkan', 'Minta administrator memilih kantor yang sesuai untuk akun ini.'];
    if (company.status !== 'ACTIVE') return ['Company tidak aktif', 'Hubungi administrator untuk mengaktifkan kembali company.'];
    const value = company.package;
    if (!value) return ['Belum ada paket', 'Minta administrator mengatur pilihan aplikasi dan masa aktif paket kantor ini.'];
    if (!value.active) return [packageLabel(value), value.effectiveStatus === 'SCHEDULED' ? 'Paket mulai ' + packageDate(value.startsAt) + '.' : value.effectiveStatus === 'EXPIRED' ? 'Hubungi administrator untuk memperpanjang paket kantor ini.' : 'Hubungi administrator untuk mengaktifkan kembali paket.'];
    if (!value.applications?.length) return ['Paket belum memuat aplikasi', 'Minta administrator memilih CRM, PMS, atau EMS untuk paket kantor ini.'];
    return ['Belum ada aplikasi yang bisa dibuka', 'Paket kantor aktif. Minta Admin Kantor memeriksa akses akunmu di menu Pengguna Kantor.'];
  }

  // Only HTTP(S) destinations are allowed. Empty or invalid values remain previews.
  function getApplicationUrl(id) {
    const value = portalSession?.apps?.find(app => app.id === id)?.launchUrl;
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      const url = new URL(value.trim(), document.baseURI);
      if (!["https:", "http:"].includes(url.protocol)) return null;
      if (url.username || url.password) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function cardMarkup(application) {
    const url = getApplicationUrl(application.id);
    const unready = portalSession?.apps?.find(app => app.id === application.id)?.profileReady === false;
    const scanner = application.id === 'ems-scanner';
    const actionContent = `<span>Open ${application.name}</span><span class="action-arrow">${icon("arrow")}</span>`;
    const action = url
      ? `<a class="app-open" href="${escapeHtml(url)}"${launchTarget(application.id)} aria-label="Open ${application.name}${launchTarget(application.id) ? ' in a new tab' : ''}">${actionContent}</a>`
      : unready
        ? `<button class="app-open" type="button" data-open-app="${application.id}">Profil belum siap <span class="action-arrow">${icon("arrow")}</span></button>`
        : `<button class="app-open" type="button" data-open-app="${application.id}" aria-label="Open ${application.name} preview">${actionContent}</button>`;

    return `
      <article class="app-card ${application.id}" aria-labelledby="${application.id}-title">
        <div class="app-visual" aria-hidden="true">${scanner ? icon(application.icon) : `<img src="/assets/app-${application.id}.svg" width="300" height="170" alt="">`}</div>
        <div class="app-card-body">
          <div class="app-heading"><span class="app-icon">${icon(application.icon)}</span><div class="app-heading-copy"><h3 id="${application.id}-title">${application.name}</h3><p class="app-name">${application.subtitle}</p></div><button class="app-more" type="button" data-app-details="${application.id}" aria-label="About ${application.name}">${icon("more")}</button></div>
          <p class="app-description">${application.description}</p>
          <ul class="app-features" aria-label="${application.name} features">${application.features.map(feature => `<li>${feature}</li>`).join("")}</ul>
          ${action}
        </div>
      </article>`;
  }

  function launchTarget(id) {
    return id === 'ems' || id === 'ems-scanner' ? '' : ' target="_blank" rel="noopener noreferrer"';
  }

  function accessibleApplications() {
    return applications.filter(application => portalSession?.apps?.some(app => app.id === application.id));
  }

  function matchingApplications(available = accessibleApplications()) {
    const query = search.value.trim().toLocaleLowerCase();
    return available.filter(application => [
      application.name, application.fullName, application.description, ...application.features
    ].join(" ").toLocaleLowerCase().includes(query));
  }

  function hideSearchResults() {
    results.hidden = true;
    search.setAttribute("aria-expanded", "false");
  }

  function renderApplications(showResults = false) {
    const available = accessibleApplications();
    const matches = matchingApplications(available);
    const query = search.value.trim();
    $("#app-grid").innerHTML = matches.map(cardMarkup).join("");
    $("#empty-state").hidden = matches.length > 0;
    if (!matches.length) {
      const filtered = Boolean(query && available.length);
      const [title, copy] = emptyWorkspaceCopy(filtered);
      $('#empty-state h3').textContent = title;
      $('#empty-state p').textContent = copy;
      $('#empty-state [data-action="clear-search"]').hidden = !filtered;
    }
    $("#result-count").textContent = `${matches.length} application${matches.length === 1 ? "" : "s"}`;

    if (!showResults || !query || !available.length) {
      hideSearchResults();
      return;
    }

    results.innerHTML = matches.length
      ? `<p class="search-summary">Applications · ${matches.length} found</p>${matches.map(application => `
          <button class="search-result ${application.id}" type="button" data-search-app="${application.id}">
            <span class="app-icon">${icon(application.icon)}</span>
            <span><strong>${application.name}</strong><small>${application.fullName}</small></span>
            ${icon("arrow")}
          </button>`).join("")}`
      : '<p class="search-empty">Tidak ada aplikasi yang cocok. Coba kata kunci lain.</p>';
    results.hidden = false;
    search.setAttribute("aria-expanded", "true");
  }

  function clearSearch() {
    search.value = "";
    renderApplications();
  }

  function openDialog(markup, focusTarget) {
    closeMenu(false);
    account.closeMenu();
    hideSearchResults();
    focusBeforeDialog = focusTarget || document.activeElement;
    $("#dialog-content").innerHTML = markup;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector("[data-autofocus]")?.focus();
  }

  function openApplication(id, trigger) {
    const access = portalSession?.apps?.find(app => app.id === id);
    if (!access) return;
    const application = applications.find(item => item.id === id);
    if (!application) return;
    const url = getApplicationUrl(id);
    // Mobile navigation and dropdown results disappear after activation.
    const returnTarget = trigger && sidebar.contains(trigger) && mobileQuery.matches ? menuButton : trigger;

    if (url) {
      closeMenu(false);
      if (returnTarget?.isConnected) returnTarget.focus();
      hideSearchResults();
      if (id === 'ems') window.location.assign(url);
      else window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    if (access.profileReady === false) {
      openDialog(`
        <span class="dialog-icon ${id}">${icon(application.icon)}</span>
        <h2 id="dialog-title">Profil ${application.name} belum siap</h2>
        <p class="dialog-copy">${access.profileStatus === 'unknown'
          ? 'Status profil belum bisa diperiksa. Coba lagi atau hubungi Admin TAGTOG.'
          : 'Akses aplikasi sudah diberikan. Minta Admin TAGTOG memeriksa penyiapan profilmu.'}</p>
        <div class="dialog-actions"><button class="primary-button" type="button" data-action="close-dialog" data-autofocus>Kembali</button></div>
      `, returnTarget);
      return;
    }

    openDialog(`
      <span class="dialog-icon ${application.id}">${icon(application.icon)}</span>
      <p class="dialog-eyebrow">APPLICATION PREVIEW</p>
      <h2 id="dialog-title">${application.name}</h2>
      <p class="dialog-subtitle">${application.fullName}</p>
      <p class="dialog-copy">${application.description}</p>
      <div class="preview-notice"><strong>This workspace is not connected yet.</strong><br>You can explore the portal while the application address is being prepared.</div>
      <div class="dialog-actions"><button class="primary-button" type="button" data-action="close-dialog" data-autofocus>Back to portal</button></div>
    `, returnTarget);
  }

  function openApplicationDetails(id, trigger) {
    const access = portalSession?.apps?.find(app => app.id === id);
    if (!access) return;
    if (access.profileReady === false) return openApplication(id, trigger);
    const application = applications.find(item => item.id === id);
    if (!application) return;
    const url = getApplicationUrl(id);
    openDialog(`
      <span class="dialog-icon ${application.id}">${icon(application.icon)}</span>
      <p class="dialog-eyebrow">YOUR APPLICATIONS</p>
      <h2 id="dialog-title">${application.name}</h2>
      <p class="dialog-subtitle">${application.fullName}</p>
      <p class="dialog-copy">${application.description}</p>
      <div class="preview-notice">${application.features.join(' · ')}<br>Your existing account and role continue in ${application.name}.</div>
      <div class="dialog-actions"><button class="secondary-button" type="button" data-action="close-dialog">Back</button>${url ? `<a class="primary-button" href="${escapeHtml(url)}"${launchTarget(id)} data-autofocus>Open ${application.name}</a>` : '<button class="primary-button" type="button" data-action="close-dialog" data-autofocus>Got it</button>'}</div>
    `, trigger);
  }

  function updateNotificationBadge() {
    const count = Number($('#sync-alert-count').textContent.trim());
    const badge = $('#notification-count');
    const available = portalSession?.dataSync?.available === true && Number.isSafeInteger(count) && count > 0;
    badge.hidden = !available;
    badge.textContent = available ? String(count) : '';
    $('.notification-button').setAttribute('aria-label', available ? `Workspace notifications, ${count} sync alerts` : 'Workspace notifications');
  }

  function openNotifications(trigger) {
    const entries = $$('#sync-alert-items .sync-alert-item');
    const status = $('#sync-alert-status').textContent.trim();
    const available = portalSession?.dataSync?.available === true;
    const notices = entries.map(entry => {
      const title = entry.querySelector('strong')?.textContent || '';
      const copy = entry.querySelector('p')?.textContent || '';
      const href = entry.querySelector('a')?.getAttribute('href') || '';
      return `<li><strong>${escapeHtml(title)}</strong><p>${escapeHtml(copy)}</p>${/^\/integrations#projectId=[1-9]\d*$/.test(href) ? `<a class="secondary-button" href="${escapeHtml(href)}">Periksa sinkron</a>` : ''}</li>`;
    }).join('');
    openDialog(`
      <span class="dialog-icon">${icon('bell')}</span><p class="dialog-eyebrow">WORKSPACE UPDATES</p>
      <h2 id="dialog-title">Your notifications</h2>
      ${notices ? `<ul class="guide-steps">${notices}</ul>` : `<p class="notification-empty">${escapeHtml(status || (available ? 'There are no sync alerts to review. Application notifications stay in their own workspaces.' : 'Application notifications stay in their own workspaces. Open an application to review your updates.'))}</p>`}
      <div class="dialog-actions"><button class="primary-button" type="button" data-action="close-dialog" data-autofocus>Done</button></div>
    `, mobileQuery.matches && sidebar.contains(trigger) ? menuButton : trigger);
  }

  function openGuide(trigger) {
    openDialog(`
      <span class="dialog-icon">${icon("guide")}</span>
      <p class="dialog-eyebrow">PORTAL GUIDE</p>
      <h2 id="dialog-title">Find your starting point.</h2>
      <p class="dialog-copy">TAGTOG brings your applications together in one place.</p>
      <ul class="guide-steps">
        <li><strong>Choose a workspace</strong><p>Use EMS for events, PMS for projects, or CRM for customer relationships.</p></li>
        <li><strong>Find an application quickly</strong><p>Press Ctrl K, ⌘ K, or / to search. Use the arrow keys to choose a result, then press Enter.</p></li>
        <li><strong>Continue in the application</strong><p>Planning, tasks, and customer tools live in their own workspaces. This portal is your starting point.</p></li>
      </ul>
      <div class="dialog-actions"><button class="primary-button" type="button" data-action="close-dialog" data-autofocus>Got it</button></div>
    `, mobileQuery.matches ? menuButton : trigger);
  }

  function openMenu() {
    if (!mobileQuery.matches) return;
    account.closeMenu();
    focusBeforeMenu = document.activeElement;
    sidebar.inert = false;
    sidebar.classList.add("mobile-open");
    backdrop.hidden = false;
    menuButton.setAttribute("aria-expanded", "true");
    menuButton.setAttribute("aria-label", "Close navigation");
    sidebar.setAttribute("role", "dialog");
    sidebar.setAttribute("aria-modal", "true");
    $(".workspace").inert = true;
    sidebar.querySelector("a, button")?.focus();
    document.body.style.overflow = "hidden";
  }

  function closeMenu(restoreFocus = true) {
    if (!sidebar.classList.contains("mobile-open")) return;
    sidebar.classList.remove("mobile-open");
    backdrop.hidden = true;
    menuButton.setAttribute("aria-expanded", "false");
    menuButton.setAttribute("aria-label", "Open navigation");
    sidebar.removeAttribute("role");
    sidebar.removeAttribute("aria-modal");
    sidebar.inert = mobileQuery.matches;
    $(".workspace").inert = false;
    document.body.style.overflow = "";
    if (restoreFocus && focusBeforeMenu?.isConnected) focusBeforeMenu.focus();
  }

  function updateClock() {
    const now = new Date();
    const zone = { timeZone: "Asia/Jakarta" };
    $("#current-date").textContent = new Intl.DateTimeFormat("en-GB", {
      ...zone, weekday: "long", day: "numeric", month: "long"
    }).format(now);
    $("#current-time").textContent = new Intl.DateTimeFormat("en-GB", {
      ...zone, hour: "2-digit", minute: "2-digit", hour12: false
    }).format(now);
    $("#current-date").dateTime = now.toISOString();
    $("#current-time").dateTime = now.toISOString();
    $("#footer-year").textContent = new Intl.DateTimeFormat("en", {...zone, year:"numeric"}).format(now);
  }

  function setActiveWorkspaceDestination(destination) {
    $$(".main-nav [data-nav]").forEach(item => {
      const active = item.dataset.nav === destination;
      item.classList.toggle("active", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
  }

  document.addEventListener("click", event => {
    const trigger = event.target.closest("[data-open-app], [data-search-app], [data-app-details], [data-action], [data-nav]");
    if (trigger?.matches("[data-open-app]")) return openApplication(trigger.dataset.openApp, trigger);
    if (trigger?.matches("[data-search-app]")) return openApplication(trigger.dataset.searchApp, search);
    if (trigger?.matches("[data-app-details]")) return openApplicationDetails(trigger.dataset.appDetails, trigger);
    const destination = trigger?.dataset.nav;
    if (destination === "home" || destination === "applications") {
      if (nestedWorkspaceView || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      closeMenu();
      clearSearch();
      setActiveWorkspaceDestination(destination);
      if (destination === "home") {
        history.replaceState(null, '', location.pathname + location.search);
        window.scrollTo({ top: 0, behavior: "instant" });
      } else {
        history.replaceState(null, '', '#applications');
        $('#applications').scrollIntoView({ behavior: 'instant', block: 'start' });
        $('#applications-title').setAttribute('tabindex', '-1');
        $('#applications-title').focus({ preventScroll: true });
      }
      return;
    }
    switch (trigger?.dataset.action) {
      case "menu": return sidebar.classList.contains("mobile-open") ? closeMenu() : openMenu();
      case "close-menu": return closeMenu();
      case "guide": return openGuide(trigger);
      case "notifications": return openNotifications(trigger);
      case "profile": return account.showProfile(trigger);
      case "close-dialog": return dialog.close();
      case "clear-search": clearSearch(); search.focus(); return;
    }
    if (!event.target.closest(".search-wrap")) hideSearchResults();
  });

  search.addEventListener("input", () => renderApplications(true));
  search.addEventListener("focus", () => renderApplications(true));
  search.addEventListener("keydown", event => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      if (results.hidden) renderApplications(true);
      const buttons = $$(".search-result");
      if (!buttons.length) return;
      event.preventDefault();
      (event.key === "ArrowDown" ? buttons[0] : buttons.at(-1)).focus();
    }
    if (event.key === "Enter" && search.value.trim()) {
      const application = matchingApplications()[0];
      if (application) {
        event.preventDefault();
        openApplication(application.id, search);
      }
    }
  });

  results.addEventListener("keydown", event => {
    const buttons = $$(".search-result");
    if (!["ArrowDown", "ArrowUp"].includes(event.key) || !buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement);
    const next = (index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next].focus();
  });

  document.addEventListener("keydown", event => {
    if (dialog.open || account.dialogOpen || event.defaultPrevented) return;
    if (sidebar.classList.contains("mobile-open")) {
      if (event.key === "Escape") { event.preventDefault(); closeMenu(); return; }
      if (event.key === "Tab") {
        const focusable = [...sidebar.querySelectorAll("a[href], button:not([disabled]), summary")].filter(el => el.getClientRects().length);
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
      return;
    }

    const typing = event.target.closest("input, textarea, [contenteditable='true']");
    const commandK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
    const slash = event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (commandK || slash) { event.preventDefault(); search.focus(); search.select(); }
    if (event.key === "Escape") {
      if (!results.hidden) { event.preventDefault(); search.focus(); hideSearchResults(); }
      else if (search.value && document.activeElement === search) { clearSearch(); }
    }
  });

  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (focusBeforeDialog?.isConnected) focusBeforeDialog.focus();
    hideSearchResults();
  });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
  backdrop.addEventListener("click", () => closeMenu());
  mobileQuery.addEventListener("change", () => {
    if (!mobileQuery.matches) closeMenu(false);
    sidebar.inert = mobileQuery.matches && !sidebar.classList.contains("mobile-open");
  });

  if (/Mac|iPhone|iPad/.test(navigator.platform)) $("#search-shortcut").textContent = "⌘ K";
  sidebar.inert = mobileQuery.matches;
  function showSessionRetry() {
    const message = $('#workspace-error');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Coba lagi';
    retry.addEventListener('click', loadSession);
    message.replaceChildren('Sesi TAGTOG belum bisa diperiksa. ', retry);
    message.hidden = false;
  }
  async function loadSession() {
    const generation=++sessionGeneration;sessionRequest?.abort();const request=new AbortController();sessionRequest=request;
    try {
      const response=await fetch('/api/session',{cache:'no-store',signal:request.signal}).catch(() => null);
      if(generation!==sessionGeneration)return;
      if (!response || [502, 503, 504].includes(response.status)) {
        showSessionRetry();
        return;
      }
      if(response.status===401){
        account.setSession(null);
        location.assign(nestedWorkspaceView ? '/login?returnTo=' + encodeURIComponent(workspaceReturnTo) : '/login');
        return;
      }
      const data=await response.json();
      if(generation!==sessionGeneration)return;
      if(!response.ok)throw new Error(data.error?.message||'Unable to load your workspace.');
      if (settingsView) {
        const activeTabs = $$('.application-settings-tabs [role="tab"]').map(tab => tab.id.replace('settings-tab-', ''));
        const currentTabs = data.embeddedSettingsApps ?? [];
        const officeUsers = Boolean($('.application-settings-office'));
        if (activeTabs.join(',') !== currentTabs.join(',') || officeUsers !== (data.embeddedSettingsOfficeUsers === true)) {
          location.reload();
          return;
        }
      }
      portalSession=data;
      window.TagtogSyncAlerts?.setSession({available:data.dataSync?.available===true,companyId:data.user.company?.id,userId:data.user.id});
      clearTimeout(packageRefreshTimer);
      const nextBoundary = [data.user.company?.package?.startsAt, data.user.company?.package?.endsAt].map(value => Date.parse(value)).filter(value => Number.isFinite(value) && value > Date.now()).sort((a, b) => a - b)[0];
      if (nextBoundary) packageRefreshTimer = setTimeout(loadSession, Math.min(2147483647, Math.max(1000, nextBoundary - Date.now() + 100)));
      const name=account.setSession(data);
      const managesPackages = data.isTagtogAdmin === true && data.isAdmin !== true;
      const canOpenAdmin = data.isAdmin === true || managesPackages;
      $('.welcome-description').textContent=data.isAdmin?'Kelola kantor, akun, dan paket dari Kantor & Pengguna.':managesPackages?'Buka kantor yang ditangani sesuai izin akunmu.':data.user.company?`Workspace ${data.user.company.name}. Pilih aplikasi untuk melanjutkan pekerjaan kantor.`:'Minta admin menetapkan company akun ini untuk membuka aplikasi kantor.';
      $('#welcome-name').textContent=', '+name.trim().split(/\s+/)[0];
      $('#sidebar-company').textContent=data.isAdmin?'Super Admin TAGTOG':managesPackages?'Admin TAGTOG':data.user.company?.name||'Company belum ditetapkan';
      if(data.user.company&&!canOpenAdmin) $('.welcome-description').textContent='All your applications. All your work. Right here.';
      $('.welcome-copy .eyebrow').lastChild.textContent='WELCOME BACK, '+name.split(' ')[0].toUpperCase();
      $$('nav [data-open-app]').forEach(button=>{button.hidden=!data.apps.some(app=>app.id===button.dataset.openApp);});
      $('#application-nav-group').hidden=data.apps.length===0;
      window.renderTagtogSettingsNavigation(data, data.apps.some(app => app.id === 'ems'));
      $('#access-nav span').textContent=managesPackages?'Kantor yang ditangani':'Kantor & Pengguna';
      $('#access-nav').hidden=!canOpenAdmin;
      $('#platform-admin-nav').hidden=!(data.isAdmin===true&&data.platformAdminManagement===true);
      $('#directory-nav').hidden=data.canReviewDirectory!==true;
      $('#ai-quota-nav').hidden=!data.isAdmin;
      $('#manage-access-link').firstChild.textContent=managesPackages?'Lihat kantor ':'Kantor & Pengguna ';
      $('#manage-access-link').hidden=!canOpenAdmin;
      $('#workspace-details').hidden=canOpenAdmin;
      $('#data-sync-nav').hidden=data.dataSync?.available!==true;
      $('#workspace-nav-label').hidden=!canOpenAdmin&&$('#office-nav').hidden&&$('#directory-nav').hidden&&$('#embedded-settings-nav').hidden&&data.dataSync?.available!==true;
      $('#data-sync-callout').hidden=data.dataSync?.available!==true;
      $('#workspace-error').hidden=true;
      renderPackage();
      renderApplications();
      updateNotificationBadge();
      document.body.dataset.sessionState="ready";
      $("#nav-loading").hidden=true;
    }catch(error){if(generation!==sessionGeneration||error.name==='AbortError')return;window.renderTagtogSettingsNavigation(null,false);portalSession=null;account.setSession(null);window.TagtogSyncAlerts?.setSession(null);clearTimeout(packageRefreshTimer);$('#company-package').hidden=true;$('#company-package').replaceChildren();$('#app-grid').replaceChildren();$('#result-count').textContent='';$('#workspace-error').textContent=error.message;$('#workspace-error').hidden=false;$$('nav [data-open-app]').forEach(button=>{button.hidden=true;});$('#access-nav').hidden=true;$('#platform-admin-nav').hidden=true;$('#office-nav').hidden=true;$('#directory-nav').hidden=true;$('#ai-quota-nav').hidden=true;$('#manage-access-link').hidden=true;$('#data-sync-nav').hidden=true;$('#workspace-nav-label').hidden=true;$('#data-sync-callout').hidden=true;updateNotificationBadge();}
    finally{if(sessionRequest===request){sessionRequest=null;if(document.body.dataset.sessionState==="loading"){document.body.dataset.sessionState="failed";$("#nav-loading").hidden=true;}}}
  }
  const notificationObserver=new MutationObserver(updateNotificationBadge);
  notificationObserver.observe($('#sync-alert-count'),{childList:true,subtree:true,characterData:true});
  window.addEventListener('pagehide',()=>{closeMenu(false);sessionGeneration++;sessionRequest?.abort();sessionRequest=null;clearTimeout(packageRefreshTimer);notificationObserver.disconnect();});
  window.addEventListener('pageshow',event=>{if(event.persisted){notificationObserver.observe($('#sync-alert-count'),{childList:true,subtree:true,characterData:true});document.body.dataset.sessionState='loading';$('#nav-loading').hidden=false;loadSession();}});
  window.addEventListener('focus',loadSession);
  if (directoryView) setActiveWorkspaceDestination("directory");
  else if (settingsView) setActiveWorkspaceDestination("settings");
  else if (location.hash === "#applications") setActiveWorkspaceDestination("applications");
  loadSession();
  updateClock();
  window.setInterval(updateClock, 30000);
})();
