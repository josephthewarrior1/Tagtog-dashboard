'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createCentralPermissions } = require('../central-permissions.cjs');

const companyId = 7;
const otherCompanyId = 8;
const subject = 26;
const session = { user: { id: 10, roles: ['SUPER_ADMIN'] } };
const origin = 'http://127.0.0.1:19171';
const otherOrigin = 'http://127.0.0.1:19172';
const secret = '1a'.repeat(32);
const document = {
  version: 'current-revision',
  fields: [
    { key: 'role', label: 'Role', type: 'select', options: [
      { value: 'USER', label: 'Pengguna' },
      { value: 'LEGACY', label: 'Role lama', currentOnly: true },
      { value: 'ARCHIVED', label: 'Role arsip', currentOnly: true },
    ] },
    { key: 'events', label: 'Akses event', type: 'multi', options: [
      { value: '21', label: 'Event aktif' },
      { value: '29', label: 'Event lama', currentOnly: true },
      { value: '35', label: 'Event arsip', currentOnly: true },
    ] },
    { key: 'systemManaged', label: 'Dikelola sistem', type: 'toggle', readOnly: true },
  ],
  values: { role: 'LEGACY', events: ['21', '29'], systemManaged: true },
};

async function fixture(t, app = 'crm') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-central-permissions-'));
  const keyFile = path.join(directory, 'office-7.key');
  const otherKeyFile = path.join(directory, 'office-8.key');
  t.after(async () => {
    await fs.rm(keyFile, { force: true });
    await fs.rm(otherKeyFile, { force: true });
    await fs.rmdir(directory);
  });
  await fs.writeFile(keyFile, secret + '\n', { mode: 0o600 });
  await fs.writeFile(otherKeyFile, '2b'.repeat(32), { mode: 0o600 });

  const trace = [];
  const state = {
    access: { company: { id: companyId }, apps: [{ code: app.toUpperCase(), effective: true }] },
    native: structuredClone(document),
    nativeError: null,
    afterRead: null,
  };
  const central = createCentralPermissions({
    settings: [
      { companyId, app, origin, keyFile },
      { companyId: otherCompanyId, app, origin: otherOrigin, keyFile: otherKeyFile },
    ],
    catalog: [{ companyId, id: app }, { companyId: otherCompanyId, id: app }],
    getAccess: async (actorSession, target) => {
      trace.push({ type: 'entitlement', actor: actorSession, target });
      return structuredClone(state.access);
    },
    fetch: async (url, request) => {
      const body = request.body ? JSON.parse(request.body) : null;
      trace.push({ type: 'native', url, method: request.method,
        headers: new Headers(request.headers), redirect: request.redirect, body });
      if (state.nativeError?.method === request.method) {
        return Response.json({ error: state.nativeError.code || 'unknown', message: 'private upstream detail ' + secret }, { status: state.nativeError.status });
      }
      if (request.method === 'PUT') {
        state.native = { ...state.native, version: state.native.version + '-saved', values: body.values };
      }
      const output = Response.json(state.native);
      if (request.method === 'GET') await state.afterRead?.();
      return output;
    },
    makeError: (status, message) => Object.assign(new Error(message), { status }),
  });
  return {
    central, state, trace, keyFile,
    read: () => central.handle(session, companyId, subject, app, 'GET'),
    put: (values, version = document.version) => central.handle(session, companyId, subject, app, 'PUT', { version, values }),
    nativeCalls: () => trace.filter(event => event.type === 'native'),
    sequence: () => trace.map(event => event.type === 'native' ? event.method : event.type),
  };
}

test('rejects self and cross-office requests before contacting the native app', async t => {
  const { central, trace, nativeCalls } = await fixture(t);
  await assert.rejects(central.handle(session, companyId, session.user.id, 'crm', 'PUT',
    { version: document.version, values: document.values }), { status: 400 });
  assert.deepEqual(trace, []);

  await assert.rejects(central.handle(session, otherCompanyId, subject, 'crm', 'GET'), { status: 404 });
  await assert.rejects(central.handle(session, otherCompanyId, subject, 'crm', 'PUT',
    { version: document.version, values: document.values }), { status: 404 });
  assert.deepEqual(nativeCalls(), []);
});

