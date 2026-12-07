'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { composeSettingsPage, embeddedSettingsEnabled, settingsApplications } = require('../embedded-settings.cjs');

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

test('live PMS settings require explicit enablement, the canonical workspace, and the exact PMS entitlement', () => {
  const live = { portalOrigin: 'https://portal.tagtog.id', pmsSettingsEmbedEnabled: true };
  const livePms = { id: 'pms', frontendUrl: 'https://pms.tagtog.id' };
  assert.equal(embeddedSettingsEnabled(live), true);
  assert.equal(embeddedSettingsEnabled({ portalOrigin: live.portalOrigin, localAppSettings: true }), false);
  assert.equal(embeddedSettingsEnabled({ ...live, portalOrigin: 'https://test-portal.tagtog.id' }), false);
  assert.equal(embeddedSettingsEnabled({ ...config, localAppSettings: false, pmsSettingsEmbedEnabled: true }), false);
  assert.deepEqual(settingsApplications(live, [entitlement('pms', 19747)]), []);
  assert.deepEqual(settingsApplications(live, [{ ...livePms, frontendUrl: 'https://pms-staging.tagtog.id' }]), []);
  assert.deepEqual(settingsApplications(live, [{ ...livePms, id: 'ems' }]), []);
  const offered = settingsApplications(live, [livePms, { id: 'crm', frontendUrl: 'https://crm-staging.tagtog.id' }]);
  assert.deepEqual(offered.map(app => app.key), ['pms']);
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const page = composeSettingsPage(template, offered);
  assert.match(page, /https:\/\/pms\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Fadmin%2Ftagtog-settings/);
});

test('the live EMS tab requires the clone origin, explicit enablement and native admin access', () => {
  const live = { portalOrigin: 'https://portal.tagtog.id', emsSettingsEmbedEnabled: true, pmsSettingsEmbedEnabled: true };
  const ems = { id: 'ems', frontendUrl: 'https://ems-staging.tagtog.id' };
  const pms = { id: 'pms', frontendUrl: 'https://pms.tagtog.id' };
  assert.deepEqual(settingsApplications(live, [ems, pms], { emsAdmin: true }).map(app => app.key), ['pms', 'ems']);
  assert.deepEqual(settingsApplications(live, [ems]), []);
  assert.deepEqual(settingsApplications(live, [{ ...ems, frontendUrl: 'https://admin.ems.kimcommunication.com' }], { emsAdmin: true }), []);
  assert.deepEqual(settingsApplications({ ...live, emsSettingsEmbedEnabled: false }, [ems], { emsAdmin: true }), []);
});
