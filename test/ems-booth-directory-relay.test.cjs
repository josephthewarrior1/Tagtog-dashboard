'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const {randomBytes} = require('node:crypto');
const {spawnSync, execFileSync} = require('node:child_process');
const {boothRoute, configForRole, companyResponse, buildRelay} = require('../ops/ems-booth-directory-relay.cjs');

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const list = '/api/directory/companies?q=example&limit=1';
function inbound(url) {
  return {url, method:'GET', rawHeaders:['X-TAGTOG-Directory-Company-Id', '7'], headers:{'x-tagtog-directory-company-id':'7'}};
}

test('Booth relay grants only exact office reads and emits minimal profile fields', () => {
  const valid = boothRoute(inbound(list), 7);
  assert.ok(valid);
  assert.deepEqual(companyResponse({companies:[{id, displayName:'Example', internal:'private'}]}, valid),
    {companies:[{id, displayName:'Example'}]});
  assert.ok(boothRoute(inbound('/api/directory/companies/' + id), 7).detail);
  assert.throws(() => companyResponse({companies:[{}, {}]}, valid));
  for (const url of [list + '&limit=8', list + '&office=7', list + '#', '/api/directory/companies?q=a&limit=51',
    '/api/directory/companies/' + id + '?detail=1', '/api/directory/source-ids/PMS/Client', '/directory/review']) {
    assert.equal(boothRoute(inbound(url), 7), undefined);
  }
  assert.equal(boothRoute(inbound(list), 8), undefined);
  assert.equal(boothRoute({...inbound(list), method:'POST'}, 7), undefined);
  const duplicate = inbound(list);
  duplicate.rawHeaders.push('X-TAGTOG-Directory-Company-Id', '7');
  assert.equal(boothRoute(duplicate, 7), undefined);
});

test('relay bindings and peer identities require explicit private configuration', () => {
  const config = {companyId:7, listenPort:8601, targetPort:8602, listenIp:'192.168.1.10', targetIp:'192.168.1.11',
    sourceIp:'192.168.1.12', peerDns:'booth.example.invalid'};
  assert.equal(configForRole('source', config).host, '127.0.0.1');
  assert.equal(configForRole('sidecar', config).target, '127.0.0.1');
  assert.equal(configForRole('server', config).source, config.sourceIp);
  for (const bad of [{companyId:0}, {listenIp:'0.0.0.0'}, {targetIp:'172.32.1.1'}, {sourceIp:'example.invalid'},
    {peerDns:'*.example.invalid'}, {listenPort:80}, {targetPort:0}]) {
    assert.throws(() => configForRole('server', {...config, ...bad}));
  }
});

test('sidecar closes for restart only after sustained loss of its bound interface', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  const host = '127.0.0.1';
  const relay = buildRelay({role:'sidecar'}, name => Buffer.from(name === 'local-secret'
    ? 'a'.repeat(64) : JSON.stringify({readKey:'b'.repeat(64)})));
  await new Promise(resolve => relay.listen(0, host, resolve));
  t.after(() => { if (relay.listening) relay.close(); });
  let interfaces = {};
  t.mock.method(os, 'networkInterfaces', () => interfaces);
  t.mock.timers.tick(10000);
  interfaces = {lo: [{address: host}]};
  t.mock.timers.tick(10000);
  interfaces = {eth0: [{address: '192.168.1.1'}]};
  t.mock.timers.tick(10000);
  assert.equal(relay.listening, true);
  t.mock.timers.tick(10000);
  assert.equal(relay.listening, false);
});

function opensslExecutable() {
  const commands = ['openssl'];
  if (process.platform === 'win32' && process.env.ProgramFiles) {
    commands.push(path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe'));
  }
  return commands.find(executable => spawnSync(executable, ['version'], {stdio:'ignore', windowsHide:true}).status === 0);
}

test('Booth lookup traverses three relays using distinct keys and authenticated TLS peers', async t => {
  const openssl = opensslExecutable();
  if (!openssl) return t.skip('OpenSSL CLI required to create temporary peer identities');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'booth-relay-test-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    fs.rmSync(tmp, {recursive:true, force:true});
  });
  const run = args => execFileSync(openssl, args, {cwd:tmp, stdio:'ignore', windowsHide:true});
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  run(['req', '-new', '-x509', ...ec, '-subj', '/CN=Temporary test CA', '-days', '1', '-addext',
    'basicConstraints=critical,CA:TRUE', '-out', 'ca.pem', '-keyout', 'ca.key']);
  for (const [i, name] of ['server','client','other'].entries()) {
    run(['req', '-new', ...ec, '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name + '.example.invalid',
      '-addext', 'extendedKeyUsage=' + (name === 'server' ? 'serverAuth' : 'clientAuth'),
      '-out', name + '.csr', '-keyout', name + '.key']);
    run(['x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-days', '1',
      '-copy_extensions', 'copy', '-set_serial', String(i + 2), '-out', name + '.pem']);
  }
  const sourceKey = randomBytes(32).toString('hex');
  const directoryKey = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const file = (mode, other = false) => name => {
    if (name === 'local-secret') return Buffer.from(token);
    if (name === 'directory-settings') return Buffer.from(JSON.stringify({readKey:mode === 'source' ? sourceKey : directoryKey}));
    return fs.readFileSync(path.join(tmp, other ? name.replace(/^client\./, 'other.') : name));
  };
  async function listen(server) {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    servers.push(server);
    return server.address().port;
  }
  const target = '127.0.0.1';
  let reads = 0;
  const database = await listen(http.createServer((req, res) => {
    reads++;
    assert.equal(req.headers['x-tagtog-directory-read'], directoryKey);
    assert.equal(req.headers['x-tagtog-directory-company-id'], '7');
    assert.equal(req.headers['x-directory-local-read'], undefined);
    assert.equal(req.headers['authorization'], undefined);
    const company = {id, displayName:'Example', internal:'private'};
    res.end(JSON.stringify(req.url === list ? {companies:[company]} : company));
  }));
  const sidecar = await listen(buildRelay({role:'sidecar', companyId:7, target, targetPort:database}, file('sidecar')));
  const server = await listen(buildRelay({role:'server', companyId:7, source:target, target, targetPort:sidecar,
    peer:'client.example.invalid'}, file('server')));
  const config = {role:'source', companyId:7, target, targetPort:server, peer:'server.example.invalid'};
  const source = await listen(buildRelay(config, file('source')));
  const wrongIdentity = await listen(buildRelay(config, file('source', true)));
  const wrongServer = await listen(buildRelay({...config,peer:'wrong.example.invalid'}, file('source')));
  const headers = {'X-TAGTOG-Directory-Company-Id':'7', 'X-TAGTOG-Directory-Read':sourceKey, Authorization:'not-forwarded'};
  const read = (port,url,headers) => fetch('http://127.0.0.1:' + port + url, {headers});
  const search = await read(source, list, headers);
  assert.equal(search.status, 200);
  assert.deepEqual(await search.json(), {companies:[{id, displayName:'Example'}]});
  const detail = await read(source, '/api/directory/companies/' + id, headers);
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), {id, displayName:'Example'});
  assert.equal((await read(source, list, {...headers,'X-TAGTOG-Directory-Company-Id':'8'})).status, 403);
  assert.equal((await read(source, list, {...headers,'X-TAGTOG-Directory-Read':directoryKey})).status, 403);
  assert.equal((await read(sidecar, list, headers)).status, 403);
  assert.equal((await read(wrongIdentity, list, headers)).status, 403);
  assert.equal((await read(wrongServer, list, headers)).status, 503);
  assert.equal(reads, 2);
});
