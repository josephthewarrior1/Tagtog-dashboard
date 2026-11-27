'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createPortalServer,safeReturnTo,validateSsoRequest}=require('../server.cjs');
const origin='http://127.0.0.1:4180';
test('CRM handoff retains only validated context through portal login and rejects unsafe selectors',async t=>{
 const f=await fixture(t),entry='/integrations?crmClientId=crm-local&crmEventId=18';
 const response=await f.request(entry);assert.equal(response.status,303);assert.equal(response.headers.get('location'),'/login?returnTo='+encodeURIComponent(entry));
 for(const suffix of ['&companyId=2','&crmEventId=19','&returnTo=https://other.test'])assert.equal((await f.request(entry+suffix)).status,400);
 assert.equal((await f.request('/integrations?crmEventId=18')).status,400);
});
async function fixture(t, options={}){
  const registration=options;
  const state={active:true,admin:!options.companyUser,companyId:options.companyUser?1:null,companyStatus:'ACTIVE',grant:true,logoutFailure:false,me401:false,refreshes:0,calls:[]};
  const mock=async(url,options={})=>{
    if(state.offline)throw new Error('upstream unavailable');
    const route=new URL(url).pathname;state.calls.push({route,origin:new URL(url).origin,method:options.method,body:options.body});
    const data=value=>Response.json({data:value});
    if(registration.nativeProject&&route==='/api/auth/tagtog/exchange')return data({token:'a'.repeat(32),expiresIn:300});
    if(registration.nativeProject&&route==='/api/integrations/tagtog/projects/101')return data(registration.nativeProject);
    if(route==='/api/auth/login')return data({accessToken:'private-access-token',refreshToken:'private-refresh-token',expiresIn:3600});
    if(route==='/api/auth/refresh'){state.refreshes++;return data({accessToken:'rotated-access-token',refreshToken:'rotated-refresh-token',expiresIn:3600});}
    if(route==='/api/me'){if(state.me401){state.me401=false;return Response.json({}, {status:401});}return data({id:1,email:'test@example.invalid',fullName:'Test Member',status:state.active?'ACTIVE':'INACTIVE',platformAdmin:state.platformAdmin??(state.admin&&state.companyId===null),company:state.companyId===null?null:{id:state.companyId,name:'Office '+state.companyId,status:state.companyStatus},officeAdmin:state.officeAdmin===true,roles:state.admin?[{code:'SUPER_ADMIN',name:'Administrator'}]:[{code:'VIEWER',name:'Viewer'}]});}
    if (registration.officeOwnerOnCreate && route.startsWith('/api/office/')) {
      const respondedStaff={id:3,fullName:'New Staff',email:'new.staff@example.invalid',status:'ACTIVE',
        packageAccess:{mode:'FOLLOW_PACKAGE',applications:[]},officeAdmin:false};
      if (route==='/api/office/staff'&&options.method==='GET') return data({
        company:{id:state.officeResponseCompanyId??state.companyId,name:'Office '+state.companyId},
        applications:state.officeApplications??['EMS'],users:state.officeUsers??[respondedStaff],
        supportsPackageAccessOnCreate:state.supportsPackageAccessOnCreate===true,
        ...(state.staffCreation?{staffCreation:state.staffCreation}:{}),
      });
      if (route==='/api/office/staff'&&options.method==='POST') {
        if (state.staffCreation?.remaining===0) {
          return Response.json({error:{code:'OFFICE_STAFF_LIMIT_REACHED'}},{status:409});
        }
        const input=JSON.parse(options.body);
        return data(state.supportsPackageAccessOnCreate===true && input.packageAccess
          ? {...respondedStaff,packageAccess:input.packageAccess}
          : respondedStaff);
      }
      if (route==='/api/office/staff/3/status') return data({...respondedStaff,status:JSON.parse(options.body).status});
      if (route==='/api/office/staff/3/package-access') return data({...respondedStaff,packageAccess:JSON.parse(options.body)});
      if (route==='/api/office/admins/3') return data({enabled:options.method==='PUT'?JSON.parse(options.body).enabled:false});
      return Response.json({},{status:404});
    }
    if (route==='/api/companies/1/staff-creation' && registration.officeOwnerOnCreate) {
      if (options.method==='PUT') {
        const {limit}=JSON.parse(options.body);
        const used=state.staffCreation?.used ?? 0;
        state.staffCreation={limit,used,remaining:limit===null?null:Math.max(0,limit-used)};
      }
      return data(state.staffCreation??{limit:null,used:0,remaining:null});
    }
    if (route==='/api/companies/with-owner' && registration.officeOwnerOnCreate) {
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      const {company,owner}=JSON.parse(options.body);
      return Response.json({data:{company:{...company,id:8},owner:{
        id:4,email:owner.email,fullName:owner.fullName,status:'ACTIVE',
        officeAdmin:true,company:{id:state.wrongOwnerCompany?9:8},portalLoginRegistered:true,
        passwordHash:'unexpected-upstream-field',
      }}},{status:201});
    }
    if(route==='/api/me/applications'){
      if(state.availableApps)return data(state.availableApps);
      if(state.companyId===null||state.companyStatus!=='ACTIVE')return data([]);
      const apps=state.companyId===1?{pms:{clientId:'pms-local',frontendUrl:'http://127.0.0.1:8184',callbackUri:'http://127.0.0.1:8184/api/tagtog/callback'},...(registration.crmEnabled?{crm:{clientId:'crm-local',frontendUrl:'http://127.0.0.1:8188',callbackUri:'http://127.0.0.1:8188/api/tagtog/callback'}}:{}),...(registration.emsEnabled?{ems:{clientId:'ems-local',frontendUrl:'http://127.0.0.1:8190',callbackUri:'http://127.0.0.1:8190/api/tagtog/callback'}}:{})}:(registration.companyInstances||[]).find(company=>company.companyId===state.companyId)?.apps||{};
      return data(Object.entries(apps).filter(([id])=>id==='pms'?state.grant:id==='crm'?state.crmGrant:state.emsGrant).map(([id,app])=>({id,clientId:app.clientId,frontendUrl:app.frontendUrl,redirectUri:app.callbackUri,companyId:state.companyId})));
    }
    if(/^\/api\/users\/[1-9]\d*$/.test(route))return data({id:Number(route.split('/').at(-1)),status:'ACTIVE',company:{id:state.mappingTargetCompany??1,status:'ACTIVE'}});
    if(route==='/api/me/systems')return data([...(state.grant?[{id:1,code:'PMS',name:'PMS'}]:[]),...(state.crmGrant?[{id:2,code:'CRM',name:'CRM'}]:[]),...(state.emsGrant?[{id:3,code:'EVENT_ADMIN',name:'EMS'}]:[])]);
    if(route==='/api/me/permissions')return data([]);
    if(route==='/api/roles')return data([{id:1,code:'SUPER_ADMIN',status:'ACTIVE'}]);
    if(route==='/api/sso/authorize'){if(state.authorizeBarrier){state.authorizeEntered();await state.authorizeBarrier;}return state.grant?data({code:'one-use-auth-code',expiresIn:60}):Response.json({}, {status:403});}
    if(route==='/api/sso/logout')return state.logoutFailure?Response.json({}, {status:503}):new Response(null,{status:204});
    if(route==='/api/auth/logout')return new Response(null,{status:204});
    if(/^\/api\/companies\/[1-9]\d*\/package$/.test(route))return state.packageConflict?Response.json({}, {status:409}):data(state.companyPackage??null);
    return data([]);
  };
  const server=createPortalServer({fetch:mock,companyId:1,root:require('node:path').resolve(__dirname,'..'),...options});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const address='http://127.0.0.1:'+server.address().port;
  const request=(route,options={})=>new Promise((resolve,reject)=>{const req=require('node:http').request(address+route,{method:options.method||'GET',headers:{Host:'127.0.0.1:4180',...(options.headers||{})}},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>{const headers=new Headers();for(const [key,value]of Object.entries(response.headers)){if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(', '):value);}resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers}));});});req.on('error',reject);if(options.body)req.write(options.body);req.end();});
  async function login(){const response=await request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email:'test@example.invalid',password:'private-fixture-password'})});assert.equal(response.status,200);const cookie=response.headers.get('set-cookie').split(';')[0];const info=await request('/api/session',{headers:{Cookie:cookie}});return{cookie,session:await info.json(),response};}
  return{state,request,login};
}
test('anonymous pages redirect and session API rejects; private paths are not served',async t=>{const f=await fixture(t);const home=await f.request('/');assert.equal(home.status,303);assert.match(home.headers.get('location'),/^\/login/);assert.equal((await f.request('/api/session')).status,401);for(const path of['/.local/local-config.json','/.git/config','/server.cjs','/admin.html'])assert.equal((await f.request(path)).status,404);});