test('reports inactive or unconnected apps and declines direct GET and PUT', async t => {
  const { central, state, nativeCalls } = await fixture(t);
  const reason = 'Masa aktif CRM sudah berakhir.';
  state.access.apps = [{ code: 'CRM', effective: false, reason }, { code: 'PMS', effective: true }];
  const { apps } = await central.handle(session, companyId, subject, undefined, 'GET');
  assert.deepEqual(apps.map(({ id, enabled }) => [id, enabled]), [['pms', false], ['crm', false], ['ems', false]]);
  assert.equal(apps.find(app => app.id === 'crm').reason, reason);
  await assert.rejects(central.handle(session, companyId, subject, 'crm', 'GET'), { status: 403 });
  await assert.rejects(central.handle(session, companyId, subject, 'crm', 'PUT',
    { version: document.version, values: document.values }), { status: 403 });
  await assert.rejects(central.handle(session, companyId, subject, 'pms', 'GET'), { status: 403 });
  state.access.accountActive = false;
  state.access.apps = [{ code: 'CRM', effective: true }];
  await assert.rejects(central.handle(session, companyId, subject, 'crm', 'GET'), { status: 403 });
  assert.deepEqual(nativeCalls(), []);
});

test('forwards only private server credential and trusted identities and sanitizes upstream denial', async t => {
  const { read, state, nativeCalls, keyFile } = await fixture(t);
  const result = await read();
  assert.deepEqual(result, document);
  assert.equal(JSON.stringify(result).includes(secret), false);
  const [call] = nativeCalls();
  assert.equal(call.url, origin + '/api/tagtog/management/users/' + subject + '/permissions');
  assert.equal(call.method, 'GET');
  assert.equal(call.redirect, 'error');
  assert.equal(call.headers.get('authorization'), 'Bearer ' + secret);
  assert.equal(call.headers.get('x-tagtog-actor'), String(session.user.id));
  assert.equal(call.headers.get('x-tagtog-company'), String(companyId));

  state.nativeError = { method: 'GET', status: 403 };
  await assert.rejects(read(), error => error.status === 403
    && !error.message.includes(secret) && !error.message.includes('private upstream detail'));
  assert.equal(nativeCalls().length, 2);

  await fs.writeFile(keyFile, 'invalid-fixture-key');
  await assert.rejects(read(), { status: 503 });
  assert.equal(nativeCalls().length, 2, 'A key loading failure must not contact the app');
});

test('rejects malformed app descriptors and unknown write fields', async t => {
  const { nativeCalls, put, read, state } = await fixture(t);
  for (const mutate of [
    record => { record.fields[0].type = 'unsupported'; },
    record => { record.fields[0].key = 'constructor'; },
    record => { record.fields[0].options[1].value = record.fields[0].options[0].value; },
    record => { record.values.unknown = true; },
  ]) {
    state.native = structuredClone(document);
    mutate(state.native);
    await assert.rejects(read(), { status: 502 });
  }
  state.native = structuredClone(document);
  await assert.rejects(put({ ...document.values, unknown: true }), { status: 400 });
  await assert.rejects(put({ role: 'USER', events: ['21'] }), { status: 400 });
  await assert.rejects(put({ ...document.values, events: ['21', '21'] }), { status: 400 });
  await assert.rejects(put({ ...document.values, role: 'MISSING' }), { status: 400 });
  assert.ok(nativeCalls().every(call => call.method === 'GET'));
});

test('preserves immutable and current-only choices without allowing new assignment', async t => {
  const { put, nativeCalls } = await fixture(t);
  await assert.rejects(put({ ...document.values, systemManaged: false }), { status: 400 });
  await assert.rejects(put({ ...document.values, role: 'ARCHIVED' }), { status: 400 });
  await assert.rejects(put({ ...document.values, events: ['21', '35'] }), { status: 400 });
  assert.ok(nativeCalls().every(call => call.method === 'GET'));

  const retained = await put({ ...document.values, events: ['29'] });
  assert.deepEqual(retained.values, { role: 'LEGACY', events: ['29'], systemManaged: true });
  const removed = await put({ ...retained.values, role: 'USER', events: [] }, retained.version);
  assert.deepEqual(removed.values, { role: 'USER', events: [], systemManaged: true });
  await assert.rejects(put({ ...removed.values, role: 'LEGACY' }, removed.version), { status: 400 });
  await assert.rejects(put({ ...removed.values, events: ['29'] }, removed.version), { status: 400 });
  assert.equal(nativeCalls().filter(call => call.method === 'PUT').length, 2);
});

