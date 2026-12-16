'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createOfficeSetup}=require('../office-setup.cjs');

const company={id:27,code:'DAHLIA',name:'Kantor Dahlia',status:'ACTIVE'};
const owner={id:34,company,officeAdmin:true,status:'ACTIVE',fullName:'Admin Dahlia',email:'owner@example.invalid'};
const request=(apps=['PMS','CRM','EMS'])=>({company,owner:{...owner,password:'test-only-secret'},
  package:{name:'Paket uji',applications:apps,endsAt:new Date(Date.now()+3600000).toISOString()}});
const makeError=(status,message)=>Object.assign(new Error(message),{status});

function fixture() {
  const data={creates:0,packages:0,setup:0,attachments:0,roles:{},grants:[],saved:[],authorized:true,admin:true};
  const store=new Map();
  const runner={
    list:()=>structuredClone([...store.values()]),
    save:job=>{store.set(job.company.id,structuredClone(job));data.saved.push(JSON.stringify(job));},
    async preflight(){ if (data.unavailable) throw Error(); },
    registration:()=>({}),
    async prepare(job,progress) {
      data.setup++;
      await data.wait;
      for (const app of job.plan.applications.filter(code=>!job.previousApps?.includes(code))) {
        progress(app,'starting');
        if (data.failure===app) {progress(app,'failed'); throw Error('private connection error');}
        progress(app,'connected');
      }
    },
    close(){},
  };
  const build=()=>createOfficeSetup({
    runner,makeError,active:()=>data.authorized,
    createOffice:async()=>{data.creates++;return {company,owner};},
    attach:(job,registration,apps)=>{data.attachments++;data.catalog=apps;},
    iam:async(session,path,opts)=>{
      if (path==='/api/office/admins/34') return {enabled:data.admin};
      if (path==='/api/users/34') return owner;
      if (path==='/api/companies/27') return company;
      assert.equal(path,'/api/companies/27/package');
      if (opts?.method==='PUT') {
        const version=data.policy?.version ?? 0;
        assert.equal(opts.body.expectedVersion,version);
        data.packages++;
        data.policy={...opts.body,version:version+1,effectiveStatus:'ACTIVE'};
        if (data.timeout) throw makeError(503,'test');
      }
      return data.policy??null;
    },
    readRoles:async(session,id,who,apps)=>({profiles:apps.map(application=>({application,
      state:data.roles[application]?'ready':'missing',role:data.roles[application]}))}),
    provision:async(session,id,who,roles)=>{
      assert.equal(id,company.id);assert.equal(who,owner.id);
      data.grants.push(roles);
      for (const [app,role] of Object.entries(roles)) if (app!==data.pending) data.roles[app]=role;
    },
  });
  const controller=build();
  return {controller,build,data};
}

