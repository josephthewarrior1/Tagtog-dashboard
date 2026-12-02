'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createLoginThrottle, loginSource } = require('../login-throttle.cjs');
const { createPortalServer } = require('../server.cjs');

const portalOrigin = 'http://127.0.0.1:4180';
const fixturePassword = 'valid-fixture-password';

async function portal(t, config = {}, shouldPause = false) {
  let forwarded = 0;
  let ready;
  let release;
  const allReached = new Promise(resolve => { ready = resolve; });
  const gate = shouldPause ? new Promise(resolve => { release = resolve; }) : undefined;
  const tokens = new Map();
  const server = createPortalServer({
    portalOrigin, companyId: 1, ...config,
    async fetch(url, options) {
      const route = new URL(url).pathname;
      if (route === '/api/auth/login') {
        const id = ++forwarded;
        if (id === 33) ready();
        await gate;
        const { email, password } = JSON.parse(options.body);
        if (password !== fixturePassword) return Response.json({}, { status: 401 });
        const info = { id, email, status: 'ACTIVE', roles: [], company: { id: 1, status: 'ACTIVE' } };
        tokens.set(email, info);
        return Response.json({ data: { accessToken: email, refreshToken: 'fixture-refresh', expiresIn: 3600 } });
      }
      assert.equal(route, '/api/me');
      return Response.json({ data: tokens.get(options.headers.Authorization.slice('Bearer '.length)) });
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => {
    release?.();
    return new Promise(resolve => server.close(resolve));
  });

  function login(email, password = fixturePassword, headers = {}, workspace) {
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port: server.address().port, path: '/api/auth/login', method: 'POST',
        headers: { Host: new URL(portalOrigin).host, Origin: portalOrigin, 'Content-Type': 'application/json', ...headers }
      }, response => {
        response.resume();
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }));
      });
      request.on('error', reject);
      request.end(JSON.stringify({ email, password, workspace }));
    });
  }
  return { login, allReached, release, forwarded: () => forwarded };
}

test('33 concurrent valid logins from the same address all reach IAM and create sessions', async t => {
  const { login, allReached, release } = await portal(t, {}, true);
  const requests = Promise.all(Array.from({ length: 33 }, (_, i) => login('staff-' + i + '@example.test')));
  const pending = await Promise.race([allReached.then(() => true), delay(2000, false, { ref: false })]);
  release();
  const responses = await requests;
  assert.equal(pending, true);
  assert.ok(responses.every(response => response.status === 200 && response.headers['set-cookie']?.[0]?.startsWith('tagtog_session=')));
  assert.equal(new Set(responses.map(response => response.headers['set-cookie'][0])).size, 33);
});

test('rejects repeated wrong passwords by normalized account across source addresses', async t => {
  const { login, forwarded } = await portal(t, { loginTrustLocalProxy: true });
  for (let i = 0; i < 5; i++) {
    const email = i % 2 ? '  STAFF@example.test  ' : 'staff@example.test';
    assert.equal((await login(email, 'wrong-password', { 'X-Tagtog-Client-IP': '192.0.2.' + (i + 1) })).status, 401);
  }
  assert.equal((await login('STAFF@example.test', 'wrong-password', { 'X-Tagtog-Client-IP': '198.51.100.2' })).status, 429);
  assert.equal(forwarded(), 5);
  assert.equal((await login('different@example.test', fixturePassword, { 'X-Tagtog-Client-IP': '198.51.100.2' })).status, 200);
});

test('shares a provider account limit across entry modes and isolates separate providers for the same email', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-login-throttle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const modernIamAccountsFile = path.join(directory, 'modern.json');
  const accountActivationRosterFile = path.join(directory, 'staff.json');
  const shared = 'separate-providers@example.test';
  const modern = 'one-provider@example.test';
  await fs.writeFile(modernIamAccountsFile, JSON.stringify([modern]), { mode: 0o600 });
  await fs.writeFile(accountActivationRosterFile, JSON.stringify([shared, modern]), { mode: 0o600 });
  const { login, forwarded } = await portal(t, {
    legacyIamBaseUrl: 'http://127.0.0.1:8199', modernIamAccountsFile, accountActivationRosterFile
  });
  for (let i = 0; i < 5; i++) {
    assert.equal((await login(shared, 'wrong-password')).status, 401);
  }
  assert.equal((await login(shared)).status, 429);
  assert.equal((await login(shared, fixturePassword, {}, 'pms')).status, 200);
  for (let i = 0; i < 5; i++) {
    assert.equal((await login(modern, 'wrong-password')).status, 401);
  }
  assert.equal((await login(modern, fixturePassword, {}, 'pms')).status, 429);
  assert.equal(forwarded(), 11);
});

test('does not let clients bypass source limits with forwarded headers by default', async t => {
  const { login, forwarded } = await portal(t);
  for (let i = 1; i <= 30; i++) {
    const headers = { 'X-Tagtog-Client-IP': '192.0.2.' + i, 'X-Forwarded-For': '198.51.100.' + i };
    assert.equal((await login('wrong-' + i + '@example.test', 'wrong-password', headers)).status, 401);
  }
  const headers = { 'X-Tagtog-Client-IP': '203.0.113.1', 'X-Forwarded-For': '203.0.113.2' };
  assert.equal((await login('wrong-another@example.test', 'wrong-password', headers)).status, 429);
  assert.equal(forwarded(), 30);
});

