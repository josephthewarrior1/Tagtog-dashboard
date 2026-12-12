'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {timingSafeEqual, X509Certificate} = require('node:crypto');

const companyPath = '/api/directory/companies';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tls13 = {minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', rejectUnauthorized: true};

function header(req, name) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) count++;
  }
  return count === 1 ? req.headers[name] : undefined;
}

function sameKey(a, b) {
  return typeof a === 'string' && /^[a-f0-9]{64}$/.test(a) &&
    typeof b === 'string' && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function boothRoute(req, companyId) {
  if (req.method !== 'GET' || typeof req.url !== 'string' || req.url.length > 2100 || /[#\\]/.test(req.url) ||
      header(req, 'x-tagtog-directory-company-id') !== String(companyId) || req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) return;
  const index = req.url.indexOf('?');
  const route = index < 0 ? req.url : req.url.slice(0, index);
  if (route.startsWith(companyPath + '/') && uuid.test(route.slice(companyPath.length + 1)) && index < 0) {
    return {url: route, detail: true, limit: 1};
  }
  if (route !== companyPath || index < 0) return;
  const params = new URLSearchParams(req.url.slice(index + 1));
  if (params.size !== 2 || params.getAll('q').length !== 1 || params.getAll('limit').length !== 1) return;
  const q = params.get('q');
  const limit = params.get('limit');
  if (q.length > 160 || /[\u0000-\u001f\u007f]/.test(q) || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) return;
  return {url: companyPath + '?' + new URLSearchParams({q, limit}), limit: Number(limit), detail: false};
}

function reply(res, status, body) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
  res.end(JSON.stringify(body));
}

function company(row) {
  if (!row || typeof row.id !== 'string' || !uuid.test(row.id) ||
      typeof row.displayName !== 'string' || row.displayName.length > 1000) throw Error('Invalid Directory profile');
  return {id: row.id, displayName: row.displayName};
}

function companyResponse(body, route) {
  if (route.detail) return company(body);
  if (!Array.isArray(body?.companies) || body.companies.length > route.limit) throw Error('Invalid Directory list');
  return {companies: body.companies.map(company)};
}

function forward(target, companyId, credential, route, res) {
  const client = target.cert ? https : http;
  const unavailable = () => reply(res, 503, {error: 'DirectoryUnavailable'});
  const req = client.request({...target, method: 'GET', path: route.url, timeout: 3200,
    headers: {Accept: 'application/json', 'X-TAGTOG-Directory-Company-Id': String(companyId), ...credential},
  }, upstream => {
    if (upstream.statusCode !== 200) {
      upstream.resume();
      if (upstream.statusCode === 404) reply(res, 404, {error: 'CompanyNotFound'});
      else if (upstream.statusCode === 403) reply(res, 403, {error: 'DirectoryAccessDenied'});
      else unavailable();
      return;
    }
    const chunks = [];
    let bytes = 0;
    upstream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= 65536) chunks.push(chunk);
      else { upstream.destroy(); unavailable(); }
    });
    upstream.on('error', unavailable);
    upstream.on('end', () => {
      try { reply(res, 200, companyResponse(JSON.parse(Buffer.concat(chunks).toString('utf8')), route)); }
      catch { unavailable(); }
    });
  });
  req.on('error', unavailable);
  req.on('timeout', () => req.destroy());
  req.end();
}

function privateAddress(value) {
  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return value;
  }
  throw new Error('A private IPv4 address is required');
}

function port(value) {
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw Error('Expected an unprivileged port');
  return value;
}

function peerName(value) {
  if (typeof value !== 'string' || value.length > 253 || !value.includes('.') || net.isIP(value) ||
      !value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw Error('Expected an exact peer DNS name');
  }
  return value;
}

function exactCertificateName(name, certificate) {
  try {
    if (new X509Certificate(certificate.raw).checkHost(name, {subject: 'never', wildcards: false}) === name) return;
  } catch {}
  return Error('Unexpected peer certificate');
}

