'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const { isBuiltin } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPortalServer } = require('../server.cjs');

const origin = 'http://127.0.0.1:4180';
const sqlite = { skip: !isBuiltin('node:sqlite') && 'Persistent sessions require node:sqlite' };
const pms = { id: 'pms', companyId: 1, clientId: 'pms-local',
  frontendUrl: 'http://127.0.0.1:8184', redirectUri: 'http://127.0.0.1:8184/api/tagtog/callback' };

function mockIam() {
  const access = new Set();
  const refresh = new Set();
  let sequence = 0;
  const ok = data => Response.json({ data });
  function issue() {
    sequence++;
    const accessToken = 'synthetic-access-' + sequence;
    const refreshToken = 'synthetic-refresh-' + sequence;
    access.add(accessToken);
    refresh.add(refreshToken);
    return ok({ accessToken, refreshToken, expiresIn: 3600 });
  }
  const iam = { access, rotations: [], logouts: [], grants: [pms] };
  iam.fetch = async (url, request) => {
    const route = new URL(url).pathname;
    const body = request.body && JSON.parse(request.body);
    if (route === '/api/auth/login') return issue();
    if (route === '/api/auth/refresh') {
      if (!refresh.delete(body.refreshToken)) return new Response(null, { status: 401 });
      iam.rotations.push(body.refreshToken);
      return issue();
    }
    if (route === '/api/auth/logout') {
      assert.ok(refresh.delete(body.refreshToken));
      iam.logouts.push(route);
      return new Response(null, { status: 204 });
    }
    if (!access.has(request.headers.Authorization?.slice('Bearer '.length))) {
      return new Response(null, { status: 401 });
    }
    if (route === '/api/me') return ok({ id: 7, email: 'member@example.invalid', status: 'ACTIVE',
      company: { id: 1, status: 'ACTIVE' }, roles: [] });
    if (route === '/api/me/applications') return ok(iam.grants);
    if (route === '/api/me/systems' || route === '/api/me/permissions') return ok([]);
    if (route === '/api/sso/logout') {
      iam.logouts.push(route);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected IAM request ' + route);
  };
  return iam;
}

async function fixture(t, options = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-session-test-')));
  const file = path.join(dir, 'portal.sqlite');
  const key = randomBytes(32);
  const iam = mockIam();
  let server;
  async function stop() {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }
  async function restart() {
    await stop();
    server = createPortalServer({ ...options, companyId: 1, fetch: iam.fetch, sessionStore: { file, key } });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  }
  t.after(async () => {
    await stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  function request(route, { method = 'GET', cookie, csrf, body } = {}) {
    const headers = { Host: new URL(origin).host, Origin: origin };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body) headers['Content-Type'] = 'application/json';
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, headers }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', chunk => { text += chunk; });
        res.on('error', reject).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject).end(body && JSON.stringify(body));
    });
  }
  async function login() {
    const result = await request('/api/auth/login', { method: 'POST', body: {
      email: 'member@example.invalid', password: 'synthetic-password' } });
    assert.equal(result.status, 200);
    assert.doesNotMatch(result.text, /synthetic-(?:access|refresh|password)/);
    const cookie = result.headers['set-cookie'][0].split(';')[0];
    const state = await request('/api/session', { cookie });
    assert.equal(state.status, 200);
    assert.doesNotMatch(state.text, /synthetic-(?:access|refresh|password)/);
    const view = JSON.parse(state.text);
    assert.match(view.csrfToken, /^[\w-]{43}$/);
    assert.deepEqual(view.apps.map(app => app.id), ['pms']);
    return { cookie, csrf: view.csrfToken };
  }
  await restart();
  return { iam, dir, file, stop, restart, request, login };
}

test('the original cookie and CSRF survive restarts while IAM grants and rotated tokens stay current', sqlite, async t => {
  const f = await fixture(t);
  const device = await f.login();
  await f.stop();
  assert.ok((await fs.stat(f.file)).size > 0);
  const secretValues = [device.cookie.split('=')[1], device.csrf, 'synthetic-access-1', 'synthetic-refresh-1'];
  for (const name of await fs.readdir(f.dir)) {
    const bytes = await fs.readFile(path.join(f.dir, name));
    for (const secret of secretValues) assert.equal(bytes.includes(Buffer.from(secret)), false);
  }

  f.iam.grants = [];
  for (const refreshToken of ['synthetic-refresh-1', 'synthetic-refresh-2']) {
    await f.restart();
    f.iam.access.clear(); // IAM has expired every access token issued before this restart.
    const state = await f.request('/api/session', device);
    assert.equal(state.status, 200);
    const view = JSON.parse(state.text);
    assert.equal(view.csrfToken, device.csrf);
    assert.deepEqual(view.apps, []);
    assert.doesNotMatch(state.text, /synthetic-(?:access|refresh|password)/);
    assert.equal(f.iam.rotations.at(-1), refreshToken);
  }
  assert.equal((await f.request('/api/auth/logout', { ...device, method: 'POST', csrf: 'x'.repeat(43) })).status, 403);
  assert.equal((await f.request('/api/auth/logout', { ...device, method: 'POST' })).status, 200);
});

test('global logout revokes both devices, including a dormant cookie from before the restart', sqlite, async t => {
  const f = await fixture(t);
  const first = await f.login();
  const dormant = await f.login();
  assert.notEqual(first.cookie, dormant.cookie);
  await f.restart();
  assert.equal((await f.request('/api/auth/logout', { ...first, method: 'POST' })).status, 200);
  assert.deepEqual(f.iam.logouts, ['/api/sso/logout', '/api/auth/logout']);
  await f.restart();
  for (const device of [first, dormant]) {
    assert.equal((await f.request('/api/session', device)).status, 401);
  }
});

test('a restart keeps the absolute session deadline', sqlite, async t => {
  const start = Date.now();
  const now = t.mock.method(Date, 'now', () => start);
  const f = await fixture(t, { sessionTtlMs: 60000 });
  const device = await f.login();
  now.mock.mockImplementation(() => start + 55000);
  await f.restart();
  assert.equal((await f.request('/api/session', device)).status, 200);
  now.mock.mockImplementation(() => start + 60001);
  await f.restart();
  assert.equal((await f.request('/api/session', device)).status, 401);
  assert.deepEqual(f.iam.rotations, []);
});
