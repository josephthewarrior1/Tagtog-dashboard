'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createAiQuotaService, AiQuotaError} = require('../ai-quota.cjs');

const subject = {companyId: 3, iamUserId: 5, app: 'PMS', datasetId: 'kim-pms-local'};
const request = (requestId = '00000000-0000-4000-8000-000000000001', content = 'Apa tugas saya?') => ({requestId, messages: [{role: 'system', content: 'Gunakan konteks PMS yang diizinkan.'}, {role: 'user', content}]});
const response = (input = 100, output = 20, extra = {}) => Response.json({choices: [{message: {content: '{"reply":"Tugas tersedia","actions":[]}'}, finish_reason: 'stop'}], usage: {prompt_tokens: input, completion_tokens: output, total_tokens: input + output}, ...extra});
const errorCode = code => error => error instanceof AiQuotaError && error.code === code;

async function fixture(t, options = {}) {
  const tempRoot = path.resolve(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(tempRoot, 'tagtog-ai-quota-test-'));
  t.after(async () => { const target = path.resolve(directory); assert.ok(target.startsWith(tempRoot + path.sep)); await fs.rm(target, {recursive: true, force: true}); });
  const captured = [];
  const fetcher = options.fetch || (async (url, init) => { captured.push({url, init}); return response(); });
  const service = createAiQuotaService({stateDirectory: directory, allowedBaseUrls: ['http://127.0.0.1:8646/v1'], fetch: fetcher, ...options});
  async function enable({companyLimit = 50000, userLimit = 20000, inputLimit = 4000, outputLimit = 2000} = {}) {
    await service.updateProvider({expectedRevision: 0, enabled: true, apiKey: 'private-local-mock-key-only', maxInputTokens: inputLimit, maxOutputTokens: outputLimit}, {actorId: 1});
    await service.updateCompany(3, {expectedRevision: 0, enabled: true, monthlyTokenLimit: companyLimit, defaultUserTokenLimit: userLimit}, {actorId: 1});
  }
  return {directory, service, captured, enable};
}

test('new ledger denies AI without paid defaults and provider key is encrypted/write-only', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.status(3, 5)).available, false);
  assert.equal((await f.service.getCompany(3)).monthlyTokenLimit, 0);
  await assert.rejects(f.service.infer(subject, request()), errorCode('PROVIDER_DISABLED'));
  await assert.rejects(f.service.updateCompany(3, {expectedRevision: 0, enabled: true}), errorCode('PROVIDER_NOT_CONFIGURED'));
  await f.enable();
  const provider = await f.service.getProvider();
  assert.equal(provider.configured, true); assert.equal(provider.spendCapGuaranteed, false); assert.equal(provider.protocol, 'hermes-metered');
  assert.equal('encryptedApiKey' in provider, false); assert.equal('apiKey' in provider, false);
  const raw = await fs.readFile(path.join(f.directory, 'ai-quota-state.json'), 'utf8');
  assert.equal(raw.includes('private-local-mock-key-only'), false);
  assert.equal((await fs.stat(path.join(f.directory, 'ai-quota-vault.key'))).size, 32);
  assert.equal(f.captured.length, 0);
});

test('real reported input/output usage settles reservation and exact retry replays without another provider call', async t => {
  const f = await fixture(t); await f.enable();
  const result = await f.service.infer(subject, request());
  assert.equal(result.requestId, request().requestId); assert.equal(result.replayed, false);
  assert.deepEqual(result.usage, {inputTokens: 100, outputTokens: 20, totalTokens: 120});
  assert.equal(result.quota.company.usedTokens, 120); assert.equal(result.quota.company.reservedTokens, 0); assert.equal(result.quota.user.usedTokens, 120);
  assert.equal(f.captured.length, 1);
  const upstream = f.captured[0]; assert.equal(upstream.url, 'http://127.0.0.1:8646/v1/chat/completions'); assert.equal(upstream.init.redirect, 'error');
  const upstreamBody = JSON.parse(upstream.init.body); assert.equal(upstreamBody.max_tokens, 2000); assert.equal(upstreamBody.stream, false); assert.equal('apiKey' in upstreamBody, false);
  assert.match(upstream.init.headers['Idempotency-Key'], /^tagtog-[a-f0-9]{64}$/);
  const replay = await f.service.infer(subject, request()); assert.equal(replay.replayed, true); assert.equal(replay.reply, result.reply); assert.equal(f.captured.length, 1);
  await assert.rejects(f.service.infer(subject, request(undefined, 'Konteks proyek berubah')), errorCode('REQUEST_CONFLICT'));
  const history = await f.service.history(3); assert.equal(history.requests[0].status, 'SETTLED'); assert.equal('reply' in history.requests[0], false); assert.equal('messages' in history.requests[0], false);
});

