'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPortalServer, loadConfig } = require('../server.cjs');

const portalOrigin = 'http://127.0.0.1:4180';
const modern = 'http://127.0.0.1:8181';
const legacy = 'http://127.0.0.1:8199';
const pms = 'http://127.0.0.1:8184';
const pmsBackend = 'http://127.0.0.1:8182';
const member = 'member@example.test';
const administrator = 'admin@example.test';
const existing = 'legacy@example.test';
const onboarding = 'new-member@example.test';
const lookupRoute = '/api/internal/login-routing/lookup';
const loginRoute = '/api/auth/login';
const lookupKeys = { [modern]: 'a1'.repeat(32), [legacy]: 'b2'.repeat(32) };
const company = { id: 1, name: 'Office A', status: 'ACTIVE' };
const application = {
  id: 'pms', clientId: 'pms-local', frontendUrl: pms,
  redirectUri: pms + '/api/tagtog/callback', companyId: company.id
};
const authorizePath = '/sso/authorize?' + new URLSearchParams({
  client_id: application.clientId,
  redirect_uri: application.redirectUri,
  code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256',
  state: 'b'.repeat(43)
});

async function fixture(t, pmsStaffOnboarding = false, packageAccessPolicy = false, { autoLogin = false, tagtogIamOnly = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-iam-routing-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accountsFile = path.join(directory, 'modern-accounts.json');
  await fs.writeFile(accountsFile, JSON.stringify([member, administrator, onboarding]), { mode: 0o600 });
  const rosterFile = path.join(directory, 'pms-staff-roster.json');
  await fs.writeFile(rosterFile, JSON.stringify([member]), { mode: 0o600 });
  const lookupConfiguration = {};
  if (autoLogin) {
    lookupConfiguration.modernLoginLookupKeyFile = path.join(directory, 'modern-lookup.key');
    lookupConfiguration.legacyLoginLookupKeyFile = path.join(directory, 'legacy-lookup.key');
    await Promise.all([
      fs.writeFile(lookupConfiguration.modernLoginLookupKeyFile, lookupKeys[modern], { mode: 0o600 }),
      fs.writeFile(lookupConfiguration.legacyLoginLookupKeyFile, lookupKeys[legacy], { mode: 0o600 }),
    ]);
  }

  const calls = [];
  const state = { grant: true, forceRefresh: false, alternateSubject: false, modernOffline: false };
  const lookupOverrides = new Map();
  const inactiveLegacy = new Set();
  const staff = new Map();
  const pmsProfiles = new Map();
  const providers = {
    [modern]: { accounts: new Set([administrator, member]), tokens: new Map(), refreshes: new Map() },
    [legacy]: { accounts: new Set([existing]), tokens: new Map(), refreshes: new Map() }
  };
  let sequence = 0;
  function issue(provider, email) {
    const accessToken = 'private-access-' + ++sequence;
    const refreshToken = 'private-refresh-' + sequence;
    provider.tokens.set(accessToken, email);
    provider.refreshes.set(refreshToken, email);
    return { accessToken, refreshToken, expiresIn: 3600 };
  }
  const data = value => Response.json({ data: value });
  const rejected = () => Response.json({}, { status: 401 });
  async function mock(address, request) {
    const { origin, pathname } = new URL(address);
    const body = request.body && JSON.parse(request.body);
    const token = request.headers.Authorization?.slice('Bearer '.length);
    calls.push({ origin, route: pathname, method: request.method });
    if (origin === pmsBackend && pmsStaffOnboarding) {
      const subject = Number(pathname.match(/^\/api\/tagtog\/admin\/links\/([1-9]\d*)\/provision$/)?.[1]);
      assert.equal(request.method, 'POST');
      assert.equal(body, undefined);
      assert.equal(providers[modern].tokens.get(token), administrator);
      assert.equal(staff.get(subject)?.company.id, company.id);
      if (state.nativeConflict) return Response.json({ code: 'PMS_EXISTING_PROFILE_NEEDS_LINK' }, { status: 409 });
      if (state.nativeUnavailable) throw new Error('Fixture PMS unavailable');
      if (!pmsProfiles.has(subject)) pmsProfiles.set(subject, {
        subject: String(subject), pmsUserId: subject + 100, active: true, approved: true,
        roles: ['USER'], employmentType: 'INTERNAL'
      });
      return data(pmsProfiles.get(subject));
    }
    const provider = providers[origin];
    assert.ok(provider, 'Portal addressed an unexpected service');
    if (state.modernOffline && origin===modern) throw new Error('Modern IAM offline');
    if (pathname === lookupRoute) {
      assert.equal(autoLogin, true);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer ' + lookupKeys[origin]);
      assert.deepEqual(body, { email: body.email.trim().toLowerCase() });
      if (lookupOverrides.has(origin)) return lookupOverrides.get(origin)(body.email);
      const employee = origin === modern && [...staff.values()].find(account => account.email === body.email);
      const registered = employee?.portalLoginRegistered === true;
      return data({
        exists: !!employee || provider.accounts.has(body.email) || (origin === legacy && inactiveLegacy.has(body.email)),
        registered,
        ...(registered && { subject: employee.id }),
      });
    }
    if (pathname === loginRoute) {
      assert.equal(request.redirect, 'error');
      const email = body.email.toLowerCase();
      const employee = origin === modern && [...staff.values()].find(account => account.email === email);
      return (employee && employee.password === body.password) || (provider.accounts.has(email) && body.password==='test-valid-password')
        ? data(issue(provider, email)) : rejected();
    }
    if (pathname==='/api/auth/refresh') {
      assert.ok(provider.refreshes.has(body.refreshToken), 'Refresh token reached the wrong IAM');
      const email = provider.refreshes.get(body.refreshToken);
      provider.refreshes.delete(body.refreshToken);
      return data(issue(provider, email));
    }
    if (pathname==='/api/auth/logout') {
      assert.ok(provider.refreshes.has(body.refreshToken), 'Logout token reached the wrong IAM');
      provider.refreshes.delete(body.refreshToken);
      return new Response(null, { status: 204 });
    }
    assert.ok(provider.tokens.has(token), 'Access token reached the wrong IAM');
    const email = provider.tokens.get(token);
    const employee = origin === modern && [...staff.values()].find(account => account.email === email);
    const staffView = ({ password, roleIds, ...account }) => ({ ...account, roles: roleIds.map(id => ({ code: id === 8 ? 'TAGTOG_APP_PMS' : 'PMS_LOCAL_ROLE' })) });
    if (pathname==='/api/me') {
      if (state.forceRefresh && origin===legacy) {
        state.forceRefresh = false;
        return rejected();
      }
      if (employee) return data(staffView(state.alternateSubject ? { ...employee, id: 911 } : employee));
      const admin = email===administrator || origin===legacy;
      const legacyTwin = origin===legacy && [...staff.values()].find(account => account.email===email);
      return data({
        id: state.alternateSubject ? 911 : legacyTwin ? legacyTwin.id : email===administrator ? 10 : 9,
        email, status: 'ACTIVE', company: email===administrator ? null : company,
        platformAdmin: admin, roles: admin ? ['SUPER_ADMIN'] : ['USER']
      });
    }
    if (pathname==='/api/me/systems') return data(origin===legacy ? [{ code: 'EVENT_ADMIN' }] : [{ code: 'PMS' }]);
    if (pathname==='/api/me/permissions') return data([]);
    if (pathname==='/api/users' && request.method==='GET') return data([...staff.values()].map(staffView));
    if (pathname==='/api/users' && request.method==='POST') {
      if (!pmsStaffOnboarding && !autoLogin) {
        provider.accounts.add(body.email);
        return data({ email: body.email });
      }
      assert.deepEqual(body.roleIds, []);
      if (provider.accounts.has(body.email) || [...staff.values()].some(account => account.email === body.email)) {
        return Response.json({}, { status: 409 });
      }
      const { registerPortalLogin, ...newAccount } = body;
      const account = {
        ...newAccount, id: 20 + staff.size, company, status: 'ACTIVE', platformAdmin: false,
        ...(registerPortalLogin === true && { portalLoginRegistered: !state.unconfirmedRegistration }),
        ...(body.packageAccess && {packageAccess:{...body.packageAccess,version:1}})
      };
      staff.set(account.id, account);
      return data(staffView(account));
    }
    assert.equal(origin, modern, 'Legacy IAM received an application request');
    const passwordRoute=pathname.match(/^\/api\/users\/([1-9]\d*)\/password$/);
    if (passwordRoute) {
      const account=staff.get(Number(passwordRoute[1]));
      assert.ok(account);
      assert.equal(request.method,'POST');
      assert.equal(email,administrator);
      assert.equal(body.currentPassword,'test-valid-password');
      account.password=body.newPassword;
      return new Response(null,{status:204});
    }
    if (pathname==='/api/users/9') return data({ id: 9, roles: [], company, status: 'ACTIVE' });
    const memberRoute = pathname.match(/^\/api\/users\/([1-9]\d*)(\/roles)?$/);
    if (memberRoute && staff.has(Number(memberRoute[1]))) {
      const account = staff.get(Number(memberRoute[1]));
      if (memberRoute[2] && request.method === 'PUT') {
        assert.ok(pmsProfiles.has(account.id), 'PMS entitlement must follow the native profile link');
        if (state.grantUnavailable) throw new Error('Fixture role update unavailable');
        account.roleIds = body.roleIds;
      }
      return data(staffView(account));
    }
    if (pathname==='/api/roles') return data([
      { id: 8, code: 'TAGTOG_APP_PMS', status: 'ACTIVE' },
      ...(pmsStaffOnboarding ? [{ id: 23, code: 'PMS_LOCAL_ROLE', status: 'ACTIVE' }] : [])
    ]);
    if (pathname==='/api/roles/8/systems') return data([{ code: 'PMS', hasAccess: true, status: 'ENABLED' }]);
    if (pathname==='/api/roles/23/systems') return data([]);
    if (pathname==='/api/companies/1') return data(company);
    if (/^\/api\/companies\/[12]\/package$/.test(pathname)) return data({ active: !state.planInactive, applications: ['PMS'] });
    if (pathname==='/api/me/applications') {
      const policy=employee?.packageAccess;
      const employeePms=policy ? policy.mode==='FOLLOW_PACKAGE'||policy.applications.includes('PMS') : employee?.roleIds.includes(8);
      return data(state.grant && (email===member || employeePms) ? [application] : []);
    }
    if (pathname==='/api/sso/authorize') return data({ code: 'one-time-code' });
    if (pathname==='/api/sso/logout') return new Response(null, { status: 204 });
    throw new Error('Unexpected request: ' + pathname);
  }
  const config = {
    portalOrigin, iamBaseUrl: modern, legacyIamBaseUrl: legacy, modernIamAccountsFile: accountsFile, companyId: 1,
    tagtogIamOnly,
    packageAccessPolicy,
    ...lookupConfiguration,
    ...(pmsStaffOnboarding && { accountActivationRosterFile: rosterFile, pmsStaffOnboarding })
  };
  const server = createPortalServer({ ...config, fetch: mock });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (route, { method = 'GET', cookie, csrf, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: route, method,
        headers: {
          Host: new URL(portalOrigin).host,
          ...(cookie && { Cookie: cookie }),
          ...(csrf && { 'X-CSRF-Token': csrf }),
          ...(method!=='GET' && { Origin: portalOrigin }),
          ...(body && { 'Content-Type': 'application/json' })
        }
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers,
          json: () => JSON.parse(Buffer.concat(chunks).toString('utf8'))
        }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  const attempt = (email, password = 'test-valid-password', workspace) =>
    request('/api/auth/login', { method: 'POST', body: { email, password, workspace } });
  async function login(email, password, workspace) {
    const response = await attempt(email, password, workspace);
    assert.equal(response.status, 200);
    const cookie = response.headers['set-cookie'][0].split(';')[0];
    const session = await request('/api/session', { cookie });
    assert.equal(session.status, 200);
    assert.doesNotMatch(JSON.stringify(session.json()), /private-access|private-refresh/);
    return { cookie, session: session.json() };
  }
  const logout = auth => request('/api/auth/logout', {
    method: 'POST', cookie: auth.cookie, csrf: auth.session.csrfToken
  });
  return { accountsFile, rosterFile, calls, config, directory, state, staff, pmsProfiles, lookupOverrides, inactiveLegacy, request, attempt, login, logout };
}

test('PMS member uses the same portal origin, the live IAM grant and the exact callback', async t => {
  const f = await fixture(t);
  const auth = await f.login('  MEMBER@example.test  ');
  assert.deepEqual(auth.session.apps.map(app => app.id), ['pms']);
  assert.equal(auth.session.apps[0].launchUrl, portalOrigin + '/launch/pms');
  assert.equal(auth.session.user.company.id, company.id);
  assert.equal(auth.session.isAdmin, false);
  assert.equal(auth.session.accountApplicationSettings, false);
  assert.equal((await f.request('/api/admin/users/9/applications', auth)).status, 403);
  const launch = await f.request('/launch/pms', auth);
  assert.equal(launch.status, 303);
  assert.equal(launch.headers.location, pms + '/api/tagtog/start');
  const authorize = await f.request(authorizePath, auth);
  assert.equal(authorize.status, 303);
  assert.equal(authorize.headers.location, application.redirectUri + '?code=one-time-code&state=' + 'b'.repeat(43));
  f.state.grant = false;
  assert.equal((await f.request('/launch/pms', auth)).status, 403);
  assert.equal((await f.request(authorizePath, auth)).status, 403);
  assert.ok(f.calls.every(call => call.origin===modern));
});

test('migrated portal signs in PMS staff on the main form without contacting the old IAM', async t => {
  const f = await fixture(t, true, true, { tagtogIamOnly: true, autoLogin: true });
  await fs.writeFile(f.accountsFile, JSON.stringify([administrator]));
  const auth = await f.login(member);
  assert.deepEqual(auth.session.apps.map(app => app.id), ['pms']);
  assert.equal((await f.request('/launch/pms', auth)).status, 303);
  assert.equal((await f.request(authorizePath, auth)).status, 303);
  assert.equal((await f.logout(auth)).status, 200);
  assert.equal((await f.attempt(existing)).status, 401);
  assert.equal((await f.attempt(member, 'invalid')).status, 401);
  f.state.modernOffline = true;
  assert.equal((await f.attempt(member)).status, 503);
  assert.ok(f.calls.every(call => call.origin === modern && call.route !== lookupRoute));
});

test('legacy remains portal-only, preserves its directory and cannot enter app or admin routes', async t => {
  const f = await fixture(t);
  const auth = await f.login(existing);
  assert.equal(auth.session.user.company, null);
  assert.equal(auth.session.isAdmin, false);
  assert.equal(auth.session.hasWorkspaceApplications, false);
  assert.equal(auth.session.canChangePassword, false);
  assert.equal((await f.request('/api/me/password', { method: 'POST', cookie: auth.cookie, csrf: auth.session.csrfToken,
    body: { currentPassword: 'fixture-old-password', newPassword: 'fixture-new-password' }
  })).status, 403);
  assert.ok(!f.calls.some(call => call.route==='/api/me/password'));
  assert.deepEqual(auth.session.apps, []);
  assert.deepEqual(auth.session.systems, [{ code: 'EVENT_ADMIN' }]);
  assert.deepEqual(auth.session.dataSync, { enabled: false, available: false });
  for (const path of ['/admin', '/admin/ai-quota']) {
    const page = await f.request(path, auth);
    assert.equal(page.status, 303);
    assert.equal(page.headers.location, '/');
  }
  for (const route of ['/launch/pms', '/api/admin/users', '/api/data-sync/projects', authorizePath]) {
    assert.equal((await f.request(route, auth)).status, 403);
  }
  f.state.forceRefresh = true;
  assert.equal((await f.request('/api/session', auth)).status, 200);
  assert.equal(f.calls.filter(call => call.route==='/api/auth/refresh').length, 1);
  assert.equal((await f.logout(auth)).status, 200);
  assert.ok(f.calls.every(call => call.origin===legacy));
  assert.ok(!f.calls.some(call => call.route.startsWith('/api/sso/')));
});

test('failed passwords and issuer outages never send credentials to the other IAM', async t => {
  const f = await fixture(t);
  assert.equal((await f.attempt(member, 'invalid')).status, 401);
  assert.equal((await f.attempt(existing, 'invalid')).status, 401);
  f.state.modernOffline = true;
  assert.equal((await f.attempt(member)).status, 503);
  assert.deepEqual(f.calls.map(call => [call.origin, call.route]), [
    [modern, '/api/auth/login'], [legacy, '/api/auth/login'], [modern, '/api/auth/login']
  ]);
});

test('same numeric user IDs remain separate and a changed IAM subject loses the session', async t => {
  const f = await fixture(t);
  const native = await f.login(member);
  const nativeAgain = await f.login(member);
  const prior = await f.login(existing);
  assert.equal(native.session.user.id, prior.session.user.id);
  assert.equal((await f.logout(prior)).status, 200);
  assert.equal((await f.request('/api/session', native)).status, 200);
  const priorAgain = await f.login(existing);
  assert.equal((await f.logout(native)).status, 200);
  assert.equal((await f.request('/api/session', nativeAgain)).status, 401);
  assert.equal((await f.request('/api/session', priorAgain)).status, 200);
  assert.ok(f.calls.some(call => call.origin===modern && call.route==='/api/sso/logout'));
  f.state.alternateSubject = true;
  assert.equal((await f.request('/api/session', priorAgain)).status, 403);
  f.state.alternateSubject = false;
  assert.equal((await f.request('/api/session', priorAgain)).status, 401);
});

test('modern global admin manages only pre-routed accounts', async t => {
  const f = await fixture(t);
  const auth = await f.login(administrator);
  assert.equal(auth.session.isAdmin, true);
  assert.equal(auth.session.accountApplicationSettings, true);
  assert.equal(auth.session.user.company, null);
  assert.deepEqual(auth.session.apps, []);
  assert.equal((await f.request('/api/admin/users', auth)).status, 200);
  const accountAccess = await f.request('/api/admin/users/9/applications', auth);
  assert.equal(accountAccess.status, 200);
  assert.equal(accountAccess.json().apps.find(app => app.code==='PMS').canGrant, true);
  assert.equal(accountAccess.json().apps.find(app => app.code==='EMS').canGrant, false);
  const create = email => f.request('/api/admin/users', {
    method: 'POST', cookie: auth.cookie, csrf: auth.session.csrfToken, body: { email }
  });
  assert.equal((await create(existing)).status, 409);
  assert.equal((await create(onboarding)).status, 200);
  const createdUser = await f.login(onboarding);
  assert.equal(createdUser.session.user.email, onboarding);
  assert.equal(createdUser.session.signInWorkspace, undefined);
  assert.equal(f.calls.filter(call => call.route==='/api/users' && call.method==='POST').length, 1);
  assert.ok(f.calls.every(call => call.origin===modern));
});

test('package-managed staff reuse PMS provisioning while legacy login routing stays untouched', async t => {
  const f=await fixture(t,true,true);
  const admin=await f.login(administrator);
  const form={fullName:'Package Employee',email:onboarding,password:'fixture-password',companyId:company.id,roleIds:[]};
  const create=body=>f.request('/api/admin/users',{method:'POST',cookie:admin.cookie,csrf:admin.session.csrfToken,body});
  assert.equal((await create({...form,email:existing})).status,409);
  const result=await create(form);
  assert.equal(result.status,200);
  const {id,packageAccess}=result.json();
  assert.deepEqual(packageAccess,{mode:'FOLLOW_PACKAGE',applications:[],version:1});
  assert.deepEqual(f.staff.get(id).roleIds,[]);
  assert.deepEqual(f.pmsProfiles.get(id).roles,['USER']);
  assert.equal(f.pmsProfiles.get(id).employmentType,'INTERNAL');
  const employee=await f.login(form.email,form.password);
  assert.deepEqual(employee.session.apps.map(app=>app.id),['pms']);
  assert.equal((await f.request(authorizePath,employee)).status,303);
  assert.deepEqual(JSON.parse(await fs.readFile(f.accountsFile,'utf8')),[member,administrator,onboarding]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.rosterFile,'utf8')),[member]);
});

