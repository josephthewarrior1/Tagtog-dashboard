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
    const intercepted=state.intercept?.(route,options);
    if(intercepted)return intercepted;
    const data=value=>Response.json({data:value});
    if(registration.nativeProject&&route==='/api/auth/tagtog/exchange')return data({token:'a'.repeat(32),expiresIn:300});
    if(registration.nativeProject&&route==='/api/integrations/tagtog/projects/101')return data(registration.nativeProject);
    if(route==='/api/auth/login'){
      const other=registration.otherMember&&JSON.parse(options.body).email==='another@example.invalid';
      return data({accessToken:other?'private-other-token':'private-access-token',refreshToken:'private-refresh-token',expiresIn:3600});
    }
    if(route==='/api/auth/refresh'){state.refreshes++;return data({accessToken:'rotated-access-token',refreshToken:'rotated-refresh-token',expiresIn:3600});}
    if(route==='/api/me'){
      if(state.me401){state.me401=false;return Response.json({}, {status:401});}
      const other=registration.otherMember&&options.headers.Authorization==='Bearer private-other-token';
      return data({id:other?2:1,email:other?'another@example.invalid':'test@example.invalid',fullName:'Test Member',status:state.active?'ACTIVE':'INACTIVE',platformAdmin:!other&&(state.platformAdmin??(state.admin&&state.companyId===null)),company:state.companyId===null?null:{id:state.companyId,name:'Office '+state.companyId,status:state.companyStatus},roles:state.admin&&!other?[{code:'SUPER_ADMIN',name:'Administrator'}]:[{code:'VIEWER',name:'Viewer'}],...(registration.officeStaff?{officeAdmin:state.officeAdmin===true}:{})});
    }
    if (registration.officeStaffPmsProvisioning && route==='/api/tagtog/office/staff/3/provision' &&
        new URL(url).origin==='http://127.0.0.1:8182') {
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      assert.equal(options.body,undefined);
      if (state.officePmsFailure) return Response.json({}, {status:state.officePmsFailure});
      return data({subject:'3',pmsUserId:53,active:true,approved:true,roles:['USER']});
    }
    if (registration.officeStaffCrmProvisioning && route==='/api/tagtog/office/staff/3/provision') {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8191');
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      assert.equal(options.body,undefined);
      if (state.officeCrmFailure) return Response.json({}, {status:state.officeCrmFailure});
      return data(state.officeCrmProfile??{subject:'3',crmUserId:73,active:true,roles:['MANAGER']});
    }
    if (registration.officeStaff && route.startsWith('/api/office/')) {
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
    if (route==='/api/companies/1/staff-creation' && registration.officeStaff) {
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
    if (state.firstAdminRoster && route==='/api/users' && options.method==='GET') return data(state.firstAdminRoster);
    if (state.firstAdminRoster && route==='/api/tagtog/admin/companies/1/first-super-admin') {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8189');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      if (options.method==='PUT') {
        const {subject}=JSON.parse(options.body);
        state.firstAdminSubject=subject;
        return data({companyId:1,subject,assigned:true,created:true});
      }
      return data({companyId:1,configured:Boolean(state.firstAdminSubject),
        managerSubjects:state.firstAdminSubject?[state.firstAdminSubject]:[],eligibleSubjects:['3','4','5','6','7']});
    }
    if (registration.officeEmsSettings && route==='/api/sso/token') {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8181');
      assert.equal(options.headers.Authorization,undefined);
      const payload=JSON.parse(options.body);
      const authorization=state.calls.findLast(call=>call.route==='/api/sso/authorize');
      assert.equal(payload.clientId,'ems-local');
      assert.equal(payload.clientSecret,registration.officeEmsSettings[0].clientSecret);
      assert.equal(payload.code,registration.emsScannerOrigin?'p'.repeat(43):'one-use-auth-code');
      assert.equal(require('node:crypto').createHash('sha256').update(payload.codeVerifier).digest('base64url'),
        JSON.parse(authorization.body).codeChallenge);
      return data({accessToken:'actor.office-test.signature',user:{id:state.emsOfficeTokenUserId??1}});
    }
    if (route==='/api/me/tagtog-access' || route==='/api/office-ems/management/capabilities') {
      assert.equal(options.headers.Authorization,'Bearer actor.office-test.signature');
      if (state.emsRightsStatus) return Response.json({},{status:state.emsRightsStatus});
      return data({subject:'1',companyId:1,scope:'WORKSPACE',canManageEms:state.nativeEmsAdmin===true,...state.emsRights});
    }
    if (route==='/api/tagtog/scanner-access') {
      assert.equal(new URL(url).origin,registration.emsFrontendUrl||'http://127.0.0.1:8190');
      assert.equal(options.headers.Authorization,undefined);
      assert.equal(options.method,'POST');
      assert.equal(options.redirect,'error');
      const payload=JSON.parse(options.body);
      assert.deepEqual(Object.keys(payload).sort(),['code','codeVerifier']);
      assert.equal(payload.code,'p'.repeat(43));
      const authorization=state.calls.findLast(call=>call.route==='/api/sso/authorize');
      assert.equal(require('node:crypto').createHash('sha256').update(payload.codeVerifier).digest('base64url'),
        JSON.parse(authorization.body).codeChallenge);
      return state.scannerScope ? data({scope:state.scannerScope,canManageEms:state.nativeEmsAdmin===true}) : Response.json({}, {status:403});
    }
    if (registration.officeEmsSettings && route.startsWith('/api/office-ems/')) {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8189');
      assert.equal(options.headers.Authorization,'Bearer actor.office-test.signature');
      assert.equal(options.redirect,'error');
      if (state.emsOfficeConflict) return Response.json({},{status:409});
      if (route.startsWith('/api/office-ems/management/') && options.method==='POST') {
        return Response.json({data:{id:52,...JSON.parse(options.body)}},{status:201});
      }
      if (options.method==='PUT' || options.method==='PATCH' || options.method==='DELETE') return new Response(null,{status:204});
      if (route.startsWith('/api/office-ems/management/')) return data([{id:52,code:'OFFICE_CUSTOM_QA'}]);
      return Response.json({canManageScanner:true,checkpoints:[]});
    }
    if (route==='/api/tagtog/profile-readiness') {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8182');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      return state.nativeProfile ? data(state.nativeProfile) : Response.json({}, {status:503});
    }
    if (registration.crmProvisioning && route==='/api/users/42/staff-entitlements') {
      return data({subject:'42',companyId:1,applications:['CRM']});
    }
    if (registration.crmProvisioning && route==='/api/tagtog/admin/links/42/provision') {
      assert.equal(new URL(url).origin,'http://127.0.0.1:8191');
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      assert.deepEqual(JSON.parse(options.body),{initialRole:state.crmExpectedInitialRole??'USER'});
      return data({subject:'42',crmUserId:72,active:true,roles:state.crmNativeRoles??['USER']});
    }
    if (registration.crmProvisioning && route==='/api/users/42/package-access' && options.method==='PUT') {
      const {expectedVersion,expectedCompanyId,mode,applications}=JSON.parse(options.body);
      assert.equal(expectedCompanyId,1);
      return data({id:42,company:{id:1,status:'ACTIVE'},packageAccess:{mode,applications,version:expectedVersion+1}});
    }
    if(route==='/api/me/applications'){
      if(state.legacyIam)return Response.json({}, {status:404});
      if(state.availableApps)return data(state.availableApps);
      if(state.companyId===null||state.companyStatus!=='ACTIVE')return data([]);
      const apps=state.companyId===1?{pms:{clientId:'pms-local',frontendUrl:'http://127.0.0.1:8184',callbackUri:'http://127.0.0.1:8184/api/tagtog/callback'},...(registration.crmEnabled?{crm:{clientId:'crm-local',frontendUrl:'http://127.0.0.1:8188',callbackUri:'http://127.0.0.1:8188/api/tagtog/callback'}}:{}),...(registration.emsEnabled?{ems:{clientId:'ems-local',frontendUrl:'http://127.0.0.1:8190',callbackUri:'http://127.0.0.1:8190/api/tagtog/callback'}}:{})}:(registration.companyInstances||[]).find(company=>company.companyId===state.companyId)?.apps||{};
      return data(Object.entries(apps).filter(([id])=>id==='pms'?state.grant:id==='crm'?state.crmGrant:state.emsGrant).map(([id,app])=>({id,clientId:app.clientId,frontendUrl:app.frontendUrl,redirectUri:app.callbackUri,companyId:state.companyId})));
    }
    if (registration.packageAccessPolicy && route === '/api/users' && options.method === 'POST') {
      const {companyId,packageAccess}=JSON.parse(options.body);
      state.createdStaff={id:3,company:{id:companyId,status:'ACTIVE'},packageAccess:packageAccess?{...packageAccess,version:1}:null};
      return data(state.createdStaff);
    }
    if (registration.packageAccessPolicy && /^\/api\/users\/\d+\/package-access$/.test(route)) {
      const targetId=Number(route.split('/')[3]);
      const {mode,applications,expectedVersion,expectedCompanyId}=JSON.parse(options.body);
      const row=state.createdStaff;
      if (row?.id!==targetId||row.packageAccess?.version!==expectedVersion||expectedCompanyId!==row.company.id) {
        return Response.json({}, {status:409});
      }
      row.packageAccess={mode,applications,version:expectedVersion+1};
      return data(row);
    }
    if(/^\/api\/users\/[1-9]\d*$/.test(route))return data({id:Number(route.split('/').at(-1)),email:'another@example.invalid',status:'ACTIVE',platformAdmin:state.resetTargetAdmin===true,company:{id:state.mappingTargetCompany??1,status:'ACTIVE'}});
    if(route==='/api/me/systems')return data([...(state.grant?[{id:1,code:'PMS',name:'PMS'}]:[]),...(state.crmGrant?[{id:2,code:'CRM',name:'CRM'}]:[]),...(state.emsGrant?[{id:3,code:'EVENT_ADMIN',name:'EMS'}]:[])]);
    if(route==='/api/me/permissions')return data([]);
    if(route==='/api/roles')return data([{id:1,code:'SUPER_ADMIN',status:'ACTIVE'}]);
    if(route==='/api/sso/authorize'){if(state.authorizeBarrier){state.authorizeEntered();await state.authorizeBarrier;}return state.grant?data({code:registration.emsScannerOrigin||registration.officeEmsFirstAdminOrigin?'p'.repeat(43):'one-use-auth-code',expiresIn:60}):Response.json({}, {status:403});}
    if(route==='/api/sso/logout-browser')return new Response(null,{status:204});
    if(route==='/api/sso/logout')return state.legacyIam?Response.json({}, {status:404}):state.logoutFailure?Response.json({}, {status:503}):new Response(null,{status:204});
    if(route==='/api/auth/logout')return state.basicLogoutFailure?Response.json({}, {status:503}):new Response(null,{status:204});
    if(route==='/api/me/password'||route==='/api/users/2/password'){
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,'Bearer private-access-token');
      const passwordChange=JSON.parse(options.body);
      if(passwordChange.currentPassword!=='private-fixture-password')return Response.json({error:{code:'CURRENT_PASSWORD_INVALID',message:'Untrusted upstream text'}},{status:400});
      return state.passwordUnconfirmed?data({}):new Response(null,{status:204});
    }
    if(/^\/api\/companies\/[1-9]\d*\/package$/.test(route))return state.packageConflict?Response.json({}, {status:409}):data(state.companyPackage??null);
    return data([]);
  };
  const server=createPortalServer({fetch:mock,companyId:1,root:require('node:path').resolve(__dirname,'..'),...options});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const address='http://127.0.0.1:'+server.address().port;
  const request=(route,options={})=>new Promise((resolve,reject)=>{const req=require('node:http').request(address+route,{method:options.method||'GET',headers:{Host:'127.0.0.1:4180',...(options.headers||{})}},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>{const headers=new Headers();for(const [key,value]of Object.entries(response.headers)){if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(', '):value);}resolve(new Response(response.statusCode===204?null:Buffer.concat(chunks),{status:response.statusCode,headers}));});});req.on('error',reject);if(options.body)req.write(options.body);req.end();});
  async function login(email='test@example.invalid'){const response=await request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email,password:'private-fixture-password'})});assert.equal(response.status,200);const cookie=response.headers.get('set-cookie').split(';')[0];const info=await request('/api/session',{headers:{Cookie:cookie}});return{cookie,session:await info.json(),response};}
  return{state,request,login};
}
test('sign-in retries a failed connection and interrupted reads without logging private data', async t => {
  const f = await fixture(t, {companyUser:true});
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const outages = new Map([['/api/auth/login','ECONNREFUSED'], ['/api/me','UND_ERR_SOCKET'], ['/api/me/applications','503']]);
  f.state.intercept = route => {
    const code = outages.get(route);
    if (!outages.delete(route)) return;
    if (code === '503') return new Response('private-error-body', {status:503});
    throw new Error('private-error-body', {cause:{code}});
  };
  const {session} = await f.login();
  assert.equal(session.apps[0].id,'pms');
  assert.equal(outages.size,0);
  assert.equal(f.state.calls.filter(c => c.route === '/api/auth/login').length,2);
  assert.equal(warnings.filter(([,entry]) => entry.retry).length,3);
  assert.doesNotMatch(JSON.stringify(warnings), /private-|@|Bearer/);
});

