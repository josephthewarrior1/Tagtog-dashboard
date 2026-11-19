'use strict';
// AI credentials are independent of human passwords and of the provider API key.
const crypto = require('node:crypto');
class AiHttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new AiHttpError(status, code, message); };
const positive = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function createAiHttp({settings, catalog, iamOrigin, fetch, service, clock = Date.now}) {
  const credentials = settings?.credentials || [];
  const ids = new Set();
  for (const item of credentials) {
    if (!item || !/^[A-Za-z0-9_-]{8,80}$/.test(item.keyId || '') || ids.has(item.keyId)
      || !/^[A-Za-z0-9_-]{43,128}$/.test(item.secret || '') || !positive(item.companyId)
      || !uuid(item.datasetId) || typeof item.clientSecret !== 'string' || item.clientSecret.length < 20
      || !catalog.some(app => app.id === 'pms' && app.companyId === item.companyId && app.clientId === item.clientId))
      throw new Error('Invalid scoped PMS AI credential');
    ids.add(item.keyId);
  }
  const nonces = new Map();
  async function readSigned(request, pathname) {
    if (!service) fail(503, 'AI_UNCONFIGURED', 'AI TAGTOG belum dikonfigurasi.');
    if (request.method !== 'POST') fail(405, 'AI_METHOD', 'Gunakan POST.');
    if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) fail(415, 'AI_JSON', 'Gunakan JSON.');
    const keyId = request.headers['x-tagtog-ai-key-id'];
    const timestamp = request.headers['x-tagtog-ai-timestamp'];
    const nonce = request.headers['x-tagtog-ai-nonce'];
    const signature = request.headers['x-tagtog-ai-signature'];
    const credential = credentials.find(item => item.keyId === keyId);
    const now = clock();
    if (!credential || !/^\d{10,11}$/.test(timestamp || '') || Math.abs(now - Number(timestamp) * 1000) > 60000
      || !uuid(nonce) || !/^[a-f0-9]{64}$/.test(signature || '')) fail(401, 'AI_MACHINE_AUTH', 'Koneksi bot tidak sah.');
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 524288) fail(413, 'AI_BODY_LIMIT', 'Konteks AI terlalu besar.'); chunks.push(chunk); }
    const raw = Buffer.concat(chunks);
    const signed = `${timestamp}\n${nonce}\nPOST\n${pathname}\n${digest(raw)}`;
    const expected = crypto.createHmac('sha256', credential.secret).update(signed).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) fail(401, 'AI_MACHINE_AUTH', 'Koneksi bot tidak sah.');
    for (const [key, expires] of nonces) if (expires <= now) nonces.delete(key);
    const replayKey = keyId + ':' + nonce;
    if (nonces.has(replayKey)) fail(409, 'AI_NONCE_REPLAY', 'Permintaan koneksi sudah digunakan.');
    if (nonces.size >= 10000) fail(429, 'AI_NONCE_LIMIT', 'Koneksi bot sedang sibuk.');
    nonces.set(replayKey, now + 125000);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { fail(400, 'AI_JSON', 'JSON tidak valid.'); }
    if (!body || Array.isArray(body) || body.app !== 'PMS' || body.companyId !== credential.companyId
      || body.datasetId !== credential.datasetId || !/^[1-9]\d{0,15}$/.test(String(body.iamUserId || ''))
      || !Number.isSafeInteger(Number(body.iamUserId)) || !positive(body.nativeUserId)
      || typeof body.ssoSessionId !== 'string' || body.ssoSessionId.length < 16 || body.ssoSessionId.length > 128)
      fail(403, 'AI_IDENTITY_SCOPE', 'Identitas bot tidak sesuai dengan kantor PMS.');
    let response, current;
    try {
      response = await fetch(iamOrigin + '/api/sso/check', {method: 'POST', headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({clientId: credential.clientId, clientSecret: credential.clientSecret, subject: String(body.iamUserId), ssoSessionId: body.ssoSessionId}),
        signal: AbortSignal.timeout(8000), redirect: 'error'});
      if (response.ok) { const value = await response.json(); current = value?.data; }
    } catch { fail(503, 'AI_IAM_UNAVAILABLE', 'Verifikasi sesi TAGTOG sedang tidak tersedia.'); }
    if (!response.ok) fail(response.status >= 500 ? 503 : 401, 'AI_SSO_INACTIVE', 'Sesi TAGTOG tidak aktif. Login kembali.');
    if (current?.active !== true || current.actorType !== 'HUMAN' || current.hasSystemAccess !== true
      || current.companyId !== credential.companyId || String(current.user?.id) !== String(body.iamUserId)) fail(403, 'AI_SSO_SCOPE', 'Akun atau paket PMS tidak mengizinkan AI.');
    return {body, identity: {companyId: credential.companyId, datasetId: credential.datasetId, app: 'PMS', iamUserId: String(body.iamUserId)}};
  }
  async function internal(request, pathname) {
    if (!['/api/internal/ai/pms/chat', '/api/internal/ai/pms/status'].includes(pathname)) fail(404, 'AI_ROUTE', 'Endpoint AI tidak ditemukan.');
    const {body, identity} = await readSigned(request, pathname);
    if (pathname.endsWith('/status')) return service.status(identity.companyId, identity.iamUserId);
    if (!uuid(body.requestId) || !/^[a-f0-9]{64}$/.test(body.fingerprint || '')) fail(400, 'AI_REQUEST_ID', 'Identitas permintaan AI tidak valid.');
    return service.infer(identity, {requestId: body.requestId, fingerprint: body.fingerprint, messages: body.messages});
  }
  async function admin(route, method, body, session, iam) {
    if (!service) fail(503, 'AI_UNCONFIGURED', 'AI TAGTOG belum dikonfigurasi.');
    const actor = {actorId: String(session.user.id)};
    if (route === '/ai/provider') {
      if (method === 'GET') return service.getProvider();
      if (method === 'PATCH') return service.updateProvider(body, actor);
      fail(405, 'AI_METHOD', 'Metode tidak tersedia.');
    }
    const review = route.match(/^\/ai\/companies\/([1-9]\d*)\/requests\/([a-f0-9-]{36})\/reconcile$/i);
    if (review && method === 'POST') {
      const companyId=Number(review[1]),userId=Number(body?.iamUserId);
      if(!positive(companyId)||!positive(userId)||!uuid(review[2]))fail(400,'AI_REVIEW_ID','Identitas pemeriksaan tidak valid.');
      const company=await iam(session,'/api/companies/'+companyId),user=await iam(session,'/api/users/'+userId);
      if(company?.id!==companyId||user?.company?.id!==companyId)fail(403,'AI_MEMBER_SCOPE','Pilih akun anggota company yang sama.');
      const {iamUserId,...patch}=body;
      return service.reconcile(companyId,String(userId),review[2],patch,actor);
    }
    const match = route.match(/^\/ai\/companies\/([1-9]\d*)(?:\/(history|users)(?:\/([1-9]\d*))?)?$/);
    if (!match || !positive(Number(match[1]))) fail(404, 'AI_ROUTE', 'Endpoint AI tidak ditemukan.');
    const companyId = Number(match[1]);
    const company = await iam(session, '/api/companies/' + companyId);
    if (company?.id !== companyId) fail(404, 'AI_COMPANY', 'Company tidak ditemukan.');
    if (match[2] === 'users' && match[3] && method === 'PATCH') {
      const userId = Number(match[3]);
      if (!positive(userId)) fail(400, 'AI_USER', 'Akun tidak valid.');
      const user = await iam(session, '/api/users/' + userId);
      if (user?.company?.id !== companyId || user.platformAdmin === true) fail(403, 'AI_MEMBER_SCOPE', 'Pilih akun anggota company yang sama.');
      return service.updateUser(companyId, String(userId), body, actor);
    }
    if (match[2] === 'history' && !match[3] && method === 'GET') {
      return service.history(companyId);
    }
    if (match[2]) fail(405, 'AI_METHOD', 'Metode tidak tersedia.');
    if (method === 'GET') return service.getCompany(companyId);
    if (method === 'PATCH') return service.updateCompany(companyId, body, actor);
    fail(405, 'AI_METHOD', 'Metode tidak tersedia.');
  }
  return {internal, admin};
}
module.exports = {createAiHttp, AiHttpError};
