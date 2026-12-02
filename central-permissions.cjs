'use strict';

const path = require('node:path');
const { readPrivateHexKey } = require('./private-key-file.cjs');

const applications = ['pms', 'crm', 'ems'];
const pmsWriteConflicts = new Map([
  ['PMS_MANAGEMENT_LAST_ADMIN', 'PMS harus memiliki setidaknya satu administrator aktif.'],
]);
const requestRoute = /^\/companies\/([1-9]\d*)\/users\/([1-9]\d*)\/permissions(?:\/(pms|crm|ems)(?:\/(account))?)?$/;
const rosterRoute = /^\/companies\/([1-9]\d*)\/users\/directory\/(pms|crm|ems)$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => Number.isSafeInteger(value) && value > 0;
const isText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const optionalBoolean = value => value == null || typeof value === 'boolean';

function sameValue(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  const selected = new Set(b);
  return a.length === b.length && a.every(value => selected.has(value));
}

function validValues(fields, values, previous) {
  if (!isObject(values) || Object.keys(values).length !== fields.length) return false;
  return fields.every(field => {
    if (!Object.hasOwn(values, field.key)) return false;
    const value = values[field.key];
    if (previous && field.readOnly && !sameValue(value, previous[field.key])) return false;
    if (field.type === 'toggle') return typeof value === 'boolean';
    if (field.type === 'text') return typeof value === 'string' && value.length <= field.maxLength && !/[\u0000-\u001f\u007f]/.test(value);
    if (field.type === 'select' && typeof value !== 'string') return false;
    if (field.type === 'multi' && (!Array.isArray(value) || new Set(value).size !== value.length)) return false;
    const selected = new Set(field.type === 'multi' ? value : [value]);
    const known = new Set(field.options.map(option => option.value));
    for (const choice of selected) if (!known.has(choice)) return false;
    if (!previous) return true;
    const old = previous[field.key];
    const wasSelected = new Set(field.type === 'multi' ? old : [old]);
    return field.options.every(option => {
      const before = wasSelected.has(option.value);
      const after = selected.has(option.value);
      if (option.readOnly) return before === after;
      return !option.currentOnly || !after || before;
    });
  });
}

function permissionDocument(doc) {
  if (!isObject(doc) || !isText(doc.version, 256) || !Array.isArray(doc.fields) || !optionalBoolean(doc.readOnly)) return null;
  const keys = new Set();
  const fields = [];
  for (const native of doc.fields) {
    if (!isObject(native) || !isText(native.key, 128) || !/^[a-zA-Z][\w.-]*$/.test(native.key)
      || ['constructor', 'prototype', '__proto__'].includes(native.key) || keys.has(native.key)
      || !isText(native.label, 512) || !['select', 'multi', 'toggle', 'text'].includes(native.type)
      || !optionalBoolean(native.readOnly) || (native.hint != null && typeof native.hint !== 'string')) return null;
    keys.add(native.key);
    const field = { key: native.key, label: native.label, type: native.type };
    if (doc.readOnly || native.readOnly) field.readOnly = true;
    if (native.hint) field.hint = native.hint;
    if (field.type === 'text') {
      field.maxLength = native.maxLength ?? 255;
      if (!Number.isSafeInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > 2048) return null;
    }
    if (field.type === 'select' || field.type === 'multi') {
      if (!Array.isArray(native.options)) return null;
      const seen = new Set();
      field.options = [];
      for (const option of native.options) {
        if (!isObject(option) || !isText(option.value, 256) || !isText(option.label, 2048) || seen.has(option.value)
          || !optionalBoolean(option.readOnly) || !optionalBoolean(option.currentOnly)) return null;
        seen.add(option.value);
        field.options.push({ value: option.value, label: option.label,
          ...(option.readOnly ? { readOnly: true } : {}), ...(option.currentOnly ? { currentOnly: true } : {}) });
      }
    }
    fields.push(field);
  }
  return validValues(fields, doc.values) ? { version: doc.version, fields, values: doc.values } : null;
}

