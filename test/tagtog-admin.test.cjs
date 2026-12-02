'use strict';

const assert = require('node:assert/strict');
const { request } = require('node:http');
const { test } = require('node:test');
const { setTimeout: pause } = require('node:timers/promises');
const { createPortalServer } = require('../server.cjs');

const origin = 'http://127.0.0.1:42931';
const iam = 'http://127.0.0.1:42932';
const ems = 'http://127.0.0.1:42933';
const frontend = 'http://127.0.0.1:42934';
const companyRoute = '/api/tagtog-admin/companies';
const packageRoute = companyRoute + '/17/package';
const rosterRoute = companyRoute + '/17/ems-staff';
const staffRoute = companyRoute + '/17/staff';
const data = value => Response.json({data:value});
const denied = () => Response.json({}, {status:403});

test('an assigned TAGTOG administrator can change a package and queue EMS for that office only', async t => {
  let passwordChangeRequired = true;
  let activeScope = true;
  let permissions;
  let version = 1;
  const calls = [];
  const subscription = () => ({
    version, status:'ACTIVE', active:true, name:'Paket kantor',
    applications:version===1?['PMS']:['EMS','PMS'],
  });
  const fakeFetch = async (url, options) => {
    const dest = new URL(url);
    const route = dest.pathname;
    calls.push({dest:dest.origin, route, method:options.method, authorization:options.headers.Authorization});
    if (dest.origin===ems && route==='/api/tagtog/admin/links/23/provision') {
      assert.equal(options.headers.Authorization,'Bearer tagtog-admin');
      assert.deepEqual(JSON.parse(options.body),{});
      return data({subject:'23',emsUserId:29,active:true});
    }
    assert.equal(dest.origin,iam);
    if (route==='/api/auth/login') return data({accessToken:'tagtog-admin',refreshToken:'refresh',expiresIn:3600});
    if (route==='/api/me') return data({
      id:2,email:'operator@example.test',company:null,status:'ACTIVE',platformAdmin:false,officeAdmin:false,
      roles:passwordChangeRequired?[]:['TAGTOG_ADMIN'],passwordChangeRequired,
      ...(permissions!==undefined&&{tagtogAdminPermissions:permissions}),
    });
    if (route==='/api/me/password') {
      passwordChangeRequired=false;
      return new Response(null,{status:204});
    }
    if (['/api/me/systems','/api/me/permissions','/api/me/applications'].includes(route)) return data([]);
    if (route===companyRoute) return data(activeScope?[{id:17,name:'Kantor A',package:subscription()}]:[]);
    if (route===packageRoute) {
      if (!activeScope) return denied();
      if (options.method==='PUT') {
        assert.equal(JSON.parse(options.body).expectedVersion,1);
        version++;
      }
      return data(subscription());
    }
    if (route===rosterRoute) return data([23]);
    if (route===rosterRoute+'/23') return data({actorId:2,subject:'23',companyId:17,applications:['EMS']});
    if (route===companyRoute+'/18/package') return denied();
    if (route===companyRoute+'/18/staff') return denied();
    if (route===staffRoute && options.method==='GET') return data({
      company:{id:17,name:'Kantor A'},applications:['PMS'],supportsPackageAccessOnCreate:false,
      users:[
        {id:23,status:'ACTIVE',email:'staff@example.test',officeAdmin:false},
        {id:24,status:'ACTIVE',email:'owner@example.test',officeAdmin:true},
      ],
    });
    if (route===staffRoute && options.method==='POST') {
      const body=JSON.parse(options.body);
      assert.equal(Object.hasOwn(body,'packageAccess'),false);
      return data({id:25,email:body.email,status:'ACTIVE',officeAdmin:false});
    }
    if (route===staffRoute+'/23/password' && options.method==='POST') {
      assert.deepEqual(JSON.parse(options.body),{currentPassword:'operator-fixture-password',newPassword:'reset-fixture-password'});
      return new Response(null,{status:204});
    }
    throw new Error('Unexpected IAM path '+route);
  };
  const server = createPortalServer({portalOrigin:origin,iamBaseUrl:iam,companyId:17,fetch:fakeFetch,
    nativePermissionOwner:'application',packageAccessPolicy:true,emsEnabled:true,
    emsBaseUrl:ems,emsFrontendUrl:frontend,emsCallbackUri:frontend+'/api/tagtog/callback'});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  let cookie, csrf;
  async function call(path,{method='GET',body,csrfToken=csrf}={}) {
    const headers = {Host:new URL(origin).host,...(cookie&&{Cookie:cookie})};
    if (body) Object.assign(headers,{Origin:origin,'Content-Type':'application/json','X-CSRF-Token':csrfToken||''});
    return new Promise((resolve,reject) => {
      const req = request({host:'127.0.0.1',port:server.address().port,path,method,headers},response => {
        const chunks=[];
        response.on('data',chunk=>chunks.push(chunk));
        response.on('end',()=>{
          const content=Buffer.concat(chunks).toString('utf8');
          resolve({status:response.statusCode,headers:response.headers,
            body:response.headers['content-type']?.includes('application/json')&&content?JSON.parse(content):content});
        });
      });
      req.on('error',reject);
      req.end(body&&JSON.stringify(body));
    });
  }
  async function login(password) {
    const result=await call('/api/auth/login',{method:'POST',body:{email:'operator@example.test',password}});
    assert.equal(result.status,200);
    cookie=result.headers['set-cookie'][0].split(';')[0];
    csrf=(await call('/api/session')).body.csrfToken;
    return result.body.returnTo;
  }

  assert.equal(await login('fixture-temporary'),'\/set-password');
  assert.equal((await call('/admin')).headers.location,'/set-password');
  assert.equal((await call('/set-password')).status,200);
  assert.equal((await call(companyRoute)).body.error.code,'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await call('/api/me/password',{method:'POST',body:{
    currentPassword:'fixture-temporary',newPassword:'fixture-replacement',
  }})).status,200);
  assert.equal((await call('/api/session')).status,401);

  assert.equal(await login('fixture-replacement'),'/admin');
  assert.equal((await call('/admin')).status,200);
  assert.equal((await call('/admin/platform-admins')).headers.location,'/');
  assert.equal((await call('/admin/ai-quota')).headers.location,'/');
  assert.equal((await call('/api/admin/users')).status,403);
  assert.equal((await call('/api/admin/platform-admins')).status,403);
  assert.deepEqual((await call(companyRoute)).body.map(company=>company.id),[17]);
  assert.equal((await call(companyRoute+'/18/package')).status,403);
  assert.equal((await call(rosterRoute)).status,404);

  const change={name:'Paket kantor',status:'ACTIVE',applications:['EMS','PMS'],expectedVersion:1};
  assert.equal((await call(packageRoute,{method:'PUT',body:change,csrfToken:'invalid'})).status,403);
  const saved=await call(packageRoute,{method:'PUT',body:change});
  assert.equal(saved.status,200);
  assert.equal(saved.body.version,2);
  assert.equal(saved.body.emsStaffSetup.state,'queued');
  let progress;
  for (let attempt=0;attempt<20;attempt++) {
    progress=(await call(companyRoute+'/17/ems-staff-setup')).body;
    if (progress.state==='completed') break;
    await pause(15);
  }
  assert.equal(progress.state,'completed');
  assert.equal(progress.ready,1);
  assert.equal(calls.filter(item=>item.route===rosterRoute+'/23').length,1);
  assert.equal(calls.filter(item=>item.dest===ems).length,1);
  assert.equal(calls.some(item=>item.route==='/api/users'),false);

  activeScope=false;
  assert.equal((await call(packageRoute)).status,403);
  activeScope=true;

  // Live capabilities gate the BFF even if the operator keeps the same session.
  permissions=['VIEW_STAFF'];
  calls.length=0;
  assert.equal((await call(packageRoute)).body.error.code,'TAGTOG_PERMISSION_REQUIRED');
  assert.equal((await call(companyRoute+'/17/ems-staff-setup')).body.error.code,'TAGTOG_PERMISSION_REQUIRED');
  assert.equal((await call(companyRoute)).body[0].package,null);
  assert.equal((await call(staffRoute)).body.company.id,17);
  assert.equal((await call(companyRoute+'/18/staff')).status,403);
  const staff={email:'new-staff@example.test',fullName:'New staff',password:'fixture-staff-password'};
  const reset={currentPassword:'operator-fixture-password',newPassword:'reset-fixture-password'};
  assert.equal((await call(staffRoute,{method:'POST',body:staff})).status,403);
  assert.equal((await call(staffRoute+'/23/password',{method:'POST',body:reset})).status,403);
  assert.equal(calls.some(item=>item.route===packageRoute || item.method!=='GET'),false);

  permissions=['CREATE_STAFF','RESET_STAFF_PASSWORD'];
  assert.deepEqual((await call('/api/session')).body.tagtogAdminPermissions,['CREATE_STAFF','RESET_STAFF_PASSWORD','VIEW_STAFF']);
  assert.equal((await call(staffRoute,{method:'POST',body:{...staff,packageAccess:{mode:'RESTRICTED',applications:['PMS']}}})).status,403);
  assert.equal((await call(staffRoute,{method:'POST',body:staff})).status,201);
  assert.equal((await call(staffRoute+'/24/password',{method:'POST',body:reset})).status,404);
  assert.deepEqual((await call(staffRoute+'/23/password',{method:'POST',body:reset})).body,{passwordChanged:true});
  permissions=[];
  assert.equal((await call(staffRoute)).body.error.code,'TAGTOG_PERMISSION_REQUIRED');
});
