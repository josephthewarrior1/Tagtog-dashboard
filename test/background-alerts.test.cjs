'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createBackgroundAlerts}=require('../background-alerts.cjs');
const {createBackgroundStore}=require('../background-queue.cjs');
function fixture(rows=[],options={}){
 const session={user:{id:11}},calls=[];
 const store={forCompany(companyId){calls.push(companyId);assert.equal(companyId,3);return structuredClone(rows);}};
 const alerts=createBackgroundAlerts({store,assertAccess:async()=>3,available:()=>true,...options});
 return{session,calls,list:()=>alerts.list(session)};
}
const row=(patch={})=>({projectId:101,configuredBy:11,enabled:true,state:'FAILED',revision:2,scope:{token:'never-return'},history:[{at:'2026-11-11T07:00:00Z',message:'database password secret customer@example.invalid'}],...patch});
test('alerts read only the authenticated company and actor, projecting static messages',async()=>{
 const f=fixture([row(),row({projectId:102,configuredBy:22}),row({projectId:103,configuredBy:undefined})]);
 const value=await f.list();assert.deepEqual(f.calls,[3]);assert.equal(value.companyId,3);assert.equal(value.userId,11);assert.equal(value.total,1);assert.equal(value.items[0].projectId,101);
 assert.doesNotMatch(JSON.stringify(value),/password|secret|customer@|scope|never-return|configuredBy/);
 assert.match(value.items[0].id,/^[a-f0-9]{64}$/);
 assert.deepEqual(value.items,(await f.list()).items);
});
test('healthy, transient, disabled and malformed project rows do not create notices',async()=>{
 const f=fixture(['READY','RETRY_WAIT','RUNNING','OFF'].map(state=>row({state})).concat([row({enabled:false}),row({projectId:0}),row({projectId:Infinity})]));
 assert.deepEqual((await f.list()).items,[]);
});
test('terminal conflicts and paused access surface while pending pause remains visible',async()=>{
 const f=fixture(['FAILED','NEEDS_REVIEW','PAUSED_ACCESS','OFF_PENDING'].map((state,i)=>row({projectId:101+i,state,enabled:state!=='OFF_PENDING'})));
 assert.equal((await f.list()).total,4);
});
test('recovery removes the notice and new revisions have distinct stable identities',async()=>{
 const first=(await fixture([row()]).list()).items[0];
 assert.notEqual(first.id,(await fixture([row({revision:3})]).list()).items[0].id);
 assert.equal((await fixture([row({state:'READY'})]).list()).total,0);
});
test('bounded newest-first notices retain the full count and tolerate invalid dates',async()=>{
 const rows=Array.from({length:25},(_,i)=>row({projectId:i+1,history:[{at:new Date(Date.UTC(2026,10,11,0,i)).toISOString()}]}));
 rows.push(row({projectId:99,history:[{at:'invalid'}]}));
 const value=await fixture(rows).list();assert.equal(value.total,26);assert.equal(value.items.length,20);assert.equal(value.items[0].projectId,25);assert.equal(value.items.at(-1).projectId,6);
});
test('service sessions and invalid human boundaries cannot read notices',async()=>{
 await assert.rejects(fixture([row()],{isServiceSession:()=>true}).list(),{status:403});
 await assert.rejects(fixture([row()],{assertAccess:async()=>null}).list(),{status:401});
 const f=fixture([row()]);f.session.user.id=0;await assert.rejects(f.list(),{status:401});assert.equal(f.calls.length,0);
});
test('fresh access is checked again before returning metadata',async()=>{
 let count=0;const f=fixture([row()],{assertAccess:async()=>++count===1?3:4});
 await assert.rejects(f.list(),{status:403});assert.equal(count,2);
 const g=fixture([row()],{assertAccess:async()=>{if(g.calls.length)g.session.user.id=22;return 3;}});
 await assert.rejects(g.list(),{status:403});
});
test('unconfigured companies return an explicit unavailable response without opening workflow files',async()=>{
 const f=fixture([row()],{available:()=>false});assert.deepEqual(await f.list(),{companyId:3,userId:11,available:false,total:0,items:[]});assert.equal(f.calls.length,0);
});
test('company workflow listing is cloned and rejects unknown companies',()=>{
 const store=createBackgroundStore({companyIds:[1,2]});
 assert.deepEqual(store.forCompany(1),[]);assert.throws(()=>store.forCompany(3));
});