test('an interrupted refresh does not replay, destroy the session, or expose SSO state in the retry page', async t => {
  const f = await fixture(t, {companyUser:true, emsEnabled:true});
  f.state.emsGrant = true;
  const {cookie} = await f.login();
  f.state.me401 = true;
  f.state.intercept = route => {
    if (route === '/api/auth/refresh') throw new Error('private-error-body',{cause:{code:'ECONNRESET'}});
  };
  const query = new URLSearchParams({client_id:'ems-local',redirect_uri:'http://127.0.0.1:8190/api/tagtog/callback',
    code_challenge:'a'.repeat(43),code_challenge_method:'S256',state:'b'.repeat(43)});
  const path = '/sso/authorize?' + query;
  const headers = {Cookie:cookie,Accept:'text/html'};
  const failure = await f.request(path,{headers});
  assert.equal(failure.status,503);
  assert.equal(f.state.calls.filter(c => c.route === '/api/auth/refresh').length,1);
  assert.equal(failure.headers.get('set-cookie'),null);
  assert.equal(failure.headers.get('cache-control'),'no-store');
  assert.match(failure.headers.get('content-security-policy'), /default-src 'none'/);
  const page = await failure.text();
  assert.match(page,/Sesi belum bisa diperiksa/);
  assert.match(page,/href="">Coba lagi/);
  assert.doesNotMatch(page,/private-|aaaaaaa|bbbbbbb|callback|Bearer/);
  f.state.intercept = undefined;
  const success = await f.request(path,{headers});
  assert.equal(success.status,303);
  const target = new URL(success.headers.get('location'));
  assert.equal(target.searchParams.get('state'),query.get('state'));
  assert.equal(target.searchParams.get('code'),'one-use-auth-code');
});

test('a gateway outage during idle revalidation is bounded and the same cookie works on recovery', async t => {
  const f = await fixture(t, {companyUser:true});
  const {cookie} = await f.login();
  const headers = {Cookie:cookie};
  let reads = 0;
  f.state.intercept = route => {
    if (route === '/api/me') {
      reads++;
      return new Response('untrusted upstream body',{status:502});
    }
  };
  const failure = await f.request('/api/session',{headers});
  assert.equal(failure.status,503);
  assert.equal(failure.headers.get('set-cookie'),null);
  assert.equal(reads,2);
  f.state.intercept = undefined;
  assert.equal((await f.request('/api/session',{headers})).status,200);
});

test('a login POST is never replayed after an ambiguous network or upstream failure', async t => {
  const f = await fixture(t, {companyUser:true});
  for (const fault of ['UND_ERR_SOCKET','503']) {
    let attempts = 0;
    f.state.intercept = route => {
      if (route !== '/api/auth/login') return;
      attempts++;
      if (fault === '503') return new Response('service down',{status:503});
      throw new Error('connection closed',{cause:{code:fault}});
    };
    const response = await f.request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({email:'test@example.invalid',password:'private-fixture-password'})});
    assert.equal(response.status,503);
    assert.equal(attempts,1);
  }
});
test('anonymous pages redirect and session API rejects; private paths are not served',async t=>{const f=await fixture(t);const home=await f.request('/');assert.equal(home.status,303);assert.match(home.headers.get('location'),/^\/login/);assert.equal((await f.request('/api/session')).status,401);for(const path of['/.local/local-config.json','/.git/config','/server.cjs','/admin.html'])assert.equal((await f.request(path)).status,404);});