function routingCalls(calls) {
  return calls.filter(call => call.route === lookupRoute || call.route === loginRoute)
    .map(call => [call.origin, call.route]);
}

function createStaff(f, admin, email, password = 'fixture-staff-password') {
  return f.request('/api/admin/users', {
    method: 'POST', cookie: admin.cookie, csrf: admin.session.csrfToken,
    body: { fullName: 'Package Staff', email, password, companyId: company.id, roleIds: [] },
  });
}

test('fresh package staff sign in normally through the IAM that registered them, with no roster change', async t => {
  const f = await fixture(t, true, true, { autoLogin: true });
  const admin = await f.login(administrator);
  const oldMember = await f.login(member);
  assert.deepEqual(oldMember.session.user.roles, ['USER']);
  assert.deepEqual(routingCalls(f.calls), [[modern, loginRoute], [modern, loginRoute]]);

  const email = 'automatic-staff@example.test';
  const password = 'fixture-staff-password';
  const beforeCreate = f.calls.length;
  const created = await createStaff(f, admin, email, password);
  assert.equal(created.status, 200);
  const { id } = created.json();
  assert.equal(f.staff.get(id).portalLoginRegistered, true);
  assert.deepEqual(f.staff.get(id).roleIds, []);
  assert.deepEqual(f.staff.get(id).packageAccess, { mode: 'FOLLOW_PACKAGE', applications: [], version: 1 });
  assert.equal(f.pmsProfiles.get(id).employmentType, 'INTERNAL');
  const enrollmentLookups = f.calls.slice(beforeCreate).filter(call => call.route === lookupRoute);
  assert.deepEqual(enrollmentLookups.map(call => call.origin).sort(), [modern, legacy].sort());

  const beforeLogin = f.calls.length;
  const employee = await f.login('  AUTOMATIC-STAFF@example.test  ', password);
  assert.equal(employee.session.user.id, id);
  assert.equal(employee.session.user.company.id, company.id);
  assert.equal(employee.session.signInWorkspace, undefined);
  assert.deepEqual(employee.session.apps.map(app => app.id), ['pms']);
  assert.equal((await f.request('/launch/pms', employee)).status, 303);
  assert.equal((await f.request(authorizePath, employee)).status, 303);
  assert.deepEqual(routingCalls(f.calls.slice(beforeLogin)), [[legacy, lookupRoute], [modern, lookupRoute], [modern, loginRoute]]);

  const beforeWrongPassword = f.calls.length;
  assert.equal((await f.attempt(email, 'wrong-fixture-password')).status, 401);
  assert.equal((await f.attempt(existing, 'wrong-fixture-password')).status, 401);
  assert.deepEqual(routingCalls(f.calls.slice(beforeWrongPassword)), [
    [legacy, lookupRoute], [modern, lookupRoute], [modern, loginRoute],
    [legacy, lookupRoute], [legacy, loginRoute],
  ]);
  const oldLegacy = await f.login(existing);
  assert.equal(oldLegacy.session.hasWorkspaceApplications, false);
  assert.equal(oldLegacy.session.canChangePassword, false);
  assert.deepEqual(oldLegacy.session.apps, []);
  assert.ok(f.calls.filter(call => call.origin === legacy && call.method !== 'GET')
    .every(call => call.route === lookupRoute || call.route === loginRoute));
  assert.deepEqual(JSON.parse(await fs.readFile(f.accountsFile, 'utf8')), [member, administrator, onboarding]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.rosterFile, 'utf8')), [member]);
});

