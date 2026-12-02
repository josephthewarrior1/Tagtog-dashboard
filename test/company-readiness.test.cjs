'use strict';

const assert = require('node:assert/strict');
const {request} = require('node:http');
const {test} = require('node:test');
const {createPortalServer} = require('../server.cjs');

const origin = 'http://127.0.0.1:42891';
const iamOrigin = 'http://127.0.0.1:42892';
const emsBackend = 'http://127.0.0.1:42893';
const emsFrontend = 'http://127.0.0.1:42894';
const endpoint = '/api/admin/companies/17/readiness';
const data = payload => Response.json({data:payload});
const member = (id,companyId=17,status='ACTIVE') =>
  ({id,company:{id:companyId},status,fullName:'Admin Contoh '+id,email:'fixture-'+id+'@example.test',extra:'private-data'});
const plan = (applications=['EMS'],effectiveStatus='ACTIVE') =>
  ({name:'Paket Acara',active:effectiveStatus==='ACTIVE',effectiveStatus,applications,
    startsAt:'2026-11-01T00:00:00+07:00',endsAt:'2027-01-01T00:00:00+07:00',privateNote:'private-data'});

async function fixture(t,{launchOnly=false}={}) {
  const state = {company:{id:17,name:'Kantor Contoh',status:'ACTIVE',privateNote:'private-data'},
    members:[member(5),member(6,18),{...member(7),platformAdmin:true}], delegated:new Set([5,6,7]),
    package:plan(),slots:{limit:8,used:5,remaining:3},calls:[],starts:0};
  const fakeFetch = async (url,options) => {
    const target = new URL(url);
    state.calls.push({path:target.pathname,origin:target.origin,options});
    assert.equal(target.origin,iamOrigin);
    if (target.pathname==='/api/auth/login') {
      const who = JSON.parse(options.body).email === 'member@example.test' ? 'member' : 'admin';
      return data({accessToken:who,refreshToken:'fixture-refresh',expiresIn:3600});
    }
    if (target.pathname==='/api/me') {
      if (options.headers.Authorization==='Bearer member') {
        return data({id:5,email:'member@example.test',company:{id:17,status:'ACTIVE'},status:'ACTIVE',officeAdmin:true,roles:[]});
      }
      return data({id:1,email:'admin@example.test',company:null,status:'ACTIVE',platformAdmin:true,roles:['SUPER_ADMIN']});
    }
    if (target.pathname==='/api/companies/17') return state.company ? data(state.company) : Response.json({}, {status:404});
    if (target.pathname==='/api/companies/17/package') return data(state.package);
    if (target.pathname==='/api/companies/17/staff-creation') return data(state.slots);
    if (target.pathname==='/api/users') return data(state.members);
    if (target.pathname.startsWith('/api/office/admins/')) {
      if (state.delegationUnavailable) return Response.json({}, {status:404});
      return data({enabled:state.delegated.has(Number(target.pathname.split('/').at(-1)))});
    }
    if (target.pathname.startsWith('/api/users/')) {
      const id = Number(target.pathname.split('/').at(-1));
      return data(state.currentMember || state.members.find(row => row.id===id));
    }
    throw new Error('Unexpected upstream path '+target.pathname);
  };
  const server = createPortalServer({portalOrigin:origin,iamBaseUrl:iamOrigin,companyId:17,fetch:fakeFetch,
    emsEnabled:true,emsBaseUrl:launchOnly?emsFrontend:emsBackend,emsFrontendUrl:emsFrontend,
    emsCallbackUri:emsFrontend+'/api/tagtog/callback',cloneLaunchOnly:launchOnly,
    companyInstances:[{companyId:18,apps:{crm:{clientId:'crm-other-office',baseUrl:'http://127.0.0.1:42895',
      frontendUrl:'http://127.0.0.1:42896',callbackUri:'http://127.0.0.1:42896/api/tagtog/callback'}}}],
    ensureInstance(){state.starts++;throw new Error('Readiness must not start an app');}});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  function call(path,{method='GET',headers={},body}={}) {
    return new Promise((resolve,reject) => {
      const req = request({host:'127.0.0.1',port:server.address().port,path,method,
        headers:{Host:new URL(origin).host,...headers}},res => {
        const chunks=[];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>{
          const body=Buffer.concat(chunks).toString('utf8');
          resolve({status:res.statusCode,headers:res.headers,body:body?JSON.parse(body):null});
        });
      });
      req.on('error',reject);
      req.end(body);
    });
  }
  async function login(email='admin@example.test') {
    const response = await call('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({email,password:'fixture-only'})});
    assert.equal(response.status,200);
    return response.headers['set-cookie'][0].split(';')[0];
  }
  const read = cookie => call(endpoint,{headers:{Cookie:cookie}});
  return {state,call,login,read};
}