function rosterOptions(app, search, makeError) {
  const known = new Set(['page', 'limit', 'q', 'role', 'status']);
  const read = (key, fallback) => search.get(key) ?? fallback;
  const page = read('page', '1');
  const limit = read('limit', '12');
  const q = read('q', '').trim().toLocaleLowerCase('id-ID');
  const inputRole = read('role', '').trim().toUpperCase();
  const role = app === 'crm' && inputRole === 'PIC' ? 'MANAGER' : inputRole;
  const status = read('status', '').toLowerCase();
  if ([...search.keys()].some(key => !known.has(key) || search.getAll(key).length !== 1) ||
      !/^[1-9]\d{0,6}$/.test(page) || !/^[1-9]\d?$/.test(limit) || Number(limit) > 24 ||
      q.length > 120 || /[\u0000-\u001f\u007f]/.test(q) ||
      (role && !/^[A-Z0-9][A-Z0-9_.-]{0,79}$/.test(role)) ||
      !['', 'active', 'inactive', 'unapproved', 'unlinked'].includes(status)) {
    throw makeError(400, 'Filter pengguna tidak valid.');
  }
  return { page: Number(page), limit: Number(limit), q, role, status };
}

const fieldOf = (document, key) => document?.fields.find(field => field.key === key);
const editable = field => Boolean(field && !field.readOnly &&
  (!field.options || field.options.some(option => !option.readOnly && !option.currentOnly)));
const editableDocument = document => document?.fields.some(editable) === true;
const booleanValue = value => typeof value === 'boolean' ? value : null;
const displayOption = (field, value) => typeof value === 'string' && value
  ? { code: value, label: field?.options?.find(option => option.value === value)?.label || value }
  : null;

function permissionSummary(app, account, permission, linked) {
  const accountValues = account?.values;
  const values = permission?.values;
  const roleKey = app === 'pms' ? 'systemRoles' : app === 'crm' ? 'roles' :
    fieldOf(permission, 'nativeRole') ? 'nativeRole' : 'nativeRoles';
  const roleField = fieldOf(permission, roleKey);
  let scope = app === 'ems' && linked === true ? displayOption(fieldOf(account, 'kind'), accountValues?.kind) : null;
  if (scope) scope = { ...scope, code: scope.code.toLowerCase() };
  if (!scope && app === 'ems' && fieldOf(permission, 'checkpointIds')) scope = { code: 'scanner', label: 'Petugas scanner' };
  if (!scope && app === 'ems' && fieldOf(permission, 'nativeRole')) scope = { code: 'client', label: 'Anggota akun klien' };
  const assigned = Array.isArray(values?.[roleKey]) ? values[roleKey] :
    typeof values?.[roleKey] === 'string' ? [values[roleKey]] : scope?.code === 'scanner' ? ['SCANNER'] : [];
  const enabledResource = linked === true ? (editable(fieldOf(account, 'enabled')) ? 'account' :
    editable(fieldOf(permission, 'enabled')) ? 'permissions' : null) : null;
  return {
    username: app === 'crm' && typeof accountValues?.username === 'string' ? accountValues.username : null,
    roles: assigned.map(code => app === 'crm' && code === 'MANAGER' ? { code, label: 'PIC' } :
      code === 'SCANNER' ? { code, label: 'Scanner' } : displayOption(roleField, code)),
    enabled: linked === true ? booleanValue(accountValues?.enabled ?? values?.enabled) : null,
    approved: app === 'pms' && linked === true ? booleanValue(accountValues?.approved) : null,
    employment: app === 'pms' && accountValues?.employmentType !== 'unassigned'
      ? displayOption(fieldOf(account, 'employmentType'), accountValues?.employmentType) : null,
    scope,
    events: app === 'crm' && Array.isArray(values?.allowedEventIds)
      ? { all: assigned.includes('ADMIN'), count: values.allowedEventIds.length } : null,
    projects: app === 'pms' && permission
      ? { count: permission.fields.filter(field => field.key.startsWith('projectRole_')).length } : null,
    checkpoints: app === 'ems' && Array.isArray(values?.checkpointIds) ? { count: values.checkpointIds.length } : null,
    roleField: roleField?.key ?? null,
    roleOptions: (roleField?.options ?? []).map(option => ({
      code: option.value, label: app === 'crm' && option.value === 'MANAGER' ? 'PIC' : option.label,
      disabled: option.readOnly === true || option.currentOnly === true,
    })),
    roleEditable: editable(roleField),
    permissionsEditable: editableDocument(permission),
    accountEditable: editableDocument(account),
    canToggleEnabled: enabledResource !== null,
    enabledResource,
    canToggleApproved: linked === true && editable(fieldOf(account, 'approved')),
  };
}

