'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { composeSettingsPage, embeddedSettingsEnabled, settingsApplications } = require('../embedded-settings.cjs');

const config = { localAppSettings: true, portalOrigin: 'http://127.0.0.1:19720' };
const entitlement = (id, port) => ({ id, frontendUrl: 'http://127.0.0.1:' + port });
const pmsRights = { pmsAdmin: true };

test('only entitled PMS on the configured local workspace has a settings panel', () => {
  const pms = entitlement('pms', 19747);
  const crm = entitlement('crm', 19743);
  const ems = entitlement('ems', 19749);
  assert.deepEqual(settingsApplications(config, [ems, crm, pms], pmsRights).map(app => app.key), ['pms']);
  assert.deepEqual(settingsApplications(config, [pms]), []);
  assert.deepEqual(settingsApplications(config, [ems, crm]), []);
  assert.deepEqual(settingsApplications(config, [entitlement('pms', 19744)], pmsRights), []);
  assert.deepEqual(settingsApplications({ ...config, portalOrigin: 'https://portal.tagtog.id' }, [pms]), []);
  assert.deepEqual(settingsApplications({ ...config, localAppSettings: false }, [pms]), []);
});

test('PMS settings use the portal shell with a lazy same-workspace frame and accessible tab', () => {
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const page = composeSettingsPage(template, settingsApplications(config, [entitlement('pms', 19747)], pmsRights));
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
  const offered = settingsApplications(live, [livePms, { id: 'crm', frontendUrl: 'https://crm-staging.tagtog.id' }], pmsRights);
  assert.deepEqual(offered.map(app => app.key), ['pms']);
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const page = composeSettingsPage(template, offered);
  assert.match(page, /https:\/\/pms\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Fadmin%2Ftagtog-settings/);
});

test('the live EMS tab requires the clone origin, explicit enablement and native admin access', () => {
  const live = { portalOrigin: 'https://portal.tagtog.id', emsSettingsEmbedEnabled: true, pmsSettingsEmbedEnabled: true };
  const ems = { id: 'ems', frontendUrl: 'https://ems.tagtog.id' };
  const staging = { ...ems, frontendUrl: 'https://ems-staging.tagtog.id' };
  const rights = { emsAdmin: true };
  const pms = { id: 'pms', frontendUrl: 'https://pms.tagtog.id' };
  const offered = settingsApplications(live, [ems, pms], { ...pmsRights, ...rights });
  assert.deepEqual(offered.map(app => app.key), ['pms', 'ems']);
  assert.deepEqual(settingsApplications(live, [staging], rights).map(app => app.origin), [staging.frontendUrl]);
  assert.deepEqual(settingsApplications(live, [staging, ems], rights).map(app => app.origin), [ems.frontendUrl]);
  assert.deepEqual(settingsApplications(live, [ems]), []);
  assert.deepEqual(settingsApplications(live, [{ ...ems, frontendUrl: 'https://admin.ems.kimcommunication.com' }], rights), []);
  assert.deepEqual(settingsApplications({ ...live, emsSettingsEmbedEnabled: false }, [ems], rights), []);
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(composeSettingsPage(template, offered), /https:\/\/ems\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Ftagtog%2Fsettings/);
  const officeUserPage = composeSettingsPage(template, [], { officeUsers: true });
  assert.match(officeUserPage, /Pengaturan aplikasi muncul ketika akunmu memiliki izin admin/);
  assert.doesNotMatch(officeUserPage, /<iframe/);
});

test('CRM settings require explicit embed configuration and current native admin access', () => {
  const local = { ...config, crmSettingsEmbedEnabled: true };
  const crm = entitlement('crm', 19743);
  assert.deepEqual(settingsApplications(local, [crm]), []);
  assert.deepEqual(settingsApplications(config, [crm], { crmAdmin: true }), []);
  const offered = settingsApplications(local, [crm], { crmAdmin: true });
  assert.deepEqual(offered.map(app => app.key), ['crm']);
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(composeSettingsPage(template, offered), /19743\/api\/tagtog\/start\?returnTo=%2Ftagtog%2Fsettings/);
});

test('live CRM settings use the exact entitled production or staging origin', () => {
  const live = { portalOrigin: 'https://portal.tagtog.id', crmSettingsEmbedEnabled: true };
  const production = { id: 'crm', frontendUrl: 'https://crm.tagtog.id' };
  const staging = { id: 'crm', frontendUrl: 'https://crm-staging.tagtog.id' };
  const rights = { crmAdmin: true };
  assert.deepEqual(settingsApplications(live, [production], rights).map(app => app.origin), [production.frontendUrl]);
  assert.deepEqual(settingsApplications(live, [staging], rights).map(app => app.origin), [staging.frontendUrl]);
  assert.deepEqual(settingsApplications(live, [staging, production], rights).map(app => app.origin), [production.frontendUrl]);
  assert.deepEqual(settingsApplications(live, [production]), []);
  assert.deepEqual(settingsApplications(live, [{ ...production, frontendUrl: 'https://crm.tagtog.id.example.com' }], rights), []);
  const template = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(composeSettingsPage(template, settingsApplications(live, [production], rights)),
    /https:\/\/crm\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Ftagtog%2Fsettings/);
});

test('isolated onboarding settings use only their own trusted PMS and EMS origins', () => {
  const onboarding = { portalOrigin: 'http://127.0.0.1:19820', localAppSettings: true, emsSettingsEmbedEnabled: true };
  const rights = { pmsAdmin: true, emsAdmin: true };
  const apps = [entitlement('pms', 19847), entitlement('ems', 19849)];
  assert.deepEqual(settingsApplications(onboarding, apps, rights).map(app => app.key), ['pms', 'ems']);
  assert.deepEqual(settingsApplications(onboarding, [entitlement('pms', 19747)], rights), []);
  assert.deepEqual(settingsApplications(onboarding, apps, { pmsAdmin: true }).map(app => app.key), ['pms']);
  assert.deepEqual(settingsApplications({ ...onboarding, localAppSettings: false }, apps, rights), []);
});