test('ordinary enrollment rejects either issuer collision, even inactive and unregistered records', async t => {
  const f = await fixture(t, false, true, { autoLogin: true });
  const admin = await f.login(administrator);
  const inactive = 'former-legacy-staff@example.test';
  const unregistered = 'unregistered-modern@example.test';
  f.inactiveLegacy.add(inactive);
  f.staff.set(40, { id: 40, email: unregistered, password: 'unregistered-password', company, status: 'ACTIVE', roleIds: [23] });

  for (const email of [existing, inactive, unregistered, member]) {
    assert.equal((await createStaff(f, admin, email)).status, 409, email);
  }
  assert.equal(f.staff.size, 1);
  assert.deepEqual(f.staff.get(40).roleIds, [23]);
  assert.ok(!f.calls.some(call => call.route === '/api/users' && call.method === 'POST'));

  const before = f.calls.length;
  assert.equal((await f.attempt(unregistered, 'unregistered-password')).status, 401);
  assert.equal((await f.attempt('unknown@example.test')).status, 401);
  assert.deepEqual(routingCalls(f.calls.slice(before)), [
    [legacy, lookupRoute], [modern, lookupRoute], [legacy, lookupRoute], [modern, lookupRoute],
  ]);
});

test('configured issuer precedence protects existing accounts even if a second IAM has the email', async t => {
  const f = await fixture(t, false, true, { autoLogin: true });
  const modernTwinPassword = 'modern-twin-password';
  f.staff.set(40, {
    id: 40, email: existing, password: modernTwinPassword, company, status: 'ACTIVE',
    roleIds: [23], portalLoginRegistered: true,
  });
  f.lookupOverrides.set(legacy, email => Response.json({ data: {
    exists: [member, existing].includes(email), registered: false,
  } }));
  const modernMember = await f.login(member);
  assert.deepEqual(modernMember.session.user.roles, ['USER']);
  assert.equal((await f.attempt(existing, modernTwinPassword)).status, 401);
  const legacyMember = await f.login(existing);
  assert.equal(legacyMember.session.canChangePassword, false);
  assert.deepEqual(routingCalls(f.calls), [
    [modern, loginRoute], [legacy, lookupRoute], [legacy, loginRoute], [legacy, lookupRoute], [legacy, loginRoute],
  ]);
  assert.deepEqual(f.staff.get(40).roleIds, [23]);
});

