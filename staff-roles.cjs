'use strict';

// The login grant lives in IAM. Read the actual role from the application that owns it.
// Never infer an existing role from a default, an email match, or the access checkbox.
const applications = ['PMS', 'CRM', 'EMS'];
const validId = id => Number.isSafeInteger(id) && id > 0;
const validCode = code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code);
const validVersion = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const editable = state => state === 'ready' || state === 'missing';

function validRoleOptions(options, application) {
  return Array.isArray(options) && options.length <= 200 &&
    options.every(item => validCode(item?.code) && typeof item.label === 'string' &&
      item.label.trim() && item.label.length <= (application === 'EMS' ? 160 : 150)) &&
    new Set(options.map(item => item.code)).size === options.length;
}

function createStaffRoles({backends, authorize, ensureReady, request, provision, makeError,
    rolePath = id => '/api/tagtog/admin/links/' + id + '/role'}) {
  function targets(session, companyId, userId) {
    if (!validId(companyId) || !validId(userId) || userId === session.user.id || !authorize(session)) {
      throw makeError(403, 'Pilih staf kantor yang boleh dikelola.');
    }
    return new Map([...backends].filter(([app]) => app.companyId === companyId)
      .map(([app, backend]) => [app.id.toUpperCase(), backend.baseUrl]));
  }

  async function call(session, companyId, userId, application, base, update) {
    await ensureReady(companyId, application.toLowerCase(), true);
    const result = await request(base, rolePath(userId), {
      method: update ? 'PUT' : 'GET', token: session.accessToken, body: update, timeoutMs: 12000,
    });
    const {state, role, version, options} = result || {};
    if (result?.subject !== String(userId) || (result.companyId != null && result.companyId !== companyId) ||
        !['ready', 'missing', 'inactive', 'conflict'].includes(state) ||
        (role != null && !validCode(role)) || (state === 'missing' && role != null) ||
        (state === 'ready' && !validVersion(version)) || !validRoleOptions(options, application)) {
      throw makeError(502, 'Peran ' + application + ' belum bisa dibaca.');
    }
    return {application, state, role: role ?? null, version: state === 'ready' ? version : null,
      options: editable(state) ? options.map(({code,label,eventsView,fullOfficeAccess}) => ({code,label,
        ...(application === 'EMS' && typeof eventsView === 'boolean' ? {eventsView} : {}),
        ...(application === 'EMS' && code === 'SUPER_ADMIN' && fullOfficeAccess === true ? {fullOfficeAccess:true} : {})})) : []};
  }

  async function list(session, companyId, userId, included = applications) {
    const apps = targets(session, companyId, userId);
    const profiles = await Promise.all([...apps].filter(([code]) => included.includes(code)).map(async ([code, base]) => {
      try { return await call(session, companyId, userId, code, base); }
      catch { return {application: code, state: 'unavailable', options: []}; }
    }));
    return {profiles};
  }

  // Preflight before the IAM write. Each app checks the same version under lock on PUT.
  async function prepare(session, companyId, userId, changes, selected) {
    const apps = targets(session, companyId, userId);
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Array.isArray(selected) ||
        Object.entries(changes).some(([app, item]) => !applications.includes(app) || !apps.has(app) ||
          !selected.includes(app) || !item || Object.keys(item).sort().join(',') !== 'role,version' ||
          !validCode(item.role) || (item.version !== null && !validVersion(item.version)))) {
      throw makeError(400, 'Pilih peran untuk aplikasi yang dicentang.');
    }
    const operations = await Promise.all(Object.entries(changes).map(async ([app, item]) => {
      const base = apps.get(app);
      let current;
      try {
        current = await call(session, companyId, userId, app, base);
      } catch (error) {
        if (![502, 503, 504].includes(error.status)) throw error;
        throw makeError(error.status, 'Peran ' + app + ' belum bisa diperiksa. Belum ada perubahan yang disimpan. Coba lagi sebentar.');
      }
      if (!editable(current.state) || current.version !== item.version ||
          !current.options.some(option => option.code === item.role)) {
        throw makeError(409, 'Peran ' + app + ' sudah berubah atau tidak tersedia. Buka kembali pengaturan akses.');
      }
      return async () => {
        try {
          if (current.state === 'missing') {
            const result = await provision(session, companyId, userId, app, item.role);
            const profile = result.profiles.find(row => row.application === app);
            if (profile && profile.state !== 'ready') return profile;
            if (!profile) return {application: app, state: 'conflict'};
          }
          const update = current.state === 'ready' && current.role !== item.role ? item : undefined;
          const saved = await call(session, companyId, userId, app, base, update);
          return {application: app, state: saved.state === 'ready' && saved.role === item.role ? 'ready' : 'role_pending'};
        } catch (error) {
          if (error.code === 'LAST_OFFICE_APP_ADMIN') return {application:app,state:'last_admin'};
          return {application: app, state: [403,409,422].includes(error.status) ? 'conflict' : 'pending'};
        }
      };
    }));
    return async () => ({profiles: await Promise.all(operations.map(run => run()))});
  }
  return {list, prepare};
}
module.exports = {createStaffRoles, validRoleOptions};