async function finish(controller) {
  for (let n=0;n<20;n++) {
    const result=controller.get(company.id);
    if (result.status!=='running') return result;
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.fail('Setup did not settle');
}

test('a subset grants only the requested apps, stores no owner password, and does not repeat on refresh',async()=>{
  const {controller,data,build}=fixture();
  await controller.create({},request(['EMS','PMS']));
  controller.retry({},company.id);
  const result=await finish(controller);
  assert.equal(result.status,'ready');
  assert.deepEqual(data.grants,[{PMS:'ADMIN',EMS:'OFFICE_EVENT_EDITOR'}]);
  assert.deepEqual(data.policy.applications,['PMS','EMS']);
  assert.deepEqual(controller.pending(),[]);
  assert.deepEqual(build().retry({},company.id),result);
  assert.equal(data.setup,1);
  assert.equal(data.packages,1);
  assert.equal(data.creates,1);
  assert(!data.saved.join('').match(/password|test-only-secret|owner@example|Admin Dahlia/));
  assert.throws(()=>controller.retry({},98),{status:404});
});

test('invalid package, injected permission, or failed preflight creates nothing',async()=>{
  const {controller,data}=fixture();
  for (const apps of [[],['PMS','PMS'],['CRM','ADMIN'],['__proto__'],[{}],['crm']]) {
    await assert.rejects(controller.create({},request(apps)),{status:400});
  }
  for (const overrides of [{roles:{CRM:'ADMIN'}},{baseUrl:'http://127.0.0.1:1'},{endsAt:'2020-01-01T00:00:00Z'},
    {endsAt:'2099-02-31T11:59:00Z'},{endsAt:'2099-02-11T24:00:00Z'},{name:' '}]) {
    const input=request();
    Object.assign(input.package,overrides);
    await assert.rejects(controller.create({},input),{status:400});
  }
  data.unavailable=true;
  await assert.rejects(controller.create({},request()),{status:503});
  assert.equal(data.creates,0);
});

test('failed native startup does not activate the package or publish incomplete workspaces',async()=>{
  const {controller,data,build}=fixture();
  data.failure='CRM';
  await controller.create({},request());
  const result=await finish(controller);
  assert.equal(result.status,'blocked');
  assert.equal(result.applications[1].state,'failed');
  assert(!JSON.stringify(result).includes('connection error'));
  assert.equal(data.attachments+data.packages,0);
  data.failure=null;
  const resumed=build();
  resumed.retry({},company.id);
  resumed.retry({},company.id);
  assert.equal((await finish(resumed)).status,'ready');
  assert.equal(data.creates,1);
  assert.equal(data.packages,1);
  assert.equal(data.attachments,1);
});

test('a lost IAM response and a partial profile write both resume without resubmitting completed grants',async()=>{
  const {controller,data}=fixture();
  data.timeout=true;
  await controller.create({},request());
  assert.equal((await finish(controller)).status,'blocked');
  data.timeout=false;
  data.pending='CRM';
  controller.retry({},company.id);
  assert.equal((await finish(controller)).status,'blocked');
  data.pending=null;
  controller.retry({},company.id);
  assert.equal((await finish(controller)).status,'ready');
  assert.equal(data.packages,1);
  assert.equal(data.attachments,1);
  assert.deepEqual(data.grants[1],{CRM:'ADMIN'});
});

test('expired admin session or removed office admin cannot activate the package',async()=>{
  for (const key of ['authorized','admin']) {
    const {controller,data}=fixture();
    let release;
    data.wait=new Promise(done=>{release=done;});
    await controller.create({},request());
    await new Promise(resolve=>setImmediate(resolve));
    data[key]=false;
    release();
    assert.equal((await finish(controller)).status,'blocked');
    assert.equal(data.packages,0);
    assert.deepEqual(data.grants,[]);
  }
});

test('a different or suspended policy is never overwritten on retry',async()=>{
  const {controller,data}=fixture();
  data.pending='EMS';
  await controller.create({},request());
  await finish(controller);
  data.policy={...data.policy,version:2,status:'SUSPENDED'};
  controller.retry({},company.id);
  const result=await finish(controller);
  assert.equal(result.status,'blocked');
  assert.match(result.message,/diubah/);
  assert.equal(data.packages,1);
  assert.equal(data.grants.length,1);
});

test('never elevate an existing role when the setup is retried',async()=>{
  const {controller,data}=fixture();
  data.roles.PMS='USER';
  await controller.create({},request(['PMS']));
  assert.equal((await finish(controller)).status,'blocked');
  assert.equal(data.roles.PMS,'USER');
  assert.deepEqual(data.grants,[]);
});

test('an interrupted setup resumes exactly once and late results cannot overwrite it',async()=>{
  const {controller,data,build}=fixture();
  let release;
  data.wait=new Promise(done=>{release=done;});
  await controller.create({},request(['PMS','EMS']));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(data.setup,1);
  controller.close();
  const resumed=build();
  assert.equal(resumed.pending().length,1);
  assert.match(resumed.get(company.id).message,/terhenti/);
  data.wait=undefined;
  resumed.retry({},company.id);
  assert.equal((await finish(resumed)).status,'ready');
  const saved=data.saved.length;
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(data.saved.length,saved);
  assert.equal(build().get(company.id).status,'ready');
  assert.equal(data.creates,1);
  assert.equal(data.packages,1);
  assert.equal(data.grants.length,1);
});

async function withOffice(apps=['EMS']) {
  const f=fixture();
  await f.controller.create({},request(apps));
  assert.equal((await finish(f.controller)).status,'ready');
  const plan=(applications)=>({...request(applications).package,status:'ACTIVE',
    startsAt:f.data.policy.startsAt,expectedVersion:f.data.policy.version});
  const change=(input)=>f.controller.changePackage({},company.id,input,async()=>{
    f.data.policy={...input,version:input.expectedVersion+1,effectiveStatus:'ACTIVE'};
    return f.data.policy;
  });
  return {...f,plan,change};
}

test('adding CRM reuses the office, existing roles and database catalog across downgrades and restarts',async()=>{
  const {controller,data,build,plan,change}=await withOffice();
  data.roles.EMS='WORKSPACE_READER';
  const result=await change(plan(['EMS','CRM']));
  assert.equal(result.officeSetup.upgrade,true);
  assert.deepEqual(result.officeSetup.applications.map(r=>r.application),['CRM']);
  assert.equal((await finish(controller)).status,'ready');
  assert.deepEqual(data.grants.at(-1),{CRM:'ADMIN'});
  assert.equal(data.roles.EMS,'WORKSPACE_READER');
  assert.equal(data.policy.version,2);
  assert.equal((await change(plan(['CRM']))).version,3);
  await change(plan(['PMS','CRM']));
  assert.equal((await finish(controller)).status,'ready');
  build();
  assert.deepEqual(data.catalog.sort(),['CRM','EMS','PMS']);
  assert.equal((await change(plan(['CRM','PMS','EMS']))).version,5);
  assert.equal(data.creates,1);
  assert.equal(data.grants.length,3);
  assert.equal(data.roles.EMS,'WORKSPACE_READER');
});
test('an identical package written elsewhere during preparation does not grant new roles',async()=>{
  const {controller,plan,change,data,build}=await withOffice();
  const next=plan(['EMS','CRM']);
  let release;
  data.wait=new Promise(done=>{release=done;});
  await change(next);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(data.setup,2);
  data.policy={...next,version:2,effectiveStatus:'ACTIVE'};
  release();
  assert.equal((await finish(controller)).status,'blocked');
  const resumed=build();
  resumed.retry({},company.id);
  assert.equal((await finish(resumed)).status,'blocked');
  assert.equal(data.packages,1);
  assert.deepEqual(data.grants,[{EMS:'OFFICE_EVENT_EDITOR'}]);
});
test('failed upgrade keeps previous package, blocks a second edit and resumes only missing apps',async()=>{
  const {controller,data,build,change,plan}=await withOffice();
  data.failure='CRM';
  await change(plan(['EMS','CRM']));
  await assert.rejects(change(plan(['PMS'])),{status:423});
  assert.equal((await finish(controller)).status,'blocked');
  assert.deepEqual(data.policy.applications,['EMS']);
  data.failure=null;
  const resumed=build();
  assert.deepEqual(data.catalog,['EMS']);
  resumed.retry({},company.id);
  assert.equal((await finish(resumed)).status,'ready');
  assert.deepEqual(data.grants.at(-1),{CRM:'ADMIN'});
  assert.equal(data.policy.version,2);
});
test('a timed out package upgrade retries its grant without creating another package version',async()=>{
  const {controller,data,build,change,plan}=await withOffice();
  data.timeout=true;
  await change(plan(['CRM','EMS']));
  assert.equal((await finish(controller)).status,'blocked');
  data.timeout=false;
  const restarted=build();
  restarted.retry({},company.id);
  assert.equal((await finish(restarted)).status,'ready');
  assert.equal(data.packages,2);
  assert.equal(data.setup,2);
  assert.equal(data.grants.length,2);
});
test('reject stale, inactive, invalid, delegated and conflicting upgrade requests before publishing a policy',async()=>{
  const {controller,data,plan,change}=await withOffice();
  const input=plan(['PMS','EMS']);
  await assert.rejects(change({...input,expectedVersion:2}),{status:409});
  for(const override of [{status:'SUSPENDED'},{startsAt:'2099-01-01T00:00:00Z'},{apps:[]},{applications:['OTHER']}]){
    await assert.rejects(change({...input,...override}),{status:400});
  }
  data.authorized=false;
  await assert.rejects(change(input),{status:403});
  data.authorized=true;
  data.unavailable=true;
  await assert.rejects(change(input),{status:503});
  data.unavailable=false;
  let release;
  data.wait=new Promise(resolve=>{release=resolve;});
  await change(input);
  await new Promise(resolve=>setImmediate(resolve));
  data.policy={...data.policy,status:'SUSPENDED',version:2};
  release();
  assert.equal((await finish(controller)).status,'blocked');
  assert.equal(data.policy.status,'SUSPENDED');
  assert.equal(data.packages,1);
  assert.equal(data.grants.length,1);
});

test('a local runner refuses remote workspaces before any database or file operation',()=>{
  const {createLocalPortal}=require('../ops/local-office/start.cjs');
  const localOffice={portalOrigin:'http://127.0.0.1:21001',iamBaseUrl:'http://127.0.0.1:21002'};
  const remote='https://service.example.invalid';
  assert.throws(()=>createLocalPortal({localOffice:{...localOffice,iamBaseUrl:remote},portal:{}}),/Loopback/);
  const remoteApp={baseUrl:remote,frontendUrl:'http://127.0.0.1:21008',
    callbackUri:'http://127.0.0.1:21008/api/tagtog/callback',clientId:'local-only'};
  assert.throws(()=>createLocalPortal({localOffice,portal:{companyId:1,
    companyInstances:[{companyId:2,apps:{crm:remoteApp}}]}}),/Loopback/);
});

test('only one local runner owns a registry, and it refuses to attach a mismatched office or client',t=>{
  const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
  const {createLocalOfficeRunner}=require('../ops/local-office/runner.cjs');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'tagtog-local-office-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const clientsFile=path.join(directory,'clients.json');
  const config={portalOrigin:'http://127.0.0.1:21001',iamBaseUrl:'http://127.0.0.1:21002',
    directory,clientsFile,portBase:26000,pg:{port:21000,user:'fixture',database:'iam_fixture',
      dataDir:directory,passwordFile:clientsFile,psql:path.join(directory,'unused')}};
  const client={companyId:27,clientId:'ems-office-27',systemCode:'EVENT_ADMIN',clientSecret:'fixture',
    redirectUri:'http://127.0.0.1:26167/api/tagtog/callback'};
  fs.writeFileSync(clientsFile,JSON.stringify([client]));
  const runner=createLocalOfficeRunner(config);
  t.after(()=>runner.close());
  assert.throws(()=>createLocalOfficeRunner(config),/already active/);
  const job={company,ownerId:34,mounted:true,plan:{applications:['EMS']}};
  assert.throws(()=>runner.registration(job));
  const office={companyId:27,code:company.code,ownerId:34,apps:{EMS:{clientId:client.clientId,secret:'fixture',
    baseUrl:'http://127.0.0.1:26166',frontendUrl:'http://127.0.0.1:26167'}}};
  fs.writeFileSync(path.join(directory,'office-27.json'),JSON.stringify(office));
  assert.deepEqual(Object.keys(runner.registration(job).instance.apps),['ems']);
  assert.throws(()=>runner.registration({...job,ownerId:35}));
  fs.writeFileSync(clientsFile,JSON.stringify([{...client,companyId:28}]));
  assert.throws(()=>runner.registration(job));
  runner.close();
  const resumed=createLocalOfficeRunner(config);
  resumed.close();
});