test('first EMS admin picker and grant intersect the EMS roster with active staff of the selected office',async t=>{
  const f=await fixture(t,{emsEnabled:true,officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  const member={id:3,fullName:'Joseph',email:'joseph@example.test',company:{id:1,status:'ACTIVE'},status:'ACTIVE'};
  f.state.firstAdminRoster=[member,{...member,id:4,status:'INACTIVE'},{...member,id:5,company:{id:2,status:'ACTIVE'}},
    {...member,id:6,packageAccess:{mode:'RESTRICTED',applications:['CRM']}},{...member,id:7,actorType:'SERVICE'}];
  f.state.companyPackage={active:true,applications:['EMS']};
  const route='/api/admin/companies/1/first-super-admin';
  const {cookie,session}=await f.login();
  const read=()=>f.request(route,{headers:{Cookie:cookie}});
  const write=(subject,csrf=session.csrfToken)=>f.request(route,{method:'PUT',headers:{
    Cookie:cookie,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify({subject})});
  const joseph={id:3,name:member.fullName,email:member.email};
  assert.deepEqual(await (await read()).json(),{companyId:1,configured:false,managers:[],candidates:[joseph]});
  for(const id of ['4','5','6','7']) assert.equal((await write(id)).status,422);
  assert.equal((await write('3','invalid')).status,403);
  assert.equal((await write(3)).status,400);
  assert.equal(f.state.firstAdminSubject,undefined);
  assert.deepEqual(await (await write('3')).json(),{companyId:1,subject:'3',assigned:true});
  assert.deepEqual(await (await read()).json(),{companyId:1,configured:true,managers:[joseph],candidates:[]});
  f.state.companyPackage.active=false;
  assert.equal((await write('3')).status,409);
  f.state.companyId=1;
  f.state.officeAdmin=true;
  assert.equal((await read()).status,403);
  assert.equal((await write('3')).status,403);
});

test('office EMS scanner settings delegate with PKCE only for the office roster and permitted assignments',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  f.state.officeAdmin=true;
  f.state.nativeEmsAdmin=true;
  f.state.emsGrant=true;
  f.state.officeUsers=[{id:1,status:'ACTIVE',officeAdmin:true},{id:3,status:'ACTIVE'},{id:4,status:'ACTIVE',officeAdmin:true},
    {id:5,status:'ACTIVE',packageAccess:{mode:'RESTRICTED',applications:['PMS']}},{id:6,status:'INACTIVE'}];
  const {cookie,session}=await f.login(), base='/api/office/staff/';
  const read=id=>f.request(base+id+'/ems-settings',{headers:{Cookie:cookie}});
  const edit=(id,target,body,csrf=session.csrfToken)=>f.request(base+id+'/ems-'+target,{method:'PUT',
    headers:{Cookie:cookie,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal(session.officeEmsSettingsEnabled,true);
  const settings=await read(3);
  assert.equal(settings.status,200);
  assert.deepEqual(await settings.json(),{canManageScanner:true,checkpoints:[]});
  assert.equal((await edit(3,'role',{roleCode:'WORKSPACE_READER'})).status,404);
  assert.equal((await edit(1,'checkpoints/12',{assigned:true})).status,200);
  const delivered=f.state.calls.filter(call=>call.route.startsWith('/api/office-ems/')).map(({route,method})=>[route,method]);
  assert.deepEqual(delivered,[['/api/office-ems/staff/3','GET'],['/api/office-ems/staff/1/checkpoints/12','PUT']]);
  for(const id of [4,5,6,99]) assert.equal((await read(id)).status,403);
  assert.equal((await edit(3,'checkpoints/12',{assigned:true},'bad')).status,403);
  assert.equal((await edit(3,'checkpoints/12',{assigned:'true'})).status,400);
  f.state.emsGrant=false;
  assert.equal((await read(3)).status,403);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/sso/token').length,3);
  f.state.emsGrant=true;
  f.state.emsOfficeConflict=true;
  assert.equal((await edit(3,'checkpoints/12',{assigned:true})).status,409);
});

test('office EMS management delegates original role APIs and preserves their response contract',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  f.state.nativeEmsAdmin=true;
  f.state.emsGrant=true;
  const {cookie,session}=await f.login(), prefix='/api/office/ems-admin';
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const routes=[
    ['GET','/roles'],['GET','/roles/52'],['GET','/roles/52/systems'],['GET','/roles/52/permissions'],['GET','/users'],
    ['POST','/roles',{code:'OFFICE_CUSTOM_QA',name:'QA Custom'}],['PUT','/roles/52',{name:'Updated'}],
    ['PUT','/roles/52/systems',{systemIds:[1]}],['PUT','/roles/52/permissions',{permissions:[]}],
    ['PUT','/users/3/roles',{roleIds:[52]}],['DELETE','/roles/52'],
    ['PUT','/users/3',{fullName:'Nama staf EMS'}],
    ['PATCH','/users/3/status',{status:'INACTIVE'}],['PATCH','/users/3/status',{status:'ACTIVE'}],['DELETE','/users/3'],
    ['GET','/registry/systems'],['GET','/registry/systems/12'],['GET','/registry/systems/12/features'],
    ['POST','/registry/systems',{code:'QA',name:'Uji'}],['PUT','/registry/systems/12',{name:'Updated'}],
    ['PATCH','/registry/systems/12/status',{status:'ENABLED'}],
    ['POST','/registry/systems/12/features',{code:'qa',name:'QA',actionSet:['view']}],
    ['PUT','/registry/features/3',{name:'QA',actionSet:['view']}],['DELETE','/registry/features/3'],['DELETE','/registry/systems/12'],
  ];
  for (const [method,route,data] of routes) {
    const response=await f.request(prefix+route,{method,headers,body:data?JSON.stringify(data):undefined});
    const expectedStatus={GET:200,POST:201,PUT:204,PATCH:204,DELETE:204}[method];
    assert.equal(response.status,expectedStatus,method+' '+route);
    if (method==='GET') assert.deepEqual(await response.json(),{data:[{id:52,code:'OFFICE_CUSTOM_QA'}],error:null});
    if (method==='POST') assert.deepEqual(await response.json(),{data:{id:52,...data},error:null});
  }
  const delivered=f.state.calls.filter(call=>call.route.startsWith('/api/office-ems/management/'));
  assert.equal(f.state.calls.some(call=>/^\/api\/(?:office\/staff|users)(?:\/|$)/.test(call.route)),false,
    'Member actions never mutate the central office directory');
  assert.deepEqual(delivered.map(({route,method,body})=>[method,route,body&&JSON.parse(body)]),
    routes.map(([method,route,body])=>[method,'/api/office-ems/management'+route,body]));
});

test('the mounted EMS office console uses credentialed CORS and a session-bound scoped CSRF token',async t=>{
  const emsOrigin='http://127.0.0.1:8190', otherOffice='http://127.0.0.1:8290';
  const f=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsUnifiedNavigation:true,
    companyInstances:[{companyId:2,apps:{ems:{clientId:'ems-other-office',baseUrl:'http://127.0.0.1:8289',
      frontendUrl:otherOffice,callbackUri:otherOffice+'/api/tagtog/callback'}}}],
    officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'},
      {companyId:2,clientSecret:'local-only-mock-credential-0000001'}]});
  f.state.officeAdmin=true;
  f.state.nativeEmsAdmin=true;
  f.state.emsGrant=true;
  const {cookie,session}=await f.login(), prefix='/api/office/ems-admin';
  const portalSession=await f.request(prefix+'/session',{headers:{Cookie:cookie}});
  assert.equal(portalSession.status,200);
  assert.deepEqual(await portalSession.json(),{csrfToken:session.csrfToken,userId:1,companyId:1,canCreateUser:true});
  const fromEms={Cookie:cookie,Origin:emsOrigin};
  const probe=await f.request(prefix+'/session',{headers:fromEms});
  assert.equal(probe.status,200);
  assert.equal(probe.headers.get('Access-Control-Allow-Origin'),emsOrigin);
  assert.equal(probe.headers.get('Access-Control-Allow-Credentials'),'true');
  assert.equal(probe.headers.get('Vary'),'Origin');
  const bootstrap=await probe.json();
  assert.deepEqual(Object.keys(bootstrap).sort(),['canCreateUser','companyId','csrfToken','userId']);
  assert.equal(bootstrap.companyId,1);
  assert.equal(bootstrap.userId,1);
  assert.match(bootstrap.csrfToken,/^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(bootstrap.csrfToken,session.csrfToken);
  for(const unauthorizedOrigin of [otherOffice,'http://127.0.0.1:8189','https://unrelated.invalid','null']) {
    const denied=await f.request(prefix+'/session',{headers:{Cookie:cookie,Origin:unauthorizedOrigin}});
    assert.equal(denied.status,403);
    assert.equal(denied.headers.has('Access-Control-Allow-Origin'),false);
  }
  assert.equal((await f.request(prefix+'/session',{headers:{Origin:emsOrigin}})).status,401);
  const deniedOutside=await f.request('/api/session',{headers:fromEms});
  assert.equal(deniedOutside.headers.has('Access-Control-Allow-Origin'),false);
  assert.equal((await f.request(prefix+'/roles',{headers:fromEms})).status,403);
  const read=await f.request(prefix+'/roles',{headers:{...fromEms,'X-CSRF-Token':bootstrap.csrfToken}});
  assert.equal(read.status,200);
  assert.equal(read.headers.get('Access-Control-Allow-Origin'),emsOrigin);
  const write=(csrfToken,Origin=emsOrigin)=>f.request(prefix+'/users/3/roles',{method:'PUT',
    headers:{Cookie:cookie,Origin,'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:'{"roleIds":[52]}'});
  assert.equal((await write(session.csrfToken)).status,403);
  assert.equal((await write(bootstrap.csrfToken,origin)).status,403);
  const saved=await write(bootstrap.csrfToken);
  assert.equal(saved.status,204);
  assert.equal(saved.headers.get('Access-Control-Allow-Origin'),emsOrigin);
  assert.equal((await write(session.csrfToken,origin)).status,204);
  for (const [route,method,input] of [
    ['/users/3','PUT',{fullName:'Updated'}],['/users/3/status','PATCH',{status:'INACTIVE'}],['/users/3','DELETE'],
  ]) {
    const action=(Origin,csrf)=>f.request(prefix+route,{method,headers:{Cookie:cookie,Origin,
      'Content-Type':'application/json','X-CSRF-Token':csrf},body:input&&JSON.stringify(input)});
    assert.equal((await action(otherOffice,bootstrap.csrfToken)).status,403);
    assert.equal((await action(emsOrigin,session.csrfToken)).status,403);
    assert.equal((await action(emsOrigin,bootstrap.csrfToken)).status,204);
  }
  f.state.emsGrant=false;
  assert.equal((await f.request(prefix+'/session',{headers:fromEms})).status,403);
  assert.equal((await write(bootstrap.csrfToken)).status,403);
  f.state.emsGrant=true;
  f.state.nativeEmsAdmin=false;
  assert.equal((await f.request(prefix+'/session',{headers:fromEms})).status,403);
});

test('only a native EMS super administrator in this office can open management and change staff there',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsUnifiedNavigation:true,
    officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  f.state.emsGrant=true;
  f.state.nativeEmsAdmin=true;
  const {cookie,session}=await f.login(), prefix='/api/office/ems-admin';
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const create=()=>f.request(prefix+'/users',{method:'POST',headers,body:JSON.stringify({
    email:'native-only@example.test',fullName:'Fixture',password:'fixture-only',roleIds:[]})});
  const direct=()=>f.request('/office/ems/admin/roles/52/access',{headers});
  assert.equal(session.officeEmsRoleAdminEnabled,true);
  assert.match((await direct()).headers.get('Location'),/^http:\/\/127\.0\.0\.1:8190\/api\/tagtog\/start/);
  assert.equal((await (await f.request(prefix+'/session',{headers})).json()).canCreateUser,false);
  assert.equal((await f.request('/api/office/staff',{headers})).status,403);
  assert.equal((await create()).status,403);
  assert.equal(f.state.calls.some(call=>call.route==='/api/office/staff'&&call.method==='POST'),false);
  f.state.officeAdmin=true;
  for (const invalid of [{subject:'9'},{companyId:2},{scope:'CLIENT'},{canManageEms:'true'},{canManageEms:false}]) {
    f.state.emsRights=invalid;
    assert.equal((await direct()).headers.get('Location'),'/');
    assert.equal((await f.request(prefix+'/session',{headers})).status,403);
    assert.equal((await f.request(prefix+'/roles',{headers})).status,403);
    assert.equal((await create()).status,403);
  }
  assert.equal((await (await f.request('/api/session',{headers})).json()).officeEmsRoleAdminEnabled,false);
  assert.equal((await f.request('/api/office/staff',{headers})).status,200);
  assert.equal(f.state.calls.some(call=>call.route==='/api/office/staff'&&call.method==='POST'),false);
  f.state.emsRightsStatus=401;
  assert.equal((await f.request(prefix+'/session',{headers})).status,403);
  assert.equal((await f.request(prefix+'/users',{headers})).status,403);
  assert.equal((await f.request('/api/session',{headers})).status,200);
  assert.equal((await f.request(prefix+'/session')).status,401);
  f.state.active=false;
  assert.equal((await f.request(prefix+'/session',{headers})).status,401);
  const frontend='http://127.0.0.1:8190';
  const relay=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsUnifiedNavigation:true,
    cloneLaunchOnly:true,emsBaseUrl:frontend,emsFrontendUrl:frontend,
    officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  relay.state.emsGrant=true;
  relay.state.nativeEmsAdmin=true;
  assert.equal((await relay.login()).session.officeEmsRoleAdminEnabled,true);
  assert.ok(relay.state.calls.some(call=>call.origin===frontend&&call.route==='/api/office-ems/management/capabilities'));
  assert.ok(!relay.state.calls.some(call=>call.route==='/api/me/tagtog-access'));
});

test('EMS office CORS preflight is opt-in and only advertises allowed endpoints, methods and headers',async t=>{
  const emsOrigin='http://127.0.0.1:8190';
  const options={companyUser:true,officeStaff:true,emsEnabled:true,
    officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]};
  const f=await fixture(t,{...options,officeEmsUnifiedNavigation:true});
  const disabled=await fixture(t,options);
  const prefix='/api/office/ems-admin';
  const preflight=(fixture,route,method='PUT',extra={})=>fixture.request(route,{method:'OPTIONS',headers:{
    Origin:emsOrigin,'Access-Control-Request-Method':method,'Access-Control-Request-Headers':'content-type, x-csrf-token',...extra}});
  const accepted=await preflight(f,prefix+'/roles/52/permissions');
  assert.equal(accepted.status,204);
  assert.equal(accepted.headers.get('Access-Control-Allow-Origin'),emsOrigin);
  assert.equal(accepted.headers.get('Access-Control-Allow-Credentials'),'true');
  assert.equal(accepted.headers.get('Access-Control-Allow-Methods'),'PUT');
  assert.equal(accepted.headers.get('Access-Control-Allow-Headers'),'content-type, x-csrf-token');
  assert.equal(accepted.headers.get('Vary'),'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  assert.equal((await preflight(f,prefix+'/session','GET')).status,204);
  assert.equal((await preflight(f,prefix+'/users','POST')).status,204);
  for (const [route,method] of [['/users/3','PUT'],['/users/3/status','PATCH'],['/users/3','DELETE']]) {
    assert.equal((await preflight(f,prefix+route,method)).status,204);
  }
  for(const [route,method,extra] of [
    [prefix+'/roles/52/permissions','DELETE'],[prefix+'/session','PUT'],[prefix+'/users','PATCH'],
    [prefix+'/users/52/status','DELETE'],[prefix+'/users/52','PATCH'],[prefix+'/roles/52?company=2','PUT'],[prefix+'/roles/052','PUT'],
    [prefix+'/roles','POST',{Origin:'https://unrelated.invalid'}],
    [prefix+'/roles','POST',{'Access-Control-Request-Headers':'x-tagtog-company'}],
  ]) {
    const denied=await preflight(f,route,method,extra);
    assert.ok([403,404,405].includes(denied.status),method+' '+route+' -> '+denied.status);
    assert.equal(denied.headers.has('Access-Control-Allow-Origin'),false);
  }
  const unrelated=await preflight(f,'/api/office/staff/3/status');
  assert.equal(unrelated.status,401);
  assert.equal(unrelated.headers.has('Access-Control-Allow-Origin'),false);
  const notEnabled=await preflight(disabled,prefix+'/roles','POST');
  assert.equal(notEnabled.status,403);
  assert.equal(notEnabled.headers.has('Access-Control-Allow-Origin'),false);
  assert.deepEqual(f.state.calls,[]);
  assert.deepEqual(disabled.state.calls,[]);
});

test('office EMS management blocks unauthorised callers, unlisted routes and invalid writes before native access',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,emsEnabled:true,officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  f.state.emsGrant=true;
  const {cookie,session}=await f.login(), prefix='/api/office/ems-admin';
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  assert.equal((await f.request(prefix+'/roles')).status,401);
  assert.equal((await f.request(prefix+'/roles',{headers})).status,403);
  f.state.officeAdmin=true;
  f.state.emsGrant=false;
  assert.equal((await f.request(prefix+'/roles',{headers})).status,403);
  f.state.emsGrant=true;
  const previousTokens=f.state.calls.filter(call=>call.route==='/api/sso/token').length;
  for (const [method,route,status] of [
    ['GET','/roles?companyId=2',404],['GET','/roles/052',404],['GET','/roles/%35%32',404],
    ['GET','/users/3/roles',405],['POST','/users',400],['PUT','/users/3',400],['DELETE','/roles/52/systems',405],
  ]) assert.equal((await f.request(prefix+route,{method,headers})).status,status,method+' '+route);
  for (const [method,route,input] of [
    ['PUT','/users/3',{fullName:'  '}],['PUT','/users/3',{fullName:'A'.repeat(161)}],
    ['PUT','/users/3',{fullName:'Nama staf',email:'change@example.test'}],
    ['PATCH','/users/3/status',{status:'INACTIVE',companyId:2}],['PATCH','/users/3/status',{status:'deleted'}],
    ['DELETE','/users/3',{companyId:2}],
  ]) {
    const body=JSON.stringify(input);
    assert.equal((await f.request(prefix+route,{method,headers:{...headers,'Content-Length':Buffer.byteLength(body)},body})).status,400);
  }
  const body=JSON.stringify({roleIds:[52]});
  for (const invalid of [{Origin:'https://unrelated.invalid'},{'X-CSRF-Token':'invalid'}]) {
    assert.equal((await f.request(prefix+'/users/3/roles',{method:'PUT',headers:{...headers,...invalid},body})).status,403);
  }
  const oversized=JSON.stringify({description:'x'.repeat(32*1024)});
  assert.equal((await f.request(prefix+'/roles',{method:'POST',headers:{...headers,'Content-Length':oversized.length},body:oversized})).status,413);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/sso/token').length,previousTokens);
  f.state.emsOfficeTokenUserId=6;
  assert.equal((await f.request(prefix+'/roles',{headers})).status,502);
  assert.equal(f.state.calls.some(call=>call.route.startsWith('/api/office-ems/management/')),false);
});

test('office staff routes accept a live office admin and enforce exact request bodies',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true});
  const {cookie,session}=await f.login();
  const directory='/api/office/staff';
  const read=route=>f.request(route,{headers:{Cookie:cookie}});
  const edit=(route,method,body,csrf=session.csrfToken)=>f.request(route,{method,
    headers:{Cookie:cookie,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},
    body:JSON.stringify(body)});
  assert.equal(session.officeStaffEnabled,true);
  assert.equal(session.officeAdmin,false);
  assert.equal((await f.request(directory)).status,401);
  assert.equal((await read(directory)).status,403);
  f.state.officeAdmin=true;
  assert.equal((await (await read('/api/session')).json()).officeAdmin,true);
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

async function officeRoleFixture(t,officeAppAdmins=false) {
  const f=await fixture(t,{officeAppAdmins,companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    crmEnabled:true,emsEnabled:true,nativeApplicationProfiles:['pms','crm','ems'].map(app=>({companyId:1,app}))});
  const state=f.state;
  state.officeAdmin=true;
  state.supportsPackageAccessOnCreate=true;
  state.officeApplications=['PMS','CRM','EMS'];
  const native={PMS:'USER',CRM:'USER',EMS:'WORKSPACE_READER'};
  const choices={PMS:['USER','MANAGER'],CRM:['USER','MANAGER'],EMS:['WORKSPACE_READER','OFFICE_EVENT_EDITOR']};
  if (officeAppAdmins) {
    choices.PMS.push('ADMIN');
    choices.CRM.push('ADMIN');
    choices.EMS.push('OFFICE_EVENT_MANAGER','SCANNER','SUPER_ADMIN','MEJA_REGISTRASI');
  }
  state.intercept=(route,opts)=>{
    if (route==='/api/tagtog/office/staff/role-options') {
      assert.equal(opts.method,'GET');
      assert.equal(opts.headers.Authorization,'Bearer private-access-token');
      assert.equal(new URL(state.calls.at(-1).origin).port,'8189');
      return Response.json({companyId:state.catalogCompany ?? 1,options:choices.EMS
        .filter(code => code !== state.retiredRole).map(code => ({code,label:code,eventsView:true,fullOfficeAccess:code==='SUPER_ADMIN'}))});
    }
    if (!route.startsWith('/api/tagtog/office/staff/3/')) return;
    assert.equal(opts.headers.Authorization,'Bearer private-access-token');
    const app={8182:'PMS',8186:'CRM',8189:'EMS'}[new URL(state.calls.at(-1).origin).port];
    const input=opts.body && JSON.parse(opts.body);
    if (opts.method==='POST') {
      native[app]=input.initialRole;
      return Response.json({subject:'3',active:true});
    }
    if (opts.method==='PUT') {
      if (state.lastAdmin===app) return Response.json({error:({PMS:'PMS_MANAGEMENT_LAST_ADMIN',CRM:'CRM_LAST_ADMIN',EMS:{code:'EMS_LAST_OFFICE_ADMIN'}})[app]},{status:409});
      if (state.failApp===app) return new Response(null,{status:409});
      native[app]=input.role;
    }
    return Response.json({subject:'3',state:native[app]?'ready':'missing',role:native[app],
      version:native[app],options:choices[app].map(code=>({code,label:code,fullOfficeAccess:true}))});
  };
  const {cookie,session}=await f.login();
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const request=(route,method='GET',body)=>f.request('/api/office/staff'+route,{method,headers,body:body&&JSON.stringify(body)});
  const save=(revision,roleChanges,policy={mode:'FOLLOW_PACKAGE',applications:[]})=>
    request('/3/package-access','PUT',{...policy,expectedRevision:revision,roleChanges});
  return {state,request,save,native};
}

test('office admins grant application admins for their own staff and can switch EMS to an office role',async t=>{
  const {request,save,native}=await officeRoleFixture(t,true);
  const {profiles,revision}=await (await request('/3/roles')).json();
  const changes=Object.fromEntries(profiles.map(p=>[p.application,{
    role:p.application==='EMS'?'SUPER_ADMIN':'ADMIN',version:p.version}]));
  assert.equal((await save(revision,changes)).status,200);
  assert.deepEqual(native,{PMS:'ADMIN',CRM:'ADMIN',EMS:'SUPER_ADMIN'});
  const current=await (await request('/3/roles')).json();
  assert.equal(current.profiles.find(p=>p.application==='EMS').role,'SUPER_ADMIN');
  assert.deepEqual(current.profiles.flatMap(p=>p.options.filter(item=>item.fullOfficeAccess).map(item=>item.code)),['SUPER_ADMIN']);
  const setEms=role=>save(current.revision,{EMS:{role,version:'SUPER_ADMIN'}});
  assert.equal((await setEms('NOT_A_LISTED_ROLE')).status,409);
  assert.equal((await setEms('TAGTOG_ADMIN')).status,409);
  assert.equal((await setEms('MEJA_REGISTRASI')).status,200);
  assert.equal(native.EMS,'MEJA_REGISTRASI');
});

test('office admins edit three staff roles in place without rewriting IAM access or using platform routes',async t=>{
  const {state,request,save,native}=await officeRoleFixture(t);
  const {profiles,revision}=await (await request('/3/roles')).json();
  assert.deepEqual(profiles.map(p=>p.role),['USER','USER','WORKSPACE_READER']);
  const next={PMS:'MANAGER',CRM:'MANAGER',EMS:'OFFICE_EVENT_EDITOR'};
  const changes=Object.fromEntries(profiles.map(p=>[p.application,{role:next[p.application],version:p.version}]));
  const result=await save(revision,changes);
  assert.equal(result.status,200);
  assert.deepEqual((await result.json()).staffSetup.profiles.map(p=>p.state),['ready','ready','ready']);
  assert.deepEqual(native,next);
  assert.equal((await save(revision,changes)).status,409);
  assert.equal(state.calls.filter(c=>c.method==='PUT').length,3);
  assert.ok(!state.calls.some(c=>c.route.includes('/admin/links/')));
  state.failApp='CRM';
  const partial=await save(revision,{CRM:{role:'USER',version:'MANAGER'}});
  assert.equal((await partial.json()).staffSetup.profiles[0].state,'conflict');
  assert.equal(native.CRM,'MANAGER');
});

test('office role editor rejects peers, self, cross-office, protected, unchecked and stale grants before writes',async t=>{
  const {state,request,save}=await officeRoleFixture(t);
  const {revision}=await (await request('/3/roles')).json();
  const change={PMS:{role:'MANAGER',version:'USER'}};
  assert.equal((await request('/1/roles')).status,403);
  assert.equal((await request('/99/roles')).status,403);
  assert.equal((await request('/3/roles?companyId=2')).status,400);
  assert.equal((await save(revision,{PMS:{role:'ADMIN',version:'USER'}})).status,400);
  assert.equal((await save(revision,change,{mode:'RESTRICTED',applications:['CRM']})).status,400);
  state.officeApplications=['CRM','EMS'];
  assert.equal((await save(revision,change)).status,409);
  state.officeResponseCompanyId=2;
  assert.equal((await save(revision,change)).status,502);
  state.officeResponseCompanyId=1;
  for (const extra of [{officeAdmin:true},{status:'INACTIVE'},{manageable:false},{company:{id:9}},{companyId:9}]) {
    state.officeUsers=[{id:3,status:'ACTIVE',officeAdmin:false,...extra}];
    assert.equal((await save(revision,change)).status,403);
  }
  state.officeAdmin=false;
  assert.equal((await request('/3/roles')).status,403);
  assert.ok(!state.calls.some(c=>c.method==='PUT'));
});

test('office picker distinguishes last application admin from an unrelated conflict',async t=>{
  const {state,request,save,native}=await officeRoleFixture(t,true);
  for(const app of ['PMS','CRM','EMS']){
    state.lastAdmin=app;
    native[app]=app==='EMS'?'SUPER_ADMIN':'ADMIN';
    const {profiles,revision}=await (await request('/3/roles')).json();
    const item=profiles.find(p=>p.application===app);
    const result=await save(revision,{[app]:{role:app==='EMS'?'WORKSPACE_READER':'USER',version:item.version}});
    assert.deepEqual((await result.json()).staffSetup.profiles,[{application:app,state:'last_admin'}]);
    assert.equal(native[app],item.role);
  }
});

test('new staff see the same EMS catalog, revalidated before creating any identity',async t=>{
  const {state,request,native}=await officeRoleFixture(t,true);
  const staff={fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password',
    packageAccess:{mode:'RESTRICTED',applications:['EMS','PMS','CRM']},
    initialRoles:{EMS:'MEJA_REGISTRASI',PMS:'ADMIN',CRM:'ADMIN'}};
  assert.equal((await (await request('')).json()).loadEmsRoles,true);
  const catalog = await (await request('/role-options')).json();
  assert.ok(catalog.options.some(item=>item.code==='MEJA_REGISTRASI'));
  assert.equal(catalog.options.find(item=>item.code==='SUPER_ADMIN').eventsView,true);
  assert.deepEqual(catalog.options.filter(item=>item.fullOfficeAccess).map(item=>item.code),['SUPER_ADMIN']);
  state.catalogCompany=2;
  assert.equal((await request('/role-options')).status,502);
  state.catalogCompany=1;
  state.retiredRole='MEJA_REGISTRASI';
  assert.equal((await request('','POST',staff)).status,409);
  assert.equal((await request('','POST',{...staff,initialRoles:{PMS:'USER'}})).status,400);
  assert.ok(!state.calls.some(c=>c.method==='POST' && c.route==='/api/office/staff'));
  state.retiredRole=null;
  native.PMS=native.CRM=native.EMS=null;
  assert.equal((await request('','POST',staff)).status,201);
  assert.deepEqual(native,staff.initialRoles);
  state.officeAdmin=false;
  assert.equal((await request('/role-options')).status,403);
});

test('office staff creation provisions chosen roles after IAM grants only the requested apps',async t=>{
  const {state,request,native}=await officeRoleFixture(t);
  const staff={fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password',
    packageAccess:{mode:'RESTRICTED',applications:['EMS','PMS']}};
  native.PMS=native.EMS=null;
  for(const initialRoles of [{PMS:'ADMIN'},{CRM:'MANAGER'},{EMS:'OFFICE_EVENT_MANAGER'}]){
    assert.equal((await request('','POST',{...staff,initialRoles})).status,400);
  }
  const created=await request('','POST',{...staff,initialRoles:{PMS:'MANAGER',EMS:'OFFICE_EVENT_EDITOR'}});
  assert.equal(created.status,201);
  assert.deepEqual(native,{PMS:'MANAGER',CRM:'USER',EMS:'OFFICE_EVENT_EDITOR'});
  const writes=state.calls.filter(c=>c.method==='POST' && c.route.includes('/office/staff'));
  assert.equal(writes.length,3);
  assert.equal(writes[0].route,'/api/office/staff');
  assert.deepEqual(JSON.parse(writes[0].body),staff);
});

test('office staff creation sends exactly the chosen office package access in the create request',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,nativePermissionOwner:'application'});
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

test('office owner creation confirms the PMS User profile only after IAM saves its access',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    officeStaffPmsProvisioning:true,nativeApplicationProfiles:[{companyId:1,app:'pms'}]});
  f.state.officeAdmin=true;
  f.state.supportsPackageAccessOnCreate=true;
  f.state.officeApplications=['PMS','EMS'];
  const {cookie,session}=await f.login();
  const path='/api/office/staff';
  const pmsRoute='/api/tagtog/office/staff/3/provision';
  const body={fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password'};
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const create=applications=>f.request(path,{method:'POST',headers,body:JSON.stringify({...body,packageAccess:{mode:'RESTRICTED',applications}})});
  const selected=await create(['PMS']);
  assert.equal(selected.status,201);
  assert.deepEqual((await selected.json()).staffSetup,{pending:false,profiles:[{application:'PMS',state:'ready'}]});
  const calls=f.state.calls.filter(call=>call.method==='POST'&&[path,pmsRoute].includes(call.route));
  assert.deepEqual(calls.map(call=>call.route),[path,pmsRoute]);
  assert.equal((await create(['EMS'])).status,201);
  assert.equal((await create([])).status,201);
  assert.equal(f.state.calls.filter(call=>call.route===pmsRoute).length,1);
  const following=await f.request(path,{method:'POST',headers,body:JSON.stringify(body)});
  assert.equal(following.status,201);
  assert.equal((await following.json()).staffSetup.profiles[0].state,'ready');
  assert.equal(f.state.calls.filter(call=>call.route===pmsRoute).length,2);
});