test('company and person caps isolate overlapping native IDs, and zero always denies', async t => {
  const f = await fixture(t); await f.enable();
  await f.service.updateCompany(4, {expectedRevision: 0, enabled: true, monthlyTokenLimit: 20000, defaultUserTokenLimit: 20000});
  await f.service.updateUser(3, 5, {expectedRevision: 1, enabled: true, monthlyTokenLimit: 0});
  await assert.rejects(f.service.infer(subject, request()), errorCode('QUOTA_EXCEEDED'));
  const otherPerson = {...subject, iamUserId: 6}; await f.service.infer(otherPerson, request());
  const otherCompany = {...subject, companyId: 4, datasetId: 'other-company-pms'}; await f.service.infer(otherCompany, request());
  assert.equal((await f.service.status(3, 5)).user.usedTokens, 0); assert.equal((await f.service.status(3, 6)).user.usedTokens, 120); assert.equal((await f.service.status(4, 5)).company.usedTokens, 120);
  assert.equal((await f.service.getCompany(3)).usage.usedTokens, 120); assert.equal(f.captured.length, 2);
  await assert.rejects(f.service.updateUser(3, 6, {expectedRevision: 1, enabled: false}), errorCode('REVISION_CONFLICT'));
  await assert.rejects(f.service.infer({...subject, app: 'CRM'}, request()), errorCode('APP_NOT_SUPPORTED'));
});

test('concurrent requests reserve before dispatch and cannot over-admit one remaining pool', async t => {
  let entered; const started = new Promise(resolve => { entered = resolve; }); let finish;
  const barrier = new Promise(resolve => { finish = resolve; }); let calls = 0;
  const f = await fixture(t, {fetch: async () => { calls++; entered(); await barrier; return response(); }}); await f.enable({companyLimit: 6000, userLimit: 6000});
  const first = f.service.infer(subject, request()); await started;
  const pending = await f.service.status(3, 5); assert.equal(pending.company.reservedTokens, 6000); assert.equal(pending.company.remainingTokens, 0);
  await assert.rejects(f.service.infer(subject, request('00000000-0000-4000-8000-000000000002')), errorCode('QUOTA_EXCEEDED'));
  await assert.rejects(f.service.infer(subject, request()), errorCode('REQUEST_IN_PROGRESS'));
  assert.equal(calls, 1); finish(); await first;
  assert.equal((await f.service.status(3, 5)).company.reservedTokens, 0);
});

test('unknown transport outcome retains reservation, blocks new spend, and never retries', async t => {
  let calls = 0;
  const f = await fixture(t, {fetch: async () => { calls++; throw new Error('provider-secret-or-diagnostic-never-forwarded'); }}); await f.enable();
  await assert.rejects(f.service.infer(subject, request()), error => errorCode('UPSTREAM_UNCERTAIN')(error) && !error.message.includes('provider-secret'));
  let value = await f.service.status(3, 5); assert.equal(value.company.reservedTokens, 6000); assert.equal(value.company.usedTokens, 0); assert.equal(value.reason, 'RECONCILIATION_REQUIRED');
  await assert.rejects(f.service.infer(subject, request()), errorCode('RECONCILIATION_REQUIRED'));
  await assert.rejects(f.service.infer(subject, request('00000000-0000-4000-8000-000000000002')), errorCode('RECONCILIATION_REQUIRED'));
  assert.equal(calls, 1);
  await assert.rejects(f.service.reconcile(3, 5, request().requestId, {expectedStatus: 'UNKNOWN', resolution: 'release', reference: 'CASE-001'}), errorCode('INVALID_INPUT'));
  await f.service.reconcile(3, 5, request().requestId, {expectedStatus: 'UNKNOWN', resolution: 'release', confirmedNotDispatched: true, reference: 'CASE-001'}, {actorId: 1});
  value = await f.service.status(3, 5); assert.equal(value.company.reservedTokens, 0); assert.equal(value.available, true);
  await assert.rejects(f.service.infer(subject, request()), errorCode('CONFIRMED_NOT_DISPATCHED')); assert.equal(calls, 1);
});

