'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { composeSettingsPage, settingsApplications } = require('../embedded-settings.cjs');

const config = { localAppSettings: true, portalOrigin: 'http://127.0.0.1:19720' };
const entitlement = (id, port) => ({ id, frontendUrl: 'http://127.0.0.1:' + port });

test('only entitled PMS on the configured local workspace has a settings panel', () => {
  const pms = entitlement('pms', 19747);
  const crm = entitlement('crm', 19743);
  const ems = entitlement('ems', 19749);
  assert.deepEqual(settingsApplications(config, [ems, crm, pms]).map(app => app.key), ['pms']);
  assert.deepEqual(settingsApplications(config, [ems, crm]), []);
  assert.deepEqual(settingsApplications(config, [entitlement('pms', 19744)]), []);
  assert.deepEqual(settingsApplications({ ...config, portalOrigin: 'https://portal.tagtog.id' }, [pms]), []);
  assert.deepEqual(settingsApplications({ ...config, localAppSettings: false }, [pms]), []);
});

test('PMS settings use the portal shell with a lazy same-workspace frame and accessible tab', () => {
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const page = composeSettingsPage(template, settingsApplications(config, [entitlement('pms', 19747)]));
  assert.match(page, /data-workspace-view="settings"/);
  assert.match(page, /id="sidebar"/);
  assert.match(page, /role="tab"[^>]+aria-selected="true"[^>]+>PMS<\/button>/);
  assert.ok(page.includes('http://127.0.0.1:19747/api/tagtog/start?returnTo=%2Fadmin%2Ftagtog-settings'));
  assert.doesNotMatch(page, /<iframe[^>]*\ssrc=/);
  assert.doesNotMatch(page, /allow-top-navigation/);
});
