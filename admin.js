(function(root,factory){
  'use strict';
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.TagtogApplicationAccess=api;
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  const codes=new Set(['PMS','CRM','EMS','EVENT_ADMIN']);
  const id=value=>{const result=Number(value);if(!Number.isSafeInteger(result)||result<=0)throw new TypeError('Invalid application identity');return result;};
  function visibleSystems(systems){if(!Array.isArray(systems))throw new TypeError('Invalid application list');return systems.filter(system=>codes.has(system.code));}
  function selectedSystems(systems,selectedIds){
    visibleSystems(systems);
    if(!Array.isArray(selectedIds))throw new TypeError('Invalid application selection');
    const allowed=new Set(visibleSystems(systems).filter(system=>system.status==='ENABLED').map(system=>id(system.systemId)));
    const selected=new Set(selectedIds.map(id));
    if([...selected].some(value=>!allowed.has(value)))throw new TypeError('An unavailable application cannot be changed');
    const seen=new Set();
    return systems.filter(system=>{
      const value=id(system.systemId);if(seen.has(value))throw new TypeError('Duplicate application identity');seen.add(value);
      return codes.has(system.code)&&system.status==='ENABLED'?selected.has(value):system.hasAccess===true;
    }).map(system=>id(system.systemId));
  }
  async function saveAccess(api,roleId,systems,selectedIds){
    if(typeof api!=='function')throw new TypeError('Invalid access client');
    const endpoint='/api/admin/roles/'+id(roleId)+'/systems';
    return api(endpoint,'PUT',{systemIds:selectedSystems(systems,selectedIds)});
  }
  return Object.freeze({visibleSystems,selectedSystems,saveAccess});
});