test('sync notices enforce authenticated company access, fixed scope and public-file boundaries',async t=>{
 const f=await fixture(t,{companyUser:true,crmEnabled:true,emsEnabled:true});f.state.crmGrant=true;f.state.emsGrant=true;
 assert.equal((await f.request('/api/data-sync/alerts')).status,401);
 const auth=await f.login(),headers={Cookie:auth.cookie};
 const response=await f.request('/api/data-sync/alerts',{headers});assert.equal(response.status,200);
 const value=await response.json();assert.deepEqual(value,{companyId:1,userId:1,available:false,total:0,items:[]});
 assert.match(response.headers.get('cache-control'),/no-store/);
 for(const query of ['?companyId=2','?userId=2','?projectId=101','?x=1&x=2'])assert.equal((await f.request('/api/data-sync/alerts'+query,{headers})).status,400);
 assert.equal((await f.request('/api/data-sync/alerts',{method:'DELETE',headers})).status,405);
 for(const file of ['/background-alerts.cjs','/background-queue.cjs','/.local/runtime/worker.json'])assert.equal((await f.request(file,{headers})).status,404);
 assert.equal((await f.request('/sync-alerts-ui.js',{headers})).status,200);
 f.state.crmGrant=false;assert.equal((await f.request('/api/data-sync/alerts',{headers})).status,403);
 f.state.active=false;assert.equal((await f.request('/api/data-sync/alerts',{headers})).status,401);
});

