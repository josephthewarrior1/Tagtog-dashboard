'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const scannerPath = '/api/tagtog/scanner-access';
const upstreamUrl = 'https://ems.tagtog.id' + scannerPath;
const jsonType = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const codePattern = /^[A-Za-z0-9_-]{32,256}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const requestLimit = 512;
const responseLimit = 4096;

class BodyTooLarge extends Error {}

function privateIPv4(address) {
  if (net.isIPv4(address)) {
    const [first, second] = address.split('.').map(Number);
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168)) return address;
  }
  throw new Error('Expected an exact private IPv4 address');
}

function scopeRelayConfig(env) {
  const bind = privateIPv4(env.PORTAL_EMS_SCOPE_BIND);
  const source = privateIPv4(env.TARGET_IPV4);
  const port = Number(env.PORTAL_EMS_SCOPE_PORT);
  if (bind === source) throw new Error('The relay and its source must have different IPv4 addresses');
  if (!/^[1-9][0-9]{3,4}$/.test(env.PORTAL_EMS_SCOPE_PORT) || port < 1024 || port > 65535) {
    throw new Error('Expected an unprivileged scope relay port');
  }
  return {bind, source, port};
}

async function readJson(message, limit) {
  const length = message.headers['content-length'];
  if (length !== undefined && Number(length) > limit) throw new BodyTooLarge();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of message.iterator({destroyOnReturn: false})) {
    bytes += chunk.length;
    if (bytes > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks)));
}

function reply(res, status, data = null) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  res.end(JSON.stringify({data, error: data === null ? {message: 'Akses scanner tidak tersedia.'} : null}));
}

function forward(credentials, request) {
  const body = Buffer.from(JSON.stringify(credentials));
  return new Promise((resolve, reject) => {
    const client = request(upstreamUrl, {
      method: 'POST',
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      agent: false,
      signal: AbortSignal.timeout(3000),
      headers: {Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': body.length},
    }, async incoming => {
      try {
        const status = incoming.statusCode;
        if (status !== 200 && !(status >= 400 && status <= 599)) throw new Error('Unexpected upstream status');
        if (!jsonType.test(incoming.headers['content-type'] || '')) throw new Error('Expected upstream JSON');
        const value = await readJson(incoming, responseLimit);
        if (status !== 200) return resolve({status});
        const {scope, canManageEms} = value?.data || {};
        if (!['SCANNER', 'WORKSPACE'].includes(scope) ||
            (canManageEms !== undefined && typeof canManageEms !== 'boolean')) {
          throw new Error('Invalid upstream scope');
        }
        resolve({status, data: canManageEms === undefined ? {scope} : {scope, canManageEms}});
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    client.once('error', reject);
    client.end(body);
  });
}

function createScopeRelay({source}, request = https.request) {
  const server = http.createServer({
    headersTimeout: 3000,
    requestTimeout: 5000,
    connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    if (req.url !== scannerPath) return reply(res, 404);
    if (req.method !== 'POST') return reply(res, 405);
    if (['authorization', 'cookie', 'origin', 'sec-fetch-site'].some(name => req.headers[name] !== undefined)) {
      return reply(res, 403);
    }
    if (!jsonType.test(req.headers['content-type'] || '') || req.headers['content-encoding'] !== undefined) {
      return reply(res, 415);
    }
    let body;
    try {
      body = await readJson(req, requestLimit);
    } catch (error) {
      return reply(res, error instanceof BodyTooLarge ? 413 : 400);
    }
    if (!body || Object.keys(body).length !== 2 ||
        typeof body.code !== 'string' || !codePattern.test(body.code) ||
        typeof body.codeVerifier !== 'string' || !verifierPattern.test(body.codeVerifier)) {
      return reply(res, 400);
    }
    try {
      const upstream = await forward({code: body.code, codeVerifier: body.codeVerifier}, request);
      return reply(res, upstream.status, upstream.data);
    } catch {
      return reply(res, 502);
    }
  });

  server.on('connection', socket => {
    if (socket.remoteAddress !== source) socket.destroy();
  });
  return server;
}

if (require.main === module) {
  const config = scopeRelayConfig(process.env);
  createScopeRelay(config).listen(config.port, config.bind);
}

module.exports = {createScopeRelay, scopeRelayConfig};