test('missing or malformed provider usage stays unknown, whereas invalid reply still charges known actual usage', async t => {
  for (const badUsage of [null, {prompt_tokens: 100, completion_tokens: 20, total_tokens: 999}, {prompt_tokens: '100', completion_tokens: 20, total_tokens: 120}]) {
    const f = await fixture(t, {fetch: async () => response(100, 20, {usage: badUsage})}); await f.enable();
    await assert.rejects(f.service.infer(subject, request()), errorCode('USAGE_UNAVAILABLE'));
    assert.equal((await f.service.status(3, 5)).company.reservedTokens, 6000);
  }
  const f = await fixture(t, {fetch: async () => response(100, 20, {choices: [{message: {content: 'failed'}, finish_reason: 'error'}]})}); await f.enable();
  await assert.rejects(f.service.infer(subject, request()), errorCode('UPSTREAM_INVALID_REPLY'));
  const status = await f.service.status(3, 5); assert.equal(status.company.usedTokens, 120); assert.equal(status.company.reservedTokens, 0);
  await assert.rejects(f.service.infer(subject, request()), errorCode('UPSTREAM_INVALID_REPLY'));
});

test('Hermes aggregate overrun records full reported usage, debt, and blocks until explicit review', async t => {
  const f = await fixture(t, {fetch: async () => response(8000, 3000)}); await f.enable();
  await assert.rejects(f.service.infer(subject, request()), errorCode('USAGE_OVERRUN'));
  let status = await f.service.status(3, 5); assert.equal(status.company.usedTokens, 11000); assert.equal(status.company.reservedTokens, 0); assert.equal(status.company.debtTokens, 5000); assert.equal(status.reason, 'RECONCILIATION_REQUIRED');
  await assert.rejects(f.service.reconcile(3, 5, request().requestId, {expectedStatus: 'OVERRUN', resolution: 'settle', usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2}, reference: 'AUDIT-001'}), errorCode('INVALID_USAGE'));
  await f.service.reconcile(3, 5, request().requestId, {expectedStatus: 'OVERRUN', resolution: 'settle', usage: {inputTokens: 8000, outputTokens: 3000, totalTokens: 11000}, reference: 'AUDIT-001'}, {actorId: 1});
  status = await f.service.status(3, 5); assert.equal(status.company.usedTokens, 11000); assert.equal(status.company.debtTokens, 0); assert.equal(status.available, true);
});

test('monthly reset uses WIB at UTC+7 without rewriting old request timestamps or dropping unknown holds', async t => {
  let date = new Date('2026-11-30T16:59:59.000Z');
  const f = await fixture(t, {clock: () => date}); await f.enable(); await f.service.infer(subject, request());
  assert.equal((await f.service.status(3, 5)).period, '2026-11');
  const before = (await f.service.history(3)).requests[0];
  date = new Date('2026-11-30T17:00:00.000Z');
  const current = await f.service.status(3, 5); assert.equal(current.period, '2026-12'); assert.equal(current.company.usedTokens, 0);
  assert.equal((await f.service.history(3)).requests[0].createdAt, before.createdAt);
  const replay = await f.service.infer(subject, request()); assert.equal(replay.replayed, true); assert.equal(f.captured.length, 1);
  const uncertain = await fixture(t, {clock: () => date, fetch: async () => { throw new Error('timeout'); }}); await uncertain.enable();
  await assert.rejects(uncertain.service.infer(subject, request()), errorCode('UPSTREAM_UNCERTAIN'));
  date = new Date('2026-12-31T17:00:00.000Z');
  assert.equal((await uncertain.service.status(3, 5)).reason, 'RECONCILIATION_REQUIRED');
});