test('unassigned platform administrators cannot read personal workflow notices',async t=>{
 const f=await fixture(t),auth=await f.login();assert.equal((await f.request('/api/data-sync/alerts',{headers:{Cookie:auth.cookie}})).status,403);
});
test('login requires same-origin and never returns upstream credentials',async t=>{const f=await fixture(t,{companyUser:true});assert.equal((await f.request('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403);const auth=await f.login();const body=JSON.stringify(auth.session);assert.doesNotMatch(body,/private-access-token|private-refresh-token/);assert.match(auth.response.headers.get('set-cookie'),/HttpOnly/);assert.match(auth.response.headers.get('set-cookie'),/SameSite=Lax/);assert.equal(auth.session.apps[0].launchUrl,'http://127.0.0.1:4180/launch/pms');});
test('fresh system grants determine visible apps and inactive users lose session',async t=>{const f=await fixture(t,{companyUser:true});const auth=await f.login();f.state.grant=false;assert.deepEqual((await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json()).apps,[]);f.state.active=false;assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);f.state.active=true;assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);});
test('admin API checks fresh current roles on every request',async t=>{const f=await fixture(t);const auth=await f.login();assert.equal((await f.request('/api/admin/users',{headers:{Cookie:auth.cookie}})).status,200);f.state.admin=false;assert.equal((await f.request('/api/admin/users',{headers:{Cookie:auth.cookie}})).status,403);});

test('company directory and membership changes keep administrator, origin and CSRF checks', async t => {
  const f=await fixture(t);const auth=await f.login();
  const headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':auth.session.csrfToken};
  assert.equal((await f.request('/api/admin/companies',{headers})).status,200);
  assert.equal((await f.request('/api/admin/companies',{method:'POST',headers:{...headers,'X-CSRF-Token':''},body:JSON.stringify({code:'OFFICE_A',name:'Office A'})})).status,403);
  assert.equal((await f.request('/api/admin/users/2/company',{method:'PUT',headers:{...headers,Origin:'https://foreign.invalid'},body:'{"companyId":3}'})).status,403);
  assert.equal((await f.request('/api/admin/companies',{method:'POST',headers,body:JSON.stringify({code:'OFFICE_A',name:'Office A',status:'ACTIVE'})})).status,200);
  assert.equal((await f.request('/api/admin/companies/3',{method:'PUT',headers,body:JSON.stringify({code:'OFFICE_A',name:'Office A updated',status:'ACTIVE'})})).status,200);
  assert.equal((await f.request('/api/admin/users/2/company',{method:'PUT',headers,body:'{"companyId":3}'})).status,200);
  const assignment=f.state.calls.find(call=>call.route==='/api/users/2/company');
  assert.equal(assignment.origin,'http://127.0.0.1:8181');assert.deepEqual(JSON.parse(assignment.body),{companyId:3});
  assert.equal((await f.request('/api/admin/users/2/company',{method:'PUT',headers,body:'{"companyId":null}'})).status,200);
  assert.equal((await f.request('/api/admin/companies/3/users/2',{headers})).status,404);
  f.state.admin=false;
  assert.equal((await f.request('/api/admin/companies',{headers})).status,403);
  assert.equal((await f.request('/api/admin/users/2/company',{method:'PUT',headers,body:'{"companyId":3}'})).status,403);
});
test('office staff routes accept a live office admin and enforce exact request bodies',async t=>{
  const f=await fixture(t,{companyUser:true,officeOwnerOnCreate:true});
  const {cookie,session}=await f.login();
  const directory='/api/office/staff';
  const read=route=>f.request(route,{headers:{Cookie:cookie}});
  const edit=(route,method,body,csrf=session.csrfToken)=>f.request(route,{method,
    headers:{Cookie:cookie,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},
    body:JSON.stringify(body)});
  assert.equal(session.officeAdmin,false);
  assert.equal((await f.request(directory)).status,401);
  assert.equal((await read(directory)).status,403);
  assert.equal((await read('/office')).headers.get('location'),'/');
  f.state.officeAdmin=true;
  assert.equal((await (await read('/api/session')).json()).officeAdmin,true);
  const page=await read('/office');
  assert.equal(page.status,200);
  assert.match(await page.text(),/Pengguna Kantor/);
  assert.equal((await read('/api/admin/users')).status,403);
  assert.equal((await read('/api/admin/office-admins/3')).status,403);
  assert.equal((await read(directory+'?companyId=99')).status,400);
  assert.equal((await read(directory+'/3/status')).status,405);
  assert.equal((await read(directory+'/3/roles')).status,404);
  const staff={fullName:' New Staff ',email:'New.Staff@example.invalid',password:'new-fixture-password'};
  assert.equal((await edit(directory,'POST',staff,'')).status,403);
  assert.equal((await edit(directory,'POST',{...staff,companyId:99})).status,400);
  assert.equal((await edit(directory,'POST',{...staff,roleIds:[1]})).status,400);
  assert.equal(f.state.calls.filter(call=>call.route===directory).length,0);
  assert.deepEqual((await (await read(directory)).json()).company,{id:1,name:'Office 1'});
  const created=await edit(directory,'POST',staff);
  assert.equal(created.status,201);
  assert.equal((await created.json()).staffSetup.pending,true);
  const createCall=f.state.calls.find(call=>call.route===directory&&call.method==='POST');
  assert.deepEqual(JSON.parse(createCall.body),{...staff,fullName:'New Staff',email:'new.staff@example.invalid'});
  assert.equal((await edit(directory+'/3/status','PUT',{status:'INACTIVE'})).status,200);
  assert.equal((await edit(directory+'/99/status','PUT',{status:'INACTIVE'})).status,404);
  assert.equal((await edit(directory+'/3/package-access','PUT',{mode:'RESTRICTED',applications:['EMS']})).status,200);
  f.state.officeResponseCompanyId=99;
  assert.equal((await read(directory)).status,502);
  f.state.officeAdmin=false;
  assert.equal((await read(directory)).status,403);
});

test('office staff creation sends exactly the chosen office package access in the create request',async t=>{
  const f=await fixture(t,{companyUser:true,officeOwnerOnCreate:true});
  f.state.officeAdmin=true;
  const {cookie,session}=await f.login();
  const path='/api/office/staff';
  const body={fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password'};
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const create=payload=>f.request(path,{method:'POST',headers,body:JSON.stringify(payload)});
  const restrict=(...applications)=>({mode:'RESTRICTED',applications});
  assert.equal((await create({...body,packageAccess:restrict('EMS')})).status,503,'Reject older IAM without initial-selection support');
  f.state.supportsPackageAccessOnCreate=true;
  assert.equal((await create({...body,packageAccess:restrict('CRM')})).status,400,'Reject app outside the live office package');
  assert.equal((await create({...body,packageAccess:restrict('EMS'),roleIds:[1]})).status,400,'Reject application role injection');
  assert.equal(f.state.calls.filter(call=>call.route===path&&call.method==='POST').length,0);
  const expected=restrict('EMS');
  const saved=await create({...body,packageAccess:expected});
  assert.equal(saved.status,201);
  const member=await saved.json();
  assert.equal(member.officeAdmin,false);
  assert.equal(member.status,'ACTIVE');
  assert.deepEqual(member.packageAccess,expected);
  const write=f.state.calls.filter(call=>call.route===path&&call.method==='POST');
  assert.equal(write.length,1);
  assert.deepEqual(JSON.parse(write[0].body),{...body,packageAccess:expected});
  assert.equal(f.state.calls.some(call=>call.route.endsWith('/package-access')),false);
});

test('staff cap is set through the IAM by a platform administrator and errors remain actionable',async t=>{
  const route='/api/admin/companies/1/staff-creation';
  const admin=await fixture(t,{officeOwnerOnCreate:true});
  const platform=await admin.login();
  const headers={Cookie:platform.cookie,Origin:origin,'X-CSRF-Token':platform.session.csrfToken,'Content-Type':'application/json'};
  assert.equal(platform.session.officeStaffCreationSettings,true);
  const update=body=>admin.request(route,{method:'PUT',headers,body:JSON.stringify(body)});
  assert.equal((await update({limit:-1})).status,400);
  assert.equal((await update({limit:3,companyId:2})).status,400);
  assert.deepEqual(await (await update({limit:0})).json(),{limit:0,used:0,remaining:0});
  assert.deepEqual(await (await update({limit:100000})).json(),{limit:100000,used:0,remaining:100000});
  assert.deepEqual(await (await update({limit:null})).json(),{limit:null,used:0,remaining:null});
  assert.equal(admin.state.calls.filter(call=>call.route==='/api/companies/1/staff-creation').length,3);

  const office=await fixture(t,{companyUser:true,officeOwnerOnCreate:true});
  office.state.officeAdmin=true;
  office.state.supportsPackageAccessOnCreate=true;
  office.state.staffCreation={limit:1,used:1,remaining:0};
  const delegated=await office.login();
  const delegatedHeaders={...headers,Cookie:delegated.cookie,'X-CSRF-Token':delegated.session.csrfToken};
  assert.equal(delegated.session.officeStaffCreationSettings,false);
  assert.equal((await office.request(route,{headers:delegatedHeaders})).status,403);
  const create=await office.request('/api/office/staff',{method:'POST',headers:delegatedHeaders,
    body:JSON.stringify({fullName:'Test Staff',email:'new.staff@example.invalid',password:'staff-local-password',
      packageAccess:{mode:'RESTRICTED',applications:['EMS']}})});
  assert.equal(create.status,409);
  assert.equal((await create.json()).error.code,'OFFICE_STAFF_LIMIT_REACHED');
});

test('office admin appointment is kept behind platform authorization and binds the selected office',async t=>{
  const path='/api/admin/office-admins/3';
  const f=await fixture(t,{officeOwnerOnCreate:true});
  const {cookie,session}=await f.login();
  const grant=body=>f.request(path,{method:'PUT',headers:{Cookie:cookie,Origin:origin,
    'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await f.request('/api/office/staff',{headers:{Cookie:cookie}})).status,403);
  assert.deepEqual(await (await f.request(path,{headers:{Cookie:cookie}})).json(),{enabled:false});
  assert.equal((await grant({enabled:true})).status,400);
  assert.equal((await grant({enabled:true,expectedCompanyId:0})).status,400);
  assert.deepEqual(await (await grant({enabled:true,expectedCompanyId:1})).json(),{enabled:true});
  const putCalls=f.state.calls.filter(call=>call.route==='/api/office/admins/3'&&call.method==='PUT');
  assert.deepEqual(putCalls.map(call=>JSON.parse(call.body)),[{enabled:true,expectedCompanyId:1}]);
});

test('creates a company with its owner in one IAM request, without leaking credential fields',async t=>{
  const route='/api/admin/companies/with-owner';
  const endpoint='/api/companies/with-owner';
  const f=await fixture(t,{officeOwnerOnCreate:true});
  const {cookie,session}=await f.login();
  const headers={Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':session.csrfToken};
  const input={company:{code:' demo-office ',name:' Demo Company ',status:'ACTIVE'},
    owner:{email:'Owner@example.invalid',fullName:' Demo Owner ',password:'test-owner-password'}};
  const create=(payload=input,changes={})=>f.request(route,{method:'POST',
    headers:{...headers,...changes},body:JSON.stringify(payload)});
  assert.equal(session.officeOwnerOnCreate,true);
  assert.equal((await create(input,{'X-CSRF-Token':''})).status,403);
  assert.equal((await create({...input,owner:{...input.owner,roleIds:[1]}})).status,400);
  assert.equal((await create({...input,company:{...input.company,status:'SUSPENDED'}})).status,400);
  assert.equal((await create({...input,owner:{...input.owner,password:'😊'.repeat(19)}})).status,400);
  assert.equal(f.state.calls.filter(call=>call.route===endpoint).length,0);

  const response=await create();
  assert.equal(response.status,201);
  const company={id:8,code:'DEMO-OFFICE',name:'Demo Company',status:'ACTIVE'};
  const owner={id:4,email:'owner@example.invalid',fullName:'Demo Owner',status:'ACTIVE',
    officeAdmin:true,company:{id:8},portalLoginRegistered:true};
  assert.deepEqual(await response.json(),{company,owner});
  const writes=f.state.calls.filter(call=>call.method==='POST' && (call.route===endpoint || call.route.startsWith('/api/companies') || call.route==='/api/users'));
  assert.equal(writes.length,1);
  assert.equal(writes[0].route,endpoint);
  assert.deepEqual(JSON.parse(writes[0].body),{
    company:{code:company.code,name:company.name,status:company.status},
    owner:{email:owner.email,fullName:owner.fullName,password:input.owner.password},
  });
  f.state.wrongOwnerCompany=true;
  assert.equal((await create()).status,502);
  f.state.admin=false;
  assert.equal((await create()).status,403);
});
test('office tools stay disabled for an IAM without office management support',async t=>{
  const f=await fixture(t);
  const {cookie,session}=await f.login();
  const headers={Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':session.csrfToken};
  assert.equal(session.officeOwnerOnCreate,false);
  assert.equal((await f.request('/office',{headers})).status,404);
  assert.equal((await f.request('/api/office/staff',{headers})).status,404);
  assert.equal((await f.request('/api/admin/companies/with-owner',{method:'POST',headers,body:'{}'})).status,404);
  assert.equal((await f.request('/api/admin/companies/1/staff-creation',{headers})).status,404);
  assert.equal((await f.request('/api/admin/office-admins/3',{headers})).status,404);
  assert.equal(f.state.calls.some(call=>call.route.startsWith('/api/office/') || call.route.endsWith('/staff-creation') || call.route.endsWith('/with-owner')),false);
});

test('admin mutations require origin and CSRF, including malformed unicode tokens',async t=>{const f=await fixture(t);const auth=await f.login();const headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json'};assert.equal((await f.request('/api/admin/roles',{method:'POST',headers,body:'{}'})).status,403);assert.equal((await f.request('/api/admin/roles',{method:'POST',headers:{...headers,'X-CSRF-Token':'é'.repeat(43)},body:'{}'})).status,403);assert.equal((await f.request('/api/admin/roles',{method:'POST',headers:{...headers,'X-CSRF-Token':auth.session.csrfToken},body:'{}'})).status,200);});

test('company package proxy preserves null, optimistic version and administrator boundaries',async t=>{
  const f=await fixture(t);const auth=await f.login();
  const route='/api/admin/companies/3/package',headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':auth.session.csrfToken};
  assert.equal(await(await f.request(route,{headers})).json(),null);
  const body={name:'Paket kantor',status:'ACTIVE',applications:['CRM','EMS'],startsAt:'2026-11-04T00:00:00+07:00',endsAt:'2026-12-04T00:00:00+07:00',expectedVersion:0};
  const before=f.state.calls.filter(c=>c.route.endsWith('/package')).length;
  for(const bad of [{...headers,Origin:'https://foreign.invalid'},{...headers,'X-CSRF-Token':''}])assert.equal((await f.request(route,{method:'PUT',headers:bad,body:JSON.stringify(body)})).status,403);
  assert.equal(f.state.calls.filter(c=>c.route.endsWith('/package')).length,before);
  f.state.companyPackage={...body,version:1,effectiveStatus:'ACTIVE',active:true};
  assert.equal((await f.request(route,{method:'PUT',headers,body:JSON.stringify(body)})).status,200);
  const call=f.state.calls.findLast(c=>c.route==='/api/companies/3/package');
  assert.equal(call.origin,'http://127.0.0.1:8181');assert.deepEqual(JSON.parse(call.body),body);
  for(const method of ['POST','PATCH','DELETE'])assert.equal((await f.request(route,{method,headers})).status,405);
  f.state.packageConflict=true;
  const conflict=await f.request(route,{method:'PUT',headers,body:JSON.stringify(body)});assert.equal(conflict.status,409);assert.match((await conflict.json()).error.message,/Muat ulang paket/);
  f.state.companyId=3;f.state.platformAdmin=true;
  assert.equal((await f.request(route,{headers})).status,403);
  assert.equal((await f.request(route,{method:'PUT',headers,body:JSON.stringify(body)})).status,403);
});
test('self admin account and SUPER_ADMIN role cannot be disabled or removed',async t=>{const f=await fixture(t);const auth=await f.login();const headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':auth.session.csrfToken};for(const [route,method,body]of[['/api/admin/users/1/status','PATCH',{status:'INACTIVE'}],['/api/admin/users/1/roles','PUT',{roleIds:[]}],['/api/admin/users/1','DELETE',null],['/api/admin/roles/1','DELETE',null],['/api/admin/roles/1','PUT',{status:'INACTIVE'}]])assert.equal((await f.request(route,{method,headers,...(body?{body:JSON.stringify(body)}:{})})).status,409);});
test('SSO validates exact callback, duplicate params, S256 and state before upstream',async t=>{const f=await fixture(t,{companyUser:true});const auth=await f.login();const q=new URLSearchParams({client_id:'pms-local',redirect_uri:'http://127.0.0.1:8184/api/tagtog/callback',code_challenge:'a'.repeat(43),code_challenge_method:'S256',state:'b'.repeat(43)});const good=await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}});assert.equal(good.status,303);const target=new URL(good.headers.get('location'));assert.equal(target.searchParams.get('code'),'one-use-auth-code');assert.equal(target.searchParams.get('state'),'b'.repeat(43));assert.doesNotMatch(target.href,/private-access|private-refresh/);q.set('redirect_uri','https://evil.invalid/callback');assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);q.set('redirect_uri','http://127.0.0.1:8184/api/tagtog/callback');q.append('state','b'.repeat(43));assert.equal((await f.request('/sso/authorize?'+q)).status,400);});
test('upstream denial cannot launch PMS',async t=>{const f=await fixture(t,{companyUser:true});const auth=await f.login();f.state.grant=false;const q=new URLSearchParams({client_id:'pms-local',redirect_uri:'http://127.0.0.1:8184/api/tagtog/callback',code_challenge:'a'.repeat(43),code_challenge_method:'S256',state:'b'.repeat(43)});const result=await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}});assert.equal(result.status,403);assert.equal(result.headers.get('location'),null);});
test('401 triggers one server-side refresh and rotated tokens remain private',async t=>{const f=await fixture(t);const auth=await f.login();f.state.me401=true;const result=await f.request('/api/session',{headers:{Cookie:auth.cookie}});assert.equal(result.status,200);assert.equal(f.state.refreshes,1);assert.doesNotMatch(await result.text(),/rotated-access|rotated-refresh/);});
test('logout revokes central workspace sessions and invalidates local cookie',async t=>{const f=await fixture(t);const auth=await f.login();const result=await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken}});assert.equal(result.status,200);assert.match(result.headers.get('set-cookie'),/Max-Age=0/);assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);assert(f.state.calls.some(call=>call.route==='/api/sso/logout'));});
test('upstream logout failure still clears local session and reports partial failure',async t=>{const f=await fixture(t);const auth=await f.login();f.state.logoutFailure=true;const result=await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken}});assert.equal(result.status,503);assert.match(result.headers.get('set-cookie'),/Max-Age=0/);assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);});
test('an IAM outage cannot prevent local sign-out',async t=>{const f=await fixture(t);const auth=await f.login();f.state.offline=true;const result=await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken}});assert.equal(result.status,503);assert.match(result.headers.get('set-cookie'),/Max-Age=0/);f.state.offline=false;assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);});
test('account switches require an explicit global sign-out',async t=>{const f=await fixture(t);const auth=await f.login();assert.equal((await f.request('/login',{headers:{Cookie:auth.cookie}})).status,303);assert.equal((await f.request('/api/auth/login',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email:'other@example.invalid',password:'password'})})).status,409);});
test('returnTo remains a local URL',()=>{for(const value of['https://evil.invalid','//evil.invalid','/\\evil.invalid','/\nfoo'])assert.equal(safeReturnTo(value),'/');assert.equal(safeReturnTo('/admin'),'/admin');});