test('PMS setup failure keeps the created office member and saving their access retries without creating another account',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    officeStaffPmsProvisioning:true,nativeApplicationProfiles:[{companyId:1,app:'pms'}]});
  f.state.officeAdmin=true;
  f.state.supportsPackageAccessOnCreate=true;
  f.state.officeApplications=['PMS'];
  f.state.officePmsFailure=503;
  const {cookie,session}=await f.login();
  const path='/api/office/staff';
  const policy={mode:'RESTRICTED',applications:['PMS']};
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const save=(route,method,body)=>f.request(route,{method,headers,body:JSON.stringify(body)});
  const created=await save(path,'POST',{
    fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password',packageAccess:policy,
  });
  assert.equal(created.status,201);
  const member=await created.json();
  assert.equal(member.id,3);
  assert.deepEqual(member.staffSetup,{pending:true,profiles:[{application:'PMS',state:'pending'}]});

  f.state.officePmsFailure=409;
  const reviewed=await save(path+'/3/package-access','PUT',policy);
  assert.equal(reviewed.status,200);
  assert.deepEqual((await reviewed.json()).staffSetup,{pending:true,profiles:[{application:'PMS',state:'review'}]});
  f.state.officePmsFailure=undefined;
  const ready=await save(path+'/3/package-access','PUT',policy);
  assert.equal(ready.status,200);
  assert.deepEqual((await ready.json()).staffSetup,{pending:false,profiles:[{application:'PMS',state:'ready'}]});
  assert.equal(f.state.calls.filter(call=>call.route===path&&call.method==='POST').length,1);
  f.state.officeAdmin=false;
  assert.equal((await save(path+'/3/package-access','PUT',policy)).status,403);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/tagtog/office/staff/3/provision').length,3);
});