test('failed or malformed issuer lookups never forward credentials or allow enrollment', async t => {
  const f = await fixture(t, false, true, { autoLogin: true });
  const admin = await f.login(administrator);
  const outage = () => { throw new Error('Fixture issuer lookup unavailable'); };
  f.lookupOverrides.set(legacy, outage);
  const beforeLegacyFailure = f.calls.length;
  assert.equal((await f.attempt('legacy-offline@example.test')).status, 503);
  assert.deepEqual(routingCalls(f.calls.slice(beforeLegacyFailure)), [[legacy, lookupRoute]]);
  assert.equal((await createStaff(f, admin, 'failed-enrollment@example.test')).status, 503);
  assert.ok(!f.calls.some(call => call.route === '/api/users' && call.method === 'POST'));

  f.lookupOverrides.delete(legacy);
  f.lookupOverrides.set(modern, outage);
  const beforeModernFailure = f.calls.length;
  assert.equal((await f.attempt('modern-offline@example.test')).status, 503);
  f.lookupOverrides.set(modern, () => Response.json({ data: { exists: false, registered: true, subject: 40 } }));
  assert.equal((await f.attempt('malformed-lookup@example.test')).status, 503);
  assert.deepEqual(routingCalls(f.calls.slice(beforeModernFailure)), [
    [legacy, lookupRoute], [modern, lookupRoute], [legacy, lookupRoute], [modern, lookupRoute],
  ]);
  assert.equal(f.staff.size, 0);
});