test('strips private metadata at each level of a successful native response', async t => {
  const { read, state } = await fixture(t);
  state.native.transport = { bearer: secret };
  state.native.fields[0].internal = { keyFile: secret };
  state.native.fields[0].options[0].internal = { token: secret };
  state.native.fields[2].hint = null;
  state.native.fields[2].options = [{ label: secret, value: secret }];
  assert.deepEqual(await read(), document);
});

test('does not permit adding or removing immutable options', async t => {
  const { put, state, nativeCalls } = await fixture(t);
  state.native.fields[1].options[0].readOnly = true;
  state.native.fields[1].options.push({ value: '42', label: 'Event terkunci', readOnly: true });
  await assert.rejects(put({ ...document.values, events: ['29'] }), { status: 400 });
  await assert.rejects(put({ ...document.values, events: ['21', '29', '42'] }), { status: 400 });
  assert.deepEqual(nativeCalls().map(call => call.method), ['GET', 'GET']);
  const saved = await put({ ...document.values, role: 'USER', events: ['21'] });
  assert.deepEqual(saved.values, { role: 'USER', events: ['21'], systemManaged: true });
});

test('prevents routing the management credential to another app backend or a reserved origin', () => {
  const keyFile = path.join(os.tmpdir(), 'unopened-crm-permission-key');
  const settings = [{ companyId, app: 'crm', origin, keyFile }];
  const getAccess = async () => null;
  assert.throws(() => createCentralPermissions({ settings, getAccess,
    catalog: [{ companyId, id: 'crm', frontendUrl: origin }],
  }), /overlapping central permissions endpoint/);
  assert.throws(() => createCentralPermissions({ settings, getAccess,
    catalog: [{ companyId, id: 'crm' }, { companyId: otherCompanyId, id: 'crm', baseUrl: origin }],
  }), /overlapping central permissions endpoint/);
  assert.throws(() => createCentralPermissions({ settings, getAccess,
    catalog: [{ companyId, id: 'crm' }], reservedOrigins: [origin],
  }), /overlapping central permissions endpoint/);
});

test('rejects stale revisions before a write and preserves a native write conflict', async t => {
  const { put, nativeCalls, state } = await fixture(t);
  const values = { ...document.values, role: 'USER' };
  await assert.rejects(put(values, 'old-revision'), { status: 409 });
  assert.deepEqual(nativeCalls().map(call => call.method), ['GET']);

  state.nativeError = { method: 'PUT', status: 409 };
  await assert.rejects(put(values), error => error.status === 409 && !error.message.includes(secret));
  assert.deepEqual(nativeCalls().map(call => call.method), ['GET', 'GET', 'PUT']);
});

test('maps the native last-administrator code only for a PMS write conflict', async t => {
  const known = 'PMS_MANAGEMENT_LAST_ADMIN';
  const pms = await fixture(t, 'pms');
  const values = { ...document.values, role: 'USER' };
  pms.state.nativeError = { method: 'PUT', status: 409, code: known };
  await assert.rejects(pms.put(values), {
    status: 422,
    message: 'PMS harus memiliki setidaknya satu administrator aktif.',
  });

  for (const code of ['PMS_MANAGEMENT_STALE', 'PMS_OTHER_CONFLICT']) {
    pms.state.nativeError.code = code;
    await assert.rejects(pms.put(values), error => error.status === 409
      && !error.message.includes(code) && !error.message.includes(secret));
  }

  pms.state.nativeError = { method: 'GET', status: 409, code: known };
  await assert.rejects(pms.read(), { status: 409 });

  const crm = await fixture(t);
  crm.state.nativeError = { method: 'PUT', status: 409, code: known };
  await assert.rejects(crm.put(values), { status: 409 });
});

