'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createPortalServer } = require('../server.cjs');

const origin = 'http://127.0.0.1:4180';
const apps = {
  pms: { clientId: 'pms-local', apiUrl: 'http://127.0.0.1:8182', datasetId: '10000000-0000-4000-8000-000000000001' },
  crm: { clientId: 'crm-local', apiUrl: 'http://127.0.0.1:8186', datasetId: '10000000-0000-4000-8000-000000000002',
    connectorSecret: 'local-fixture-connector-key'.repeat(2) }
};
const config = { companyId: 1, crmEnabled: true, projectImport: { companies: [{ companyId: 1, apps }] } };
const list = '/api/project-import/projects?crmClientId=crm-local';
const selected = { projectId: 8, crmClientId: 'crm-local', destination: 'COMPANY' };

async function stack(t, {officeAdmin = false, batch = false} = {}) {
  const officeSecret = 'native-pms-office-signed-read'.repeat(2);
  const state = { companyId: 1, grants: officeAdmin ? ['crm'] : ['pms','crm'], nativeCalls: [], applied: [],
    canImport: true, canRead: true, isAdmin: officeAdmin,
    policy: {active:true,effectiveStatus:'ACTIVE',applications:['CRM','PMS']}, signedReads: [] };
  const project = { companyId: 1, datasetId: apps.pms.datasetId, id: 8, name: 'Konferensi', dateStart: null, dateEnd: '2026-12-11', addOn: 'Tele' };
  const otherProject = { ...project, id: 9 };
  if (batch) otherProject.name='Peluncuran';
  state.otherProject=otherProject;
  const ok = data => Response.json(data);
  const fetchNative = async (url, init) => {
    const { origin: host, pathname } = new URL(url);
    const input = init.body ? JSON.parse(init.body) : {};
    if (host === 'http://127.0.0.1:8181') {
      if (pathname === '/api/auth/login') return ok({data:{accessToken:'human-access',refreshToken:'human-refresh',expiresIn:3600}});
      assert.equal(init.headers.Authorization, 'Bearer human-access');
      if (pathname === '/api/me') return ok({data:{id:12,email:'member@example.test',status:'ACTIVE',actorType:'HUMAN',
        company:{id:state.companyId,status:'ACTIVE',package:state.policy}}});
      if (pathname === '/api/me/applications') return ok({data:state.grants.map(id=>{
        const frontendUrl = 'http://127.0.0.1:' + (id === 'pms' ? 8184 : 8188);
        return {id,clientId:apps[id].clientId,frontendUrl,companyId:state.companyId,redirectUri:frontendUrl+'/api/tagtog/callback'};
      })});
      if (pathname === '/api/sso/authorize') return ok({data:{code:input.clientId+'-'+input.codeChallenge}});
      assert.fail(pathname);
    }
    const app = Object.keys(apps).find(id => host === apps[id].apiUrl);
    assert(app, 'only registered PMS and CRM backends are contacted');
    if (app === 'pms' && pathname === '/api/tagtog/admin/crm-projects/read') {
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.method, 'POST');
      const digest = crypto.createHash('sha256').update(init.body).digest('hex');
      const stamp = init.headers['X-Tagtog-Connector-Time'];
      assert.equal(init.headers['X-Tagtog-Connector-Signature'], crypto.createHmac('sha256',officeSecret)
        .update([stamp,'POST',pathname,digest].join('\n')).digest('hex'));
      assert.deepEqual(input, {companyId:1,datasetId:apps.pms.datasetId,crmDatasetId:apps.crm.datasetId,actorId:12,
        ...(input.projectId !== undefined && {projectId:batch && input.projectId === 9 ? 9 : project.id})});
      state.signedReads.push(input.projectId ?? 'list');
      return ok(input.projectId ? (input.projectId===9 ? otherProject : project) : [project,otherProject,{...project,id:19,addOn:'-'}]);
    }
    if (pathname.endsWith('/exchange')) {
      const challenge = crypto.createHash('sha256').update(input.codeVerifier).digest('base64url');
      assert.equal(input.code, apps[app].clientId+'-'+challenge);
      return ok({token:(app+'-actor-token').repeat(3)});
    }
    assert.equal(init.headers.Authorization,'Bearer '+(app+'-actor-token').repeat(3));
    const prefix = '/api/integrations/tagtog/project-import';
    state.nativeCalls.push(pathname);
    if (app === 'pms' && pathname === prefix + '/projects') return ok([project,otherProject,
      {...project,id:10,addOn:' - '},{...project,id:11,addOn:null},{...project,id:12,addOn:' '},
      {...project,id:13,dateStart:'2026-12-16',dateEnd:'2026-12-10'}]);
    if (app === 'pms' && pathname === prefix + '/projects/8') return state.canRead ? ok(project) : Response.json({}, {status:403});
    assert.equal(app, 'crm');
    const stamp = init.headers['X-Tagtog-Connector-Time'];
    const digest = crypto.createHash('sha256').update(init.body || '').digest('hex');
    assert.equal(init.headers['X-Tagtog-Connector-Signature'], crypto.createHmac('sha256', apps.crm.connectorSecret)
      .update([stamp,init.method,pathname,digest].join('\n')).digest('hex'));
    if (!state.canImport) return Response.json({}, {status:403});
    const owned = {companyId:1,datasetId:apps.crm.datasetId};
    if (pathname === prefix + '/access') return ok({...owned,canImport:true,isAdmin:state.isAdmin});
    if (batch) {
      const p = input.sourceProjectId===8 ? project : otherProject;
      const apply = pathname===prefix+'/apply';
      assert.deepEqual(input, {sourceDatasetId:apps.pms.datasetId,sourceProjectId:p.id,
        name:p.name,dateStart:p.dateStart,dateEnd:p.dateEnd,addOn:p.addOn,destination:'AUTO',
        ...(apply && {expectedState:'c'.repeat(64)})});
      const existing = state.applied.includes(p.id);
      if (apply && !existing) state.applied.push(p.id);
      if (!apply) state.afterReview?.(p);
      return ok({...owned, sourceProjectId:p.id, destination:'AUTO', action:existing?'EXISTING':'CREATE',
        eventId:apply||existing?p.id+80:null,expectedState:'c'.repeat(64)});
    }
    const fields = {sourceDatasetId:apps.pms.datasetId,sourceProjectId:project.id,
      name:project.name,dateStart:project.dateStart,dateEnd:project.dateEnd,addOn:project.addOn,destination:selected.destination};
    const reviewed = { ...owned, sourceProjectId:project.id, destination:selected.destination };
    if (pathname === prefix + '/preview') {
      assert.deepEqual(input, fields);
      return ok({...reviewed,action:state.applied.length?'EXISTING':'CREATE',eventId:state.applied.length?81:null,expectedState:'c'.repeat(64)});
    }
    assert.equal(pathname, prefix + '/apply');
    assert.deepEqual(input, {...fields,expectedState:'c'.repeat(64)});
    if (!state.applied.length) { state.applied.push(input); return ok({...reviewed,action:'CREATE',eventId:81}); }
    return ok({...reviewed,action:'EXISTING',eventId:81});
  };
  const settings=structuredClone(config);
  if (officeAdmin) settings.projectImport.companies[0].apps.pms.connectorSecret=officeSecret;
  state.starts=[];
  const server = createPortalServer({...settings,fetch:fetchNative,
    ensureInstance:async (company,app,apiOnly)=>{state.starts.push([company,app,apiOnly]);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const request = (path, options={}) => new Promise((resolve,reject)=>{
    const req = require('node:http').request('http://127.0.0.1:'+server.address().port+path,
      {method:options.method,headers:{Host:new URL(origin).host,...options.headers}}, async response=>{
        const chunks=[];
        for await (const chunk of response) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:response.headers}));
      });
    req.on('error',reject);
    req.end(options.body);
  });
  const signIn = async () => {
    const response=await request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({email:'member@example.test',password:'password'})});
    assert.equal(response.status,200,await response.clone().text());
    return response.headers.get('set-cookie').split(';')[0];
  };
  const cookie=await signIn();
  const get = (path=list,sessionCookie=cookie) => request(path,{headers:{Cookie:sessionCookie}});
  const token = (await (await get()).json()).csrfToken;
  const post = (name,body,headers={}) => request('/api/project-import/'+name,{method:'POST',
    headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json','X-CSRF-Token':token,...headers},body:JSON.stringify(body)});
  const preview = async () => {
    const response=await post('preview',selected);
    assert.equal(response.status,200,JSON.stringify(await response.clone().json()));
    return response.json();
  };
  return {state,project,get,post,preview,signIn};
}

test('two-product office imports one chosen native record, including when project names match',async t=>{
  const {state,get,preview,post}=await stack(t);
  const frame=await get('/integrasi/crm/proyek-pms?crmClientId=crm-local');
  assert.equal(frame.status,200);
  assert.match(frame.headers.get('content-security-policy'),/frame-ancestors http:\/\/127\.0\.0\.1:8188$/);
  assert.match(await frame.text(), /name="crm-parent-origin" content="http:\/\/127\.0\.0\.1:8188"/);
  const {projects}=await (await get()).json();
  assert.deepEqual(projects.map(row=>row.id),[8,9]);
  assert.equal(projects[0].name,projects[1].name);
  const first=await preview();
  assert.deepEqual(first.project,projects[0]);
  assert.equal(first.eventId,null);
  assert.equal(first.action,'CREATE');
  const applied=await (await post('apply',{previewToken:first.previewToken})).json();
  assert.deepEqual(applied,{companyId:1,projectId:8,destination:'COMPANY',eventId:81,action:'CREATE'});
  assert.equal((await post('apply',{previewToken:first.previewToken})).status,410);
  const repeat=await preview();
  assert.equal(repeat.action,'EXISTING');
  assert.equal((await (await post('apply',{previewToken:repeat.previewToken})).json()).eventId,81);
  assert.equal(state.applied.length,1);
});

test('session, office, destination, source changes and revoked native or package grants stop imports',async t=>{
  const {state,project,get,post,preview,signIn}=await stack(t);
  assert.equal((await get(list+'&crmEventId=2')).status,400);
  assert.equal((await get(list.replace('crm-local','foreign'))).status,403);
  assert.equal((await post('preview',{...selected,name:'from caller'})).status,400);
  assert.equal((await post('preview',selected,{Origin:'https://other.example'})).status,403);
  assert.equal((await post('preview',selected,{'X-CSRF-Token':''})).status,403);
  const first=await preview(), secondCookie=await signIn();
  assert.equal((await post('apply',{previewToken:first.previewToken},{Cookie:secondCookie})).status,403);
  const secondList=await (await get(list,secondCookie)).json();
  assert.equal((await post('apply',{previewToken:first.previewToken},
    {Cookie:secondCookie,'X-CSRF-Token':secondList.csrfToken})).status,410);
  project.name+=' diperbarui';
  assert.equal((await post('apply',{previewToken:first.previewToken})).status,409);
  const rescheduled=await preview();
  project.dateEnd='2026-12-12';
  assert.equal((await post('apply',{previewToken:rescheduled.previewToken})).status,409);
  const retagged=await preview();
  project.addOn='Registrasi';
  assert.equal((await post('apply',{previewToken:retagged.previewToken})).status,409);
  const removed=await preview();
  project.addOn='-';
  assert.equal((await post('apply',{previewToken:removed.previewToken})).status,409);
  assert.equal((await post('preview',selected)).status,409);
  project.addOn='Tele';
  const next=await preview();
  state.canRead=false;
  assert.equal((await post('apply',{previewToken:next.previewToken})).status,403);
  state.canRead=true;
  const revoked=await preview();
  state.grants=['crm'];
  assert.equal((await post('apply',{previewToken:revoked.previewToken})).status,403);
  state.grants=['pms','crm'];
  const lostRole=await preview();
  state.canImport=false;
  assert.equal((await post('apply',{previewToken:lostRole.previewToken})).status,403);
  assert.equal((await get()).status,403);
  state.canImport=true;
  project.datasetId=apps.crm.datasetId;
  assert.equal((await get()).status,502);
  state.companyId=2;
  assert.equal((await get()).status,403);
  assert.deepEqual(state.applied,[]);
});

test('one click uses a single PMS list, rechecks every write, and replay creates no duplicate',async t=>{
  const {state,get,post}=await stack(t,{officeAdmin:true,batch:true});
  const {projects,batchToken,invalidCount}=await (await get()).json();
  assert.deepEqual(projects.map(item=>item.id),[8,9]);
  assert.equal(invalidCount,0);
  assert.equal((await post('sync',{batchToken,projectId:19})).status,409);
  assert.equal((await post('sync',{batchToken,projectId:8,name:'client override'})).status,400);
  assert.equal((await post('sync',{batchToken,projectId:8},{'X-CSRF-Token':'invalid'})).status,403);
  assert.equal((await post('sync',{batchToken,projectId:8},{Origin:'https://other.example'})).status,403);
  for (const projectId of [8,9]) {
    const result = await post('sync',{batchToken,projectId});
    assert.equal(result.status,200,await result.clone().text());
    assert.deepEqual(await result.json(),{companyId:1,projectId,eventId:projectId+80,action:'CREATE',destination:'AUTO'});
    assert.equal((await post('sync',{batchToken,projectId})).status,409);
  }
  assert.deepEqual(state.signedReads,['list','list',8,9]);
  const next = await (await get()).json();
  for(const projectId of [8,9]){
    assert.equal((await post('sync',{batchToken,projectId})).status,410);
    assert.equal((await (await post('sync',{batchToken:next.batchToken,projectId})).json()).action,'EXISTING');
  }
  assert.deepEqual(state.applied,[8,9]);
  assert.equal(state.nativeCalls.filter(path=>path.endsWith('/apply')).length,2);
});

test('a duplicate source name and dates never bind a random copy, but an existing match stays readable',async t=>{
  const {state,get,post}=await stack(t,{officeAdmin:true,batch:true});
  state.otherProject.name='  KONFERENSI ';
  const {batchToken}=await (await get()).json();
  assert.equal((await post('sync',{batchToken,projectId:8})).status,409);
  assert.deepEqual(state.applied,[]);
  state.applied.push(9);
  assert.equal((await (await post('sync',{batchToken,projectId:9})).json()).action,'EXISTING');
  assert.ok(!state.nativeCalls.some(path=>path.endsWith('/apply')));
});

test('automatic sync refuses a stale session, changed tenant, revoked access, or changed project before writing',async t=>{
  for (const [change,status] of [
    [(s,p)=>{p.addOn='-';},409],[(s,p)=>{p.name='Updated';},409],
    [s=>{s.companyId=2;},403],[s=>{s.canImport=false;},403],
    [s=>{s.isAdmin=false;},403],[s=>{s.policy.applications=['CRM'];},403]
  ]) {
    const {state,get,post,signIn}=await stack(t,{officeAdmin:true,batch:true});
    const {batchToken}=await (await get()).json();
    const other=await signIn();
    const {csrfToken}=await (await get(list,other)).json();
    assert.equal((await post('sync',{batchToken,projectId:8},{Cookie:other,'X-CSRF-Token':csrfToken})).status,410);
    state.afterReview=p=>change(state,p);
    assert.equal((await post('sync',{batchToken,projectId:8})).status,status);
    assert.deepEqual(state.applied,[]);
    assert.ok(!state.nativeCalls.some(path=>path.endsWith('/apply')));
  }
});

test('configuration pins each product to its registered private backend and dataset',()=>{
  for (const patch of [{apiUrl:'https://pms.example.test'},{clientId:'other'},{apiUrl:apps.crm.apiUrl},{datasetId:apps.crm.datasetId}]) {
    const broken=structuredClone(config);
    Object.assign(broken.projectImport.companies[0].apps.pms,patch);
    assert.throws(()=>createPortalServer(broken),/Konfigurasi impor/);
  }
});

test('a CRM admin imports same-office add-on projects with only a personal CRM grant',async t=>{
  const {state,get,preview,post}=await stack(t,{officeAdmin:true});
  // stack() already requested one batch to obtain the CSRF token.
  state.starts.length=0;
  const response=await get();
  assert.equal(response.status,200);
  assert.deepEqual(state.starts.filter(([,code])=>code==='pms'),[[1,'pms',true]]);
  assert.deepEqual((await response.json()).projects.map(row=>row.id),[8,9]);
  const plan=await preview();
  assert.equal((await (await post('apply',{previewToken:plan.previewToken})).json()).action,'CREATE');
  assert.deepEqual(state.signedReads,['list','list',8,8]);
  assert.equal(state.applied.length,1);
});

test('losing the office package, personal CRM grant, or native admin before apply prevents even the source read',async t=>{
  const {state,get,preview,post}=await stack(t,{officeAdmin:true});
  const adminPlan=await preview();
  state.isAdmin=false;
  assert.equal((await post('apply',{previewToken:adminPlan.previewToken})).status,403);
  state.isAdmin=true;
  const plan=await preview(), reads=state.signedReads.length;
  state.policy.applications=['CRM'];
  assert.equal((await post('apply',{previewToken:plan.previewToken})).status,403);
  state.policy.applications=['PMS','CRM'];
  state.policy.effectiveStatus='EXPIRED';
  assert.equal((await get()).status,403);
  state.policy.effectiveStatus='ACTIVE';
  state.grants=[];
  assert.equal((await get()).status,403);
  assert.equal(state.signedReads.length,reads);
  assert.equal(state.applied.length,0);
});

test('CRM admin does not see or confirm a signed PMS result from another office or dataset',async t=>{
  const {state,project,get,preview,post}=await stack(t,{officeAdmin:true});
  const plan=await preview();
  project.companyId=2;
  assert.equal((await get()).status,502);
  project.companyId=1;
  project.datasetId='10000000-0000-4000-8000-000000000099';
  assert.equal((await post('apply',{previewToken:plan.previewToken})).status,502);
  assert.equal(state.applied.length,0);
});
