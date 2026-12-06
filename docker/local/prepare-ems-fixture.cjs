'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [suiteArgument, step] = process.argv.slice(2);
assert.ok(suiteArgument && ['database', 'access'].includes(step), 'Usage: prepare-ems-fixture.cjs <private-suite> database|access');
const suite = path.resolve(suiteArgument);
const fixture = JSON.parse(fs.readFileSync(path.join(suite, 'private/kim-directory-fixture.json'), 'utf8'));
const ems = JSON.parse(fs.readFileSync(path.join(suite, 'docker-local/ems/ems.json'), 'utf8'));
const database = 'pilot_ems_kim_booths';
const postgres = 'tagtog-kim-local-postgres-1';
const user = 'tagtog_local';
assert.equal(fixture.companyId, ems.companyId);
assert.ok(Number.isSafeInteger(ems.companyId) && ems.companyId > 2);
assert.ok(Number.isSafeInteger(fixture.actor.id) && fixture.actor.id > 0);
assert.match(fixture.actor.email, /@pilot\.example\.test$/);
assert.match(ems.datasetId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
assert.equal(ems.portalUrl, 'http://127.0.0.1:19720');
assert.equal(ems.iamUrl, 'http://127.0.0.1:19721');
assert.equal(execFileSync('docker', ['inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}', postgres],
  { encoding: 'utf8', windowsHide: true }).trim(), 'tagtog-kim-local');

function psql(db, input) {
  return execFileSync('docker', ['exec', '-i', postgres, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', db],
    { input, encoding: 'utf8', windowsHide: true }).trim();
}

function prepareDatabase() {
  if (!psql('postgres', `SELECT 1 FROM pg_database WHERE datname='${database}';`)) {
    execFileSync('docker', ['exec', postgres, 'createdb', '-U', user, database], { windowsHide: true });
  }
  psql(database, `BEGIN;
CREATE SCHEMA IF NOT EXISTS tagtog;
CREATE TABLE IF NOT EXISTS tagtog.instance_owner (
    id bigint PRIMARY KEY CHECK (id=1), application text NOT NULL, company_id bigint NOT NULL, dataset_id uuid NOT NULL
);
INSERT INTO tagtog.instance_owner VALUES (1,'EMS',${ems.companyId},'${ems.datasetId}') ON CONFLICT DO NOTHING;
COMMIT;`);
  assert.equal(psql(database, "SELECT application||':'||company_id||':'||dataset_id FROM tagtog.instance_owner;"),
    `EMS:${ems.companyId}:${ems.datasetId}`);
  console.log('Local KIM EMS database ready for Flyway.');
}

async function enableLocalAccess() {
  const manifest = JSON.parse(fs.readFileSync(path.join(suite, 'private/manifest.json'), 'utf8'));
  assert.match(manifest.platform.email, /(?:@example\.test|@pilot\.example\.test)$/);
  const origin = ems.portalUrl;
  const settings = { Origin: origin, 'Content-Type': 'application/json' };
  const request = async (route, method = 'GET', data) => {
    const r = await fetch(origin + route, { method, headers: settings, body: data === undefined ? undefined : JSON.stringify(data),
      redirect: 'error', signal: AbortSignal.timeout(12000) });
    assert.ok(r.ok, `${method} ${route} returned ${r.status}`);
    return r;
  };
  const login = await request('/api/auth/login', 'POST', { email: manifest.platform.email, password: manifest.platform.password });
  settings.Cookie = login.headers.getSetCookie()[0].split(';')[0];
  const actor = await (await request('/api/session')).json();
  assert.equal(actor.isAdmin, true);
  settings['X-CSRF-Token'] = actor.csrfToken;
  const packageRoute = `/api/admin/companies/${ems.companyId}/package`;
  const plan = await (await request(packageRoute)).json();
  assert.equal(plan.active, true);
  assert.ok(['CRM','PMS'].every(app => plan.applications.includes(app)));
  if (!plan.applications.includes('EMS')) {
    await request(packageRoute, 'PUT', { name: plan.name, status: 'ACTIVE', applications: [...plan.applications, 'EMS'],
      startsAt: plan.startsAt, endsAt: plan.endsAt, expectedVersion: plan.version });
  }

  const features = ['events', 'attendance', 'booths'];
  let iamToken;
  const iam = async (route, method = 'GET', body) => {
    const r = await fetch(ems.iamUrl + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(iamToken && { Authorization: 'Bearer ' + iamToken }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    assert.ok(r.ok, `Local IAM ${method} ${route} returned ${r.status}`);
    return (await r.json()).data;
  };
  const credentials = await iam('/api/auth/login', 'POST', { email: manifest.platform.email, password: manifest.platform.password });
  iamToken = credentials.accessToken;
  const member = await iam('/api/users/' + fixture.actor.id);
  assert.equal(member.email, fixture.actor.email);
  assert.equal(member.company?.id, ems.companyId);
  const roles = await iam('/api/roles');
  const code = 'PILOT_KIM_BOOTH_DIRECTORY';
  const role = roles.find(row => row.code === code) ?? await iam('/api/roles', 'POST', { code, name: 'Uji Booths KIM' });
  const rolePath = '/api/roles/' + role.id;
  const systems = await iam(rolePath + '/systems');
  const system = systems.find(row => row.code === 'EVENT_ADMIN');
  assert.ok(system);
  // The IAM snapshot has the Event List entry but predates the event-tab registry.
  psql('pilot_iam', `INSERT INTO ems.features (system_id, parent_id, code, name, route)
    SELECT s.id, root.id, feature.code, feature.name, feature.route
    FROM ems.systems s JOIN ems.features root ON root.system_id = s.id AND root.code = 'events'
    CROSS JOIN (VALUES ('attendance','Checkpoints','/events/:id?tab=attendance'),
      ('booths','Booths','/events/:id?tab=booths')) AS feature(code, name, route)
    WHERE s.code = 'EVENT_ADMIN'
    ON CONFLICT (system_id, code) DO NOTHING;`);
  if (!system.hasAccess) await iam(rolePath + '/systems', 'PUT', { systemIds: [system.systemId] });
  const allowed = (await iam(rolePath + '/permissions')).filter(row => row.systemCode === system.code && features.includes(row.featureCode));
  assert.deepEqual(allowed.map(row => row.featureCode).sort(), [...features].sort());
  if (allowed.some(row => !row.canView || !row.canCreate || !row.canEdit)) {
    await iam(rolePath + '/permissions', 'PUT', { permissions: allowed.map(row => ({
      featureId: row.featureId, canView: true, canCreate: true, canEdit: true, canDelete: false,
    })) });
  }
  const assigned = member.roles.map(assignment => roles.find(row => row.code === assignment.code)?.id);
  assert.ok(assigned.every(Number.isSafeInteger));
  if (!assigned.includes(role.id)) await iam('/api/users/' + member.id + '/roles', 'PUT', { roleIds: [...assigned, role.id] });
  await fetch(ems.iamUrl + '/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: credentials.refreshToken }), redirect: 'error', signal: AbortSignal.timeout(12000) });

  const grants = features.reduce((map, label) => {
    map[label] = { featureName: label, route: '/events', canView: true, canCreate: true, canEdit: true, canDelete: true };
    return map;
  }, {});
  psql(database, `INSERT INTO ems.tagtog_native_identity_links
    (issuer,company_id,iam_subject,native_user_id,native_scope,native_roles,feature_grants,active)
    VALUES ('${ems.iamUrl}',${ems.companyId},${fixture.actor.id},${fixture.actor.id},'WORKSPACE',
      '["OFFICE_EVENT_MANAGER"]','${JSON.stringify(grants)}',TRUE)
    ON CONFLICT DO NOTHING;`);
  assert.equal(psql(database, `SELECT count(*) FROM ems.tagtog_native_identity_links
    WHERE company_id=${ems.companyId} AND iam_subject=${fixture.actor.id} AND active AND native_scope='WORKSPACE';`), '1');
  console.log('Local KIM fixture can launch EMS and manage event booths.');
}

if (step === 'database') prepareDatabase();
else enableLocalAccess().catch(error => { console.error(error.message); process.exitCode = 1; });