test('CRM launches only with an active IAM grant and enabled client',async t=>{
  const f=await fixture(t,{crmEnabled:true,companyUser:true}); f.state.crmGrant=true;
  const auth=await f.login();
  assert.equal(auth.session.apps.find(app=>app.id==='crm').launchUrl,'http://127.0.0.1:4180/launch/crm');
  f.state.crmGrant=false;
  const view=await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json();
  assert(!view.apps.some(app=>app.id==='crm'));
});

test('CRM callback registration is exact and cannot use the PMS callback',async t=>{
  const f=await fixture(t,{crmEnabled:true,companyUser:true});const auth=await f.login();
  f.state.crmGrant=true;
  const q=new URLSearchParams({client_id:'crm-local',redirect_uri:'http://127.0.0.1:8188/api/tagtog/callback',code_challenge:'c'.repeat(43),code_challenge_method:'S256',state:'d'.repeat(43)});
  const result=await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}});
  assert.equal(result.status,303);assert.equal(new URL(result.headers.get('location')).origin,'http://127.0.0.1:8188');
  const authorize=f.state.calls.find(call=>call.route==='/api/sso/authorize');assert.equal(JSON.parse(authorize.body).clientId,'crm-local');
  q.set('redirect_uri','http://127.0.0.1:8184/api/tagtog/callback');
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
  q.set('redirect_uri','http://127.0.0.1:8188/api/tagtog/callback');q.set('client_id','pms-local');
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
});