test('office creation prepares only the chosen CRM and PMS profiles after IAM saves the member',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    crmEnabled:true,emsEnabled:true,officeStaffCrmProvisioning:true,officeStaffPmsProvisioning:true,nativeApplicationProfiles:[
      {companyId:1,app:'pms'},{companyId:1,app:'crm',baseUrl:'http://127.0.0.1:8191'},
    ]});
  f.state.officeAdmin=true;
  f.state.supportsPackageAccessOnCreate=true;
  f.state.officeApplications=['CRM','PMS','EMS'];
  const {cookie,session}=await f.login();
  const path='/api/office/staff';
  const profileRoute='/api/tagtog/office/staff/3/provision';
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const staff={fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password'};
  const create=packageAccess=>f.request(path,{method:'POST',headers,body:JSON.stringify({...staff,packageAccess})});
  const provisioned=()=>f.state.calls.filter(call=>call.route===profileRoute).map(call=>call.origin);

  const chosen=await create({mode:'RESTRICTED',applications:['CRM','PMS']});
  assert.equal(chosen.status,201);
  assert.deepEqual((await chosen.json()).staffSetup,{pending:false,profiles:[
    {application:'PMS',state:'ready'},{application:'CRM',state:'ready'},
  ]});
  assert.deepEqual(provisioned().sort(),['http://127.0.0.1:8182','http://127.0.0.1:8191']);
  assert.ok(f.state.calls.findIndex(call=>call.method==='POST'&&call.route===path) <
    f.state.calls.findIndex(call=>call.route===profileRoute));

  const unselected=await create({mode:'RESTRICTED',applications:[]});
  assert.equal(unselected.status,201);
  assert.equal(provisioned().length,2);

  f.state.officeApplications=['CRM','EMS'];
  const following=await create(undefined);
  assert.equal(following.status,201);
  assert.deepEqual((await following.json()).staffSetup,{pending:true,profiles:[{application:'CRM',state:'ready'}]});
  assert.deepEqual(provisioned().slice(2),['http://127.0.0.1:8191']);
});

test('office CRM review, retry and revoke affect the same IAM account and disclose no candidate IDs',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    crmEnabled:true,officeStaffCrmProvisioning:true,nativeApplicationProfiles:[
      {companyId:1,app:'crm',baseUrl:'http://127.0.0.1:8191'},
    ]});
  f.state.officeAdmin=true;
  f.state.supportsPackageAccessOnCreate=true;
  f.state.officeApplications=['CRM'];
  const {cookie,session}=await f.login();
  const path='/api/office/staff';
  const profileRoute='/api/tagtog/office/staff/3/provision';
  const policy={mode:'RESTRICTED',applications:['CRM']};
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const save=(route,method,body)=>f.request(route,{method,headers,body:JSON.stringify(body)});
  const edit=(access=policy)=>save(path+'/3/package-access','PUT',access);
  const expected=(state,pending=true)=>({pending,profiles:[{application:'CRM',state}]});

  f.state.officeCrmProfile={subject:'3',state:'review',candidateId:137};
  const created=await save(path,'POST',{
    fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password',packageAccess:policy,
  });
  assert.equal(created.status,201);
  assert.deepEqual((await created.json()).staffSetup,expected('review'));
  f.state.officeCrmFailure=409;
  assert.deepEqual((await (await edit()).json()).staffSetup,expected('review'));
  f.state.officeCrmFailure=503;
  assert.deepEqual((await (await edit()).json()).staffSetup,expected('pending'));
  f.state.officeCrmFailure=undefined;
  f.state.officeCrmProfile={subject:'9',crmUserId:73,active:true,roles:['USER']};
  assert.deepEqual((await (await edit()).json()).staffSetup,expected('pending'));
  f.state.officeCrmProfile={subject:'3',crmUserId:73,active:false,roles:['MANAGER']};
  assert.deepEqual((await (await edit()).json()).staffSetup,expected('inactive'));
  f.state.officeCrmProfile.active=true;
  const ready=await edit();
  assert.equal(ready.status,200);
  const member=await ready.json();
  assert.equal(member.id,3);
  assert.deepEqual(member.staffSetup,expected('ready',false));

  for (const roles of [['USER'],['ADMIN']]) {
    f.state.officeCrmProfile.roles=roles;
    assert.deepEqual((await (await edit()).json()).staffSetup,expected('role_pending'));
  }

  const revoked=await edit({mode:'RESTRICTED',applications:[]});
  assert.equal(revoked.status,200);
  assert.equal((await revoked.json()).staffSetup,undefined);
  f.state.officeAdmin=false;
  assert.equal((await edit()).status,403);
  assert.equal(f.state.calls.filter(call=>call.route===path&&call.method==='POST').length,1);
  assert.equal(f.state.calls.filter(call=>call.route===profileRoute).length,8);
});

test('office staff CRM provisioning requires an explicit native backend for this company',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,packageAccessPolicy:true,nativePermissionOwner:'application',
    crmEnabled:true,officeStaffCrmProvisioning:true});
  f.state.officeAdmin=true;
  f.state.supportsPackageAccessOnCreate=true;
  f.state.officeApplications=['CRM'];
  const {cookie,session}=await f.login();
  const response=await f.request('/api/office/staff',{
    method:'POST',headers:{Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'},
    body:JSON.stringify({fullName:'New Staff',email:'new.staff@example.invalid',password:'local-test-staff-password',
      packageAccess:{mode:'RESTRICTED',applications:['CRM']}}),
  });
  assert.equal(response.status,201);
  assert.deepEqual((await response.json()).staffSetup,{pending:true,profiles:[]});
  assert.equal(f.state.calls.some(call=>call.route==='/api/tagtog/office/staff/3/provision'),false);
});

