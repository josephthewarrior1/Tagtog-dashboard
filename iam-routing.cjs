'use strict';

const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { readPrivateHexKey } = require('./private-key-file.cjs');

const normalizeEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = value => value.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(value);
const validLookupEmail = value => validEmail(value) && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  && value===Buffer.from(value,'utf8').toString('utf8');
const maxAccountsFileSize = 512 * 1024;

function routedOrigin(value) {
  const parsed = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (!(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback))
      || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid IAM origin');
  }
  return parsed.origin;
}

async function readAccounts(filename, allowEmpty = false) {
  const entry = await fs.lstat(filename);
  if (!entry.isFile()) throw new Error('Invalid modern IAM accounts file');
  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxAccountsFileSize
        || (process.platform !== 'win32' && stat.mode & 0o027)) {
      throw new Error('Invalid modern IAM accounts file');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error('Invalid modern IAM accounts file');
    const emails = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    if (!Array.isArray(emails) || (!allowEmpty && !emails.length)
        || emails.some(email => typeof email !== 'string' || email !== normalizeEmail(email) || !validEmail(email))) {
      throw new Error('Invalid modern IAM accounts file');
    }
    const accounts = new Set(emails);
    if (accounts.size !== emails.length) throw new Error('Duplicate modern IAM account');
    return accounts;
  } finally {
    await file.close();
  }
}

function createIamRouting(config) {
  if (config.tagtogIamOnly !== undefined && typeof config.tagtogIamOnly !== 'boolean') {
    throw new Error('Invalid TAGTOG IAM mode');
  }
  const tagtogOnly = config.tagtogIamOnly === true;
  const enabled = tagtogOnly || config.legacyIamBaseUrl !== undefined || config.modernIamAccountsFile !== undefined;
  const rosterFile = config.accountActivationRosterFile;
  const pmsStaffEnabled = rosterFile !== undefined;
  const pmsStaffOnboarding = config.pmsStaffOnboarding === true;
  if (pmsStaffEnabled && (!enabled || typeof rosterFile !== 'string' || !path.isAbsolute(rosterFile))) {
    throw new Error('Invalid PMS staff routing roster');
  }
  if ((config.pmsStaffOnboarding !== undefined && typeof config.pmsStaffOnboarding !== 'boolean')
      || (pmsStaffOnboarding && (!pmsStaffEnabled || config.pmsEnabled === false))) {
    throw new Error('Invalid PMS staff onboarding configuration');
  }
  if (!enabled) return {
    modern: config.iamBaseUrl, legacy: null, enabled, pmsStaffEnabled,
    select: async () => config.iamBaseUrl, selectPms: async () => null
  };
  const modern = routedOrigin(config.iamBaseUrl);
  // After migration the central IAM owns every login, including newly created staff.
  // Dropping the old issuer also prevents restoration of its persisted sessions.
  const legacy = tagtogOnly ? null : routedOrigin(config.legacyIamBaseUrl);
  const portal = config.portalOrigin && new URL(config.portalOrigin).origin;
  if (modern===legacy || modern===portal || (legacy && legacy===portal)) throw new Error('IAM origins overlap');
  const filename = config.modernIamAccountsFile;
  if (!tagtogOnly && (typeof filename !== 'string' || !path.isAbsolute(filename))) throw new Error('Invalid modern IAM accounts file path');
  if (!tagtogOnly && pmsStaffEnabled && path.resolve(rosterFile) === path.resolve(filename)) {
    throw new Error('PMS staff routing requires a separate roster');
  }
  return {
    modern,
    legacy,
    enabled,
    pmsStaffEnabled,
    pmsStaffOnboarding,
    async validate() {
      if (!tagtogOnly) await readAccounts(filename);
      if (pmsStaffEnabled) await readAccounts(rosterFile, true);
    },
    async select(email) {
      if (tagtogOnly) return modern;
      return (await readAccounts(filename)).has(normalizeEmail(email)) ? modern : legacy;
    },
    async selectPms(email) {
      return pmsStaffEnabled && (await readAccounts(rosterFile, true)).has(normalizeEmail(email)) ? modern : null;
    }
  };
}

function loginLookupKeyFiles(config, routing) {
  if (config.tagtogIamOnly === true) return null;
  const {modernLoginLookupKeyFile:modern,legacyLoginLookupKeyFile:legacy}=config;
  if (modern===undefined&&legacy===undefined) return null;
  if (!routing.enabled||config.packageAccessPolicy!==true
      ||typeof modern!=='string'||!path.isAbsolute(modern)
      ||typeof legacy!=='string'||!path.isAbsolute(legacy)||path.resolve(modern)===path.resolve(legacy)) {
    throw new Error('Invalid IAM login routing key files');
  }
  return new Map([[routing.modern,modern],[routing.legacy,legacy]]);
}

async function validateLoginLookupConfig(config,routing) {
  const files=loginLookupKeyFiles(config,routing);
  if (!files) return;
  const [modern,legacy]=await Promise.all([...files.values()].map(readPrivateHexKey));
  if (modern===legacy) throw new Error('IAM login routing keys must be distinct');
}

function createLoginRoutingLookup({config,routing,fetch,makeError}) {
  const files=loginLookupKeyFiles(config,routing);
  if (!files) return null;

  return async (issuer,email) => {
    if (!files.has(issuer)||email!==normalizeEmail(email)||!validLookupEmail(email)) {
      throw makeError(400,'Gunakan alamat email yang valid.');
    }
    try {
      const key=await readPrivateHexKey(files.get(issuer));
      const response=await fetch(issuer+'/api/internal/login-routing/lookup',{
        method:'POST',headers:{Accept:'application/json','Content-Type':'application/json',Authorization:'Bearer '+key},
        body:JSON.stringify({email}),redirect:'error',signal:AbortSignal.timeout(3500),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(()=>{});
        throw new Error('IAM login routing lookup rejected');
      }
      const {data}=await response.json();
      if (typeof data?.exists!=='boolean'||typeof data.registered!=='boolean'
          ||(data.registered ? !data.exists||!Number.isSafeInteger(data.subject)||data.subject<1 : Object.hasOwn(data,'subject'))) {
        throw new Error('IAM login routing returned an invalid response');
      }
      return data;
    } catch {
      throw makeError(503,'Pengecekan rute login sedang tidak tersedia. Coba lagi sebentar.');
    }
  };
}

module.exports = { createIamRouting, createLoginRoutingLookup, validateLoginLookupConfig, normalizeEmail, validLookupEmail };
