'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPortalServer, loadConfig } = require('../server.cjs');

const origin = 'http://127.0.0.1:4180';
const modern = 'http://127.0.0.1:8181';
const legacy = 'http://127.0.0.1:8199';
const helper = 'http://127.0.0.1:16886';
const helperKey = 'a'.repeat(64);
const fields = { email: 'member@example.test', code: 'A'.repeat(43), password: 'fixture-password-12' };
const platformEmail = 'admin@example.test';

async function fixture(t, enabled, pmsStaffEnabled = enabled) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-activation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accountsFile = path.join(directory, 'accounts.json');
  await fs.writeFile(accountsFile, JSON.stringify([platformEmail]), { mode: 0o600 });
  const rosterFile = path.join(directory, 'pms-roster.json');
  await fs.writeFile(rosterFile, JSON.stringify([fields.email]), { mode: 0o600 });
  const keyFile = path.join(directory, 'helper.key');
  await fs.writeFile(keyFile, helperKey + '\n', { mode: 0o600 });

  const state = { calls: [], helperStatus: 200, modernCompanyId: 1 };
  const config = {
    portalOrigin: origin,
    companyId: 1,
    iamBaseUrl: modern,
    legacyIamBaseUrl: legacy,
    modernIamAccountsFile: accountsFile,
    ...(pmsStaffEnabled && { accountActivationRosterFile: rosterFile }),
    ...(enabled && { accountActivationHelper: helper, accountActivationHelperKeyFile: keyFile })
  };
  const server = createPortalServer({
    ...config,
    async fetch(url, request) {
      state.calls.push({ url, request });
      const parsed = new URL(url);
      if (parsed.pathname === '/api/auth/login') {
        const expectedPassword = parsed.origin === modern ? fields.password : 'legacy-fixture-password';
        if (JSON.parse(request.body).password !== expectedPassword) return Response.json({}, { status: 401 });
        return Response.json({ data: { accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresIn: 3600 } });
      }
      if (parsed.pathname === '/api/me') {
        return Response.json({ data: {
          id: 5, email: fields.email, status: 'ACTIVE', roles: [], platformAdmin: false,
          company: { id: state.modernCompanyId, status: 'ACTIVE' }
        } });
      }
      if (state.helperStatus === 'network') throw new Error('Private helper failure');
      return Response.json(
        state.helperStatus === 200 ? { activated: true } : { error: 'Private helper failure' },
        { status: state.helperStatus }
      );
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  function request(route, { method = 'GET', body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        path: route,
        method,
        headers: {
          Host: new URL(origin).host,
          ...(body && { 'Content-Type': 'application/json', Origin: origin }),
          ...headers
        }
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8')
        }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  return { state, request, config, directory, keyFile, rosterFile };
}

test('activation is opt-in and fails closed for non-local helpers', async t => {
  const { state, request, config, directory, keyFile, rosterFile } = await fixture(t, false);
  assert.throws(() => createPortalServer({ ...config, accountActivationHelper: 'https://helper.example.test' }));
  assert.throws(() => createPortalServer({ ...config, accountActivationHelper: helper }));
  const login = await request('/login');
  assert.equal(login.status, 200);
  assert.doesNotMatch(login.text, /href="\/activate"/);
  assert.doesNotMatch(login.text, /workspace=pms/);
  assert.equal((await request('/login?workspace=pms')).status, 404);
  assert.equal((await request('/api/auth/login', {
    method: 'POST',
    body: { email: fields.email, password: fields.password, workspace: 'pms' }
  })).status, 401);
  assert.equal((await request('/activate')).status, 404);
  assert.equal((await request('/activate.js')).status, 404);
  assert.equal((await request('/api/activate', { method: 'POST', body: fields })).status, 404);
  assert.equal(state.calls.length, 0);

  const file = path.join(directory, 'portal.json');
  const portal = {
    ...config, accountActivationHelper: helper, accountActivationHelperKeyFile: keyFile,
    accountActivationRosterFile: rosterFile
  };
  await fs.writeFile(file, JSON.stringify({ portal }));
  assert.equal((await loadConfig({ TAGTOG_CONFIG_FILE: file })).accountActivationHelper, helper);
  await fs.writeFile(keyFile, 'invalid\n');
  await assert.rejects(loadConfig({ TAGTOG_CONFIG_FILE: file }), /activation helper configuration or key file is invalid/);
});

test('the direct invitation form remains available and a valid submission reaches only the configured helper', async t => {
  const { state, request } = await fixture(t, true);
  const normalLogin = await request('/login');
  assert.doesNotMatch(normalLogin.text, /Bantuan masuk|href="\/activate"|href="\/login\?workspace=pms"/);
  assert.doesNotMatch(normalLogin.text, /KIM Communication|Masuk ke PMS KIM/i);
  const pmsLogin = await request('/login?workspace=pms');
  assert.equal(pmsLogin.status, 200);
  assert.match(pmsLogin.text, /id="signin-title"[^>]*>Masuk ke PMS<\/h1>/);
  assert.doesNotMatch(pmsLogin.text, /Bantuan masuk|href="\/activate"/);
  assert.doesNotMatch(pmsLogin.text, /KIM Communication|Masuk ke PMS KIM/i);
  assert.equal((await request('/login?workspace=pms&workspace=pms')).status, 404);
  const form = await request('/activate');
  assert.equal(form.status, 200);
  assert.equal(form.headers['cache-control'], 'no-store');
  assert.match(form.headers['content-security-policy'], /form-action 'self'/);
  assert.match(form.text, /action="\/api\/activate" method="post"/);
  assert.equal((await request('/activate.js')).status, 200);
  assert.equal((await request('/activate?code=fixture')).status, 400);

  const result = await request('/api/activate', {
    method: 'POST',
    body: { ...fields, email: fields.email.toUpperCase(), code: ' ' + fields.code + ' ' },
    headers: { Cookie: 'tagtog_session=fixture', Authorization: 'Bearer fixture' }
  });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), { activated: true });
  assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].url, helper + '/activate');
  assert.equal(state.calls[0].request.redirect, 'error');
  assert.deepEqual(state.calls[0].request.headers, {
    'Content-Type': 'application/json', Authorization: 'Bearer ' + helperKey
  });
  assert.deepEqual(JSON.parse(state.calls[0].request.body), fields);
});