test('staff cap is set through the IAM by a platform administrator and errors remain actionable',async t=>{
  const route='/api/admin/companies/1/staff-creation';
  const admin=await fixture(t,{officeStaff:true});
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

  const office=await fixture(t,{companyUser:true,officeStaff:true});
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
  const f=await fixture(t,{officeStaff:true});
  const {cookie,session}=await f.login();
  const grant=body=>f.request(path,{method:'PUT',headers:{Cookie:cookie,Origin:origin,
    'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal(session.officeStaffEnabled,true);
  assert.equal((await f.request('/api/office/staff',{headers:{Cookie:cookie}})).status,403);
  assert.deepEqual(await (await f.request(path,{headers:{Cookie:cookie}})).json(),{enabled:false});
  assert.equal((await grant({enabled:true})).status,400);
  assert.equal((await grant({enabled:true,expectedCompanyId:0})).status,400);
  assert.deepEqual(await (await grant({enabled:true,expectedCompanyId:1})).json(),{enabled:true});
  const putCalls=f.state.calls.filter(call=>call.route==='/api/office/admins/3'&&call.method==='PUT');
  assert.deepEqual(putCalls.map(call=>JSON.parse(call.body)),[{enabled:true,expectedCompanyId:1}]);
});

test('a self-service password change targets only the current session identity',async t=>{
  const f=await fixture(t),first=await f.login(),second=await f.login();
  assert.equal(first.session.canChangePassword,true);
  const path='/api/me/password';
  const body={currentPassword:'private-fixture-password',newPassword:'new-fixture-password'};
  const submit=(passwords=body,headers={},destination=path)=>f.request(destination,{method:'POST',
    headers:{Cookie:first.cookie,Origin:origin,'X-CSRF-Token':first.session.csrfToken,'Content-Type':'application/json',...headers},
    body:JSON.stringify(passwords)});
  assert.equal((await submit(body,{Cookie:''})).status,401);
  assert.equal((await submit(body,{'X-CSRF-Token':''})).status,403);
  assert.equal((await submit(body,{Origin:'http://127.0.0.1:4189'})).status,403);
  assert.equal((await submit(body,{},'/api/admin/me/password')).status,404);
  assert.equal((await submit({...body,userId:2})).status,400);
  assert.equal((await submit(body,{},path+'?userId=2')).status,400);
  assert.equal((await submit({...body,newPassword:body.currentPassword})).status,400);
  assert.equal((await submit({...body,newPassword:'😀'.repeat(19)})).status,400);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/me/password').length,0);
  const invalid=await submit({...body,currentPassword:'wrong-fixture-password'});
  assert.equal(invalid.status,400);
  assert.deepEqual(await invalid.json(),{error:{message:'Password saat ini salah.',code:'CURRENT_PASSWORD_INVALID'}});
  assert.equal((await f.request('/api/session',{headers:{Cookie:second.cookie}})).status,200);

  f.state.passwordUnconfirmed=true;
  assert.equal((await submit()).status,502);
  assert.equal((await f.request('/api/session',{headers:{Cookie:first.cookie}})).status,200);
  f.state.passwordUnconfirmed=false;
  const changed=await submit();
  assert.equal(changed.status,200);
  assert.deepEqual(await changed.json(),{passwordChanged:true});
  assert.match(changed.headers.get('set-cookie'),/tagtog_session=;.*Max-Age=0/);
  for(const session of[first,second])assert.equal((await f.request('/api/session',{headers:{Cookie:session.cookie}})).status,401);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/me/password').length,3);
});

test('a platform administrator can change a user password while only the user loses portal sessions',async t=>{
  const f=await fixture(t,{otherMember:true});
  const admin=await f.login();
  const target=await f.login('another@example.invalid');
  const secondTargetSession=await f.login('another@example.invalid');
  assert.equal(target.session.isAdmin,false);
  const path='/api/admin/users/2/password';
  const body={currentPassword:'private-fixture-password',newPassword:'replacement-fixture-password'};
  const submit=(session=admin,overrides={},fields=body,url=path)=>f.request(url,{method:'POST',headers:{
    Cookie:session.cookie,Origin:origin,'X-CSRF-Token':session.session.csrfToken,'Content-Type':'application/json',...overrides
  },body:JSON.stringify(fields)});
  const authStatus=async({cookie})=>(await f.request('/api/session',{headers:{Cookie:cookie}})).status;
  assert.equal((await submit(admin,{Cookie:''})).status,401);
  assert.equal((await submit(target)).status,403);
  assert.equal((await submit(admin,{'X-CSRF-Token':''})).status,403);
  assert.equal((await submit(admin,{Origin:'http://127.0.0.1:4189'})).status,403);
  assert.equal((await submit(admin,{},body,'/api/admin/users/1/password')).status,403);
  assert.equal((await submit(admin,{},body,path+'?target=3')).status,400);
  assert.equal((await submit(admin,{},{...body,userId:3})).status,400);
  f.state.resetTargetAdmin=true;
  assert.equal((await submit()).status,403);
  f.state.resetTargetAdmin=false;
  const passwordCalls=()=>f.state.calls.filter(call=>call.route==='/api/users/2/password');
  assert.equal(passwordCalls().length,0);

  const invalid=await submit(admin,{},{...body,currentPassword:'wrong-fixture-password'});
  assert.equal(invalid.status,400);
  assert.deepEqual(await invalid.json(),{error:{message:'Password saat ini salah.',code:'CURRENT_PASSWORD_INVALID'}});
  f.state.passwordUnconfirmed=true;
  assert.equal((await submit()).status,502);
  assert.equal(await authStatus(target),200);
  f.state.passwordUnconfirmed=false;

  const response=await submit();
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{passwordChanged:true});
  assert.equal(response.headers.get('set-cookie'),null);
  assert.equal(await authStatus(admin),200);
  assert.equal(await authStatus(target),401);
  assert.equal(await authStatus(secondTargetSession),401);
  assert.equal(passwordCalls().length,3);
  assert.deepEqual(JSON.parse(passwordCalls().at(-1).body),body);
});

test('admin password changes never write to an account routed to legacy IAM',async t=>{
  const fs=require('node:fs/promises');
  const path=require('node:path');
  const directory=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'tagtog-reset-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const accountsFile=path.join(directory,'modern.json');
  await fs.writeFile(accountsFile,JSON.stringify(['test@example.invalid']),{mode:0o600});
  const f=await fixture(t,{legacyIamBaseUrl:'http://127.0.0.1:8191',modernIamAccountsFile:accountsFile});
  const admin=await f.login();
  const response=await f.request('/api/admin/users/2/password',{method:'POST',headers:{
    Cookie:admin.cookie,Origin:origin,'X-CSRF-Token':admin.session.csrfToken,'Content-Type':'application/json'
  },body:JSON.stringify({currentPassword:'private-fixture-password',newPassword:'replacement-fixture-password'})});
  assert.equal(response.status,409);
  assert.equal(f.state.calls.some(call=>call.route==='/api/users/2/password'),false);
  assert.equal(f.state.calls.some(call=>call.origin==='http://127.0.0.1:8191'),false);
});

test('a company member rotates their own password and preserves a different account session',async t=>{
  const f=await fixture(t,{companyUser:true,otherMember:true}),auth=await f.login(),other=await f.login('another@example.invalid');
  assert.equal(auth.session.canChangePassword,true);
  assert.equal(auth.session.isAdmin,false);
  assert.equal(other.session.user.id,2);
  const response=await f.request('/api/me/password',{method:'POST',headers:{
    Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken,'Content-Type':'application/json'
  },body:JSON.stringify({currentPassword:'private-fixture-password',newPassword:'new-fixture-password'})});
  assert.equal(response.status,200);
  assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,401);
  assert.equal((await f.request('/api/session',{headers:{Cookie:other.cookie}})).status,200);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/me/password').length,1);
});

test('failed current-password verification is throttled separately from sign-in',async t=>{
  const f=await fixture(t),auth=await f.login();
  const submit=()=>f.request('/api/me/password',{method:'POST',headers:{
    Cookie:auth.cookie,Origin:origin,'X-CSRF-Token':auth.session.csrfToken,'Content-Type':'application/json'
  },body:JSON.stringify({currentPassword:'wrong-fixture-password',newPassword:'new-fixture-password'})});
  for(let i=0;i<5;i++)assert.equal((await submit()).status,400);
  assert.equal((await submit()).status,429);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/me/password').length,5);
  assert.equal((await f.login()).session.canChangePassword,true);
});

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
test('login-only mode closes disabled app routes even when IAM grants them', async t => {
  const f = await fixture(t, { companyUser: true, pmsEnabled: false, crmEnabled: false, emsEnabled: false });
  f.state.availableApps = [
    { id: 'pms', clientId: 'pms-local', frontendUrl: 'http://127.0.0.1:8184' },
    { id: 'crm', clientId: 'crm-local', frontendUrl: 'http://127.0.0.1:8188' },
    { id: 'ems', clientId: 'ems-local', frontendUrl: 'http://127.0.0.1:8190' }
  ].map(app => ({ ...app, companyId: 1, redirectUri: app.frontendUrl + '/api/tagtog/callback' }));
  const auth = await f.login();
  const headers = { Cookie: auth.cookie };
  assert.equal(auth.session.user.company.id, 1);
  assert.deepEqual(auth.session.apps, []);
  assert.equal(auth.session.hasWorkspaceApplications, false);
  assert.equal(auth.session.dataSync.available, false);
  assert.equal((await f.request('/', { headers })).status, 200);

  for (const app of f.state.availableApps) {
    const launch = await f.request('/launch/' + app.id, { headers });
    assert.equal(launch.status, 403);
    assert.equal(launch.headers.get('location'), null);
    const query = new URLSearchParams({
      client_id: app.clientId, redirect_uri: app.redirectUri, code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256', state: 'b'.repeat(43)
    });
    const authorize = await f.request('/sso/authorize?' + query, { headers });
    assert.equal(authorize.status, 400);
    assert.equal(authorize.headers.get('location'), null);
  }
  assert(f.state.calls.every(call => call.origin === 'http://127.0.0.1:8181'));
  assert(!f.state.calls.some(call => ['/api/me/applications', '/api/sso/authorize'].includes(call.route)));

  f.state.legacyIam = true;
  async function signOut() {
    const legacyAuth = await f.login();
    assert.deepEqual(legacyAuth.session.apps, []);
    const result = await f.request('/api/auth/logout', { method: 'POST', headers: {
      Cookie: legacyAuth.cookie, Origin: origin, 'X-CSRF-Token': legacyAuth.session.csrfToken
    } });
    assert.match(result.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await f.request('/api/session', { headers: { Cookie: legacyAuth.cookie } })).status, 401);
    return result;
  }
  assert.equal((await signOut()).status, 200);
  f.state.basicLogoutFailure = true;
  const failed = await signOut();
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /IAM sign-out could not be confirmed/);
  const calls = f.state.calls.filter(call => call.route === '/api/auth/logout');
  assert.equal(calls.length, 2);
  assert(calls.every(call => JSON.parse(call.body).refreshToken === 'private-refresh-token'));
  assert(!f.state.calls.some(call => ['/api/me/applications', '/api/sso/logout'].includes(call.route)));
});
test('admin API checks fresh current roles on every request',async t=>{const f=await fixture(t);const auth=await f.login();assert.equal((await f.request('/api/admin/users',{headers:{Cookie:auth.cookie}})).status,200);f.state.admin=false;assert.equal((await f.request('/api/admin/users',{headers:{Cookie:auth.cookie}})).status,403);});

test('imported directory mappings are readable only by a modern admin',async t=>{
  const fs=require('node:fs/promises');
  const path=require('node:path');
  const directory=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'tagtog-directory-mappings-'));
  const mappingsFile=path.join(directory,'mappings.json');
  const accountsFile=path.join(directory,'accounts.json');
  t.after(async()=>{
    await Promise.all([fs.rm(mappingsFile,{force:true}),fs.rm(accountsFile,{force:true})]);
    await fs.rmdir(directory);
  });
  const rows=[{companyId:1,subject:27,application:'CRM'},{companyId:1,subject:27,application:'PMS'}];
  await fs.writeFile(mappingsFile,JSON.stringify(rows),{mode:0o600});
  await fs.writeFile(accountsFile,JSON.stringify(['test@example.invalid']),{mode:0o600});
  const f=await fixture(t,{directoryApplicationMappingsFile:mappingsFile,
    legacyIamBaseUrl:'http://127.0.0.1:8191',modernIamAccountsFile:accountsFile,otherMember:true});
  const route='/api/admin/user-application-mappings';
  assert.equal((await f.request(route)).status,401);

  const admin=await f.login();
  const headers={Cookie:admin.cookie};
  const response=await f.request(route,{headers});
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),rows);
  assert.equal((await f.request(route+'?subject=27',{headers})).status,400);
  assert.equal((await f.request(route,{method:'PUT',headers:{...headers,Origin:origin,
    'X-CSRF-Token':admin.session.csrfToken}})).status,405);

  const legacy=await f.login('another@example.invalid');
  assert.equal((await f.request(route,{headers:{Cookie:legacy.cookie}})).status,403);
  f.state.admin=false;
  assert.equal((await f.request(route,{headers})).status,403);
});

test('invalid private directory mappings fail without disclosing file details',async t=>{
  const fs=require('node:fs/promises');
  const path=require('node:path');
  const directory=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'tagtog-invalid-directory-mappings-'));
  const file=path.join(directory,'mappings.json');
  t.after(async()=>{
    await fs.rm(file,{force:true});
    await fs.rmdir(directory);
  });
  const f=await fixture(t,{directoryApplicationMappingsFile:file});
  const admin=await f.login();
  const read=()=>f.request('/api/admin/user-application-mappings',{headers:{Cookie:admin.cookie}});
  async function assertUnavailable() {
    const result=await read();
    assert.equal(result.status,503);
    assert.deepEqual(await result.json(),{error:{message:'Daftar tautan aplikasi belum tersedia.'}});
  }
  await assertUnavailable();
  const valid={companyId:1,subject:5,application:'PMS'};
  const invalid=[{records:[valid]},[valid,valid],[{...valid,companyId:0}],
    [{...valid,subject:'5'}],[{...valid,application:'UNKNOWN'}],[{...valid,privateValue:'omit'}]];
  for(const input of invalid){
    await fs.writeFile(file,JSON.stringify(input),{mode:0o600});
    await assertUnavailable();
  }
  if(process.platform!=='win32'){
    await fs.writeFile(file,JSON.stringify([valid]));
    await fs.chmod(file,0o644);
    await assertUnavailable();
  }
});

