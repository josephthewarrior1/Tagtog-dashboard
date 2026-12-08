'use strict';

function nativeProfileBackends(catalog, entries = [], reserved = []) {
  if (!Array.isArray(entries)) throw new Error('Invalid native application profile configuration');
  const backends = new Map();
  const used = new Set(reserved.filter(Boolean));
  for (const entry of entries) {
    const instance = catalog.find(app => app.companyId === entry?.companyId && app.id === entry?.app);
    if (!instance || backends.has(instance)) throw new Error('Invalid native application profile instance');
    if (entry.provisioningOnly !== undefined && typeof entry.provisioningOnly !== 'boolean') {
      throw new Error('Invalid native application profile mode');
    }
    const url = new URL(entry.baseUrl ?? instance.baseUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/' || url.username || url.password || url.search || url.hash ||
      used.has(url.origin) || catalog.some(app => app.frontendUrl === url.origin || app !== instance && app.baseUrl === url.origin)) {
      throw new Error('Native application profiles require a private backend origin');
    }
    used.add(url.origin);
    backends.set(instance, { baseUrl: url.origin, provisioningOnly: entry.provisioningOnly === true });
  }
  return backends;
}

function verifiedProfile(result, subject, companyId) {
  if (result?.subject !== String(subject) || result.companyId !== companyId ||
    typeof result.linked !== 'boolean' || typeof result.ready !== 'boolean' ||
    typeof result.canManageSettings !== 'boolean' ||
    (!result.linked && result.ready) || (!result.ready && result.canManageSettings)) return null;
  return { linked: result.linked, ready: result.ready, canManageSettings: result.canManageSettings };
}

module.exports = { nativeProfileBackends, verifiedProfile };