test('strict allowlist, revision checks and admission-size rejection never contact provider', async t => {
  const f = await fixture(t); await f.enable();
  await assert.rejects(f.service.updateProvider({expectedRevision: 1, baseUrl: 'http://169.254.169.254/latest'}), errorCode('INVALID_PROVIDER'));
  await assert.rejects(f.service.updateProvider({expectedRevision: 1, baseUrl: 'https://attacker.invalid/v1'}), errorCode('ENDPOINT_NOT_ALLOWED'));
  await assert.rejects(f.service.updateProvider({expectedRevision: 0, enabled: false}), errorCode('REVISION_CONFLICT'));
  await assert.rejects(f.service.infer(subject, request(undefined, 'x'.repeat(5000))), errorCode('INPUT_TOO_LARGE'));
  assert.equal(f.captured.length, 0); assert.equal((await f.service.status(3, 5)).company.reservedTokens, 0);
  const provider = await f.service.updateProvider({expectedRevision: 1, maxOutputTokens: 1000}); assert.equal(provider.configured, true);
  assert.equal((await f.service.updateProvider({expectedRevision: 2, clearApiKey: true})).enabled, false);
  assert.equal((await f.service.getProvider()).configured, false);
});

test('restart retains settled idempotency and missing vault fails closed without key regeneration', async t => {
  const f = await fixture(t); await f.enable(); await f.service.infer(subject, request());
  const second = createAiQuotaService({stateDirectory: f.directory, allowedBaseUrls: ['http://127.0.0.1:8646/v1'], fetch: async () => { throw new Error('must not call provider'); }});
  assert.equal((await second.infer(subject, request())).replayed, true);
  await fs.unlink(path.join(f.directory, 'ai-quota-vault.key'));
  await assert.rejects(second.getProvider(), errorCode('VAULT_UNAVAILABLE'));
  await assert.rejects(fs.stat(path.join(f.directory, 'ai-quota-vault.key')), {code: 'ENOENT'});
});

test('crash recovery marks orphan dispatch unknown and refuses replay; malformed ledger fails closed', async t => {
  let entered; const started = new Promise(resolve => { entered = resolve; }); let finish;
  const barrier = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, {fetch: async () => { entered(); await barrier; return response(); }}); await f.enable();
  const pending = f.service.infer(subject, request()); await started;
  const second = createAiQuotaService({stateDirectory: f.directory, allowedBaseUrls: ['http://127.0.0.1:8646/v1'], isProcessAlive: () => false});
  assert.equal((await second.status(3, 5)).reason, 'RECONCILIATION_REQUIRED');
  assert.equal((await second.history(3)).requests[0].status, 'UNKNOWN');
  await assert.rejects(second.infer(subject, request()), errorCode('RECONCILIATION_REQUIRED'));
  finish(); await pending;
  const stateFile = path.join(f.directory, 'ai-quota-state.json'); const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  state.companies['3'].monthlyTokenLimit = 'unlimited'; await fs.writeFile(stateFile, JSON.stringify(state));
  await assert.rejects(f.service.status(3, 5), errorCode('LEDGER_INVALID'));
});

test('separate Node processes share an exclusive admission ledger and never double dispatch one request', async t => {
  const f = await fixture(t); await f.enable({companyLimit: 6000, userLimit: 6000});
  const modulePath = path.resolve(__dirname, '../ai-quota.cjs');
  const callLog = path.join(f.directory, 'provider-calls.log');
  const worker = `const {createAiQuotaService}=require(process.argv[1]);const fs=require('node:fs/promises');const s=createAiQuotaService({stateDirectory:process.argv[2],allowedBaseUrls:['http://127.0.0.1:8646/v1'],fetch:async()=>{await fs.appendFile(process.argv[3],'call\\n');await new Promise(r=>setTimeout(r,80));return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}})}});s.infer(JSON.parse(process.argv[4]),JSON.parse(process.argv[5])).then(r=>process.stdout.write(JSON.stringify({ok:true,replayed:r.replayed}))).catch(e=>process.stdout.write(JSON.stringify({ok:false,code:e.code})));`;
  function run() { return new Promise((resolve, reject) => { const child = spawn(process.execPath, ['-e', worker, modulePath, f.directory, callLog, JSON.stringify(subject), JSON.stringify(request())], {windowsHide: true}); let out = '', err = ''; child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; }); child.on('error', reject); child.on('close', code => { if (code) reject(new Error(err)); else { try { resolve(JSON.parse(out)); } catch { reject(new Error('Invalid child test result')); } } }); }); }
  const results = await Promise.all([run(), run()]);
  assert.equal((await fs.readFile(callLog, 'utf8')).trim().split('\n').length, 1);
  assert.ok(results.some(result => result.ok));
  assert.ok(results.every(result => result.ok || result.code === 'REQUEST_IN_PROGRESS'), JSON.stringify(results));
  assert.equal((await f.service.status(3, 5)).company.usedTokens, 120);
});