test('new company staff follow the package by default and restrictions are scoped, versioned admin updates',async t=>{
  const f=await fixture(t,{packageAccessPolicy:true});
  const {cookie,session}=await f.login();
  assert.equal(session.packageAccessPolicy,true);
  const headers={Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':session.csrfToken};
  const create={companyId:1,fullName:'New Staff',email:'staff@example.invalid',password:'fixture-staff-password',roleIds:[]};
  const created=await f.request('/api/admin/users',{method:'POST',headers,body:JSON.stringify(create)});
  assert.equal(created.status,200);
  assert.deepEqual((await created.json()).packageAccess,{mode:'FOLLOW_PACKAGE',applications:[],version:1});
  const next={mode:'RESTRICTED',applications:['PMS'],expectedVersion:1,expectedCompanyId:1};
  const update=(id,body=next,changes={})=>f.request('/api/admin/users/'+id+'/package-access',{
    method:'PUT',headers:{...headers,...changes},body:JSON.stringify(body),
  });
  assert.equal((await update(2)).status,409);
  assert.equal((await update(3,next,{'X-CSRF-Token':''})).status,403);
  assert.equal((await update(3,{...next,expectedCompanyId:2})).status,409);
  assert.equal((await update(3,{...next,applications:['PMS','PMS']})).status,400);
  const restricted=await update(3);
  assert.equal(restricted.status,200);
  assert.deepEqual((await restricted.json()).packageAccess,{mode:'RESTRICTED',applications:['PMS'],version:2});
  assert.equal((await update(3)).status,409);
  assert.equal((await update(3,{...next,applications:[],expectedVersion:2})).status,200);
});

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
test('sign-in rejects admin page destinations for members but retains them for administrators', async t => {
  for (const companyUser of [true,false]) {
    const f=await fixture(t,{companyUser});
    const target='/admin/ai-quota?view=settings';
    const auth=await f.request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({email:'test@example.invalid',password:'private-fixture-password',returnTo:target})});
    assert.equal(auth.status,200);
    const expected=companyUser?'/':target;
    assert.equal((await auth.json()).returnTo,expected);
    const headers={Cookie:auth.headers.get('set-cookie').split(';')[0]};
    const alreadySignedIn=await f.request('/login?returnTo='+encodeURIComponent(target),{headers});
    assert.equal(alreadySignedIn.status,303);
    assert.equal(alreadySignedIn.headers.get('location'),expected);
    assert.equal((await f.request('/admin/ai-quota',{headers})).status,companyUser?303:200);
    assert.equal((await f.request('/api/admin/users',{headers})).status,companyUser?403:200);
  }
});
test('returnTo remains a local URL',()=>{for(const value of['https://evil.invalid','//evil.invalid','/\\evil.invalid','/\nfoo'])assert.equal(safeReturnTo(value),'/');assert.equal(safeReturnTo('/admin'),'/admin');});

test('CRM launches only with an active IAM grant and enabled client',async t=>{
  const f=await fixture(t,{crmEnabled:true,companyUser:true}); f.state.crmGrant=true;
  const auth=await f.login();
  assert.equal(auth.session.apps.find(app=>app.id==='crm').launchUrl,'http://127.0.0.1:4180/launch/crm');
  f.state.crmGrant=false;
  const view=await(await f.request('/api/session',{headers:{Cookie:auth.cookie}})).json();
  assert(!view.apps.some(app=>app.id==='crm'));
});

test('a provisioning-only CRM backend prepares a User without changing the CRM launch',async t=>{
  const crmFrontendUrl='http://127.0.0.1:8188';
  const f=await fixture(t,{crmEnabled:true,crmBaseUrl:crmFrontendUrl,crmFrontendUrl,cloneLaunchOnly:true,
    crmProvisioning:true,nativeApplicationProfiles:[{companyId:1,app:'crm',baseUrl:'http://127.0.0.1:8191',provisioningOnly:true}]});
  const admin=await f.login();
  assert.deepEqual(admin.session.staffProfileSetup,[{companyId:1,application:'CRM'}]);
  const prepare=await f.request('/api/admin/companies/1/users/42/staff-profiles',{
    method:'POST',headers:{Cookie:admin.cookie,Origin:origin,'X-CSRF-Token':admin.session.csrfToken,'Content-Type':'application/json'},
    body:JSON.stringify({application:'CRM',initialRole:'USER'})
  });
  assert.equal(prepare.status,200);
  assert.deepEqual(await prepare.json(),{profiles:[{application:'CRM',state:'ready',nativeId:72,roles:['USER']}]});
  f.state.admin=false;
  f.state.companyId=1;
  f.state.crmGrant=true;
  const user=await f.login('member@example.invalid');
  assert.equal(user.session.apps.find(app=>app.id==='crm').launchUrl,origin+'/launch/crm');
  const launch=await f.request('/launch/crm',{headers:{Cookie:user.cookie}});
  assert.equal(launch.status,303);
  assert.equal(launch.headers.get('location'),crmFrontendUrl+'/api/tagtog/start');
  assert.equal(f.state.calls.some(call=>call.route==='/api/tagtog/profile-readiness'),false);
});

