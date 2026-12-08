'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { loadConfig, createPortalServer } = require('../../server.cjs');

loadConfig().then(async config => {
  assert.equal(config.portalOrigin, 'http://127.0.0.1:19720');
  assert.equal(config.iamBaseUrl, 'http://127.0.0.1:19721');
  let officeEmsSettings = config.officeEmsSettings;
  if (config.emsSettingsEmbedEnabled === true && !officeEmsSettings) {
    const ems = JSON.parse(await fs.readFile('/run/tagtog/ems.json', 'utf8'));
    assert.equal(ems.origin, 'http://127.0.0.1:19749');
    assert.equal(ems.apiUrl, 'http://127.0.0.1:19748');
    assert.equal(ems.portalUrl, config.portalOrigin);
    assert.equal(ems.iamUrl, config.iamBaseUrl);
    assert.equal(ems.companyId, config.companyId);
    assert.equal(ems.clientId, config.emsSsoClientId);
    assert.equal(ems.redirectUri, config.emsCallbackUri);
    officeEmsSettings = [{companyId:ems.companyId,clientSecret:ems.clientSecret}];
  }
  createPortalServer({...config,officeEmsSettings,localAppSettings:true}).listen(19720, '0.0.0.0', () => {
    console.log('TAGTOG Portal ready on 19720');
  });
}).catch(() => {
  console.error('TAGTOG Docker-local Portal configuration is invalid.');
  process.exitCode = 1;
});
