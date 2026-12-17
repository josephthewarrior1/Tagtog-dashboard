(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const dialog = $('office-dialog');
  const form = $('office-form');
  const save = $('office-save');
  const cancel = $('office-cancel');
  const back = $('office-back');
  const appFilters = $('office-app-filters');
  const {staffAccessGrid, staffRoleLabels} = window.tagtogStaffFields;
  const menu = window.createTagtogAccountMenu(document.querySelector('.account-control'), {returnTo: '/office'});
  const pageSize = 12;
  let directory = null;
  let session = null;
  let page = 1;
  let submit = null;
  let submitting = false;

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content != null) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  async function request(url, method = 'GET', body) {
    const response = await fetch(url, {
      method, cache: 'no-store',
      ...(body && {
        headers: {'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken},
        body: JSON.stringify(body),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const code = payload?.error?.code;
      const knownMessage = {
        OFFICE_STAFF_LIMIT_REACHED: 'Batas akun aktif sudah tercapai. Hubungi Admin TAGTOG untuk menambah slot.',
        PACKAGE_INACTIVE: 'Paket kantor belum aktif. Hubungi Admin TAGTOG untuk menambah akun.',
        PASSWORD_UNCHANGED: 'Pilih password yang berbeda dari password staf sebelumnya.',
      }[code];
      const message = response.status === 403 ? 'Akun ini tidak punya izin untuk perubahan tersebut.'
        : knownMessage || (response.status === 409 && method === 'POST' && url === '/api/office/staff' && !code
          ? 'Email ini sudah terdaftar. Minta Admin TAGTOG memeriksa akun yang ada.'
          : typeof payload?.error === 'string' ? payload.error : payload?.error?.message);
      throw Object.assign(new Error(message || 'Permintaan gagal. Coba lagi.'), {status: response.status, code});
    }
    return payload?.data ?? payload;
  }

  function notify(text, kind = '') {
    const message = $('office-message');
    message.textContent = text;
    message.className = 'message ' + kind;
    message.hidden = !text;
  }

  function badges(applications, emptyText) {
    return applications.length ? applications.map(code => element('span', code, 'badge'))
      : [element('span', emptyText, 'badge inactive')];
  }

  function visibleAccess(user) {
    return user.packageAccess?.mode === 'RESTRICTED'
      ? directory.applications.filter(code => user.packageAccess.applications.includes(code)) : directory.applications;
  }

  function canChangeStaff(user) {
    return user.id !== session.user?.id && !user.officeAdmin && user.manageable !== false;
  }

  function renderAccountSlots() {
    const add = $('office-add');
    const message = $('office-account-slots');
    const quota = directory.staffCreation;
    const canCreate = session.officeStaffCreateEnabled !== false;
    add.hidden = !canCreate || quota?.limit === 0;
    add.disabled = !canCreate || (quota?.limit != null && quota.used >= quota.limit);
    message.hidden = canCreate && !quota;
    if (!canCreate) {
      message.textContent = 'Hubungi Admin TAGTOG untuk menambah akun staf.';
      return;
    }
    if (!quota) return;

    if (quota.limit === 0) message.textContent = 'Hubungi Admin TAGTOG untuk menambah akun staf.';
    else if (quota.limit === null) message.textContent = `${quota.used} akun aktif · Tanpa batas slot`;
    else if (add.disabled) message.textContent = `${quota.used} dari ${quota.limit} slot terpakai. Hubungi Admin TAGTOG untuk menambah slot.`;
    else message.textContent = `${quota.used} dari ${quota.limit} slot terpakai`;
  }

  function render() {
    $('office-company').textContent = directory.company.name;
    $('office-sidebar-name').textContent = directory.company.name;
    $('office-breadcrumb').textContent = directory.company.name;
    $('office-apps').replaceChildren(...badges(directory.applications, 'Paket belum aktif'));
    const search = $('office-search').value.trim().toLocaleLowerCase('id');
    const selectedApps = Array.from(appFilters?.querySelectorAll('input:checked') ?? [], input => input.value);
    const matches = directory.users.filter(user => {
      const matchesSearch = [user.fullName, user.email].some(value => value?.toLocaleLowerCase('id').includes(search));
      if (!matchesSearch || !selectedApps.length) return matchesSearch;
      const access = visibleAccess(user);
      return selectedApps.every(code => access.includes(code));
    });
    const last = Math.max(1, Math.ceil(matches.length / pageSize));
    page = Math.min(page, last);
    $('office-count').textContent = `${matches.length} staf`;
    $('office-pagination').hidden = last === 1;
    $('office-prev').disabled = page === 1;
    $('office-next').disabled = page === last;
    $('office-page').textContent = `${page} / ${last}`;
    if (!matches.length) {
      const message = search || selectedApps.length ? 'Tidak ada staf yang cocok dengan filter ini.' : 'Belum ada staf di kantor ini.';
      $('office-users').replaceChildren(element('p', message, 'empty'));
      return;
    }

    const table = element('table');
    const columns = table.createTHead().insertRow();
    ['Nama', 'Status', 'Akses aplikasi', 'Pengaturan'].forEach(name => {
      const header = element('th', name);
      header.scope = 'col';
      columns.append(header);
    });
    const body = table.createTBody();
    for (const user of matches.slice((page - 1) * pageSize, page * pageSize)) {
      const row = body.insertRow();
      row.insertCell().append(element('strong', user.fullName || user.email), element('small', user.email));
      const active = user.status === 'ACTIVE';
      row.insertCell().append(element('span', active ? 'Aktif' : 'Nonaktif', 'badge ' + (active ? 'active' : 'inactive')));
      const access = element('div', null, 'badges');
      access.append(...badges(visibleAccess(user), 'Tanpa akses'));
      row.insertCell().append(access);
      const actions = row.insertCell();
      if (user.officeAdmin) {
        actions.append(element('span', 'Pengelola Akun Kantor', 'badge'));
      }
      if (canChangeStaff(user)) {
        const button = element('button', 'Kelola', 'secondary-button');
        button.type = 'button';
        button.setAttribute('aria-label', 'Kelola ' + (user.fullName || user.email));
        button.addEventListener('click', () => manage(user));
        actions.append(button);
      }
    }
    $('office-users').replaceChildren(table);
  }

  async function refresh() {
    directory = await request('/api/office/staff');
    const selected = new Set(Array.from(appFilters.querySelectorAll('input:checked'), box => box.value));
    const filters = directory.applications.map(code => {
      const label = element('label');
      const box = element('input');
      box.type = 'checkbox';
      box.name = 'application';
      box.value = code;
      box.checked = selected.has(code);
      label.append(box, document.createTextNode(' ' + code));
      return label;
    });
    appFilters.querySelector('.user-app-options').replaceChildren(...filters);
    appFilters.hidden = filters.length === 0;

    window.renderTagtogSettingsNavigation(session, directory.applications.includes('EMS'));
    render();
    $('office-directory').hidden = false;
    renderAccountSlots();
  }

  function field(label, name, type, autocomplete) {
    const wrapper = element('label', null, 'field');
    const input = element('input');
    input.name = name;
    input.type = type;
    input.autocomplete = autocomplete;
    input.required = true;
    wrapper.append(element('span', label), input);
    return { wrapper, input };
  }

  function passwordField(label, name) {
    const { wrapper: fieldLabel, input } = field(label, name, 'password', 'new-password');
    input.id = 'office-' + name;
    input.minLength = 12;
    input.maxLength = 72;

    const toggle = element('button', null, 'office-password-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-label', 'Lihat ' + label.toLowerCase());
    toggle.setAttribute('aria-controls', input.id);
    toggle.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/>
        <circle cx="12" cy="12" r="3"/>
        <path class="office-password-slash" d="m3 3 18 18"/>
      </svg>`;
    function setVisible(visible) {
      input.type = visible ? 'text' : 'password';
      toggle.setAttribute('aria-pressed', String(visible));
    }
    setVisible(false);
    toggle.addEventListener('click', () => setVisible(input.type === 'password'));

    const wrapper = element('div', null, 'office-password-field');
    wrapper.append(fieldLabel, toggle);
    return { wrapper, input, setVisible };
  }

  function open(title, action, content, handler, previousStep = null) {
    submit = handler;
    $('office-dialog-title').textContent = title;
    $('office-dialog-body').replaceChildren(...content);
    $('office-error').hidden = true;
    save.hidden = !handler;
    save.textContent = action || '';
    cancel.textContent = handler ? 'Batal' : 'Tutup';
    back.hidden = !previousStep;
    back.onclick = previousStep;
    save.className = 'primary-button';
    if (!dialog.open) dialog.showModal();
  }

  function applicationAccessFields({ currentMode = 'FOLLOW_PACKAGE', selected = directory.applications } = {}) {
    const modeField = element('label', null, 'field');
    const mode = element('select');
    modeField.append(element('span', 'Akses aplikasi'), mode);
    for (const [value, label] of [['FOLLOW_PACKAGE', 'Ikuti paket kantor'], ['RESTRICTED', 'Pilih aplikasi']]) {
      const option = element('option', label);
      option.value = value;
      mode.append(option);
    }
    mode.value = currentMode;

    const options = element('fieldset', null, 'office-checks');
    options.append(element('legend', 'Aplikasi dalam paket aktif'));
    if (!directory.applications.length) options.append(element('span', 'Belum ada aplikasi aktif.'));
    for (const code of directory.applications) {
      const label = element('label');
      const box = element('input');
      box.type = 'checkbox';
      box.value = code;
      box.checked = selected.includes(code);
      label.append(box, document.createTextNode(code));
      options.append(label);
    }

    const followHint = element('p', directory.applications.length
      ? 'Akun mendapat akses ke ' + directory.applications.join(', ') + ' sesuai paket aktif.'
      : 'Akun bisa masuk ke TAGTOG. Akses aplikasi mengikuti paket saat aktif.', 'office-dialog-copy office-access-hint');
    const update = () => {
      const followsPackage = mode.value === 'FOLLOW_PACKAGE';
      options.hidden = options.disabled = followsPackage;
      followHint.hidden = !followsPackage;
    };
    mode.addEventListener('change', update);
    update();
    return {
      fields: [modeField, options, followHint],
      value: () => ({
        mode: mode.value,
        applications: mode.value === 'RESTRICTED'
          ? [...options.querySelectorAll('input:checked')].map(box => box.value) : [],
      }),
    };
  }

  function roleFields(snapshot, emsOptions) {
    const creating = !snapshot;
    const policy = snapshot?.packageAccess ?? {mode:'RESTRICTED', applications:[]};
    const included = snapshot?.applications ?? directory.applications;
    const apps = Object.keys(staffRoleLabels).filter(code => included.includes(code))
      .map(code => ({
        code, checked:policy.mode === 'FOLLOW_PACKAGE' || policy.applications.includes(code),
        requireRole:true, defaultRole:creating ?
          (code === 'EMS' && directory.loadEmsRoles ? 'WORKSPACE_READER' : directory.roleOptions[code]?.[0]) : undefined,
      }));
    const profiles = snapshot?.profiles ?? apps.map(({code}) => ({
      application:code, state:code === 'EMS' && directory.loadEmsRoles && !emsOptions ? 'unavailable' : 'missing',
      options:code === 'EMS' && emsOptions ? emsOptions :
        (directory.roleOptions[code] || []).map(value => ({code:value, label:staffRoleLabels[code][value]})),
    }));
    const grid = staffAccessGrid(apps,profiles,policy);
    return {
      fields:[grid.view],
      value: () => creating ? {packageAccess:grid.access(),initialRoles:grid.roles()} :
        {...grid.access(),roleChanges:grid.changes(),expectedRevision:snapshot.revision},
    };
  }

  function roleResult(setup, saved, userId) {
    const issues = setup?.profiles?.filter(profile => profile.state !== 'ready') ?? [];
    if (!issues.length && !setup?.pending) return {text:saved};
    const details = issues.map(({application,state}) => {
      if (state === 'review') return 'Minta Admin TAGTOG memeriksa identitas staf di ' + application + '.';
      if (state === 'inactive') return 'Akun ' + application + ' belum aktif.';
      if (state === 'last_admin') return 'Peran ' + application + ' tetap sama. Tetapkan admin ' + application + ' lain di kantor ini terlebih dahulu.';
      if (state === 'conflict') return 'Peran ' + application + ' belum tersimpan. Buka kembali untuk memeriksa peran terbaru.';
      return 'Perubahan peran ' + application + ' belum terkonfirmasi.';
    });
    const done = setup.profiles.filter(p => p.state === 'ready').map(p => p.application);
    const confirmed = done.length ? 'Peran tersimpan di ' + done.join(', ') + '.' : '';
    return {text:[saved === 'Akun staf dibuat.' ? saved : '', confirmed, ...details].filter(Boolean).join(' '),kind:'error',retryStaff:userId};
  }

  function staffSetupMessage(setup, saved) {
    const profiles = setup?.profiles ?? [];
    const messages = [saved];
    for (const {application, state} of profiles) {
      if (state === 'ready') messages.push(`Staf sudah bisa masuk ke ${application}.`);
      if (state === 'review') messages.push(`Admin TAGTOG perlu mengonfirmasi identitas staf di ${application}.`);
      if (state === 'role_pending' && application === 'CRM') messages.push('Staf bisa masuk ke CRM dengan perannya saat ini. Peran PIC CRM bisa diatur oleh Admin CRM.');
      if (state === 'inactive') messages.push(`Profil ${application} belum aktif.`);
      if (state === 'pending') messages.push(`Profil ${application} belum siap.`);
    }
    if (setup?.pending && profiles.every(profile => profile.state === 'ready')) {
      messages.push(profiles.length ? 'Profil aplikasi lain masih perlu disiapkan.' :
        'Profil di aplikasi kantor masih perlu disiapkan.');
    }
    if (profiles.some(profile => profile.state === 'pending')) {
      messages.push('Buka Kelola dan simpan akses lagi untuk mencoba ulang.');
    }
    return messages.join(' ');
  }

  async function create() {
    const name = field('Nama lengkap', 'fullName', 'text', 'name');
    name.input.maxLength = 160;
    const email = field('Email kantor', 'email', 'email', 'off');
    email.input.maxLength = 320;
    const password = field('Password awal', 'password', 'password', 'new-password');
    password.input.minLength = 8;
    const help = element('small', 'Pakai minimal 8 karakter. Bagikan password ke staf melalui jalur privat.');
    help.id = 'office-password-help';
    password.input.setAttribute('aria-describedby', help.id);
    password.wrapper.append(help);
    const chooseApps = directory.supportsPackageAccessOnCreate === true ||
      (directory.supportsPackageAccessOnCreate===undefined && session.officeLoginPath);
    const customRoles = chooseApps && directory.roleOptions && directory.applications.length > 0;
    let emsOptions;
    if (customRoles && directory.loadEmsRoles) {
      const loading = element('p','Memuat peran aplikasi…','office-dialog-copy');
      loading.setAttribute('role','status');
      open('Tambah staf',null,[loading],null);
      try {
        emsOptions = (await request('/api/office/staff/role-options')).options;
      } catch { /* Keep the other apps usable. EMS shows its own unavailable state. */ }
      if (!dialog.open || !loading.isConnected) return;
    }
    const access = !chooseApps ? null : customRoles ? roleFields(null,emsOptions) : applicationAccessFields({ selected: [] });
    open('Tambah staf', 'Buat akun', [
      element('p', 'Akun TAGTOG untuk ' + directory.company.name + '.', 'office-dialog-copy'),
      name.wrapper, email.wrapper, password.wrapper,
      ...(access?.fields ?? []),
    ], async () => {
      if (new TextEncoder().encode(password.input.value).length > 72) {
        throw new Error('Password terlalu panjang. Coba kurangi karakter, terutama emoji atau simbol khusus.');
      }
      const selection = access?.value();
      const created = await request('/api/office/staff', 'POST', {
        fullName: name.input.value.trim(), email: email.input.value.trim(), password: password.input.value,
        ...(customRoles ? selection : selection?.mode === 'RESTRICTED' && {packageAccess:selection}),
      });
      const result = customRoles ? roleResult(created.staffSetup,'Akun staf dibuat.',created.id) :
        {text:staffSetupMessage(created.staffSetup, 'Akun staf dibuat.')};
      const companyId=directory.company?.id;
      return Number.isSafeInteger(companyId) && companyId>0 && created.loginPath==='/login?office='+companyId
        ? {...result,loginPath:created.loginPath} : result;
    });
  }

  async function manage(user) {
    const identity = element('p', [user.fullName, user.email].filter(Boolean).join(' · '), 'office-dialog-copy');
    const actions = [];
    if (session.officeEmsRoleAdminEnabled === true && user.status === 'ACTIVE' && visibleAccess(user).includes('EMS')) {
      const roles = element('a', 'Izin lanjutan EMS', 'secondary-button office-ems-role-link');
      roles.href = '/office/ems/admin/users?staff=' + encodeURIComponent(user.id);
      actions.push(roles);
    }
    if (session.officeStaffPasswordEnabled === true && user.id !== session.user?.id && canChangeStaff(user)) {
      const password = element('button', 'Ubah password', 'secondary-button');
      password.type = 'button';
      password.disabled = user.status !== 'ACTIVE';
      if (password.disabled) password.title = 'Aktifkan akun untuk mengubah password.';
      password.addEventListener('click', () => changeStaffPassword(user));
      actions.push(password);
    }
    const status = element('button', user.status === 'ACTIVE' ? 'Nonaktifkan akun' : 'Aktifkan akun',
      user.status === 'ACTIVE' ? 'danger-button' : 'secondary-button');
    status.type = 'button';
    status.addEventListener('click', () => confirmStatus(user));
    const tools = element('div',null,'office-member-actions');
    tools.append(...actions,status);
    const withRoles = directory.roleOptions && user.status === 'ACTIVE';
    let access;
    if (withRoles) {
      const loading = element('p','Memuat akses dan peran…','office-dialog-copy');
      loading.setAttribute('role','status');
      open('Kelola staf',null,[identity,loading,tools],null);
      try {
        const snapshot = await request('/api/office/staff/' + user.id + '/roles');
        if (!dialog.open || !loading.isConnected) return;
        access = roleFields(snapshot);
      } catch (error) {
        if (!dialog.open || !loading.isConnected) return;
        loading.textContent = error.message;
        const retry = element('button','Muat ulang','secondary-button');
        retry.type = 'button';
        retry.addEventListener('click',() => manage(user));
        loading.after(retry);
        return;
      }
    } else {
      access = applicationAccessFields({
        currentMode: user.packageAccess?.mode === 'RESTRICTED' ? 'RESTRICTED' : 'FOLLOW_PACKAGE',
        selected: visibleAccess(user),
      });
    }
    open('Kelola staf', 'Simpan akses', [identity, ...access.fields, tools], async () => {
      const saved=await request(`/api/office/staff/${user.id}/package-access`, 'PUT', access.value());
      if (withRoles) return roleResult(saved.staffSetup, 'Akses dan peran ' + (user.fullName || user.email) + ' tersimpan.',user.id);
      return staffSetupMessage(saved?.staffSetup, 'Akses aplikasi disimpan.');
    });
  }

  function changeStaffPassword(user) {
    const password = passwordField('Password baru staf', 'new-password');
    const confirmation = passwordField('Konfirmasi password baru', 'confirm-password');
    const identity = element('p', [user.fullName, user.email].filter(Boolean).join(' · '), 'office-dialog-copy');
    const help = element('p', 'Gunakan minimal 12 karakter.', 'form-hint');
    help.id = 'office-reset-password-help';
    password.input.setAttribute('aria-describedby', help.id);

    function showForm() {
      open('Ubah password staf', 'Lanjut', [identity, password.wrapper, confirmation.wrapper, help], review);
      password.input.focus();
    }

    function review() {
      const newPassword = password.input.value;
      if (newPassword.length < 12 || !newPassword.trim()) throw new Error('Gunakan minimal 12 karakter.');
      if (new TextEncoder().encode(newPassword).length > 72) {
        throw new Error('Password terlalu panjang. Kurangi beberapa karakter atau emoji.');
      }
      if (newPassword !== confirmation.input.value) {
        confirmation.input.focus();
        throw new Error('Konfirmasi password baru belum cocok.');
      }
      password.setVisible(false);
      confirmation.setVisible(false);
      open('Konfirmasi perubahan password', 'Ya, ubah password', [
        identity,
        element('p', 'Staf perlu masuk lagi ke TAGTOG dengan password baru.', 'office-dialog-copy'),
      ], async () => {
        try {
          const result = await request(`/api/office/staff/${user.id}/password`, 'PUT', {newPassword});
          if (result?.passwordChanged !== true) throw new Error('Perubahan password belum dapat dikonfirmasi.');
          return 'Password staf diperbarui.';
        } catch (error) {
          showForm();
          throw error;
        } finally {
          password.input.value = confirmation.input.value = '';
        }
      }, showForm);
      back.focus();
      return null;
    }

    showForm();
  }

  function confirmStatus(user) {
    const deactivate = user.status === 'ACTIVE';
    const label = deactivate ? 'Nonaktifkan akun' : 'Aktifkan akun';
    open(label, label, [
      element('p', deactivate ? `${user.email} akan keluar dari sesi TAGTOG dan aplikasi yang terhubung.`
        : `${user.email} bisa masuk lagi dengan akses aplikasi yang sudah diatur.`, 'office-dialog-copy'),
    ], async () => {
      await request(`/api/office/staff/${user.id}/status`, 'PUT', {status: deactivate ? 'INACTIVE' : 'ACTIVE'});
      return deactivate ? 'Akun staf dinonaktifkan.' : 'Akun staf diaktifkan.';
    });
    if (deactivate) save.className = 'danger-button';
    cancel.focus();
  }

  function applyFilters() {
    page = 1;
    render();
  }

  $('office-search').addEventListener('input', applyFilters);
  appFilters?.addEventListener('change', applyFilters);
  $('office-prev').addEventListener('click', () => { page -= 1; render(); });
  $('office-next').addEventListener('click', () => { page += 1; render(); });
  $('office-add').addEventListener('click', create);
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (submitting) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    $('office-dialog-body').replaceChildren();
    submit = back.onclick = null;
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!submit || submitting) return;
    submitting = save.disabled = cancel.disabled = true;
    form.setAttribute('aria-busy','true');
    back.disabled = !back.hidden;
    $('office-error').hidden = true;
    try {
      const result = await submit();
      if (result === null) return;
      const {text,loginPath,kind='success'}=typeof result==='string'?{text:result}:result;
      dialog.close();
      notify(text, kind);
      if (loginPath) {
        const message=$('office-message');
        const login=element('a','Tautan login kantor');
        login.href=loginPath;
        message.append(' ',login);
      }
      try {
        await refresh();
        // Reopen the saved account with fresh revisions. Never repeat account creation.
        const member = result?.retryStaff && directory.users.find(u => u.id === result.retryStaff);
        if (member && member.manageable !== false && member.status === 'ACTIVE') {
          const retry = element('button','Periksa peran lagi','secondary-button');
          retry.type = 'button';
          retry.addEventListener('click', () => manage(member));
          $('office-message').append(' ', retry);
        }
      }
      catch { $('office-directory').hidden = true; $('office-add').disabled = true; notify(text + ' Muat ulang halaman untuk melihat daftar terbaru.', kind); }
    } catch (error) {
      if (['OFFICE_STAFF_LIMIT_REACHED', 'PACKAGE_INACTIVE'].includes(error.code)) {
        await refresh().catch(() => {});
      }
      $('office-error').textContent = error.message;
      $('office-error').hidden = false;
      if (save.textContent === 'Simpan akses' && [502,503,504].includes(error.status)) {
        save.textContent = 'Coba simpan lagi';
      }
    } finally {
      form.removeAttribute('aria-busy');
      submitting = save.disabled = cancel.disabled = back.disabled = false;
    }
  });

  (async () => {
    try {
      session = await request('/api/session');
      $('directory-nav').hidden = session.canReviewDirectory !== true;
      menu.setSession(session);
      await refresh();
    } catch (error) {
      if (error.status === 401) location.replace('/login?returnTo=%2Foffice');
      else notify(error.message, 'error');
    } finally {
      $('office-loading').hidden = true;
    }
  })();
})();