test('new enrollment requires confirmed registration and the exact authenticated subject', async t => {
  const f = await fixture(t, false, true, { autoLogin: true });
  const admin = await f.login(administrator);
  f.state.unconfirmedRegistration = true;
  const unconfirmed = 'unconfirmed-staff@example.test';
  const response = await createStaff(f, admin, unconfirmed);
  assert.equal(response.status, 502);
  assert.equal((await f.attempt(unconfirmed, 'fixture-staff-password')).status, 401);

  f.state.unconfirmedRegistration = false;
  const mismatch = 'subject-mismatch@example.test';
  assert.equal((await createStaff(f, admin, mismatch)).status, 200);
  f.state.alternateSubject = true;
  const before = f.calls.length;
  const login = await f.attempt(mismatch, 'fixture-staff-password');
  assert.equal(login.status, 403);
  assert.equal(login.headers['set-cookie'], undefined);
  assert.deepEqual(routingCalls(f.calls.slice(before)), [[legacy, lookupRoute], [modern, lookupRoute], [modern, loginRoute]]);
});

test('the existing explicit PMS login remains separate from ordinary login for the same email', async t => {
  const f = await fixture(t, true, true, { autoLogin: true });
  const admin = await f.login(administrator);
  const password = 'fixture-pms-special-password';
  const created = await f.request('/api/admin/pms/onboarding', {
    method: 'POST', cookie: admin.cookie, csrf: admin.session.csrfToken,
    body: { fullName: 'Existing PMS Login', email: existing, password, companyId: company.id },
  });
  assert.equal(created.status, 201);
  const before = f.calls.length;
  const pmsUser = await f.login(existing, password, 'pms');
  assert.equal(pmsUser.session.signInWorkspace, 'pms');
  assert.equal(pmsUser.session.canChangePassword, true);
  assert.deepEqual(pmsUser.session.apps.map(app => app.id), ['pms']);
  assert.deepEqual(routingCalls(f.calls.slice(before)), [[modern, loginRoute]]);
  const beforeLegacy = f.calls.length;
  const legacyUser = await f.login(existing);
  assert.equal(legacyUser.session.signInWorkspace, undefined);
  assert.equal(legacyUser.session.canChangePassword, false);
  assert.deepEqual(routingCalls(f.calls.slice(beforeLegacy)), [[legacy, lookupRoute], [legacy, loginRoute]]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.accountsFile, 'utf8')), [member, administrator, onboarding]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.rosterFile, 'utf8')), [member]);
});

