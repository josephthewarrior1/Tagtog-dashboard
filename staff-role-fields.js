(() => {
  'use strict';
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
  function check(title, checked = false, detail = '') {
    const input = element('input', { type: 'checkbox', checked });
    return { input, view: element('label', { class: 'checkbox-label' }, input, element('span', {}, title, detail ? element('small', {}, detail) : null)) };
  }
  const staffRoleLabels = {
    PMS: { USER: 'User PMS', MANAGER: 'Manager PMS', ADMIN: 'Admin PMS' },
    CRM: { MANAGER: 'PIC kantor', USER: 'User klien', ADMIN: 'Admin CRM' },
    EMS: { WORKSPACE_READER: 'Pembaca EMS', OFFICE_EVENT_READER: 'Pembaca event', OFFICE_EVENT_EDITOR: 'Editor event',
      OFFICE_EVENT_MANAGER: 'Pengelola event', SCANNER: 'Petugas scan', SUPER_ADMIN: 'Super Admin EMS' },
  };
  const roleLabel = (code, role) => staffRoleLabels[code]?.[role] ||
    ({ OFFICE_EVENT_MANAGER: 'Pengelola event', SCANNER: 'Petugas scan', SUPER_ADMIN: 'Super Admin', ADMIN: 'Admin EMS' }[role]) ||
    role?.replaceAll('_', ' ').toLowerCase();

  function staffAccessGrid(apps, profiles, policy, reviews = new Map(), confirmIdentity) {
    const table = element('div', { class: 'staff-role-list' },
      element('div', { class: 'staff-role-head', 'aria-hidden': 'true' },
        element('span', {}, 'Aplikasi'), element('span', {}, 'Peran')));
    const hint = element('p', { class: 'staff-access-note' },
      'Hapus centang untuk mencabut akses. Data staf tetap tersimpan.');
    const view = element('div', { class: 'staff-access-grid' }, table, hint);
    let follow = policy?.mode === 'FOLLOW_PACKAGE';
    const rows = apps.map(app => {
      const { code } = app;
      const profile = profiles.find(item => item.application === code);
      const options = profile?.options || [];
      const editable = ['ready', 'missing'].includes(profile?.state) && options.length > 0 && !app.blocked;
      const choice = check(code, app.checked);
      choice.input.disabled = !!app.fixed || (!app.checked && (!editable || app.blocked));
      choice.input.setAttribute('aria-label', 'Akses ' + code);
      const message = element('div', { class: 'staff-role-detail', role: 'status' });
      const rawRole = profile?.role;
      const hasCurrent = options.some(item => item.code === rawRole);
      const select = element('select', { 'aria-label': 'Peran ' + code, required: !rawRole && (!app.checked || app.requireRole) },
        !hasCurrent
          ? element('option', {value: '', disabled: true}, rawRole ? roleLabel(code,rawRole) : 'Pilih peran') : null,
        options.map(({code: value, label}) => element('option', { value, selected: value === rawRole },
          staffRoleLabels[code]?.[value] || label)));
      if (!hasCurrent) select.value = !rawRole && options.some(item => item.code === app.defaultRole) ? app.defaultRole : '';
      const status = element('span', { class: 'staff-role-current' });
      const row = element('div', { class: 'staff-role-row' }, choice.view,
        element('div', { class: 'staff-role-picker' }, select, status), message);
      table.append(row);
      const update = () => {
        const checked = choice.input.checked;
        select.disabled = select.hidden = !checked || !editable;
        status.hidden = !select.hidden;
        status.textContent = checked ? (roleLabel(code, rawRole) || (profile?.state === 'unavailable' ? 'Gagal memuat peran' : 'Perlu diperiksa')) : 'Tanpa akses';
        row.classList.toggle('is-selected', checked);
        const issue = reviews.get(code);
        const detail = app.reason || ({
          inactive: 'Akun di ' + code + ' tidak aktif.',
          conflict: rawRole ? 'Peran ini hanya bisa diubah lewat pengaturan ' + code + '.'
            : 'Periksa akun dan kombinasi peran staf di ' + code + ' sebelum mengubah akses.',
          unavailable: 'Peran belum bisa dimuat. Buka kembali pengaturan ini.',
        }[profile?.state]) || (!editable && !app.blocked ? 'Belum ada peran yang bisa dipilih di kantor ini.' : '');
        message.replaceChildren();
        const admin = code === 'EMS' && select.value === 'SUPER_ADMIN'
          ? options.find(item => item.code === 'SUPER_ADMIN') : undefined;
        const eventsView = admin?.eventsView;
        row.classList.toggle('needs-event-access', eventsView === false && checked && editable && !detail && !issue);
        if (detail && (checked || choice.input.disabled)) message.append(detail);
        if (!detail && checked && editable && !issue) {
          const note = ({
            PMS: {ADMIN:'Bisa mengelola proyek dan pengguna PMS kantor ini.'},
            CRM: {ADMIN:'Bisa mengelola event, data, dan pengguna CRM kantor ini.'},
            EMS: {
              SUPER_ADMIN:admin?.fullOfficeAccess
                ? eventsView === false
                  ? 'Menu Acara tidak aktif. Periksa sistem acara di Registri EMS kantor ini.'
                  : 'Otomatis bisa mengelola semua fitur EMS dan scan QR di seluruh titik acara internal kantor ini.'
                : eventsView === false
                  ? 'Belum bisa melihat acara. Periksa izin peran Super Admin di EMS.'
                  : 'Bisa mengelola pengguna dan peran EMS kantor ini. Akses acara mengikuti izin di EMS.',
              SCANNER:'Hanya untuk pemindaian. Atur penugasan titik scan di EMS.',
              WORKSPACE_READER:'Bisa melihat daftar event tanpa mengubahnya.',
            },
          })[code]?.[select.value];
          if (note) message.append(note);
        }
        if (checked && issue?.state === 'review') {
          message.append('Konfirmasi bahwa email di ' + code + ' milik staf ini. ',
            button('Konfirmasi identitas', event => confirmIdentity(issue, event.currentTarget), 'text-button'));
        } else if (checked && issue?.state === 'link_required') {
          message.append(' Email ini sudah terdaftar di PMS. Minta Admin PMS memeriksa kecocokan identitas staf.');
        } else if (checked && issue?.state === 'confirmed' && issue.role !== rawRole && options.some(item => item.code === issue.role)) {
          message.append('Identitas sesuai. Peran saat ini ' + (roleLabel(code,rawRole) || 'belum dipilih') + '. Simpan akses untuk mengubahnya.');
        } else if (checked && issue && !['ready','confirmed'].includes(issue.state)) {
          message.append(' Perubahan di ' + code + ' belum berhasil. Periksa peran lalu coba lagi.');
        }
      };
      const reviewed = reviews.get(code);
      if (reviewed?.state === 'confirmed' && options.some(item => item.code === reviewed.role)) select.value = reviewed.role;
      select.addEventListener('change', update);
      choice.input.addEventListener('change', () => { follow = false; update(); updatePolicy(); });
      update();
      return { app, choice, select, profile, update };
    });
    const policyLine = element('div', { class: 'staff-policy' });
    function updatePolicy() {
      if (!policy) return;
      policyLine.replaceChildren();
      if (follow) {
        policyLine.append('Akses mengikuti paket kantor.');
      } else if (rows.length && rows.every(row => !row.app.blocked && (!row.choice.input.disabled || row.choice.input.checked))) {
        policyLine.append(button('Ikuti paket kantor', () => {
          follow = true;
          for (const row of rows) { row.choice.input.checked = true; row.update(); }
          updatePolicy();
        }, 'text-button'));
      }
    }
    updatePolicy();
    if (policy) view.append(policyLine);
    if (!apps.length) view.replaceChildren(element('p', {class:'notice'}, 'Belum ada aplikasi aktif di paket kantor.'));
    const applications = () => rows.filter(({choice,app}) => app.inherited ? app.enabled : choice.input.checked)
      .map(({app}) => app.code);
    return {
      view,
      access: () => policy ? follow ? {mode:'FOLLOW_PACKAGE', applications:[]}
        : {mode:'RESTRICTED', applications:applications()} : {applications:applications()},
      roles: () => Object.fromEntries(rows.filter(row => !row.select.disabled)
        .map(row => [row.app.code, row.select.value])),
      changes: () => Object.fromEntries(rows.filter(({app, select, profile}) =>
        !select.disabled && select.value && (!app.checked || profile.role !== select.value))
        .map(({app, profile, select}) => [app.code, {role:select.value, version:profile.version}])),
    };
  }

  window.tagtogStaffFields = {element, button, check, staffAccessGrid, staffRoleLabels};
})();