(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const platformAdminPath = '/admin/platform-admins';
  const platformAdminPage = window.location.pathname === platformAdminPath;
  const applicationAccess = window.TagtogApplicationAccess;
  const state = { session: null, users: [], roles: [], companies: [], instances: [], platformAdmins: [], appUsers: [], links: [], tab: 'companies', filter: '', companyFilter: 'all', applicationFilters: [], companySearch: '', mappingApp: 'pms', mappingCompany: '' };
  const pageSize = 10;
  const pages = {companies: 1, users: 1, 'platform-admins': 1, 'delegated-staff': 1, roles: 1, links: 1};
  const tabNames = ['companies', 'users', 'roles', 'links'];
  let navigationReady = false;
  let mappingVersion = 0;
  let directoryAccess = null;
  const userDirectory = {view:'all', companies:{}, searches:{}, role:'', status:'', request:null, timer:null};
  const userAppFilters = $('#user-app-filters');
  const dialog = $('#admin-dialog');
  const account = window.createTagtogAccountMenu($('.account-control'), {returnTo: platformAdminPage ? platformAdminPath : '/admin'});
  let dialogVersion = 0;
  let returnFocus = null;
  let fieldSequence = 0;

  const {element, button, check, staffAccessGrid, staffRoleLabels} = window.tagtogStaffFields;
  const numericId = value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('This record has an unsupported ID. Reload the page and try again.');
    return id;
  };
  const recordId = value => String(numericId(value));
  const userName = user => user.fullName || user.name || user.email || `Account ${user.id}`;
  const roleName = role => role.name || role.code || `Role ${role.id}`;
  const dateText = value => value && Number.isFinite(new Date(value).getTime()) ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value)) : '—';
  const isOwnUser = user => String(user.id) === String(state.session?.user?.id);
  const hasPackageAdminAccess = () => state.session?.isTagtogAdmin === true && state.session?.isAdmin !== true;
  const hasAdminAccess = () => state.session?.isAdmin === true || hasPackageAdminAccess();
  const managesPlatformAdmins = () => state.session?.isAdmin === true && state.session.platformAdminManagement === true;
  const packageAdminDefaults = ['VIEW_PACKAGE', 'EDIT_PACKAGE'];
  const currentDelegatedPermissions = () => state.session?.tagtogAdminPermissions ?? packageAdminDefaults;
  const delegatedPermission = code => hasPackageAdminAccess() &&
    Array.isArray(currentDelegatedPermissions()) && currentDelegatedPermissions().includes(code);
  const platformPermissionGroups = [
    { title: 'Paket', actions: [['VIEW_PACKAGE', 'Lihat paket'], ['EDIT_PACKAGE', 'Ubah paket']] },
    { title: 'Anggota kantor', actions: [
      ['VIEW_STAFF', 'Lihat anggota'], ['CREATE_STAFF', 'Tambah staf'],
      ['EDIT_STAFF_APPS', 'Ubah akses aplikasi'], ['EDIT_STAFF_STATUS', 'Aktifkan atau nonaktifkan staf'],
      ['RESET_STAFF_PASSWORD', 'Reset password staf'],
    ] },
  ];
  const platformPermissionLabels = new Map(platformPermissionGroups.flatMap(group => group.actions));

  async function api(path, method = 'GET', body, signal) {
    const mutating = method !== 'GET';
    if (mutating && !state.session?.csrfToken) throw new Error('Your session is unavailable. Reload the portal and sign in again.');
    const provisioning = (method === 'POST' && (path === '/api/admin/users' || path.endsWith('/staff-profiles'))) ||
      (method === 'PUT' && body?.roleChanges);
    const timeout = AbortSignal.timeout(provisioning ? 60000 : 20000);
    const response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', signal: signal ? AbortSignal.any([signal,timeout]) : timeout,
      headers: { Accept: 'application/json', ...(mutating ? { 'Content-Type': 'application/json', 'X-CSRF-Token': state.session.csrfToken } : {}) },
      ...(mutating ? { body: JSON.stringify(body ?? {}) } : {})
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) throw Object.assign(new Error('Your session has expired. Sign in again, then reload this page.'),{status:401});
      const message = typeof data?.error?.message === 'string' ? data.error.message : typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : `The request could not be completed (HTTP ${response.status}).`;
      const error = new Error(message.slice(0, 500));
      error.status = response.status;
      error.code = data?.error?.code;
      if (error.code === 'TAGTOG_PERMISSION_REQUIRED' && path.startsWith('/api/tagtog-admin/') && hasPackageAdminAccess()) {
        void refreshDelegatedPermissions().catch(() => {});
      }
      throw error;
    }
    return data;
  }
  async function refreshDelegatedPermissions() {
    const previous = currentDelegatedPermissions();
    const session = await api('/api/session');
    state.session = session;
    if (JSON.stringify(previous) !== JSON.stringify(currentDelegatedPermissions())) renderCompanies();
  }
  function notify(message, kind = 'success') {
    const target = $('#page-message');
    target.className = 'message ' + kind;
    target.textContent = message;
    target.hidden = false;
  }
  function failure(error) { notify(error instanceof Error ? error.message : 'The request could not be completed.', 'error'); }
  function empty(message) { return element('div', { class: 'empty' }, message); }
  function badge(text, className = '') { return element('span', { class: 'badge ' + className }, text); }
  function table(headers, rows) {
    return element('table', { role: 'table' },
      element('thead', { role: 'rowgroup' }, element('tr', { role: 'row' }, headers.map(title => element('th', { scope: 'col', role: 'columnheader' }, title)))),
      element('tbody', { role: 'rowgroup' }, rows));
  }
  function pageRecords(name, records, render, {total=records.length, limit=pageSize, paged=false}={}) {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = pages[name] = Math.min(pages[name], totalPages);
    const start = (page - 1) * limit;
    const end = Math.min(start + limit, total);
    const pager = $(`#${name}-pagination`);
    pager.hidden = totalPages === 1;
    if (pager.hidden) {
      pager.replaceChildren();
      return records;
    }
    let summary = pager.querySelector('.pagination-range');
    if (!summary) {
      summary = element('p', { class: 'pagination-range', role: 'status' });
      pager.append(summary);
    }
    summary.textContent = `${start + 1}–${end} dari ${total}`;

    function navigate(target, direction) {
      if (target === page) return;
      closeRecordActions();
      pages[name] = target;
      render();
      const arrow = direction && pager.querySelector(`[data-page-arrow="${direction}"]:not(:disabled)`);
      const active = [...pager.querySelectorAll('[aria-current="page"]')].find(control => control.getClientRects().length);
      (arrow || active)?.focus({preventScroll: true});
    }
    function pageArrow(direction, title, target, disabled) {
      const control = element('button', {
        type: 'button', class: 'pagination-button', 'aria-label': title, 'data-page-arrow': direction, disabled,
      }, element('span', { class: 'pagination-chevron', 'aria-hidden': 'true' }));
      control.addEventListener('click', () => navigate(target, direction));
      return control;
    }
    function numberButtons(numbers, className) {
      const strip = element('div', { class: 'pagination-numbers ' + className });
      numbers.forEach((number, index) => {
        if (index && number - numbers[index - 1] > 1) {
          strip.append(element('span', { class: 'pagination-gap', 'aria-hidden': 'true' }, '…'));
        }
        const control = button(String(number), () => navigate(number), 'pagination-button');
        control.setAttribute('aria-label', `Halaman ${number}`);
        if (number === page) control.setAttribute('aria-current', 'page');
        strip.append(control);
      });
      return strip;
    }
    const windowStart = Math.max(2, Math.min(page - 1, totalPages - 3));
    const desktop = totalPages <= 5
      ? Array.from({length: totalPages}, (_, index) => index + 1)
      : [1, windowStart, windowStart + 1, windowStart + 2, totalPages];
    const compact = totalPages <= 3 ? desktop : [1, Math.min(totalPages - 1, Math.max(2, page)), totalPages];
    pager.querySelector('.pagination-controls')?.remove();
    pager.append(element('div', { class: 'pagination-controls' },
      pageArrow('previous', 'Sebelumnya', page - 1, page === 1),
      numberButtons(desktop, 'pagination-numbers-wide'),
      numberButtons(compact, 'pagination-numbers-compact'),
      pageArrow('next', 'Berikutnya', page + 1, page === totalPages)));
    return paged ? records : records.slice(start, end);
  }
  function field(title, tag = 'input', attributes = {}, children = []) {
    const id = 'admin-field-' + ++fieldSequence;
    const input = element(tag, { id, ...attributes }, children);
    return { input, view: element('label', { class: 'field', for: id }, element('span', {}, title), input) };
  }
  function closeDialog() { dialog.close(); }
  function openDialog(title, intro, content, {wide = false, packageForm = false} = {}) {
    if (!dialog.open) returnFocus = document.activeElement;
    const version = ++dialogVersion;
    dialog.classList.toggle('wide', wide);
    dialog.classList.toggle('package-dialog', packageForm);
    const heading = element('h2', { id: 'dialog-title' }, title);
    const description = element('p', { class: 'dialog-intro' }, intro);
    const header = packageForm ? [element('div', { class: 'package-dialog-header' }, heading, description)] : [heading, description];
    $('#dialog-content').replaceChildren(...header, content);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    dialog.querySelector('input:not([type=checkbox]), select, button')?.focus({preventScroll: true});
    return version;
  }
  function wireForm(form, work, feedback = form) {
    const error = element('p', { class: 'form-error', role: 'alert', tabindex: -1 });
    feedback.append(error);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (form.getAttribute('aria-busy') === 'true') return;
      error.textContent = '';
      form.setAttribute('aria-busy', 'true');
      const controls = [...form.querySelectorAll('button')];
      const wasDisabled = controls.map(control => control.disabled);
      controls.forEach(control => control.disabled = true);
      try { await work(); }
      catch (problem) {
        error.textContent = problem instanceof Error ? problem.message : 'The request could not be completed.';
        if (feedback !== form) error.focus();
      }
      finally { form.removeAttribute('aria-busy'); controls.forEach((control, index) => control.disabled = wasDisabled[index]); }
    });
  }
  function formActions(label = 'Save changes', cancel = 'Cancel', onCancel = closeDialog) {
    return element('div', { class: 'form-actions' }, button(cancel, onCancel), element('button', { type: 'submit', class: 'primary-button' }, label));
  }

  const packageState = value => ({ ACTIVE: 'Aktif', SCHEDULED: 'Belum mulai', EXPIRED: 'Masa aktif habis', SUSPENDED: 'Ditangguhkan' }[value?.effectiveStatus] || 'Belum ada paket');
  const packageDate = value => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }).format(new Date(value)) + ' WIB' : '—';
  // datetime-local has no timezone. These conversions always use WIB, including on computers set to another zone.
  const wibInput = value => Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value) + 7 * 3600000).toISOString().slice(0, 23).replace(/\.000$/, '') : '';
  const wibInstant = value => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value)) throw new Error('Isi tanggal dan waktu yang valid dalam WIB.');
    const parsed = new Date(value + '+07:00');
    if (!Number.isFinite(parsed.getTime())) throw new Error('Isi tanggal dan waktu yang valid dalam WIB.');
    return parsed.toISOString();
  };
  function durationEnd(start, count, unit) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Durasi harus berupa angka bulat minimal 1.');
    const base = new Date(wibInstant(start));
    if (unit === 'days') return new Date(base.getTime() + count * 86400000).toISOString();
    const local = new Date(base.getTime() + 7 * 3600000);
    const months = local.getUTCFullYear() * 12 + local.getUTCMonth() + count * (unit === 'years' ? 12 : 1);
    const year = Math.floor(months / 12), month = months % 12;
    const day = Math.min(local.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    return new Date(Date.UTC(year, month, day, local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()) - 7 * 3600000).toISOString();
  }

  const emsStaffSetupBusy = setup => ['queued', 'running'].includes(setup?.state);
  function emsStaffSetupMessage(setup) {
    if (emsStaffSetupBusy(setup)) {
      return setup.total > 0 ? `Menyiapkan akses EMS ${setup.processed} dari ${setup.total} staf.` : 'Sedang menyiapkan akses EMS untuk staf.';
    }
    if (setup.state === 'cancelled') return 'Penyiapan akses EMS dihentikan karena paket berubah.';
    if (setup.state === 'completed' && setup.ready === 0 && setup.inactive === 0) return 'Belum ada staf yang berhak mengakses EMS pada paket ini.';
    return setup.ready > 0 ? `Akses EMS siap untuk ${setup.ready} staf.` : 'Akses staf ke EMS belum selesai disiapkan.';
  }

  function showEmsStaffSetup(company, version, panel, initial) {
    const area = hasPackageAdminAccess() ? 'tagtog-admin' : 'admin';
    const path = `/api/${area}/companies/${recordId(company.id)}/ems-staff-setup`;
    const current = () => dialog.open && version === dialogVersion && panel.isConnected;
    let timer;
    async function load(method = 'GET') {
      clearTimeout(timer);
      if (!current()) return;
      panel.querySelectorAll('button').forEach(control => control.disabled = true);
      try {
        const setup = await api(path, method);
        if (current()) render(setup,false);
      } catch {
        if (current()) panel.replaceChildren(
          element('p', {}, 'Status akses EMS belum dapat dimuat.'),
          button('Muat ulang status EMS', () => load(), 'text-button'));
      }
    }
    function render(setup, initialLoad) {
      panel.hidden = !setup && !initialLoad;
      if (!setup) {
        panel.replaceChildren(
          initialLoad ? button('Periksa akses EMS seluruh staf', () => load('POST'), 'text-button') : null);
        return;
      }
      const details = [];
      if (setup.review) details.push(`${setup.review} identitas staf perlu dikonfirmasi`);
      if (setup.conflict) details.push(`${setup.conflict} tautan perlu diperiksa`);
      if (setup.inactive) details.push(`${setup.inactive} profil EMS nonaktif`);
      const incomplete = setup.pending + setup.unavailable + setup.total - setup.processed;
      if (incomplete > 0) details.push(`${incomplete} akses belum siap`);
      panel.replaceChildren(
        element('p', { role: 'status' }, emsStaffSetupMessage(setup), details.length ? ' ' + details.join('. ') + '.' : ''),
        !hasPackageAdminAccess() && (setup.review || setup.conflict || setup.inactive) ? button('Lihat staf kantor', () => {
          closeDialog();
          showCompanyMembers(company);
        }, 'text-button') : null,
        setup.state === 'partial' && (incomplete > 0 || setup.total === 0) ?
          button('Ulangi penyiapan EMS', () => load('POST'), 'text-button') : null);
      if (emsStaffSetupBusy(setup)) timer = setTimeout(() => load(), 1500);
    }
    render(initial,true);
  }

  async function editCompanyPackage(company) {
    const area = hasPackageAdminAccess() ? 'tagtog-admin' : 'admin';
    const path = `/api/${area}/companies/${recordId(company.id)}/package`;
    const loading = element('p', { class: 'package-dialog-loading', role: 'status' }, 'Memuat paket…');
    const version = openDialog('Atur paket kantor', company.name, loading, {wide: true, packageForm: true});
    try {
      const response = await api(path);
      const current = response && Object.prototype.hasOwnProperty.call(response, 'data') ? response.data : response;
      if (!dialog.open || version !== dialogVersion) return;
      const initialStart = current?.startsAt || new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
      const name = field('Nama paket', 'input', { required: true, maxlength: 120, value: current?.name || '', placeholder: 'Contoh: Paket operasional', autocomplete: 'off' });
      const status = field('Status paket', 'select', { value: current?.status || 'ACTIVE' }, [element('option', { value: 'ACTIVE' }, 'Aktif sesuai masa berlaku'), element('option', { value: 'SUSPENDED' }, 'Ditangguhkan')]);
      const startsAt = field('Mulai (WIB / UTC+7)', 'input', { type: 'datetime-local', required: true, step: 'any', value: wibInput(initialStart) });
      const mode = field('Atur masa aktif', 'select', { value: current ? 'custom' : 'duration' }, [element('option', { value: 'duration' }, 'Hitung durasi dari tanggal mulai'), element('option', { value: 'custom' }, 'Pilih tanggal berakhir sendiri')]);
      const count = field('Lama paket', 'input', { type: 'number', min: 1, max: 36500, step: 1, value: 1, required: true, inputmode: 'numeric' });
      const unit = field('Satuan', 'select', { value: 'months' }, [element('option', { value: 'days' }, 'Hari'), element('option', { value: 'months' }, 'Bulan'), element('option', { value: 'years' }, 'Tahun')]);
      const endsAt = field('Berakhir (WIB / UTC+7)', 'input', { type: 'datetime-local', required: true, step: 'any', value: wibInput(current?.endsAt || durationEnd(startsAt.input.value, 1, 'months')) });
      const choices = ['CRM', 'PMS', 'EMS'].map(code => ({ code, ...check(code, current?.applications?.includes(code) === true, { CRM: 'Relasi pelanggan', PMS: 'Proyek dan tugas', EMS: 'Event dan peserta' }[code]) }));
      const managed = state.session?.officeSetup && state.instances.find(item=>item.companyId===company.id && item.managedSetup);
      const changes = element('div',{class:'package-upgrade-note',role:'status',hidden:true});
      function describeChanges() {
        const previous = current?.applications || [];
        const first = [], restored = [], removed = [];
        for (const {code,input} of choices) {
          if (input.checked && !previous.includes(code)) {
            (managed.apps.some(app=>app.id===code.toLowerCase()) ? restored : first).push(code);
          } else if (!input.checked && previous.includes(code)) removed.push(code);
        }
        const notes=[];
        if (first.length) notes.push('Portal akan menyiapkan ' + first.join(' dan ') + '. Admin Kantor pertama akan mendapat peran ' + first.map(code=>setupLabels[code]).join(' dan ') + '.');
        if (restored.length) notes.push(restored.join(' dan ') + ' akan menggunakan kembali data dan peran yang tersimpan.');
        if (removed.length) notes.push('Akses ' + removed.join(' dan ') + ' akan ditutup untuk semua anggota. Data tetap tersimpan.');
        changes.hidden=!notes.length;
        changes.replaceChildren(...notes.map(note=>element('p',{},note)));
      }
      if (managed) choices.forEach(choice=>choice.input.addEventListener('change',describeChanges));
      const durationFields = element('div', { class: 'package-duration' }, count.view, unit.view);
      const preview = element('p', { class: 'package-preview', 'aria-live': 'polite' });
      const emsStatus = element('div', { class: 'package-preview', hidden: true });
      const reload = button('Muat ulang paket terbaru', () => editCompanyPackage(company));
      reload.hidden = true;
      const sync = () => {
        const calculate = mode.input.value === 'duration';
        count.input.max = { days: 36500, months: 1200, years: 100 }[unit.input.value];
        durationFields.hidden = !calculate;
        count.input.disabled = !calculate;
        unit.input.disabled = !calculate;
        endsAt.input.readOnly = calculate;
        try {
          if (calculate) endsAt.input.value = wibInput(durationEnd(startsAt.input.value, Number(count.input.value), unit.input.value));
          const start = wibInstant(startsAt.input.value), end = wibInstant(endsAt.input.value);
          preview.textContent = Date.parse(end) > Date.parse(start) ? `${packageDate(start)} → ${packageDate(end)}. Akses berakhir tepat pada waktu ini.` : 'Tanggal berakhir harus sesudah tanggal mulai.';
        } catch { preview.textContent = 'Lengkapi tanggal mulai dan durasi paket.'; }
      };
      [startsAt.input, mode.input, count.input, unit.input, endsAt.input].forEach(input => input.addEventListener('input', sync));
      const now = button('Mulai sekarang', () => { startsAt.input.value = wibInput(new Date(Math.floor(Date.now() / 60000) * 60000).toISOString()); sync(); }, 'text-button');
      const fields = element('div', { class: 'package-dialog-body' },
        element('div', { class: 'package-form-grid' }, name.view, status.view),
        element('fieldset', {}, element('legend', {}, 'Aplikasi dalam paket'), element('div', { class: 'checkbox-list package-app-options' }, choices.map(choice => choice.view))),
        managed ? changes : null, emsStatus,
        element('p', { class: 'form-hint' }, 'Akses mengikuti paket dan izin akun. Kosongkan pilihan untuk menutup semua akses aplikasi.'),
        element('div', { class: 'package-form-grid' },
          element('div', { class: 'package-start-field' }, startsAt.view, now), mode.view),
        durationFields, endsAt.view, preview,
        element('p', { class: 'form-hint' }, 'Perubahan paket berlaku untuk semua anggota.'),
        reload);
      const form = element('form', { class: 'package-edit-form' }, fields,
        element('div', { class: 'package-dialog-footer' }, formActions('Simpan paket', 'Batal')));
      wireForm(form, async () => {
        const start = wibInstant(startsAt.input.value), end = wibInstant(endsAt.input.value);
        if (Date.parse(end) <= Date.parse(start)) throw new Error('Tanggal berakhir harus sesudah tanggal mulai.');
        let saved;
        try {
          saved = await api(path, 'PUT', { name: name.input.value.trim(), status: status.input.value, applications: choices.filter(choice => choice.input.checked).map(choice => choice.code), startsAt: start, endsAt: end, expectedVersion: current?.version ?? 0 });
        } catch (error) {
          if (error.status === 409) {
            reload.hidden = false;
            throw new Error('Paket sudah diubah administrator lain. Muat ulang paket terbaru, lalu periksa kembali perubahanmu.');
          }
          throw error;
        }
        if (state.session?.officeSetup && saved?.officeSetup) {
          recentSetupId=company.id;
          recentSetupLabel='Paket diperbarui';
          pages.companies=1;
          showOfficeSetup(saved.officeSetup);
          return;
        }
        const setup = saved?.emsStaffSetup;
        closeDialog();
        notify(`Paket ${company.name} disimpan.` + (setup ? ' ' + emsStaffSetupMessage(setup) : ''));
        if (setup) $('#page-message').append(' ', button('Lihat status EMS', () => editCompanyPackage(company), 'text-button'));
        await reloadBase().catch(failure);
      }, fields);
      loading.replaceWith(form);
      const emsConfigured = state.instances.some(instance => instance.companyId === company.id &&
        instance.apps.some(app => app.id === 'ems' && app.available === true));
      if ((hasPackageAdminAccess() || (applicationOwnedPermissions() && packageAccessPolicy() && emsConfigured)) &&
          current?.active === true && current.applications?.includes('EMS')) {
        showEmsStaffSetup(company, version, emsStatus, current.emsStaffSetup);
      }
      sync();
      name.input.focus({preventScroll: true});
    } catch (error) {
      if (dialog.open && version === dialogVersion) {
        loading.replaceWith(element('div', { class: 'package-dialog-loading' }, element('p', { class: 'form-error', role: 'alert' }, error.message)));
      }
    }
  }

  async function showDelegatedPackage(company) {
    const content = element('div', { role: 'status' }, 'Memuat paket…');
    const version = openDialog('Lihat paket', company.name, content);
    try {
      const plan = await api('/api/tagtog-admin/companies/' + recordId(company.id) + '/package');
      if (!dialog.open || version !== dialogVersion) return;
      content.removeAttribute('role');
      content.replaceChildren(plan ? element('dl', { class: 'directory-details' },
        detailItem('Nama paket', plan.name),
        detailItem('Status', badge(packageState(plan), plan.active ? 'active' : 'unassigned')),
        detailItem('Aplikasi', plan.applications?.join(', ') || 'Tanpa akses'),
        detailItem('Mulai', packageDate(plan.startsAt)),
        detailItem('Aktif sampai', packageDate(plan.endsAt))) : empty('Kantor ini belum memiliki paket.'),
      element('div', { class: 'directory-actions' }, button('Tutup', closeDialog)));
    } catch (error) {
      if (dialog.open && version === dialogVersion) content.replaceChildren(element('p', { role: 'alert', class: 'form-error' }, error.message));
    }
  }

  const managedAppRoles = new Set(['TAGTOG_APP_PMS', 'TAGTOG_APP_EMS', 'TAGTOG_APP_CRM']);
  const packageApplications = ['CRM', 'PMS', 'EMS'];
  const accountAppSettings = () => state.session?.accountApplicationSettings === true;
  const packageAccessPolicy = () => state.session?.packageAccessPolicy === true;
  const pmsOnboardingCompany = () => state.session?.pmsStaffOnboardingCompanyId;
  const ordinaryRole = role => role.code !== 'TAGTOG_ADMIN' && (!accountAppSettings() || !managedAppRoles.has(role.code));
  const isTagtogAdminAccount = user => (user.roles || []).some(role => (typeof role === 'string' ? role : role?.code) === 'TAGTOG_ADMIN');
  const platformUser = user => user.platformAdmin === true || isTagtogAdminAccount(user) || (user.roles || []).some(role => role.code === 'SUPER_ADMIN');

  const permissionApps = ['pms', 'crm', 'ems'];
  const centralPermissions = () => state.session?.centralPermissions === true;
  const centralAccountManagement = () => state.session?.centralAccountManagement === true;
  const applicationOwnedPermissions = () => state.session?.applicationOwnedPermissions === true;
  const portalStaffDirectory = () => centralAccountManagement() || applicationOwnedPermissions();
  const canEditCentralPermissions = user => centralPermissions() && !!user.company?.id && !isOwnUser(user) && !platformUser(user);

  function permissionRecord(record) {
    const invalid = () => new Error('Format izin aplikasi tidak dapat dibaca.');
    if (!record || typeof record.version !== 'string' || !record.version ||
        !Array.isArray(record.fields) || !record.values ||
        typeof record.values !== 'object' || Array.isArray(record.values)) throw invalid();
    const keys = new Set();
    const fields = record.fields.map(field => {
      if (!field || typeof field.key !== 'string' || !field.key || keys.has(field.key) ||
          typeof field.label !== 'string' || !['select', 'multi', 'toggle', 'text'].includes(field.type) ||
          !Object.hasOwn(record.values, field.key)) throw invalid();
      keys.add(field.key);
      const value = record.values[field.key];
      const validValue = field.type === 'select' || field.type === 'text' ? typeof value === 'string'
        : field.type === 'toggle' ? typeof value === 'boolean'
        : Array.isArray(value) && value.every(option => typeof option === 'string') && new Set(value).size === value.length;
      if (!validValue) throw invalid();
      const options = new Map();
      if (field.type === 'select' || field.type === 'multi') {
        if (field.options !== undefined && !Array.isArray(field.options)) throw invalid();
        for (const option of field.options || []) {
          if (!option || typeof option.value !== 'string' || typeof option.label !== 'string' ||
              options.has(option.value)) throw invalid();
          options.set(option.value, option);
        }
        for (const selected of field.type === 'multi' ? value : [value]) {
          if (!options.has(selected)) options.set(selected, { value: selected, label: selected || 'Belum dipilih', currentOnly: true });
        }
      }
      return { ...field, readOnly: record.readOnly === true || field.readOnly === true, value, options: [...options.values()] };
    });
    if (Object.keys(record.values).some(key => !keys.has(key))) throw invalid();
    return { version: record.version, fields };
  }

  function permissionControl(spec, changed) {
    const baseline = spec.value;
    const hints = [typeof spec.hint === 'string' ? spec.hint : '', spec.readOnly ? 'Hanya bisa dilihat.' : ''].filter(Boolean);
    const hint = hints.length ? element('p', { class: 'form-hint permission-hint' }, hints.join(' ')) : null;
    const section = content => element('section', { class: 'permission-field' }, content, hint);
    if (spec.type === 'text') {
      const control = field(spec.label, 'input', { value: baseline, maxlength: spec.maxLength || 255, readonly: spec.readOnly });
      control.input.addEventListener('input', changed);
      return {view:section(control.view),value:()=>control.input.value};
    }
    if (spec.type === 'toggle') {
      const control = check(spec.label, baseline);
      control.input.disabled = spec.readOnly;
      control.input.addEventListener('change', changed);
      return { view: section(control.view), value: () => spec.readOnly ? baseline : control.input.checked };
    }
    if (spec.type === 'select') {
      const control = field(spec.label, 'select', { value: baseline, disabled: spec.readOnly }, spec.options
        .filter(option => option.currentOnly !== true || option.value === baseline)
        .map(option => element('option', {
          value: option.value, disabled: option.currentOnly === true || option.readOnly === true,
        }, option.label)));
      control.input.addEventListener('change', changed);
      return { view: section(control.view), value: () => spec.readOnly ? baseline : control.input.value };
    }

    const selected = new Set(baseline);
    const list = element('div', { class: 'permission-option-list' });
    const matches = element('p', { class: 'form-hint permission-empty', role: 'status', hidden: true }, 'Tidak ada pilihan yang cocok.');
    const available = spec.options.filter(option => option.currentOnly !== true || selected.has(option.value));
    const choices = available.map(option => {
      const control = check(option.label, selected.has(option.value), option.currentOnly === true ? 'Pilihan saat ini' : '');
      control.input.value = option.value;
      control.input.disabled = spec.readOnly || option.readOnly === true;
      control.input.addEventListener('change', () => {
        if (control.input.checked) selected.add(option.value);
        else selected.delete(option.value);
        changed();
      });
      return { view: control.view, searchText: option.label.toLocaleLowerCase() };
    });
    list.append(...choices.map(choice => choice.view));
    const search = choices.length > 8 ? field('Cari pilihan ' + spec.label, 'input', {
      type: 'search', autocomplete: 'off', placeholder: 'Cari pilihan',
    }) : null;
    search?.input.addEventListener('input', () => {
      const query = search.input.value.trim().toLocaleLowerCase();
      for (const choice of choices) choice.view.hidden = !choice.searchText.includes(query);
      matches.hidden = choices.some(choice => !choice.view.hidden);
    });
    search?.input.addEventListener('keydown', event => {
      if (event.key === 'Enter') event.preventDefault();
    });
    const group = element('fieldset', {}, element('legend', {}, spec.label), search?.view,
      choices.length ? list : element('p', { class: 'form-hint permission-empty' }, 'Belum ada pilihan.'), matches);
    return { view: section(group), value: () => [...selected] };
  }

  const samePermissionValue = (before, after) => Array.isArray(before)
    ? Array.isArray(after) && after.length === before.length && after.every(item => before.includes(item))
    : before === after;

  function permissionPath(user) {
    return '/api/admin/companies/' + recordId(user.company.id) + '/users/' + recordId(user.id) + '/permissions';
  }

  function editCentralPermissions(user, entry={}) {
    if (!canEditCentralPermissions(user)) return;
    const path = permissionPath(user);
    const direct = permissionApps.includes(entry.app);
    const projectView = direct && entry.app === 'pms' && entry.focusField === 'addProject';
    const directTitle = () => {
      if (entry.section === 'account') return (linked ? 'Edit user ' : 'Siapkan akun ') + entry.app.toUpperCase();
      if (entry.focusField === 'allowedEventIds') return 'Event Access';
      if (entry.focusField === 'checkpointIds') return 'Checkpoint scanner';
      if (entry.app === 'pms') return projectView ? 'Project Roles' : 'System Roles';
      return 'Roles';
    };
    const chooser = element('div', { class: 'permission-apps', role: 'group', 'aria-label': 'Pilih aplikasi', hidden: true });
    const accountTab = button('Akun aplikasi', () => loadApp(activeApp,'account'),'permission-app-button');
    const roleTab = button('Role & izin', () => loadApp(activeApp,'permissions'),'permission-app-button');
    const sections = element('div',{class:'permission-sections',role:'group','aria-label':'Pengaturan pengguna aplikasi',hidden:true},accountTab,roleTab);
    const feedback = element('div', { class: 'permission-feedback', 'aria-live': 'polite' });
    const fields = element('fieldset', { class: 'permission-fields', 'aria-label': 'Role dan izin' });
    const back = button(entry.app ? 'Tutup' : 'Kembali', () => entry.app ? closeDialog() : showUserInfo(user));
    const save = element('button', { type: 'submit', class: 'primary-button', hidden: true }, 'Simpan izin');
    const form = element('form', { class: 'package-edit-form permission-editor' + (direct ? ' native-user-editor' : '') },
      element('div', { class: 'package-dialog-body permission-body' }, chooser, sections, feedback, fields),
      element('div', { class: 'package-dialog-footer' }, element('div', { class: 'form-actions' }, back, save)));
    const version = openDialog(direct ? entry.app.toUpperCase() : centralAccountManagement() ? 'Akun & izin aplikasi' : 'Role & izin aplikasi', userName(user) + ' · ' + (user.company.name || 'Company'), form, { packageForm: true });
    const isCurrent = () => dialog.open && dialogVersion === version;
    let activeApp = null;
    let resource = 'permissions';
    let linked = false;
    let revision = 0;
    let documentState = null;
    let controls = [];
    let linkTools = [];
    let saving = false;
    let stale = false;
    const appButtons = [];

    function status(message, retry, isError = false) {
      feedback.replaceChildren(element('p', { class: isError ? 'form-error' : 'permission-message', role: isError ? 'alert' : 'status' }, message));
      if (retry) feedback.append(button(retry.label, retry.action));
    }

    function dirty() {
      return documentState?.fields.some((spec, index) => !spec.readOnly &&
        !samePermissionValue(spec.value, controls[index].value())) === true;
    }

    function updateControls() {
      form.setAttribute('aria-busy', String(saving));
      save.hidden = !documentState?.fields.some((spec,index) => !spec.readOnly && controls[index]?.view);
      save.disabled = saving || stale || !dirty();
      save.textContent = saving ? 'Menyimpan…' : resource === 'account' ? 'Simpan akun aplikasi' : 'Simpan izin';
      fields.disabled = saving || stale;
      back.disabled = saving;
      accountTab.disabled = saving || resource === 'account';
      roleTab.disabled = saving || !linked || resource === 'permissions';
      accountTab.setAttribute('aria-pressed',String(resource === 'account'));
      roleTab.setAttribute('aria-pressed',String(resource === 'permissions'));
      for (const tool of linkTools) tool.disabled = saving || stale || dirty();
      for (const item of appButtons) {
        item.button.disabled = saving || !item.app.enabled;
        item.button.setAttribute('aria-pressed', String(item.app.id === activeApp));
      }
    }

    function isRelevantField(spec) {
      if (resource === 'account') {
        if (linked && spec.key === 'accountAction' && spec.value === 'keep' &&
            spec.options.every(option => ['keep','sync','unlink'].includes(option.value))) return false;
        return !(linked && spec.key === 'binding' && (spec.readOnly || spec.options.length === 1));
      }
      if (!direct || !entry.focusField || !documentState.fields.some(item => item.key === entry.focusField)) return true;
      if (projectView) return spec.key.startsWith('projectRole_') || ['addProject','initialProjectRole'].includes(spec.key);
      if (activeApp === 'ems' && ['nativeRoles','canCreateEvents'].includes(entry.focusField)) {
        return ['nativeRoles','canCreateEvents'].includes(spec.key);
      }
      return spec.key === entry.focusField;
    }

    function accountLinkTools(action) {
      if (action.readOnly) return null;
      const actions = action.options.filter(opt => ['sync','unlink'].includes(opt.value) && !opt.readOnly && !opt.currentOnly);
      if (!actions.length) return null;
      const details = element('details', {class:'permission-link-tools'}, element('summary',{},'Tautan akun'));
      for (const opt of actions) {
        const sync = opt.value === 'sync';
        const appName = activeApp.toUpperCase();
        const prompt = sync
          ? 'Samakan nama dan email akun ' + appName + ' dengan profil TAGTOG milik ' + userName(user) + '?'
          : 'Lepas tautan ' + userName(user) + ' dari ' + appName + '? Pengguna akan kehilangan akses lewat TAGTOG. Akun dan data di aplikasi tetap tersimpan.';
        const tool = button(sync ? 'Samakan profil' : 'Lepas tautan', () => {
          if (!saving && !stale && !dirty() && window.confirm(prompt)) saveDocument(opt.value);
        }, 'text-button');
        linkTools.push(tool);
        details.append(tool);
      }
      return details;
    }

    function paintDocument(data) {
      linked = resource === 'account' ? data.linked === true : true;
      documentState = permissionRecord(data);
      linkTools = [];
      if (direct) $('#dialog-title').textContent = directTitle();
      controls = documentState.fields.map(spec => {
        if (!isRelevantField(spec)) return {view:null,value:()=>spec.value};
        if (activeApp === 'crm' && spec.key === 'roles') {
          spec = {...spec,options:spec.options.map(opt => opt.value==='MANAGER' ? {...opt,label:'PIC'} : opt)};
        }
        if (direct && activeApp === 'crm' && spec.key === 'allowedEventIds' &&
            data.values.roles?.includes('ADMIN')) {
          spec = {...spec,label:'Penugasan PIC',hint:'Admin dapat membuka semua event. Centang event yang ditangani sebagai PIC.'};
        }
        return permissionControl(spec, updateControls);
      });
      const views = controls.map(control => control.view).filter(Boolean);
      fields.replaceChildren(...views);
      if (direct && resource === 'account' && linked) {
        const profile = button('Ubah nama dan email TAGTOG', () => {
          if (!dirty() || window.confirm('Tinggalkan perubahan yang belum disimpan?')) editStaffProfile(user);
        }, 'text-button');
        fields.prepend(element('div', {class:'native-account-profile'},
          element('strong',{},userName(user)), element('small',{},user.email),profile));
      }
      const action = documentState.fields.find(spec => spec.key === 'accountAction');
      if (resource === 'account' && linked && action && !isRelevantField(action)) {
        const tools = accountLinkTools(action);
        if (tools) fields.append(tools);
      }
      if (direct && activeApp === 'pms' && resource === 'permissions' && entry.focusField) {
        const key = projectView ? 'systemRoles' : 'addProject';
        if (documentState.fields.some(spec => spec.key === key)) {
          fields.append(button(projectView ? 'System Roles' : 'Keanggotaan proyek', () => {
            if (!dirty() || window.confirm('Tinggalkan perubahan yang belum disimpan?')) {
              editCentralPermissions(user,{app:'pms',section:'permissions',focusField:key});
            }
          },'text-button'));
        }
      }
      const selected = documentState.fields.findIndex(spec => spec.key === entry.focusField);
      if (selected >= 0 && controls[selected].view && !saving && activeApp === entry.app) {
        const target = controls[selected].view;
        target.scrollIntoView({block:'nearest'});
        target.querySelector('input:not(:disabled), select:not(:disabled)')?.focus({preventScroll:true});
      }
      stale = false;
      feedback.replaceChildren();
      if (!views.length && !fields.childElementCount) status('Aplikasi ini belum menyediakan pengaturan izin untuk akun ini.');
      updateControls();
    }

    async function loadApp(app,section) {
      if (!isCurrent() || saving) return;
      if (documentState && dirty() && (app !== activeApp || (section && section !== resource)) &&
          !window.confirm('Tinggalkan perubahan yang belum disimpan?')) return;
      const managesAccount = appButtons.find(item=>item.app.id===app)?.app.accountManagement === true;
      if (activeApp !== app) linked = false;
      activeApp = app;
      resource = section || (managesAccount ? 'account' : 'permissions');
      sections.hidden = direct || !managesAccount;
      const requested = ++revision;
      documentState = null;
      controls = [];
      linkTools = [];
      stale = false;
      fields.replaceChildren();
      status('Memuat izin ' + app.toUpperCase() + '…');
      updateControls();
      try {
        let data = await api(path + '/' + app + (resource === 'account' ? '/account' : ''));
        if (!isCurrent() || requested !== revision) return;
        if (resource === 'account') {
          if (typeof data?.linked !== 'boolean') throw new Error('Status akun aplikasi tidak terbaca.');
          linked = data.linked;
          if (linked && !section) {
            resource = 'permissions';
            data = await api(path + '/' + app);
          }
        }
        if (isCurrent() && requested === revision) paintDocument(data);
      } catch (error) {
        if (isCurrent() && requested === revision) {
          const message = error.status ? error.message : 'Izin ' + app.toUpperCase() + ' belum berhasil dimuat.';
          status(message, { label: 'Coba lagi', action: () => loadApp(app,resource) }, true);
          updateControls();
        }
      }
    }

    async function loadApps() {
      const requested = ++revision;
      status('Memuat aplikasi yang tersedia…');
      try {
        const data = await api(path);
        if (!isCurrent() || requested !== revision) return;
        if (!Array.isArray(data?.apps)) throw new Error('Invalid application list');
        const apps = new Map();
        for (const app of data.apps) {
          if (!app || !permissionApps.includes(app.id) || apps.has(app.id) || typeof app.enabled !== 'boolean') {
            throw new Error('Invalid permission application');
          }
          apps.set(app.id, app);
        }
        appButtons.length = 0;
        chooser.replaceChildren();
        for (const id of permissionApps) {
          const app = apps.get(id);
          if (!app) continue;
          const action = button(id.toUpperCase(), () => {
            if (activeApp !== id) loadApp(id);
          }, 'permission-app-button');
          const detail = !app.enabled ? element('small', { id: 'permission-app-reason-' + id },
            typeof app.reason === 'string' && app.reason ? app.reason : 'Izin aplikasi belum tersedia.') : null;
          if (detail) action.setAttribute('aria-describedby', detail.id);
          chooser.append(element('div', { class: 'permission-app-card' }, action, detail));
          appButtons.push({ button: action, app });
        }
        chooser.hidden = direct || !appButtons.length;
        const preferred = appButtons.find(item => item.app.id === entry.app);
        const first = direct ? preferred : appButtons.find(item => item.app.enabled);
        if (preferred && !preferred.app.enabled) {
          updateControls();
          status(preferred.app.reason || 'Akses aplikasi belum tersedia untuk akun ini.',null,true);
          return;
        }
        if (first) loadApp(first.app.id, preferred ? entry.section : undefined);
        else {
          updateControls();
          status('Belum ada aplikasi yang izinnya dapat dikelola untuk akun ini.');
        }
      } catch {
        if (isCurrent() && requested === revision) status('Daftar aplikasi belum berhasil dimuat.',
          { label: 'Coba lagi', action: loadApps }, true);
      }
    }

    async function saveDocument(linkAction) {
      if (!isCurrent() || saving || stale || !documentState || (!linkAction && !dirty())) return;
      const app = activeApp;
      const requested = revision;
      const draft = Object.fromEntries(documentState.fields.map((spec, index) => [spec.key, controls[index].value()]));
      if (linkAction) draft.accountAction = linkAction;
      saving = true;
      feedback.replaceChildren();
      updateControls();
      try {
        const data = await api(path + '/' + app + (resource === 'account' ? '/account' : ''), 'PUT', { version: documentState.version, values: draft });
        if (!isCurrent() || requested !== revision) return;
        paintDocument(data);
        status(resource === 'account' ? 'Pengaturan akun ' + app.toUpperCase() + ' disimpan.' : 'Izin ' + app.toUpperCase() + ' disimpan.');
        if (userDirectory.view === app) refreshUserRoster();
      } catch (error) {
        if (!isCurrent() || requested !== revision) return;
        if (error.status === 409) {
          stale = true;
          status('Izin sudah berubah. Muat ulang untuk melihat izin terbaru sebelum menyimpan lagi.',
            { label: 'Muat ulang izin', action: () => loadApp(app,resource) }, true);
          feedback.querySelector('button')?.focus();
        } else if (error.status === 422) {
          status(error.message, null, true);
        } else {
          const message = error.status ? error.message : 'Simpan izin belum terkonfirmasi. Coba lagi atau muat ulang izin.';
          status(message, { label: 'Muat ulang izin', action: () => loadApp(app,resource) }, true);
        }
      } finally {
        if (isCurrent() && requested === revision) {
          saving = false;
          updateControls();
        }
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      saveDocument();
    });

    loadApps();
  }

  function recordActions(id, label, record) {
    const trigger = element('button', {
      type: 'button', class: 'text-button record-action-trigger', popovertarget: id,
      'aria-label': 'Kelola ' + label,
    }, 'Kelola', element('span', { 'aria-hidden': 'true' }, '⌄'));
    const popover = element('div', {
      id, popover: 'auto', class: 'record-actions-popover', role: 'group',
      'aria-label': 'Tindakan ' + label,
    });
    const action = (text, run, className = 'record-action-item') => button(text, () => {
      popover.hidePopover();
      trigger.focus({preventScroll: true});
      run(record);
    }, className);
    popover.addEventListener('toggle', event => {
      if (event.newState !== 'open') {
        popover.classList.remove('positioned');
        return;
      }
      positionRecordMenu(trigger,popover);
      popover.classList.add('positioned');
      popover.querySelector('button:not(:disabled)')?.focus({preventScroll: true});
    });
    return { view: element('div', { class: 'record-action-cell' }, trigger, popover), popover, action };
  }
  function positionRecordMenu(trigger,popover) {
    const anchor = trigger.getBoundingClientRect();
    const {width, height} = popover.getBoundingClientRect();
    const gap = 8;
    const maxLeft = document.documentElement.clientWidth - width - gap;
    const maxTop = window.innerHeight - height - gap;
    const top = anchor.bottom + gap <= maxTop ? anchor.bottom + gap : anchor.top - height - gap;
    popover.style.left = `${Math.max(gap, Math.min(anchor.right - width, maxLeft))}px`;
    popover.style.top = `${Math.max(gap, Math.min(top, maxTop))}px`;
  }

  function userActions(user, status, location = 'dialog') {
    const { view, popover, action } = recordActions('user-actions-' + recordId(user.id) + '-' + location, 'akun ' + userName(user), user);
    const own = isOwnUser(user);
    const isPlatform = own || ((accountAppSettings() || packageAccessPolicy()) && platformUser(user));
    const companyAction = action(user.company ? 'Ubah company' : 'Pilih company', assignCompany);
    if (isPlatform) {
      companyAction.disabled = true;
      companyAction.title = 'Akun administrator platform tetap berada di luar company.';
    }
    const statusAction = action(status ? 'Nonaktifkan akun' : 'Aktifkan akun', changeUserStatus, status ? 'record-action-item record-action-danger' : 'record-action-item');
    if (own && status) {
      statusAction.disabled = true;
      statusAction.title = 'Keep your own administrator account active.';
    }
    if (portalStaffDirectory() && user.company?.id && !isPlatform) popover.append(action('Edit profil staf', editStaffProfile));
    popover.append(companyAction);
    if (canConfigureOfficeAdmin(user)) popover.append(action('Pengelola Akun Kantor', editOfficeAdmin));
    const canEditApps = user.packageAccess ? packageAccessPolicy() : accountAppSettings();
    if (applicationOwnedPermissions() && !isPlatform && user.company?.id && canEditApps) {
      popover.append(action('Edit akses aplikasi', editStaffApplications));
    } else if (!isPlatform && user.packageAccess) {
      if (packageAccessPolicy() && user.company) popover.append(action('Batasi akses akun', editPackageAccess));
    } else if (accountAppSettings() && !isPlatform) {
      popover.append(action('Akses aplikasi', editAccountApplications));
    }
    if (canEditCentralPermissions(user)) popover.append(action(centralAccountManagement() ? 'Akun & izin aplikasi' : 'Role & izin aplikasi', editCentralPermissions));
    if (!applicationOwnedPermissions() && !centralAccountManagement() && !isPlatform && status && user.company?.status === 'ACTIVE' && user.company.id === pmsOnboardingCompany()) {
      popover.append(action('Siapkan akses PMS', preparePmsStaff));
    }
    if (state.session?.canChangePassword === true && !own && !platformUser(user)) {
      popover.append(action('Ubah password', changeUserPassword));
    }
    if (!applicationOwnedPermissions()) popover.append(action('Pengaturan lanjutan', advancedUserSettings));
    popover.append(element('div', { class: 'record-actions-divider' }), statusAction);
    return view;
  }

  function directoryAction(actionLabel, label, onOpen) {
    const open = button(actionLabel, () => {
      open.focus({preventScroll: true});
      onOpen();
    }, 'secondary-button directory-info-button');
    open.setAttribute('aria-label', label);
    open.setAttribute('aria-haspopup', 'dialog');
    open.append(element('span', { class: 'directory-chevron', 'aria-hidden': 'true' }));
    return open;
  }

  function directoryRow(name, subtitle, label, onOpen, own = false, actionLabel = 'Info', extraAction = null) {
    const initials = (name.match(/[\p{L}\p{N}]+/gu) || []).slice(0, 2)
      .map(word => Array.from(word)[0]).join('').toLocaleUpperCase();
    const open = onOpen ? directoryAction(actionLabel, label, onOpen) : null;
    return element('li', { class: 'directory-row' },
      element('span', { class: 'directory-monogram', 'aria-hidden': 'true' }, initials || '—'),
      element('div', { class: 'directory-identity' },
        element('strong', {}, name, own ? element('span', { class: 'directory-own' }, ' (Anda)') : null),
        element('small', {}, subtitle)),
      extraAction && open ? element('div', { class: 'directory-office-actions' }, open, extraAction) : extraAction || open);
  }

  function detailItem(label, value) {
    return element('div', {}, element('dt', {}, label), element('dd', {}, value));
  }

  function openDirectoryInfo(title, intro, details, actions) {
    openDialog(title, intro, element('div', { class: 'directory-info' },
      element('dl', { class: 'directory-details' }, details),
      element('div', { class: 'directory-actions' }, actions)));
  }

  function showUserInfo(user) {
    const active = user.status === 'ACTIVE';
    const status = { ACTIVE: 'Aktif', INACTIVE: 'Nonaktif' }[user.status] || user.status || '—';
    const roles = user.roles || [];
    const details = [
      detailItem('Company', user.company?.name || 'Belum ada company'),
      user.packageAccess
        ? detailItem('Akses aplikasi', user.packageAccess.mode === 'RESTRICTED' ? 'Dibatasi per akun' : 'Ikuti paket kantor')
        : null,
      applicationOwnedPermissions() ? null : detailItem(centralPermissions() ? 'Kelompok akses TAGTOG' : 'Role', roles.length
        ? element('div', { class: 'badges' }, roles.map(role => badge(role.name || role.code)))
        : 'Belum ada role'),
      detailItem('Status akun', badge(status, active ? 'active' : 'inactive')),
      detailItem('Terakhir masuk', user.lastLoginAt ? dateText(user.lastLoginAt) : 'Belum pernah'),
      detailItem('ID akun', user.id),
    ];
    openDirectoryInfo(userName(user), user.email || 'Email belum diisi', details, userActions(user, active));
  }

  async function resolveDirectoryApplications(users, roles, instances) {
    const records = users.filter(user => user.company?.id != null);
    const roleCodes = new Set(records.flatMap(user => user.packageAccess ? []
      : (user.roles || []).map(role => role.code)));
    const assignedRoles = roles.filter(role => role.status === 'ACTIVE' && roleCodes.has(role.code));
    const installed = new Map(instances.map(instance => [instance.companyId,
      new Set(instance.apps.filter(app => app.available === true).map(app => app.id.toUpperCase()))]));
    const grants = new Map();
    for (let offset = 0; offset < assignedRoles.length; offset += 6) {
      const rows = await Promise.all(assignedRoles.slice(offset, offset + 6).map(async role => [
        role.code, applicationAccess.visibleSystems(await api('/api/admin/roles/' + recordId(role.id) + '/systems')),
      ]));
      for (const [roleCode, systems] of rows) {
        grants.set(roleCode, systems.filter(system => system.hasAccess === true)
          .map(system => system.code === 'EVENT_ADMIN' ? 'EMS' : system.code));
      }
    }

    const applications = new Map(records.map(user => {
      const policy = user.packageAccess;
      const codes = policy?.mode === 'FOLLOW_PACKAGE'
        ? (user.company.package?.applications || []).filter(code => installed.get(user.company.id)?.has(code))
        : policy?.mode === 'RESTRICTED'
          ? (policy.applications || []).filter(code => installed.get(user.company.id)?.has(code))
          : (user.roles || []).flatMap(role => grants.get(role.code) || []);
      return [user.id, new Set(codes)];
    }));
    const companies = new Map(records.map(user => [user.id, user.company.id]));
    const mappings = await api('/api/admin/user-application-mappings');
    if (!Array.isArray(mappings)) throw new Error('Daftar pemetaan aplikasi tidak valid.');
    for (const {companyId, subject, application} of mappings) {
      if (companies.get(subject) === companyId && packageApplications.includes(application)) {
        applications.get(subject)?.add(application);
      }
    }
    return applications;
  }

  async function loadDirectoryApplications() {
    if (directoryAccess || (!state.applicationFilters.length && !portalStaffDirectory())) return;
    const request = directoryAccess = { applications: null, failed: false };
    try {
      request.applications = await resolveDirectoryApplications(state.users, state.roles, state.instances);
    } catch {
      request.failed = true;
    }
    if (directoryAccess === request) renderUsers();
  }

  function clearApplicationFilter() {
    state.applicationFilters = [];
    userAppFilters?.querySelectorAll('input[name="application"]:checked').forEach(input => { input.checked = false; });
  }

  const managedUserCompanies = app => state.companies.filter(company => state.instances
    .some(instance => instance.companyId === company.id &&
      instance.apps.some(item => item.id === app && item.accountManagement === true)));
  const rosterRoleOptions = {
    crm: {ADMIN:'Admin',MANAGER:'PIC',USER:'User'},
    pms: {ADMIN:'Administrator',MANAGER:'Manager',USER:'User',SCHEDULE_VIEWER:'Pembaca jadwal',MEETING_READER:'Pembaca rapat'},
    ems: {ADMIN:'Admin',SCANNER:'Scanner',CLIENT_ADMIN:'Admin klien',CLIENT_STAFF:'Staf klien'}
  };

  function setUserView(view, member) {
    if (!centralAccountManagement() || (view !== 'all' && !permissionApps.includes(view)) || view === userDirectory.view) return;
    clearTimeout(userDirectory.timer);
    const fromAll = userDirectory.view === 'all';
    userDirectory.companies[userDirectory.view] = state.companyFilter;
    userDirectory.searches[userDirectory.view] = state.filter;
    const previousCompany = state.companyFilter;
    userDirectory.view = view;
    userDirectory.role = '';
    userDirectory.status = '';
    state.filter = member ? (member.email || userName(member)).slice(0,120) : userDirectory.searches[view] || '';
    $('#user-search').value = state.filter;
    let nextCompany = member ? String(member.company.id) : userDirectory.companies[view];
    if (!nextCompany && view !== 'all') {
      const activeCompanies = managedUserCompanies(view).filter(company => company.status === 'ACTIVE' &&
        company.package?.active && company.package.applications.includes(view.toUpperCase()));
      const keepOffice = (fromAll && /^\d+$/.test(previousCompany)) ||
        activeCompanies.some(company => String(company.id) === previousCompany);
      nextCompany = keepOffice ? previousCompany : String(activeCompanies[0]?.id || '');
    }
    state.companyFilter = nextCompany || 'all';
    pages.users = 1;
    clearApplicationFilter();
    renderCompanyFilter();
    refreshUserRoster();
  }

  function paintNativeRosterHeader(app) {
    const header = $('#native-roster-header');
    header.hidden = app !== 'crm' && app !== 'pms';
    if (header.dataset.app !== app) {
      header.dataset.app = app;
      header.replaceChildren();
      if (app === 'crm') {
        header.append(element('h3',{},'Anggota workspace'),
          element('p',{},'Buka Event Access pada tiap anggota untuk mengatur akses atau penugasan PIC.'));
      } else if (app === 'pms') header.append(element('h3',{},'Users'));
    }
    let roleTabs = $('#crm-roster-role-tabs');
    if (!roleTabs) {
      roleTabs = element('div',{id:'crm-roster-role-tabs',class:'native-role-tabs',role:'group','aria-label':'Filter peran user'});
      for (const [value,label] of [['','Semua anggota'],...Object.entries(rosterRoleOptions.crm)]) {
        const tab = button(label,()=>{
          if (userDirectory.role === value) return;
          userDirectory.role = value;
          pages.users = 1;
          refreshUserRoster();
        });
        tab.dataset.role = value;
        roleTabs.append(tab);
      }
      $('#users-table').before(roleTabs);
    }
    roleTabs.hidden = app !== 'crm';
    if (!roleTabs.hidden) {
      for (const tab of roleTabs.children) tab.setAttribute('aria-pressed',String(tab.dataset.role===userDirectory.role));
    }
  }

  function paintUserDirectoryControls() {
    const enabled = centralAccountManagement();
    const app = userDirectory.view;
    const scoped = enabled && app !== 'all';
    const viewGroup = $('#user-directory-views');
    if (!viewGroup) return;
    viewGroup.hidden = !enabled;
    $('#user-directory-filters').hidden = !scoped;
    if (userAppFilters) userAppFilters.hidden = enabled;
    for (const control of viewGroup.querySelectorAll('[data-user-view]'))
      control.setAttribute('aria-pressed',String(control.dataset.userView===app));
    if (applicationOwnedPermissions()) {
      $('#user-directory-description').textContent = 'Kelola akun TAGTOG, kantor, dan akses masuk aplikasi.';
      $('#user-search').placeholder = 'Cari nama, email, atau kantor';
    }
    if (!enabled) return;
    $('#users-panel').dataset.directoryApp = app;
    paintNativeRosterHeader(app);
    $('#user-directory-title').textContent = {all:'Pengguna',crm:'User Management',pms:'Admin panel',ems:'Users'}[app];
    const description = $('#user-directory-description');
    description.hidden = app==='ems';
    description.textContent = {
      all:'Kelola akun tim di TAGTOG.',
      crm:'Kelola anggota tim, peran, dan event yang mereka tangani.',
      pms:'Manage people, access, and the shared information behind your projects.',
      ems:''
    }[app];
    $('#user-search').placeholder = app === 'crm' ? 'Cari nama, username, atau email' : scoped ? 'Cari nama atau email' : 'Cari nama, email, atau company';
    $('[data-action="create-user"]').textContent = {all:'+ Tambah staf',crm:'Tambah user',pms:'+ Create user',ems:'New user'}[app];
    $('[data-action="create-user"]').disabled = scoped && !managedUserCompanies(app).length;
    $('#user-role-filter').closest('label').hidden = app==='crm';
    if (!scoped) return;
    const options = new Map(Object.entries(rosterRoleOptions[app]));
    for (const row of userDirectory.request?.result?.items || []) {
      for (const role of row.roles) if (!options.has(role.code)) options.set(role.code,role.label);
    }
    if (userDirectory.role && !options.has(userDirectory.role)) options.set(userDirectory.role,userDirectory.role);
    const roleFilter = $('#user-role-filter');
    const key = Array.from(options.keys()).join(',');
    if (roleFilter.dataset.catalog !== key) {
      roleFilter.replaceChildren(element('option',{value:'all'},'Semua role'),
        ...Array.from(options,([value,label])=>element('option',{value},label)));
      roleFilter.dataset.catalog = key;
    }
    roleFilter.value = userDirectory.role || 'all';
    const statusFilter = $('#user-status-filter');
    if (statusFilter.dataset.catalog !== app) {
      statusFilter.replaceChildren(element('option',{value:'all'},'Semua status'),
        element('option',{value:'active'},'Aktif'),element('option',{value:'inactive'},'Nonaktif'),
        element('option',{value:'unlinked'},'Belum tertaut'));
      if (app==='pms') statusFilter.append(element('option',{value:'unapproved'},'Belum disetujui'));
      statusFilter.dataset.catalog=app;
    }
    statusFilter.value = userDirectory.status || 'all';
  }

  function refreshUserRoster() {
    userDirectory.request?.controller.abort();
    userDirectory.request = null;
    renderUsers();
  }

  function renderApplicationUsers() {
    const app = userDirectory.view;
    const company = managedUserCompanies(app).find(item=>String(item.id)===state.companyFilter);
    const target = $('#users-table');
    const pager = $('#users-pagination');
    if (!company) {
      pager.hidden = true;
      $('#user-count').textContent = '';
      target.replaceChildren(empty('Belum ada company dengan pengaturan ' + app.toUpperCase() + ' terpusat.'));
      return;
    }
    const params = new URLSearchParams({page:pages.users,limit:pageSize});
    const query = state.filter.trim();
    if (query) params.set('q',query);
    if (userDirectory.role) params.set('role',userDirectory.role);
    if (userDirectory.status) params.set('status',userDirectory.status);
    const path = '/api/admin/companies/' + company.id + '/users/directory/' + app + '?' + params;
    const current = userDirectory.request;
    if (current?.path === path && current.result) {
      const {items,total,limit,unavailableCount,unavailableReason} = current.result;
      $('#user-count').textContent = total + ' pengguna · ' + company.name +
        (unavailableCount ? ' · '+unavailableCount+' detail belum terbaca' : '');
      const rows = pageRecords('users',items,renderUsers,{total,limit,paged:true});
      target.replaceChildren(rows.length ? applicationUsersTable(app,rows) :
        empty(unavailableReason || 'Tidak ada pengguna yang cocok dengan filter ini.'));
      return;
    }
    if (current?.path === path && !current.error) return;
    current?.controller.abort();
    const request = {path,controller:new AbortController()};
    userDirectory.request = request;
    pager.hidden = true;
    $('#user-count').textContent = 'Memuat pengguna…';
    target.replaceChildren(element('div',{class:'loading',role:'status'},'Memuat akun ' + app.toUpperCase() + '…'));
    api(path,'GET',undefined,request.controller.signal).then(result=>{
      if (userDirectory.request !== request) return;
      if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.total) ||
          result.total<0 || !Number.isSafeInteger(result.page) || result.page<1 ||
          !Number.isSafeInteger(result.limit) || result.limit<1) {
        throw new Error('Daftar akun aplikasi tidak dapat dibaca.');
      }
      const lastPage = Math.max(1,Math.ceil(result.total/result.limit));
      if (result.page>lastPage) {
        pages.users=lastPage;
        refreshUserRoster();
        return;
      }
      request.result = result;
      if (result.page !== pages.users) {
        pages.users = result.page;
        params.set('page',result.page);
        request.path = '/api/admin/companies/' + company.id + '/users/directory/' + app + '?' + params;
      }
      renderUsers();
    }).catch(error=>{
      if (userDirectory.request !== request || request.controller.signal.aborted) return;
      request.error = true;
      $('#user-count').textContent = 'Daftar pengguna belum tersedia';
      target.replaceChildren(element('div',{class:'empty',role:'alert'},error.message,' ',
        button('Coba lagi',refreshUserRoster,'secondary-button')));
    });
  }

  function userDirectoryIdentity(user, username) {
    const initials = (userName(user).match(/[\p{L}\p{N}]+/gu) || []).slice(0,2)
      .map(word=>Array.from(word)[0]).join('').toLocaleUpperCase();
    return element('div',{class:'user-directory-identity'},
      element('span',{class:'directory-monogram','aria-hidden':'true'},initials || '—'),
      element('div',{},element('strong',{},userName(user)),username ? element('small',{},'@'+username) : null,
        element('small',{},user.email || 'Email belum diisi')));
  }

  function directoryInfoAction(user) {
    const action=button('Info',()=>showUserInfo(user),'text-button');
    action.setAttribute('aria-label','Info akun ' + userName(user));
    return action;
  }

  function memberApplicationLink(code, user) {
    const app = code.toLowerCase();
    if (!managedUserCompanies(app).some(company => company.id === user.company?.id)) return badge(code);
    const link = button(code, () => {
      setUserView(app, user);
      document.querySelector('[data-user-view="' + app + '"]')?.focus();
    }, 'badge member-app-link');
    link.setAttribute('aria-label', 'Lihat ' + userName(user) + ' di ' + code);
    return link;
  }

  function userDirectoryTable(headers, rows) {
    return element('div',{class:'table-wrap user-directory-table'},table(headers,rows.map(cells=>
      element('tr',{role:'row'},cells.map((cell,index)=>element('td',{role:'cell','data-label':headers[index]},cell))))));
  }

  function directoryShortcut(label, user, app, section, focusField) {
    const control = button(label,()=>editCentralPermissions(user,{app,section,focusField}),'text-button user-directory-quick');
    control.setAttribute('aria-label',label + ' · ' + userName(user));
    return control;
  }

  async function updateDirectoryValue(user, app, section, key, before, next, control) {
    const path = permissionPath(user) + '/' + app + (section==='account'?'/account':'');
    control.disabled = true;
    try {
      const current = await api(path);
      const spec = current.fields?.find(item=>item.key===key);
      if (!spec || spec.readOnly || !samePermissionValue(before,current.values?.[key])) {
        throw new Error('Pengaturan akun sudah berubah. Daftar dimuat ulang.');
      }
      await api(path,'PUT',{version:current.version,values:{...current.values,[key]:next}});
      notify('Pengaturan ' + userName(user) + ' di ' + app.toUpperCase() + ' tersimpan.');
    } catch (error) {
      failure(error);
    } finally {
      if (control.isConnected) control.disabled=false;
      if (userDirectory.view===app) refreshUserRoster();
    }
  }

  function directoryRoleCell(user, app) {
    if (!user.linked) return badge(user.linked===false?'Belum tertaut':'—','inactive');
    const values = user.roles.map(role=>role.code);
    if (app==='ems') {
      return element('div',{class:'user-directory-badges'}, values.length
        ? values.map(code=>badge(code,'native-role-badge')) : '—');
    }
    const labels = user.roles.map(role=>rosterRoleOptions[app][role.code] || role.label);
    if (app==='crm' && user.roleEditable && values.length===1 &&
        user.roleOptions?.some(option=>option.code===values[0] && !option.disabled)) {
      const select = element('select',{'aria-label':'Peran CRM · '+userName(user),class:'user-directory-quick native-role-select',value:values[0]},
        user.roleOptions.map(({code,label,disabled})=>element('option',{value:code,disabled},rosterRoleOptions.crm[code] || label)));
      select.addEventListener('change',()=>updateDirectoryValue(user,app,'permissions',user.roleField,values,[select.value],select));
      return select;
    }
    const label = labels.length>1 && app==='pms' ? labels.length+' roles' : labels.join(', ') || '—';
    if (user.roleEditable || (app==='pms' && user.permissionsEditable)) {
      const action = directoryShortcut(label,user,app,'permissions',user.roleField);
      action.classList.add('native-role-select');
      action.setAttribute('aria-haspopup','dialog');
      return action;
    }
    return element('div',{class:'user-directory-badges'},labels.length ? labels.map(role=>badge(role,'native-role-badge')) : '—');
  }

  function directoryState(user, app, key, asAction=false) {
    const value = user[key];
    if (typeof value!=='boolean') return asAction ? null : '—';
    const approval = key === 'approved';
    const label = approval ? (value?'Approved':'Pending') : (value?'Active':'Inactive');
    const editable = approval ? user.canToggleApproved : user.canToggleEnabled;
    const resource = approval ? 'account' : user.enabledResource || 'account';
    if (asAction) {
      if (!editable) return null;
      const verb = approval ? (value?'Unapprove':'Approve') : (value?'Deactivate':'Activate');
      const action = button(verb,()=>updateDirectoryValue(user,app,resource,key,value,!value,action),'native-action');
      action.setAttribute('aria-label',verb+' · '+userName(user));
      return action;
    }
    if (app!=='ems' || !editable) return badge(label,value?'active':'inactive');
    const control = button('',()=>updateDirectoryValue(user,app,resource,key,value,!value,control),
      'user-directory-state native-ems-toggle '+(value?'is-on':'is-off'));
    control.setAttribute('role','switch');
    control.setAttribute('aria-checked',String(value));
    control.setAttribute('aria-label','Akses EMS · '+userName(user));
    control.title = label;
    return control;
  }

  function applicationUsersTable(app, rows) {
    const headings = {
      crm:['Anggota','Peran','Event Access','Pengaturan'],
      pms:['Name','Email','System Roles','Employment','Active','Approved','Actions'],
      ems:['Email','Full name','Roles','Active','Actions']
    }[app];
    return userDirectoryTable(headings,rows.map(user=>{
      const editLabel = user.linked ? (app==='crm'?'Edit user':'Edit') : 'Siapkan akun';
      const manage = user.accountEditable ? directoryShortcut(editLabel,user,app,'account') : null;
      if (manage) {
        manage.classList.add('native-action');
        if (app==='crm' && user.linked) {
          manage.classList.add('native-edit-icon');
          manage.title=editLabel;
          manage.replaceChildren(element('span',{class:'sr-only'},editLabel));
        }
      }
      const fallback = user.unavailableReason && !manage ? element('small',{class:'user-directory-meta'},user.unavailableReason) : null;
      const actions = element('div',{class:'user-directory-actions native-row-actions'},manage,fallback);
      const role = directoryRoleCell(user,app);
      if (app==='crm') {
        const events = user.events;
        const label = events ? events.all?'Semua event':events.count+' event' : '—';
        const accessAction = user.permissionsEditable && events ? directoryShortcut(label,user,app,'permissions','allowedEventIds') : null;
        if (accessAction) accessAction.classList.add('native-event-access');
        const access = element('div',{},accessAction || label,events?.all
          ? element('small',{class:'user-directory-meta'},'PIC di '+events.count+' event')
          : accessAction ? element('small',{class:'user-directory-meta'},'Kelola akses') : null);
        return [userDirectoryIdentity(user,user.username),role,access,actions];
      }
      if (app==='pms') {
        for (const key of ['enabled','approved']) {
          const action = directoryState(user,app,key,true);
          if (action) actions.append(action);
        }
        const name = element('div',{class:'native-name'},element('strong',{},userName(user)),
          user.username ? element('small',{class:'user-directory-meta'},'@'+user.username) : null);
        return [name,user.email || '—',role,badge(user.employment?.label || '—','native-employment'),
          directoryState(user,app,'enabled'),directoryState(user,app,'approved'),actions];
      }
      if (user.permissionsEditable) {
        const editRoles = directoryShortcut('Roles',user,app,'permissions',
          user.checkpoints?'checkpointIds':user.roleField || 'canCreateEvents');
        editRoles.classList.add('native-action');
        actions.append(editRoles);
      }
      return [user.email || '—',userName(user),role,directoryState(user,app,'enabled'),actions];
    }));
  }

  function renderUsers() {
    paintUserDirectoryControls();
    if (centralAccountManagement() && userDirectory.view !== 'all') {
      renderApplicationUsers();
      return;
    }
    const query = state.filter.trim().toLocaleLowerCase();
    const showCompany = state.companyFilter === 'all';
    const showAllApps = state.applicationFilters.length === 0;
    if (!showAllApps && !directoryAccess?.applications) {
      pageRecords('users', [], renderUsers);
      const failed = directoryAccess?.failed === true;
      $('#user-count').textContent = failed ? 'Pemetaan aplikasi belum tersedia' : 'Memuat pemetaan aplikasi…';
      $('#users-table').replaceChildren(empty(failed
        ? 'Pemetaan aplikasi gagal dimuat. Klik Refresh untuk mencoba lagi.'
        : 'Sedang memeriksa pemetaan aplikasi akun.'));
      return;
    }
    const staffUsers = managesPlatformAdmins() ? state.users.filter(user => !platformUser(user)) : state.users;
    const users = staffUsers.filter(user => {
      const company = user.company;
      const inCompany = showCompany || (state.companyFilter === 'unassigned' ? !company : String(company?.id) === state.companyFilter);
      const apps = directoryAccess?.applications?.get(user.id);
      const matchesApp = state.applicationFilters.every(code => apps?.has(code));
      return inCompany && matchesApp && `${userName(user)} ${user.email || ''} ${company?.name || ''} ${company?.code || ''}`.toLocaleLowerCase().includes(query);
    });
    const selectedCompany = state.companies.find(company => String(company.id) === state.companyFilter);
    $('#user-count').textContent = `${users.length} dari ${staffUsers.length} akun${selectedCompany ? ' · ' + selectedCompany.name : state.companyFilter === 'unassigned' ? ' · Belum ada company' : ''}`;
    const paged = pageRecords('users',users,renderUsers);
    if (portalStaffDirectory() && paged.length) {
      const rows = paged.map(user => {
        const apps = directoryAccess?.applications?.get(user.id);
        const applicationLabels = packageApplications.filter(code => apps?.has(code));
        let mappedApplications = directoryAccess?.failed ? 'Belum terbaca' : 'Memuat…';
        if (directoryAccess?.applications) {
          mappedApplications = applicationLabels.length
            ? element('div', {class:'user-directory-badges'}, applicationLabels.map(code => applicationOwnedPermissions() ? badge(code) : memberApplicationLink(code,user)))
            : '—';
        }
        return [
          userDirectoryIdentity(user),
          user.company?.name || 'Belum ada company',
          mappedApplications,
          badge(user.status==='ACTIVE'?'Aktif':'Nonaktif',user.status==='ACTIVE'?'active':'inactive'),
          dateText(user.lastLoginAt),
          applicationOwnedPermissions() ? userActions(user,user.status==='ACTIVE','row') : element('div',{class:'user-directory-actions'},
            directoryInfoAction(user),
            canEditCentralPermissions(user)?button('Edit profil',()=>editStaffProfile(user),'text-button'):null)
        ];
      });
      $('#users-table').replaceChildren(userDirectoryTable(['Anggota','Company','Aplikasi terpetakan','Status TAGTOG','Terakhir masuk','Pengaturan'],rows));
      return;
    }
    const rows = paged.map(user =>
      directoryRow(userName(user), user.email || 'Email belum diisi', 'Info akun ' + userName(user),
        () => showUserInfo(user), isOwnUser(user)));
    $('#users-table').replaceChildren(rows.length
      ? element('ul', { class: 'directory-list', role: 'list', 'aria-label': 'Daftar akun' }, rows)
      : empty(query || !showCompany || !showAllApps ? 'Tidak ada akun yang cocok dengan filter ini.' : 'Belum ada akun.'));
  }

  function companySelect(title, value = '') {
    return field(title, 'select', { value: value == null ? '' : String(value) }, [
      element('option', { value: '' }, 'Belum ada kantor'),
      ...state.companies.map(company => element('option', { value: recordId(company.id) }, `${company.name} · ${company.code}${company.status !== 'ACTIVE' ? ' · Tidak aktif' : ''}`))
    ]);
  }
  function renderCompanyFilter() {
    const filter = $('#user-company-filter');
    if (centralAccountManagement() && userDirectory.view !== 'all') {
      const companies = managedUserCompanies(userDirectory.view);
      if (!companies.some(company=>String(company.id)===state.companyFilter)) state.companyFilter=String(companies[0]?.id || '');
      filter.replaceChildren(...companies.map(company=>element('option',{value:recordId(company.id)},company.name)));
      if (!companies.length) filter.append(element('option',{value:''},'Company belum tersedia'));
      filter.disabled = !companies.length;
      filter.value = state.companyFilter;
      return;
    }
    filter.disabled = false;
    if (!['all', 'unassigned'].includes(state.companyFilter) && !state.companies.some(company => String(company.id) === state.companyFilter)) {
      state.companyFilter = 'all';
      pages.users = 1;
    }
    filter.replaceChildren(element('option', { value: 'all' }, 'Semua company'), element('option', { value: 'unassigned' }, 'Belum ada company'),
      ...state.companies.map(company => element('option', { value: recordId(company.id) }, company.name)));
    filter.value = state.companyFilter;
  }
  function showCompanyMembers(company) {
    setUserView('all');
    state.companyFilter = String(company.id);
    state.filter = '';
    clearApplicationFilter();
    pages.users = 1;
    $('#user-search').value = '';
    renderCompanyFilter(); renderUsers();
    selectTab('users', true);
  }
  function canCheckOfficeReadiness() {
    return state.session?.isAdmin === true && state.session.officeStaffCreationSettings === true;
  }

  function showOfficeReadiness(company) {
    if (!canCheckOfficeReadiness()) return;
    const path = '/api/admin/companies/' + recordId(company.id) + '/readiness';
    const body = element('div', {'aria-live':'polite'});
    const officeActions = element('div', {class:'readiness-office-actions'},
      button('Lihat anggota', openMembers),
      button('Edit company', () => editCompany(company)));
    const refresh = button('Periksa ulang', load, 'primary-button');
    const content = element('div', {class:'package-edit-form office-readiness'},
      element('div', {class:'package-dialog-body readiness-body'}, officeActions, body),
      element('div', {class:'package-dialog-footer'}, element('div', {class:'form-actions'},
        button('Tutup', closeDialog),refresh)));
    const version = openDialog(company.name, 'Info kantor', content, {packageForm:true});
    const current = () => dialog.open && version === dialogVersion;
    let request = 0;

    function summary(key, label, value, detail, action, indicator) {
      return element('div', {'data-readiness-summary':key}, element('dt', {}, label),
        element('dd', {}, element('strong', {}, value), detail && element('p', {}, detail), indicator, action));
    }
    function openMembers() {
      closeDialog();
      showCompanyMembers(company);
    }
    function render(data) {
      if (data?.company?.id !== company.id || !data.owner || !data.package || !data.slots || !Array.isArray(data.apps)) {
        throw new Error('Invalid office summary');
      }
      const {owner,slots} = data;
      const plan = data.package;
      const planNames = {ACTIVE:'Aktif',SCHEDULED:'Belum mulai',EXPIRED:'Kedaluwarsa',SUSPENDED:'Ditangguhkan',INACTIVE:'Tidak aktif',MISSING:'Belum ada paket'};
      const apps = new Map(data.apps.map(app => [app.id,app]));
      const packageCodes = ['EMS','PMS','CRM'].filter(code => plan.applications?.includes(code));
      const dates = [
        plan.startsAt && 'Mulai ' + packageDate(plan.startsAt),
        plan.endsAt && 'Berakhir ' + packageDate(plan.endsAt),
      ].filter(Boolean);
      const notKnown = 'Belum dapat diperiksa';
      const activeOwner = owner.activeAdminCount === 1 ? owner.name || '1 admin aktif' :
        Number.isSafeInteger(owner.activeAdminCount) && owner.activeAdminCount > 1 ? owner.activeAdminCount + ' admin aktif' : 'Ada admin kantor aktif';
      const ownerValue = {ACTIVE:activeOwner,INACTIVE:'Pengelola tidak aktif',MISSING:'Belum ada admin kantor'}[owner.state] || notKnown;
      let slotValue = notKnown;
      let slotDetail;
      let slotMeter;
      if (slots.state === 'UNLIMITED') {
        slotValue = 'Tanpa batas';
        if (Number.isSafeInteger(slots.used)) slotDetail = slots.used + ' akun aktif';
      } else if (['FULL','AVAILABLE'].includes(slots.state) && Number.isSafeInteger(slots.used) && Number.isSafeInteger(slots.limit)) {
        slotValue = slots.used + ' dari ' + slots.limit + ' slot terpakai';
        slotDetail = slots.state === 'FULL' ? 'Slot penuh' :
          Number.isSafeInteger(slots.remaining) ? slots.remaining + ' slot tersedia' : '';
        if (slots.limit > 0) {
          slotMeter = element('meter',{class:'readiness-meter' + (slots.state === 'FULL' ? ' is-full' : ''),
            min:0,max:slots.limit,value:Math.min(slots.used,slots.limit),'aria-label':'Pemakaian slot akun'});
        }
      }
      const settings = element('dl', {class:'readiness-summary'},
        summary('company','Status kantor',{ACTIVE:'Aktif',INACTIVE:'Tidak aktif',SUSPENDED:'Ditangguhkan'}[data.company.status] || notKnown),
        summary('owner','Admin kantor aktif',ownerValue,null,
          officeAdminSettings() && button('Atur pengelola',()=>chooseOfficeAdmin(company),'text-button')),
        summary('package','Paket kantor',plan.name ? plan.name + ' · ' + (planNames[plan.state] || notKnown) : planNames[plan.state] || notKnown,
          [...packageCodes, ...dates].join(' · '),button('Atur paket',()=>editCompanyPackage(company),'text-button')),
        summary('slots','Slot akun',slotValue,slotDetail,state.session.officeStaffCreationSettings === true &&
          button('Atur slot',()=>editStaffCreationLimit(company),'text-button'),slotMeter));
      const inactiveReasons = {
        NOT_CONFIGURED:'Belum disiapkan',
        NOT_INCLUDED:'Di luar paket',
        PACKAGE_INACTIVE:'Paket tidak aktif',
        COMPANY_INACTIVE:'Kantor tidak aktif',
      };
      const canInspectEmsAdmin = state.instances.find(instance => instance.companyId === company.id)
        ?.apps.some(app => app.id === 'ems' && app.firstSuperAdmin === true);
      const showAccessNote = [...apps.values()].some(app => app?.state === 'ACTIVE');
      const rows = ['ems','pms','crm'].map(id => {
        const status = apps.get(id)?.state;
        const active = status === 'ACTIVE';
        const reason = Object.hasOwn(inactiveReasons,status) ? inactiveReasons[status] : null;
        const label = active ? 'Aktif' : reason ? 'Tidak aktif' : 'Belum diketahui';
        const tone = active ? 'healthy' : reason ? 'neutral' : 'attention';
        return element('tr',{'data-readiness-app':id},
          element('th',{scope:'row'},id.toUpperCase()),
          element('td',{},element('div',{class:'readiness-app-status-line'},
            element('span',{class:'readiness-status readiness-status--' + tone},label),
            reason && element('span',{class:'readiness-app-reason'},reason))));
      });
      const emsAdmin = data.company.status === 'ACTIVE' && plan.active === true &&
        apps.get('ems')?.included === true && canInspectEmsAdmin ?
        button('Periksa Super Admin EMS',()=>chooseFirstEmsAdmin(company),'text-button') : null;
      const applicationTable = element('table',{class:'readiness-app-table','aria-labelledby':'office-info-apps'},
        element('thead',{},element('tr',{},['Aplikasi','Status'].map(label =>
          element('th',{scope:'col'},label)))),element('tbody',{},rows));
      body.replaceChildren(element('div',{class:'readiness-grid'},
        element('section',{class:'readiness-section','aria-labelledby':'office-info-summary'},
          element('h3',{id:'office-info-summary'},'Kantor dan paket'), settings),
        element('section',{class:'readiness-section readiness-apps','aria-labelledby':'office-info-apps'},
          element('h3',{id:'office-info-apps'},'Aplikasi kantor'),applicationTable,
          (showAccessNote || emsAdmin) && element('div',{class:'readiness-app-note'},
            showAccessNote && element('p',{},'Akses staf mengikuti pengaturan masing-masing akun.'),
            emsAdmin))));
    }
    async function load() {
      const revision = ++request;
      const valid = () => current() && request === revision;
      refresh.disabled = true;
      body.setAttribute('aria-busy','true');
      body.replaceChildren(element('p', {role:'status'}, 'Memeriksa kesiapan kantor…'));
      try {
        const data = await api(path);
        if (valid()) render(data);
      } catch (error) {
        if (valid()) {
          const messages = {401:'Sesi TAGTOG berakhir. Masuk kembali untuk memeriksa kantor.',
            403:'Pemeriksaan ini memerlukan akses admin TAGTOG.',404:'Data kesiapan kantor belum tersedia.'};
          body.replaceChildren(element('p',{class:'form-error',role:'alert'},
            messages[error.status] || 'Kesiapan kantor belum dapat dimuat. Pilih Periksa ulang untuk mencoba lagi.'));
        }
      } finally {
        if (valid()) { body.removeAttribute('aria-busy'); refresh.disabled = false; }
      }
    }
    load();
  }
  function showCompanyInfo(company, count) {
    const plan = company.package;
    const applications = plan?.applications || [];
    const active = company.status === 'ACTIVE';
    const packageMatchesApp = applications.length === 1 && plan.name?.trim().toUpperCase() === applications[0];
    const { view, popover, action } = recordActions('company-actions-' + recordId(company.id), 'company ' + company.name, company);
    popover.append(
      action('Atur paket', editCompanyPackage),
      action('Lihat anggota', record => {
        closeDialog();
        showCompanyMembers(record);
      }),
      action('Edit company', editCompany)
    );
    if (officeAdminSettings()) popover.append(action('Atur pengelola akun kantor', chooseOfficeAdmin));
    if (state.session?.officeStaffCreationSettings === true) {
      popover.append(action('Atur slot pembuatan akun', editStaffCreationLimit));
    }
    const emsInstance=state.instances.find(row=>row.companyId===company.id)?.apps.find(app=>app.id==='ems');
    if (active && plan?.active && applications.includes('EMS') && emsInstance?.firstSuperAdmin) {
      popover.append(action('Tunjuk Super Admin EMS pertama', chooseFirstEmsAdmin));
    }
    const details = [
      detailItem('Status kantor', badge(active ? 'Aktif' : 'Tidak aktif', active ? 'active' : 'inactive')),
      detailItem('Paket & aplikasi', plan
        ? element('div', { class: 'directory-plan' },
          packageMatchesApp ? null : element('strong', {}, plan.name),
          applications.length ? element('div', { class: 'badges' }, applications.map(code => badge(code))) : 'Tanpa aplikasi')
        : 'Belum ada paket'),
      plan ? [
        detailItem('Status paket', badge(packageState(plan), plan.active ? 'active' : 'unassigned')),
        detailItem('Mulai', packageDate(plan.startsAt)),
        detailItem('Aktif sampai', packageDate(plan.endsAt)),
      ] : null,
    ];
    openDirectoryInfo(company.name, `${count} anggota`, details, view);
  }
  function renderCompanies() {
    const query = state.companySearch.trim().toLocaleLowerCase();
    const companies = state.companies.filter(company => `${company.name} ${company.code}`.toLocaleLowerCase().includes(query));
    if (state.session?.officeSetup && (recentSetupId || pendingSetups.size)) {
      const priority = id => id===recentSetupId ? 0 : pendingSetups.has(id) ? 1 : 2;
      companies.sort((a,b)=>priority(a.id)-priority(b.id));
    }
    const memberCounts = new Map();
    let assigned = 0;
    for (const user of state.users) {
      if (!user.company) continue;
      assigned++;
      const id = String(user.company.id);
      memberCounts.set(id, (memberCounts.get(id) || 0) + 1);
    }
    const delegated = hasPackageAdminAccess();
    $('#company-summary').textContent = delegated ? '' : `${assigned} akun terkelompok · ${state.users.length - assigned} belum ada company`;
    $('#company-count').textContent = query ? `${companies.length} dari ${state.companies.length} company` : `${companies.length} company`;
    const rows = pageRecords('companies', companies, renderCompanies).map(company => {
      if (delegated) {
        const canViewPackage = delegatedPermission('VIEW_PACKAGE');
        const canEditPackage = delegatedPermission('EDIT_PACKAGE');
        const canViewStaff = delegatedPermission('VIEW_STAFF');
        const plan = company.package;
        const packageSubtitle = plan ? [plan.name, packageState(plan)].filter(Boolean).join(' · ') : 'Belum ada paket';
        const subtitle = canViewPackage ? packageSubtitle : platformAdminStatus(company.status);
        const label = canEditPackage ? 'Atur paket' : 'Lihat paket';
        const openPackage = canEditPackage ? editCompanyPackage : showDelegatedPackage;
        const staffAction = canViewStaff ? directoryAction('Lihat anggota', 'Lihat anggota ' + company.name,
          () => showDelegatedStaff(company)) : null;
        return directoryRow(company.name, subtitle, label + ' ' + company.name,
          canViewPackage ? () => openPackage(company) : null,
          false, label, staffAction);
      }
      const count = Number.isSafeInteger(company.memberCount) ? company.memberCount : memberCounts.get(String(company.id)) || 0;
      const readinessAvailable = canCheckOfficeReadiness();
      const job=pendingSetups.get(company.id);
      const progress=job && directoryAction(job.status==='running'?'Lihat progres':'Lanjutkan',
        'Penyiapan '+company.name,()=>showOfficeSetup(job));
      const status=job ? job.status==='running'?'Sedang disiapkan':'Belum selesai' :
        company.id===recentSetupId?recentSetupLabel:'';
      return directoryRow(company.name, `${count} anggota` + (status?' · '+status:''), 'Info kantor ' + company.name,
        () => readinessAvailable ? showOfficeReadiness(company) : showCompanyInfo(company, count),false,'Info',progress);
    });
    $('#companies-table').replaceChildren(rows.length
      ? element('ul', { class: 'directory-list company-list', role: 'list', 'aria-label': 'Daftar company' }, rows)
      : empty(query ? 'Tidak ada company yang cocok.' : delegated ? 'Belum ada kantor yang ditugaskan ke akun ini.' : 'Belum ada company. Tambahkan kantor, lalu pilih company untuk akun anggotanya.'));
  }

  const delegatedStaffPath = company => '/api/tagtog-admin/companies/' + recordId(company.id) + '/staff';
  const canManageDelegatedStaff = user => user.officeAdmin === false && user.manageable !== false;

  function delegatedStaffApplications(user, applications) {
    return user.packageAccess?.mode === 'RESTRICTED'
      ? applications.filter(code => user.packageAccess.applications.includes(code)) : applications;
  }

  async function showDelegatedStaff(company, success) {
    const content = element('div', { class: 'delegated-staff', role: 'status' }, 'Memuat anggota kantor…');
    const version = openDialog('Anggota kantor', company.name, content, { wide: true });
    try {
      const [, directory] = await Promise.all([refreshDelegatedPermissions(), api(delegatedStaffPath(company))]);
      if (!dialog.open || dialogVersion !== version) return;
      if (!delegatedPermission('VIEW_STAFF')) throw new Error('Izin melihat anggota kantor sudah berubah.');
      if (!directory || directory.company?.id !== company.id || !Array.isArray(directory.users) || !Array.isArray(directory.applications)) {
        throw new Error('Daftar anggota kantor belum dapat dimuat.');
      }
      const search = field('Cari nama atau email', 'input', { type: 'search', autocomplete: 'off' });
      const list = element('div');
      const pager = element('nav', { id: 'delegated-staff-pagination', class: 'list-pagination', 'aria-label': 'Halaman anggota kantor', hidden: true });
      const add = delegatedPermission('CREATE_STAFF') ? button('Tambah staf',
        () => createDelegatedStaff(company, directory), 'primary-button') : null;
      const slot = directory.staffCreation;
      if (add && slot?.remaining === 0) add.disabled = true;
      const slotText = add && slot ? element('p', { class: 'form-hint' }, slot.limit == null
        ? `${slot.used} akun aktif · Tanpa batas slot` : `${slot.used} dari ${slot.limit} slot terpakai`) : null;
      content.removeAttribute('role');
      const children = [
        success ? element('p', { class: 'message success', role: 'status' }, success) : null,
        element('div', { class: 'delegated-staff-toolbar' }, search.view, add),
        slotText, list, pager,
      ];
      content.replaceChildren(...children.filter(Boolean));
      pages['delegated-staff'] = 1;
      function render() {
        const query = search.input.value.trim().toLocaleLowerCase();
        const users = directory.users.filter(user => [user.fullName, user.email]
          .some(value => value?.toLocaleLowerCase().includes(query)));
        const rows = pageRecords('delegated-staff', users, render).map(user => {
          const status = user.status === 'ACTIVE' ? 'Aktif' : 'Nonaktif';
          const actions = canManageDelegatedStaff(user) && (
            delegatedPermission('EDIT_STAFF_APPS') || delegatedPermission('EDIT_STAFF_STATUS') ||
            user.status === 'ACTIVE' && delegatedPermission('RESET_STAFF_PASSWORD'));
          const access = delegatedStaffApplications(user, directory.applications);
          const subtitle = [user.email, status, access.join(', ') || 'Tanpa akses'].filter(Boolean).join(' · ');
          return directoryRow(userName(user), subtitle, 'Kelola ' + userName(user),
            actions ? () => manageDelegatedStaff(company, directory, user) : null, false, 'Kelola',
            user.officeAdmin ? badge('Admin Kantor') : null);
        });
        list.replaceChildren(rows.length ? element('ul', { class: 'directory-list', 'aria-label': 'Daftar anggota kantor' }, rows)
          : empty(query ? 'Anggota kantor tidak ditemukan.' : 'Belum ada anggota kantor.'));
      }
      search.input.addEventListener('input', () => {
        pages['delegated-staff'] = 1;
        render();
      });
      render();
      search.input.focus({ preventScroll: true });
    } catch (error) {
      if (!dialog.open || dialogVersion !== version) return;
      content.removeAttribute('role');
      content.replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }

  function delegatedStaffForm(company, title, intro, fields, save, work) {
    const back = () => showDelegatedStaff(company);
    const form = element('form', {}, fields, formActions(save, 'Kembali', back));
    const version = openDialog(title, intro, form);
    form.querySelector('input,select')?.focus({ preventScroll: true });
    wireForm(form, async () => {
      const message = await work();
      if (dialog.open && dialogVersion === version) await showDelegatedStaff(company, message);
    });
  }

  function createDelegatedStaff(company, directory) {
    const name = field('Nama lengkap', 'input', { required: true, maxlength: 160, autocomplete: 'name' });
    const email = field('Email kantor', 'input', { type: 'email', required: true, maxlength: 320, autocomplete: 'off' });
    const password = field('Password awal', 'input', { type: 'password', required: true, minlength: 8, maxlength: 72, autocomplete: 'new-password' });
    const access = delegatedPermission('EDIT_STAFF_APPS') && directory.supportsPackageAccessOnCreate !== false
      ? packageAccessFields({ mode: 'FOLLOW_PACKAGE' }, directory.applications) : null;
    delegatedStaffForm(company, 'Tambah staf', company.name, [
      name.view, email.view, password.view,
      access?.view || element('p', { class: 'form-hint' }, 'Akses aplikasi staf mengikuti paket kantor.'),
    ], 'Buat akun', async () => {
      if (new TextEncoder().encode(password.input.value).length > 72) throw new Error('Password awal terlalu panjang. Coba kurangi karakter.');
      const packageAccess = access?.value();
      const created = await api(delegatedStaffPath(company), 'POST', {
        fullName: name.input.value.trim(), email: email.input.value.trim(), password: password.input.value,
        ...(packageAccess?.mode === 'RESTRICTED' && { packageAccess }),
      });
      password.input.value = '';
      return created?.staffSetup?.pending === true
        ? 'Akun staf dibuat. Profil aplikasi masih perlu disiapkan.' : 'Akun staf dibuat.';
    });
  }

  function manageDelegatedStaff(company, directory, user) {
    if (!canManageDelegatedStaff(user)) return;
    const path = delegatedStaffPath(company) + '/' + recordId(user.id);
    const back = () => showDelegatedStaff(company);
    const label = userName(user);
    const active = user.status === 'ACTIVE';
    const statusAction = active ? 'Nonaktifkan akun' : 'Aktifkan akun';
    const actions = [
      delegatedPermission('EDIT_STAFF_APPS') ? button('Ubah akses aplikasi', () => {
        const access = packageAccessFields({ mode: user.packageAccess?.mode || 'FOLLOW_PACKAGE',
          applications: delegatedStaffApplications(user, directory.applications) }, directory.applications);
        delegatedStaffForm(company, 'Ubah akses aplikasi', label, access.view, 'Simpan akses', async () => {
          await api(path + '/package-access', 'PUT', access.value());
          return 'Akses aplikasi staf disimpan.';
        });
      }) : null,
      delegatedPermission('EDIT_STAFF_STATUS') ? button(statusAction, () => {
        delegatedStaffForm(company, statusAction, label, element('p', { class: 'form-hint' }, active
          ? 'Staf akan keluar dari TAGTOG dan akses aplikasinya akan dihentikan.'
          : 'Staf dapat masuk lagi dengan akses aplikasi yang sudah ditetapkan.'), statusAction, async () => {
          await api(path + '/status', 'PUT', { status: active ? 'INACTIVE' : 'ACTIVE' });
          return active ? 'Akun staf dinonaktifkan.' : 'Akun staf diaktifkan.';
        });
      }, active ? 'danger-button' : 'secondary-button') : null,
      active && delegatedPermission('RESET_STAFF_PASSWORD') ? button('Reset password staf', () => {
        changeUserPassword(user, false, { endpoint: path + '/password', back, onSaved: message => showDelegatedStaff(company, message) });
      }) : null,
    ];
    openDialog('Kelola staf', user.email || label,
      element('div', { class: 'delegated-staff-actions' }, actions, button('Kembali', back)));
  }
  async function chooseFirstEmsAdmin(company) {
    const url='/api/admin/companies/'+recordId(company.id)+'/first-super-admin';
    const content=element('div',{role:'status'},'Memuat staf EMS…');
    const version=openDialog('Tunjuk Super Admin EMS pertama',company.name,content);
    const current=()=>dialog.open && version===dialogVersion;
    try {
      const {configured,managers,candidates}=await api(url);
      if (!current()) return;
      const close=button('Tutup',closeDialog);
      if (configured) {
        const names=managers.map(user=>user.name).join(', ');
        content.replaceChildren(element('p',{},names?'Super Admin EMS saat ini: '+names+'.':'Kantor ini sudah memiliki Super Admin EMS.'),
          element('p',{class:'form-hint'},'Pengelola EMS dapat menunjuk staf lain melalui Pengaturan EMS → Users → Roles.'),close);
        close.focus();
        return;
      }
      if (!candidates.length) {
        content.replaceChildren(element('p',{},'Belum ada staf aktif yang tertaut ke EMS di kantor ini.'),close);
        close.focus();
        return;
      }
      const member=field('Pilih staf','select',{required:true,value:''},[
        element('option',{value:'',disabled:true},'Pilih staf kantor'),
        ...candidates.sort((a,b)=>a.name.localeCompare(b.name,'id')).map(user=>
          element('option',{value:recordId(user.id)},user.name===user.email?user.email:user.name+' · '+user.email))
      ]);
      const form=element('form',{},member.view,
        element('p',{class:'form-hint'},'Staf ini dapat mengatur role pengguna EMS di '+company.name+'. Role TAGTOG staf tetap sama.'),
        formActions('Tunjuk sebagai Super Admin EMS','Batal'));
      wireForm(form,async()=>{
        const subject=member.input.value;
        const selected=candidates.find(user=>recordId(user.id)===subject);
        if (!selected) return;
        member.input.disabled=true;
        try {
          const result=await api(url,'PUT',{subject});
          if (result.assigned!==true || result.subject!==subject) throw new Error('Penunjukan belum dikonfirmasi.');
          if (current()) closeDialog();
          notify(selected.name+' ditunjuk sebagai Super Admin EMS untuk '+company.name+'.');
        } finally { member.input.disabled=false; }
      });
      content.removeAttribute('role');
      content.replaceChildren(form);
      member.input.focus();
    } catch (error) {
      if (current()) content.replaceChildren(element('p',{class:'form-error',role:'alert'},error.message),
        button('Coba lagi',()=>chooseFirstEmsAdmin(company)),button('Tutup',closeDialog));
    }
  }

  async function editStaffCreationLimit(company) {
    const title = 'Atur slot pembuatan akun';
    const url = `/api/admin/companies/${recordId(company.id)}/staff-creation`;
    const content = element('div', {role:'status'}, 'Memuat slot akun…');
    const version = openDialog(title, company.name, content);
    const current = () => dialog.open && version === dialogVersion;
    try {
      const quota = await api(url);
      if (!current()) return;
      if (!(quota?.limit === null || Number.isSafeInteger(quota?.limit)) || !Number.isSafeInteger(quota.used)) {
        throw new Error('Jumlah slot akun belum bisa diperiksa.');
      }
      const limit = field('Batas akun aktif', 'input', {
        type:'number', min:0, max:100000, step:1, required:true, value:quota.limit ?? '',
      });
      const unlimited = check('Tanpa batas', quota.limit === null);
      function updateLimitField() { limit.input.disabled = unlimited.input.checked; }
      unlimited.input.addEventListener('change', updateLimitField);
      updateLimitField();
      const usage = element('p', {class:'form-hint'}, `${quota.used} akun aktif, termasuk pengelola akun kantor.`);
      const hint = element('p', {class:'form-hint'}, 'Isi 0 untuk menutup pembuatan akun oleh pengelola kantor.');
      const form = element('form', {}, usage, unlimited.view, limit.view, hint, formActions('Simpan', 'Batal'));
      wireForm(form, async () => {
        const next = unlimited.input.checked ? null : limit.input.valueAsNumber;
        const saved = await api(url, 'PUT', {limit:next});
        if (saved?.limit !== next) throw new Error('Perubahan slot akun belum terkonfirmasi.');
        if (current()) closeDialog();
        notify(`Batas akun aktif untuk ${company.name} disimpan.`);
      });
      content.removeAttribute('role');
      content.replaceChildren(form);
      (limit.input.disabled ? unlimited.input : limit.input).focus();
    } catch (error) {
      if (!current()) return;
      content.replaceChildren(element('p', {class:'form-error'}, error.status === 404
        ? 'Pengaturan slot akun belum tersedia untuk kantor ini.' : error.message),
      button('Coba lagi', () => editStaffCreationLimit(company)), button('Tutup', closeDialog));
    }
  }

  const officeSetupPath = '/api/admin/office-setup';
  const setupLabels = {PMS:'Admin PMS',CRM:'Admin CRM',EMS:'Editor Event EMS'};
  const setupDescriptions = {PMS:'Proyek',CRM:'Kontak',EMS:'Acara'};
  let pendingSetups = new Map();
  let recentSetupId = null;
  let recentSetupLabel = 'Baru dibuat';
  let setupPoll;
  // A setup keeps running if its dialog was closed. Fetch only the pending
  // list while there is work. Refresh the whole roster once it finishes.
  function watchOfficeSetups() {
    clearTimeout(setupPoll);
    if (![...pendingSetups.values()].some(job=>job.status==='running')) return;
    const pending = pendingSetups;
    setupPoll = setTimeout(async()=>{
      if (document.hidden || dialog.open) return watchOfficeSetups();
      try {
        const rows = await api(officeSetupPath);
        if (pending!==pendingSetups) return;
        if (dialog.open) return watchOfficeSetups();
        const active = new Map(rows.map(job=>[job.companyId,job]));
        if ([...pending.keys()].some(id=>!active.has(id))) return await reloadBase();
        if (rows.some(job=>job.status!==pending.get(job.companyId)?.status)) {
          pendingSetups=active;
          renderCompanies();
        }
      } catch (error) {
        if (error.status===403 || error.status===401) return failure(error);
      }
      watchOfficeSetups();
    },3500);
  }

  function setupApplication(code,detail,control) {
    return element(control ? 'label' : 'div', {class:'setup-app', 'data-application':code},
      element('span',{class:'setup-app-code'},code),
      element('div',{class:'setup-app-text'},element('strong',{},setupDescriptions[code]),element('small',{},setupLabels[code])),
      control || detail);
  }

  function showOfficeSetup(job) {
    const path = officeSetupPath + '/' + recordId(job.companyId);
    const region = element('div',{class:'setup-progress',role:'status','aria-live':'polite'});
    const actions = element('div',{class:'form-actions'});
    const container = element('div',{class:'setup-result'},region,actions);
    const version = openDialog(job.name, job.plan + ' · Berakhir ' + packageDate(job.endsAt), container);
    const current = () => dialog.open && version === dialogVersion;
    let last = '';
    function schedule() {
      setTimeout(() => { if (current()) checkProgress(); },1800);
    }
    async function checkProgress(retry=false) {
      try {
        const updated = await api(path,retry?'POST':'GET');
        if (current()) draw(updated);
      } catch (error) {
        if (!current()) return;
        last = '';
        const message = error.status===401 ? 'Sesi berakhir. Masuk lagi sebagai Super Admin TAGTOG untuk melanjutkan.' :
          error.status===403 ? 'Akun ini tidak lagi bisa mengelola kantor.' : 'Status belum bisa dimuat. Periksa koneksi, lalu coba lagi.';
        region.replaceChildren(element('p',{class:'setup-message'},message));
        actions.replaceChildren(button('Tutup',closeDialog),button('Periksa lagi',()=>checkProgress(),'primary-button'));
      }
    }
    function draw(status) {
      const done = status.status === 'ready', running = status.status === 'running';
      if (running) schedule();
      const snapshot = JSON.stringify(status);
      if (snapshot===last) return;
      last = snapshot;
      if (done) pendingSetups.delete(status.companyId);
      else pendingSetups.set(status.companyId,status);
      watchOfficeSetups();
      renderCompanies();
      const heading = done ? (status.upgrade ? 'Aplikasi baru siap digunakan' : 'Kantor siap digunakan') : !running ? 'Penyiapan belum selesai' :
        ({workspace:'Menyiapkan aplikasi',package:'Mengaktifkan paket',profiles:'Memeriksa peran admin'})[status.step];
      const note = status.upgrade ? (done ? 'Paket sudah diperbarui. Admin Kantor bisa mengatur akses staf dari Pengguna Kantor.' :
        running ? 'Portal sedang menambahkan aplikasi ke kantor ini. Kamu bisa melihat progres di daftar kantor.' : status.message) :
        done ? 'Admin Kantor sudah bisa masuk ke TAGTOG dan menambah staf lewat Pengguna Kantor.' :
        running ? 'Kantor dan admin sudah tersimpan. Kamu bisa menutup jendela ini dan melihat progres di daftar kantor.' : status.message;
      const states = {waiting:'Menunggu', starting:'Menyiapkan', connected:'Terhubung', ready:'Siap', failed:'Perlu dicek'};
      region.dataset.state = status.status;
      region.replaceChildren(element('h3',{},element('span',{class:'setup-indicator','aria-hidden':'true'},done?'✓':running?'':'!'),heading),
        element('p',{class:'setup-message'},note),
        element('div',{class:'setup-apps'},status.applications.map(({application,state})=>setupApplication(application,
          element('span',{class:'setup-state','data-state':state},states[state])))));
      actions.replaceChildren(button(done?'Selesai':'Tutup',closeDialog,done?'primary-button':'secondary-button'));
      if (done) {
        const login = field('Tautan masuk Admin Kantor','input',{readonly:true,value:new URL('/login',location.origin).href});
        const copy = button('Salin tautan',async()=>{
          try {await navigator.clipboard.writeText(login.input.value);copy.textContent='Tersalin';}
          catch {login.input.select();}
        });
        region.append(element('div',{class:'setup-link'},login.view,copy));
        reloadBase().catch(failure);
      } else if (!running) {
        const again = button('Lanjutkan penyiapan',()=>{
          again.disabled=true;
          again.textContent='Memeriksa…';
          last='';
          checkProgress(true);
        },'primary-button');
        actions.append(again);
      }
    }
    draw(job);
  }

  function addOffice() {
    const name = field('Nama kantor','input',{required:true,maxlength:160,autocomplete:'organization',placeholder:'Karya Nusantara'});
    const code = field('Kode kantor','input',{required:true,maxlength:64,pattern:'[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}',autocomplete:'off'});
    let customCode = false;
    code.input.addEventListener('input',()=>{customCode=!!code.input.value;});
    name.input.addEventListener('input',()=>{
      if (!customCode) code.input.value=name.input.value.toUpperCase().replace(/[^A-Z0-9]+/g,'-').slice(0,64).replace(/^-|-$/g,'');
    });
    const admin = field('Nama lengkap','input',{required:true,maxlength:160,autocomplete:'off'});
    const email = field('Email kantor','input',{required:true,type:'email',maxlength:320,autocomplete:'off'});
    const password = field('Password awal','input',{required:true,type:'password',minlength:8,maxlength:72,autocomplete:'new-password',placeholder:'Minimal 8 karakter'});
    const toggle = button('Lihat',()=>{
      const reveal = password.input.type === 'password';
      password.input.type = reveal ? 'text':'password';
      toggle.textContent = reveal ? 'Tutup':'Lihat';
      toggle.setAttribute('aria-label',reveal?'Sembunyikan password':'Lihat password');
    },'text-button setup-toggle');
    toggle.setAttribute('aria-label','Lihat password');
    toggle.setAttribute('aria-controls',password.input.id);
    const account = element('div',{class:'setup-password'},password.view,toggle);
    const choices = Object.keys(setupLabels).map(code=>{
      const input=element('input',{type:'checkbox',value:code,'aria-label':code+' · '+setupLabels[code]});
      return {input,view:setupApplication(code,null,input)};
    });
    const plan = field('Nama paket','input',{required:true,maxlength:120,placeholder:'Paket Operasional',autocomplete:'off'});
    const ends = field('Berakhir pada (WIB)','input',{required:true,type:'datetime-local'});
    const range=element('div',{class:'setup-duration'});
    for (const [months,title] of [[1,'1 bulan'],[3,'3 bulan'],[12,'1 tahun']]) {
      range.append(button(title,()=>{
        const start=wibInput(new Date().toISOString()).slice(0,16);
        ends.input.value=wibInput(durationEnd(start,months,'months')).slice(0,16);
      },'text-button'));
    }
    const group = (label,...items)=>element('fieldset',{},element('legend',{},label),items);
    const left = element('div',{class:'setup-column'},group('Kantor',name.view,code.view),
      group('Admin Kantor',admin.view,email.view,account));
    const right = element('div',{class:'setup-column'},group('Paket',plan.view,ends.view,range),
      group('Aplikasi dan peran admin',element('div',{class:'setup-apps'},choices.map(c=>c.view))));
    const form = element('form',{class:'setup-form'},element('div',{class:'setup-grid'},left,right),
      formActions('Buat kantor','Batal'));
    wireForm(form,async()=>{
      const applications=choices.filter(c=>c.input.checked).map(c=>c.input.value);
      if (!applications.length) throw new Error('Pilih minimal satu aplikasi untuk kantor ini.');
      const endsAt=wibInstant(ends.input.value);
      if (Date.parse(endsAt)<=Date.now()) throw new Error('Tanggal berakhir harus setelah waktu sekarang.');
      if (new TextEncoder().encode(password.input.value).length>72) throw new Error('Password terlalu panjang. Kurangi jumlah karakter.');
      const result=await api(officeSetupPath,'POST',{
        company:{name:name.input.value.trim(),code:code.input.value.trim(),status:'ACTIVE'},
        owner:{fullName:admin.input.value.trim(),email:email.input.value.trim(),password:password.input.value},
        package:{name:plan.input.value.trim(),applications,endsAt},
      });
      password.input.value='';
      recentSetupId=result.companyId;
      recentSetupLabel='Baru dibuat';
      state.companySearch='';
      $('#company-search').value='';
      pages.companies=1;
      if (dialog.open && version===dialogVersion) showOfficeSetup(result);
      await reloadBase().catch(failure);
    });
    const version=openDialog('Tambah kantor','Pilih aplikasi yang akan dipakai kantor ini. Paket mulai berlaku saat kantor dibuat.',form,{wide:true});
  }

  function editCompany(company = null) {
    if (!company && state.session?.officeSetup===true) return addOffice();
    const name = field('Nama company', 'input', { required: true, maxlength: 160, value: company?.name || '', autocomplete: 'organization' });
    const code = field('Kode company', 'input', { required: true, maxlength: 64, pattern: '[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}', value: company?.code || '', placeholder: 'KODE_KANTOR', autocomplete: 'off' });
    if (!company && state.session?.officeOwnerOnCreate === true) {
      const ownerName = field('Nama owner', 'input', { required:true, maxlength:160, autocomplete:'off' });
      const ownerEmail = field('Email owner', 'input', { type:'email', required:true, maxlength:320, autocomplete:'off' });
      const password = field('Password awal owner', 'input', { type:'password', required:true, minlength:8, maxlength:72, autocomplete:'new-password' });
      const ownerGroup = element('fieldset', {}, element('legend', {}, 'Akun owner pertama'),
        ownerName.view, ownerEmail.view, password.view);
      const form = element('form', {}, name.view, code.view, ownerGroup, formActions('Buat kantor dan owner', 'Batal'));
      wireForm(form, async () => {
        if (new TextEncoder().encode(password.input.value).length > 72) {
          throw new Error('Password terlalu panjang. Coba kurangi beberapa karakter, terutama emoji atau simbol khusus.');
        }
        const office = await api('/api/admin/companies/with-owner', 'POST', {
          company:{name:name.input.value.trim(), code:code.input.value.trim(), status:'ACTIVE'},
          owner:{fullName:ownerName.input.value.trim(), email:ownerEmail.input.value.trim(), password:password.input.value},
        });
        password.input.value = '';
        const created = office.company;
        const loginPath = office.loginPath === '/login?office=' + created.id ? office.loginPath : '/login';
        const login = field('Tautan login owner', 'input', {type:'url',readonly:true,value:new URL(loginPath,location.origin).href});
        const copy = button('Salin tautan', async () => {
          try { await navigator.clipboard.writeText(login.input.value); notify('Tautan disalin.'); }
          catch { login.input.select(); }
        });
        const actions = element('div', {class:'form-actions'}, copy,
          button('Atur paket', () => editCompanyPackage(created), 'primary-button'));
        openDialog('Kantor dan akun owner dibuat', 'Atur paket untuk mengaktifkan aplikasi kantor ini.',
          element('div', {}, login.view, actions));
        await reloadBase().catch(failure);
      });
      openDialog('Buat kantor dan owner', 'Owner langsung bisa masuk TAGTOG sebagai Pengelola Akun Kantor.', form);
      return;
    }
    const status = field('Status company', 'select', { value: company?.status || 'ACTIVE' }, [element('option', { value: 'ACTIVE' }, 'Aktif'), element('option', { value: 'SUSPENDED' }, 'Tidak aktif')]);
    const form = element('form', {}, name.view, code.view, element('p', { class: 'form-hint' }, 'Gunakan kode unik dengan 1–64 karakter: huruf, angka, garis bawah, atau tanda hubung.'), status.view, element('p', { class: 'form-hint' }, centralPermissions() ? 'Company tidak aktif menolak akses aplikasi seluruh anggota.' : 'Company tidak aktif menolak akses aplikasi seluruh anggota. Hak tindakan akun diatur di masing-masing aplikasi.'), formActions(company ? 'Simpan company' : 'Tambah company'));
    wireForm(form, async () => {
      await api(company ? `/api/admin/companies/${recordId(company.id)}` : '/api/admin/companies', company ? 'PUT' : 'POST', { name: name.input.value.trim(), code: code.input.value.trim(), status: status.input.value });
      closeDialog(); notify(company ? 'Company diperbarui.' : 'Company ditambahkan. Pilih company ini untuk akun anggotanya.');
      await reloadBase().catch(failure);
    });
    openDialog(company ? 'Edit company' : 'Tambah company', 'Identitas kantor untuk mengelompokkan akun anggotanya.', form);
  }
  function assignCompany(user) {
    const company = companySelect('Company akun', user.company?.id);
    const form = element('form', {}, company.view, element('p', { class: 'form-hint' }, accountAppSettings() ? 'Pilih kantor pemilik akun ini. Matikan akses aplikasi jika akun akan pindah company. Perubahan company mengakhiri sesi aplikasi sebelumnya.' : 'Pilih kantor pemilik akun ini. Perubahan company mengakhiri sesi aplikasi sebelumnya. Pilih “Belum ada kantor” untuk melepas akses kantor.'), formActions('Simpan company'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/company`, 'PUT', { companyId: company.input.value ? numericId(company.input.value) : null });
      closeDialog(); notify(`Company untuk ${userName(user)} diperbarui.`); await reloadBase().catch(failure);
    });
    openDialog('Atur company akun', `${userName(user)} · ${user.email || ''}`, form);
  }
  function officeAdminSettings() {
    return state.session?.isAdmin === true && state.session.officeStaffEnabled === true;
  }

  function canConfigureOfficeAdmin(user) {
    return officeAdminSettings() && Boolean(user.company?.id)
      && user.actorType !== 'SERVICE' && !isOwnUser(user) && !platformUser(user);
  }

  function chooseOfficeAdmin(company) {
    const candidates = state.users
      .filter(user => String(user.company?.id) === String(company.id) && canConfigureOfficeAdmin(user))
      .sort((a, b) => userName(a).localeCompare(userName(b), 'id'));
    if (!candidates.length) {
      openDialog('Atur pengelola akun kantor', company.name, element('p', { class: 'form-hint' },
        'Tambahkan atau aktifkan akun staf di kantor ini untuk memilih pengelola akun.'));
      return;
    }
    const member = field('Pilih staf', 'select', { required: true, value: '' }, [
      element('option', { value: '', disabled: true }, 'Pilih akun staf'),
      ...candidates.map(user => element('option', { value: recordId(user.id) },
        [userName(user), user.email, user.status === 'ACTIVE' ? null : 'Nonaktif'].filter(Boolean).join(' · '))),
    ]);
    const form = element('form', {}, member.view, formActions('Lanjut', 'Batal'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      const selected = candidates.find(user => recordId(user.id) === member.input.value);
      if (selected) editOfficeAdmin(selected);
    });
    openDialog('Atur pengelola akun kantor', company.name, form);
  }

  async function editOfficeAdmin(user) {
    const url = '/api/admin/office-admins/' + recordId(user.id);
    const content = element('div', { role: 'status' }, 'Memuat pengaturan pengelola akun kantor…');
    const version = openDialog('Pengelola Akun Kantor', `${userName(user)} · ${user.company.name}`, content);
    const isCurrent = () => dialog.open && version === dialogVersion;
    try {
      const response = await api(url);
      if (!isCurrent()) return;
      const current = response?.data ?? response;
      if (typeof current?.enabled !== 'boolean') throw new Error('Status pengelola akun kantor belum bisa diperiksa.');
      const canGrant = user.status === 'ACTIVE' && user.company.status === 'ACTIVE';
      const setting = check('Izinkan kelola staf kantor', current.enabled,
        'Pengelola dapat membuat dan menonaktifkan akun staf serta memilih aplikasi sesuai paket kantornya.');
      setting.input.disabled = !canGrant && !current.enabled;
      const actions = formActions('Simpan', 'Batal');
      const submit = actions.querySelector('button[type=submit]');
      submit.disabled = true;
      setting.input.addEventListener('change', () => {
        submit.disabled = setting.input.checked === current.enabled;
      });
      const activationHint = setting.input.disabled ? element('p', { class: 'form-hint' },
        'Akun dan kantor perlu aktif untuk memberikan izin ini.') : null;
      const form = element('form', {}, setting.view, activationHint, actions);
      wireForm(form, async () => {
        const enabled = setting.input.checked;
        if (enabled === current.enabled) return;
        setting.input.disabled = true;
        try {
          const saved = await api(url, 'PUT', { enabled, expectedCompanyId: numericId(user.company.id) });
          if ((saved?.data ?? saved)?.enabled !== enabled) throw new Error('Perubahan pengelola akun kantor belum terkonfirmasi.');
          if (isCurrent()) closeDialog();
          notify(enabled
            ? `${userName(user)} ditetapkan sebagai pengelola akun ${user.company.name}.`
            : `Izin kelola akun kantor ${userName(user)} dicabut.`);
        } finally {
          setting.input.disabled = false;
        }
      });
      content.removeAttribute('role');
      content.replaceChildren(form);
      setting.input.focus({ preventScroll: true });
    } catch (error) {
      if (!isCurrent()) return;
      content.removeAttribute('role');
      content.replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }

  function configuredStaffProfiles(companyId) {
    return (state.session?.staffProfileSetup || []).filter(row => String(row.companyId) === String(companyId))
      .map(row => row.application);
  }

  function packageAccessFields(policy, included) {
    const mode = field('Aturan akses aplikasi', 'select', { value: policy?.mode || 'FOLLOW_PACKAGE' }, [
      element('option', { value: 'FOLLOW_PACKAGE' }, 'Ikuti paket kantor'),
      element('option', { value: 'RESTRICTED' }, 'Batasi akses akun'),
    ]);
    const choices = packageApplications.map(code => {
      const carried = policy?.applications?.includes(code) === true;
      const inPackage = !included || included.includes(code);
      const choice = check(code, carried || (policy?.mode === 'FOLLOW_PACKAGE' && !!included && inPackage),
        inPackage ? '' : 'Di luar paket');
      choice.input.disabled = !inPackage && !carried;
      return { code, ...choice };
    });
    const choicesView = element('fieldset', { class: 'account-package-apps' },
      element('legend', {}, 'Aplikasi yang boleh dibuka'),
      element('div', { class: 'checkbox-list package-app-options' }, choices.map(choice => choice.view)),
      element('p', { class: 'form-hint' }, 'Hilangkan centang untuk mencabut akses aplikasi. Profil dan data aplikasi tetap tersimpan.'));
    const sync = () => {
      choicesView.hidden = mode.input.value !== 'RESTRICTED';
      choicesView.disabled = choicesView.hidden;
    };
    mode.input.addEventListener('change', sync);
    sync();
    const view = element('div', { class: 'account-package-setting' }, mode.view,
      element('p', { class: 'form-hint' }, 'Akses aplikasi mengikuti paket aktif kantor akun ini.'),
      choicesView);
    return {
      view,
      value: () => ({
        mode: mode.input.value,
        applications: mode.input.value === 'RESTRICTED'
          ? choices.filter(choice => choice.input.checked).map(choice => choice.code) : [],
      }),
      selected: () => mode.input.value === 'FOLLOW_PACKAGE' ? included ?? []
        : choices.filter(choice => choice.input.checked && !choice.input.disabled).map(choice => choice.code),
    };
  }
  function packageAccessForm(current) {
    const url = '/api/admin/users/' + recordId(current.id);
    const version = dialogVersion;
    const access = packageAccessFields(current.packageAccess);
    const form = element('form', {}, access.view, formActions('Simpan akses', 'Batal'));
    wireForm(form, async () => {
      await api(url + '/package-access', 'PUT', {
        ...access.value(), expectedVersion: current.packageAccess.version, expectedCompanyId: current.company.id,
      });
      if (dialog.open && version === dialogVersion) closeDialog();
      notify('Akses aplikasi akun diperbarui.');
      await reloadBase().catch(failure);
    });
    return form;
  }
  async function editPackageAccess(user) {
    const url = '/api/admin/users/' + recordId(user.id);
    const content = element('div', { role: 'status' }, 'Memuat pengaturan akses…');
    const version = openDialog('Batasi akses akun', `${userName(user)} · ${user.company.name}`, content);
    try {
      const current = await api(url);
      if (!dialog.open || version !== dialogVersion) return;
      if (!current?.packageAccess || current.company?.id !== user.company.id) {
        throw new Error('Data akun atau company berubah. Muat ulang daftar akun.');
      }
      const form = packageAccessForm(current);
      content.removeAttribute('role');
      content.replaceChildren(form);
      form.querySelector('select').focus({preventScroll: true});
    } catch (error) {
      if (!dialog.open || version !== dialogVersion) return;
      content.removeAttribute('role');
      content.replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }
  function accountApplicationsForm(settings, url) {
    const choices = settings.apps.map(app => {
      const inherited = app.inherited && !app.enabled;
      const detail = app.reason || (app.effective ? 'Akses aktif.' : 'Termasuk dalam paket company.');
      const field = check(app.code, app.enabled || inherited, detail);
      field.input.disabled = !app.canGrant && !app.enabled;
      return { ...field, app };
    });
    const actions = choices.some(choice => !choice.input.disabled) ? formActions('Simpan akses aplikasi') : null;
    const selected = () => choices.filter(choice => choice.input.disabled ? choice.app.enabled : choice.input.checked)
      .map(choice => choice.app.code);
    const version = dialogVersion;
    const form = element('form', {},
      !settings.company ? element('p', { class: 'notice' }, 'Pilih company di daftar akun sebelum menambahkan akses aplikasi.') : null,
      !settings.accountActive ? element('p', { class: 'notice' }, 'Akun belum aktif. Akses berlaku setelah akun diaktifkan.') : null,
      element('fieldset', {}, element('legend', {}, 'Aplikasi yang dapat dibuka'),
        element('div', { class: 'checkbox-list' }, choices.map(choice => choice.view)),
        element('p', { class: 'form-hint' }, 'Hilangkan centang untuk mencabut akses aplikasi. Profil dan data aplikasi tetap tersimpan.')),
      element('p', { class: 'form-hint' }, centralPermissions() ? 'Atur izin kerja dari menu Role & izin aplikasi pada akun pengguna.' : 'Atur izin kerja di aplikasi masing-masing.'),
      actions);
    if (actions) wireForm(form, async () => {
      await api(url, 'PUT', { applications: selected(), expectedRevision: settings.revision });
      if (dialog.open && version === dialogVersion) closeDialog();
      notify('Akses aplikasi diperbarui.');
      await reloadBase().catch(failure);
    });
    return form;
  }
  async function editAccountApplications(user) {
    const url = '/api/admin/users/' + recordId(user.id) + '/applications';
    const content = element('div', { role: 'status' }, 'Memuat akses aplikasi…');
    const version = openDialog('Akses aplikasi', userName(user) + ' · ' + (user.company?.name || 'Belum ada company'), content);
    try {
      const settings = await api(url);
      if (!dialog.open || version !== dialogVersion) return;
      content.removeAttribute('role');
      content.replaceChildren(accountApplicationsForm(settings, url));
    } catch (error) {
      if (!dialog.open || version !== dialogVersion) return;
      content.replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }

  const groupDescriptions = new Map([
    ['Full access to all systems and features.', 'Administrator utama yang mengelola pengguna dan akses di seluruh sistem.'],
    ['Least-privilege on-site scanner / booth-owner access (EMS-SCAN). No organizer powers.', 'Petugas check-in atau booth yang memindai tiket lewat EMS Scan.'],
    ["Rented workspace: administers the events assigned to their client account. Cannot create events or see other clients' data.", 'Admin klien yang mengelola event yang sudah ditugaskan kepada kliennya.'],
    ['Rented workspace, staff member: same event scope as their client admin, for day-to-day operations.', 'Staf klien yang membantu operasional pada event milik klien yang sama.']
  ]);

  function renderRoles() {
    const roles = state.roles.filter(ordinaryRole);
    const visibleRoles = pageRecords('roles', roles, renderRoles);
    $('#roles-list').replaceChildren(...(visibleRoles.length ? visibleRoles.map(role => element('article', { class: 'role-card' },
      element('div', { class: 'role-card-top' }, element('span', { class: 'role-code' }, role.code), badge(role.status || 'ACTIVE', role.status === 'INACTIVE' ? 'inactive' : 'active')),
      element('h3', {}, roleName(role)), role.description ? element('p', {}, groupDescriptions.get(role.description) || role.description) : null,
      element('div', { class: 'cell-actions' }, button('Pilih aplikasi', () => editRoleAccess(role), 'text-button'))
    )) : [empty('No roles found. Create a role to define application access.')]));
  }
  async function reloadBase() {
    if (hasPackageAdminAccess()) {
      const [, companies] = await Promise.all([refreshDelegatedPermissions(), api('/api/tagtog-admin/companies')]);
      if (!Array.isArray(companies)) throw new Error('Daftar kantor belum dapat dimuat.');
      state.companies = companies;
      renderCompanies();
      return;
    }
    const [users, roles, companies, instances, pending] = await Promise.all([api('/api/admin/users'), api('/api/admin/roles'),
      api('/api/admin/companies'), api('/api/admin/application-instances'), state.session?.officeSetup ? api(officeSetupPath) : []]);
    pendingSetups = new Map(pending.map(job=>[job.companyId,job]));
    watchOfficeSetups();
    if (!Array.isArray(users) || !Array.isArray(roles) || !Array.isArray(companies) || !Array.isArray(instances)) throw new Error('The access service returned an invalid list.');
    state.users = users; state.roles = roles; state.companies = companies; state.instances = instances;
    directoryAccess = null;
    userDirectory.request?.controller.abort();
    userDirectory.request = null;
    if (!state.companies.some(company => String(company.id) === state.mappingCompany)) {
      state.mappingCompany = String(instances[0]?.companyId || '');
      pages.links = 1;
    }
    $('#mapping-company').replaceChildren(element('option',{value:''},'Pilih company'),...companies.map(company=>element('option',{value:recordId(company.id)},`${company.name}${company.status==='ACTIVE'?'':' · Tidak aktif'}`)));
    $('#mapping-company').value=state.mappingCompany;
    renderCompanyFilter(); renderUsers(); renderRoles(); renderCompanies();
    if (centralAccountManagement()) void loadDirectoryApplications();
    else await loadDirectoryApplications();
  }
  function createUser() {
    const selectedApp = centralAccountManagement() && permissionApps.includes(userDirectory.view) ? userDirectory.view : null;
    const name = field('Nama lengkap', 'input', { required: true, maxlength: 160, autocomplete: 'name' });
    const email = field('Email', 'input', { type: 'email', required: true, maxlength: 254, autocomplete: 'off' });
    const password = field('Password awal', 'input', { type: 'password', required: true, minlength: 8, maxlength: 128, autocomplete: 'new-password' });
    const company = selectedApp
      ? field('Company','select',{required:true,value:state.companyFilter},managedUserCompanies(selectedApp)
        .map(item=>element('option',{value:recordId(item.id)},item.name)))
      : companySelect('Kantor (opsional)', state.companies.some(item => String(item.id) === state.companyFilter) ? state.companyFilter : '');
    const choices = state.roles.filter(role => ordinaryRole(role) && role.status === 'ACTIVE' &&
      (!managesPlatformAdmins() || role.code !== 'SUPER_ADMIN') &&
      (!applicationOwnedPermissions() || role.code === 'SUPER_ADMIN'))
      .map(role => ({ role, ...check(roleName(role), false, role.code) }));
    const access = packageAccessPolicy() ? packageAccessFields() : null;
    const pms = !centralAccountManagement() && !access && pmsOnboardingCompany() ? check('Beri akses PMS', false, 'Staf baru mendapat profil User · Internal di PMS.') : null;
    const firstAccess = element('div', { hidden: true });
    const initialAccessStatus = element('p', { class: 'form-hint', role: 'status', hidden: true });
    let staffAccess;
    let currentCompany = null;
    let loadingApps = false;
    let requestId = 0;
    const profileSetupEnabled = () => Boolean((access || accountAppSettings()) &&
      configuredStaffProfiles(company.input.value).length);
    async function loadInitialApps() {
      currentCompany = company.input.value;
      const id = ++requestId;
      const configured = configuredStaffProfiles(currentCompany);
      staffAccess = null;
      firstAccess.hidden = true;
      firstAccess.replaceChildren();
      loadingApps = profileSetupEnabled();
      initialAccessStatus.hidden = !loadingApps;
      if (access) access.view.hidden = loadingApps || !currentCompany;
      if (!loadingApps) return;
      initialAccessStatus.textContent = 'Memuat aplikasi dari paket kantor…';
      try {
        const plan = await api('/api/admin/companies/' + recordId(currentCompany) + '/package');
        if (id !== requestId) return;
        const included = plan?.active && Array.isArray(plan.applications) ? plan.applications : [];
        const apps = Object.keys(staffRoleLabels).filter(code => included.includes(code) && configured.includes(code))
          .map(code => ({ code, checked:false }));
        const profiles = apps.map(({code}) => ({ application:code, state:'missing',
          options:Object.entries(staffRoleLabels[code]).map(([code,label]) => ({code,label})) }));
        staffAccess = staffAccessGrid(apps, profiles, access && apps.length === included.length ? {mode:'RESTRICTED'} : null);
        firstAccess.replaceChildren(staffAccess.view);
        firstAccess.hidden = false;
        initialAccessStatus.hidden = true;
      } catch {
        if (id !== requestId) return;
        initialAccessStatus.textContent = 'Paket kantor belum bisa dimuat. Pilih kembali kantor untuk mencoba lagi.';
      } finally {
        if (id === requestId) loadingApps = false;
      }
    }
    const roles = element('fieldset', {}, element('legend', {}, applicationOwnedPermissions() ? 'Administrator TAGTOG' : 'Kelompok akses TAGTOG'), element('div', { class: 'checkbox-list' }, choices.length ? choices.map(choice => choice.view) : 'Belum ada kelompok aktif.'));
    const advanced = element('details', { class: 'account-advanced' },
      element('summary', {}, 'Pengaturan lanjutan'), roles);
    const hint = element('p', { class: 'form-hint' }, access
      ? 'Pilih kantor untuk melihat aplikasi yang tersedia.'
      : accountAppSettings() ? 'Setelah akun dibuat, pilih Akses aplikasi untuk menentukan aplikasi yang bisa dibuka.' : 'Akun tanpa role belum memiliki akses aplikasi.');
    const actions = formActions(portalStaffDirectory() ? 'Buat akun' : 'Create user', 'Batal');
    const form = element('form', {}, name.view, email.view, password.view, element('p', { class: 'form-hint' }, 'Gunakan minimal 8 karakter. Berikan password langsung kepada staf.'), company.view,
      access?.view, firstAccess, initialAccessStatus,
      pms ? element('div', { class: 'checkbox-list' }, pms.view) : null, hint, advanced, actions);
    const elevatedRole = choices.find(choice => choice.role.code === 'SUPER_ADMIN');
    const sync = () => {
      const hasCompany = company.input.value !== '';
      if (applicationOwnedPermissions()) advanced.hidden = hasCompany || choices.length === 0 || pms?.input.checked === true;
      if (elevatedRole && (access || accountAppSettings())) {
        elevatedRole.input.disabled = hasCompany;
        if (hasCompany) elevatedRole.input.checked = false;
      }
      if (access) {
        access.view.hidden = !hasCompany || profileSetupEnabled();
        hint.hidden = hasCompany;
      }
      if (pms) {
        const modernSetup = profileSetupEnabled();
        const eligible = !modernSetup && state.companies.some(item => item.id === pmsOnboardingCompany() && String(item.id) === company.input.value && item.status === 'ACTIVE');
        pms.input.disabled = !eligible;
        pms.view.hidden = modernSetup;
        if (!eligible) pms.input.checked = false;
        if (!applicationOwnedPermissions()) advanced.hidden = pms.input.checked;
        roles.disabled = pms.input.checked;
        hint.hidden = pms.input.checked || modernSetup;
        password.input.maxLength = pms.input.checked ? 72 : 128;
        actions.querySelector('button[type=submit]').textContent = pms.input.checked ? 'Buat akun dan beri akses PMS' : 'Buat akun';
      }
      if (currentCompany !== company.input.value) void loadInitialApps();
    };
    company.input.addEventListener('change', sync);
    pms?.input.addEventListener('change', sync);
    sync();
    wireForm(form, async () => {
      if (loadingApps) throw new Error('Tunggu sampai paket kantor selesai dimuat.');
      const account = {
        fullName: name.input.value.trim(),
        email: email.input.value.trim(),
        password: password.input.value,
        companyId: company.input.value ? numericId(company.input.value) : null
      };
      if (profileSetupEnabled() && !staffAccess) throw new Error('Muat kembali paket kantor sebelum menyimpan.');
      if (access && account.companyId !== null) account.packageAccess = staffAccess
        ? {mode:'RESTRICTED', ...staffAccess.access()} : access.value();
      const withPms = pms?.input.checked === true;
      let created;
      if (withPms) {
        try { await api('/api/admin/pms/onboarding', 'POST', account); }
        catch (error) {
          if (!['PMS_IAM_ACCOUNT_EXISTS', 'PMS_STAFF_SETUP_PENDING', 'PMS_EXISTING_PROFILE_NEEDS_LINK'].includes(error.code)) throw error;
          password.input.value = '';
          closeDialog();
          state.companyFilter = 'all';
          state.filter = account.email;
          clearApplicationFilter();
          pages.users = 1;
          $('#user-search').value = account.email;
          failure(error);
          await reloadBase().catch(failure);
          return;
        }
      } else {
        created = await api('/api/admin/users', 'POST', {
          ...account,
          roleIds: choices.filter(choice => choice.input.checked && !choice.input.disabled).map(choice => numericId(choice.role.id)),
          ...(staffAccess ? { initialRoles: staffAccess.roles() } : {}),
        });
      }
      password.input.value = '';
      closeDialog();
      notify(withPms ? 'Akun dan akses PMS aktif. Bagikan tautan masuk TAGTOG ini ke staf.'
        : created?.staffSetup ? staffSetupMessage(created.staffSetup)
        : created?.pmsSetupPending === true ? 'Akun TAGTOG dibuat. Pilih Siapkan akses PMS untuk menyelesaikan profil staf.'
        : 'Akun TAGTOG dibuat. Pengguna bisa masuk dengan email dan password awal.');
      if (withPms) {
        $('#page-message').append(' ', element('a', { href: '/login?workspace=pms', target: '_blank', rel: 'noopener noreferrer' }, 'Tautan masuk staf PMS'));
      } else if (account.companyId && created?.loginPath === '/login?office=' + account.companyId) {
        $('#page-message').append(' ', element('a', { href: created.loginPath, target: '_blank', rel: 'noopener noreferrer' }, 'Tautan masuk staf kantor'));
      }
      await reloadBase().catch(failure);
      if (created?.staffSetup && (created.staffSetup.pending || created.staffSetup.profiles.some(row => row.state !== 'ready'))) {
        editStaffApplications(created, created.staffSetup);
      }
      if (created && centralAccountManagement() && created.company?.id) {
        const staff = state.users.find(user=>user.id===created.id) || created;
        editCentralPermissions(staff,selectedApp?{app:selectedApp,section:'account'}:{});
      }
    });
    openDialog(selectedApp ? 'Tambah pengguna ' + selectedApp.toUpperCase() : portalStaffDirectory() ? 'Tambah staf' : 'Create central account',
      applicationOwnedPermissions() ? 'Pilih kantor, centang aplikasi, lalu pilih peran staf.' :
        centralAccountManagement() ? 'Buat akun TAGTOG, lalu siapkan akun aplikasi dari sini.' : 'Create an IAM identity and choose its initial roles.', form);
  }
  function editStaffProfile(user) {
    const name = field('Nama lengkap','input',{value:user.fullName,required:true,maxlength:160,autocomplete:'name'});
    const email = field('Email masuk TAGTOG','input',{value:user.email,required:true,type:'email',maxlength:254,autocomplete:'off'});
    const form = element('form',{},name.view,email.view,
      element('p',{class:'form-hint'},'Perubahan email mengakhiri sesi masuk staf. Staf bisa masuk lagi dengan email baru dan password yang sama.'),
      formActions('Simpan profil'));
    wireForm(form,async()=>{
      const saved = await api('/api/admin/users/' + recordId(user.id) + '/profile','PUT',{
        companyId:user.company.id,expectedEmail:user.email,expectedName:user.fullName,fullName:name.input.value.trim(),email:email.input.value.trim()
      });
      closeDialog();
      notify('Profil staf tersimpan.');
      await reloadBase().catch(failure);
      showUserInfo(state.users.find(member=>member.id===saved.id) || saved);
    });
    openDialog('Edit profil staf',user.company.name,form);
  }
  function preparePmsStaff(user) {
    const openLinks = button('Buka Account links', async () => {
      closeDialog();
      state.mappingApp = 'pms';
      state.mappingCompany = recordId(user.company.id);
      pages.links = 1;
      $('#mapping-system').value = 'pms';
      $('#mapping-company').value = state.mappingCompany;
      await selectTab('links', true);
    });
    openLinks.hidden = true;
    const form = element('form', {},
      element('p', { class: 'form-hint' }, 'Akses PMS diaktifkan setelah profil staf tersedia. Profil baru mendapat role User dan tipe Internal.'),
      openLinks, formActions('Siapkan akses PMS'));
    wireForm(form, async () => {
      try { await api(`/api/admin/pms/onboarding/${recordId(user.id)}`, 'POST', {}); }
      catch (error) { if (error.code === 'PMS_EXISTING_PROFILE_NEEDS_LINK') openLinks.hidden = false; throw error; }
      closeDialog(); notify(`Akses PMS untuk ${userName(user)} aktif.`);
      await reloadBase().catch(failure);
    });
    openDialog('Siapkan akses PMS', `${userName(user)} · ${user.company.name}`, form);
  }
  function staffSetupMessage(result, created = true) {
    const saved = created ? 'Akun TAGTOG dibuat.' : 'Akses aplikasi disimpan.';
    if (result.pending || result.profiles.some(row => row.state !== 'ready')) return saved + ' Periksa penyiapan akun aplikasi.';
    if (!result.profiles.length) return saved;
    return saved + ' Staf bisa langsung membuka ' + result.profiles.map(row => row.application).join(', ') + '.';
  }

  async function editStaffApplications(user, initial) {
    const content = element('div', { class: 'staff-app-editor', role: 'status' }, 'Memuat akses dan peran…');
    const version = openDialog('Edit akses aplikasi', userName(user) + ' · ' + user.company.name, content);
    const stillOpen = () => dialog.open && version === dialogVersion;
    const companyId = recordId(user.company.id);
    const url = '/api/admin/users/' + recordId(user.id);
    const staff = '/api/admin/companies/' + companyId + '/users/' + recordId(user.id);
    const reviews = new Map((initial?.profiles || []).map(row => [row.application, row]));

    async function confirmIdentity(issue, control) {
      control.disabled = true;
      try {
        const saved = await api(staff + '/staff-profiles', 'POST', {
          application:issue.application, existingUserId:issue.candidateId,
        });
        if (!stillOpen()) return;
        const confirmed = saved.profiles.find(item => item.application === issue.application);
        reviews.set(issue.application, confirmed?.state === 'ready' ? {state:'confirmed',role:issue.role} : confirmed);
        await load();
      } catch (error) {
        if (stillOpen()) { control.disabled = false; failure(error); }
      }
    }

    async function load() {
      try {
        const current = await api(url);
        if (!stillOpen()) return;
        if (current?.id !== user.id || current.company?.id !== user.company.id || platformUser(current)) {
          throw new Error('Akun atau kantor berubah. Muat ulang daftar staf.');
        }
        const policy = current.packageAccess && packageAccessPolicy() ? current.packageAccess : null;
        if (!policy && !accountAppSettings()) throw new Error('Akses aplikasi belum bisa diatur.');
        const active = current.status === 'ACTIVE' && current.company.status === 'ACTIVE';
        const [settings, roles] = await Promise.all([
          api(policy ? '/api/admin/companies/' + companyId + '/package' : url + '/applications'),
          active ? api(staff + '/staff-roles') : {profiles:[]},
        ]);
        if (!stillOpen()) return;
        if (!policy && settings.company?.id !== current.company.id) {
          throw new Error('Kantor berubah. Muat ulang daftar staf.');
        }
        const apps = [];
        for (const code of Object.keys(staffRoleLabels)) {
          if (policy) {
            const included = settings?.active === true && settings.applications?.includes(code);
            const checked = policy.mode === 'FOLLOW_PACKAGE' ? !!included : policy.applications.includes(code);
            if (included || checked) apps.push({ code, checked, blocked: !active || !included,
              reason: !included ? 'Di luar paket aktif.' : '' });
          } else {
            const app = settings.apps.find(item => item.code === code);
            if (!app || !(app.enabled || app.canGrant || app.inherited || app.effective)) continue;
            apps.push({ ...app, checked:app.enabled || app.inherited, fixed:app.inherited,
              blocked: !active || !(app.effective || app.canGrant),
              reason: app.inherited ? 'Akses mengikuti izin kantor.' : app.canGrant || app.effective ? '' : app.reason });
          }
        }
        const grid = staffAccessGrid(apps, roles.profiles, policy, reviews, confirmIdentity);
        const form = element('form', {},
          !active ? element('p', {class:'notice'}, 'Aktifkan staf dan kantor untuk mengatur peran.') : null,
          grid.view, apps.length ? formActions('Simpan akses', 'Batal') : null);
        content.removeAttribute('role');
        content.replaceChildren(form);
        if (!apps.length) return;
        wireForm(form, async () => {
          const changes = grid.changes();
          const payload = { ...grid.access(), ...(Object.keys(changes).length ? {roleChanges:changes} : {}) };
          const saved = policy
            ? await api(url + '/package-access', 'PUT', {...payload, expectedCompanyId:current.company.id, expectedVersion:policy.version})
            : await api(url + '/applications', 'PUT', {...payload, expectedRevision:settings.revision});
          if (stillOpen()) {
            const incomplete = saved.staffSetup?.profiles?.filter(row => row.state !== 'ready') || [];
            if (incomplete.length || saved.staffSetup?.pending) {
              reviews.clear();
              for (const issue of incomplete) reviews.set(issue.application, {...issue,role:changes[issue.application]?.role});
              await load();
              if (stillOpen()) content.prepend(element('p', {class:'form-error', role:'alert'},
                'Akses tersimpan. Periksa peran ' + (incomplete.map(row => row.application).join(', ') || 'aplikasi') + ' di bawah.'));
            } else {
              closeDialog();
              notify('Akses dan peran ' + userName(user) + ' tersimpan.');
            }
          }
          await reloadBase().catch(failure);
        });
      } catch (error) {
        if (!stillOpen()) return;
        content.removeAttribute('role');
        content.replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message),
          button('Coba lagi', load));
      }
    }
    await load();
  }

  function advancedUserSettings(user) {
    const content = element('div', { class: 'account-advanced-actions' },
      element('p', { class: 'form-hint' }, 'Kelola kelompok akses TAGTOG untuk akun ini.'),
      button(centralPermissions() || applicationOwnedPermissions() ? 'Kelompok akses TAGTOG' : 'Assign roles', () => assignUserRoles(user)));
    openDialog('Pengaturan lanjutan', `${userName(user)} · ${user.email || ''}`, content);
  }
  function assignUserRoles(user) {
    const codes = new Set((user.roles || []).map(role => role.code));
    const choices = state.roles.filter(role => ordinaryRole(role) && !((accountAppSettings() || packageAccessPolicy()) && user.company && role.code === 'SUPER_ADMIN')).map(role => ({ role, ...check(roleName(role), codes.has(role.code), `${role.code} · ${role.status}`) }));
    for (const choice of choices) if (isOwnUser(user) && choice.role.code === 'SUPER_ADMIN' && choice.input.checked) choice.input.disabled = true;
    const form = element('form', {}, element('div', { class: 'checkbox-list' }, choices.map(choice => choice.view)), formActions('Save roles'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/roles`, 'PUT', { roleIds: choices.filter(choice => choice.input.checked).map(choice => numericId(choice.role.id)) });
      closeDialog(); notify(`Roles updated for ${userName(user)}.`); await reloadBase().catch(failure);
    });
    openDialog(centralPermissions() || applicationOwnedPermissions() ? 'Kelompok akses TAGTOG' : 'Assign roles', `${userName(user)} · ${user.email || ''}`, form);
  }
  function changeUserPassword(user, platform = false, { endpoint, back, onSaved } = {}) {
    const options = { type: 'password', required: true, maxlength: 72 };
    const current = field('Password admin saat ini', 'input', { ...options, name: 'current-password', autocomplete: 'current-password' });
    const next = field(platform ? 'Password sementara' : 'Password baru pengguna', 'input', { ...options, name: 'new-password', minlength: 12, autocomplete: 'new-password' });
    const confirmation = field(platform ? 'Ulangi password sementara' : 'Ulangi password baru pengguna', 'input', { ...options, name: 'confirm-password', minlength: 12, autocomplete: 'new-password' });
    const form = element('form', {}, current.view, next.view, confirmation.view,
      element('p', { class: 'form-hint' }, platform
        ? 'Gunakan minimal 12 karakter. Sesi lama akan berakhir. Admin masuk lagi dengan password sementara lalu membuat password sendiri.'
        : 'Gunakan minimal 12 karakter. Pengguna perlu masuk lagi ke TAGTOG dengan password baru.'),
      formActions('Simpan password', back ? 'Kembali' : 'Batal', back && (() => { form.reset(); return back(); })));
    const title = platform ? 'Reset password admin' : endpoint ? 'Reset password staf' : 'Ubah password pengguna';
    const version = openDialog(title, `${userName(user)} · ${user.email || ''}`, form);
    current.input.focus({ preventScroll: true });
    dialog.addEventListener('close', () => form.reset(), { once: true });
    wireForm(form, async () => {
      if (next.input.value !== confirmation.input.value) throw new Error('Kedua password baru harus sama.');
      if (next.input.value === current.input.value) throw new Error('Password pengguna harus berbeda dari password admin.');
      if (new TextEncoder().encode(next.input.value).length > 72) throw new Error('Password baru terlalu panjang. Coba kurangi karakter.');
      const currentPassword = current.input.value;
      current.input.value = '';
      const result = await api(endpoint || `/api/admin/${platform ? 'platform-admins' : 'users'}/${recordId(user.id)}/password`, 'POST', {
        currentPassword, newPassword: next.input.value
      });
      if (result?.passwordChanged !== true) throw new Error('Perubahan password belum dapat dikonfirmasi.');
      form.reset();
      const message = `Password ${userName(user)} telah diubah.`;
      if (dialog.open && dialogVersion === version) {
        if (onSaved) return onSaved(message);
        closeDialog();
      }
      notify(message);
    });
  }

  const platformAdminTitle = level => level === 'SUPER_ADMIN' ? 'Super Admin TAGTOG' : 'Admin TAGTOG';
  const platformAdminStatus = status => status === 'ACTIVE' ? 'Aktif' : 'Nonaktif';

  function renderPlatformAdmins() {
    const rows = pageRecords('platform-admins', state.platformAdmins, renderPlatformAdmins).map(admin => {
      const subtitle = [platformAdminTitle(admin.level), admin.email, platformAdminStatus(admin.status)].join(' · ');
      return directoryRow(userName(admin), subtitle, 'Kelola admin ' + userName(admin),
        () => showPlatformAdmin(admin), isOwnUser(admin), 'Kelola');
    });
    $('#platform-admins-list').replaceChildren(rows.length
      ? element('ul', { class: 'directory-list', role: 'list', 'aria-label': 'Daftar admin TAGTOG' }, rows)
      : empty('Belum ada akun admin TAGTOG.'));
  }

  async function loadPlatformAdmins() {
    const list = $('#platform-admins-list');
    list.replaceChildren(element('p', { class: 'loading', role: 'status' }, 'Memuat akun admin TAGTOG…'));
    try {
      const admins = await api('/api/admin/platform-admins');
      if (!Array.isArray(admins)) throw new Error('Daftar admin TAGTOG belum dapat dimuat.');
      state.platformAdmins = admins;
      renderPlatformAdmins();
    } catch (error) {
      pageRecords('platform-admins', [], renderPlatformAdmins);
      list.replaceChildren(
        element('p', { class: 'form-error', role: 'alert' }, error.message),
        button('Muat ulang', loadPlatformAdmins));
    }
  }

  function showPlatformAdmin(admin) {
    const delegated = admin.level === 'TAGTOG_ADMIN';
    const offices = delegated ? admin.companyIds.map(id => state.companies.find(company => company.id === id)?.name || `Kantor #${id}`) : [];
    const permissions = delegated ? (admin.permissions ?? packageAdminDefaults)
      .map(code => platformPermissionLabels.get(code)).filter(Boolean) : [];
    const details = [
      detailItem('Peran', platformAdminTitle(admin.level)),
      detailItem('Status', badge(platformAdminStatus(admin.status), admin.status === 'ACTIVE' ? 'active' : 'inactive')),
      delegated ? detailItem('Cakupan kantor', offices.length ? offices.join(', ') : 'Belum ada penugasan') : null,
      delegated ? detailItem('Izin akun', permissions.length ? permissions.join(', ') : 'Belum ada izin') : null,
    ];
    const actions = delegated ? [
      button('Izin & cakupan', () => editPlatformAdmin(admin)),
      state.session.canChangePassword === true ? button('Reset password', () => changeUserPassword(admin, true)) : null,
    ] : button('Tutup', closeDialog);
    openDirectoryInfo(userName(admin), admin.email, details, actions);
  }

  function platformAdminScope(selected = []) {
    const choices = state.companies.map(company => ({
      id: company.id,
      keywords: `${company.name} ${company.code || ''}`.toLocaleLowerCase(),
      ...check(company.name, selected.includes(company.id), company.status !== 'ACTIVE' ? 'Kantor tidak aktif' : ''),
    }));
    const search = field('Cari kantor', 'input', { type: 'search', placeholder: 'Nama atau kode kantor', autocomplete: 'off' });
    const list = element('div', { class: 'checkbox-list platform-admin-offices' }, choices.map(choice => choice.view));
    const emptyResult = element('p', { class: 'form-hint', role: 'status', hidden: true }, 'Kantor tidak ditemukan.');
    search.input.addEventListener('input', () => {
      const query = search.input.value.trim().toLocaleLowerCase();
      choices.forEach(choice => { choice.view.hidden = !choice.keywords.includes(query); });
      emptyResult.hidden = choices.some(choice => !choice.view.hidden);
    });
    const view = element('fieldset', {}, element('legend', {}, 'Kantor yang ditangani'),
      choices.length > 6 ? search.view : null, list, emptyResult,
      choices.length ? null : element('p', { class: 'form-hint' }, 'Buat kantor dari menu Company untuk menambah cakupan.'));
    const companyIds = () => {
      const selectedIds = choices.filter(choice => choice.input.checked).map(choice => choice.id);
      if (!selectedIds.length) throw new Error('Pilih minimal satu kantor.');
      return selectedIds;
    };
    return { view, companyIds };
  }

  function platformAdminPermissionFields(selected = []) {
    const choices = [];
    const groups = platformPermissionGroups.map(group => {
      const options = group.actions.map(([code, label]) => ({ code, ...check(label, selected.includes(code)) }));
      choices.push(...options);
      const [viewAccess, ...workActions] = options;
      const syncViewAccess = () => {
        const required = workActions.some(action => action.input.checked);
        if (required) viewAccess.input.checked = true;
        viewAccess.input.disabled = required;
        viewAccess.view.title = required ? 'Izin lihat diperlukan untuk tindakan yang dipilih.' : '';
      };
      workActions.forEach(action => action.input.addEventListener('change', syncViewAccess));
      syncViewAccess();
      return element('fieldset', {}, element('legend', {}, group.title),
        element('div', { class: 'checkbox-list platform-admin-permissions' }, options.map(option => option.view)));
    });
    return {
      view: element('fieldset', { class: 'platform-admin-capabilities' }, element('legend', {}, 'Izin akun'),
        element('p', { class: 'form-hint' }, 'Izin berlaku di kantor yang dipilih. Centang tindakan untuk sekaligus memberi izin lihat.'),
        groups),
      value: () => choices.filter(choice => choice.input.checked).map(choice => choice.code),
    };
  }

  function createPlatformAdmin() {
    const name = field('Nama lengkap', 'input', { required: true, maxlength: 160, autocomplete: 'name' });
    const email = field('Email', 'input', { type: 'email', required: true, maxlength: 254, autocomplete: 'off' });
    const password = field('Password sementara', 'input', { type: 'password', required: true, minlength: 12, maxlength: 72, autocomplete: 'new-password' });
    const level = field('Peran', 'select', { value: 'TAGTOG_ADMIN' },
      ['TAGTOG_ADMIN', 'SUPER_ADMIN'].map(code => element('option', { value: code }, platformAdminTitle(code))));
    const scope = platformAdminScope();
    const permissions = platformAdminPermissionFields();
    const confirmation = check('Saya memberi akun ini akses Super Admin ke seluruh kantor dan pengaturan TAGTOG.');
    const updateLevel = () => {
      const elevated = level.input.value === 'SUPER_ADMIN';
      scope.view.hidden = elevated;
      scope.view.disabled = elevated;
      permissions.view.hidden = permissions.view.disabled = elevated;
      confirmation.view.hidden = !elevated;
      confirmation.input.disabled = !elevated;
      confirmation.input.required = elevated;
      confirmation.input.checked = false;
    };
    level.input.addEventListener('change', updateLevel);
    updateLevel();
    const form = element('form', {}, name.view, email.view, password.view,
      element('p', { class: 'form-hint' }, 'Minimal 12 karakter. Admin akan membuat password sendiri saat pertama kali masuk.'),
      level.view, scope.view, permissions.view, confirmation.view, formActions('Buat admin', 'Batal'));
    const version = openDialog('Tambah admin TAGTOG', 'Buat akun internal untuk mengelola TAGTOG.', form);
    name.input.focus({ preventScroll: true });
    dialog.addEventListener('close', () => form.reset(), { once: true });
    wireForm(form, async () => {
      if (new TextEncoder().encode(password.input.value).length > 72) throw new Error('Password sementara terlalu panjang. Coba kurangi karakter.');
      const created = await api('/api/admin/platform-admins', 'POST', {
        fullName: name.input.value.trim(), email: email.input.value.trim(), password: password.input.value,
        level: level.input.value, companyIds: scope.view.disabled ? [] : scope.companyIds(),
        permissions: permissions.view.disabled ? [] : permissions.value(),
      });
      if (!Number.isSafeInteger(created?.id)) throw new Error('Pembuatan akun admin belum dapat dikonfirmasi.');
      password.input.value = '';
      if (dialog.open && dialogVersion === version) closeDialog();
      notify(`Akun ${userName(created)} sudah dibuat.`);
      await loadPlatformAdmins();
    });
  }

  function editPlatformAdmin(admin) {
    const status = field('Status akun', 'select', { value: admin.status },
      ['ACTIVE', 'INACTIVE'].map(value => element('option', { value }, platformAdminStatus(value))));
    const scope = platformAdminScope(admin.companyIds);
    const permissions = platformAdminPermissionFields(admin.permissions ?? packageAdminDefaults);
    const form = element('form', {}, status.view, scope.view, permissions.view, formActions('Simpan pengaturan', 'Batal'));
    const version = openDialog('Izin & cakupan', `${userName(admin)} · ${admin.email}`, form);
    status.input.focus({ preventScroll: true });
    wireForm(form, async () => {
      await api('/api/admin/platform-admins/' + recordId(admin.id), 'PUT', {
        companyIds: scope.companyIds(), status: status.input.value, expectedVersion: admin.version,
        permissions: permissions.value(),
      });
      if (dialog.open && dialogVersion === version) closeDialog();
      notify(`Pengaturan ${userName(admin)} disimpan.`);
      await loadPlatformAdmins();
    });
  }

  function changeUserStatus(user) {
    const next = user.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const form = element('form', {}, element('div', { class: 'notice' }, next === 'INACTIVE' ? 'Deactivating the account prevents central sign-in and application access.' : accountAppSettings() ? 'Aktifkan setelah pengguna memiliki kredensial TAGTOG. Akses mengikuti company dan aplikasi yang terpasang pada akun.' : 'The user can sign in again using their assigned roles.'), formActions(next === 'INACTIVE' ? 'Deactivate account' : 'Activate account'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/status`, 'PATCH', { status: next });
      closeDialog(); notify(`Account ${next === 'ACTIVE' ? 'activated' : 'deactivated'}.`); await reloadBase().catch(failure);
    });
    openDialog(next === 'INACTIVE' ? 'Deactivate this account?' : 'Activate this account?', `${userName(user)} · ${user.email || ''}`, form);
  }

  function createRole() {
    const code = field('Kode kelompok', 'input', { required: true, pattern: '[A-Z][A-Z0-9_]{1,49}', maxlength: 50, placeholder: 'TIM_OPERASIONAL', autocomplete: 'off' });
    const name = field('Nama kelompok', 'input', { required: true, maxlength: 120 });
    const description = field('Deskripsi', 'textarea', { maxlength: 500 });
    const form = element('form', {}, code.view, name.view, description.view, element('p', { class: 'form-hint' }, 'Gunakan kode unik dengan huruf kapital, angka, dan garis bawah. Setelah itu pilih aplikasi yang boleh dibuka.'), formActions('Buat & atur akses'));
    wireForm(form, async () => {
      const created = await api('/api/admin/roles', 'POST', { code: code.input.value.trim(), name: name.input.value.trim(), description: description.input.value.trim() });
      closeDialog(); notify('Kelompok dibuat. Pilih aplikasi yang boleh dibuka.');
      await reloadBase();
      const role = state.roles.find(item => String(item.id) === String(created?.id)) || state.roles.find(item => item.code === code.input.value.trim());
      if (role) await editRoleAccess(role);
    });
    openDialog('Buat kelompok akses', 'Tentukan kelompok akun, lalu pilih aplikasi yang boleh dibuka.', form);
  }
  function editRole(role) {
    const name = field('Role name', 'input', { required: true, maxlength: 120, value: role.name || '' });
    const description = field('Description', 'textarea', { maxlength: 500, value: role.description || '' });
    const status = field('Status', 'select', { value: role.status || 'ACTIVE' }, [element('option', { value: 'ACTIVE' }, 'ACTIVE'), element('option', { value: 'INACTIVE' }, 'INACTIVE')]);
    const form = element('form', {}, element('p', { class: 'read-only' }, `Role code: ${role.code}`), name.view, description.view, status.view, formActions());
    wireForm(form, async () => {
      await api(`/api/admin/roles/${recordId(role.id)}`, 'PUT', { name: name.input.value.trim(), description: description.input.value.trim(), status: status.input.value });
      closeDialog(); notify('Role updated.'); await reloadBase().catch(failure);
    });
    openDialog('Edit role', role.code, form);
  }
  async function editRoleAccess(role) {
    const version = openDialog('Akses masuk aplikasi', `${roleName(role)} · ${role.code}`, element('p', { role: 'status' }, 'Memuat akses aplikasi…'), {wide: true});
    try {
      const systems = await api(`/api/admin/roles/${recordId(role.id)}/systems`);
      if (!dialog.open || version !== dialogVersion) return;
      if (!Array.isArray(systems)) throw new Error('The access service returned invalid role details.');
      const choices = applicationAccess.visibleSystems(systems).map(system => ({ system, ...check(system.code === 'EVENT_ADMIN' ? 'EMS' : system.code, system.hasAccess === true, system.status) }));
      choices.forEach(choice => { if (choice.system.status !== 'ENABLED') choice.input.disabled = true; });
      const form = element('form', {},
        element('fieldset', {}, element('legend', {}, 'Aplikasi yang boleh dibuka'), element('div', { class: 'checkbox-list' }, choices.length ? choices.map(choice => choice.view) : 'Belum ada aplikasi yang disiapkan.')),
        element('p', { class: 'form-hint' }, 'Akun tetap mengikuti company dan paket aktif. Izin membuat, mengubah, atau menghapus data diatur di dalam aplikasi terkait.'),
        formActions('Simpan akses aplikasi'));
      wireForm(form, async () => {
        await applicationAccess.saveAccess(api, role.id, systems, choices.filter(choice => !choice.input.disabled && choice.input.checked).map(choice => choice.system.systemId));
        closeDialog(); notify(`Akses aplikasi disimpan untuk ${roleName(role)}.`); await reloadBase().catch(failure);
      });
      $('#dialog-content').replaceChildren(element('h2', { id: 'dialog-title' }, 'Akses masuk aplikasi'), element('p', { class: 'dialog-intro' }, `${roleName(role)} · ${role.code}`), form);
      form.querySelector('input, button')?.focus();
    } catch (error) {
      if (dialog.open && version === dialogVersion) $('#dialog-content').append(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }

  function renderMappings() {
    const app = state.mappingApp;
    const companyId=state.mappingCompany;
    const label = app.toUpperCase();
    const managed = state.instances.find(item=>String(item.companyId)===companyId)?.apps
      .some(item=>item.id===app&&item.accountManagement===true);
    const userKey = app + 'UserId';
    const identity = field('Central IAM identity', 'select', { required: true, value: '' }, [element('option', { value: '' }, 'Choose central account'), ...state.users.filter(user=>String(user.company?.id)===state.mappingCompany).map(user => element('option', { value: recordId(user.id) }, `${userName(user)} · ${user.email || 'No email'} · IAM ID ${user.id}`))]);
    const localAccount = field(`Existing ${label} account`, 'select', { required: true, value: '' }, [element('option', { value: '' }, `Choose ${label} account explicitly`), ...state.appUsers.map(user => element('option', { value: recordId(user.id) }, `${userName(user)} · ${user.email || 'No email'} · ${label} ID ${user.id}${user.active === false || user.approved === false ? ' · inactive/unapproved' : ''}`))]);
    const confirmed = check('I have checked both records and confirm this is the correct account mapping.');
    confirmed.input.required = true;
    confirmed.view.className = 'confirm-label';
    const currentMapping = element('p', { class: 'form-hint', 'aria-live': 'polite' }, `Select a central identity and a ${label} account.`);
    const resetConfirmation = () => {
      confirmed.input.checked = false;
      const existing = state.links.find(link => String(link.subject) === identity.input.value);
      currentMapping.textContent = existing ? `This identity is currently linked to ${label} user ID ${existing[userKey]}. Saving a replacement ends its existing ${label} SSO sessions.` : 'No existing link is selected. Account selection is always manual.';
    };
    identity.input.addEventListener('change', resetConfirmation);
    localAccount.input.addEventListener('change', resetConfirmation);
    const form = element('form', { class: 'mapping-card' }, element('div', { class: 'mapping-grid' }, identity.view, localAccount.view), currentMapping, confirmed.view, element('div', { class: 'form-actions' }, element('button', { type: 'submit', class: 'primary-button' }, 'Save explicit link')));
    wireForm(form, async () => {
      const subject = recordId(identity.input.value);
      await api(`/api/admin/${app}/links/${subject}?companyId=${recordId(companyId)}`, 'PUT', { [userKey]: numericId(localAccount.input.value) });
      notify(`Explicit IAM-to-${label} account link saved.`); await loadMappings();
    });
    $('#mapping-form').replaceChildren(managed ? element('p',{class:'form-hint'},'Untuk mengatur tautan akun, buka Pengguna dan pilih ' + label + '.') : form);
    function renderLinkRows() {
      const rows = pageRecords('links', state.links, renderLinkRows).map(link => {
        const central = state.users.find(user => String(user.id) === String(link.subject));
        const target = state.appUsers.find(user => String(user.id) === String(link[userKey]));
        const edit = button('Edit link', () => { identity.input.value = String(link.subject); localAccount.input.value = String(link[userKey]); resetConfirmation(); identity.input.focus(); }, 'text-button');
        return element('tr', {}, element('td', {}, element('strong', {}, central ? userName(central) : `IAM ID ${link.subject}`), element('small', {}, `IAM ID ${link.subject}`, central?.email ? ` · ${central.email}` : '')),
          element('td', {}, element('strong', {}, target ? userName(target) : `${label} ID ${link[userKey]}`), element('small', {}, `${label} ID ${link[userKey]}`, target?.email ? ` · ${target.email}` : '')),
          element('td', {}, dateText(link.updatedAt)), element('td', {}, managed
            ? (central ? button('Kelola akun',()=>editCentralPermissions(central),'text-button') : '—')
            : element('div', { class: 'cell-actions' }, edit, button('Remove link', () => removeMapping(app, link, central), 'text-button'))));
      });
      $('#links-table').replaceChildren(rows.length ? table(['IAM identity', `${label} account`, 'Updated', 'Actions'], rows) : empty('No account links have been created.'));
    }
    renderLinkRows();
  }
  function renderEmsIdentities(companyId) {
    const users = state.users.filter(user => String(user.company?.id) === companyId);
    const rows = pageRecords('links', users, () => renderEmsIdentities(companyId)).map(user =>
      element('tr', {}, element('td', {}, element('strong', {}, userName(user)), element('small', {}, user.email || 'No email')),
        element('td', {}, String(user.id)), element('td', {}, user.status || 'UNKNOWN')));
    $('#links-table').replaceChildren(rows.length
      ? table(['Central account', 'IAM / EMS identity', 'Status'], rows)
      : empty('Belum ada akun EMS di company ini.'));
  }
  function removeMapping(app, link, user) {
    const label = app.toUpperCase();
    const companyId=state.mappingCompany;
    const form = element('form', {}, element('div', { class: 'notice' }, `Removing this link ends existing ${label} SSO sessions for this identity. The IAM and ${label} accounts remain available separately.`), formActions('Remove account link'));
    wireForm(form, async () => {
      await api(`/api/admin/${app}/links/${recordId(link.subject)}?companyId=${recordId(companyId)}`, 'DELETE', {});
      closeDialog(); notify('Account link removed.'); await loadMappings();
    });
    openDialog('Remove this account link?', `${user ? userName(user) : 'IAM ID ' + link.subject} → ${label} ID ${link[app+'UserId']}`, form);
  }
  async function loadMappings() {
    const version = ++mappingVersion;
    const app = state.mappingApp;
    const companyId = state.mappingCompany;
    const company = state.companies.find(item=>String(item.id)===companyId);
    const instance=state.instances.find(item=>String(item.companyId)===companyId);
    $('#links-table').replaceChildren();
    const pager = $('#links-pagination');
    pager.hidden = true;
    pager.replaceChildren();
    if(!company||!instance?.apps?.some(item=>item.id===app&&item.available===true)){
      $('#mapping-form').replaceChildren(element('div',{class:'notice'},company?'Aplikasi untuk company ini belum disiapkan. Pilih company lain atau hubungi administrator platform.':'Pilih company sebelum mengatur akun aplikasi.'));return;
    }
    if (app === 'ems') {
      $('#mapping-form').replaceChildren(element('div', { class: 'notice' }, `EMS ${company.name} memakai identitas IAM langsung. Akses dibatasi ke company ini; membership pelanggan dan penetapan event EMS tetap berlaku.`));
      renderEmsIdentities(companyId);
      return;
    }
    const label = app.toUpperCase();
    $('#mapping-form').replaceChildren(element('p', { class: 'loading', role: 'status' }, `Loading ${label} accounts and identity links…`));
    $('#links-table').replaceChildren();
    try {
      const [users, links] = await Promise.all([api(`/api/admin/${app}/users?companyId=${recordId(companyId)}`), api(`/api/admin/${app}/links?companyId=${recordId(companyId)}`)]);
      if(version!==mappingVersion) return;
      if (!Array.isArray(users) || !Array.isArray(links)) throw new Error(`${label} returned an invalid account list.`);
      state.appUsers = users; state.links = links; renderMappings();
    } catch (error) { if(version===mappingVersion) $('#mapping-form').replaceChildren(element('p', { class: 'form-error', role: 'alert' }, error.message)); }
  }

  function tabFromLocation() {
    const requested = window.location.hash.slice(1) || new URLSearchParams(window.location.search).get('section');
    return tabNames.includes(requested) ? requested : 'companies';
  }
  function paintTab(name, focus = false) {
    if (!tabNames.includes(name)) return false;
    if (state.tab !== name) closeRecordActions();
    state.tab = name;
    for (const tab of document.querySelectorAll('[data-tab]')) {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $('#' + tab.dataset.tab + '-panel').hidden = !selected;
      if (selected && focus) tab.focus();
    }
    return true;
  }
  async function selectTab(name, focus = false) {
    if (hasPackageAdminAccess()) name = 'companies';
    if (applicationOwnedPermissions() && (name === 'roles' || name === 'links')) name = 'users';
    if (!paintTab(name, focus)) return;
    if (window.location.hash !== '#' + name) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + '#' + name);
    if (name === 'links') await loadMappings();
  }

  document.addEventListener('click', event => {
    const view = event.target.closest('[data-user-view]');
    if (view && state.session?.isAdmin) { setUserView(view.dataset.userView); return; }
    const tab = event.target.closest('[data-tab]');
    if (tab && hasAdminAccess()) { selectTab(tab.dataset.tab); return; }
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'close-dialog') { closeDialog(); return; }
    if (action === 'refresh-companies' && hasAdminAccess()) {
      reloadBase().then(() => notify(hasPackageAdminAccess() ? 'Daftar kantor diperbarui.' : 'Company dan anggota diperbarui.')).catch(failure);
      return;
    }
    if (!state.session?.isAdmin) return;
    if (action === 'create-platform-admin' && platformAdminPage && managesPlatformAdmins()) createPlatformAdmin();
    if (action === 'create-user') createUser();
    if (action === 'create-company') editCompany();
    if (action === 'create-role') createRole();
    if (action === 'refresh-users') reloadBase().then(() => notify('Accounts refreshed.')).catch(failure);
    if (action === 'refresh-links') loadMappings();
  });
  $('.admin-tabs').addEventListener('keydown', event => {
    const tabs = [...document.querySelectorAll('[data-tab]:not([hidden])')];
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = tabs.indexOf(document.activeElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : tabs.length - 1)) % tabs.length;
    if (hasAdminAccess() && tabs[index]) selectTab(tabs[index].dataset.tab, true);
  });
  $('#mapping-system').addEventListener('change', event => { state.mappingApp = ['crm', 'ems'].includes(event.target.value) ? event.target.value : 'pms'; pages.links = 1; loadMappings(); });
  $('#mapping-company').addEventListener('change', event => {state.mappingCompany=event.target.value;state.appUsers=[];state.links=[];pages.links=1;loadMappings();});
  $('#user-search').addEventListener('input', event => {
    state.filter=event.target.value; pages.users=1;
    clearTimeout(userDirectory.timer);
    if (userDirectory.view==='all') renderUsers();
    else {
      userDirectory.request?.controller.abort();
      userDirectory.timer=setTimeout(refreshUserRoster,280);
    }
  });
  $('#user-company-filter').addEventListener('change', event => {
    state.companyFilter=event.target.value; pages.users=1; refreshUserRoster();
  });
  for (const name of ['role','status']) {
    $('#user-'+name+'-filter')?.addEventListener('change',event=>{
      userDirectory[name]=event.target.value==='all'?'':event.target.value;
      pages.users=1;
      refreshUserRoster();
    });
  }
  userAppFilters?.addEventListener('change', () => {
    state.applicationFilters = Array.from(userAppFilters.querySelectorAll('input[name="application"]:checked'), input => input.value);
    pages.users = 1;
    renderUsers();
    loadDirectoryApplications();
  });
  $('#company-search').addEventListener('input', event => { state.companySearch = event.target.value; pages.companies = 1; renderCompanies(); });
  function closeRecordActions() { $('.record-actions-popover:popover-open')?.hidePopover(); }
  window.addEventListener('resize', closeRecordActions);
  document.addEventListener('scroll', event => {
    if (event.target.closest?.('.record-actions-popover')) return;
    const menu = $('.record-actions-popover:popover-open');
    const trigger = menu?.previousElementSibling;
    if (!trigger) return;
    const bounds = trigger.getBoundingClientRect();
    if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) menu.hidePopover();
    else positionRecordMenu(trigger,menu);
  }, true);
  dialog.addEventListener('close', () => {
    ++dialogVersion;
    const target = returnFocus?.isConnected && returnFocus.getClientRects().length
      ? returnFocus : platformAdminPage ? $('[data-action="create-platform-admin"]') : document.querySelector(`[data-tab="${state.tab}"]`);
    target?.focus({preventScroll: true});
  });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog();
  });

  // Paint the requested section before session/data loading; this performs no API call.
  if (platformAdminPage) {
    document.title = 'Admin TAGTOG — TAGTOG';
    $('.portal-breadcrumb strong').textContent = 'Admin TAGTOG';
    $('.page-intro .eyebrow').hidden = true;
    $('.page-intro h1').textContent = 'Admin TAGTOG';
    $('.page-intro p:last-child').textContent = 'Kelola akun admin internal dan cakupan kantor yang mereka tangani.';
    $('#admin-tab-navigation').hidden = true;
    $('#companies-panel').hidden = true;
    $('#platform-admins-panel').hidden = false;
  } else {
    paintTab(tabFromLocation());
  }
  window.addEventListener('hashchange', () => {
    if (platformAdminPage) return;
    if (hasAdminAccess() && navigationReady) selectTab(tabFromLocation()).catch(failure);
    else paintTab(tabFromLocation());
  });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  (async () => {
    try {
      state.session = await api('/api/session');
      if (!hasAdminAccess()) throw new Error('Administrator access is required to manage users and permissions.');
      if (platformAdminPage && !managesPlatformAdmins()) throw new Error('Akses ditolak. Halaman ini untuk Super Admin TAGTOG.');
      const legacyPlatformLink = window.location.hash === '#platform-admins' ||
        new URLSearchParams(window.location.search).get('section') === 'platform-admins';
      if (!platformAdminPage && legacyPlatformLink && managesPlatformAdmins()) {
        window.location.replace(platformAdminPath);
        return;
      }
      account.setSession(state.session);
      $('#admin-ai-quota-nav').hidden = state.session.isAdmin !== true;
      $('#platform-admin-nav').hidden = !managesPlatformAdmins();
      const activeNav = $(platformAdminPage ? '#platform-admin-nav' : '#admin-access-nav');
      activeNav.classList.add('active');
      activeNav.setAttribute('aria-current', 'page');
      if (platformAdminPage) {
        const companies = await api('/api/admin/companies');
        if (!Array.isArray(companies)) throw new Error('Daftar kantor belum dapat dimuat.');
        state.companies = companies;
        await loadPlatformAdmins();
        $('#loading-state').hidden = true;
        $('#admin-content').hidden = false;
        return;
      }
      if (hasPackageAdminAccess()) {
        $('#admin-access-nav span').textContent = 'Kantor yang ditangani';
        $('.portal-breadcrumb strong').textContent = 'Kantor yang ditangani';
        $('.page-intro .eyebrow').textContent = 'ADMIN TAGTOG';
        $('.page-intro h1').textContent = 'Kantor yang ditangani';
        $('.page-intro p:last-child').textContent = 'Buka paket atau daftar anggota sesuai izin akunmu.';
        $('#companies-tab span').textContent = 'Kantor yang ditugaskan';
        $('#users-tab').hidden = true;
        $('#roles-tab').hidden = true;
        $('#links-tab').hidden = true;
        $('[data-action="create-company"]').hidden = true;
      }
      if (!hasPackageAdminAccess() && centralPermissions()) {
        $('#admin-permission-intro').textContent = centralAccountManagement()
          ? 'Kelola profil staf, akun aplikasi, dan izin PMS, CRM, serta EMS dari tab Pengguna.'
          : 'Role dan izin CRM, PMS, dan EMS tersedia dari menu Kelola pada akun pengguna.';
        $('#application-access-intro').textContent = 'Gunakan kelompok jika beberapa akun perlu akses masuk yang sama. Staf yang mengikuti paket kantor cukup diatur dari Company.';
      }
      if (!hasPackageAdminAccess() && applicationOwnedPermissions()) {
        $('#roles-tab').hidden = true;
        $('#links-tab').hidden = true;
        $('#admin-permission-intro').textContent = 'Pilih Edit akses aplikasi untuk mengatur peran staf. Penugasan proyek dan event tetap di aplikasi masing-masing.';
      }
      if (portalStaffDirectory()) $('[data-action="create-user"]').textContent = '+ Tambah staf';
      if (state.session.officeSetup) $('[data-action="create-company"]').textContent = '+ Tambah kantor';
      await reloadBase();
      navigationReady = true;
      await selectTab(tabFromLocation());
      $('#loading-state').hidden = true; $('#admin-content').hidden = false;
    } catch (error) {
      $('#loading-state').hidden = true;
      failure(error);
      $('#page-message').append(' ', element('a', { href: '/login?returnTo=%2Fadmin' }, 'Sign in again'), ' or ', element('a', { href: '/' }, 'return to the workspace'), '.');
    }
  })();
})();