test('disabled CRM client rejects authorization and mapping routes',async t=>{
  const f=await fixture(t);const auth=await f.login();
  const q=new URLSearchParams({client_id:'crm-local',redirect_uri:'http://127.0.0.1:8188/api/tagtog/callback',code_challenge:'c'.repeat(43),code_challenge_method:'S256',state:'d'.repeat(43)});
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
  assert.equal((await f.request('/api/admin/crm/users',{headers:{Cookie:auth.cookie}})).status,404);
});

test('CRM mapping proxy preserves administrator and CSRF boundaries and fixed upstream',async t=>{
  const f=await fixture(t,{crmEnabled:true});const auth=await f.login();
  const headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json'};
  assert.equal((await f.request('/api/admin/crm/links/2',{method:'PUT',headers,body:'{"crmUserId":9}'})).status,403);
  assert.equal((await f.request('/api/admin/crm/links/2',{method:'PUT',headers:{...headers,'X-CSRF-Token':auth.session.csrfToken},body:'{"crmUserId":9}'})).status,200);
  const call=f.state.calls.find(item=>item.route==='/api/tagtog/admin/links/2');
  assert.equal(call.origin,'http://127.0.0.1:8186');assert.deepEqual(JSON.parse(call.body),{crmUserId:9});
  f.state.admin=false;assert.equal((await f.request('/api/admin/crm/users',{headers:{Cookie:auth.cookie}})).status,403);
});

