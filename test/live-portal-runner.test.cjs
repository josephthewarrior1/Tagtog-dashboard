'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {directorySource} = require('../ops/live-portal-runner.cjs');

test('CRM directory searches use only the CRM reader and the expected bounded query', () => {
  const crm = '/api/directory/source-ids/CRM/Company';
  const pms = '/api/directory/source-ids/PMS/Client';
  for (const q of ['', 'hpe', 'Bali & Co.', 'résumé']) {
    assert.equal(directorySource('GET', crm + '?' + new URLSearchParams({q, limit:'24'})), 'CRM');
  }
  assert.equal(directorySource('GET', crm), 'CRM');
  assert.equal(directorySource('GET', pms), 'PMS');
  assert.equal(directorySource('GET', '/api/directory/companies/by-source/CRM/Company/1667'), 'CRM');
  assert.equal(directorySource('GET', '/api/directory/companies/by-source/PMS/Client/1'), 'PMS');
  assert.equal(directorySource('POST', crm), undefined);
  for (const invalid of [pms + '?q=hpe&limit=24', crm + '?q=hpe&limit=25', crm + '?q=x&q=y&limit=24',
    crm + '?q=x&limit=24&company=2', crm + '?q=' + 'x'.repeat(161) + '&limit=24',
    crm + '?q=' + 'x+'.repeat(13) + '&limit=24', crm + '/../Client?q=hpe&limit=24',
    '/api/directory/companies/by-source/CRM/Company/1?q=hpe&limit=24']) {
    assert.equal(directorySource('GET', invalid), undefined);
  }
});
