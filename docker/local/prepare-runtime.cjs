'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');

const [suiteArgument, crmArgument, pmsArgument, option, ...extra] = process.argv.slice(2);
const withEms = option === '--with-ems';
if (!suiteArgument || !crmArgument || !pmsArgument || (option && !withEms) || extra.length) {
  console.error('Usage: node docker/local/prepare-runtime.cjs <private-suite> <crm-fe> <pms-fe> [--with-ems]');
  process.exit(1);
}

const suite = path.resolve(suiteArgument);
const root = path.resolve(__dirname, '../..');
const stage = path.join(suite, 'docker-local');
assert.ok(!stage.startsWith(root + path.sep), 'Keep private data outside the repository');
const crm = path.resolve(crmArgument);
const pms = path.resolve(pmsArgument);
assert.ok(fs.existsSync(path.join(crm, 'package-lock.json')));
assert.ok(fs.existsSync(path.join(pms, 'package-lock.json')));

const privateFile = name => path.join(suite, 'private', name);
const stageFile = name => path.join(stage, name);
const read = file => fs.readFileSync(file, 'utf8');
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const fixture = JSON.parse(read(privateFile('kim-directory-fixture.json')));
const manifest = JSON.parse(read(privateFile('manifest.json')));
const directory = JSON.parse(read(privateFile('kim-directory-runtime.json')));
const bridgeKey = read(privateFile('kim-directory-bridge-key')).trim();
const readKey = read(privateFile('kim-directory-read-key')).trim();
const { base, companyId, apps } = fixture;

for (const [service, port] of Object.entries({portal:19720, iam:19721, directory:19740, crm:19742, crmFe:19743, pms:19744, pmsFe:19747})) {
  assert.equal(base[service], 'http://127.0.0.1:' + port);
}
assert.ok(Number.isSafeInteger(companyId) && companyId > 2);
assert.ok([bridgeKey, readKey].every(key => /^[a-f\d]{64}$/.test(key)));
assert.equal(directory.port, 19740);
assert.equal(path.resolve(directory.database), path.resolve(privateFile('kim-directory-companies.sqlite')));

function runtimeEnvironment(entries) {
  return Object.entries(entries).map(([name, value]) => {
    const escaped = String(value).replaceAll('\\', '/');
    assert.ok(!/['\r\n]/.test(escaped), 'Unsupported character in the Docker-local environment');
    return name + "='" + escaped + "'";
  }).join('\n') + '\n';
}

(async () => {
  fs.mkdirSync(stageFile('directory'), { recursive: true });
  fs.mkdirSync(stageFile('iam'), { recursive: true });
  const directoryCopy = stageFile('directory/companies.sqlite');
  if (!fs.existsSync(directoryCopy)) {
    const source = new DatabaseSync(directory.database, { readOnly: true });
    try { await backup(source, directoryCopy); }
    finally { source.close(); }
  }
  fs.copyFileSync(directory.candidates, stageFile('directory/review-candidates.json'));
  fs.copyFileSync(privateFile('iam-key.json'), stageFile('iam/key.json'));
  const clients = JSON.parse(read(privateFile('clients.json'))).filter(client => client.companyId === companyId);
  assert.deepEqual(clients.map(client => client.clientId).sort(), [apps.crm.clientId, apps.pms.clientId].sort());
  let ems;
  if (withEms) {
    fs.mkdirSync(stageFile('ems'), { recursive: true });
    const settingsFile = stageFile('ems/local-registration.json');
    if (!fs.existsSync(settingsFile)) {
      writeJson(settingsFile, { clientSecret: randomBytes(32).toString('hex'), datasetId: randomUUID() });
    }
    const settings = JSON.parse(read(settingsFile));
    assert.match(settings.clientSecret, /^[a-f\d]{64}$/);
    assert.match(settings.datasetId, /^[a-f\d-]{36}$/);
    ems = { ...settings, companyId, origin: 'http://127.0.0.1:19749', portalUrl: base.portal,
      iamUrl: base.iam, apiUrl: 'http://127.0.0.1:19748', clientId: 'pilot-kim-directory-ems' };
    const redirectUri = ems.origin + '/api/tagtog/callback';
    clients.push({ companyId, clientId: ems.clientId, clientSecret: ems.clientSecret, redirectUri, systemCode: 'EVENT_ADMIN' });
    writeJson(stageFile('ems/ems.json'), { ...ems, redirectUri });
  }
  writeJson(stageFile('iam/clients.json'), clients);

  writeJson(stageFile('portal.json'), { portal: {
    portalOrigin: base.portal, iamBaseUrl: base.iam, companyId, packageAccessPolicy: true,
    nativePermissionOwner: 'application', pmsEnabled: true, ssoClientId: apps.pms.clientId,
    pmsBaseUrl: base.pms, pmsFrontendUrl: base.pmsFe, pmsCallbackUri: apps.pms.callback,
    crmEnabled: true, crmSsoClientId: apps.crm.clientId, crmBaseUrl: base.crm,
    crmFrontendUrl: base.crmFe, crmCallbackUri: apps.crm.callback,
    ...(ems && { emsEnabled: true, emsSsoClientId: ems.clientId, emsBaseUrl: ems.apiUrl,
      emsFrontendUrl: ems.origin, emsCallbackUri: ems.origin + '/api/tagtog/callback' }),
    directoryPilot: { companyId, origin: base.directory, key: bridgeKey },
  } });
  writeJson(stageFile('directory.json'), { ...directory, companyId,
    database: '/var/lib/tagtog-directory/companies.sqlite',
    candidates: '/var/lib/tagtog-directory/review-candidates.json',
  });

  const passwordFile = stageFile('postgres-password');
  if (!fs.existsSync(passwordFile)) fs.writeFileSync(passwordFile, randomBytes(32).toString('hex'), { flag: 'wx' });
  fs.writeFileSync(stageFile('runtime.env'), runtimeEnvironment({
    TAGTOG_RUNTIME_DIR: stage, TAGTOG_REPO_DIR: root, CRM_FRONTEND_DIR: crm, PMS_FRONTEND_DIR: pms,
    KIM_COMPANY_ID: companyId, TAGTOG_DB_PASSWORD: read(passwordFile).trim(),
    DIRECTORY_BRIDGE_KEY: bridgeKey, DIRECTORY_READ_KEY: readKey,
    CRM_CLIENT_ID: apps.crm.clientId, CRM_CLIENT_SECRET: apps.crm.clientSecret,
    PMS_CLIENT_ID: apps.pms.clientId, PMS_CLIENT_SECRET: apps.pms.clientSecret,
    ...(ems && { EMS_CLIENT_ID: ems.clientId, EMS_CLIENT_SECRET: ems.clientSecret, EMS_DATASET_ID: ems.datasetId }),
    IAM_ADMIN_EMAIL: manifest.platform.email, IAM_ADMIN_PASSWORD: manifest.platform.password,
  }));
  console.log('Prepared private Docker-local configuration.');
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
