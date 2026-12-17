'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const {X509Certificate} = require('node:crypto');

const requestLimit = 16 * 1024;
const responseLimit = 256 * 1024;
const upstreamTimeout = 4000;
const socketTimeout = 6000;
const serverOptions = {headersTimeout: socketTimeout, requestTimeout: socketTimeout,
  connectionsCheckingInterval: 1000, keepAliveTimeout: 5000, maxHeaderSize: 4096};
const fields = new Map([
  ['/api/sso/token', ['clientId', 'clientSecret', 'redirectUri', 'code', 'codeVerifier']],
  ['/api/sso/check', ['clientId', 'clientSecret', 'subject', 'ssoSessionId']],
  ['/api/sso/introspect', ['clientId', 'clientSecret', 'token']],
]);
const opaqueId = /^[A-Za-z0-9_-]{43}$/;
const peerName = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,126}[a-zA-Z0-9])?$/;
const jsonType = /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i;
const staffPath = /^\/api\/users\/([1-9][0-9]{0,18})\/staff-entitlements\?companyId=([1-9][0-9]{0,18})$/;
const bearer = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const maxLong = 9223372036854775807n;
const appCodes = new Set(['CRM', 'PMS', 'EMS']);
const positive = value => Number.isSafeInteger(value) && value > 0;
const validPort = value => positive(value) && value <= 65535;
const privateAddress = address => net.isIPv4(address) && (address === '127.0.0.1'
  || /^10\.|^192\.168\.|^172\.(?:1[6-9]|2[0-9]|3[01])\./.test(address));

class RequestError extends Error {
  constructor(status, allowedMethod) {
    super('IAM bridge request rejected');
    this.status = status;
    this.allowedMethod = allowedMethod;
  }
}

function readCertificateFile(filename, privateKey = false) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('Invalid TLS file location');
  const entry = fs.lstatSync(filename);
  if (!entry.isFile()) throw new Error('Invalid TLS file');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > 64 * 1024
        || (process.platform !== 'win32' && (stat.mode & (privateKey ? 0o037 : 0o022)))) {
      throw new Error('Invalid TLS file');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function clientsById(clients) {
  if (!Array.isArray(clients) || !clients.length || clients.length > 10) throw new Error('Invalid SSO client list');
  const allowed = new Map();
  for (const client of clients) {
    if (!client || !/^[a-zA-Z0-9_-]{1,80}$/.test(client.id) || allowed.has(client.id)
        || !positive(client.companyId) || typeof client.issuer !== 'string'
        || !/^[\x21-\x7e]{1,512}$/.test(client.issuer) || typeof client.callback !== 'string') {
      throw new Error('Invalid SSO client');
    }
    const callback = new URL(client.callback);
    if (callback.protocol !== 'https:' || client.callback !== callback.origin + '/api/tagtog/callback') {
      throw new Error('Invalid SSO callback');
    }
    allowed.set(client.id, client);
  }
  return allowed;
}

function validateApplicationToken(token, client) {
  if (token.length > 12288 || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(token)) return false;
  try {
    const [headerPart, claimsPart] = token.split('.');
    const head = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'));
    const audience = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
    // Eligibility filter only. IAM validates signature and current access.
    return head.alg === 'RS256' && claims.iss === client.issuer && audience === client.id
      && claims.company_id === client.companyId && typeof claims.sid === 'string' && opaqueId.test(claims.sid);
  } catch {
    return false;
  }
}

function validateBody(endpoint, bytes, clients, enableStaffEntitlements) {
  let body;
  try { body = JSON.parse(bytes.toString('utf8')); } catch { throw new RequestError(400); }
  const expected = fields.get(endpoint);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400);
  const hasRenewal = endpoint === '/api/sso/check' && Object.hasOwn(body, 'renewAccessToken');
  if ((hasRenewal && typeof body.renewAccessToken !== 'boolean')
      || Object.keys(body).length !== expected.length + Number(hasRenewal)
      || expected.some(key => typeof body[key] !== 'string' || !body[key])) throw new RequestError(400);
  const client = clients.get(body.clientId);
  if (!client) throw new RequestError(403);
  if (!/^[\x21-\x7e]{32,256}$/.test(body.clientSecret)) throw new RequestError(400);
  if (endpoint === '/api/sso/token' && (body.redirectUri !== client.callback || !opaqueId.test(body.code)
      || !/^[a-zA-Z0-9._~-]{43,128}$/.test(body.codeVerifier))) throw new RequestError(400);
  if (endpoint === '/api/sso/check' && (!/^[1-9][0-9]{0,18}$/.test(body.subject)
      || BigInt(body.subject) > 9223372036854775807n || !opaqueId.test(body.ssoSessionId))) throw new RequestError(400);
  let checkAdmin = false;
  if (endpoint === '/api/sso/introspect' && !validateApplicationToken(body.token, client)) {
    if (!enableStaffEntitlements || !portalClaims('Bearer ' + body.token, issuer => issuer === client.issuer)?.roles?.includes('SUPER_ADMIN')) {
      throw new RequestError(403);
    }
    checkAdmin = true;
  }
  const forwarded = Object.fromEntries(expected.map(key => [key, body[key]]));
  if (hasRenewal) forwarded.renewAccessToken = body.renewAccessToken;
  return {checkAdmin, body:Buffer.from(JSON.stringify(forwarded))};
}

