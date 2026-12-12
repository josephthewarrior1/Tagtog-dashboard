'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDataSync, OWNER } = require('../company-sync.cjs');

function fixture(access, link = null, service = false) {
  const apps = Object.fromEntries(['pms', 'ems', 'crm'].map((id, index) => {
    const frontendUrl = 'http://127.0.0.1:' + (9200 + index);
    return [id, {clientId:id, apiUrl:'http://127.0.0.1:' + (9100 + index), frontendUrl,
      callbackUri:frontendUrl+'/callback', secret:id.repeat(16), connectorSecret:(id+'-').repeat(12),
      datasetId:'00000000-0000-4000-8000-00000000000'+(index+1)}];
  }));
  const catalog = Object.entries(apps).map(([id, a]) => ({id,companyId:1,baseUrl:a.apiUrl,...a}));
  const wrap = (id, data) => ({companyId:1, datasetId:apps[id].datasetId, ...data});
  const session = {user:{id:2}};
  const reads = [];
  const bridge = createDataSync({
    settings:{owner:OWNER,companies:[{companyId:1,apps}]}, catalog, iamOrigin:'http://127.0.0.1:9000',
    assertAccess:async()=>1, iam:async()=>({code:'example-sso-code'}), isServiceSession:()=>service,
    fetch:async(url, opts)=>{
      const {pathname, origin}=new URL(url);
      const app=Object.keys(apps).find(id=>apps[id].apiUrl===origin);
      if (pathname==='/api/sso/token') return Response.json({accessToken:'ems-test'.repeat(5)});
      if (pathname.endsWith('/exchange')) return Response.json({token:'test-token'.repeat(4)});
      reads.push(app+':'+pathname);
      if (app==='pms' && pathname.endsWith('/projects/1')) return Response.json(wrap(app,{id:1,name:'Expo',sourceHash:'a'.repeat(64),links:null}));
      if (pathname.endsWith('/projects/1/link')) return Response.json(app==='ems' && link ? wrap(app,link) : null);
      if (app==='ems' && pathname==='/api/my-access') return Response.json(access);
      if (app==='ems' && pathname==='/api/events/4') return Response.json({
        id:4,startAt:'2026-11-26T01:00:00Z',endAt:'2026-11-26T03:00:00Z',timezone:'Asia/Jakarta'
      });
      if (app==='ems' && pathname.endsWith('/events/4/snapshot')) return Response.json(wrap(app,{
        event:{id:4,startAt:'2026-11-26T01:00:00Z',endAt:'2026-11-26T03:00:00Z',timezone:'Asia/Jakarta'},registrations:[],attendanceIncluded:true
      }));
      if (app==='crm' && pathname.endsWith('/projects/preview')) return Response.json(wrap(app,{canApply:true,destination:'PARTICIPANT'}));
      throw Error('Unexpected fixture route '+pathname);
    }
  });
  return {session,bridge,reads};
}
const workspace = {scope:'WORKSPACE',canSyncCrm:true};
const selected = {projectId:1,ems:{targetEventId:4},crm:{destination:'PARTICIPANT'}};

test('manual workspace sync previews an explicitly selected existing event with its native schedule', async () => {
  const f=fixture(workspace);
  const preview=await f.bridge.preview(f.session,selected);
  assert.equal(preview.ems.eventId,4);
  assert.equal(preview.ems.action,'LINK_EXISTING');
  assert.equal(preview.ems.managed,false);
  assert.equal(preview.ems.schedule.timezone,'Asia/Jakarta');
});

test('workspace staff need explicit sync permission and cannot select a rental account or create a draft', async () => {
  for (const [access, ems, link, service, status] of [
    [{scope:'WORKSPACE'},{targetEventId:4},null,false,403],
    [{scope:'WORKSPACE',canSyncCrm:false},{targetEventId:4},null,false,403],
    [workspace,{},null,false,400],
    [workspace,{targetEventId:4,clientAccountId:2},null,false,403],
    [workspace,{}, {eventId:4,managed:false,clientAccountId:2},false,403],
    [workspace,{}, {eventId:4,managed:true,clientAccountId:null},false,403],
    [workspace,{targetEventId:4},null,true,403],
  ]) {
    const f=fixture(access,link,service);
    await assert.rejects(()=>f.bridge.preview(f.session,{...selected,ems}),e=>e.status===status);
    assert(!f.reads.some(route=>route.endsWith('/snapshot')));
  }
});

test('a workspace link can be reused and a rental admin cannot claim it', async () => {
  const sourceHash=require('node:crypto').createHash('sha256').update(JSON.stringify({
    clientAccountId:null,name:'Expo',projectId:1,schedule:{endAt:'2026-11-26T03:00:00.000Z',startAt:'2026-11-26T01:00:00.000Z',timezone:'Asia/Jakarta'}
  })).digest('hex');
  const link={eventId:4,managed:false,clientAccountId:null,sourceHash};
  const f=fixture(workspace,link);
  assert.equal((await f.bridge.preview(f.session,{...selected,ems:{}})).ems.action,'SYNC');
  const rental=fixture({scope:'CLIENT',account:{id:2,writable:true,memberRole:'CLIENT_ADMIN'}},link);
  await assert.rejects(()=>rental.bridge.preview(rental.session,selected),e=>e.status===403);
});
