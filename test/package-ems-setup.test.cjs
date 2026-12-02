'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createPackageEmsSetup} = require('../package-ems-setup.cjs');

const admin = {};
const policy = (version, active=true, applications=['EMS']) => ({version,active,applications});
const company = (id=7, status='ACTIVE') => ({id,status});
const user = (id, opts={}) => ({id,status:'ACTIVE',company:company(),...opts});
const ready = {profiles:[{application:'EMS',state:'ready'}]};
const unavailable = () => Object.assign(new Error('Unavailable'),{status:503});
const unauthorized = () => Object.assign(new Error('Unauthorized'),{status:401});

async function until(check) {
  const stop = Date.now() + 1500;
  while (Date.now() < stop) {
    const output = check();
    if (output) return output;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail('EMS package setup did not reach expected state');
}

test('package setup selects active staff in the company, caps worker concurrency and preserves a review result',async()=>{
  const visited = [];
  const users = [user(1,{platformAdmin:true}), user(2,{status:'INACTIVE'}), user(3,{company:company(8)}),
    user(4,{company:company(7,'INACTIVE')}), ...Array.from({length:10},(_,i)=>user(11+i)), user(11)];
  const p = policy(1);
  let inFlight = 0, peak = 0, attempts = 0;
  const setup = createPackageEmsSetup({
    sessionActive:()=>true,wait:async()=>{},
    iam:async(session,path)=>{
      assert.equal(session,admin);
      if(path==='/api/companies/7/package')return p;
      if(++attempts===1)throw unavailable();
      return users;
    },
    provision:async(session,office,id)=>{
      assert.equal(session,admin);
      assert.equal(office,7);
      visited.push(id);
      peak=Math.max(peak,++inFlight);
      await new Promise(resolve=>setTimeout(resolve,5));
      inFlight--;
      if(id===11)return {profiles:[{application:'EMS',state:'review',candidateId:95}]};
      if(id===12)return {profiles:[]};
      return ready;
    },
  });
  assert.equal(setup.update(admin,7,p).state,'queued');
  const summary=await until(()=>setup.status(7,p)?.state==='partial' && setup.status(7,p));
  assert.equal(summary.total,10);
  assert.equal(summary.processed,10);
  assert.equal(summary.ready,8);
  assert.equal(summary.review,1);
  assert.equal(summary.skipped,1);
  assert.equal(attempts,2);
  assert(peak>1 && peak<=4);
  assert.deepEqual(visited.sort((a,b)=>a-b),Array.from({length:10},(_,i)=>11+i));
  setup.close();
});

test('remove and re-add while a batch is running reconciles the latest committed package',async()=>{
  const calls=[];
  let currentPolicy=policy(1), release;
  const firstNativeRequest=new Promise(resolve=>{release=resolve});
  const setup=createPackageEmsSetup({
    sessionActive:()=>true,
    iam:async(_,path)=>path.endsWith('/package') ? currentPolicy : [user(11)],
    provision:async(_,companyId,id)=>{
      calls.push([companyId,id]);
      if(calls.length===1)await firstNativeRequest;
      return ready;
    }
  });
  const first=currentPolicy;
  setup.update(admin,7,first);
  await until(()=>calls.length===1);
  currentPolicy=policy(2,true,['CRM']);
  setup.update(admin,7,currentPolicy);
  assert.equal(setup.status(7,currentPolicy),null);
  assert.equal(setup.update(admin,7,first),null);
  currentPolicy=policy(3);
  setup.update(admin,7,currentPolicy);
  assert.equal(setup.status(7,currentPolicy).state,'queued');
  release();
  const report=await until(()=>setup.status(7,currentPolicy)?.state==='completed' && setup.status(7,currentPolicy));
  assert.equal(report.ready,1);
  assert.deepEqual(calls,[[7,11],[7,11]]);
  setup.update(admin,7,currentPolicy);
  assert.equal(setup.status(7,currentPolicy).state,'completed','saving the same completed package does not run again');
  setup.close();
});

test('revoked admin stops work and a different active admin can retry the company',async()=>{
  const p=policy(1), retryAdmin={};
  let oldSessionActive=true, unauthorizedCalls=0, retryCalls=0;
  const setup=createPackageEmsSetup({
    sessionActive:session=>session===retryAdmin || oldSessionActive,
    iam:async(_,path)=>path.endsWith('/package') ? p : Array.from({length:7},(_,i)=>user(11+i)),
    provision:async session=>{
      if(session===retryAdmin){retryCalls++; return ready;}
      unauthorizedCalls++;
      oldSessionActive=false;
      throw unauthorized();
    }
  });
  setup.update(admin,7,p);
  await until(()=>setup.status(7,p)?.state==='partial');
  assert.equal(unauthorizedCalls,1);
  assert.equal(setup.status(7,p).pending,1);
  setup.update(retryAdmin,7,p,true);
  await until(()=>setup.status(7,p)?.state==='completed');
  assert.equal(retryCalls,7);
  assert.equal(setup.status(7,p).ready,7);
  setup.close();
});