function portalClaims(authorization, allowsIssuer) {
  const token = authorization.length <= 3500 && bearer.exec(authorization);
  if (!token) return false;
  try {
    const header = JSON.parse(Buffer.from(token[1], 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(token[2], 'base64url').toString('utf8'));
    // This prefilter is an allowlist only; IAM verifies signature, credential version and roles.
    return header.alg === 'RS256' && allowsIssuer(claims.iss) &&
      (claims.aud == null || Array.isArray(claims.aud) && claims.aud.length === 0) &&
      claims.sid == null && Array.isArray(claims.roles) && claims;
  } catch {
    return false;
  }
}

function officeLookup(request, clients) {
  if (request.url !== '/api/me' && request.url !== '/api/office/staff') return null;
  if (request.method !== 'GET') throw new RequestError(405, 'GET');
  const field = 'x-tagtog-office-staff';
  const scope = request.headersDistinct[field]?.length === 1 &&
    /^([1-9]\d{0,18})\/([1-9]\d{0,18}|roles)$/.exec(request.headers[field]);
  if (!scope || request.headers['transfer-encoding'] ||
      (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
    throw new RequestError(400);
  }
  const [, companyId, subject] = scope;
  if (!positive(Number(companyId)) || (subject !== 'roles' && !positive(Number(subject)))) throw new RequestError(400);
  if (request.headersDistinct.authorization?.length !== 1) throw new RequestError(401);
  const authorization = request.headers.authorization;
  const claims = portalClaims(authorization, issuer => [...clients.values()].some(client =>
    client.issuer === issuer && String(client.companyId) === companyId));
  if (!claims || !positive(Number(claims.sub)) || String(Number(claims.sub)) !== claims.sub ||
      claims.sub === subject || claims.roles.some(role => ['SUPER_ADMIN', 'TAGTOG_ADMIN'].includes(role))) {
    throw new RequestError(403);
  }
  return {office: request.url, actor: claims.sub, subject, companyId, authorization};
}

// IAM authenticates each call, including the roster read. Never forward a whole office
// across the private link or let the caller choose the upstream URL.
function officeResult(data, expected) {
  const human = user => user?.status === 'ACTIVE' && (user.actorType === undefined || user.actorType === 'HUMAN') &&
    (user.platformAdmin === undefined || user.platformAdmin === false) &&
    (user.roles === undefined || Array.isArray(user.roles) &&
      user.roles.every(role => !['SUPER_ADMIN','TAGTOG_ADMIN'].includes(role?.code ?? role)));
  if (data?.company?.id !== Number(expected.companyId)) throw new RequestError(403);
  const company = {id: data.company.id};
  if (expected.office === '/api/me') {
    if (data.id !== Number(expected.actor) || !human(data) || data.officeAdmin !== true ||
        data.passwordChangeRequired === true || data.company.status !== 'ACTIVE') throw new RequestError(403);
    return {id: data.id, officeAdmin:true, status:'ACTIVE', company:{...company,status:'ACTIVE'}};
  }
  if (!Array.isArray(data.applications) || !data.applications.includes('EMS') || !Array.isArray(data.users)) {
    throw new RequestError(403);
  }
  // New staff don't have an identity yet. Project only the package for the role picker.
  if (expected.subject === 'roles') return {company, applications:['EMS'], users:[]};
  const matches = data.users.filter(user => user?.id === Number(expected.subject));
  const user = matches[0], policy = user?.packageAccess;
  if (matches.length !== 1 || !human(user) || user.officeAdmin !== false || user.manageable === false ||
      typeof user.email !== 'string' || typeof user.fullName !== 'string' ||
      !['RESTRICTED','FOLLOW_PACKAGE'].includes(policy?.mode) || !Array.isArray(policy.applications) ||
      policy.applications.some(code => !appCodes.has(code)) ||
      (policy.mode === 'FOLLOW_PACKAGE' && policy.applications.length)) throw new RequestError(403);
  return {company, applications:['EMS'], users:[{id:user.id, email:user.email, fullName:user.fullName,
    status:'ACTIVE', officeAdmin:false,
    packageAccess:{mode:policy.mode, applications:policy.applications.filter(code => code === 'EMS')}}]};
}

function staffLookup(request, enabled, clients) {
  const match = enabled && staffPath.exec(request.url);
  if (!match) return null;
  if (request.method !== 'GET') throw new RequestError(405, 'GET');
  const [, subject, companyId] = match;
  if (BigInt(subject) > maxLong || ![...clients.values()].some(client => String(client.companyId) === companyId)) {
    throw new RequestError(403);
  }
  if (request.headers['transfer-encoding'] ||
      (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
    throw new RequestError(400);
  }
  const authorization = request.headers.authorization;
  if (request.headersDistinct.authorization?.length !== 1) throw new RequestError(401);
  if (!portalClaims(authorization, issuer => [...clients.values()].some(client =>
    client.issuer === issuer && String(client.companyId) === companyId))?.roles?.includes('SUPER_ADMIN')) throw new RequestError(403);
  return {subject, companyId, authorization};
}

function adminResult(access) {
  if (!access || access.active !== true || access.hasSystemAccess !== true || access.platformAdmin !== true ||
      access.companyId !== null || access.actorType !== 'HUMAN' || !positive(access.user?.id) ||
      !Array.isArray(access.user.roles) || !access.user.roles.includes('SUPER_ADMIN')) throw new RequestError(403);
  return {active:true,hasSystemAccess:true,platformAdmin:true,companyId:null,actorType:'HUMAN',
    user:{id:access.user.id,roles:['SUPER_ADMIN']}};
}

function staffResult(result, expected) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.subject !== expected.subject ||
      !positive(result.companyId) || String(result.companyId) !== expected.companyId ||
      typeof result.email !== 'string' || result.email.length > 320 ||
      (result.fullName != null && (typeof result.fullName !== 'string' || result.fullName.length > 512)) ||
      !Array.isArray(result.applications) || result.applications.length > appCodes.size ||
      new Set(result.applications).size !== result.applications.length ||
      !result.applications.every(code => appCodes.has(code))) throw new RequestError(502);
  const {subject, companyId, email, fullName, applications} = result;
  return {subject, companyId, email, fullName, applications};
}

function collect(stream, limit, errorStatus) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function chunk(data) {
      size += data.length;
      if (size > limit) {
        stream.removeListener('data', chunk);
        stream.pause();
        reject(new RequestError(errorStatus));
        return;
      }
      chunks.push(data);
    }
    stream.on('data', chunk);
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('aborted', () => reject(new RequestError(errorStatus)));
    stream.once('error', reject);
  });
}

