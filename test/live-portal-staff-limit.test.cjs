'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,writeFile,rm}=require('node:fs/promises');
const http=require('node:http');
const path=require('node:path');
const os=require('node:os');
const {createPortalServer}=require('../server.cjs');

test('live slot controls require platform admin and keep both sign-in routes intact',async t=>{
  const portal='http://127.0.0.1:4180';
  const modern='http://127.0.0.1:16884';
  const legacy='http://127.0.0.1:16886';
  const officeIam='http://127.0.0.1:16986';
  const admin='admin@example.test';
  const member='member@example.test';
  const legacyAddress='legacy@example.test';
  const dir=await mkdtemp(path.join(os.tmpdir(),'tagtog-slot-proof-'));
  const roster=path.join(dir,'modern.json');
  await writeFile(roster,JSON.stringify([admin,member]),{mode:0o600});
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const logins=[];
  let limit=4;
  let calls=0;
  const route='/api/admin/companies/1/staff-creation';
  const result=value=>Response.json({data:value});
  const mock=async (url,options)=>{
    const target=new URL(url);
    if (target.pathname==='/api/auth/login') {
      const {email}=JSON.parse(options.body);
      logins.push([target.origin,email]);
      return result({accessToken:email,refreshToken:'synthetic-refresh',expiresIn:1200});
    }
    if(target.pathname==='/api/me'){
      const email=options.headers.Authorization.slice(7);
      const platform=email===admin;
      return result({id:platform?1:email===member?2:3,email,fullName:'Synthetic',status:'ACTIVE',
        company:platform?null:{id:1,name:'Test Office',status:'ACTIVE'},
        platformAdmin:platform,officeAdmin:!platform,roles:platform?['SUPER_ADMIN']:[]});
    }
    if(target.pathname==='/api/companies/1/staff-creation') {
      assert.equal(target.origin,officeIam);
      assert.equal(options.headers.Authorization,'Bearer '+admin);
      calls++;
      if(options.method==='PUT') {
        const proposed=JSON.parse(options.body).limit;
        if(proposed!==null && proposed<2) return Response.json({error:{code:'OFFICE_STAFF_LIMIT_REACHED'}},{status:409});
        limit=proposed;
      }
      return result({limit,used:2,remaining:limit===null?null:limit-2});
    }
    return result([]);
  };
  const server=createPortalServer({portalOrigin:portal,iamBaseUrl:modern,legacyIamBaseUrl:legacy,
    modernIamAccountsFile:roster,officeIamBaseUrl:officeIam,officeStaffCreationSettings:true,
    companyId:1,pmsEnabled:false,fetch:mock});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  const send=(endpoint,method='GET',headers={},body)=>new Promise((resolve,reject)=>{
    const req=http.request(origin+endpoint,{method,headers:{Host:'127.0.0.1:4180',...headers,
      ...(body===undefined?{}:{'Content-Type':'application/json',Origin:portal})}},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,json:()=>JSON.parse(Buffer.concat(chunks))}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(body===undefined?undefined:JSON.stringify(body));
  });
  async function signIn(email) {
    const reply=await send('/api/auth/login','POST',{}, {email,password:'synthetic-password'});
    assert.equal(reply.status,200);
    const cookie=reply.headers['set-cookie'][0].split(';')[0];
    const response=await send('/api/session','GET',{Cookie:cookie});
    assert.equal(response.status,200);
    const state=await response.json();
    return {state,headers:{Cookie:cookie,'X-CSRF-Token':state.csrfToken}};
  }
  const platform=await signIn(admin);
  assert.equal(platform.state.officeStaffCreationSettings,true);
  assert.equal(platform.state.officeOwnerOnCreate,false);
  const allowed=await send(route,'GET',platform.headers);
  assert.equal(allowed.status,200);
  assert.deepEqual(await allowed.json(),{limit:4,used:2,remaining:2});
  assert.equal((await send(route,'PUT',platform.headers,{limit:1})).status,409);
  const changed=await send(route,'PUT',platform.headers,{limit:5});
  assert.deepEqual(await changed.json(),{limit:5,used:2,remaining:3});
  assert.equal((await send(route,'PUT',platform.headers,{limit:5,role:'SUPER_ADMIN'})).status,400);
  assert.equal((await send(route,'PUT',{Cookie:platform.headers.Cookie},{limit:5})).status,403);
  const staff=await signIn(member);
  assert.equal(staff.state.officeStaffCreationSettings,false);
  assert.equal(staff.state.officeStaffCreateEnabled,false);
  assert.equal((await send(route,'GET',staff.headers)).status,403);
  const original=await signIn(legacyAddress);
  assert.equal(original.state.officeStaffCreationSettings,false);
  assert.equal((await send(route,'GET',original.headers)).status,403);
  assert.equal(calls,3);
  assert.deepEqual(logins,[[modern,admin],[modern,member],[legacy,legacyAddress]]);
});
