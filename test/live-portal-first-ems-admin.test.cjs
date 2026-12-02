'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {test} = require('node:test');
const {createPortalServer} = require('../server.cjs');

test('platform admin can appoint first scoped EMS admin in the verified clone only', async t => {
  const modern = 'http://127.0.0.1:18182';
  const legacy = 'http://127.0.0.1:18183';
  const ems = 'http://127.0.0.1:18184';
  const scan = 'http://127.0.0.1:18187';
  const portal = 'http://127.0.0.1:4180';
  const company = {id:1, name:'KIM fixture', status:'ACTIVE'};
  const platform = {id:10,email:'platform@example.test',status:'ACTIVE',company:null,
    roles:['SUPER_ADMIN'],officeAdmin:false,platformAdmin:true};
  const staff = {id:11,email:'staff@example.test',fullName:'EMS Staff',status:'ACTIVE',company,
    roles:['TAGTOG_APP_EMS'],officeAdmin:false,platformAdmin:false};
  const other = {...staff,id:12,email:'other@example.test',company:{...company,id:2}};
  const scanner = {...staff,id:13,email:'scanner@example.test'};
  const users=[platform,staff,other,scanner];
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'tagtog-first-admin-fixture-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const roster=path.join(directory,'roster.json');
  await fs.writeFile(roster,JSON.stringify(users.map(user=>user.email)),{mode:0o600});
  const envelope=data=>Response.json({data});
  const client={id:'ems',companyId:1,clientId:'ems-fixture',frontendUrl:ems,redirectUri:ems+'/api/tagtog/callback'};
  let assigned=false;
  let packageActive=true;
  const relay=[];
  const fetch=async (input,options) => {
    const url=new URL(input);
    const data=options.body?JSON.parse(options.body):null;
    const token=options.headers.Authorization?.slice(7);
    const actor=users.find(user=>user.email===token);
    if (url.origin===ems) {
      if (url.pathname==='/api/tagtog/scanner-access') {
        if (data.code==='s'.repeat(32)) return envelope({scope:'SCANNER',canManageEms:false});
        return envelope({scope:'WORKSPACE',canManageEms:assigned});
      }
      assert.equal(url.pathname,'/api/tagtog/admin/companies/1/first-super-admin');
      assert.equal(actor,platform);
      assert.equal(options.headers.Origin,undefined);
      relay.push([options.method,data]);
      if (options.method==='GET') return envelope({companyId:1,configured:assigned,
        managerSubjects:assigned?['11']:[],eligibleSubjects:assigned?[]:['11','12','999']});
      assert.deepEqual(data,{subject:'11'});
      if (assigned) return Response.json({error:{code:'CONFLICT'}},{status:409});
      assigned=true;
      return envelope({companyId:1,subject:'11',assigned:true});
    }
    assert.equal(url.origin,modern);
    if (url.pathname==='/api/auth/login') return envelope({accessToken:data.email,refreshToken:'synthetic-refresh',expiresIn:1200});
    if (url.pathname==='/api/me') return envelope(actor);
    if (url.pathname==='/api/users') return envelope(users);
    if (/^\/api\/users\/\d+$/.test(url.pathname)) return envelope(users.find(u=>u.id===Number(url.pathname.split('/').at(-1))));
    if (url.pathname==='/api/companies/1/package') return envelope({active:packageActive,applications:['EMS']});
    if (url.pathname==='/api/me/applications') return envelope(actor?.company?.id===1?[client]:[]);
    if (url.pathname==='/api/sso/authorize') return envelope({code:(actor===scanner?'s':'c').repeat(32)});
    return envelope([]);
  };
  const service=createPortalServer({portalOrigin:portal,iamBaseUrl:modern,legacyIamBaseUrl:legacy,modernIamAccountsFile:roster,
    companyId:1,pmsEnabled:false,emsEnabled:true,emsBaseUrl:ems,emsFrontendUrl:ems,
    emsCallbackUri:client.redirectUri,emsSsoClientId:client.clientId,emsScannerOrigin:scan,cloneLaunchOnly:true,
    officeEmsFirstAdminOrigin:ems,fetch});
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  t.after(()=>new Promise(resolve=>service.close(resolve)));
  const send=(endpoint,method='GET',headers={},body)=>new Promise((resolve,reject)=>{
    const req=http.request('http://127.0.0.1:'+service.address().port+endpoint,
      {method,headers:{Host:'127.0.0.1:4180',...headers,
        ...(body===undefined?{}:{Origin:portal,'Content-Type':'application/json'})}},res=>{
      const pieces=[];
      res.on('data',piece=>pieces.push(piece));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:()=>JSON.parse(Buffer.concat(pieces))}));
    });
    req.on('error',reject);
    req.end(body===undefined?undefined:JSON.stringify(body));
  });
  async function login(user) {
    const create=await send('/api/auth/login','POST',{}, {email:user.email,password:'synthetic-password'});
    assert.equal(create.status,200);
    const Cookie=create.headers['set-cookie'][0].split(';')[0];
    const view=(await send('/api/session','GET',{Cookie})).body();
    return {Cookie,'X-CSRF-Token':view.csrfToken};
  }
  const adminHeaders=await login(platform);
  const adminSession=(await send('/api/session','GET',adminHeaders)).body();
  assert.equal(adminSession.platformAdminManagement,false);
  assert.equal((await send('/api/admin/platform-admins','GET',adminHeaders)).status,404);
  assert.equal((await send('/admin/platform-admins','GET',adminHeaders)).headers.location,'/admin');
  const staffHeaders=await login(staff);
  const scannerHeaders=await login(scanner);
  const route='/api/admin/companies/1/first-super-admin';
  assert.equal((await send('/api/admin/application-instances','GET',adminHeaders)).body()[0].apps[0].firstSuperAdmin,true);
  assert.equal((await send(route,'GET',staffHeaders)).status,403);
  assert.equal((await send('/api/admin/companies/2/first-super-admin','GET',adminHeaders)).status,404);
  assert.equal((await send(route,'PUT',{Cookie:adminHeaders.Cookie},{subject:'11'})).status,403);
  assert.equal((await send(route,'PUT',adminHeaders,{subject:'12'})).status,422);
  packageActive=false;
  assert.equal((await send(route,'GET',adminHeaders)).status,409);
  packageActive=true;
  assert.deepEqual((await send(route,'GET',adminHeaders)).body().candidates.map(user=>user.id),[11]);
  assert.equal((await send('/office/ems','GET',staffHeaders)).status,403);
  assert.equal((await send('/office/ems','GET',scannerHeaders)).status,403);
  assert.match((await send('/launch/ems-scanner','GET',scannerHeaders)).headers.location,/18187\/$/);
  assert.deepEqual((await send(route,'PUT',adminHeaders,{subject:'11'})).body(),{companyId:1,subject:'11',assigned:true});
  assert.equal((await send(route,'PUT',adminHeaders,{subject:'11'})).status,409);
  assert.deepEqual((await send(route,'GET',adminHeaders)).body().managers.map(user=>user.id),[11]);
  const staffSession=(await send('/api/session','GET',staffHeaders)).body();
  assert.equal(staffSession.officeEmsSettingsEnabled,true);
  assert.equal(staffSession.officeEmsRoleAdminEnabled,false);
  assert.equal((await send('/api/session','GET',scannerHeaders)).body().officeEmsSettingsEnabled,false);
  assert.equal((await send('/office/ems','GET',staffHeaders)).headers.location,ems+'/api/tagtog/start?returnTo=%2Fadmin%2Froles');
  assert.deepEqual(relay.map(([method])=>method),['GET','PUT','PUT','GET']);
});
