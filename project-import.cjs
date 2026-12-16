'use strict';

const crypto = require('node:crypto');
const { createNativeSyncClient, SyncError } = require('./company-sync.cjs');

const route = '/api/integrations/tagtog/project-import';
const positive = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function requireValue(condition, status, message) {
  if (!condition) throw new SyncError(status, message);
}

function importCompanies(settings, catalog, profiles) {
  const companies = new Map();
  if (settings === undefined) return companies;
  const datasets = new Set(), secrets = new Set();
  const configured = ok => requireValue(ok, 500, 'Konfigurasi impor proyek PMS ke CRM tidak valid.');
  configured(exact(settings, ['companies']) && Array.isArray(settings.companies));
  for (const row of settings.companies) {
    configured(exact(row, ['companyId', 'apps']) && positive(row.companyId) &&
      !companies.has(row.companyId) && exact(row.apps, ['pms', 'crm']));
    const apps = {};
    for (const app of ['pms', 'crm']) {
      const entry = row.apps[app];
      const keys = ['clientId', 'apiUrl', 'datasetId'];
      if (app === 'crm' || Object.hasOwn(entry ?? {}, 'connectorSecret')) keys.push('connectorSecret');
      configured(exact(entry, keys) && uuid(entry.datasetId) && !datasets.has(entry.datasetId.toLowerCase()));
      const registered = catalog.find(item => item.id === app && item.clientId === entry.clientId &&
        (item.companyId === row.companyId || item.sharedOffices));
      const privateOrigin = registered && (profiles.get(registered)?.baseUrl ?? registered.baseUrl);
      configured(typeof entry.apiUrl === 'string' && entry.apiUrl === privateOrigin &&
        /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(privateOrigin) &&
        privateOrigin !== registered.frontendUrl);
      datasets.add(entry.datasetId.toLowerCase());
      if (keys.includes('connectorSecret')) {
        const secret = entry.connectorSecret;
        configured(typeof secret === 'string' && secret.length >= 32 && secret.length <= 1024 &&
          secret.trim() === secret && !secrets.has(secret));
        secrets.add(secret);
      }
      apps[app] = { ...entry, datasetId: entry.datasetId.toLowerCase(), callbackUri: registered.callbackUri };
    }
    companies.set(row.companyId, { companyId: row.companyId, apps });
  }
  return companies;
}