test('rechecks entitlement after reading the app and immediately before forwarding a valid write', async t => {
  const { put, sequence, nativeCalls } = await fixture(t);
  const values = { ...document.values, role: 'USER' };
  await put(values);
  assert.deepEqual(sequence(), ['entitlement', 'GET', 'entitlement', 'PUT']);
  assert.deepEqual(nativeCalls()[1].body, { version: document.version, values });
});

test('blocks the write if access was revoked or the member moved during the native read', async t => {
  for (const change of ['revoked', 'office-move']) {
    await t.test(change, async subtest => {
      const { put, state, sequence } = await fixture(subtest);
      state.afterRead = () => {
        if (change === 'revoked') state.access.apps[0].effective = false;
        else state.access.company = { id: otherCompanyId };
      };
      await assert.rejects(put({ ...document.values, role: 'USER' }),
        { status: change === 'revoked' ? 403 : 404 });
      assert.deepEqual(sequence(), ['entitlement', 'GET', 'entitlement']);
    });
  }
});

test('portal route gates native permissions by modern issuer, origin and CSRF', async t => {
  const http = require('node:http');
  const { createPortalServer } = require('../server.cjs');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-permission-gates-'));
  const keyFile = path.join(directory, 'crm.key');
  const modernAccountsFile = path.join(directory, 'modern-accounts.json');
  const portalOrigin = 'http://127.0.0.1:19210';
  const modern = 'http://127.0.0.1:19211';
  const legacy = 'http://127.0.0.1:19212';
  const crmFrontend = 'http://127.0.0.1:19213';
  const modernEmail = 'central-operator@example.test';
  const legacyEmail = 'legacy-operator@example.test';
  const nativeCalls = [];
  const office = { id: companyId, name: 'Fixture company', status: 'ACTIVE' };
  const envelope = value => Response.json({ data: value });
  let server;

  t.after(async () => {
    if (server?.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await fs.rm(keyFile, { force: true });
    await fs.rm(modernAccountsFile, { force: true });
    await fs.rmdir(directory);
  });
  await fs.writeFile(keyFile, secret, { mode: 0o600 });
  await fs.writeFile(modernAccountsFile, JSON.stringify([modernEmail]), { mode: 0o600 });

  async function mock(address, request) {
    const url = new URL(address);
    if (url.origin === origin) {
      assert.equal(url.pathname, '/api/tagtog/management/users/' + subject + '/permissions');
      const headers = new Headers(request.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + secret);
      assert.equal(headers.get('x-tagtog-company'), String(companyId));
      assert.equal(headers.get('x-tagtog-actor'), String(session.user.id));
      nativeCalls.push(request.method);
      return Response.json(document);
    }
    assert.ok([modern, legacy].includes(url.origin));
    const email = url.origin === modern ? modernEmail : legacyEmail;
    if (url.pathname === '/api/auth/login') {
      assert.equal(JSON.parse(request.body).email, email);
      return envelope({ accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresIn: 900 });
    }
    if (url.pathname === '/api/me') {
      return envelope({ id: session.user.id, email, status: 'ACTIVE', company: null, platformAdmin: true, roles: ['SUPER_ADMIN'] });
    }
    if (['/api/me/permissions', '/api/me/systems', '/api/me/applications'].includes(url.pathname)) return envelope([]);
    assert.equal(url.origin, modern, 'Legacy IAM must not receive company entitlement requests');
    if (url.pathname === '/api/users/' + subject) {
      return envelope({ id: subject, company: office, status: 'ACTIVE', roles: [{ code: 'TAGTOG_APP_CRM' }] });
    }
    if (url.pathname === '/api/users') return envelope([
      {id:subject,fullName:'Staf Uji',email:'staf@example.test',company:office,status:'ACTIVE',roles:[{code:'TAGTOG_APP_CRM'}]},
      {id:subject+1,fullName:'Kantor lain',company:{id:otherCompanyId},status:'ACTIVE',roles:[{code:'TAGTOG_APP_CRM'}]},
    ]);
    if (url.pathname === '/api/companies/' + companyId) return envelope(office);
    if (url.pathname === '/api/roles') return envelope([{ id: 9, code: 'TAGTOG_APP_CRM', status: 'ACTIVE' }]);
    if (url.pathname === '/api/roles/9/systems') return envelope([{ code: 'CRM', hasAccess: true, status: 'ENABLED' }]);
    if (url.pathname === '/api/companies/' + companyId + '/package') return envelope({ active: true, applications: ['CRM'] });
    throw new Error('Unexpected fixture path ' + url.pathname);
  }

  server = createPortalServer({
    portalOrigin, iamBaseUrl: modern, legacyIamBaseUrl: legacy, modernIamAccountsFile: modernAccountsFile, companyId, pmsEnabled: false,
    crmEnabled: true, crmBaseUrl: origin, crmFrontendUrl: crmFrontend,
    crmCallbackUri: crmFrontend + '/api/tagtog/callback', crmSsoClientId: 'crm-gates-fixture',
    centralPermissions: [{ companyId, app: 'crm', origin, keyFile }], fetch: mock,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  function request(route, { method = 'GET', cookie, csrf, originHeader, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: route, method,
        headers: {
          Host: new URL(portalOrigin).host, ...(cookie && { Cookie: cookie }),
          ...(csrf && { 'X-CSRF-Token': csrf }), ...(originHeader && { Origin: originHeader }),
          ...(body && { 'Content-Type': 'application/json' }),
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  async function login(email) {
    const signedIn = await request('/api/auth/login', {
      method: 'POST', originHeader: portalOrigin, body: { email, password: 'fixture-only-password' },
    });
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers['set-cookie'][0].split(';')[0];
    const active = await request('/api/session', { cookie });
    assert.equal(active.status, 200);
    return { cookie, csrf: active.body.csrfToken, centralPermissions: active.body.centralPermissions };
  }

  const actor = await login(modernEmail);
  const legacyActor = await login(legacyEmail);
  assert.equal(actor.centralPermissions, true);
  assert.equal(legacyActor.centralPermissions, false);
  const endpoint = '/api/admin/companies/' + companyId + '/users/' + subject + '/permissions/crm';
  const update = { method: 'PUT', cookie: actor.cookie, csrf: actor.csrf,
    originHeader: portalOrigin, body: { version: document.version, values: document.values } };

  assert.equal((await request(endpoint, { ...update, originHeader: undefined })).status, 403);
  assert.equal((await request(endpoint, { ...update, originHeader: 'http://untrusted.example.test' })).status, 403);
  assert.equal((await request(endpoint, { ...update, csrf: undefined })).status, 403);
  assert.equal((await request(endpoint, { ...update, csrf: 'r'.repeat(43) })).status, 403);
  assert.equal((await request(endpoint, { cookie: legacyActor.cookie })).status, 403);
  assert.equal((await request(endpoint, { ...update, cookie: legacyActor.cookie, csrf: legacyActor.csrf })).status, 403);
  assert.deepEqual(nativeCalls, []);

  assert.equal((await request(endpoint, update)).status, 200);
  assert.deepEqual(nativeCalls, ['GET', 'PUT']);

  const roster = '/api/admin/companies/' + companyId + '/users/directory/crm';
  assert.equal((await request(roster)).status, 401);
  assert.equal((await request(roster, { cookie: legacyActor.cookie })).status, 403);
  assert.equal((await request(roster + '?companyId=' + otherCompanyId, { cookie: actor.cookie })).status, 400);
  assert.equal((await request('/api/admin/companies/' + otherCompanyId + '/users/directory/crm', { cookie: actor.cookie })).status, 404);
  assert.deepEqual(nativeCalls, ['GET', 'PUT']);
  const row = await request(roster,{ cookie: actor.cookie });
  assert.equal(row.status,200);
  assert.equal(row.body.total,1);
  assert.equal(row.body.items[0].id,subject);
  assert.equal(row.body.items[0].linked,true);
  assert.deepEqual(nativeCalls, ['GET', 'PUT', 'GET']);
});