test('bad or missing routing input blocks sign-in without reaching either IAM', async t => {
  const f = await fixture(t);
  const configFile = path.join(f.directory, 'portal-config.json');
  await fs.writeFile(configFile, JSON.stringify({ portal: f.config }));
  const environment = { TAGTOG_CONFIG_FILE: configFile };
  assert.equal((await loadConfig(environment)).modernIamAccountsFile, f.accountsFile);
  const auth = await f.login(member);
  const before = f.calls.length;
  for (const invalid of ['truncated', JSON.stringify([member, member]), JSON.stringify(['MEMBER@example.test']), '[]']) {
    await fs.writeFile(f.accountsFile, invalid);
    assert.equal((await f.attempt(member)).status, 503);
    await assert.rejects(loadConfig(environment), /invalid or unreadable/);
  }
  await fs.unlink(f.accountsFile);
  assert.equal((await f.attempt(existing)).status, 503);
  assert.equal(f.calls.length, before);
  assert.equal((await f.request('/api/session', auth)).status, 200);
  assert.equal((await f.request('/modern-accounts.json', auth)).status, 404);
});

test('partial or overlapping configuration is rejected', () => {
  assert.throws(() => createPortalServer({ companyId: 1, legacyIamBaseUrl: legacy }));
  const routed = { companyId: 1, modernIamAccountsFile: path.join(os.tmpdir(), 'accounts.json') };
  assert.throws(() => createPortalServer({ ...routed, legacyIamBaseUrl: modern }), /overlap/i);
  assert.throws(() => createPortalServer({ ...routed, legacyIamBaseUrl: pms }), /overlap/i);
  assert.throws(() => createPortalServer({ ...routed, legacyIamBaseUrl: 'http://example.test' }), /invalid IAM origin/i);
  assert.throws(() => createPortalServer({ companyId: 1, pmsStaffOnboarding: true }), /staff onboarding/i);
});

