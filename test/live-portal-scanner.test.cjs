'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const crypto=require('node:crypto');
const http=require('node:http');
const path=require('node:path');
const {createPortalServer}=require('../server.cjs');

test('exact primary candidate changes scanner presentation and retains ordinary launchers and callback',async t=>{
  const portal='http://127.0.0.1:4180';
  const ems='http://127.0.0.1:8190';
  const scanner='http://127.0.0.1:8191';
  const state={scope:'SCANNER',ems:true,calls:0};
  const app=(id,port)=>({id,companyId:1,clientId:id+'-local',
    frontendUrl:'http://127.0.0.1:'+port,redirectUri:'http://127.0.0.1:'+port+'/api/tagtog/callback'});
  const mock=async (url,options)=>{
    const target=new URL(url);
    const data=value=>Response.json({data:value});
    if(target.pathname==='/api/auth/login')return data({accessToken:'dummy-central-test',refreshToken:'dummy-central-refresh',expiresIn:1200});
    if(target.pathname==='/api/me')return data({id:7,email:'operator@example.test',fullName:'Operator',status:'ACTIVE',roles:[],
      company:{id:1,name:'KIM',status:'ACTIVE'},platformAdmin:false});
    if(target.pathname==='/api/me/applications')return data([app('pms',8184),app('crm',8188),...(state.ems?[app('ems',8190)]:[])]);
    if(target.pathname==='/api/sso/authorize'){
      const authorization=JSON.parse(options.body);
      assert.equal(authorization.clientId,'ems-local');
      assert.equal(authorization.redirectUri,ems+'/api/tagtog/callback');
      assert.equal(options.headers.Authorization,'Bearer dummy-central-test');
      state.challenge=authorization.codeChallenge;
      state.code=crypto.randomBytes(32).toString('base64url');
      return data({code:state.code});
    }
    if(target.pathname==='/api/tagtog/scanner-access'){
      state.calls++;
      const request=JSON.parse(options.body);
      assert.equal(target.origin,ems);
      assert.equal(options.method,'POST');
      assert.equal(options.headers.Authorization,undefined);
      assert.deepEqual(Object.keys(request).sort(),['code','codeVerifier']);
      assert.equal(request.code,state.code);
      assert.equal(crypto.createHash('sha256').update(request.codeVerifier).digest('base64url'),state.challenge);
      return state.scope ? data({scope:state.scope}) : new Response('',{status:403});
    }
    return data([]);
  };
  const service=createPortalServer({companyId:1,root:path.join(__dirname,'portal-harness'),fetch:mock,emsEnabled:true,
    crmEnabled:true,emsScannerOrigin:scanner});
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  t.after(()=>new Promise(resolve=>service.close(resolve)));
  function send(route,method='GET',options={}){
    return new Promise((resolve,reject)=>{
      const call=http.request('http://127.0.0.1:'+service.address().port+route,
        {method,headers:{Host:'127.0.0.1:4180',...(options.headers||{})}},response=>{
        const parts=[];
        response.on('data',part=>parts.push(part));
        response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(parts).toString()}));
      });
      call.on('error',reject);
      if(options.body)call.end(JSON.stringify(options.body));else call.end();
    });
  }
  const signIn=await send('/api/auth/login','POST',{headers:{Origin:portal,'Content-Type':'application/json'},
    body:{email:'operator@example.test',password:'dummy-test-password'}});
  assert.equal(signIn.status,200);
  const headers={Cookie:signIn.headers['set-cookie'][0].split(';')[0]};
  const view=async()=>JSON.parse((await send('/api/session','GET',{headers})).body);
  const launch=appId=>send('/launch/'+appId,'GET',{headers});
  assert.deepEqual((await view()).apps.map(row=>row.id).sort(),['crm','ems-scanner','pms']);
  assert.equal((await launch('ems-scanner')).headers.location,scanner+'/');
  assert.equal((await launch('ems')).headers.location,scanner+'/');
  const probes=state.calls;
  assert.equal((await launch('pms')).headers.location,'http://127.0.0.1:8184/api/tagtog/start');
  assert.equal((await launch('crm')).headers.location,'http://127.0.0.1:8188/api/tagtog/start');
  assert.equal(state.calls,probes);
  state.scope='WORKSPACE';
  assert.deepEqual((await view()).apps.map(row=>row.id).sort(),['crm','ems','pms']);
  assert.equal((await launch('ems')).headers.location,ems+'/api/tagtog/start');
  assert.equal((await launch('ems-scanner')).status,403);
  state.scope=null;
  assert.equal((await launch('ems')).headers.location,ems+'/api/tagtog/start');
  state.ems=false;
  assert.deepEqual((await view()).apps.map(row=>row.id).sort(),['crm','pms']);
  assert.equal((await launch('ems-scanner')).status,403);
});
