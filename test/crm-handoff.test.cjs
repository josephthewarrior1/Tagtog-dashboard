'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {parseCrmHandoff}=require('../crm-handoff.cjs');
const url=q=>new URL('http://127.0.0.1:4180/integrations'+q);
test('CRM context accepts only configured instance selector and positive event; plain page has no context',()=>{
 assert.equal(parseCrmHandoff(url('')),null);
 assert.deepEqual(parseCrmHandoff(url('?crmClientId=crm-3&crmEventId=18')),{clientId:'crm-3',eventId:18,search:'?crmClientId=crm-3&crmEventId=18'});
 assert.equal(parseCrmHandoff(url('?crmClientId=crm-3')).eventId,null);
});
test('CRM handoff rejects duplicate parameters, unsafe IDs, arbitrary URLs and caller-selected company',()=>{
 for(const q of ['', '?crmEventId=18','?crmClientId=x&crmClientId=x','?crmClientId=x&crmEventId=1&crmEventId=1','?crmClientId=x&crmEventId=0','?crmClientId=x&crmEventId=-1','?crmClientId=x&crmEventId=9007199254740992','?crmClientId=x&companyId=2','?crmClientId=x&returnTo=https://other.test','?crmClientId=https://other.test'])assert.throws(()=>parseCrmHandoff(url(q),true));
});
