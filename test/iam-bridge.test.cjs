'use strict';

const {once} = require('node:events');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createIamBridge} = require('../ops/iam-bridge.cjs');

const client = {id: 'ems-clone-test', callback: 'https://ems.invalid/api/tagtog/callback', issuer: 'iam-test', companyId: 1};
const credentials = {clientId: client.id, clientSecret: 'x'.repeat(64)};
const check = {...credentials, subject: '32', ssoSessionId: 's'.repeat(43)};
const exchange = {...credentials, code: 'x'.repeat(43), codeVerifier: 'v'.repeat(43), redirectUri: client.callback};
const endpoint = '/api/sso/check';
const staff = '/api/users/32/staff-entitlements?companyId=1';
const member = {subject:'32',companyId:1,email:'pilot@example.test',fullName:'Pilot User',applications:['CRM','EMS']};
function jwt(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return encode({alg:'RS256'}) + '.' + encode(claims) + '.syntheticSignature';
}
const staffAuthorization = 'Bearer ' + jwt({iss:client.issuer,sub:'78',roles:['SUPER_ADMIN']});
const platformResult = {active:true,hasSystemAccess:true,platformAdmin:true,companyId:null,actorType:'HUMAN',
  user:{id:78,roles:['SUPER_ADMIN']}};

