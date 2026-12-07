'use strict';

const workspace = 'http://127.0.0.1:19720';
const liveWorkspace = 'https://portal.tagtog.id';
const routes = [
  { key: 'pms', label: 'PMS', origin: 'http://127.0.0.1:19747', pane: '/admin/tagtog-settings' },
];
const livePms = { key: 'pms', label: 'PMS', origin: 'https://pms.tagtog.id', pane: '/admin/tagtog-settings' };
const liveEms = { key: 'ems', label: 'EMS', origin: 'https://ems-staging.tagtog.id', pane: '/tagtog/settings' };

function embeddedSettingsEnabled(config) {
  return (config.portalOrigin === workspace && config.localAppSettings === true)
    || (config.portalOrigin === liveWorkspace &&
      (config.pmsSettingsEmbedEnabled === true || config.emsSettingsEmbedEnabled === true));
}

function settingsApplications(config, entitlements, { emsAdmin = false } = {}) {
  if (!embeddedSettingsEnabled(config)) return [];
  const offered = config.portalOrigin === liveWorkspace
    ? [
      ...(config.pmsSettingsEmbedEnabled === true ? [livePms] : []),
      ...(config.emsSettingsEmbedEnabled === true && emsAdmin ? [liveEms] : []),
    ]
    : routes;
  return offered.filter(route => entitlements.some(app => app.id === route.key && app.frontendUrl === route.origin));
}

function composeSettingsPage(template, applications, { officeUsers = false } = {}) {
  const body = '<body class="workspace-page" data-session-state="loading">';
  const markers = [body, '<!-- settings-styles -->', '<!-- settings-view -->'];
  if (!markers.every(marker => template.includes(marker))) throw new Error('Settings slots are missing');
  const tabs = applications.map(({ key, label }, index) =>
    `<button id="settings-tab-${key}" role="tab" type="button" aria-selected="${index === 0}" aria-controls="settings-pane-${key}" tabindex="${index ? -1 : 0}">${label}</button>`
  ).join('');
  const panels = applications.map(({ key, label, origin, pane }, index) => {
    const start = new URL('/api/tagtog/start', origin);
    start.searchParams.set('returnTo', pane);
    return `<div id="settings-pane-${key}" role="tabpanel" aria-labelledby="settings-tab-${key}"${index ? ' hidden' : ''}>
      <iframe title="Pengaturan ${label}" data-settings-src="${start.href}" sandbox="allow-forms allow-same-origin allow-scripts"></iframe>
    </div>`;
  }).join('');
  return template
    .replace('<title>TAGTOG — Your workspace</title>', '<title>Pengaturan · TAGTOG</title>')
    .replace(body, '<body class="workspace-page" data-session-state="loading" data-workspace-view="settings">')
    .replace('<!-- settings-styles -->', '<link rel="stylesheet" href="/assets/application-settings.css"><script defer src="/application-settings.js"></script>')
    .replace('<!-- settings-view -->', () => `<section class="application-settings-view" lang="id" aria-labelledby="application-settings-title">
      <div class="application-settings-header">
        <h1 id="application-settings-title">Pengaturan</h1>
        ${officeUsers ? '<a class="secondary-button application-settings-office" href="/office">Pengguna Kantor</a>' : ''}
      </div>
      ${tabs ? `<div class="application-settings-tabs" role="tablist" aria-label="Aplikasi">${tabs}</div>` : ''}
      ${panels}
    </section>`);
}

module.exports = { composeSettingsPage, embeddedSettingsEnabled, settingsApplications };
