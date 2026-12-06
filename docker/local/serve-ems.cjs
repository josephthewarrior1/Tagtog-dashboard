'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createEmsServer } = require('/run/tagtog/ems-bff/server.cjs');

const config = JSON.parse(fs.readFileSync('/run/tagtog/ems.json', 'utf8'));
const origins = new Set([19720, 19721, 19748, 19749].map(port => 'http://127.0.0.1:' + port));
assert.equal(config.origin, 'http://127.0.0.1:19749');
assert.equal(config.portalUrl, 'http://127.0.0.1:19720');
assert.equal(config.iamUrl, 'http://127.0.0.1:19721');
assert.equal(config.apiUrl, 'http://127.0.0.1:19748');

const { server } = createEmsServer({
  ...config,
  nativeWorkspaceRoles: false,
  distDir: '/run/tagtog/ems-web',
  fetch(url, options) {
    assert.ok(origins.has(new URL(url).origin), 'Unexpected origin in local EMS');
    return fetch(url, { ...options, redirect: 'error' });
  },
});

server.listen(19749, '0.0.0.0', () => console.log('Local EMS ready on 19749'));