function configForRole(role, config) {
  if (!Number.isSafeInteger(config.companyId) || config.companyId < 1) throw Error('Expected one authorized office');
  const base = {role, companyId: config.companyId, port: port(config.listenPort), targetPort: port(config.targetPort)};
  if (role === 'source') return {...base, host: '127.0.0.1', target: privateAddress(config.targetIp), peer: peerName(config.peerDns)};
  if (role === 'server') return {...base, host: privateAddress(config.listenIp), target: privateAddress(config.targetIp),
    source: privateAddress(config.sourceIp), peer: peerName(config.peerDns)};
  if (role === 'sidecar') return {...base, host: privateAddress(config.listenIp), target: '127.0.0.1'};
  throw Error('Expected relay mode source, server, or sidecar');
}

function buildRelay(cfg, read) {
  const key = cfg.role === 'server' ? undefined : JSON.parse(read('directory-settings')).readKey;
  const token = cfg.role === 'source' ? undefined : read('local-secret').toString('utf8').trim();
  if ((cfg.role !== 'server' && !sameKey(key, key)) || (cfg.role !== 'source' && !sameKey(token, token))) {
    throw Error('Missing relay credential');
  }
  const target = {host: cfg.target, port: cfg.targetPort};
  let credential = {};
  let authorized;
  let serverTls;
  if (cfg.role === 'source') {
    Object.assign(target, tls13, {ca: read('ca.pem'), cert: read('client.pem'), key: read('client.key'), servername: cfg.peer,
      checkServerIdentity: exactCertificateName});
    authorized = req => req.socket.remoteAddress === '127.0.0.1' && sameKey(header(req, 'x-tagtog-directory-read'), key);
  } else if (cfg.role === 'server') {
    serverTls = {...tls13, requestCert: true, ca: read('ca.pem'), cert: read('server.pem'), key: read('server.key')};
    credential = {'X-Directory-Local-Read': token};
    authorized = req => req.socket.authorized && req.socket.remoteAddress === cfg.source &&
      !exactCertificateName(cfg.peer, req.socket.getPeerCertificate());
  } else {
    credential = {'X-TAGTOG-Directory-Read': key};
    authorized = req => sameKey(header(req, 'x-directory-local-read'), token);
  }
  function handle(req, res) {
    const route = boothRoute(req, cfg.companyId);
    if (!route || !authorized(req)) return reply(res, 403, {error: 'DirectoryAccessDenied'});
    forward(target, cfg.companyId, credential, route, res);
  }
  const listener = serverTls ? https.createServer(serverTls, handle) : http.createServer(handle);
  if (cfg.role === 'sidecar') listener.once('listening', () => {
    // Docker can leave this process in the old network after Portal restarts.
    const {address} = listener.address();
    let missing = false;
    const timer = setInterval(() => {
      const present = Object.values(os.networkInterfaces()).flat().some(i => i.address === address);
      if (!present && missing) {
        console.error('Booth directory interface lost. Closing sidecar for restart.');
        listener.close();
      }
      missing = !present;
    }, 10000);
    listener.once('close', () => clearInterval(timer));
  });
  listener.headersTimeout = 4000;
  listener.requestTimeout = 5500;
  listener.keepAliveTimeout = 1200;
  listener.maxHeadersCount = 28;
  return listener;
}

if (require.main === module) {
  const [role, configFile] = process.argv.slice(2);
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (!configFile || !credentials) throw Error('Provide a relay configuration file and CREDENTIALS_DIRECTORY');
  const cfg = configForRole(role, JSON.parse(fs.readFileSync(configFile, 'utf8')));
  const listener = buildRelay(cfg, name => fs.readFileSync(path.join(credentials, name)));
  listener.listen(cfg.port, cfg.host);
}

module.exports = {configForRole, boothRoute, companyResponse, buildRelay};
