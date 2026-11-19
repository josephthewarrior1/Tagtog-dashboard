'use strict';

// Private, append-preserving local metering ledger. Authentication and live IAM
// membership checks belong to the HTTP adapter; only trusted identities enter here.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_TOKENS = 1_000_000_000_000;
const MAX_REQUESTS = 10000;
const MAX_STATE_BYTES = 128 * 1024 * 1024;
const mutexes = new Map();
const clone = value => JSON.parse(JSON.stringify(value));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

class AiQuotaError extends Error {
  constructor(status, code, message) { super(message); this.name = 'AiQuotaError'; this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new AiQuotaError(status, code, message); };
function integer(value, name, max = MAX_TOKENS) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail(400, 'INVALID_INPUT', `${name} harus bilangan bulat 0–${max}.`);
  return value;
}
function id(value, name) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^[1-9]\d{0,14}$/.test(String(value)) || !Number.isSafeInteger(Number(value))) fail(400, 'INVALID_INPUT', `${name} tidak valid.`);
  return Number(value);
}
function boolean(value, name) { if (typeof value !== 'boolean') fail(400, 'INVALID_INPUT', `${name} harus true atau false.`); return value; }
function object(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'INVALID_INPUT', 'Format permintaan tidak valid.'); return value; }
function fields(value, allowed) { object(value); for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(400, 'INVALID_INPUT', `Field ${key} tidak didukung.`); }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } }
function endpoint(value) {
  if (typeof value !== 'string' || value.length > 500) fail(400, 'INVALID_PROVIDER', 'Endpoint AI tidak valid.');
  let url; try { url = new URL(value); } catch { fail(400, 'INVALID_PROVIDER', 'Endpoint AI tidak valid.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) fail(400, 'INVALID_PROVIDER', 'Endpoint wajib HTTPS, atau loopback yang diizinkan konfigurasi server.');
  return url.href.replace(/\/$/, '');
}

function createAiQuotaService(options = {}) {
  if (!options.stateDirectory || !path.isAbsolute(options.stateDirectory)) throw new Error('AI quota needs an absolute private stateDirectory.');
  const directory = path.resolve(options.stateDirectory);
  const stateFile = path.join(directory, 'ai-quota-state.json');
  const keyFile = path.join(directory, 'ai-quota-vault.key');
  const lockDirectory = path.join(directory, 'ai-quota-locks');
  const allowed = new Set((options.allowedBaseUrls || ['http://127.0.0.1:8642/v1']).map(endpoint));
  if (!allowed.size) throw new Error('AI endpoint allowlist is empty.');
  const initialEndpoint = endpoint(options.defaultBaseUrl || [...allowed][0]);
  if (!allowed.has(initialEndpoint)) throw new Error('Default AI endpoint is not allowlisted.');
  const fetcher = options.fetch || globalThis.fetch;
  const clock = options.clock || (() => new Date());
  const processAlive = options.isProcessAlive || alive;
  const timeoutMs = options.requestTimeoutMs ?? 90000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 120000) throw new Error('Invalid AI timeout.');
  const instanceId = crypto.randomUUID();
  let prepared;

  function now() { const value = new Date(clock()); if (!Number.isFinite(value.getTime())) throw new Error('Invalid AI clock.'); return value; }
  function iso() { return now().toISOString(); }
  function period() { return new Date(now().getTime() + 7 * 3600000).toISOString().slice(0, 7); }
  function defaultState() { return {schemaVersion: 1, provider: {revision: 0, configured: false, enabled: false, protocol: 'hermes-metered', baseUrl: initialEndpoint, model: 'hermes-agent', maxInputTokens: 0, maxOutputTokens: 0, encryptedApiKey: null, updatedAt: null}, companies: {}, requests: {}, audit: []}; }
  function defaultCompany(companyId) { return {companyId, revision: 0, enabled: false, monthlyTokenLimit: 0, defaultUserTokenLimit: 0, users: {}, updatedAt: null}; }
  function company(state, companyId) { return state.companies[String(companyId)] || defaultCompany(companyId); }

  async function safeFile(file, optional = false) {
    try { const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe private AI file.'); return stat; }
    catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  }
  async function prepare() {
    if (!prepared) prepared = (async () => {
      await fs.mkdir(directory, {recursive: true, mode: 0o700});
      const stat = await fs.lstat(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe private AI directory.');
      await fs.mkdir(lockDirectory, {recursive: true, mode: 0o700});
      const lockStat = await fs.lstat(lockDirectory); if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) throw new Error('Unsafe AI lock directory.');
    })();
    return prepared;
  }
  async function atomic(file, value) {
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(value); await handle.sync(); await handle.close(); handle = null;
      // Windows readers/antivirus may briefly deny replacement. Keep the old
      // snapshot intact and retry the atomic rename; never delete it first.
      await retryFileOperation(() => fs.rename(temporary, file));
    } finally { if (handle) await handle.close().catch(() => {}); await retryFileOperation(() => fs.unlink(temporary)).catch(() => {}); }
  }
  async function retryFileOperation(action) {
    const deadline = Date.now() + 3000;
    while (true) {
      try { return await action(); }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() >= deadline) throw error;
        await delay(10);
      }
    }
  }
  // Lamport's bakery lock uses one ticket per contender. Dead-owner tickets are
  // ignored, never unlinked by another contender, avoiding stale-lock takeover races.
  async function fileLock(action) {
    await prepare();
    const token = `${process.pid}-${crypto.randomUUID()}`;
    const ticketFile = path.join(lockDirectory, `${token}.json`);
    const deadline = Date.now() + (options.lockTimeoutMs ?? 10000);
    const ticket = {pid: process.pid, token, choosing: true, number: 0};
    await fs.writeFile(ticketFile, JSON.stringify(ticket), {flag: 'wx', mode: 0o600});
    async function readTicket(file) {
      try {
        const data = JSON.parse(await fs.readFile(path.join(lockDirectory, file), 'utf8'));
        if (!Number.isInteger(data.pid) || data.pid <= 0 || typeof data.token !== 'string' || typeof data.choosing !== 'boolean' || !Number.isSafeInteger(data.number) || data.number < 0 || `${data.token}.json` !== file) throw new Error('Invalid ticket');
        return processAlive(data.pid) ? data : null;
      } catch (error) { if (error.code === 'ENOENT') return null; return {choosing: true, invalid: true}; }
    }
    async function tickets() { return (await fs.readdir(lockDirectory)).filter(name => /^\d+-[a-f0-9-]+\.json$/.test(name)); }
    async function pause() { if (Date.now() >= deadline) fail(503, 'LEDGER_BUSY', 'Pencatatan AI sedang sibuk. Coba lagi dengan requestId yang sama.'); await delay(10); }
    try {
      let maximum = 0;
      for (const file of await tickets()) { if (file === `${token}.json`) continue; const other = await readTicket(file); if (other && !other.invalid) maximum = Math.max(maximum, other.number); }
      if (maximum >= Number.MAX_SAFE_INTEGER - 1) fail(503, 'LEDGER_BUSY', 'Nomor penguncian AI perlu diperiksa.');
      ticket.choosing = false; ticket.number = maximum + 1;
      await atomic(ticketFile, JSON.stringify(ticket));
      for (const file of await tickets()) {
        if (file === `${token}.json`) continue;
        while (true) {
          const other = await readTicket(file);
          if (!other) break;
          if (other.choosing || other.invalid) { await pause(); continue; }
          if (other.number > 0 && (other.number < ticket.number || (other.number === ticket.number && other.token < token))) { await pause(); continue; }
          break;
        }
      }
      return await action();
    } finally { await retryFileOperation(() => fs.unlink(ticketFile)).catch(error => { if (error.code !== 'ENOENT') fail(503, 'LEDGER_BUSY', 'Penguncian ledger AI perlu diperiksa.'); }); }
  }
  async function locked(action) {
    const preceding = mutexes.get(directory) || Promise.resolve();
    let release; const own = new Promise(resolve => { release = resolve; });
    const chain = preceding.catch(() => {}).then(() => own); mutexes.set(directory, chain);
    await preceding.catch(() => {});
    try { return await fileLock(action); }
    finally { release(); if (mutexes.get(directory) === chain) mutexes.delete(directory); }
  }
  async function readState() {
    const stat = await safeFile(stateFile, true); if (!stat) return defaultState();
    if (stat.size > MAX_STATE_BYTES) fail(503, 'LEDGER_CAPACITY', 'Ledger AI perlu diarsipkan sebelum menerima pemakaian baru.');
    let state; try { state = JSON.parse(await fs.readFile(stateFile, 'utf8')); } catch { fail(503, 'LEDGER_INVALID', 'Ledger AI tidak dapat dibaca; pemakaian dihentikan.'); }
    try { validateState(state); } catch { fail(503, 'LEDGER_INVALID', 'Struktur ledger AI tidak valid; pemakaian dihentikan.'); }
    if (state.provider.encryptedApiKey && !(await safeFile(keyFile, true))) fail(503, 'VAULT_UNAVAILABLE', 'Kunci enkripsi AI tidak tersedia.');
    return state;
  }
  function validateState(state) {
    object(state); if (state.schemaVersion !== 1) throw new Error('Version');
    const p = object(state.provider); object(state.companies); object(state.requests);
    integer(p.revision, 'revision'); boolean(p.enabled, 'enabled'); integer(p.maxInputTokens, 'input', 1000000); integer(p.maxOutputTokens, 'output', 100000);
    if (p.protocol !== 'hermes-metered' || typeof p.model !== 'string' || !/^[A-Za-z0-9_.:/-]{1,120}$/.test(p.model) || endpoint(p.baseUrl) !== p.baseUrl || !Array.isArray(state.audit)) throw new Error('Provider');
    if (p.encryptedApiKey !== null) {
      const encrypted = object(p.encryptedApiKey);
      if (encrypted.version !== 1 || typeof encrypted.iv !== 'string' || typeof encrypted.tag !== 'string' || typeof encrypted.ciphertext !== 'string' || Buffer.from(encrypted.iv, 'base64').length !== 12 || Buffer.from(encrypted.tag, 'base64').length !== 16) throw new Error('Ciphertext');
    }
    if (p.enabled && (!p.encryptedApiKey || !p.maxInputTokens || !p.maxOutputTokens)) throw new Error('Enabled provider without admission policy');
    for (const [key, c] of Object.entries(state.companies)) {
      if (String(id(c.companyId, 'companyId')) !== key) throw new Error('Company');
      integer(c.revision, 'revision'); boolean(c.enabled, 'enabled'); integer(c.monthlyTokenLimit, 'company limit'); integer(c.defaultUserTokenLimit, 'user limit'); object(c.users);
      for (const [userKey, u] of Object.entries(c.users)) { if (String(id(u.iamUserId, 'userId')) !== userKey) throw new Error('User'); boolean(u.enabled, 'enabled'); integer(u.monthlyTokenLimit, 'user limit'); }
    }
    for (const [key, r] of Object.entries(state.requests)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !/^[a-f0-9]{64}$/.test(r.fingerprint) || !['DISPATCHING', 'SETTLED', 'UNKNOWN', 'OVERRUN', 'RELEASED'].includes(r.status) || !/^\d{4}-\d{2}$/.test(r.period)) throw new Error('Request');
      id(r.companyId, 'companyId'); id(r.iamUserId, 'userId'); integer(r.reservedTokens, 'reserved'); integer(r.reservedInputTokens, 'input'); integer(r.reservedOutputTokens, 'output');
      if (r.reservedTokens !== r.reservedInputTokens + r.reservedOutputTokens || r.app !== 'PMS' || typeof r.datasetId !== 'string' || typeof r.requestId !== 'string' || !Number.isFinite(Date.parse(r.createdAt)) || !Number.isFinite(Date.parse(r.updatedAt))) throw new Error('Request');
      if (r.usage !== null) usage(r.usage);
      if (['SETTLED', 'OVERRUN'].includes(r.status) && r.usage === null) throw new Error('Usage');
      if (r.status === 'DISPATCHING' && (!Number.isSafeInteger(r.ownerPid) || r.ownerPid <= 0 || !Number.isFinite(Date.parse(r.expiresAt)))) throw new Error('Owner');
      if (r.overrunTokens !== undefined) integer(r.overrunTokens, 'overrun');
    }
  }
  async function save(state) {
    const data = JSON.stringify(state);
    if (Buffer.byteLength(data) > MAX_STATE_BYTES) fail(503, 'LEDGER_CAPACITY', 'Ledger AI penuh; pemakaian dihentikan.');
    await atomic(stateFile, data);
  }
  function audit(state, type, actor = {}, extra = {}) {
    const entry = {at: iso(), type, ...extra};
    if (actor.actorId !== undefined) entry.actorId = id(actor.actorId, 'actorId');
    state.audit.push(entry);
    // Request identities and charges are never pruned; only this auxiliary log is bounded.
    if (state.audit.length > 2000) state.audit.splice(0, state.audit.length - 2000);
  }
  function recover(state) {
    let changed = false;
    for (const request of Object.values(state.requests)) {
      if (request.status !== 'DISPATCHING') continue;
      if (!processAlive(request.ownerPid) || Date.parse(request.expiresAt) <= now().getTime()) {
        request.status = 'UNKNOWN'; request.errorCode = 'EXECUTION_UNKNOWN'; request.updatedAt = iso(); changed = true;
        audit(state, 'REQUEST_RECOVERED', {}, {companyId: request.companyId, iamUserId: request.iamUserId, requestId: request.requestId, errorCode: request.errorCode});
      }
    }
    return changed;
  }
  async function read(action) { return locked(async () => { const state = await readState(); if (recover(state)) await save(state); return action(state); }); }
  function revision(actual, expected) { integer(expected, 'expectedRevision'); if (actual !== expected) fail(409, 'REVISION_CONFLICT', 'Pengaturan sudah berubah. Muat ulang sebelum menyimpan.'); }
  function publicProvider(provider) {
    const {encryptedApiKey, ...value} = provider;
    return {...value, configured: !!encryptedApiKey, metering: 'reported-usage', spendCapGuaranteed: false};
  }
  async function vaultKey(existingCipher) {
    let stat = await safeFile(keyFile, true);
    if (!stat) {
      if (existingCipher) fail(503, 'VAULT_UNAVAILABLE', 'Kunci enkripsi AI tidak tersedia.');
      await fs.writeFile(keyFile, crypto.randomBytes(32), {flag: 'wx', mode: 0o600}); stat = await safeFile(keyFile);
    }
    if (stat.size !== 32) fail(503, 'VAULT_UNAVAILABLE', 'Kunci enkripsi AI tidak valid.');
    return fs.readFile(keyFile);
  }
  async function encrypt(secret, existingCipher) {
    const key = await vaultKey(existingCipher), iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from('tagtog-ai-provider-v1'));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]); key.fill(0);
    return {version: 1, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')};
  }
  async function decrypt(ciphertext) {
    try {
      const key = await vaultKey(ciphertext);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ciphertext.iv, 'base64')); decipher.setAAD(Buffer.from('tagtog-ai-provider-v1')); decipher.setAuthTag(Buffer.from(ciphertext.tag, 'base64'));
      const secret = Buffer.concat([decipher.update(Buffer.from(ciphertext.ciphertext, 'base64')), decipher.final()]).toString('utf8'); key.fill(0); return secret;
    } catch { fail(503, 'VAULT_UNAVAILABLE', 'API key AI tidak dapat dibuka.'); }
  }
  function policyUser(c, userId) { return c.users[String(userId)] || {iamUserId: userId, enabled: true, monthlyTokenLimit: c.defaultUserTokenLimit}; }
  function totals(state, companyId, userId, cycle = period()) {
    let usedTokens = 0, reservedTokens = 0, debtTokens = 0, needsReview = false;
    for (const request of Object.values(state.requests)) {
      if (request.companyId !== companyId || (userId !== undefined && request.iamUserId !== userId)) continue;
      if (['UNKNOWN', 'OVERRUN'].includes(request.status)) needsReview = true;
      if (request.status === 'OVERRUN') debtTokens += request.overrunTokens || 0;
      if (request.period !== cycle) continue;
      if (['SETTLED', 'OVERRUN'].includes(request.status)) usedTokens += request.usage?.totalTokens || 0;
      if (['DISPATCHING', 'UNKNOWN'].includes(request.status)) reservedTokens += request.reservedTokens;
    }
    return {usedTokens, reservedTokens, debtTokens, needsReview};
  }
  function budget(state, c, userId) {
    const limit = userId === undefined ? c.monthlyTokenLimit : policyUser(c, userId).monthlyTokenLimit;
    const value = totals(state, c.companyId, userId);
    return {...value, remainingTokens: Math.max(0, limit - value.usedTokens - value.reservedTokens)};
  }
  function recent(state, companyId, limit = 30) {
    return Object.values(state.requests).filter(request => request.companyId === companyId).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.requestId.localeCompare(a.requestId)).slice(0, limit).map(request => ({requestId: request.requestId, iamUserId: request.iamUserId, app: request.app, status: request.status, period: request.period, reservedTokens: ['DISPATCHING', 'UNKNOWN'].includes(request.status) ? request.reservedTokens : 0, usage: request.usage || null, overrunTokens: request.overrunTokens || 0, createdAt: request.createdAt, updatedAt: request.updatedAt, errorCode: request.errorCode || null}));
  }
  function publicCompany(state, companyId) {
    const c = company(state, companyId);
    return {companyId, revision: c.revision, enabled: c.enabled, monthlyTokenLimit: c.monthlyTokenLimit, defaultUserTokenLimit: c.defaultUserTokenLimit, users: Object.values(c.users).sort((a, b) => a.iamUserId - b.iamUserId).map(user => ({...user, usage: budget(state, c, user.iamUserId)})), updatedAt: c.updatedAt, period: period(), timezone: 'Asia/Jakarta', usage: budget(state, c), recentRequests: recent(state, companyId)};
  }
  function quotaStatus(state, companyId, userId) {
    const c = company(state, companyId), u = policyUser(c, userId), provider = state.provider;
    const companyBudget = budget(state, c), userBudget = budget(state, c, userId);
    let reason = null;
    if (!provider.enabled || !provider.encryptedApiKey) reason = 'PROVIDER_DISABLED';
    else if (!c.enabled) reason = 'COMPANY_AI_DISABLED';
    else if (!u.enabled) reason = 'USER_AI_DISABLED';
    else if (companyBudget.needsReview) reason = 'RECONCILIATION_REQUIRED';
    else if (c.monthlyTokenLimit === 0 || u.monthlyTokenLimit === 0 || companyBudget.remainingTokens < provider.maxInputTokens + provider.maxOutputTokens || userBudget.remainingTokens < provider.maxInputTokens + provider.maxOutputTokens) reason = 'QUOTA_EXCEEDED';
    return {companyId, iamUserId: userId, period: period(), timezone: 'Asia/Jakarta', available: reason === null, reason, provider: {enabled: provider.enabled, configured: !!provider.encryptedApiKey, protocol: provider.protocol, metering: 'reported-usage', spendCapGuaranteed: false}, company: {enabled: c.enabled, monthlyTokenLimit: c.monthlyTokenLimit, ...companyBudget}, user: {enabled: u.enabled, monthlyTokenLimit: u.monthlyTokenLimit, limitSource: c.users[String(userId)] ? 'override' : 'default', ...userBudget}, requestReservation: {inputTokens: provider.maxInputTokens, outputTokens: provider.maxOutputTokens, totalTokens: provider.maxInputTokens + provider.maxOutputTokens}};
  }
  function usage(value) {
    object(value);
    const inputTokens = value.inputTokens ?? value.prompt_tokens ?? value.input_tokens;
    const outputTokens = value.outputTokens ?? value.completion_tokens ?? value.output_tokens;
    const totalTokens = value.totalTokens ?? value.total_tokens;
    integer(inputTokens, 'usage.inputTokens'); integer(outputTokens, 'usage.outputTokens'); integer(totalTokens, 'usage.totalTokens');
    if (totalTokens !== inputTokens + outputTokens) fail(400, 'INVALID_USAGE', 'Total token tidak cocok dengan laporan provider.');
    return {inputTokens, outputTokens, totalTokens};
  }

  async function getProvider() { return read(state => publicProvider(state.provider)); }
  async function updateProvider(patch, actor = {}) {
    fields(patch, ['expectedRevision', 'enabled', 'protocol', 'baseUrl', 'model', 'maxInputTokens', 'maxOutputTokens', 'apiKey', 'clearApiKey']);
    return locked(async () => {
      const state = await readState(), p = state.provider; revision(p.revision, patch.expectedRevision);
      if (patch.protocol !== undefined && patch.protocol !== 'hermes-metered') fail(400, 'INVALID_PROVIDER', 'Protokol provider belum didukung.');
      const next = {...p};
      if (patch.enabled !== undefined) next.enabled = boolean(patch.enabled, 'enabled');
      if (patch.baseUrl !== undefined) { next.baseUrl = endpoint(patch.baseUrl); if (!allowed.has(next.baseUrl)) fail(400, 'ENDPOINT_NOT_ALLOWED', 'Endpoint AI tidak diizinkan konfigurasi server.'); }
      if (patch.model !== undefined) { if (typeof patch.model !== 'string' || !/^[A-Za-z0-9_.:/-]{1,120}$/.test(patch.model)) fail(400, 'INVALID_PROVIDER', 'Model AI tidak valid.'); next.model = patch.model; }
      if (patch.maxInputTokens !== undefined) next.maxInputTokens = integer(patch.maxInputTokens, 'maxInputTokens', 1_000_000);
      if (patch.maxOutputTokens !== undefined) next.maxOutputTokens = integer(patch.maxOutputTokens, 'maxOutputTokens', 100000);
      if (patch.clearApiKey !== undefined) boolean(patch.clearApiKey, 'clearApiKey');
      if (patch.clearApiKey && patch.apiKey !== undefined) fail(400, 'INVALID_INPUT', 'Pilih ganti atau hapus API key.');
      if (patch.apiKey !== undefined && (typeof patch.apiKey !== 'string' || !/^[\x21-\x7e]{8,8192}$/.test(patch.apiKey))) fail(400, 'INVALID_PROVIDER', 'API key harus 8–8192 karakter tanpa spasi.');
      if (patch.clearApiKey) { next.encryptedApiKey = null; next.enabled = false; }
      if (patch.apiKey !== undefined) next.encryptedApiKey = await encrypt(patch.apiKey, p.encryptedApiKey);
      if (next.enabled && (!next.encryptedApiKey || !next.maxInputTokens || !next.maxOutputTokens)) fail(400, 'PROVIDER_NOT_CONFIGURED', 'Isi API key dan reservasi token sebelum mengaktifkan provider.');
      next.configured = !!next.encryptedApiKey; next.revision++; next.updatedAt = iso(); state.provider = next;
      audit(state, 'PROVIDER_UPDATED', actor, {revision: next.revision, keyChanged: patch.apiKey !== undefined || !!patch.clearApiKey}); await save(state); return publicProvider(next);
    });
  }
  async function getCompany(companyId) { companyId = id(companyId, 'companyId'); return read(state => publicCompany(state, companyId)); }
  async function updateCompany(companyId, patch, actor = {}) {
    companyId = id(companyId, 'companyId'); fields(patch, ['expectedRevision', 'enabled', 'monthlyTokenLimit', 'defaultUserTokenLimit']);
    return locked(async () => {
      const state = await readState(), c = company(state, companyId); revision(c.revision, patch.expectedRevision);
      if (patch.enabled !== undefined) c.enabled = boolean(patch.enabled, 'enabled');
      if (patch.monthlyTokenLimit !== undefined) c.monthlyTokenLimit = integer(patch.monthlyTokenLimit, 'monthlyTokenLimit');
      if (patch.defaultUserTokenLimit !== undefined) c.defaultUserTokenLimit = integer(patch.defaultUserTokenLimit, 'defaultUserTokenLimit');
      if (c.enabled && (!state.provider.enabled || !state.provider.encryptedApiKey)) fail(400, 'PROVIDER_NOT_CONFIGURED', 'Konfigurasi provider AI lebih dahulu.');
      c.revision++; c.updatedAt = iso(); state.companies[String(companyId)] = c;
      audit(state, 'COMPANY_POLICY_UPDATED', actor, {companyId, revision: c.revision}); await save(state); return publicCompany(state, companyId);
    });
  }
  async function updateUser(companyId, userId, patch, actor = {}) {
    companyId = id(companyId, 'companyId'); userId = id(userId, 'iamUserId'); fields(patch, ['expectedRevision', 'enabled', 'monthlyTokenLimit']);
    return locked(async () => {
      const state = await readState(), c = company(state, companyId); revision(c.revision, patch.expectedRevision);
      const u = {...policyUser(c, userId)};
      if (patch.enabled !== undefined) u.enabled = boolean(patch.enabled, 'enabled');
      if (patch.monthlyTokenLimit !== undefined) u.monthlyTokenLimit = integer(patch.monthlyTokenLimit, 'monthlyTokenLimit');
      c.users[String(userId)] = u; c.revision++; c.updatedAt = iso(); state.companies[String(companyId)] = c;
      audit(state, 'USER_POLICY_UPDATED', actor, {companyId, iamUserId: userId, revision: c.revision}); await save(state); return publicCompany(state, companyId);
    });
  }
  async function status(companyId, userId) { companyId = id(companyId, 'companyId'); userId = id(userId, 'iamUserId'); return read(state => quotaStatus(state, companyId, userId)); }
  async function history(companyId, limit = 50) { companyId = id(companyId, 'companyId'); integer(limit, 'limit', 100); return read(state => ({requests: recent(state, companyId, limit)})); }

  function validateRequest(identity, body) {
    object(identity); fields(body, ['requestId', 'messages', 'fingerprint']);
    const companyId = id(identity.companyId, 'companyId'), iamUserId = id(identity.iamUserId, 'iamUserId');
    if (identity.app !== 'PMS') fail(403, 'APP_NOT_SUPPORTED', 'AI terpusat baru tersedia untuk PMS.');
    if (typeof identity.datasetId !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(identity.datasetId)) fail(400, 'INVALID_INPUT', 'datasetId tidak valid.');
    if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(body.requestId)) fail(400, 'INVALID_INPUT', 'requestId harus unik dan stabil.');
    if (body.fingerprint !== undefined && (typeof body.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.fingerprint))) fail(400, 'INVALID_INPUT', 'Fingerprint tidak valid.');
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 64) fail(400, 'INVALID_INPUT', 'Jumlah pesan AI tidak valid.');
    const messages = body.messages.map(message => {
      fields(message, ['role', 'content']);
      if (!['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string' || !message.content.length || message.content.length > 64000) fail(400, 'INVALID_INPUT', 'Pesan AI tidak valid.');
      return {role: message.role, content: message.content};
    });
    const bytes = Buffer.byteLength(JSON.stringify(messages)); if (bytes > 256000) fail(413, 'INPUT_TOO_LARGE', 'Konteks AI terlalu besar.');
    const key = sha(JSON.stringify([companyId, iamUserId, identity.app, identity.datasetId, body.requestId]));
    const fingerprint = sha(JSON.stringify([body.fingerprint || null, messages]));
    return {companyId, iamUserId, app: 'PMS', datasetId: identity.datasetId, requestId: body.requestId, key, fingerprint, messages, inputAdmissionTokens: bytes + messages.length * 32 + 256};
  }
  function requestError(request) {
    if (request.status === 'UNKNOWN' || request.status === 'OVERRUN') fail(409, 'RECONCILIATION_REQUIRED', 'Pemakaian sebelumnya perlu direkonsiliasi. Jangan kirim ulang dengan requestId baru.');
    if (request.status === 'DISPATCHING') fail(409, 'REQUEST_IN_PROGRESS', 'Permintaan yang sama masih diproses.');
    fail(request.errorStatus || 502, request.errorCode || 'REQUEST_RELEASED', 'Permintaan sebelumnya tidak menghasilkan jawaban.');
  }
  async function settleFailure(preparedRequest, code) {
    return locked(async () => {
      const state = await readState(), request = state.requests[preparedRequest.key];
      if (!request || !['DISPATCHING', 'UNKNOWN'].includes(request.status)) return;
      request.status = 'UNKNOWN'; request.errorCode = code; request.updatedAt = iso();
      audit(state, 'REQUEST_UNKNOWN', {}, {companyId: request.companyId, iamUserId: request.iamUserId, requestId: request.requestId, errorCode: code}); await save(state);
    });
  }
  async function infer(identity, body) {
    const input = validateRequest(identity, body);
    const admission = await locked(async () => {
      const state = await readState(); if (recover(state)) await save(state);
      const previous = state.requests[input.key];
      if (previous) {
        if (previous.fingerprint !== input.fingerprint) fail(409, 'REQUEST_CONFLICT', 'requestId sudah dipakai untuk konteks berbeda.');
        if (previous.status === 'SETTLED' && previous.reply) return {replay: {requestId: previous.requestId, reply: previous.reply, usage: previous.usage, quota: quotaStatus(state, input.companyId, input.iamUserId), replayed: true}};
        requestError(previous);
      }
      if (Object.keys(state.requests).length >= MAX_REQUESTS) fail(503, 'LEDGER_CAPACITY', 'Kapasitas ledger lokal perlu ditingkatkan.');
      const quota = quotaStatus(state, input.companyId, input.iamUserId), provider = state.provider;
      if (!quota.available) fail(quota.reason === 'QUOTA_EXCEEDED' ? 429 : quota.reason === 'RECONCILIATION_REQUIRED' ? 409 : 403, quota.reason, 'AI belum tersedia untuk akun ini.');
      if (!allowed.has(provider.baseUrl)) fail(503, 'ENDPOINT_NOT_ALLOWED', 'Endpoint AI tidak diizinkan konfigurasi server.');
      if (input.inputAdmissionTokens > provider.maxInputTokens) fail(413, 'INPUT_TOO_LARGE', 'Konteks melampaui batas masukan AI.');
      const reservedTokens = provider.maxInputTokens + provider.maxOutputTokens;
      if (reservedTokens > quota.company.remainingTokens || reservedTokens > quota.user.remainingTokens) fail(429, 'QUOTA_EXCEEDED', 'Sisa kuota tidak cukup untuk reservasi permintaan.');
      // Decryption precedes admission: local vault failures cannot create a paid request.
      const apiKey = await decrypt(provider.encryptedApiKey);
      const at = iso();
      state.requests[input.key] = {companyId: input.companyId, iamUserId: input.iamUserId, app: input.app, datasetId: input.datasetId, requestId: input.requestId, fingerprint: input.fingerprint, period: period(), status: 'DISPATCHING', reservedTokens, reservedInputTokens: provider.maxInputTokens, reservedOutputTokens: provider.maxOutputTokens, providerRevision: provider.revision, ownerPid: process.pid, ownerInstance: instanceId, expiresAt: new Date(now().getTime() + timeoutMs + 5000).toISOString(), createdAt: at, updatedAt: at, usage: null, errorCode: null};
      audit(state, 'REQUEST_ADMITTED', {}, {companyId: input.companyId, iamUserId: input.iamUserId, requestId: input.requestId, reservedTokens}); await save(state);
      return {provider: clone(provider), apiKey};
    });
    if (admission.replay) return admission.replay;
    let upstream, payload;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      upstream = await fetcher(admission.provider.baseUrl + '/chat/completions', {method: 'POST', redirect: 'error', signal: controller.signal, headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + admission.apiKey, 'Idempotency-Key': 'tagtog-' + input.key, 'X-Hermes-Session-Id': 'tagtog-' + input.key, 'X-Hermes-Session-Key': `tagtog:${input.companyId}:PMS:${input.iamUserId}:${input.key}`}, body: JSON.stringify({model: admission.provider.model, messages: input.messages, stream: false, max_tokens: admission.provider.maxOutputTokens})});
      if (!upstream.ok) throw new Error('UPSTREAM_HTTP_ERROR');
      if (!upstream.body || typeof upstream.body.getReader !== 'function') throw new Error('UPSTREAM_INVALID_BODY');
      const reader = upstream.body.getReader(); const chunks = []; let size = 0;
      while (true) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 1024 * 1024) { await reader.cancel(); throw new Error('UPSTREAM_RESPONSE_TOO_LARGE'); } chunks.push(Buffer.from(item.value)); }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      await settleFailure(input, 'UPSTREAM_UNCERTAIN');
      fail(502, 'UPSTREAM_UNCERTAIN', 'Hasil provider belum pasti; reservasi kuota dipertahankan untuk pemeriksaan.');
    } finally { clearTimeout(timer); admission.apiKey = ''; }
    let actual;
    try { actual = usage(payload.usage); } catch {
      await settleFailure(input, 'USAGE_UNAVAILABLE');
      fail(502, 'USAGE_UNAVAILABLE', 'Provider tidak melaporkan penggunaan token yang valid; reservasi dipertahankan.');
    }
    const reply = payload?.choices?.[0]?.message?.content;
    const validReply = typeof reply === 'string' && reply.trim().length > 0 && reply.length <= 16000 && ['stop', 'length'].includes(payload?.choices?.[0]?.finish_reason);
    return locked(async () => {
      const state = await readState(), request = state.requests[input.key];
      if (!request || !['DISPATCHING', 'UNKNOWN'].includes(request.status)) fail(409, 'RECONCILIATION_REQUIRED', 'Status pemakaian sudah berubah; perlu diperiksa admin.');
      request.usage = actual; request.updatedAt = iso();
      const overrun = actual.totalTokens > request.reservedTokens || actual.inputTokens > request.reservedInputTokens || actual.outputTokens > request.reservedOutputTokens;
      if (overrun) {
        request.status = 'OVERRUN'; request.overrunTokens = Math.max(0, actual.totalTokens - request.reservedTokens); request.errorCode = 'USAGE_OVERRUN';
      } else {
        request.status = 'SETTLED'; request.errorCode = validReply ? null : 'UPSTREAM_INVALID_REPLY'; if (validReply) request.reply = reply;
      }
      audit(state, overrun ? 'REQUEST_OVERRUN' : 'REQUEST_SETTLED', {}, {companyId: request.companyId, iamUserId: request.iamUserId, requestId: request.requestId, totalTokens: actual.totalTokens, errorCode: request.errorCode}); await save(state);
      if (overrun) fail(409, 'USAGE_OVERRUN', 'Pemakaian Hermes melampaui reservasi; seluruh token tercatat dan AI dihentikan untuk pemeriksaan.');
      if (!validReply) fail(502, 'UPSTREAM_INVALID_REPLY', 'Jawaban provider tidak valid; token yang dilaporkan tetap tercatat.');
      return {requestId: input.requestId, reply, usage: actual, quota: quotaStatus(state, input.companyId, input.iamUserId), replayed: false};
    });
  }
  async function reconcile(companyId, userId, requestId, patch, actor = {}) {
    companyId = id(companyId, 'companyId'); userId = id(userId, 'iamUserId');
    fields(patch, ['expectedStatus', 'resolution', 'usage', 'confirmedNotDispatched', 'reference']);
    if (typeof patch.reference !== 'string' || !/^[A-Za-z0-9 ._:/-]{5,160}$/.test(patch.reference)) fail(400, 'INVALID_INPUT', 'Referensi pemeriksaan wajib diisi tanpa rahasia.');
    return locked(async () => {
      const state = await readState(); recover(state);
      const matches = Object.values(state.requests).filter(r => r.companyId === companyId && r.iamUserId === userId && r.requestId === requestId);
      if (matches.length !== 1) fail(404, 'REQUEST_NOT_FOUND', 'Permintaan AI tidak ditemukan atau tidak unik.');
      const request = matches[0];
      if (!['UNKNOWN', 'OVERRUN'].includes(request.status) || patch.expectedStatus !== request.status) fail(409, 'REQUEST_CONFLICT', 'Status permintaan berubah.');
      if (patch.resolution === 'release') {
        if (request.status !== 'UNKNOWN' || patch.confirmedNotDispatched !== true || patch.usage !== undefined) fail(400, 'INVALID_INPUT', 'Pelepasan wajib didukung bukti permintaan tidak dijalankan.');
        request.status = 'RELEASED'; request.errorCode = 'CONFIRMED_NOT_DISPATCHED';
      } else if (patch.resolution === 'settle') {
        const actual = usage(patch.usage);
        if (request.status === 'OVERRUN' && JSON.stringify(actual) !== JSON.stringify(request.usage)) fail(400, 'INVALID_USAGE', 'Laporan token overrun tidak boleh dikurangi.');
        request.status = 'SETTLED'; request.usage = actual; request.errorCode = 'ADMIN_RECONCILED';
      } else fail(400, 'INVALID_INPUT', 'Resolusi rekonsiliasi tidak valid.');
      request.reconciledAt = iso(); request.updatedAt = iso(); request.reconciliationReference = patch.reference;
      audit(state, 'REQUEST_RECONCILED', actor, {companyId, iamUserId: userId, requestId, resolution: patch.resolution}); await save(state); return publicCompany(state, companyId);
    });
  }
  return {getProvider, updateProvider, getCompany, updateCompany, updateUser, status, history, infer, reconcile};
}

module.exports = {createAiQuotaService, AiQuotaError};
