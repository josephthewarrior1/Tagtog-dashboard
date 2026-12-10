'use strict';

const assert = require('node:assert/strict');
const {once} = require('node:events');
const {Readable, Writable} = require('node:stream');
const test = require('node:test');
const {createScopeRelay, scopeRelayConfig} = require('../ops/ems-scope-relay.cjs');

const scannerPath = '/api/tagtog/scanner-access';
const credentials = {code: 'a'.repeat(32), codeVerifier: '~'.repeat(43)};

async function listener(t, request, source = '127.0.0.1') {
  const server = createScopeRelay({source}, request);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

function post(url, body = credentials, headers = {}) {
  return fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json; charset=UTF-8', ...headers},
    body: JSON.stringify(body)});
}

function stubRequest(callback, statusCode, response, headers = {'content-type': 'application/json'}) {
  return (url, options, respond) => new Writable({
    write(chunk, encoding, done) {
      try {
        callback(url, options, JSON.parse(chunk.toString('utf8')));
        const incoming = Readable.from([Buffer.from(JSON.stringify(response))]);
        incoming.statusCode = statusCode;
        incoming.headers = headers;
        respond(incoming);
        done();
      } catch (error) {
        done(error);
      }
    },
  });
}

test('startup requires distinct exact private IPv4s and a valid unprivileged port', () => {
  const env = {PORTAL_EMS_SCOPE_BIND: '172.27.0.1', TARGET_IPV4: '172.27.0.25', PORTAL_EMS_SCOPE_PORT: '19685'};
  assert.deepEqual(scopeRelayConfig(env), {bind: '172.27.0.1', source: '172.27.0.25', port: 19685});
  for (const bind of ['0.0.0.0', '127.0.0.1', '::1', '172.27.0.1/24', '1.1.1.1']) {
    assert.throws(() => scopeRelayConfig({...env, PORTAL_EMS_SCOPE_BIND: bind}), /private IPv4/);
  }
  assert.throws(() => scopeRelayConfig({...env, TARGET_IPV4: '172.27.0.1'}), /different/);
  assert.throws(() => scopeRelayConfig({...env, PORTAL_EMS_SCOPE_PORT: '65536'}), /port/);
});

test('relay rejects other sources, methods, paths and malformed or oversized bodies', async t => {
  let calls = 0;
  const request = () => { calls++; throw new Error('Unexpected upstream call'); };
  const denied = await listener(t, request, '127.0.0.2');
  await assert.rejects(post(denied + scannerPath, credentials, {'X-Forwarded-For': '127.0.0.2'}));

  const allowed = await listener(t, request);
  assert.equal((await fetch(allowed + scannerPath)).status, 405);
  assert.equal((await post(allowed + scannerPath + '?extra=1')).status, 404);
  assert.equal((await post(allowed + scannerPath, credentials, {'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await post(allowed + scannerPath, credentials, {Origin: 'https://portal.tagtog.id'})).status, 403);
  assert.equal((await post(allowed + scannerPath, {...credentials, extra: true})).status, 400);
  assert.equal((await post(allowed + scannerPath, {...credentials, codeVerifier: 'short'})).status, 400);
  assert.equal((await post(allowed + scannerPath, {...credentials, code: 'a'.repeat(510)})).status, 413);
  assert.equal(calls, 0);
});

test('only forwards the credentials to the canonical HTTPS scanner scope endpoint', async t => {
  let forwarded = false;
  const request = stubRequest((url, options, body) => {
    forwarded = true;
    assert.equal(url, 'https://ems.tagtog.id' + scannerPath);
    assert.equal(options.method, 'POST');
    assert.equal(options.rejectUnauthorized, true);
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Content-Length', 'Content-Type']);
    assert.deepEqual(body, credentials);
  }, 200, {data: {scope: 'WORKSPACE', canManageEms: true, unexpected: 'private'}, error: null});
  const origin = await listener(t, request);
  const response = await post(origin + scannerPath, credentials, {'X-Forwarded-Host': 'test.example'});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {data: {scope: 'WORKSPACE', canManageEms: true}, error: null});
  assert.equal(forwarded, true);
});

test('upstream redirects, oversized replies and failures return bounded JSON', async t => {
  const cases = [
    [302, {}, {'content-type': 'application/json', location: 'https://test.example/'}, 502],
    [200, {data: {scope: 'SCANNER', overflow: 'a'.repeat(4097)}}, {'content-type': 'application/json'}, 502],
    [403, {data: null, error: {unexpected: 'private'}}, {'content-type': 'application/json'}, 403],
  ];
  for (const [status, payload, headers, expected] of cases) {
    const base = await listener(t, stubRequest(() => {}, status, payload, headers));
    const response = await post(base + scannerPath);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('location'), null);
    assert.deepEqual(await response.json(), {data: null, error: {message: 'Akses scanner tidak tersedia.'}});
  }
});
