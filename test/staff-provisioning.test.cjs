'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createStaffProvisioning}=require('../staff-provisioning.cjs');
const session={};
function fixture(apps,adapter) {
  const calls=[];
  const catalog=['PMS','EMS','CRM'].map(application=>({companyId:7,id:application.toLowerCase()}));
  const manager=createStaffProvisioning({catalog,iam:async(actor,path)=>{
    assert.equal(actor,session);
    assert.equal(path,'/api/users/11/staff-entitlements?companyId=7');
    return {subject:'11',companyId:7,applications:apps};
  },ensureReady:async()=>{}, provision:async(actor,instance,id,body)=>{
    assert.equal(actor,session); assert.equal(id,11);
    calls.push({app:instance.id,body});return adapter(instance.id,body);
  },makeError:(status,message)=>Object.assign(new Error(message),{status})});
  return {calls,run:(body,application)=>manager.run(session,7,11,body,application)};
}
test('only effective applications get a profile',async()=>{
  const {run,calls}=fixture(['EMS'],()=>({subject:'11',emsUserId:21,active:true}));
  assert.deepEqual(await run({}),{profiles:[{application:'EMS',state:'ready',nativeId:21}]});
  await assert.rejects(run({application:'CRM',existingUserId:42}),{status:403});
  assert.deepEqual(calls,[{app:'ems',body:{}}]);
});
test('bulk EMS setup never provisions another application or an unentitled user',async()=>{
  const expected={subject:'11',emsUserId:21,active:true};
  const entitled=fixture(['CRM','PMS','EMS'],()=>expected);
  assert.deepEqual((await entitled.run({},'EMS')).profiles,
    [{application:'EMS',state:'ready',nativeId:21}]);
  assert.deepEqual(entitled.calls,[{app:'ems',body:{}}]);
  const restricted=fixture(['CRM','PMS'],()=>assert.fail('Staff lacks EMS access'));
  assert.deepEqual(await restricted.run({},'EMS'),{profiles:[]});
});
test('one app conflict preserves other successful profiles; transient failures retry once',async()=>{
  let attempts=0;
  const {run}=fixture(['CRM','PMS','EMS'],app=>{
    if(app==='pms')return {subject:'11',pmsUserId:2,active:true,approved:false};
    if(app==='ems')return {subject:'11',state:'review',candidateId:12};
    if(++attempts===1)throw Object.assign(Error('temporary'),{status:503});
    return {subject:'11',crmUserId:10,active:true};
  });
  const {profiles}=await run({});
  assert.deepEqual(profiles.map(x=>x.state),['ready','inactive','review']);assert.equal(attempts,2);
});
test('confirmation may only bind the selected account, and response must be for this subject',async()=>{
  const {run,calls}=fixture(['CRM','PMS'],()=>({subject:'11',crmUserId:14,active:true}));
  assert.deepEqual((await run({application:'CRM',existingUserId:13})).profiles,[{application:'CRM',state:'pending'}]);
  assert.deepEqual(calls,[{app:'crm',body:{existingUserId:13}}]);
  await assert.rejects(run({application:'CRM',existingUserId:13,role:'ADMIN'}),{status:400});
  const wrong=fixture(['EMS'],()=>({subject:'12',state:'review',candidateId:4}));
  assert.equal((await wrong.run({})).profiles[0].state,'pending');
});
