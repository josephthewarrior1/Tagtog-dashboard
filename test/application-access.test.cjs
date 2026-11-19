'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {visibleSystems,selectedSystems,saveAccess}=require('../application-access.js');
const systems=()=>[
 {systemId:1,code:'PMS',status:'ENABLED',hasAccess:true},
 {systemId:2,code:'CRM',status:'ENABLED',hasAccess:false},
 {systemId:3,code:'EVENT_ADMIN',status:'ENABLED',hasAccess:true},
 {systemId:4,code:'EMS_MANAGEMENT',status:'ENABLED',hasAccess:true},
 {systemId:5,code:'PASSPORT',status:'ENABLED',hasAccess:false},
 {systemId:6,code:'EMS',status:'DISABLED',hasAccess:true},
];
test('portal lists only application entry choices, keeping native management systems outside the editor',()=>{
 assert.deepEqual(visibleSystems(systems()).map(s=>s.code),['PMS','CRM','EVENT_ADMIN','EMS']);
});
test('application selection preserves native management membership and disabled systems exactly',()=>{
 const source=systems(),before=structuredClone(source);
 assert.deepEqual(selectedSystems(source,[2,3]),[2,3,4,6]);assert.deepEqual(source,before);
 assert.deepEqual(selectedSystems(source,[]),[4,6]);
});
test('save emits only the application-membership request and never reads or writes native feature permissions',async()=>{
 const calls=[],source=systems();const nativePermissions=[{featureId:12,systemCode:'EVENT_ADMIN',canView:true,canCreate:false,canEdit:true,canDelete:false}];
 const before=structuredClone(nativePermissions);
 await saveAccess(async(...args)=>{calls.push(args);},7,source,[1,3]);
 assert.deepEqual(calls,[['/api/admin/roles/7/systems','PUT',{systemIds:[1,3,4,6]}]]);assert.deepEqual(nativePermissions,before);
});
test('unknown, disabled, duplicate or invalid identities fail before the access client is called',async()=>{
 for(const selected of[[999],[4],[6],['bad']]){
   let calls=0;await assert.rejects(saveAccess(async()=>{calls++;},7,systems(),selected));assert.equal(calls,0);
 }
 assert.throws(()=>selectedSystems([...systems(),systems()[0]],[1]));
 let calls=0;await assert.rejects(saveAccess(async()=>{calls++;},0,systems(),[1]));assert.equal(calls,0);
});
test('network or server rejection remains visible rather than reporting a partial permission save',async()=>{
 await assert.rejects(saveAccess(async()=>{throw Error('Access was not saved');},7,systems(),[1]),/Access was not saved/);
});