test('activation rejects wrong origins, unexpected bodies and unsafe input without contacting the helper', async t => {
  const { state, request } = await fixture(t, true);
  assert.equal((await request('/api/activate')).status, 405);
  assert.equal((await request('/api/activate', {
    method: 'POST', body: fields, headers: { Origin: 'https://outside.example.test' }
  })).status, 403);
  assert.equal((await request('/api/activate?code=fixture', { method: 'POST', body: fields })).status, 400);
  assert.equal((await request('/api/activate', {
    method: 'POST', body: fields, headers: { 'Content-Type': 'text/plain' }
  })).status, 415);
  assert.equal((await request('/api/activate', {
    method: 'POST', body: { ...fields, code: 'x'.repeat(4096) }
  })).status, 413);
  for (const body of [
    { ...fields, email: 'legacy@example.test' },
    { ...fields, email: platformEmail },
    { ...fields, email: 'no-at-symbol.example.test' },
    { ...fields, email: 'test@\u0000example.test' },
    { ...fields, code: fields.code + '!' },
    { ...fields, password: '短'.repeat(25) },
    { ...fields, password: 'fixture-password-\uD800' },
    { ...fields, account: 'unexpected-field' }
  ]) {
    assert.equal((await request('/api/activate', { method: 'POST', body })).status, 400);
  }
  assert.equal(state.calls.length, 0);
});

test('upstream failures stay generic and well-formed attempts are rate limited', async t => {
  const { state, request } = await fixture(t, true);
  for (const [helperStatus, expected] of [[400, 400], [429, 429], [503, 503], ['network', 503]]) {
    state.helperStatus = helperStatus;
    const result = await request('/api/activate', { method: 'POST', body: fields });
    assert.equal(result.status, expected);
    assert.doesNotMatch(result.text, /Private helper failure/);
  }
  state.helperStatus = 400;
  for (let i = 0; i < 4; i++) {
    assert.equal((await request('/api/activate', { method: 'POST', body: fields })).status, 400);
  }
  assert.equal((await request('/api/activate', { method: 'POST', body: fields })).status, 429);
  assert.equal(state.calls.length, 8);
});

test('the same email keeps its default IAM and uses clone IAM only with explicit PMS selection', async t => {
  const { state, request, rosterFile } = await fixture(t, false, true);
  const normalLogin = await request('/login');
  assert.doesNotMatch(normalLogin.text, /href="\/login\?workspace=pms"/);
  assert.doesNotMatch(normalLogin.text, /href="\/activate"/);
  const login = body => request('/api/auth/login', { method: 'POST', body });
  const general = await login({ email: fields.email, password: 'legacy-fixture-password' });
  assert.equal(general.status, 200);
  assert.equal(state.calls[0].url, legacy + '/api/auth/login');
  assert.equal(JSON.parse(general.text).user.company, null);

  const pms = await login({ email: fields.email, password: fields.password, workspace: 'pms' });
  assert.equal(pms.status, 200);
  assert.equal(state.calls[2].url, modern + '/api/auth/login');
  assert.deepEqual(JSON.parse(state.calls[2].request.body), { email: fields.email, password: fields.password });
  assert.equal(JSON.parse(pms.text).user.company.id, 1);

  const baseline = state.calls.length;
  assert.equal((await login({ email: fields.email, password: fields.password, workspace: 'ems' })).status, 401);
  assert.equal((await login({ email: 'elsewhere@example.test', password: fields.password, workspace: 'pms' })).status, 401);
  assert.equal(state.calls.length, baseline);
  assert.equal((await login({ email: fields.email, password: 'legacy-fixture-password', workspace: 'pms' })).status, 401);
  assert.deepEqual(state.calls.slice(baseline).map(call => call.url), [modern + '/api/auth/login']);

  state.modernCompanyId = 2;
  const session = await request('/api/session', { headers: { Cookie: pms.headers['set-cookie'][0].split(';')[0] } });
  assert.equal(session.status, 403);
  const afterMembershipChange = state.calls.length;
  await fs.writeFile(rosterFile, '[]');
  assert.equal((await login({ email: fields.email, password: fields.password, workspace: 'pms' })).status, 401);
  assert.equal(state.calls.length, afterMembershipChange);
  assert.equal((await login({ email: fields.email, password: 'legacy-fixture-password' })).status, 200);
  assert.equal(state.calls[afterMembershipChange].url, legacy + '/api/auth/login');
});
