'use strict';
const assert = require('node:assert/strict');
const { loadConfig, createPortalServer } = require('../../server.cjs');

loadConfig().then(config => {
  assert.equal(config.portalOrigin, 'http://127.0.0.1:19720');
  assert.equal(config.iamBaseUrl, 'http://127.0.0.1:19721');
  createPortalServer({...config,localAppSettings:true}).listen(19720, '0.0.0.0', () => {
    console.log('TAGTOG Portal ready on 19720');
  });
}).catch(() => {
  console.error('TAGTOG Docker-local Portal configuration is invalid.');
  process.exitCode = 1;
});
