'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { applicationCatalog, loadConfig } = require('../server.cjs');

async function configFile(t, contents) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tagtog-config-test-'));
  const file = path.join(directory, 'portal.json');
  await fs.writeFile(file, JSON.stringify(contents), { flag: 'wx' });
  t.after(async () => {
    await fs.unlink(file);
    await fs.rmdir(directory);
  });
  return file;
}

test('the external runtime configuration takes precedence and supplies the SSO catalog', async t => {
  const docs = await fs.readFile(path.join(__dirname, '../docs/RUNNING-PORTAL.md'), 'utf8');
  const sample = JSON.parse(docs.split('\n').slice(docs.split('\n').findIndex(line => line.startsWith('\x60\x60\x60json')) + 1).join('\n').split('\x60\x60\x60')[0]);
  const file = await configFile(t, sample);
  const portal = await loadConfig({
    TAGTOG_CONFIG_FILE: file,
    TAGTOG_LOCAL_CONFIG: path.join(path.dirname(file), 'missing.json'),
  });
  const apps = applicationCatalog(portal);
  assert.deepEqual(apps.map(app => app.id).sort(), ['crm', 'ems', 'pms']);
  assert(apps.every(app => app.companyId === sample.portal.companyId));
  assert.equal(portal.dataSync, null);
  assert.equal(portal.backgroundSync, null);
});

test('legacy external configuration remains readable and explicit missing files fail', async t => {
  const file = await configFile(t, { portal: { companyId: 1 } });
  assert.equal((await loadConfig({ TAGTOG_LOCAL_CONFIG: file })).companyId, 1);
  await assert.rejects(loadConfig({ TAGTOG_CONFIG_FILE: path.join(path.dirname(file), 'missing.json') }),
    /configured TAGTOG JSON file was not found/);
});

test('an old automatic launcher setting directs the operator to the company catalog', async t => {
  const file = await configFile(t, { portal: { companyId: 1 }, companyIsolation: { enabled: true } });
  await assert.rejects(loadConfig({ TAGTOG_LOCAL_CONFIG: file }), /configure portal\.companyInstances/);
});