test('the trusted proxy isolates source failures and keeps a single canonical budget per address', async t => {
  const { login, forwarded } = await portal(t, { loginTrustLocalProxy: true });
  for (let i = 1; i <= 30; i++) {
    const address = i % 2 ? '2001:DB8::1' : '2001:db8:0:0:0:0:0:1';
    assert.equal((await login('wrong-' + i + '@example.test', 'wrong-password', { 'X-Tagtog-Client-IP': address })).status, 401);
  }
  assert.equal((await login('another@example.test', 'wrong-password', { 'X-Tagtog-Client-IP': '2001:db8::1' })).status, 429);
  assert.equal(forwarded(), 30);
  assert.equal((await login('staff@example.test', fixturePassword, { 'X-Tagtog-Client-IP': '2001:db8::2' })).status, 200);
});

test('proxy header parsing fails closed for nonlocal peers, duplicate fields, lists and invalid addresses', () => {
  const from = (remoteAddress, ...values) => ({
    socket: { remoteAddress },
    headersDistinct: { 'x-tagtog-client-ip': values }
  });
  assert.equal(loginSource(from('198.51.100.2', '203.0.113.1'), true), '198.51.100.2');
  assert.equal(loginSource(from('127.0.0.1', '203.0.113.1'), false), '127.0.0.1');
  assert.equal(loginSource(from('::1', '203.0.113.1', '203.0.113.1'), true), '::1');
  assert.equal(loginSource(from('127.0.0.1', '203.0.113.1, 127.0.0.1'), true), '127.0.0.1');
  assert.equal(loginSource(from('127.0.0.1', 'fe80::1%eth0'), true), '127.0.0.1');
  assert.equal(loginSource(from('127.0.0.1'), true), '127.0.0.1');
  assert.equal(loginSource(from('::ffff:127.0.0.1', '::ffff:203.0.113.1'), true), '203.0.113.1');
  assert.equal(loginSource(from('::1', '2001:0DB8:0:0::1'), true), '2001:db8::1');
});

test('releases pending requests and expires completed failures without dropping active reservations', () => {
  let now = 10_000;
  const throttle = createLoginThrottle({ limited: () => new Error('limited'), clock: () => now });
  for (let i = 0; i < 4; i++) {
    const attempt = throttle.start('same-source');
    attempt.identify('same-account');
    attempt.finish(true);
  }
  const pending = throttle.start('same-source');
  pending.identify('same-account');
  const denied = throttle.start('second-source');
  assert.throws(() => denied.identify('same-account'), /limited/);
  denied.finish(false);
  now += 60_000;
  throttle.prune();
  const second = throttle.start('same-source');
  second.identify('same-account');
  const stillAtCapacity = throttle.start('third-source');
  assert.throws(() => stillAtCapacity.identify('same-account'), /limited/);
  stillAtCapacity.finish(false);
  pending.finish(false);
  second.finish(false);
  const next = throttle.start('same-source');
  next.identify('same-account');
  next.finish(false);
});

test('bounds concurrent attempts from one source and across sources', () => {
  const throttle = createLoginThrottle({ limited: () => new Error('limited') });
  const pending = Array.from({ length: 48 }, () => throttle.start('same-source'));
  assert.throws(() => throttle.start('same-source'), /limited/);
  for (let i = 0; i < 16; i++) pending.push(throttle.start('alternate-' + i));
  assert.throws(() => throttle.start('new-source'), /limited/);
  for (const attempt of pending) attempt.finish(false);
  throttle.start('same-source').finish(false);
});

test('does not accept loosely validated login proxy or timeout configuration', () => {
  assert.throws(() => createPortalServer({ loginTrustLocalProxy: 'true' }), /login proxy trust/i);
  assert.throws(() => createPortalServer({ loginModernTimeoutMs: 50001 }), /login timeout/i);
  assert.throws(() => createPortalServer({ loginModernTimeoutMs: '30000' }), /login timeout/i);
});

test('uses the optional longer deadline only for modern IAM credentials and the initial identity check', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-login-throttle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const modernIamAccountsFile = path.join(directory, 'modern.json');
  await fs.writeFile(modernIamAccountsFile, JSON.stringify(['modern@example.test']), { mode: 0o600 });
  const { login } = await portal(t, {
    legacyIamBaseUrl: 'http://127.0.0.1:8199', modernIamAccountsFile, loginModernTimeoutMs: 50000
  });
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', duration => {
    deadlines.push(duration);
    return new AbortController().signal;
  });
  assert.equal((await login('modern@example.test')).status, 200);
  assert.deepEqual(deadlines.splice(0), [50000, 15000]);
  assert.equal((await login('legacy@example.test')).status, 200);
  assert.deepEqual(deadlines, [8000, 8000]);
});