function forward({transport, hostname, port, agent, servername}, endpoint, body, staff, checkAdmin) {
  return new Promise((resolve, reject) => {
    const headers = staff ? {Authorization: staff.authorization, Accept: 'application/json'} :
      {'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json'};
    if (staff?.office && transport === https) headers['X-Tagtog-Office-Staff'] = staff.companyId + '/' + staff.subject;
    const request = transport.request({hostname, port, path: endpoint, method: staff ? 'GET' : 'POST', agent, servername,
      signal: AbortSignal.timeout(upstreamTimeout), headers}, async response => {
      try {
        if (response.statusCode !== 200) {
          response.destroy();
          const status = [400, 401, 403, 429].includes(response.statusCode) ||
            staff && response.statusCode === 404 ? response.statusCode : 502;
          throw new RequestError(status);
        }
        if (!jsonType.test(response.headers['content-type'] || '') || response.headers['content-encoding']) {
          response.destroy();
          throw new RequestError(502);
        }
        const limit = staff?.office && transport === http ? 2 * 1024 * 1024 : staff || checkAdmin ? 8 * 1024 : responseLimit;
        const bytes = await collect(response, limit, 502);
        const result = JSON.parse(bytes.toString('utf8'));
        if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.hasOwn(result, 'data')) {
          throw new RequestError(502);
        }
        const data = staff?.office ? officeResult(result.data,staff) :
          staff ? staffResult(result.data, staff) : checkAdmin ? adminResult(result.data) : result.data;
        resolve(Buffer.from(JSON.stringify({data})));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.once('error', reject);
    request.end(body);
  });
}

function send(response, status, body, allowedMethod = 'POST') {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': body.length, ...(status === 405 ? {Allow: allowedMethod} : {}),
    ...(status === 200 ? {} : {Connection: 'close'})});
  response.end(body);
}

