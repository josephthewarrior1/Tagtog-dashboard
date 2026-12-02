'use strict';
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const os=require('node:os');
const path=require('node:path');
const {mkdtemp,writeFile,rm}=require('node:fs/promises');
const {test}=require('node:test');
const {createPortalServer}=require('../server.cjs');

test('ordinary office admin can create staff while PMS and other identities remain denied',async t=>{
  const portal='http://127.0.0.1:4180';
  const modern='http://127.0.0.1:16884';
  const legacy='http://127.0.0.1:16886';
  const admin='admin@example.test';
  const owner='owner@example.test';
  const existingOfficeAdmin='existing-office-admin@example.test';
  const ordinaryStaff='ordinary-staff@example.test';
  const staff='staff@example.test';
  const unregistered='shadow@example.test';
  const key='2'.repeat(64);
  const password='synthetic-password';
  const company={id:42,name:'Uji Kantor',status:'ACTIVE',code:'TEST_OFFICE'};
  const lookups=[];
  const logins=[];
  const revocations=[];
  let lookupAvailable=true;
  let platformWrites=0;
  let staffWrites=0;
  let staffLimitReached=false;
  const people=new Map([
    [admin,{id:10,email:admin,status:'ACTIVE',company:null,platformAdmin:true,officeAdmin:false,roles:['SUPER_ADMIN']}],
    [unregistered,{id:90,email:unregistered,status:'ACTIVE',company,officeAdmin:false,roles:[]}],
    [existingOfficeAdmin,{id:91,email:existingOfficeAdmin,status:'ACTIVE',company,officeAdmin:true,roles:[]}],
  ]);
  const registered=new Set();
  const dir=await mkdtemp(path.join(os.tmpdir(),'tagtog-office-link-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=name=>path.join(dir,name);
  await writeFile(file('roster'),JSON.stringify([admin,existingOfficeAdmin]),{mode:0o600});
  await writeFile(file('pms'),JSON.stringify([unregistered,existingOfficeAdmin]),{mode:0o600});
  await writeFile(file('key'),key,{mode:0o600});
  const result=data=>Response.json({data});
  const mock=async(url,options)=>{
    const target=new URL(url);
    const method=options.method;
    const input=options.body?JSON.parse(options.body):{};
    const token=options.headers.Authorization?.slice(7);
    const main=target.origin===modern;
    if(target.pathname==='/api/internal/login-routing/lookup'){
      assert.ok(main);
      assert.equal(method,'POST');
      assert.deepEqual(Object.keys(input),['email']);
      assert.equal(token,key);
      lookups.push(input.email);
      if(!lookupAvailable)return new Response('',{status:503});
      const match=people.get(input.email);
      return result({exists:!!match,registered:registered.has(input.email),
        ...(registered.has(input.email)?{subject:match.id}:{})});
    }
    if(target.pathname==='/api/auth/login'){
      logins.push([target.origin,input.email]);
      assert.equal(input.password,password);
      return result({accessToken:input.email,refreshToken:'refresh:'+input.email,expiresIn:1200});
    }
    if(target.pathname==='/api/auth/logout'){
      revocations.push(input.refreshToken);
      return new Response(null,{status:204});
    }
    if(target.pathname==='/api/me'){
      return main?result(people.get(token)):result({id:110,email:token,status:'ACTIVE',officeAdmin:true,
        company:{id:99,status:'ACTIVE'},platformAdmin:true,roles:['SUPER_ADMIN']});
    }
    if(target.pathname==='/api/companies/with-owner'){
      assert.equal(token,admin);
      platformWrites++;
      const row={id:22,email:input.owner.email,fullName:input.owner.fullName,
        status:'ACTIVE',officeAdmin:true,company,platformAdmin:false,roles:[]};
      registered.add(row.email);
      people.set(row.email,row);
      return result({company,owner:{...row,portalLoginRegistered:true}});
    }
    if(target.pathname==='/api/office/staff'){
      assert.ok([owner,existingOfficeAdmin].includes(token));
      if(method==='GET') return result({company:{id:42,name:company.name},applications:['EMS'],users:[],staffCreation:{limit:9,used:2,remaining:7}});
      staffWrites++;
      if(staffLimitReached) return Response.json({error:{code:'OFFICE_STAFF_LIMIT_REACHED'}},{status:409});
      const row={id:32+staffWrites,email:input.email,fullName:input.fullName,status:'ACTIVE',company,officeAdmin:false,
        packageAccess:input.packageAccess,platformAdmin:false,roles:[]};
      registered.add(row.email);
      people.set(row.email,row);
      return result(row);
    }
    return result([]);
  };
  const server=createPortalServer({portalOrigin:portal,iamBaseUrl:modern,legacyIamBaseUrl:legacy,
    modernIamAccountsFile:file('roster'),accountActivationRosterFile:file('pms'),officeLoginLookupKeyFile:file('key'),
    officeOwnerOnCreate:true,officeStaffCreationSettings:true,companyId:42,pmsEnabled:false,fetch:mock});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const send=(endpoint,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const req=http.request(origin+endpoint,{method,headers:{Host:'127.0.0.1:4180',...headers,
      ...(body===undefined?{}:{'Content-Type':'application/json',Origin:portal})}},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString(),
        json:()=>JSON.parse(Buffer.concat(chunks))}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(body===undefined?undefined:JSON.stringify(body));
  });
  const post=(endpoint,body,headers)=>send(endpoint,{method:'POST',body,headers});
  const auth=(email,options={})=>post('/api/auth/login',{email,password,...options});
  async function session(email, options) {
    const signed=await auth(email,options);
    assert.equal(signed.status,200,signed.text);
    const Cookie=signed.headers['set-cookie'][0].split(';')[0];
    const reply=await send('/api/session',{headers:{Cookie}});
    assert.equal(reply.status,200);
    const view=reply.json();
    return {view,headers:{Cookie,'X-CSRF-Token':view.csrfToken}};
  }
  assert.equal((await send('/login?office=42')).status,200);
  assert.match((await send('/login?office=42')).text,/Masuk ke kantor/);
  assert.equal((await send('/login?office=42&office=99')).status,404);
  assert.equal((await send('/login?office=42&workspace=pms')).status,404);
  assert.equal((await send('/login?office=9999999999999999')).status,404);
  const platform=await session(admin);
  assert.equal(platform.view.officeOwnerOnCreate,true);
  assert.equal(lookups.length,0);
  assert.equal((await send('/login?office=42',{headers:platform.headers})).headers.location,'/logout?office=42');
  const ownerRequest={company:{name:company.name,code:company.code,status:'ACTIVE'},
    owner:{email:owner,fullName:'Synthetic Owner',password}};
  const create='/api/admin/companies/with-owner';
  lookupAvailable=false;
  assert.equal((await post(create,ownerRequest,platform.headers)).status,503);
  assert.equal(platformWrites,0);
  lookupAvailable=true;
  const created=await post(create,ownerRequest,platform.headers);
  assert.equal(created.status,201,created.text);
  assert.equal(created.json().loginPath,'/login?office=42');
  assert.doesNotMatch(created.text,/synthetic-password/);
  assert.equal((await post(create,ownerRequest,platform.headers)).status,409);
  assert.equal(platformWrites,1);
  const inconsistent=await auth(owner,{office:43});
  assert.equal(inconsistent.status,401);
  assert.equal(inconsistent.headers['set-cookie'],undefined);
  assert.deepEqual(revocations,['refresh:'+owner]);
  const attempts=logins.length;
  assert.equal((await auth(unregistered,{office:42})).status,401);
  assert.equal((await auth(owner,{office:42,workspace:'pms'})).status,401);
  assert.equal(logins.length,attempts);
  const oldLogin=await session(owner);
  assert.deepEqual(logins.at(-1),[legacy,owner]);
  assert.equal(oldLogin.view.user.company,null);
  assert.equal(oldLogin.view.officeOwnerOnCreate,false);
  const pms=await session(unregistered,{workspace:'pms'});
  assert.deepEqual(logins.at(-1),[modern,unregistered]);
  assert.equal(pms.view.signInWorkspace,'pms');
  assert.equal(pms.view.officeLoginPath,undefined);
  const office=await session(owner,{office:42});
  assert.deepEqual(logins.at(-1),[modern,owner]);
  assert.equal(office.view.isAdmin,false);
  assert.equal(office.view.officeStaffCreateEnabled,true);
  assert.equal(office.view.officeLoginPath,'/login?office=42');
  assert.equal((await post(create,ownerRequest,office.headers)).status,403);
  const roster=await send('/api/office/staff',{headers:office.headers});
  assert.equal(roster.json().company.id,42);
  const staffInput={email:staff,password,fullName:'Synthetic Staff',packageAccess:{mode:'RESTRICTED',applications:['EMS']}};
  const hired=await post('/api/office/staff',staffInput,office.headers);
  assert.equal(hired.status,201,hired.text);
  assert.equal(hired.json().loginPath,'/login?office=42');
  assert.deepEqual(hired.json().packageAccess,staffInput.packageAccess);
  assert.equal((await post('/api/office/staff',staffInput,office.headers)).status,409);
  const employee=await session(staff,{office:42});
  assert.equal(employee.view.officeStaffCreateEnabled,false);
  assert.equal((await send('/api/office/staff',{headers:employee.headers})).status,403);
  assert.equal((await post('/api/auth/logout',{},employee.headers)).json().loginPath,'/login?office=42');
  const officeExisting=await session(existingOfficeAdmin);
  assert.deepEqual(logins.at(-1),[modern,existingOfficeAdmin]);
  assert.equal(officeExisting.view.officeStaffCreateEnabled,true);
  assert.equal(officeExisting.view.officeLoginPath,undefined);
  assert.equal((await auth(existingOfficeAdmin,{office:42})).status,401); // Existing imported actor is not registered for the office link.
  const pmsExisting=await session(existingOfficeAdmin,{workspace:'pms'});
  assert.equal(pmsExisting.view.officeStaffCreateEnabled,false);
  const ordinaryStaffInput={...staffInput,email:ordinaryStaff,fullName:'New Staff from Regular Portal'};
  const writesBefore=staffWrites;
  assert.equal((await post('/api/office/staff',ordinaryStaffInput,pmsExisting.headers)).status,409);
  assert.equal((await post('/api/office/staff',ordinaryStaffInput,{Cookie:officeExisting.headers.Cookie})).status,403);
  assert.equal((await post('/api/office/staff',{...ordinaryStaffInput,companyId:99},officeExisting.headers)).status,400);
  assert.equal((await post('/api/office/staff',staffInput,officeExisting.headers)).status,409); // Office-link-created duplicate.
  lookupAvailable=false;
  assert.equal((await post('/api/office/staff',ordinaryStaffInput,officeExisting.headers)).status,503);
  lookupAvailable=true;
  assert.equal(staffWrites,writesBefore);
  staffLimitReached=true;
  const capped=await post('/api/office/staff',ordinaryStaffInput,officeExisting.headers);
  assert.equal(capped.status,409,capped.text);
  assert.equal(capped.json().error.code,'OFFICE_STAFF_LIMIT_REACHED');
  staffLimitReached=false;
  const regularHire=await post('/api/office/staff',ordinaryStaffInput,officeExisting.headers);
  assert.equal(regularHire.status,201,regularHire.text);
  assert.equal(regularHire.json().loginPath,'/login?office=42');
  assert.deepEqual(regularHire.json().packageAccess,ordinaryStaffInput.packageAccess);
  assert.equal(lookups.at(-1),ordinaryStaff);
  assert.equal((await auth(ordinaryStaff,{office:99})).status,401);
  const ordinaryHire=await session(ordinaryStaff,{office:42});
  assert.equal(ordinaryHire.view.officeStaffCreateEnabled,false);
  assert.equal(ordinaryHire.view.user.company.id,42);
  assert.equal((await post('/api/office/staff',ordinaryStaffInput,ordinaryHire.headers)).status,403);
  people.get(owner).company={id:99,status:'ACTIVE'};
  assert.equal((await send('/api/session',{headers:office.headers})).status,403);
});
