'use strict';

const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const os=require('node:os');
const path=require('node:path');
const {mkdtemp,writeFile,rm}=require('node:fs/promises');
const {test}=require('node:test');
const {createPortalServer}=require('../server.cjs');

test('office admin sets an eligible staff password and only the staff session is revoked',async t=>{
  const portal='http://127.0.0.1:4180';
  const modern='http://127.0.0.1:16884';
  const officeIam='http://127.0.0.1:16986';
  const admin='office-admin@example.test';
  const staff='registered-staff@example.test';
  const rosterStaff='roster-staff@example.test';
  const key='2'.repeat(64);
  const oldPassword='mock-original-password';
  const newPassword='mock-updated-password';
  const company={id:42,name:'Uji Kantor',status:'ACTIVE',code:'TEST_OFFICE'};
  const account=(id,email,withAdmin=false,status='ACTIVE')=>({id,email,status,company,officeAdmin:withAdmin,roles:[]});
  const people=[
    account(1,admin,true),account(2,staff),account(3,'peer@example.test',true),
    account(4,'external-auth@example.test'),account(5,'inactive@example.test',false,'INACTIVE'),
    account(6,rosterStaff),
  ];
  const directory={company,applications:['EMS'],users:people};
  const passwords=new Map(people.map(person=>[person.email,oldPassword]));
  const dir=await mkdtemp(path.join(os.tmpdir(),'tagtog-office-password-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=name=>path.join(dir,name);
  await writeFile(file('roster'),JSON.stringify([admin,rosterStaff]),{mode:0o600});
  await writeFile(file('pms-roster'),JSON.stringify([admin]),{mode:0o600});
  await writeFile(file('key'),key,{mode:0o600});
  const calls=[];
  let writeStatus=204;

  async function mock(url,options){
    const dest=new URL(url);
    const body=options.body?JSON.parse(options.body):{};
    const token=options.headers.Authorization?.slice(7);
    const result=data=>Response.json({data});
    if(dest.pathname==='/api/internal/login-routing/lookup'){
      assert.equal(dest.origin,modern);
      assert.equal(token,key);
      assert.equal(options.method,'POST');
      const target=people.find(person=>person.email===body.email);
      return result({exists:!!target,registered:body.email===staff,...(body.email===staff?{subject:target.id}:{})});
    }
    if(dest.pathname==='/api/auth/login'){
      assert.equal(dest.origin,modern);
      if(passwords.get(body.email)!==body.password) return new Response(null,{status:401});
      return result({accessToken:body.email,refreshToken:'refresh:'+body.email,expiresIn:1200});
    }
    if(dest.pathname==='/api/me') return result(people.find(person=>person.email===token));
    if(dest.pathname==='/api/office/staff'){
      assert.equal(dest.origin,officeIam);
      return result(directory);
    }
    const match=/^\/api\/office\/staff\/(\d+)\/password$/.exec(dest.pathname);
    if(match){
      assert.equal(dest.origin,officeIam);
      assert.equal(options.method,'PUT');
      assert.equal(token,admin);
      assert.deepEqual(Object.keys(body),['newPassword']);
      const id=Number(match[1]);
      calls.push(id);
      if(writeStatus!==204) return result({unexpected:true});
      passwords.set(people.find(person=>person.id===id).email,body.newPassword);
      return new Response(null,{status:204});
    }
    return result([]);
  }

  const server=createPortalServer({portalOrigin:portal,iamBaseUrl:modern,officeIamBaseUrl:officeIam,
    legacyIamBaseUrl:'http://127.0.0.1:16886',modernIamAccountsFile:file('roster'),
    accountActivationRosterFile:file('pms-roster'),officeLoginLookupKeyFile:file('key'),
    officeOwnerOnCreate:true,officeStaffPasswordEnabled:true,companyId:42,pmsEnabled:false,fetch:mock});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));

  const base='http://127.0.0.1:'+server.address().port;
  const send=(endpoint,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const request=http.request(base+endpoint,{method,headers:{Host:'127.0.0.1:4180',
      ...(body===undefined?{}:{'Content-Type':'application/json',Origin:portal}),...headers}},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>{
        const text=Buffer.concat(chunks).toString();
        resolve({status:res.statusCode,headers:res.headers,text,json:()=>JSON.parse(text)});
      });
      res.on('error',reject);
    });
    request.on('error',reject);
    request.end(body===undefined?undefined:JSON.stringify(body));
  });
  const login=(email,options={})=>send('/api/auth/login',{method:'POST',body:{email,password:oldPassword,...options}});
  async function session(email,options){
    const signed=await login(email,options);
    assert.equal(signed.status,200);
    const Cookie=signed.headers['set-cookie'][0].split(';')[0];
    const view=(await send('/api/session',{headers:{Cookie}})).json();
    return {view,headers:{Cookie,'X-CSRF-Token':view.csrfToken}};
  }
  const acting=await session(admin);
  const actingPms=await session(admin,{workspace:'pms'});
  const member=await session(staff,{office:42});
  const rosterMember=await session(rosterStaff);
  assert.equal(acting.view.officeStaffPasswordEnabled,true);
  assert.equal(actingPms.view.officeStaffPasswordEnabled,false);
  assert.equal(member.view.officeStaffPasswordEnabled,false);
  const reset=(id,headers=acting.headers,body={newPassword})=>send('/api/office/staff/'+id+'/password',{method:'PUT',headers,body});
  assert.equal((await reset(2,{})).status,401);
  assert.equal((await reset(2,member.headers)).status,403);
  assert.equal((await reset(2,actingPms.headers)).status,403);
  assert.equal((await reset(2,{Cookie:acting.headers.Cookie})).status,403);
  assert.equal((await reset(2,{...acting.headers,Origin:'http://foreign.example.test'})).status,403);
  assert.equal((await reset(1)).status,403);
  assert.equal((await reset(3)).status,404);
  assert.equal((await reset(4)).status,409);
  assert.equal((await reset(5)).status,404);
  assert.equal((await reset(99)).status,404);
  assert.equal((await reset(2,acting.headers,{newPassword:'short'})).status,400);
  assert.equal((await reset(2,acting.headers,{newPassword:'a'.repeat(73)})).status,400);
  assert.equal((await reset(2,acting.headers,{newPassword,companyId:99})).status,400);
  assert.deepEqual(calls,[]);

  writeStatus=200;
  assert.equal((await reset(6)).status,502);
  assert.equal((await send('/api/session',{headers:rosterMember.headers})).status,200);
  writeStatus=204;
  const changed=await reset(2);
  assert.equal(changed.status,200);
  assert.deepEqual(changed.json(),{passwordChanged:true});
  assert.ok(!changed.text.includes(newPassword));
  assert.equal((await send('/api/session',{headers:member.headers})).status,401);
  assert.equal((await login(staff,{office:42})).status,401);
  assert.equal((await login(staff,{office:42,password:newPassword})).status,200);
  assert.equal((await reset(6)).status,200);
  assert.equal((await send('/api/session',{headers:rosterMember.headers})).status,401);
  assert.equal((await send('/api/session',{headers:acting.headers})).status,200);
  assert.deepEqual(calls,[6,2,6]);
});