test('new issuer lookup requires two separate key files and an enabled package policy', async t => {
  const f = await fixture(t, false, true, { autoLogin: true });
  const configFile = path.join(f.directory, 'portal-config.json');
  await fs.writeFile(configFile, JSON.stringify({ portal: f.config }));
  const config = await loadConfig({ TAGTOG_CONFIG_FILE: configFile });
  assert.equal(config.modernLoginLookupKeyFile, f.config.modernLoginLookupKeyFile);
  assert.equal(config.legacyLoginLookupKeyFile, f.config.legacyLoginLookupKeyFile);

  assert.throws(() => createPortalServer({ ...f.config, packageAccessPolicy: false }), /login routing key files/i);
  assert.throws(() => createPortalServer({ ...f.config, legacyLoginLookupKeyFile: undefined }), /login routing key files/i);
  assert.throws(() => createPortalServer({ ...f.config, legacyLoginLookupKeyFile: f.config.modernLoginLookupKeyFile }), /login routing key files/i);
  await fs.writeFile(f.config.legacyLoginLookupKeyFile, lookupKeys[modern]);
  await assert.rejects(loadConfig({ TAGTOG_CONFIG_FILE: configFile }));
});

test('a new PMS employee signs in through the existing portal without writing the login rosters', async t => {
  const f = await fixture(t, true);
  const admin = await f.login(administrator);
  assert.equal(admin.session.pmsStaffOnboardingCompanyId, company.id);
  const form = { fullName: 'New Employee', email: 'new-employee@example.test', password: 'fixture-password', companyId: company.id };
  const create = (body, csrf = admin.session.csrfToken) => f.request('/api/admin/pms/onboarding', {
    method: 'POST', cookie: admin.cookie, csrf, body
  });
  assert.equal((await create(form, '')).status, 403);
  assert.equal((await create({ ...form, companyId: 2 })).status, 403);
  assert.equal((await create({ ...form, roleIds: [8] })).status, 400);
  f.state.planInactive = true;
  assert.equal((await create(form)).status, 409);
  assert.equal(f.staff.size, 0);
  f.state.planInactive = false;

  const created = await create(form);
  assert.equal(created.status, 201);
  const { userId, pmsUserId } = created.json();
  assert.deepEqual(f.staff.get(userId).roleIds, [8]);
  assert.deepEqual(f.pmsProfiles.get(userId), {
    subject: String(userId), pmsUserId, active: true, approved: true, roles: ['USER'], employmentType: 'INTERNAL'
  });
  const nativeCalls = f.calls.filter(call => call.origin === pmsBackend).length;
  assert.equal((await create({ ...form, password: 'other-password' })).json().error.code, 'PMS_IAM_ACCOUNT_EXISTS');
  assert.equal(f.calls.filter(call => call.origin === pmsBackend).length, nativeCalls);
  assert.equal((await f.attempt(form.email, form.password)).status, 401);

  const employee = await f.login(form.email, form.password, 'pms');
  assert.equal(employee.session.user.company.id, company.id);
  assert.equal(employee.session.canChangePassword, true);
  assert.equal(employee.session.signInWorkspace, 'pms');
  assert.deepEqual(employee.session.apps.map(app => app.id), ['pms']);
  assert.equal((await f.request('/launch/pms', employee)).status, 303);
  assert.equal((await f.request(authorizePath, employee)).status, 303);
  assert.equal((await f.request('/api/admin/pms/onboarding/' + userId, {
    method: 'POST', cookie: employee.cookie, csrf: employee.session.csrfToken, body: {}
  })).status, 403);
  f.state.grant = false;
  assert.equal((await f.attempt(form.email, form.password, 'pms')).status, 401);
  assert.equal((await f.request('/launch/pms', employee)).status, 403);
  assert.deepEqual(JSON.parse(await fs.readFile(f.accountsFile, 'utf8')), [member, administrator, onboarding]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.rosterFile, 'utf8')), [member]);
});