test('returns an EMS-only office to a platform administrator without contacting any application service',async t => {
  const f = await fixture(t);
  assert.equal((await f.call(endpoint)).status,401);
  const memberCookie = await f.login('member@example.test');
  f.state.calls.length=0;
  assert.equal((await f.read(memberCookie)).status,403);
  assert.deepEqual(f.state.calls.map(call=>call.path),['/api/me']);
  const adminCookie = await f.login();
  f.state.calls.length=0;
  const result = await f.read(adminCookie);
  assert.equal(result.status,200);
  assert.match(result.headers['cache-control'],/no-store/);
  const {company,owner,package:subscription,slots,apps} = result.body;
  assert.deepEqual(company,{id:17,name:'Kantor Contoh',status:'ACTIVE'});
  assert.deepEqual(owner,{state:'ACTIVE',name:'Admin Contoh 5',activeAdminCount:1});
  assert.deepEqual(subscription,{state:'ACTIVE',name:'Paket Acara',active:true,startsAt:'2026-10-31T17:00:00.000Z',
    endsAt:'2026-12-31T17:00:00.000Z',applications:['EMS']});
  assert.deepEqual(slots,{state:'AVAILABLE',limit:8,used:5,remaining:3});
  assert.deepEqual(apps,[
    {id:'pms',included:false,configured:true,state:'NOT_INCLUDED'},
    {id:'crm',included:false,configured:false,state:'NOT_INCLUDED'},
    {id:'ems',included:true,configured:true,state:'ACTIVE'}]);
  assert.deepEqual(f.state.calls.map(call=>call.path).sort(),['/api/companies/17','/api/companies/17/package',
    '/api/companies/17/staff-creation','/api/me','/api/office/admins/5','/api/users','/api/users/5'].sort());
  assert.equal(f.state.calls.every(call=>call.options.method==='GET'&&call.origin===iamOrigin),true);
  assert.equal(f.state.starts,0);
  assert.doesNotMatch(JSON.stringify(result.body),/fixture-5@|private-data|127[.]0[.]0[.]1|pms-local/);
});

test('requires active office and package, and uses only the selected office configuration',async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  f.state.members=[];
  f.state.package=plan(['EMS','CRM','PMS'],'EXPIRED');
  f.state.slots={limit:5,used:5,remaining:0};
  let result = (await f.read(cookie)).body;
  assert.equal(result.package.state,'EXPIRED');
  assert.equal(result.owner.state,'MISSING');
  assert.equal(result.slots.state,'FULL');
  assert.equal(result.apps.every(app=>app.state==='PACKAGE_INACTIVE'),true);
  f.state.package=plan(['EMS','CRM','PMS']);
  f.state.slots={limit:null,used:5,remaining:null};
  f.state.company.status='SUSPENDED';
  result=(await f.read(cookie)).body;
  assert.equal(result.slots.state,'UNLIMITED');
  assert.equal(result.apps.every(app=>app.state==='COMPANY_INACTIVE'),true);
  f.state.company.status='ACTIVE';
  result=(await f.read(cookie)).body;
  assert.deepEqual(result.apps.map(app=>app.state),['ACTIVE','NOT_CONFIGURED','ACTIVE']);
  assert.equal(f.state.calls.every(call=>call.origin===iamOrigin),true);
});

test('counts the registered EMS launcher as configured, and leaves malformed IAM and moved members unknown',async t => {
  const f = await fixture(t,{launchOnly:true});
  const cookie = await f.login();
  let result=(await f.read(cookie)).body;
  assert.equal(result.apps.find(app=>app.id==='ems').state,'ACTIVE');
  assert.equal(f.state.calls.every(call=>call.origin===iamOrigin),true);
  f.state.currentMember=member(5,18);
  f.state.package={...plan(),applications:['UNKNOWN']};
  f.state.slots={limit:8,used:8,remaining:3};
  result=(await f.read(cookie)).body;
  assert.deepEqual(result.owner,{state:'UNKNOWN',name:null,activeAdminCount:null});
  assert.equal(result.package.state,'UNKNOWN');
  assert.equal(result.slots.state,'UNKNOWN');
  assert.equal(result.apps.every(app=>app.state==='UNKNOWN'&&app.included===null),true);
  f.state.package=null;
  result=(await f.read(cookie)).body;
  assert.equal(result.package.state,'MISSING');
  assert.equal(result.package.name,null);
});

test('caps membership delegation calls on a large office and avoids guessing its first owner or admin count',async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  f.state.members=Array.from({length:62},(_,index)=>member(index+2));
  f.state.delegated=new Set([2,40]);
  let result=(await f.read(cookie)).body;
  assert.deepEqual(result.owner,{state:'ACTIVE',name:null,activeAdminCount:null});
  assert.equal(f.state.calls.filter(call=>call.path.startsWith('/api/office/admins/')).length,6);
  f.state.calls.length=0;
  f.state.delegated=new Set([60]);
  result=(await f.read(cookie)).body;
  assert.equal(result.owner.state,'UNKNOWN');
  assert.equal(f.state.calls.filter(call=>call.path.startsWith('/api/office/admins/')).length,24);
  f.state.calls.length=0;
  f.state.company=null;
  assert.equal((await f.read(cookie)).status,404);
  assert.deepEqual(f.state.calls.map(call=>call.path),['/api/me','/api/companies/17']);
});