test('all three applications have independent exact callbacks and fresh EMS access', async t => {
  const f=await fixture(t,{crmEnabled:true,emsEnabled:true,companyUser:true});f.state.crmGrant=true;f.state.emsGrant=true;
  const auth=await f.login();
  assert.deepEqual(auth.session.apps.map(app=>app.id).sort(),['crm','ems','pms']);
  assert.equal(auth.session.apps.find(app=>app.id==='ems').launchUrl,'http://127.0.0.1:4180/launch/ems');
  const q=new URLSearchParams({client_id:'ems-local',redirect_uri:'http://127.0.0.1:8190/api/tagtog/callback',code_challenge:'e'.repeat(43),code_challenge_method:'S256',state:'f'.repeat(43)});
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,303);
  for(const callback of ['http://127.0.0.1:8184/api/tagtog/callback','http://127.0.0.1:8188/api/tagtog/callback']) {
    q.set('redirect_uri',callback);assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
  }
  f.state.emsGrant=false;
  assert(!(await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json()).apps.some(app=>app.id==='ems'));
});

test('EMS stays disabled until configured and duplicate client identifiers fail closed', async t => {
  const f=await fixture(t);const auth=await f.login();
  const q=new URLSearchParams({client_id:'ems-local',redirect_uri:'http://127.0.0.1:8190/api/tagtog/callback',code_challenge:'e'.repeat(43),code_challenge_method:'S256',state:'f'.repeat(43)});
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
  assert.throws(()=>createPortalServer({emsEnabled:true,emsSsoClientId:'pms-local'}),/EMS client registration/);
  assert.throws(()=>createPortalServer({crmEnabled:true,emsEnabled:true,emsSsoClientId:'crm-local'}),/EMS client registration/);
});

test('global logout entry asks for confirmation and GET never revokes a session', async t => {
  const f=await fixture(t);
  assert.equal((await f.request('/logout')).status,303);
  const auth=await f.login();const before=f.state.calls.filter(call=>call.route.includes('logout')).length;
  const page=await f.request('/logout',{headers:{Cookie:auth.cookie}});
  assert.equal(page.status,200);assert.match(await page.text(),/Keluar dari semua aplikasi/);
  assert.equal(f.state.calls.filter(call=>call.route.includes('logout')).length,before);
  assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,200);
});

test('global logout invalidates every portal session for this identity', async t => {
  const f=await fixture(t);const first=await f.login(),second=await f.login();
  const result=await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:first.cookie,Origin:origin,'X-CSRF-Token':first.session.csrfToken}});
  assert.equal(result.status,200);
  assert.equal((await f.request('/api/session',{headers:{Cookie:second.cookie}})).status,401);
});

test('an authorization already in flight cannot deliver a callback after global logout', async t => {
  const f=await fixture(t,{companyUser:true});const auth=await f.login();
  let release,entered;const observed=new Promise(resolve=>{entered=resolve;});
  f.state.authorizeBarrier=new Promise(resolve=>{release=resolve;});f.state.authorizeEntered=entered;
  const q=new URLSearchParams({client_id:'pms-local',redirect_uri:'http://127.0.0.1:8184/api/tagtog/callback',code_challenge:'a'.repeat(43),code_challenge_method:'S256',state:'b'.repeat(43)});
  const pending=f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}});
  await observed;
  try {assert.equal((await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken}})).status,200);}
  finally {release();}
  const response=await pending;assert.equal(response.status,401);assert.equal(response.headers.get('location'),null);
});

const companyB={companyId:2,apps:{pms:{clientId:'pms-company-b',baseUrl:'http://127.0.0.1:8282',frontendUrl:'http://127.0.0.1:8284',callbackUri:'http://127.0.0.1:8284/api/tagtog/callback'},crm:{clientId:'crm-company-b',baseUrl:'http://127.0.0.1:8286',frontendUrl:'http://127.0.0.1:8288',callbackUri:'http://127.0.0.1:8288/api/tagtog/callback'}}};
const authorizeQuery=(client,callback)=>new URLSearchParams({client_id:client,redirect_uri:callback,code_challenge:'a'.repeat(43),code_challenge_method:'S256',state:'b'.repeat(43)});

test('company launchers use fresh IAM registrations and only trusted exact company addresses',async t=>{
  const started=[];const f=await fixture(t,{companyUser:true,companyInstances:[companyB],ensureInstance:async(...args)=>started.push(args)});const auth=await f.login();
  assert.equal(auth.session.user.company.id,1);assert.equal(auth.session.apps[0].launchUrl,origin+'/launch/pms');
  const launch=await f.request('/launch/pms?companyId=2&frontendUrl=https%3A%2F%2Fevil.invalid',{headers:{Cookie:auth.cookie}});
  assert.equal(launch.status,303);assert.equal(launch.headers.get('location'),'http://127.0.0.1:8184/api/tagtog/start');assert.deepEqual(started,[[1,'pms',false]]);
  f.state.companyId=2;
  const view=await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json();assert.equal(view.apps[0].companyId,2);
  const second=await f.request('/launch/pms',{headers:{Cookie:auth.cookie}});assert.equal(second.headers.get('location'),'http://127.0.0.1:8284/api/tagtog/start');
  f.state.availableApps=[{id:'pms',clientId:'pms-local',companyId:2,frontendUrl:'http://127.0.0.1:8184',redirectUri:'http://127.0.0.1:8184/api/tagtog/callback'},{id:'pms',clientId:'evil',companyId:2,frontendUrl:'https://evil.invalid',redirectUri:'https://evil.invalid/api/tagtog/callback'}];
  assert.deepEqual((await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json()).apps,[]);
  assert.equal((await f.request('/launch/pms',{headers:{Cookie:auth.cookie}})).status,403);
});

test('direct authorization for another registered company fails before issuing a code',async t=>{
  const f=await fixture(t,{companyUser:true,companyInstances:[companyB]});const auth=await f.login();
  const q=authorizeQuery('pms-company-b','http://127.0.0.1:8284/api/tagtog/callback');
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,403);
  assert(!f.state.calls.some(call=>call.route==='/api/sso/authorize'));
  f.state.companyId=2;
  assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,303);
  q.set('redirect_uri','http://127.0.0.1:8184/api/tagtog/callback');assert.equal((await f.request('/sso/authorize?'+q,{headers:{Cookie:auth.cookie}})).status,400);
});

test('launch rechecks membership and suspension after instance startup',async t=>{
  let f;f=await fixture(t,{companyUser:true,companyInstances:[companyB],ensureInstance:async()=>{f.state.companyId=2;}});const auth=await f.login();
  const moved=await f.request('/launch/pms',{headers:{Cookie:auth.cookie}});assert.equal(moved.status,403);assert.equal(moved.headers.get('location'),null);
  f.state.companyId=1;f.state.companyStatus='SUSPENDED';
  assert.deepEqual((await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json()).apps,[]);
  assert.equal((await f.request('/launch/pms',{headers:{Cookie:auth.cookie}})).status,403);
});

test('launch cannot deliver a redirect after a concurrent global logout',async t=>{
  let release,entered;const started=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  const f=await fixture(t,{companyUser:true,ensureInstance:async()=>{entered();await barrier;}});const auth=await f.login();
  const launch=f.request('/launch/pms',{headers:{Cookie:auth.cookie}});await started;
  try{assert.equal((await f.request('/api/auth/logout',{method:'POST',headers:{Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken}})).status,200);}finally{release();}
  const response=await launch;assert.equal(response.status,401);assert.equal(response.headers.get('location'),null);
});