function calendarDate(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function projectFields(row, listing = false) {
  const { id, name, dateStart, dateEnd } = row;
  requireValue(positive(id) && Object.hasOwn(row, 'addOn'), 502, 'PMS belum mengonfirmasi ID dan add-on proyek.');
  const addOn = typeof row.addOn === 'string' ? row.addOn.trim() : '';
  if (!addOn || addOn === '-') {
    if (listing) return null;
    throw new SyncError(409, 'Proyek ini belum memiliki add-on di PMS.');
  }
  const valid = typeof name === 'string' && name.trim() && [...name].length <= 255 && !name.includes('\0') &&
    calendarDate(dateStart) && calendarDate(dateEnd) && (!dateStart || !dateEnd || dateStart <= dateEnd);
  if (listing && !valid) return null;
  requireValue(valid, 422, 'Periksa nama serta tanggal mulai dan selesai proyek di PMS.');
  return { id, name, dateStart, dateEnd, addOn };
}

function createProjectImport(options) {
  const companies = importCompanies(options.settings, options.catalog, options.profiles);
  const clock = options.clock ?? Date.now;
  const plans = new WeakMap();
  const batches = new WeakMap();
  const { native, owned, request } = createNativeSyncClient(options, async (session, company) => {
    requireValue(await options.assertAccess(session, company) === company.companyId, 403, 'Kantor aktif berubah. Buka kembali CRM.');
  });

  async function context(session, clientId) {
    const company = companies.get(session.user.company?.id);
    requireValue(company, 403, 'Impor proyek PMS belum diaktifkan untuk kantor ini.');
    requireValue(company.apps.crm.clientId === clientId, 403, 'Buka impor proyek dari CRM kantor aktif.');
    requireValue(await options.assertAccess(session, company) === company.companyId, 403, 'Kantor aktif berubah. Buka kembali CRM.');
    const rights = owned(company, 'crm', await native(session, company, 'crm', route + '/access', { signed: true }));
    requireValue(rights.canImport === true, 403, 'Akun CRM memerlukan izin untuk mengimpor proyek.');
    const officeRead = rights.isAdmin === true && Boolean(company.apps.pms.connectorSecret);
    const access = officeRead ? 'office' : 'personal';
    requireValue(await options.assertAccess(session, company, access) === company.companyId, 403, 'Akses sumber PMS telah berubah.');
    return { company, officeRead };
  }

  async function readProjects(session, company, officeRead, projectId) {
    if (!officeRead) return native(session, company, 'pms', route + '/projects' + (projectId ? '/' + projectId : ''));
    // Signed office reads bypass the personal SSO client that normally wakes PMS.
    await options.ensureInstance?.(company.companyId, 'pms', true);
    const pms = company.apps.pms;
    return request(pms.apiUrl, '/api/tagtog/admin/crm-projects/read', {
      method: 'POST', secret: pms.connectorSecret, body: {
        companyId: company.companyId, datasetId: pms.datasetId, crmDatasetId: company.apps.crm.datasetId,
        actorId: session.user.id, ...(projectId !== undefined && {projectId})
      }
    });
  }

  async function projects(session, clientId) {
    const {company, officeRead} = await context(session, clientId);
    const rows = await readProjects(session, company, officeRead);
    requireValue(Array.isArray(rows), 502, 'Daftar proyek PMS belum tersedia.');
    const sources = rows.map(row => owned(company, 'pms', row));
    requireValue(new Set(sources.map(row => row.id)).size === sources.length, 502, 'Daftar proyek PMS berisi ID ganda.');
    const projects = sources.map(row => projectFields(row, true)).filter(Boolean);
    // One catalog read per run. Do not choose an arbitrary project from a group of copies.
    const key = p => JSON.stringify([p.name.trim().replace(/\s+/g, ' ').toLowerCase(), p.dateStart, p.dateEnd]);
    const counts = new Map();
    for (const p of projects) counts.set(key(p), (counts.get(key(p)) || 0) + 1);
    const entries = new Map(projects.map(p => [p.id, {project: p, ambiguous: counts.get(key(p)) > 1}]));
    const batchToken = crypto.randomBytes(32).toString('base64url');
    batches.set(session, {company, officeRead, actorId:session.user.id, batchToken, entries, expires:clock() + 30 * 60 * 1000});
    const invalidCount = sources.filter(row => typeof row.addOn === 'string' && row.addOn.trim() && row.addOn.trim() !== '-').length - projects.length;
    return { companyId: company.companyId, projects, invalidCount, batchToken, csrfToken: session.csrfToken };
  }

  async function source(session, company, officeRead, projectId) {
    const row = owned(company, 'pms', await readProjects(session, company, officeRead, projectId));
    requireValue(row.id === projectId, 502, 'Proyek berbeda dari pilihan di CRM.');
    return projectFields(row);
  }

  async function crm(session, company, project, destination, expectedState) {
    const applying = expectedState !== undefined;
    const body = { sourceDatasetId: company.apps.pms.datasetId, sourceProjectId: project.id,
      name: project.name, dateStart: project.dateStart, dateEnd: project.dateEnd, addOn: project.addOn, destination,
      ...(applying && { expectedState }) };
    const result = owned(company, 'crm', await native(session, company, 'crm', route + (applying ? '/apply' : '/preview'),
      { method: 'POST', body, signed: true }));
    requireValue(result.sourceProjectId === project.id && result.destination === destination &&
      ['CREATE', 'UPDATE', 'EXISTING'].includes(result.action) &&
      (applying || result.action !== 'CREATE' ? positive(result.eventId) : result.eventId === null) &&
      (applying || typeof result.expectedState === 'string' && /^[a-f\d]{64}$/.test(result.expectedState)),
      502, 'CRM belum mengonfirmasi proyek, jenis data, atau event tujuan.');
    return result;
  }

  async function preview(session, input) {
    requireValue(exact(input, ['crmClientId', 'projectId', 'destination']) && positive(input.projectId) &&
      ['COMPANY', 'PARTICIPANT'].includes(input.destination), 400, 'Pilih satu proyek PMS dan jenis data CRM.');
    const {company, officeRead} = await context(session, input.crmClientId);
    const project = await source(session, company, officeRead, input.projectId);
    const { destination } = input;
    const { expectedState, eventId, action } = await crm(session, company, project, destination);
    const now = clock(), expires = now + 5 * 60 * 1000;
    const previewToken = crypto.randomBytes(32).toString('base64url');
    const entries = plans.get(session) ?? new Map();
    for (const [token, plan] of entries) if (plan.expires <= now) entries.delete(token);
    if (entries.size >= 16) entries.delete(entries.keys().next().value);
    entries.set(previewToken, { company, officeRead, actorId: session.user.id, project, destination, action, expectedState, eventId, expires });
    plans.set(session, entries);
    return { companyId: company.companyId, project, destination, action, eventId, previewToken, expiresAt: new Date(expires).toISOString() };
  }

  async function apply(session, input) {
    requireValue(exact(input, ['previewToken']) && typeof input.previewToken === 'string' &&
      /^[\w-]{43}$/.test(input.previewToken), 400, 'Gunakan pratinjau impor proyek.');
    const entries = plans.get(session), plan = entries?.get(input.previewToken);
    entries?.delete(input.previewToken);
    const fresh = () => requireValue(plan && plan.expires > clock(), 410, 'Pratinjau berakhir. Periksa kembali proyek PMS.');
    fresh();
    return commit(session, plan, fresh);
  }

  async function commit(session, plan, fresh) {
    const {company, officeRead} = await context(session, plan.company.apps.crm.clientId);
    requireValue(company === plan.company && session.user.id === plan.actorId && officeRead === plan.officeRead,
      403, 'Akses impor berubah. Periksa kembali proyek PMS.');
    const project = await source(session, company, officeRead, plan.project.id);
    requireValue(project.name === plan.project.name && project.dateStart === plan.project.dateStart &&
      project.dateEnd === plan.project.dateEnd && project.addOn === plan.project.addOn,
      409, 'Proyek PMS berubah. Periksa kembali nama, tanggal, dan add-on.');
    fresh();
    const result = await crm(session, company, project, plan.destination, plan.expectedState);
    requireValue((plan.eventId === null || result.eventId === plan.eventId) &&
      (result.action === plan.action || result.action === 'EXISTING'), 502, 'CRM belum mengonfirmasi event yang dipratinjau.');
    return { companyId: company.companyId, projectId: project.id, destination: plan.destination,
      eventId: result.eventId, action: result.action };
  }
  // One independently retryable item per request. IDs select a source, never supply its data.
  // Resolve the event type inside CRM and keep the existing manual preview API for older clients.
  async function sync(session, input) {
    requireValue(exact(input, ['batchToken','projectId']) && typeof input.batchToken === 'string' &&
      positive(input.projectId), 400, 'Permintaan sinkronisasi proyek tidak valid.');
    const batch = batches.get(session);
    const fresh = () => requireValue(batch && batch === batches.get(session) && batch.batchToken === input.batchToken &&
      batch.expires > clock(), 410, 'Daftar proyek sudah berubah atau kedaluwarsa. Jalankan sinkronisasi lagi.');
    fresh();
    const entry = batch.entries.get(input.projectId);
    requireValue(entry, 409, 'Proyek sudah diproses atau tidak ada di daftar sinkronisasi.');
    batch.entries.delete(input.projectId);
    const {project, ambiguous} = entry;
    const {company, officeRead, actorId} = batch;
    const access = await context(session, company.apps.crm.clientId);
    requireValue(company === access.company && session.user.id === actorId && officeRead === access.officeRead,
      403, 'Akses impor berubah. Periksa kembali proyek PMS.');
    const destination = 'AUTO';
    const {eventId, action, expectedState} = await crm(session, company, project, destination);
    if (action === 'EXISTING') return {companyId: company.companyId, projectId: project.id, destination, eventId, action};
    requireValue(action !== 'CREATE' || !ambiguous, 409,
      'Beberapa proyek PMS memiliki nama dan tanggal yang sama. Periksa duplikat di PMS.');
    return commit(session, {company, officeRead, actorId, project, destination, action, expectedState, eventId}, fresh);
  }
  // Revalidate the full set, including dataset/secret uniqueness. Existing
  // companies keep their object identity and any unexpired import previews.
  function addOffice(row) {
    const settings = {companies:[...(options.settings?.companies || []),row]};
    const next = importCompanies(settings,options.catalog,options.profiles);
    companies.set(row.companyId,next.get(row.companyId));
    options.settings = settings;
  }
  return { projects, preview, apply, sync, addOffice };
}

module.exports = { createProjectImport };