test('platform access save accepts PIC only for CRM and preserves an existing CRM role',async t=>{
  const f=await fixture(t,{crmEnabled:true,crmProvisioning:true,packageAccessPolicy:true,
    nativeApplicationProfiles:[{companyId:1,app:'crm',baseUrl:'http://127.0.0.1:8191'}]});
  const {cookie,session}=await f.login();
  const path='/api/admin/users/42/package-access';
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken,'Content-Type':'application/json'};
  const save=(applications,initialRoles)=>f.request(path,{method:'PUT',headers,
    body:JSON.stringify({mode:'RESTRICTED',applications,initialRoles,expectedVersion:1,expectedCompanyId:1})});
  f.state.crmExpectedInitialRole='MANAGER';
  f.state.crmNativeRoles=['USER'];
  const mismatch=await save(['CRM'],{CRM:'MANAGER'});
  assert.equal(mismatch.status,200);
  assert.deepEqual((await mismatch.json()).staffSetup,{profiles:[{application:'CRM',state:'role_pending',nativeId:72,roles:['USER']}]});
  f.state.crmNativeRoles=['MANAGER'];
  const exact=await save(['CRM'],{CRM:'MANAGER'});
  assert.equal(exact.status,200);
  assert.deepEqual((await exact.json()).staffSetup,{profiles:[{application:'CRM',state:'ready',nativeId:72,roles:['MANAGER']}]});
  const writes=f.state.calls.filter(call=>call.route==='/api/users/42/package-access').length;
  for (const app of ['PMS','EMS']) assert.equal((await save([app],{[app]:'MANAGER'})).status,400);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/users/42/package-access').length,writes);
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

test('a native scanner-only scope replaces the organizer card and opens the separate scanner origin', async t => {
  const scannerOrigin='http://127.0.0.1:8191';
  const f=await fixture(t,{companyUser:true,emsEnabled:true,emsScannerOrigin:scannerOrigin,
    officeEmsSettings:[{companyId:1,clientSecret:'local-only-mock-credential-0000000'}]});
  f.state.emsGrant=true;
  f.state.scannerScope='SCANNER';
  const staff=await f.login();
  const headers={Cookie:staff.cookie};
  assert.deepEqual(staff.session.apps.map(app=>app.id).sort(),['ems-scanner','pms']);
  assert.equal(staff.session.officeEmsRoleAdminEnabled,false);
  assert.equal(staff.session.apps.find(app=>app.id==='ems-scanner').launchUrl,origin+'/launch/ems-scanner');
  for (const route of ['/launch/ems-scanner','/launch/ems']) {
    const result=await f.request(route,{headers});
    assert.equal(result.status,303);
    assert.equal(result.headers.get('location'),scannerOrigin+'/');
  }
  f.state.scannerScope='WORKSPACE';
  f.state.nativeEmsAdmin=true;
  const mixed=await(await f.request('/api/session',{headers})).json();
  assert.deepEqual(mixed.apps.map(app=>app.id).sort(),['ems','pms']);
  assert.equal((await f.request('/launch/ems',{headers})).headers.get('location'),'http://127.0.0.1:8190/api/tagtog/start');
  assert.equal((await f.request('/launch/ems-scanner',{headers})).status,403);
  f.state.emsGrant=false;
  const probes=f.state.calls.filter(call=>call.route==='/api/tagtog/scanner-access').length;
  assert.equal((await f.request('/launch/ems-scanner',{headers})).status,403);
  assert.equal(f.state.calls.filter(call=>call.route==='/api/tagtog/scanner-access').length,probes);
  assert.throws(()=>createPortalServer({companyId:1,emsEnabled:true,emsScannerOrigin:'http://127.0.0.1:8190'}),
    /Scanner origin must be separate/);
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
  assert.equal(page.status,200);assert.match(await page.text(),/id="logout-submit"[^>]*disabled/);
  assert.equal(auth.session.hasWorkspaceApplications, true);
  assert.equal(f.state.calls.filter(call=>call.route.includes('logout')).length,before);
  assert.equal((await f.request('/api/session',{headers:{Cookie:auth.cookie}})).status,200);
});

test('logout confirmation and progress describe the configured session scope', async () => {
  const source = await require('node:fs/promises').readFile(require.resolve('../logout.js'), 'utf8');
  for (const hasWorkspaceApplications of [false, true]) {
    let submit;
    let resolveLogout;
    const nodes = new Map(['logout-form', 'logout-submit', 'logout-status', 'logout-error',
      'signout-title', 'logout-intro', 'logout-eyebrow'].map(id => ['#' + id, {}]));
    nodes.get('#logout-submit').disabled = true;
    nodes.get('#logout-form').addEventListener = (type, listener) => {
      assert.equal(type, 'submit');
      submit = listener;
    };
    const redirects = [];
    const completion = new Promise(resolve => { resolveLogout = resolve; });
    require('node:vm').runInNewContext(source, {
      AbortSignal, URLSearchParams, document: { querySelector: selector => nodes.get(selector) },
      location: { replace: url => redirects.push(url) },
      fetch: (route, options) => {
        if (route === '/api/session') {
          return Promise.resolve(Response.json({ csrfToken: 'test-csrf', user: { fullName: 'Test' }, hasWorkspaceApplications }));
        }
        assert.equal(route, '/api/auth/logout');
        assert.equal(options.headers['X-CSRF-Token'], 'test-csrf');
        return completion;
      }
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nodes.get('#logout-submit').disabled, false);
    assert.equal(nodes.get('#logout-submit').textContent, hasWorkspaceApplications ? 'Keluar dari semua aplikasi' : 'Keluar dari TAGTOG');
    assert.equal(nodes.get('#signout-title').textContent, hasWorkspaceApplications ? 'Sign out everywhere?' : 'Sign out of TAGTOG?');
    assert.equal(nodes.get('#logout-intro').textContent.includes('CRM'), hasWorkspaceApplications);
    const signedOut = submit({ preventDefault() {} });
    assert.equal(nodes.get('#logout-status').textContent.includes('all workspaces'), hasWorkspaceApplications);
    assert.equal(nodes.get('#logout-submit').disabled, true);
    resolveLogout(Response.json({ signedOut: true }));
    await signedOut;
    assert.deepEqual(redirects, ['/login']);
  }
});

test('browser logout signs out only the current Portal login and never trusts the browser to name its group',async t=>{
  const f=await fixture(t,{browserLogout:true});
  const first=await f.login(),second=await f.login();
  assert.equal(first.session.browserLogout,true);
  const headers={Cookie:first.cookie,Origin:origin,'X-CSRF-Token':first.session.csrfToken};
  const logout=await f.request('/api/auth/logout-browser',{method:'POST',headers,body:JSON.stringify({portalLoginGroup:'0'.repeat(64)})});
  assert.equal(logout.status,200);
  assert.equal((await f.request('/api/session',{headers:{Cookie:first.cookie}})).status,401);
  assert.equal((await f.request('/api/session',{headers:{Cookie:second.cookie}})).status,200);
  const group=JSON.parse(f.state.calls.find(c=>c.route==='/api/sso/logout-browser').body).portalLoginGroup;
  assert.match(group,/^[a-f0-9]{64}$/);
  assert.notEqual(group,'0'.repeat(64));
  assert.equal(f.state.calls.some(c=>c.route==='/api/sso/logout'),false);
});

test('legacy sessions cannot silently invoke browser-only logout',async t=>{
  const f=await fixture(t);
  const {cookie,session}=await f.login();
  const headers={Cookie:cookie,Origin:origin,'X-CSRF-Token':session.csrfToken};
  assert.equal((await f.request('/api/auth/logout-browser',{method:'POST',headers})).status,409);
  assert.equal((await f.request('/api/session',{headers})).status,200);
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

test('a shared native app uses the company returned by IAM for the signed-in member',async t=>{
  const f=await fixture(t,{companyUser:true,sharedOfficeApps:['pms']});
  const auth=await f.login();
  const headers={Cookie:auth.cookie};
  const frontendUrl='http://127.0.0.1:8184';
  const redirectUri=frontendUrl+'/api/tagtog/callback';
  const clientId='pms-local';
  f.state.companyId=2;
  f.state.availableApps=[{id:'pms',clientId,companyId:2,frontendUrl,redirectUri}];
  const session=await (await f.request('/api/session',{headers})).json();
  assert.equal(session.apps[0].companyId,2);
  const result=await f.request('/sso/authorize?'+authorizeQuery(clientId,redirectUri),{headers});
  assert.equal(result.status,303);
  assert.equal(new URL(result.headers.get('location')).origin,frontendUrl);
  f.state.availableApps=[];
  assert.equal((await f.request('/launch/pms',{headers})).status,403);
});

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

test('production Portal checks native PMS profile and admin rights, and removes access on revocation',async t=>{
  const portalOrigin='https://portal.tagtog.id';
  const pmsFrontendUrl='https://pms.tagtog.id';
  const pmsCallbackUri=pmsFrontendUrl+'/api/tagtog/callback';
  const options={companyUser:true,portalOrigin,pmsFrontendUrl,pmsCallbackUri};
  const disabled=await fixture(t,options);
  const anonymous={Host:'portal.tagtog.id'};
  assert.equal((await disabled.request('/pengaturan',{headers:anonymous})).status,404);
  assert.equal((await disabled.request('/application-settings.js',{headers:anonymous})).status,404);

  const f=await fixture(t,{...options,pmsSettingsEmbedEnabled:true,nativeApplicationProfiles:[{companyId:1,app:'pms'}]});
  const gated=await f.request('/pengaturan',{headers:anonymous});
  assert.equal(gated.status,303);
  assert.equal(gated.headers.get('location'),'/login?returnTo=%2Fpengaturan');
  f.state.availableApps=[{id:'pms',clientId:'pms-local',frontendUrl:pmsFrontendUrl,redirectUri:pmsCallbackUri,companyId:1}];
  const login=await f.request('/api/auth/login',{method:'POST',headers:{...anonymous,Origin:portalOrigin,'Content-Type':'application/json'},
    body:JSON.stringify({email:'test@example.invalid',password:'private-fixture-password'})});
  assert.equal(login.status,200);
  const headers={...anonymous,Cookie:login.headers.get('set-cookie').split(';')[0]};
  let session=await (await f.request('/api/session',{headers})).json();
  const subject=String(session.user.id);
  assert.equal(session.apps[0].profileStatus,'unknown');
  assert.equal((await f.request('/launch/pms',{headers})).status,403);
  f.state.nativeProfile={subject,companyId:1,linked:false,ready:false,canManageSettings:false};
  session=await (await f.request('/api/session',{headers})).json();
  assert.equal(session.apps[0].profileStatus,'pending');
  f.state.nativeProfile={subject,companyId:1,linked:true,ready:true,canManageSettings:false};
  session=await (await f.request('/api/session',{headers})).json();
  assert.equal(session.apps[0].launchUrl,portalOrigin+'/launch/pms');
  assert.deepEqual(session.embeddedSettingsApps,[]);
  assert.equal((await f.request('/pengaturan',{headers})).status,403);
  f.state.nativeProfile.canManageSettings=true;
  session=await (await f.request('/api/session',{headers})).json();
  assert.deepEqual(session.embeddedSettingsApps,['pms']);
  const page=await f.request('/pengaturan',{headers});
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-security-policy'),/frame-src 'self' https:\/\/pms\.tagtog\.id$/);
  assert.match(await page.text(),/https:\/\/pms\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Fadmin%2Ftagtog-settings/);
  assert.equal((await f.request('/application-settings.js',{headers:anonymous})).status,200);

  f.state.availableApps=[];
  session=await (await f.request('/api/session',{headers})).json();
  assert.deepEqual(session.embeddedSettingsApps,[]);
  assert.deepEqual(session.apps,[]);
  assert.equal((await f.request('/launch/pms',{headers})).status,403);
  const removed=authorizeQuery('pms-local',pmsCallbackUri);
  assert.equal((await f.request('/sso/authorize?'+removed,{headers})).status,403);
  assert.equal(f.state.nativeProfile.linked,true);
  const denied=await f.request('/pengaturan',{headers:{...headers,Accept:'text/html,application/xhtml+xml'}});
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('location'),null);
  assert.equal(denied.headers.get('cache-control'),'no-store');
  assert.equal(denied.headers.get('vary'),'Accept');
  assert.match(denied.headers.get('content-type'),/^text\/html/);
  const denial=await denied.text();
  assert.match(denial,/<h1 id="access-title">Pengaturan belum tersedia<\/h1>/);
  assert.match(denial,/akses aplikasi dan izin admin di aplikasi tersebut/);
  assert.match(denial,/href="\/" class="auth-denied-link">Kembali ke TAGTOG/);
  assert.doesNotMatch(denial,/<iframe\b/);

  const plain=await f.request('/pengaturan',{headers:{...headers,Accept:'text/html;q=0,*/*'}});
  assert.equal(plain.status,403);
  assert.match(plain.headers.get('content-type'),/^text\/plain/);
  assert.equal(await plain.text(),'Pengaturan aplikasi belum tersedia untuk akun ini.');
});

test('EMS-only office admins use the combined settings with one EMS tab and office users',async t=>{
  const fs=require('node:fs/promises');
  const path=require('node:path');
  const directory=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'tagtog-ems-settings-'));
  const accountsFile=path.join(directory,'accounts.json');
  t.after(async()=>{await fs.rm(accountsFile,{force:true});await fs.rmdir(directory);});
  await fs.writeFile(accountsFile,JSON.stringify(['test@example.invalid']),{mode:0o600});
  const portalOrigin='https://portal.tagtog.id';
  const emsFrontendUrl='https://ems-staging.tagtog.id';
  const emsCallbackUri=emsFrontendUrl+'/api/tagtog/callback';
  const f=await fixture(t,{companyUser:true,officeStaff:true,portalOrigin,emsEnabled:true,cloneLaunchOnly:true,
    legacyIamBaseUrl:'http://127.0.0.1:8191',modernIamAccountsFile:accountsFile,
    emsFrontendUrl,emsBaseUrl:emsFrontendUrl,emsCallbackUri,officeEmsFirstAdminOrigin:emsFrontendUrl,
    emsSettingsEmbedEnabled:true,pmsSettingsEmbedEnabled:true});
  f.state.availableApps=[{id:'ems',clientId:'ems-local',frontendUrl:emsFrontendUrl,redirectUri:emsCallbackUri,companyId:1}];
  f.state.officeAdmin=true;
  f.state.nativeEmsAdmin=true;
  f.state.scannerScope='WORKSPACE';
  const host={Host:'portal.tagtog.id'};
  const login=await f.request('/api/auth/login',{method:'POST',headers:{...host,Origin:portalOrigin,'Content-Type':'application/json'},
    body:JSON.stringify({email:'test@example.invalid',password:'private-fixture-password'})});
  assert.equal(login.status,200);
  const headers={...host,Cookie:login.headers.get('set-cookie').split(';')[0]};
  const session=await (await f.request('/api/session',{headers})).json();
  assert.deepEqual(session.embeddedSettingsApps,['ems']);
  assert.equal(session.embeddedSettingsOfficeUsers,true);
  const page=await f.request('/pengaturan',{headers});
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-security-policy'),/frame-src 'self' https:\/\/ems-staging\.tagtog\.id$/);
  const markup=await page.text();
  assert.match(markup,/role="tab"[^>]+>EMS<\/button>/);
  assert.match(markup,/https:\/\/ems-staging\.tagtog\.id\/api\/tagtog\/start\?returnTo=%2Ftagtog%2Fsettings/);
  assert.match(markup,/class="secondary-button application-settings-office" href="\/office">Pengguna Kantor/);
  assert.doesNotMatch(markup,/role="tab"[^>]+>(?:PMS|CRM)<\/button>/);
  assert.equal((await f.request('/office',{headers})).status,200);

  for (const scope of ['SCANNER','WORKSPACE']) {
    f.state.scannerScope=scope;
    f.state.nativeEmsAdmin=scope==='SCANNER';
    const restricted=await f.request('/pengaturan',{headers});
    assert.equal(restricted.status,200);
    assert.doesNotMatch(await restricted.text(),/role="tablist"|<iframe\b/);
    const restrictedSession=await (await f.request('/api/session',{headers})).json();
    assert.deepEqual(restrictedSession.embeddedSettingsApps,[]);
  }

  f.state.officeAdmin=false;
  assert.equal((await f.request('/pengaturan',{headers})).status,403);
  f.state.nativeEmsAdmin=true;
  const appAdmin=await f.request('/pengaturan',{headers});
  assert.equal(appAdmin.status,200);
  assert.doesNotMatch(await appAdmin.text(),/class="secondary-button application-settings-office"/);
  f.state.availableApps=[];
  assert.equal((await f.request('/pengaturan',{headers})).status,403);
});

test('denied browser application navigation shows safe recovery for the current account',async t=>{
  const f=await fixture(t,{companyUser:true,officeStaff:true,crmEnabled:true,
    directoryPilot:{companyId:1,key:'d'.repeat(64)}});
  f.state.officeAdmin=true;
  const {cookie}=await f.login();
  const query=authorizeQuery('crm-local','http://127.0.0.1:8188/api/tagtog/callback');
  query.set('returnTo','https://unrelated.invalid/');
  const path='/sso/authorize?'+query;
  const browser={Cookie:cookie,Accept:'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'};
  const denied=await f.request(path,{headers:browser});
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('location'),null);
  assert.equal(denied.headers.get('cache-control'),'no-store');
  assert.equal(denied.headers.get('referrer-policy'),'no-referrer');
  assert.match(denied.headers.get('content-type'),/^text\/html/);
  const html=await denied.text();
  assert.match(html,/<html lang="id">/);
  assert.match(html,/<h1 id="access-title">Akses aplikasi belum tersedia<\/h1>/);
  assert.match(html,/Minta admin kantor memeriksa akses akunmu/);
  assert.match(html,/href="\/directory" class="auth-denied-link">Kembali ke Direktori/);
  for(const value of query.values()) if(value!=='S256')assert(!html.includes(value));
  assert(!f.state.calls.some(call=>call.route==='/api/sso/authorize'));
  assert.equal((await f.request('/application-access-denied.html',{headers:browser})).status,404);

  const plain=await f.request(path,{headers:{Cookie:cookie,Accept:'text/html;q=0,*/*'}});
  assert.equal(plain.status,403);
  assert.match(plain.headers.get('content-type'),/^text\/plain/);
  assert.equal(await plain.text(),'Aplikasi tersebut berada di company lain atau aksesnya belum diberikan.');

  f.state.officeAdmin=false;
  const refusedLaunch=await f.request('/launch/crm',{headers:browser});
  assert.equal(refusedLaunch.status,403);
  assert.match(await refusedLaunch.text(),/href="\/" class="auth-denied-link">Kembali ke TAGTOG/);

  f.state.crmGrant=true;
  f.state.grant=false;
  const refusedByIam=await f.request(path,{headers:browser});
  assert.equal(refusedByIam.status,403);
  assert.match(refusedByIam.headers.get('content-type'),/^text\/html/);
  assert.equal(refusedByIam.headers.get('location'),null);
  assert(f.state.calls.some(call=>call.route==='/api/sso/authorize'));

  query.set('redirect_uri','http://127.0.0.1:8184/api/tagtog/callback');
  assert.equal((await f.request('/sso/authorize?'+query,{headers:browser})).status,400);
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