function request(transport, port, endpoint, options = {}) {
  const body = options.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(options.body));
  return new Promise((resolve, reject) => {
    const req = transport.request({host: '127.0.0.1', port, path: endpoint, method: options.method || 'POST',
      ...options.tls, headers: {'Content-Type': 'application/json', 'Content-Length': body.length, ...options.headers},
      signal: AbortSignal.timeout(6000)}, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()});
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('private bridge enforces mTLS and only forwards intended clone SSO requests', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iam-bridge-qa-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    for (const name of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, name));
    fs.rmdirSync(directory);
  });
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return server.address().port;
  }
  const openSslWindows = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const openssl = process.env.OPENSSL_PATH || (process.platform === 'win32' && fs.existsSync(openSslWindows) ? openSslWindows : 'openssl');
  function opensslRun(...args) { execFileSync(openssl, args, {cwd: directory, stdio: 'pipe'}); }
  opensslRun('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-subj', '/CN=test-bridge-root', '-days', '1', '-addext', 'basicConstraints=critical,CA:TRUE', '-out', 'ca.crt', '-keyout', 'ca.key');
  function certificate(name, cn, usage) {
    opensslRun('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-subj', '/CN=' + cn, '-keyout', name + '.key', '-out', name + '.csr');
    fs.writeFileSync(path.join(directory, name + '.ext'), 'basicConstraints=critical,CA:FALSE\n'
      + 'keyUsage=critical,digitalSignature\nextendedKeyUsage=' + usage + '\nsubjectAltName=DNS:' + cn + '\n');
    opensslRun('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '1', '-extfile', name + '.ext', '-out', name + '.crt');
    fs.chmodSync(path.join(directory, name + '.key'), 0o600);
  }
  certificate('server', 'bridge.invalid', 'serverAuth');
  certificate('client', 'clone.invalid', 'clientAuth');
  certificate('unexpected', 'wrong.invalid', 'clientAuth');

  let behavior = 'ok';
  const requests = [];
  let clock = 1000;
  const tokenLifetime = 900;
  const browserLifetime = 180 * 86400;
  const tokenAt = now => jwt({sub: check.subject, sid: check.ssoSessionId, iat: now, exp: now + tokenLifetime});
  const officeAuth = 'Bearer ' + jwt({iss:client.issuer, sub:'78', roles:['STAFF']});
  const upstreamServer = destination => http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({destination,path: req.url, method: req.method, headers: req.headers, body: body ? JSON.parse(body) : null});
    if (behavior === 'redirect') return res.writeHead(302, {Location: 'http://127.0.0.1:1', 'Set-Cookie': 'Secret=data'}).end();
    if (behavior === 'denial') return res.writeHead(403).end('private error');
    if (behavior === 'renewal') {
      let data;
      if (req.url === '/api/sso/token') {
        data = {accessToken: tokenAt(clock), expiresIn: tokenLifetime, sessionExpiresIn: browserLifetime};
      } else if (req.url === endpoint) {
        data = {active: true};
        if (JSON.parse(body).renewAccessToken === true) {
          data.renewedAccessToken = tokenAt(clock);
          data.renewedExpiresIn = tokenLifetime;
        }
      }
      return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data}));
    }
    if (req.url === '/api/me' || req.url === '/api/office/staff') {
      if (req.headers.authorization !== officeAuth) return res.writeHead(403).end('private error');
      const company = {id: behavior === 'other-office' ? 2 : 1, status:'ACTIVE'};
      const user = {id:32, fullName:'Pilot', email:'pilot@example.test', officeAdmin:behavior === 'protected',
        status:'ACTIVE', packageAccess:{mode:'RESTRICTED',applications:['EMS','PMS']}, private:'not forwarded'};
      const data = req.url === '/api/me'
        ? {id:78, status:'ACTIVE', officeAdmin:behavior !== 'not-owner',company,email:'owner@example.test'}
        : {company, applications:['PMS','EMS'], users:[{...user,id:31,email:'unrelated@example.test'}, user]};
      return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data}));
    }
    if (req.url === staff) {
      if (req.headers.authorization !== staffAuthorization) return res.writeHead(403).end('private error');
      const data = behavior === 'mismatch' ? {...member,companyId:2} : {...member,private:'ignored'};
      return res.writeHead(200, {'Content-Type':'application/json', 'Set-Cookie':'Private=data'}).end(JSON.stringify({data,private:'ignored'}));
    }
    if (req.url === '/api/sso/introspect' && body && JSON.parse(body).token === staffAuthorization.substring(7)) {
      if (JSON.parse(body).clientSecret !== credentials.clientSecret) return res.writeHead(401).end('private error');
      const data = behavior === 'not-platform' ? {...platformResult,companyId:1} :
        {...platformResult,user:{...platformResult.user,email:'private@example.test'},permissions:['private']};
      return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data}));
    }
    return res.writeHead(200, {'Content-Type': 'application/json', 'Set-Cookie': 'Private=data'}).end('{"data":{"active":true},"private":"ignored"}');
  });
  const upstreamPort = await listen(upstreamServer('old'));
  const staffUpstreamPort = await listen(upstreamServer('staff'));
  function options(name, peerName, port, enableStaffEntitlements = true) {
    return {host: '127.0.0.1', port: 1, upstreamPort: port, peerAddress: '127.0.0.1', peerName, clients: [client], enableStaffEntitlements,
      caFile: path.join(directory, 'ca.crt'), certFile: path.join(directory, name + '.crt'), keyFile: path.join(directory, name + '.key')};
  }
  const listenerPort = await listen(createIamBridge('listener', {...options('server', 'clone.invalid', upstreamPort),staffUpstreamPort}));
  const relay = await listen(createIamBridge('relay', options('client', 'bridge.invalid', listenerPort)));
  const disabledRelay = await listen(createIamBridge('relay', options('client', 'bridge.invalid', listenerPort, false)));
  const wrongServerName = await listen(createIamBridge('relay', options('client', 'spoof.invalid', listenerPort)));
  const ca = fs.readFileSync(path.join(directory, 'ca.crt'));
  const wrongPeer = {servername: 'bridge.invalid', ca, cert: fs.readFileSync(path.join(directory, 'unexpected.crt')),
    key: fs.readFileSync(path.join(directory, 'unexpected.key'))};

  await assert.rejects(request(https, listenerPort, endpoint, {body: check, tls: {ca, servername: 'bridge.invalid'}}));
  assert.equal((await request(https, listenerPort, endpoint, {body: check, tls: wrongPeer})).status, 403);
  assert.equal((await request(http, wrongServerName, endpoint, {body: check})).status, 502);
  assert.equal((await request(http, relay, '/api/auth/login', {body: check})).status, 404);
  assert.equal((await request(http, relay, endpoint + '?unexpected', {body: check})).status, 404);
  assert.equal((await request(http, relay, endpoint, {method: 'GET', body: check})).status, 405);
  assert.equal((await request(http, relay, endpoint, {body: {...check, clientId: 'other-instance'}})).status, 403);
  assert.equal((await request(http, relay, endpoint, {body: {...check, unexpected: 1}})).status, 400);
  assert.equal((await request(http, relay, endpoint, {body: {...check, renewAccessToken:'true'}})).status, 400);
  assert.equal((await request(http, relay, '/api/sso/token', {body: {...exchange, renewAccessToken:true}})).status, 400);
  assert.equal((await request(http, relay, '/api/sso/token', {body: {...exchange, redirectUri: client.callback + '?other'}})).status, 400);
  assert.equal((await request(http, relay, endpoint, {body: {...check, subject: '9999999999999999999'}})).status, 400);
  assert.equal((await request(http, relay, endpoint, {body: check, headers: {'Content-Encoding': 'gzip'}})).status, 415);
  assert.equal((await request(http, relay, endpoint, {body: {...check, subject: '1'.repeat(17 * 1024)}})).status, 413);
  function applicationJwt(claims) {
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    return encode({alg: 'RS256'}) + '.' + encode(claims) + '.syntheticSignature';
  }
  const claims = {iss: client.issuer, aud: [client.id], company_id: client.companyId, sid: check.ssoSessionId};
  for (const invalid of [{...claims, aud: null}, {...claims, aud: ['other', client.id]},
    {...claims, company_id: 3}, {...claims, iss: 'different-issuer'}, {...claims, sid: 'short'}]) {
    const result = await request(http, relay, '/api/sso/introspect', {body: {...credentials, token: applicationJwt(invalid)}});
    assert.equal(result.status, 403);
  }
  assert.equal(requests.length, 0);

  const authorized = await request(http, relay, endpoint, {body: check,
    headers: {Cookie: 'bad', Authorization: 'bad', 'X-Forwarded-For': 'bad'}});
  assert.equal(authorized.status, 200);
  assert.deepEqual(JSON.parse(authorized.body), {data: {active: true}});
  assert.equal(authorized.headers['cache-control'], 'no-store');
  assert.equal(authorized.headers['set-cookie'], undefined);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].destination, 'old');
  assert.deepEqual(requests[0].body, check);
  for (const name of ['cookie', 'authorization', 'x-forwarded-for']) assert.equal(requests[0].headers[name], undefined);
  assert.equal((await request(http, relay, '/api/sso/token', {body: exchange})).status, 200);
  assert.equal((await request(http, relay, '/api/sso/introspect', {body: {...credentials, token: applicationJwt(claims)}})).status, 200);
  assert.equal(requests.at(-1).destination, 'old');
  await t.test('renews a 15-minute token through both bridges while the browser session remains valid', async () => {
    behavior = 'renewal';
    try {
      const initial = await request(http, relay, '/api/sso/token', {body: exchange});
      assert.equal(initial.status, 200);
      const first = JSON.parse(initial.body).data;
      assert.deepEqual(first, {accessToken: tokenAt(clock), expiresIn: 900, sessionExpiresIn: 15552000});
      const started = clock;
      clock += 16 * 60;
      assert.ok(started + first.expiresIn < clock && clock < started + first.sessionExpiresIn);
      const refreshed = await request(http, relay, endpoint, {body: {...check, renewAccessToken:true}});
      assert.equal(refreshed.status, 200);
      assert.deepEqual(requests.at(-1).body, {...check, renewAccessToken:true});
      assert.deepEqual(JSON.parse(refreshed.body).data, {active:true, renewedAccessToken:tokenAt(clock), renewedExpiresIn:900});
      assert.notEqual(tokenAt(clock), first.accessToken);
      const statusOnly = await request(http, relay, endpoint, {body:{...check, renewAccessToken:false}});
      assert.equal(statusOnly.status, 200);
      assert.deepEqual(requests.at(-1).body, {...check, renewAccessToken:false});
      assert.deepEqual(JSON.parse(statusOnly.body).data, {active:true});
    } finally {
      behavior = 'ok';
    }
  });

  const lookup = {method:'GET',headers:{Authorization:staffAuthorization,Cookie:'bad','X-Forwarded-For':'bad'}};
  const countBefore = requests.length;
  assert.equal((await request(http, disabledRelay, staff, lookup)).status,404);
  assert.equal((await request(https, listenerPort, staff, {...lookup,tls:wrongPeer})).status,403);
  assert.equal((await request(http, relay, staff.replace('Id=1','Id=2'), lookup)).status,403);
  assert.equal((await request(http, relay, staff + '&extra=1', lookup)).status,404);
  assert.equal((await request(http, relay, staff.replace('/32/','/032/'), lookup)).status,404);
  assert.equal((await request(http, relay, staff.replace('/32/','/9999999999999999999/'), lookup)).status,403);
  const wrongMethod = await request(http, relay, staff, {headers:lookup.headers});
  assert.equal(wrongMethod.status,405);
  assert.equal(wrongMethod.headers.allow,'GET');
  assert.equal((await request(http, relay, staff, {...lookup,body:{unexpected:true}})).status,400);
  assert.equal((await request(http, relay, staff, {method:'GET'})).status,401);
  const appToken = 'Bearer ' + jwt({...claims,roles:['SUPER_ADMIN']});
  assert.equal((await request(http, relay, staff, {method:'GET',headers:{Authorization:appToken}})).status,403);
  assert.equal((await request(http, relay, staff, {method:'GET',headers:{Authorization:'Bearer ' + jwt({iss:client.issuer,roles:['USER']})}})).status,403);
  assert.equal(requests.length,countBefore);
  const platformBody = {...credentials,token:staffAuthorization.substring(7)};
  assert.equal((await request(http, disabledRelay, '/api/sso/introspect', {body:platformBody})).status,403);
  assert.equal((await request(http, relay, '/api/sso/introspect', {body:{...platformBody,clientId:'old-foreign'}})).status,403);
  assert.equal((await request(http, relay, '/api/sso/introspect', {body:{...platformBody,clientSecret:'y'.repeat(64)}})).status,401);
  const platformCheck = await request(http, relay, '/api/sso/introspect', {body:platformBody});
  assert.equal(platformCheck.status,200);
  assert.equal(requests.at(-1).destination,'staff');
  assert.deepEqual(JSON.parse(platformCheck.body),{data:platformResult});
  behavior = 'not-platform';
  assert.equal((await request(http, relay, '/api/sso/introspect', {body:platformBody})).status,403);
  behavior = 'ok';
  const allowed = await request(http, relay, staff, lookup);
  assert.equal(allowed.status,200);
  assert.equal(requests.at(-1).destination,'staff');
  assert.deepEqual(JSON.parse(allowed.body),{data:member});
  assert.equal(allowed.headers['cache-control'],'no-store');
  assert.equal(allowed.headers['set-cookie'],undefined);
  assert.equal(requests.at(-1).headers.authorization,staffAuthorization);
  assert.equal(requests.at(-1).body,null);
  for (const name of ['cookie','x-forwarded-for','content-type']) assert.equal(requests.at(-1).headers[name],undefined);
  behavior = 'mismatch';
  assert.equal((await request(http, relay, staff, lookup)).status,502);
  const forged = staffAuthorization.replace(/syntheticSignature$/,'rejectedByIam');
  assert.equal((await request(http, relay, staff, {method:'GET',headers:{Authorization:forged}})).status,403);

  const officeListener = await listen(createIamBridge('listener',
    {...options('server', 'clone.invalid', upstreamPort),staffUpstreamPort,enableOfficeStaff:true}));
  const officeRelay = await listen(createIamBridge('relay',
    {...options('client', 'bridge.invalid', officeListener),enableOfficeStaff:true}));
  const owner = {method:'GET', headers:{Authorization:officeAuth, 'X-Tagtog-Office-Staff':'1/32'}};
  behavior = 'ok';
  assert.equal((await request(http,relay,'/api/office/staff',owner)).status,404);
  const actor = await request(http,officeRelay,'/api/me',owner);
  assert.equal(actor.status,200);
  assert.deepEqual(JSON.parse(actor.body).data,{id:78,status:'ACTIVE',officeAdmin:true,company:{id:1,status:'ACTIVE'}});
  const catalog = {method:'GET',headers:{Authorization:officeAuth, 'X-Tagtog-Office-Staff':'1/roles'}};
  assert.deepEqual(JSON.parse((await request(http,officeRelay,'/api/me',catalog)).body).data,
    {id:78,status:'ACTIVE',officeAdmin:true,company:{id:1,status:'ACTIVE'}});
  assert.deepEqual(JSON.parse((await request(http,officeRelay,'/api/office/staff',catalog)).body).data,
    {company:{id:1},applications:['EMS'],users:[]});
  const selected = await request(http,officeRelay,'/api/office/staff',owner);
  assert.equal(selected.status,200);
  assert.equal(selected.headers['cache-control'],'no-store');
  assert.equal(requests.at(-1).destination,'staff');
  assert.equal(requests.at(-1).headers['x-tagtog-office-staff'],undefined);
  assert.deepEqual(JSON.parse(selected.body).data,{company:{id:1},applications:['EMS'],users:[{
    id:32,fullName:'Pilot',email:'pilot@example.test',officeAdmin:false,status:'ACTIVE',
    packageAccess:{mode:'RESTRICTED',applications:['EMS']}}]});
  assert.equal((await request(http,officeRelay,'/api/office/staff',{...owner,method:'PUT'})).status,405);
  assert.equal((await request(http,officeRelay,'/api/office/staff',{method:'GET',headers:{Authorization:officeAuth}})).status,400);
  for (const scope of ['2/32','1/78','1/999']) {
    const options = {...owner, headers:{...owner.headers, 'X-Tagtog-Office-Staff':scope}};
    assert.equal((await request(http,officeRelay,'/api/office/staff',options)).status,403);
  }
  for (const [state,route] of [['protected','/api/office/staff'],['other-office','/api/me'],
    ['other-office','/api/office/staff'],['not-owner','/api/me']]) {
    behavior = state;
    assert.equal((await request(http,officeRelay,route,owner)).status,403);
  }
  behavior = 'redirect';
  const redirect = await request(http, relay, endpoint, {body: check});
  assert.equal(redirect.status, 502);
  assert.equal(redirect.headers.location, undefined);
  behavior = 'denial';
  const forbidden = await request(http, relay, endpoint, {body: check});
  assert.equal(forbidden.status, 403);
  assert.doesNotMatch(forbidden.body, /private error/);
});