test('admin password changes cover PMS-only sign-in without changing a matching legacy account', async t => {
  const f=await fixture(t,true);
  const admin=await f.login(administrator);
  const post=(path,body)=>f.request(path,{method:'POST',cookie:admin.cookie,csrf:admin.session.csrfToken,body});
  const oldPassword='old-pms-employee-password';
  const newPassword='new-pms-employee-password';
  const created=await post('/api/admin/pms/onboarding',{fullName:'PMS Employee',email:existing,password:oldPassword,companyId:company.id});
  assert.equal(created.status,201);
  const {userId}=created.json();
  const modernSession=await f.login(existing,oldPassword,'pms');
  const legacySession=await f.login(existing);
  assert.equal(modernSession.session.user.id,legacySession.session.user.id);
  assert.equal(modernSession.session.canChangePassword,true);
  assert.equal(legacySession.session.canChangePassword,false);
  const change=()=>post(`/api/admin/users/${userId}/password`,{currentPassword:'test-valid-password',newPassword});
  const writes=()=>f.calls.filter(call=>call.route.endsWith('/password'));

  f.state.planInactive=true;
  assert.equal((await change()).status,409);
  assert.deepEqual(writes(),[]);
  f.state.planInactive=false;
  const reset=await change();
  assert.equal(reset.status,200);
  assert.deepEqual(reset.json(),{passwordChanged:true});
  assert.deepEqual(writes(),[{origin:modern,route:`/api/users/${userId}/password`,method:'POST'}]);
  assert.equal((await f.request('/api/session',{cookie:modernSession.cookie})).status,401);
  assert.equal((await f.request('/api/session',{cookie:legacySession.cookie})).status,200);
  assert.equal((await f.request('/api/session',{cookie:admin.cookie})).status,200);
  assert.equal((await f.attempt(existing,oldPassword,'pms')).status,401);
  assert.equal((await f.attempt(existing,newPassword,'pms')).status,200);
  assert.equal((await f.attempt(existing,newPassword)).status,401);
  assert.equal((await f.attempt(existing)).status,200);
  assert.deepEqual(JSON.parse(await fs.readFile(f.accountsFile,'utf8')),[member,administrator,onboarding]);

  await fs.writeFile(f.rosterFile,JSON.stringify([member,existing]));
  f.state.planInactive=true;
  const second=await post(`/api/admin/users/${userId}/password`,{currentPassword:'test-valid-password',newPassword:'new-pms-roster-password'});
  assert.equal(second.status,200);
  assert.equal(writes().length,2);
  assert.ok(writes().every(call=>call.origin===modern));
});

test('native profile conflicts and role-grant failures are recoverable using the explicit IAM account ID', async t => {
  const f = await fixture(t, true);
  const admin = await f.login(administrator);
  const email = 'other-employee@example.test';
  const password = 'fixture-password';
  const post = (route, body) => f.request('/api/admin/pms/onboarding' + route, {
    method: 'POST', cookie: admin.cookie, csrf: admin.session.csrfToken, body
  });
  f.state.nativeConflict = true;
  const pending = await post('', { fullName: 'Other Employee', email, password, companyId: company.id });
  assert.equal(pending.status, 409);
  assert.equal(pending.json().error.code, 'PMS_EXISTING_PROFILE_NEEDS_LINK');
  const [account] = f.staff.values();
  assert.equal(f.pmsProfiles.size, 0);
  assert.deepEqual(account.roleIds, []);
  assert.equal((await f.attempt(email, password, 'pms')).status, 401);

  const resumePath = '/' + account.id;
  account.company = { ...company, id: 2 };
  assert.equal((await post(resumePath, {})).status, 403);
  account.company = company;
  account.roleIds = [23];
  f.state.nativeConflict = false;
  const existing = {
    subject: String(account.id), pmsUserId: 501, active: true, approved: true,
    roles: ['PROJECT_MANAGER'], employmentType: 'EXTERNAL'
  };
  f.pmsProfiles.set(account.id, existing);
  f.state.grantUnavailable = true;
  assert.equal((await post(resumePath, {})).status, 503);
  assert.deepEqual(account.roleIds, [23]);
  assert.equal(f.pmsProfiles.get(account.id), existing);
  f.state.grantUnavailable = false;
  const resolved = await post(resumePath, {});
  assert.equal(resolved.status, 200);
  assert.deepEqual(resolved.json(), { userId: account.id, pmsUserId: 501 });
  assert.deepEqual(account.roleIds, [8, 23]);
  assert.equal((await post(resumePath, {})).status, 200);
  assert.equal(f.pmsProfiles.get(account.id), existing);
  assert.equal(f.staff.size, 1);
  assert.equal(f.pmsProfiles.size, 1);
  assert.equal(f.calls.filter(call => call.route === `/api/users/${account.id}/roles` && call.method === 'PUT').length, 2);
  assert.equal((await f.attempt(email, password, 'pms')).status, 200);
});