test('company SUPER_ADMIN and unassigned accounts cannot acquire platform or business access',async t=>{
  const f=await fixture(t);const auth=await f.login();assert(auth.session.isAdmin);assert.deepEqual(auth.session.apps,[]);
  assert.equal((await f.request('/launch/pms',{headers:{Cookie:auth.cookie}})).status,403);
  f.state.companyId=1;f.state.platformAdmin=true;
  assert.equal((await f.request('/api/admin/users',{headers:{Cookie:auth.cookie}})).status,403);
  f.state.companyId=null;f.state.admin=false;f.state.platformAdmin=false;
  assert.deepEqual((await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json()).apps,[]);
  assert.equal((await f.request('/launch/pms',{headers:{Cookie:auth.cookie}})).status,403);
});

test('company mapping chooses a fixed backend and refuses a foreign-company target identity',async t=>{
  const starts=[];const f=await fixture(t,{companyInstances:[companyB],ensureInstance:async(...args)=>starts.push(args)});const auth=await f.login();
  const headers={Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':auth.session.csrfToken};
  const inventory=await(await f.request('/api/admin/application-instances',{headers})).json();assert.deepEqual(inventory.find(x=>x.companyId===2).apps.map(x=>x.id),['pms','crm']);assert.doesNotMatch(JSON.stringify(inventory),/secret|baseUrl|frontendUrl/);
  assert.equal((await f.request('/api/admin/pms/users?companyId=2',{headers})).status,200);
  assert(f.state.calls.some(call=>call.route==='/api/tagtog/admin/users'&&call.origin==='http://127.0.0.1:8282'));
  assert.deepEqual(starts[0],[2,'pms',true]);
  assert.equal((await f.request('/api/admin/pms/links/2?companyId=2',{method:'PUT',headers,body:'{"pmsUserId":9}'})).status,403);
  assert(!f.state.calls.some(call=>call.route==='/api/tagtog/admin/links/2'&&call.method==='PUT'));
  f.state.mappingTargetCompany=2;
  assert.equal((await f.request('/api/admin/pms/links/2?companyId=2',{method:'PUT',headers,body:'{"pmsUserId":9}'})).status,200);
  assert.equal((await f.request('/api/admin/pms/users?companyId=2&companyId=1',{headers})).status,400);
  assert.equal((await f.request('/api/admin/pms/users?companyId=https://evil.invalid',{headers})).status,400);
  assert.equal((await f.request('/api/admin/pms/users?companyId=99',{headers})).status,404);
  assert.equal((await f.request('/api/admin/users/1/company',{method:'PUT',headers,body:'{"companyId":1}'})).status,409);
});

test('company catalogs reject missing company IDs and shared or substituted client endpoints',()=>{
  assert.throws(()=>createPortalServer(),/company ID/);
  for(const companyInstances of [[{...companyB,companyId:1}],[{...companyB,apps:{pms:{...companyB.apps.pms,clientId:'pms-local'}}}],[{...companyB,apps:{pms:{...companyB.apps.pms,baseUrl:'http://127.0.0.1:8182'}}}],[{...companyB,apps:{pms:{...companyB.apps.pms,callbackUri:'https://evil.invalid/callback'}}}]])
    assert.throws(()=>createPortalServer({companyId:1,companyInstances}));
});

function backgroundOptions(){
 const dataset={pms:'11111111-1111-4111-8111-111111111111',crm:'22222222-2222-4222-8222-222222222222',ems:'33333333-3333-4333-8333-333333333333'};
 const ports={pms:[8182,8184],crm:[8186,8188],ems:[8189,8190]},apps=Object.fromEntries(Object.keys(ports).map((app,index)=>[app,{clientId:app+'-local',apiUrl:'http://127.0.0.1:'+ports[app][0],frontendUrl:'http://127.0.0.1:'+ports[app][1],callbackUri:'http://127.0.0.1:'+ports[app][1]+'/api/tagtog/callback',datasetId:dataset[app],secret:('client-'+app).padEnd(64,'x'),connectorSecret:('connector-'+app).padEnd(64,'y')}]));
 return {companyUser:true,crmEnabled:true,emsEnabled:true,dataSync:{owner:'tagtog-data-sync-20261104',companies:[{companyId:1,apps}]},backgroundSync:{owner:'tagtog-background-20261104',companies:[{companyId:1,serviceAccountId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',userId:600,credential:'synthetic-worker-credential'.padEnd(43,'w'),controlCredential:'synthetic-control-credential'.padEnd(43,'c')}]},nativeProject:{id:101,companyId:1,datasetId:dataset.pms,name:'Fixture project',sourceHash:'a'.repeat(64),links:null}};
}
async function backgroundFixture(t){const f=await fixture(t,backgroundOptions());f.state.crmGrant=true;f.state.emsGrant=true;const auth=await f.login();return {...f,auth,headers:{Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':auth.session.csrfToken}};}

test('classification HTTP preview and apply require login before reading native data',async t=>{const f=await fixture(t,backgroundOptions());for(const path of ['/api/data-sync/classification/preview','/api/data-sync/classification/apply'])assert.equal((await f.request(path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})).status,401);assert.equal(f.state.calls.length,0);});
test('classification mutations enforce origin CSRF and supported methods before native calls',async t=>{const f=await backgroundFixture(t),before=f.state.calls.length;for(const path of ['/api/data-sync/classification/preview','/api/data-sync/classification/apply']){for(const headers of [{...f.headers,Origin:''},{...f.headers,Origin:'https://foreign.invalid'},{...f.headers,'X-CSRF-Token':''}])assert.equal((await f.request(path,{method:'POST',headers,body:'{"projectId":101,"destination":"COMPANY"}'})).status,403);for(const method of ['PUT','DELETE','PATCH','HEAD'])assert.equal((await f.request(path,{method,headers:f.headers})).status,405);}assert(!f.state.calls.slice(before).some(c=>c.route.includes('/integrations/')||c.route==='/api/sso/authorize'));});
test('classification bodies cannot select a company and only the public UI script is served',async t=>{const f=await backgroundFixture(t),before=f.state.calls.length;for(const body of ['null','[]','{}','{','{"projectId":101,"destination":"BOTH"}','{"projectId":101,"destination":"company"}','{"projectId":101,"destination":"COMPANY","companyId":2}'])assert.equal((await f.request('/api/data-sync/classification/preview',{method:'POST',headers:f.headers,body})).status,400);assert.equal((await f.request('/api/data-sync/classification/apply',{method:'POST',headers:f.headers,body:'{"projectId":101,"destination":"COMPANY","expectedVersion":"1","reviewHash":"'+ 'a'.repeat(64)+'","expiresAt":"2026-11-12T10:05:00Z"}'})).status,400);assert.equal((await f.request('/api/data-sync/classification/preview',{method:'POST',headers:f.headers,body:JSON.stringify({padding:'x'.repeat(9000)})})).status,413);assert.equal((await f.request('/classification-ui.js')).status,200);assert.equal((await f.request('/company-sync.cjs',{headers:f.headers})).status,404);assert(!f.state.calls.slice(before).some(c=>c.route.includes('/integrations/')||c.route==='/api/sso/authorize'));});

test('background HTTP routes deny anonymous access before reading or mutating anything',async t=>{
 const f=await fixture(t,backgroundOptions());
 for(const [route,method,body]of [['/api/data-sync/background?projectId=101','GET'],['/api/data-sync/background','POST','{"projectId":101,"enabled":false,"expectedRevision":0}'],['/api/data-sync/background/check','POST','{"projectId":101,"expectedRevision":0}']])assert.equal((await f.request(route,{method,headers:{Origin:origin,'Content-Type':'application/json'},body})).status,401);
 assert.equal(f.state.calls.length,0);
});

test('background mutations require exact origin and CSRF; valid requests reach the configured route',async t=>{
 const f=await backgroundFixture(t);
 for(const [route,body]of [['/api/data-sync/background',{projectId:101,enabled:false,expectedRevision:0}],['/api/data-sync/background/check',{projectId:101,expectedRevision:0}]]){
  const before=f.state.calls.filter(c=>c.route.includes('/integrations/')||c.route.includes('/service/')||c.route==='/api/sso/authorize').length;
  for(const headers of [{...f.headers,Origin:''},{...f.headers,Origin:'https://foreign.invalid'},{...f.headers,'X-CSRF-Token':''},{...f.headers,'X-CSRF-Token':'é'.repeat(43)}])assert.equal((await f.request(route,{method:'POST',headers,body:JSON.stringify(body)})).status,403);
  assert.equal(f.state.calls.filter(c=>c.route.includes('/integrations/')||c.route.includes('/service/')||c.route==='/api/sso/authorize').length,before);
 }
 const status=await f.request('/api/data-sync/background?projectId=101',{headers:f.headers});assert.equal(status.status,200);const summary=await status.json();assert.equal(summary.available,true);assert.equal(summary.state,'OFF');assert.doesNotMatch(JSON.stringify(summary),/synthetic|credential|secret|token|scope/i);
 assert.equal((await f.request('/api/data-sync/background',{method:'POST',headers:f.headers,body:'{"projectId":101,"enabled":false,"expectedRevision":0}'})).status,200);
 assert.equal((await f.request('/api/data-sync/background/check',{method:'POST',headers:f.headers,body:'{"projectId":101,"expectedRevision":0}'})).status,409);
});

test('background routes reject unsupported HTTP methods without native or service calls',async t=>{
 const f=await backgroundFixture(t),before=f.state.calls.length;
 for(const route of ['/api/data-sync/background','/api/data-sync/background/check'])for(const method of ['PUT','PATCH','DELETE','OPTIONS','HEAD'])assert.equal((await f.request(route,{method,headers:f.headers})).status,405);
 assert.equal((await f.request('/api/data-sync/background/check',{headers:f.headers})).status,404);
 assert(!f.state.calls.slice(before).some(c=>c.route.includes('/integrations/')||c.route.includes('/service/')||c.route==='/api/sso/authorize'));
});

test('background bodies reject malformed JSON, extra authority selectors and invalid project types',async t=>{
 const f=await backgroundFixture(t);
 const invalid={
  '/api/data-sync/background':['{}','null','[]','{','{"projectId":101,"enabled":false,"expectedRevision":0,"companyId":2}','{"projectId":101,"enabled":true,"expectedRevision":0,"serviceToken":"attacker"}','{"projectId":"101","enabled":false,"expectedRevision":0}','{"projectId":0,"enabled":false,"expectedRevision":0}','{"projectId":101,"enabled":"false","expectedRevision":0}','{"projectId":101,"enabled":false,"expectedRevision":-1}'],
  '/api/data-sync/background/check':['{}','null','[]','{','{"projectId":101,"expectedRevision":0,"companyId":2}','{"projectId":101,"expectedRevision":0,"credential":"attacker"}','{"projectId":"101","expectedRevision":0}','{"projectId":0,"expectedRevision":0}','{"projectId":1.5,"expectedRevision":0}']
 };
 const before=f.state.calls.length;
 for(const [route,bodies]of Object.entries(invalid)){for(const body of bodies)assert.equal((await f.request(route,{method:'POST',headers:f.headers,body})).status,400);assert.equal((await f.request(route,{method:'POST',headers:{...f.headers,'Content-Type':'text/plain'},body:'{}'})).status,415);assert.equal((await f.request(route,{method:'POST',headers:f.headers,body:JSON.stringify({padding:'x'.repeat(17000)})})).status,413);}
 assert(!f.state.calls.slice(before).some(c=>c.route.includes('/integrations/')||c.route.includes('/service/')||c.route==='/api/sso/authorize'));
});

test('background GET query is exact and cannot select another company or duplicate project',async t=>{
 const f=await backgroundFixture(t),before=f.state.calls.length;
 for(const query of ['','?projectId=','?projectId=0','?projectId=-1','?projectId=1.5','?projectId=9007199254740992','?projectId=101&projectId=102','?projectId=101&companyId=2','?projectId=101&credential=attacker','?companyId=2'])assert.equal((await f.request('/api/data-sync/background'+query,{headers:f.headers})).status,400);
 assert(!f.state.calls.slice(before).some(c=>c.route.includes('/integrations/')||c.route.includes('/service/')||c.route==='/api/sso/authorize'));
});

test('background source and credential files are never publicly served, including authenticated HEAD',async t=>{
 const f=await backgroundFixture(t),before=f.state.calls.length;
 for(const route of ['/service-auth.cjs','/background-control.cjs','/background-queue.cjs','/company-sync.cjs','/.local/background/state/1.json','/.local/background/state/worker.lock.json','/.local/runtime/worker.json','/.local/runtime/control.json','/.local/provision/ledger.json','/.local/local-config.json','/../.local/background/state/1.json','/%2elocal/background/state/1.json'])for(const headers of [{},f.headers]){
  const result=await f.request(route,{headers});assert.equal(result.status,404);assert.doesNotMatch(await result.text(),/synthetic-worker|synthetic-control|private-access-token|private-refresh-token|serviceAccountId|workerCredential|controlCredential/);
  assert.equal((await f.request(route,{method:'HEAD',headers})).status,404);
 }
 assert.equal(f.state.calls.length,before);
});