function createIamBridge(mode, config) {
  if (!['listener', 'relay'].includes(mode) || !config || !validPort(config.port) || !validPort(config.upstreamPort)
      || typeof config.peerName !== 'string' || !peerName.test(config.peerName) || !privateAddress(config.peerAddress)
      || (config.staffUpstreamPort !== undefined &&
        (mode !== 'listener' || config.enableStaffEntitlements !== true || !validPort(config.staffUpstreamPort)))
      || (mode === 'listener' ? !privateAddress(config.host) : config.host !== '127.0.0.1')) {
    throw new Error('Invalid IAM bridge configuration');
  }
  const clients = clientsById(config.clients);
  const ca = readCertificateFile(config.caFile);
  if (!new X509Certificate(ca).ca || ca.toString().match(/-----BEGIN CERTIFICATE-----/g)?.length !== 1) {
    throw new Error('Expected a single dedicated TLS CA');
  }
  const tlsOptions = {ca, cert: readCertificateFile(config.certFile), key: readCertificateFile(config.keyFile, true),
    minVersion: 'TLSv1.2', rejectUnauthorized: true};
  const agentOptions = {keepAlive: true, maxSockets: 48, maxFreeSockets: 12};
  const upstream = mode === 'listener'
    ? {transport: http, hostname: '127.0.0.1', port: config.upstreamPort, agent: new http.Agent(agentOptions)}
    : {transport: https, hostname: config.peerAddress, port: config.upstreamPort, servername: config.peerName,
      agent: new https.Agent({...agentOptions, ...tlsOptions, checkServerIdentity(name, cert) {
        if (cert.subject?.CN !== config.peerName) return new Error('Unexpected bridge server');
        return tls.checkServerIdentity(name, cert);
      }})};
  const staffUpstream = config.staffUpstreamPort === undefined ? upstream : {...upstream, port:config.staffUpstreamPort};
  let active = 0;
  let requests = 0;
  let periodStart = performance.now();
  async function handle(request, response) {
    let admitted = false;
    try {
      if (mode === 'listener' && (request.socket.remoteAddress !== config.peerAddress || !request.socket.authorized
          || request.socket.getPeerCertificate().subject?.CN !== config.peerName)) throw new RequestError(403);
      const staff = staffLookup(request, config.enableStaffEntitlements === true, clients) ||
        (config.enableStaffEntitlements === true && config.enableOfficeStaff === true && officeLookup(request, clients));
      if (!staff) {
        if (!fields.has(request.url)) throw new RequestError(404);
        if (request.method !== 'POST') throw new RequestError(405);
        if (!jsonType.test(request.headers['content-type'] || '') || request.headers['content-encoding']) throw new RequestError(415);
        if (Number(request.headers['content-length']) > requestLimit) throw new RequestError(413);
      }
      const now = performance.now();
      if (now - periodStart >= 10000) { periodStart = now; requests = 0; }
      if (active >= 96 || requests >= 1200) throw new RequestError(429);
      requests++;
      active++;
      admitted = true;
      const payload = staff ? {} : validateBody(request.url, await collect(request, requestLimit, 413), clients, config.enableStaffEntitlements === true);
      const target = staff || payload.checkAdmin ? staffUpstream : upstream;
      send(response, 200, await forward(target, request.url, payload.body, staff, payload.checkAdmin));
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 502;
      send(response, status, Buffer.from('{"error":{"message":"IAM bridge request could not complete."}}'), error.allowedMethod);
    } finally {
      if (admitted) active--;
    }
  }
  const server = mode === 'listener'
    ? https.createServer({...serverOptions, ...tlsOptions, requestCert: true, handshakeTimeout: socketTimeout}, handle)
    : http.createServer(serverOptions, handle);
  server.maxConnections = 192;
  server.maxRequestsPerSocket = 100;
  server.setTimeout(socketTimeout, socket => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('checkContinue', (_request, response) => send(response, 417, Buffer.from('{}')));
  server.on('close', () => upstream.agent.destroy());
  return server;
}

if (require.main === module) {
  try {
    const [mode, configFile] = process.argv.slice(2);
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (process.env.TAGTOG_EMS_OFFICE_STAFF_LOOKUP === 'true') config.enableOfficeStaff = true;
    const server = createIamBridge(mode, config);
    server.on('error', () => { console.error('IAM bridge listener failed.'); process.exitCode = 1; });
    server.listen(config.port, config.host, () => console.log('IAM bridge ready.'));
  } catch {
    console.error('IAM bridge configuration is invalid.');
    process.exitCode = 1;
  }
}

module.exports = {createIamBridge};