function statusMatches(row, filter) {
  if (filter === 'active') return row.status === 'ACTIVE' && row.enabled === true;
  if (filter === 'inactive') return row.status !== 'ACTIVE' || row.enabled === false;
  if (filter === 'unapproved') return row.approved === false;
  if (filter === 'unlinked') return row.linked === false;
  return true;
}

function createCentralPermissions({ settings, catalog, reservedOrigins = [], fetch, getAccess, getRoster, makeError }) {
  if (settings === undefined || (Array.isArray(settings) && !settings.length)) return null;
  if (!Array.isArray(settings) || !getAccess) throw new Error('Central permissions requires IAM account routing');
  const endpoints = new Map();
  const origins = new Set([...reservedOrigins, ...catalog.map(app => app.frontendUrl)].filter(Boolean));
  const keys = new Set();
  for (const entry of settings) {
    const url = new URL(entry.origin);
    const key = entry.companyId + '/' + entry.app;
    const supported = catalog.some(app => app.companyId === entry.companyId && app.id === entry.app);
    const otherBackend = catalog.some(app => app.baseUrl === url.origin && (app.companyId !== entry.companyId || app.id !== entry.app));
    const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
    if (!isId(entry.companyId) || !applications.includes(entry.app) || !supported || otherBackend || !optionalBoolean(entry.manageAccounts)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash || (!local && url.protocol !== 'https:')
      || !path.isAbsolute(entry.keyFile) || origins.has(url.origin) || keys.has(path.resolve(entry.keyFile)) || endpoints.has(key)) {
      throw new Error('Invalid or overlapping central permissions endpoint');
    }
    endpoints.set(key, { ...entry, origin: url.origin });
    origins.add(url.origin);
    keys.add(path.resolve(entry.keyFile));
  }

  async function directory(session, companyId, subject) {
    if (!isId(companyId) || !isId(subject) || !isId(session.user.id) || subject === session.user.id) {
      throw makeError(400, 'Pilih anggota kantor yang valid.');
    }
    const view = await getAccess(session, subject);
    if (view?.company?.id !== companyId) throw makeError(404, 'Akun tidak ditemukan di kantor ini.');
    const apps = applications.map(id => {
      const grant = view.apps.find(item => item.code === id.toUpperCase());
      const endpoint = endpoints.get(companyId + '/' + id);
      if (!endpoint) return { id, enabled: false, reason: 'Pengaturan aplikasi belum tersambung.' };
      if (view.accountActive === false) return { id, enabled: false, reason: 'Akun sedang tidak aktif.' };
      if (!grant?.effective && id === 'ems' && endpoint.manageAccounts && view.scannerEligible === true) {
        return { id, enabled: true, accountManagement: true, scannerOnly: true, reason: '' };
      }
      if (!grant?.effective) return { id, enabled: false, reason: grant?.reason || 'Akun belum memiliki akses ke aplikasi ini.' };
      return { id, enabled: true, ...(endpoint.manageAccounts ? {accountManagement:true} : {}), reason: '' };
    });
    return {apps, identity:view.identity};
  }

  function requireApp(directory, app, resource) {
    const entry = directory.apps.find(row => row.id === app);
    if (!entry?.enabled) throw makeError(403, entry?.reason || 'Aplikasi tidak tersedia.');
    if (resource === 'account' && !entry.accountManagement) throw makeError(404,'Pengaturan akun aplikasi belum tersambung.');
    return entry;
  }

  async function call(endpoint, actor, subject, body, resource, mode, identity, timeout = 9000) {
    let response;
    const account = resource === 'account';
    if (account && (!isText(identity?.email,254) || !/^[^\s@]+@[^\s@]+$/.test(identity.email) ||
        !isText(identity.fullName?.trim(),160))) throw makeError(409,'Lengkapi profil staf di TAGTOG lebih dulu.');
    const contact = account ? {email:identity.email.trim().toLowerCase(),fullName:identity.fullName.trim()} : null;
    try {
      const secret = await readPrivateHexKey(endpoint.keyFile);
      response = await fetch(endpoint.origin + '/api/tagtog/management/users/' + subject + '/' + resource, {
        method: body ? 'PUT' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + secret, 'X-Tagtog-Company': String(endpoint.companyId),
          'X-Tagtog-Actor': String(actor),
          ...(endpoint.manageAccounts && endpoint.app === 'ems' ? {'X-Tagtog-Access-Mode':mode} : {}),
          ...(account ? {'X-Tagtog-Target-Email':Buffer.from(contact.email,'utf8').toString('base64url')} : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(account ? {...body,identity:contact} : body) } : {})
      });
    } catch {
      throw makeError(503, 'Sambungan pengaturan aplikasi tidak tersedia. Muat ulang sebelum mencoba lagi.');
    }
    if (!response.ok) {
      if (endpoint.app === 'pms' && body && response.status === 409) {
        const problem = await response.json().catch(() => null);
        const message = pmsWriteConflicts.get(problem?.error);
        if (message) throw makeError(422, message);
      } else if (account && endpoint.app==='crm' && body && response.status===422) {
        const problem=await response.json().catch(()=>null);
        if (problem?.error==='CRM_ACCOUNT_CONFLICT')
          throw makeError(422,'Akun atau username CRM sudah dipakai. Periksa akun lama atau pilih username lain.');
      } else {
        await response.body?.cancel().catch(() => {});
      }
      const messages = {
        400: 'Pilihan tidak didukung aplikasi.',
        403: 'Perubahan ini tidak diizinkan aplikasi.',
        404: 'Akun belum tertaut ke pengguna di aplikasi kantor ini.',
        409: 'Pengaturan sudah berubah. Muat ulang untuk melihat versi terbaru.',
        422: account ? 'Periksa kembali pengaturan akun aplikasi.' : 'Periksa kembali pilihan peran dan cakupan akses.'
      };
      throw makeError(messages[response.status] ? response.status : 503, messages[response.status] || 'Sambungan pengaturan aplikasi belum siap.');
    }
    const data = await response.json().catch(() => null);
    const document = permissionDocument(data);
    if (!document || (account && typeof data.linked !== 'boolean')) throw makeError(502, 'Aplikasi mengembalikan pengaturan yang tidak dapat dibaca.');
    return account ? {...document,linked:data.linked} : document;
  }

  async function handle(session, companyId, subject, app, method, body, resource='permissions') {
    if (!['account','permissions'].includes(resource)) throw makeError(404,'Pengaturan tidak ditemukan.');
    if (method !== 'GET' && !(app && method === 'PUT')) throw makeError(405, 'Metode tidak didukung.');
    const list = await directory(session, companyId, subject);
    if (!app) return { apps: list.apps };
    const mode = requireApp(list,app,resource).scannerOnly ? 'scanner-only' : 'workspace';
    const endpoint = endpoints.get(companyId + '/' + app);
    const document = await call(endpoint, session.user.id, subject,undefined,resource,mode,list.identity);
    if (method === 'GET') return document;
    if (!isObject(body) || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'values') || !isText(body.version, 256)) {
      throw makeError(400, 'Muat ulang dan periksa pengaturan.');
    }
    if (body.version !== document.version) throw makeError(409, 'Pengaturan sudah berubah. Muat ulang untuk melihat versi terbaru.');
    if (!validValues(document.fields, body.values, document.values)) throw makeError(400, 'Pilihan peran atau izin tidak valid.');
    // The native GET may have taken time. IAM membership and package access can change independently of the native revision.
    const fresh = await directory(session, companyId, subject);
    const freshMode = requireApp(fresh,app,resource).scannerOnly ? 'scanner-only' : 'workspace';
    if (mode !== freshMode || (resource === 'account' && (list.identity?.email !== fresh.identity?.email ||
        list.identity?.fullName !== fresh.identity?.fullName))) throw makeError(409,'Profil atau akses staf berubah. Muat ulang pengaturan.');
    return call(endpoint, session.user.id, subject, { version: document.version, values: body.values },resource,mode,fresh.identity);
  }

  async function readRosterMember(endpoint, actor, member, deadline) {
    const { workspace, id, fullName, email, status, company } = member;
    const row = { id, fullName, email, status, company };
    const mode = workspace ? 'workspace' : 'scanner-only';
    const identity = { email: row.email, fullName: row.fullName };
    let account;
    let permission;
    let linked = null;
    let unavailableReason = null;
    const read = resource => {
      const timeLeft = deadline - Date.now();
      if (timeLeft < 1) throw makeError(503, 'Pemuatan daftar pengguna terlalu lama.');
      return call(endpoint, actor, row.id, undefined, resource, mode, identity, Math.min(9000, timeLeft));
    };
    try {
      if (endpoint.manageAccounts) {
        account = await read('account');
        linked = account.linked;
      }
      if (linked !== false) {
        try {
          permission = await read('permissions');
          linked = true;
        } catch (error) {
          if (linked === null && error.status === 404) linked = false;
          else throw error;
        }
      }
    } catch (error) {
      unavailableReason = [400, 403, 404, 409, 422].includes(error.status)
        ? 'Detail pengguna ini belum dapat dimuat dari aplikasi.'
        : 'Sambungan pengaturan aplikasi sedang tidak tersedia.';
    }
    const native = permissionSummary(endpoint.app, account, permission, linked);
    const active = row.status === 'ACTIVE';
    return {
      ...row, ...native, linked,
      available: active && Boolean(account || permission),
      unavailableReason: active ? unavailableReason : 'Akun TAGTOG sedang tidak aktif.',
      accountEditable: active && native.accountEditable,
      permissionsEditable: active && native.permissionsEditable,
      roleEditable: active && native.roleEditable,
      canToggleEnabled: active && native.canToggleEnabled,
      enabledResource: active ? native.enabledResource : null,
      canToggleApproved: active && native.canToggleApproved,
      incomplete: unavailableReason !== null,
    };
  }

  let activeRosters = 0;
  async function roster(session, companyId, app, search) {
    if (!isId(companyId) || !isId(session.user.id)) throw makeError(400, 'Pilih company yang valid.');
    const endpoint = endpoints.get(companyId + '/' + app);
    if (!endpoint || !getRoster) throw makeError(404, 'Pengaturan pengguna aplikasi ini belum tersambung.');
    const { page, limit, q, role, status } = rosterOptions(app, search, makeError);
    if (activeRosters >= 4) throw makeError(429, 'Daftar pengguna sedang dimuat. Coba lagi sebentar.');
    activeRosters++;
    try {
      const deadline = Date.now() + 20000;
      const inventory = await getRoster(session, companyId, app);
      const hasNameMatch = member => !q || [member.fullName, member.email].some(value => value.toLocaleLowerCase('id-ID').includes(q));
      const searchUsername = app === 'crm' && q !== '';
      const candidates = inventory.members.filter(member =>
        (member.workspace || (app === 'ems' && endpoint.manageAccounts && member.scannerEligible)) &&
        (searchUsername || hasNameMatch(member)));
      candidates.sort((a, b) => a.fullName.localeCompare(b.fullName, 'id-ID', { sensitivity: 'base' }) || a.id - b.id);
      const needsNativeFilter = Boolean(role || status || searchUsername);
      const start = (page - 1) * limit;
      // In normal browsing, load only the current page. Native role and username
      // filters scan the scoped inventory, six members at a time.
      const toRead = needsNativeFilter ? candidates : candidates.slice(start, start + limit);
      const scanned = [];
      for (let offset = 0; offset < toRead.length; offset += 6) {
        if (needsNativeFilter && Date.now() >= deadline) throw makeError(503, 'Pemuatan daftar pengguna terlalu lama. Persempit filter lalu coba lagi.');
        scanned.push(...await Promise.all(toRead.slice(offset, offset + 6).map(member =>
          readRosterMember(endpoint, session.user.id, member, deadline))));
      }
      const matched = scanned.filter(row => (!role || row.roles.some(entry => entry.code === role)) &&
        statusMatches(row, status) &&
        (!searchUsername || hasNameMatch(row) || row.username?.toLocaleLowerCase('id-ID').includes(q)));
      const unavailableCount = scanned.filter(row => row.incomplete).length;
      const items = needsNativeFilter ? matched.slice(start, start + limit) : matched;
      return {
        items: items.map(({ incomplete, ...row }) => row),
        page, limit, total: needsNativeFilter ? matched.length : candidates.length,
        unavailableCount,
        unavailableReason: inventory.unavailableReason,
      };
    } finally {
      activeRosters--;
    }
  }
  return {
    handle,
    roster,
    accountManagement:[...endpoints.values()].some(endpoint=>endpoint.manageAccounts),
    managesAccounts:(companyId, app)=>endpoints.get(companyId + '/' + app)?.manageAccounts === true
  };
}
module.exports = { createCentralPermissions, requestRoute, rosterRoute };
