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
  const applicationAccess = window.TagtogApplicationAccess;
  const state = { session: null, users: [], roles: [], companies: [], instances: [], appUsers: [], links: [], tab: 'companies', filter: '', companyFilter: 'all', companySearch: '', mappingApp: 'pms', mappingCompany: '' };
  const tabNames = ['companies', 'users', 'roles', 'links'];
  let navigationReady = false;
  let mappingVersion = 0;
  const dialog = $('#admin-dialog');
  let dialogVersion = 0;
  let returnFocus = null;
  let fieldSequence = 0;

  // All server-supplied values become text nodes or DOM properties, never HTML.
  function element(tag, attributes = {}, ...children) {
    const result = document.createElement(tag);
    const values = [];
    for (const [key, value] of Object.entries(attributes)) {
      if (value === false || value == null) continue;
      if (['value', 'checked', 'selected'].includes(key)) { values.push([key, value]); continue; }
      if (key === 'class') result.className = value;
      else if (value === true) result.setAttribute(key, '');
      else result.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) result.append(child instanceof Node ? child : document.createTextNode(String(child)));
    for (const [key, value] of values) result[key] = value;
    return result;
  }
  const button = (text, action, className = 'secondary-button') => {
    const result = element('button', { type: 'button', class: className }, text);
    result.addEventListener('click', action);
    return result;
  };
  const numericId = value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('This record has an unsupported ID. Reload the page and try again.');
    return id;
  };
  const recordId = value => String(numericId(value));
  const userName = user => user.fullName || user.name || user.email || `Account ${user.id}`;
  const canConfigureOfficeAdmin = user => state.session?.officeOwnerOnCreate===true && Boolean(user.company?.id) &&
    user.actorType!=='SERVICE' && user.platformAdmin!==true && !user.roles?.some(role => (role.code || role)==='SUPER_ADMIN');
  const roleName = role => role.name || role.code || `Role ${role.id}`;
  const dateText = value => value && Number.isFinite(new Date(value).getTime()) ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value)) : '—';
  const isOwnUser = user => String(user.id) === String(state.session?.user?.id);

  async function api(path, method = 'GET', body) {
    const mutating = method !== 'GET';
    if (mutating && !state.session?.csrfToken) throw new Error('Your session is unavailable. Reload the portal and sign in again.');
    const response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', ...(mutating ? { 'Content-Type': 'application/json', 'X-CSRF-Token': state.session.csrfToken } : {}) },
      ...(mutating ? { body: JSON.stringify(body ?? {}) } : {})
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) throw new Error('Your session has expired. Sign in again, then reload this page.');
      const message = typeof data?.error?.message === 'string' ? data.error.message : typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : `The request could not be completed (HTTP ${response.status}).`;
      const error = new Error(message.slice(0, 500));
      error.status = response.status;
      throw error;
    }
    return data;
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
    return element('table', {}, element('thead', {}, element('tr', {}, headers.map(title => element('th', { scope: 'col' }, title)))), element('tbody', {}, rows));
  }
  function field(title, tag = 'input', attributes = {}, children = []) {
    const id = 'admin-field-' + ++fieldSequence;
    const input = element(tag, { id, ...attributes }, children);
    return { input, view: element('label', { class: 'field', for: id }, element('span', {}, title), input) };
  }
  function check(title, checked = false, detail = '') {
    const input = element('input', { type: 'checkbox', checked });
    return { input, view: element('label', { class: 'checkbox-label' }, input, element('span', {}, title, detail ? element('small', {}, detail) : null)) };
  }
  function closeDialog() { dialog.close(); }
  function openDialog(title, intro, content, wide = false) {
    returnFocus = document.activeElement;
    const version = ++dialogVersion;
    dialog.classList.toggle('wide', wide);
    $('#dialog-content').replaceChildren(element('h2', { id: 'dialog-title' }, title), element('p', { class: 'dialog-intro' }, intro), content);
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('input:not([type=checkbox]), select, button')?.focus();
    return version;
  }
  function wireForm(form, work) {
    const error = element('p', { class: 'form-error', role: 'alert' });
    form.append(error);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (form.getAttribute('aria-busy') === 'true') return;
      error.textContent = '';
      form.setAttribute('aria-busy', 'true');
      const controls = [...form.querySelectorAll('button')];
      const wasDisabled = controls.map(control => control.disabled);
      controls.forEach(control => control.disabled = true);
      try { await work(); }
      catch (problem) { error.textContent = problem instanceof Error ? problem.message : 'The request could not be completed.'; }
      finally { form.removeAttribute('aria-busy'); controls.forEach((control, index) => control.disabled = wasDisabled[index]); }
    });
  }
  function formActions(label = 'Save changes', cancelLabel = 'Cancel') {
    return element('div', { class: 'form-actions' }, button(cancelLabel, closeDialog), element('button', { type: 'submit', class: 'primary-button' }, label));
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

  async function editCompanyPackage(company) {
    const path = `/api/admin/companies/${recordId(company.id)}/package`;
    const version = openDialog('Atur paket company', company.name, element('p', { role: 'status' }, 'Memuat paket…'), true);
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
      const durationFields = element('div', { class: 'package-duration' }, count.view, unit.view);
      const preview = element('p', { class: 'package-preview', 'aria-live': 'polite' });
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
      const form = element('form', {},
        element('div', { class: 'package-form-grid' }, name.view, status.view),
        element('fieldset', {}, element('legend', {}, 'Aplikasi dalam paket'), element('div', { class: 'checkbox-list package-app-options' }, choices.map(choice => choice.view))),
        element('p', { class: 'form-hint' }, 'Anggota hanya dapat memakai aplikasi dalam paket ini sesuai hak akses akunnya. Kosongkan semua aplikasi untuk menutup seluruh akses aplikasi.'),
        startsAt.view, element('div', { class: 'package-start-action' }, now), mode.view, durationFields, endsAt.view, preview,
        element('p', { class: 'form-hint' }, 'Durasi bulan/tahun mengikuti kalender; tanggal di akhir bulan disesuaikan ke hari terakhir bulan tujuan. Perubahan berlaku untuk seluruh anggota dan dapat meminta mereka membuka ulang aplikasi.'),
        reload, formActions('Simpan paket'));
      wireForm(form, async () => {
        const start = wibInstant(startsAt.input.value), end = wibInstant(endsAt.input.value);
        if (Date.parse(end) <= Date.parse(start)) throw new Error('Tanggal berakhir harus sesudah tanggal mulai.');
        try {
          await api(path, 'PUT', { name: name.input.value.trim(), status: status.input.value, applications: choices.filter(choice => choice.input.checked).map(choice => choice.code), startsAt: start, endsAt: end, expectedVersion: current?.version ?? 0 });
        } catch (error) {
          if (error.status === 409) { reload.hidden = false; throw new Error('Paket sudah diubah administrator lain. Muat ulang paket terbaru, lalu periksa kembali perubahanmu.'); }
          throw error;
        }
        closeDialog(); notify(`Paket ${company.name} disimpan.`); await reloadBase().catch(failure);
      });
      $('#dialog-content').replaceChildren(element('h2', { id: 'dialog-title' }, 'Atur paket company'), element('p', { class: 'dialog-intro' }, company.name), form);
      sync(); name.input.focus();
    } catch (error) {
      if (dialog.open && version === dialogVersion) $('#dialog-content').append(element('p', { class: 'form-error', role: 'alert' }, error.message));
    }
  }

  function renderUsers() {
    const query = state.filter.trim().toLocaleLowerCase();
    const users = state.users.filter(user => {
      const company = user.company;
      const inCompany = state.companyFilter === 'all' || (state.companyFilter === 'unassigned' ? !company : String(company?.id) === state.companyFilter);
      return inCompany && `${userName(user)} ${user.email || ''} ${company?.name || ''} ${company?.code || ''}`.toLocaleLowerCase().includes(query);
    });
    const selectedCompany = state.companies.find(company => String(company.id) === state.companyFilter);
    $('#user-count').textContent = `${users.length} dari ${state.users.length} akun${selectedCompany ? ' · ' + selectedCompany.name : state.companyFilter === 'unassigned' ? ' · Belum ada company' : ''}`;
    const rows = users.map(user => {
      const status = user.status === 'ACTIVE';
      const statusAction = button(status ? 'Deactivate' : 'Activate', () => changeUserStatus(user), 'text-button');
      const companyAction=button(user.company?'Ubah company':'Pilih company',()=>assignCompany(user),'text-button');
      if(isOwnUser(user)){companyAction.disabled=true;companyAction.title='Akun administrator platform tetap berada di luar company.';}
      if (isOwnUser(user) && status) { statusAction.disabled = true; statusAction.title = 'Keep your own administrator account active.'; }
      return element('tr', {},
        element('td', {}, element('strong', {}, userName(user), isOwnUser(user) ? ' (you)' : ''), element('small', {}, user.email || 'No email', ` · ID ${user.id}`)),
        element('td', {}, user.company ? element('div', {}, element('strong', {}, user.company.name), element('small', {}, user.company.code || '')) : badge('Belum ada company', 'unassigned')),
        element('td', {}, element('div', { class: 'badges' }, (user.roles || []).length ? user.roles.map(role => badge(role.name || role.code)) : badge('Unassigned'))),
        element('td', {}, badge(user.status || 'UNKNOWN', status ? 'active' : 'inactive')),
        element('td', {}, dateText(user.lastLoginAt)),
        element('td', {}, element('div', { class: 'cell-actions' }, companyAction, button('Assign roles', () => assignUserRoles(user), 'text-button'), canConfigureOfficeAdmin(user) ? button('Pengelola Akun Kantor', () => editOfficeAdmin(user), 'text-button') : null, statusAction))
      );
    });
    $('#users-table').replaceChildren(rows.length ? table(['Account', 'Company', 'Roles', 'Status', 'Last sign-in', 'Actions'], rows) : empty(query || state.companyFilter !== 'all' ? 'Tidak ada akun yang cocok dengan pencarian dan company ini.' : 'No central accounts found.'));
  }

  function companySelect(title, value = '') {
    return field(title, 'select', { value: value == null ? '' : String(value) }, [
      element('option', { value: '' }, 'Belum ada company'),
      ...state.companies.map(company => element('option', { value: recordId(company.id) }, `${company.name} · ${company.code}${company.status !== 'ACTIVE' ? ' · Tidak aktif' : ''}`))
    ]);
  }
  function renderCompanyFilter() {
    const filter = $('#user-company-filter');
    if (!['all', 'unassigned'].includes(state.companyFilter) && !state.companies.some(company => String(company.id) === state.companyFilter)) state.companyFilter = 'all';
    filter.replaceChildren(element('option', { value: 'all' }, 'Semua company'), element('option', { value: 'unassigned' }, 'Belum ada company'),
      ...state.companies.map(company => element('option', { value: recordId(company.id) }, company.name)));
    filter.value = state.companyFilter;
  }
  function showCompanyMembers(company) {
    state.companyFilter = String(company.id);
    state.filter = '';
    $('#user-search').value = '';
    renderCompanyFilter(); renderUsers();
    selectTab('users', true);
  }
  function renderCompanies() {
    const query = state.companySearch.trim().toLocaleLowerCase();
    const companies = state.companies.filter(company => `${company.name} ${company.code}`.toLocaleLowerCase().includes(query));
    const assigned = state.users.filter(user => user.company != null).length;
    const summary = (label, count, detail) => element('article', { class: 'company-stat' }, element('p', {}, label), element('strong', {}, count), element('small', {}, detail));
    $('#company-summary').replaceChildren(summary('Company', state.companies.length, 'Kantor yang terdaftar'), summary('Akun terkelompok', assigned, 'Sudah memiliki company'), summary('Belum ada company', state.users.length - assigned, 'Dapat dipilih oleh admin'));
    $('#company-count').textContent = `${companies.length} dari ${state.companies.length} company`;
    const rows = companies.map(company => {
      const count = Number.isSafeInteger(company.memberCount) ? company.memberCount : state.users.filter(user => String(user.company?.id) === String(company.id)).length;
      return element('tr', {},
        element('td', {}, element('strong', {}, company.name), element('small', {}, company.code)),
        element('td', {}, `${count} anggota`),
        element('td', {}, badge(company.status === 'ACTIVE' ? 'Aktif' : 'Tidak aktif', company.status === 'ACTIVE' ? 'active' : 'inactive')),
        element('td', { class: 'company-package-cell' }, company.package ? [element('strong', {}, company.package.name), element('div', { class: 'badges package-badges' }, (company.package.applications || []).length ? company.package.applications.map(code => badge(code)) : badge('Tanpa aplikasi', 'unassigned')), element('small', {}, badge(packageState(company.package), company.package.active ? 'active' : 'inactive'))] : badge('Belum ada paket', 'unassigned')),
        element('td', {}, company.package ? [element('strong', {}, packageDate(company.package.endsAt)), element('small', {}, 'Mulai ' + packageDate(company.package.startsAt))] : '—'),
        element('td', {}, element('div', { class: 'cell-actions' }, button('Atur paket', () => editCompanyPackage(company), 'text-button'), button('Lihat anggota', () => showCompanyMembers(company), 'text-button'), button('Edit company', () => editCompany(company), 'text-button'), state.session?.officeStaffCreationSettings===true ? button('Atur slot pembuatan akun', () => editStaffCreationLimit(company), 'text-button') : null)));
    });
    $('#companies-table').replaceChildren(rows.length ? table(['Company', 'Anggota', 'Status kantor', 'Paket & aplikasi', 'Masa aktif sampai', 'Actions'], rows) : empty(query ? 'Tidak ada company yang cocok.' : 'Belum ada company. Tambahkan kantor, lalu pilih company untuk akun anggotanya.'));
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
  function editCompany(company = null) {
    const name = field('Nama company', 'input', { required: true, maxlength: 160, value: company?.name || '', autocomplete: 'organization' });
    const code = field('Kode company', 'input', { required: true, maxlength: 64, pattern: '[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}', value: company?.code || '', placeholder: 'KIM_COMMUNICATION', autocomplete: 'off' });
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
        await api('/api/admin/companies/with-owner', 'POST', {
          company:{name:name.input.value.trim(), code:code.input.value.trim(), status:'ACTIVE'},
          owner:{fullName:ownerName.input.value.trim(), email:ownerEmail.input.value.trim(), password:password.input.value},
        });
        password.input.value = '';
        closeDialog();
        notify('Kantor dan akun owner dibuat. Atur paket kantor untuk membuka akses aplikasi.');
        await reloadBase().catch(failure);
      });
      openDialog('Buat kantor dan owner', 'Owner langsung bisa masuk TAGTOG sebagai Pengelola Akun Kantor.', form);
      return;
    }
    const status = field('Status company', 'select', { value: company?.status || 'ACTIVE' }, [element('option', { value: 'ACTIVE' }, 'Aktif'), element('option', { value: 'SUSPENDED' }, 'Tidak aktif')]);
    const form = element('form', {}, name.view, code.view, element('p', { class: 'form-hint' }, 'Gunakan kode unik dengan 1–64 karakter: huruf, angka, garis bawah, atau tanda hubung.'), status.view, element('p', { class: 'form-hint' }, 'Company tidak aktif menolak akses aplikasi seluruh anggota. Hak tindakan akun diatur di masing-masing aplikasi.'), formActions(company ? 'Simpan company' : 'Tambah company'));
    wireForm(form, async () => {
      await api(company ? `/api/admin/companies/${recordId(company.id)}` : '/api/admin/companies', company ? 'PUT' : 'POST', { name: name.input.value.trim(), code: code.input.value.trim(), status: status.input.value });
      closeDialog(); notify(company ? 'Company diperbarui.' : 'Company ditambahkan. Pilih company ini untuk akun anggotanya.');
      await reloadBase().catch(failure);
    });
    openDialog(company ? 'Edit company' : 'Tambah company', 'Identitas kantor untuk mengelompokkan akun anggotanya.', form);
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
  function assignCompany(user) {
    const company = companySelect('Company akun', user.company?.id);
      const form = element('form', {}, company.view, element('p', { class: 'form-hint' }, 'Pilih kantor pemilik akun ini. Perubahan company mengakhiri sesi aplikasi sebelumnya. Pilih “Belum ada company” untuk melepas akses kantor.'), formActions('Simpan company'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/company`, 'PUT', { companyId: company.input.value ? numericId(company.input.value) : null });
      closeDialog(); notify(`Company untuk ${userName(user)} diperbarui.`); await reloadBase().catch(failure);
    });
    openDialog('Atur company akun', `${userName(user)} · ${user.email || ''}`, form);
  }
  function renderRoles() {
    $('#roles-list').replaceChildren(...(state.roles.length ? state.roles.map(role => element('article', { class: 'role-card' },
      element('div', { class: 'role-card-top' }, element('span', { class: 'role-code' }, role.code), badge(role.status || 'ACTIVE', role.status === 'INACTIVE' ? 'inactive' : 'active')),
      element('h3', {}, roleName(role)), element('p', {}, role.description || 'No description provided.'),
      element('div', { class: 'cell-actions' }, button('Atur akses aplikasi', () => editRoleAccess(role), 'text-button'))
    )) : [empty('No roles found. Create a role to define application access.')]));
  }
  async function reloadBase() {
    const [users, roles, companies, instances] = await Promise.all([api('/api/admin/users'), api('/api/admin/roles'), api('/api/admin/companies'), api('/api/admin/application-instances')]);
    if (!Array.isArray(users) || !Array.isArray(roles) || !Array.isArray(companies) || !Array.isArray(instances)) throw new Error('The access service returned an invalid list.');
    state.users = users; state.roles = roles; state.companies = companies; state.instances = instances;
    if(!state.companies.some(company=>String(company.id)===state.mappingCompany))state.mappingCompany=String(instances[0]?.companyId||'');
    $('#mapping-company').replaceChildren(element('option',{value:''},'Pilih company'),...companies.map(company=>element('option',{value:recordId(company.id)},`${company.name}${company.status==='ACTIVE'?'':' · Tidak aktif'}`)));
    $('#mapping-company').value=state.mappingCompany;
    renderCompanyFilter(); renderUsers(); renderRoles(); renderCompanies();
  }
  function createUser() {
    const name = field('Full name', 'input', { required: true, maxlength: 160, autocomplete: 'name' });
    const email = field('Email', 'input', { type: 'email', required: true, maxlength: 254, autocomplete: 'off' });
    const password = field('Initial password', 'input', { type: 'password', required: true, minlength: 8, maxlength: 128, autocomplete: 'new-password' });
    const company = companySelect('Company (opsional)', state.companies.some(item => String(item.id) === state.companyFilter) ? state.companyFilter : '');
    const choices = state.roles.filter(role => role.status === 'ACTIVE').map(role => ({ role, ...check(roleName(role), false, role.code) }));
    const form = element('form', {}, name.view, email.view, password.view, element('p', { class: 'form-hint' }, 'Use at least 8 characters. Share the initial password through your approved private channel.'), company.view,
      element('fieldset', {}, element('legend', {}, 'Assigned roles'), element('div', { class: 'checkbox-list' }, choices.length ? choices.map(choice => choice.view) : 'No active roles are available.')),
      element('p', { class: 'form-hint' }, 'Accounts without a role have no application access.'), formActions('Create user'));
    wireForm(form, async () => {
      await api('/api/admin/users', 'POST', { fullName: name.input.value.trim(), email: email.input.value.trim(), password: password.input.value, roleIds: choices.filter(choice => choice.input.checked).map(choice => numericId(choice.role.id)), companyId: company.input.value ? numericId(company.input.value) : null });
      password.input.value = '';
      closeDialog(); notify('Central account created.');
      await reloadBase().catch(failure);
    });
    openDialog('Create central account', 'Create an IAM identity and choose its initial roles.', form);
  }
  function assignUserRoles(user) {
    const codes = new Set((user.roles || []).map(role => role.code));
    const choices = state.roles.map(role => ({ role, ...check(roleName(role), codes.has(role.code), `${role.code} · ${role.status}`) }));
    for (const choice of choices) if (isOwnUser(user) && choice.role.code === 'SUPER_ADMIN' && choice.input.checked) choice.input.disabled = true;
    const form = element('form', {}, element('div', { class: 'checkbox-list' }, choices.map(choice => choice.view)), formActions('Save roles'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/roles`, 'PUT', { roleIds: choices.filter(choice => choice.input.checked).map(choice => numericId(choice.role.id)) });
      closeDialog(); notify(`Roles updated for ${userName(user)}.`); await reloadBase().catch(failure);
    });
    openDialog('Assign roles', `${userName(user)} · ${user.email || ''}`, form);
  }
  function changeUserStatus(user) {
    const next = user.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const form = element('form', {}, element('div', { class: 'notice' }, next === 'INACTIVE' ? 'Deactivating the account prevents central sign-in and application access.' : 'The user can sign in again using their assigned roles.'), formActions(next === 'INACTIVE' ? 'Deactivate account' : 'Activate account'));
    wireForm(form, async () => {
      await api(`/api/admin/users/${recordId(user.id)}/status`, 'PATCH', { status: next });
      closeDialog(); notify(`Account ${next === 'ACTIVE' ? 'activated' : 'deactivated'}.`); await reloadBase().catch(failure);
    });
    openDialog(next === 'INACTIVE' ? 'Deactivate this account?' : 'Activate this account?', `${userName(user)} · ${user.email || ''}`, form);
  }

  function createRole() {
    const code = field('Role code', 'input', { required: true, pattern: '[A-Z][A-Z0-9_]{1,49}', maxlength: 50, placeholder: 'PMS_PROJECT_MANAGER', autocomplete: 'off' });
    const name = field('Role name', 'input', { required: true, maxlength: 120 });
    const description = field('Description', 'textarea', { maxlength: 500 });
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
    const version = openDialog('Akses masuk aplikasi', `${roleName(role)} · ${role.code}`, element('p', { role: 'status' }, 'Memuat akses aplikasi…'), true);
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
    $('#mapping-form').replaceChildren(form);
    const rows = state.links.map(link => {
      const central = state.users.find(user => String(user.id) === String(link.subject));
      const target = state.appUsers.find(user => String(user.id) === String(link[userKey]));
      const edit = button('Edit link', () => { identity.input.value = String(link.subject); localAccount.input.value = String(link[userKey]); resetConfirmation(); identity.input.focus(); }, 'text-button');
      return element('tr', {}, element('td', {}, element('strong', {}, central ? userName(central) : `IAM ID ${link.subject}`), element('small', {}, `IAM ID ${link.subject}`, central?.email ? ` · ${central.email}` : '')),
        element('td', {}, element('strong', {}, target ? userName(target) : `${label} ID ${link[userKey]}`), element('small', {}, `${label} ID ${link[userKey]}`, target?.email ? ` · ${target.email}` : '')),
        element('td', {}, dateText(link.updatedAt)), element('td', {}, element('div', { class: 'cell-actions' }, edit, button('Remove link', () => removeMapping(app, link, central), 'text-button'))));
    });
    $('#links-table').replaceChildren(rows.length ? table(['IAM identity', `${label} account`, 'Updated', 'Actions'], rows) : empty('No account links have been created.'));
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
    if(!company||!instance?.apps?.some(item=>item.id===app&&item.available===true)){
      $('#mapping-form').replaceChildren(element('div',{class:'notice'},company?'Aplikasi untuk company ini belum disiapkan. Pilih company lain atau hubungi administrator platform.':'Pilih company sebelum mengatur akun aplikasi.'));return;
    }
    if (app === 'ems') {
      $('#mapping-form').replaceChildren(element('div', { class: 'notice' }, `EMS ${company.name} memakai identitas IAM langsung. Akses dibatasi ke company ini; membership pelanggan dan penetapan event EMS tetap berlaku.`));
      $('#links-table').replaceChildren(table(['Central account', 'IAM / EMS identity', 'Status'], state.users.filter(user=>String(user.company?.id)===companyId).map(user => element('tr', {}, element('td', {}, element('strong', {}, userName(user)), element('small', {}, user.email || 'No email')), element('td', {}, String(user.id)), element('td', {}, user.status || 'UNKNOWN')))));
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

  const tabFromLocation = () => tabNames.includes(window.location.hash.slice(1)) ? window.location.hash.slice(1) : 'companies';
  function paintTab(name, focus = false) {
    if (!tabNames.includes(name)) return false;
    state.tab = name;
    for (const tab of document.querySelectorAll('[data-tab]')) {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
      $('#' + tab.dataset.tab + '-panel').hidden = !selected;
      if (selected && focus) tab.focus();
    }
    return true;
  }
  async function selectTab(name, focus = false) {
    if (!paintTab(name, focus)) return;
    if (window.location.hash !== '#' + name) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + '#' + name);
    if (name === 'links') await loadMappings();
  }

  document.addEventListener('click', event => {
    const tab = event.target.closest('[data-tab]');
    if (tab && state.session?.isAdmin) { selectTab(tab.dataset.tab); return; }
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'close-dialog') { closeDialog(); return; }
    if (!state.session?.isAdmin) return;
    if (action === 'create-user') createUser();
    if (action === 'create-company') editCompany();
    if (action === 'create-role') createRole();
    if (action === 'refresh-users') reloadBase().then(() => notify('Accounts refreshed.')).catch(failure);
    if (action === 'refresh-companies') reloadBase().then(() => notify('Company dan anggota diperbarui.')).catch(failure);
    if (action === 'refresh-links') loadMappings();
  });
  $('.admin-tabs').addEventListener('keydown', event => {
    const tabs = [...document.querySelectorAll('[data-tab]')];
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = tabs.indexOf(document.activeElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : tabs.length - 1)) % tabs.length;
    if (state.session?.isAdmin) selectTab(tabs[index].dataset.tab, true);
  });
  $('#mapping-system').addEventListener('change', event => { state.mappingApp = ['crm', 'ems'].includes(event.target.value) ? event.target.value : 'pms'; loadMappings(); });
  $('#mapping-company').addEventListener('change', event => {state.mappingCompany=event.target.value;state.appUsers=[];state.links=[];loadMappings();});
  $('#user-search').addEventListener('input', event => { state.filter = event.target.value; renderUsers(); });
  $('#user-company-filter').addEventListener('change', event => { state.companyFilter = event.target.value; renderUsers(); });
  $('#company-search').addEventListener('input', event => { state.companySearch = event.target.value; renderCompanies(); });
  dialog.addEventListener('close', () => { ++dialogVersion; if (returnFocus?.isConnected) returnFocus.focus(); else document.querySelector(`[data-tab="${state.tab}"]`)?.focus(); });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog();
  });

  // Paint the requested section before session/data loading; this performs no API call.
  paintTab(tabFromLocation());
  window.addEventListener('hashchange', () => {
    if (state.session?.isAdmin && navigationReady) selectTab(tabFromLocation()).catch(failure);
    else paintTab(tabFromLocation());
  });
  (async () => {
    try {
      state.session = await api('/api/session');
      if (!state.session?.isAdmin) throw new Error('Administrator access is required to manage users and permissions.');
      const user = state.session.user;
      $('#admin-profile').replaceChildren(element('div', { class: 'profile-row' }, element('span', { class: 'avatar', 'aria-hidden': 'true' }, userName(user).slice(0, 1).toUpperCase()), element('span', {}, element('strong', {}, userName(user)), element('small', {}, 'Administrator'))));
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
