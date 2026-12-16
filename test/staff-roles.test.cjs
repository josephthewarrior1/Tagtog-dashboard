'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {staffRoleFixture} = require('./staff-role-fixture.cjs');
const http = require('node:http');

async function open(t) {
  const origin = 'http://127.0.0.1:4180';
  const {server,state} = staffRoleFixture(origin);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const headers = {Host:'127.0.0.1:4180',Origin:origin,'Content-Type':'application/json'};
  const send = (path,method='GET',body) => new Promise((resolve,reject)=>{
    const request = http.request({host:'127.0.0.1',port:server.address().port,path,method,headers},res=>{
      let text = '';
      res.setEncoding('utf8');
      res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(text || 'null')}));
    });
    request.on('error',reject);
    request.end(body && JSON.stringify(body));
  });
  const login = await send('/api/auth/login','POST',{email:'qa@example.invalid',password:'test-only-420'});
  assert.equal(login.status,200);
  headers.Cookie = login.headers['set-cookie'][0].split(';')[0];
  headers['X-CSRF-Token'] = (await send('/api/session')).data.csrfToken;
  const access = '/api/admin/users/42/applications';
  const roles = id => send('/api/admin/companies/1/users/'+id+'/staff-roles');
  const save = async (applications,roleChanges) => send(access,'PUT',{
    expectedRevision:(await send(access)).data.revision,applications,roleChanges});
  return {send,state,roles,save,headers};
}

test('adding staff uses their selected roles and the same editor returns those exact values',async t=>{
  const {send,roles,state} = await open(t);
  const result = await send('/api/admin/users','POST',{
    fullName:'Staf QA',email:'staff@example.invalid',password:'test-only-420',companyId:1,roleIds:[],
    packageAccess:{mode:'RESTRICTED',applications:['PMS','CRM','EMS']},
    initialRoles:{PMS:'MANAGER',CRM:'USER',EMS:'OFFICE_EVENT_EDITOR'},
  });
  assert.equal(result.status,200);
  assert.deepEqual(result.data.staffSetup.profiles.map(row=>row.state),['ready','ready','ready']);
  assert.deepEqual((await roles(result.data.id)).data.profiles.map(row=>row.role),['MANAGER','USER','OFFICE_EVENT_EDITOR']);
  assert.equal(state.staff.length,3);
});

test('imported staff: display native roles, change PMS in place and keep CRM and native identity intact',async t=>{
  const {roles,state,save} = await open(t);
  const profiles = (await roles(42)).data.profiles;
  assert.deepEqual(profiles.map(p=>p.role),['MANAGER','USER',null]);
  const result = await save(['PMS','CRM'], {PMS:{role:'ADMIN',version:profiles[0].version}});
  assert.equal(result.status,200);
  assert.deepEqual(result.data.staffSetup.profiles,[{application:'PMS',state:'ready'}]);
  assert.deepEqual((await roles(42)).data.profiles.map(p=>p.role),['ADMIN','USER',null]);
  assert.deepEqual(state.calls.filter(c=>c.method!=='GET').map(c=>c.path),['/api/tagtog/admin/links/42/role']);
});

test('grant plus role creates only the missing EMS profile, revoke retains data and regrant preserves role',async t=>{
  const {state,save,roles} = await open(t);
  const grant = await save(['PMS','CRM','EMS'],{EMS:{role:'OFFICE_EVENT_EDITOR',version:null}});
  assert.equal(grant.status,200);
  assert.equal(grant.data.staffSetup.profiles[0].state,'ready');
  assert.equal((await save(['PMS','CRM'],{})).status,200);
  assert.equal(state.staff[0].roles.length,2);
  assert.equal((await roles(42)).data.profiles.find(p=>p.application==='EMS').role,'OFFICE_EVENT_EDITOR');
  assert.equal((await save(['PMS','CRM','EMS'],{})).status,200);
  assert.equal(state.calls.filter(c=>c.path.endsWith('/provision')).length,1);
  assert.deepEqual(state.native[42],{PMS:'MANAGER',CRM:'USER',EMS:'OFFICE_EVENT_EDITOR'});
});

test('same editor saves roles for staff following the package and reports concurrent writes',async t=>{
  const {send,roles,state} = await open(t);
  const profile = (await roles(43)).data.profiles.find(row=>row.application==='CRM');
  const save = (expectedVersion,role,version) => send('/api/admin/users/43/package-access','PUT',{
    mode:'FOLLOW_PACKAGE',applications:[],expectedCompanyId:1,expectedVersion,roleChanges:{CRM:{role,version}}});
  const first = await save(1,'ADMIN',profile.version);
  assert.equal(first.status,200);
  assert.equal(first.data.staffSetup.profiles[0].state,'ready');
  assert.equal(state.native[43].CRM,'ADMIN');
  assert.equal((await save(2,'USER',profile.version)).status,409);
  state.stale = 'CRM';
  const raced = await save(2,'USER','revision-ADMIN');
  assert.equal(raced.data.staffSetup.profiles[0].state,'conflict');
  assert.equal(state.native[43].CRM,'ADMIN');
});

test('blocked or stale changes are rejected before writes and unavailable roles never default',async t=>{
  const {save,state,roles,headers,send} = await open(t);
  assert.equal((await roles(1)).status,403);
  assert.deepEqual((await send('/api/admin/companies/2/users/42/staff-roles')).data.profiles,[]);
  for (const [code,role,version,status] of [
    ['CRM','ADMIN','invalid-version',409],['PMS','ADMIN',null,409],['PMS','SUPER_ADMIN','revision-MANAGER',409],
    ['EMS','ADMIN',null,400],['XXX','USER',null,400],
  ]) assert.equal((await save(['PMS','CRM'],{[code]:{role,version}})).status,status);
  state.offline='EMS'; state.mismatch='PMS';
  assert.deepEqual((await roles(42)).data.profiles.map(p=>p.state),['unavailable','ready','unavailable']);
  const offline = await save(['CRM','EMS'],{CRM:{role:'MANAGER',version:'revision-USER'},EMS:{role:'WORKSPACE_READER',version:null}});
  assert.match(offline.data.error.message,/Peran EMS belum bisa diperiksa.*Belum ada perubahan/);
  assert.equal((await save(['PMS','CRM'],{PMS:{role:'USER',version:'revision-MANAGER'}})).status,502);
  headers['X-CSRF-Token']='invalid';
  assert.equal((await save(['PMS'],{})).status,403);
  assert.equal(state.calls.filter(c=>c.method!=='GET').length,0);
});
