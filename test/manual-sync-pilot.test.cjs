'use strict';

const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const http=require('node:http');
const {test}=require('node:test');
const {createDataSync, normalizeInput, SyncError}=require('../company-sync.cjs');
const {manualSyncPilot,assignedEventSync}=require('../manual-sync-pilot.cjs');
const {createPortalServer}=require('../server.cjs');

const companyId=1,actorId=47,projectId=101,emsEventId=501,crmEventId=601,registrationId=701;
const email='sync-pilot-local01@fixture.example.test';
const now=Date.parse('2026-12-08T10:00:00Z');
const ids=['pms','ems','crm'];
const human={id:actorId,status:'ACTIVE',actorType:'HUMAN',platformAdmin:false,company:{id:companyId,status:'ACTIVE'}};
const selected={projectId,ems:{targetEventId:emsEventId},crm:{targetEventId:crmEventId},contactLinks:[]};
const event={id:emsEventId,name:'Synthetic sync test',startAt:'2026-12-08T10:00:00Z',
  endAt:'2026-12-08T11:00:00Z',timezone:'Asia/Jakarta',status:'DRAFT',archived:false};

function configuration(fixture=false){
  const ports=fixture?[19844,19848,19842]:[16882,18061,18057];
  const appCatalog=ids.map(id=>{
    const frontendUrl='https://'+id+'.fixture.test';
    return Object.freeze({id,companyId,clientId:id+'-clone',baseUrl:frontendUrl,launchOnly:id!=='pms',
      frontendUrl,callbackUri:frontendUrl+'/api/tagtog/callback'});
  });
  return {portalOrigin:fixture?'http://127.0.0.1:19820':'https://portal.tagtog.id',
    applicationCatalog:Object.freeze(appCatalog),manualSyncPilot:{enabled:true,companyId,actorId,projectId,emsEventId,crmEventId,
      registrationId,registrationEmail:email,expiresAt:'2026-12-08T11:00:00Z',applications:Object.fromEntries(ids.map((id,index)=>[id,{
        clientId:id+'-clone',apiUrl:'http://127.0.0.1:'+ports[index],datasetId:'00000000-0000-4000-8000-00000000000'+(index+1),
        secret:(id+'-sso-').repeat(9),...(id==='pms'?{}:{connectorSecret:(id+'-connector-').repeat(5)})
      }]))}};
}

test('pilot pins private clone origins without changing any public launcher registration',()=>{
  const config=configuration(),before=JSON.stringify(config.applicationCatalog);
  const pilot=manualSyncPilot(config,()=>now);
  assert.deepEqual(pilot.catalog.map(row=>row.baseUrl),['http://127.0.0.1:16882','http://127.0.0.1:18061','http://127.0.0.1:18057']);
  assert(pilot.catalog.every(row=>row.frontendUrl===config.applicationCatalog.find(app=>app.id===row.id).frontendUrl));
  assert(pilot.catalog.every(row=>row.launchOnly===false));
  assert.equal(JSON.stringify(config.applicationCatalog),before);
  assert.equal(manualSyncPilot({}),null);
  for(const change of [
    config=>{config.dataSync={};},config=>{config.backgroundSync={};},
    config=>{config.manualSyncPilot.companyId=2;},config=>{config.manualSyncPilot.actorId='47';},
    config=>{config.manualSyncPilot.applications.ems.apiUrl='https://ems.kimcommunication.com';},
    config=>{config.manualSyncPilot.applications.crm.apiUrl='http://127.0.0.1:18057/private';},
    config=>{config.manualSyncPilot.applications.crm.apiUrl='http://localhost:18057';},
    config=>{config.manualSyncPilot.applications.crm.clientId='different-office';},
    config=>{config.manualSyncPilot.applications.crm.datasetId=config.manualSyncPilot.applications.ems.datasetId;},
    config=>{config.manualSyncPilot.applications.crm.connectorSecret=config.manualSyncPilot.applications.ems.connectorSecret;},
    config=>{config.manualSyncPilot.expiresAt='2026-12-08T15:00:00Z';},
    config=>{config.manualSyncPilot.registrationEmail='genuine@business.local';}
  ]){
    const bad=configuration();change(bad);
    assert.throws(()=>manualSyncPilot(bad,()=>now),/Invalid manual synchronization pilot configuration/);
  }
});

test('assigned mode keeps clone-only endpoints and rejects QA-only, mixed or unknown configuration',()=>{
  const base=configuration(true),applications=base.manualSyncPilot.applications;
  delete base.manualSyncPilot;
  const config={...base,assignedEventSync:{enabled:true,companyId,applications}};
  assert.equal(assignedEventSync(config).settings.companies[0].apps.ems.apiUrl,'http://127.0.0.1:19848');
  for(const change of [
    c=>{c.assignedEventSync.expiresAt='2026-12-09T12:00:00Z';},
    c=>{c.assignedEventSync.actorId=actorId;},
    c=>{c.assignedEventSync.allowedCrmEventIds=[];},
    c=>{c.assignedEventSync.allowedCrmEventIds=[1,1];},
    c=>{c.assignedEventSync.allowedCrmEventIds=[0,'26'];},
    c=>{c.manualSyncPilot=configuration(true).manualSyncPilot;},
    c=>{c.dataSync={};},c=>{c.backgroundSync={};},
    c=>{c.assignedEventSync.applications.ems.apiUrl='https://ems.fixture.test';},
    c=>{c.assignedEventSync.applications.crm.connectorSecret=c.assignedEventSync.applications.ems.connectorSecret;}
  ]){
    const candidate=structuredClone(config);change(candidate);
    assert.throws(()=>assignedEventSync(candidate));
  }
});

test('a second synthetic actor stays pinned to the same office and exact fixture',()=>{
  const config=configuration(true);
  config.manualSyncPilot.testerActorId=48;
  const pilot=manualSyncPilot(config,()=>now);
  const tester={...human,id:48};
  assert.equal(pilot.isActor(tester,true),true);
  assert.equal(pilot.isTester(tester),true);
  assert.equal(pilot.isTester(human),false);
  assert.equal(pilot.isActor(tester,false),false);
  assert.equal(pilot.isActor({...tester,company:{id:2,status:'ACTIVE'}},true),false);
  assert.throws(()=>pilot.permitProject(projectId+1),SyncError);
  config.manualSyncPilot.testerActorId=actorId;
  assert.throws(()=>manualSyncPilot(config,()=>now),/Invalid manual synchronization pilot configuration/);
});

test('direct requests are permitted for the exact live human, route, project and destinations only',()=>{
  let current=now;
  const pilot=manualSyncPilot(configuration(true),()=>current);
  assert.equal(pilot.isActor(human,true),true);
  assert.equal(pilot.isActor({...human,actorType:undefined},true),true);
  assert.equal(pilot.isActor({...human,actorType:undefined},false),false);
  assert.equal(pilot.isActor(human,false),false);
  for(const user of [{...human,id:actorId+1},{...human,actorType:'SERVICE'},{...human,actorType:'UNKNOWN'},
    {...human,status:'INACTIVE'},{...human,platformAdmin:true},{...human,company:{id:2,status:'ACTIVE'}},
    {...human,company:{id:companyId,status:'INACTIVE'}}])assert.equal(pilot.isActor(user,true),false);
  current+=60*60*1000;
  assert.equal(pilot.isActor(human,true),false);
  for(const route of ['/auto','/auto/check','/background','/background/check','/customers','/classification/preview','/classification/apply']){
    for(const method of ['GET','POST'])assert.throws(()=>pilot.permitRoute(method,route),error=>error.status===404);
  }
  for(const [method,route] of [['GET','/options'],['POST','/preview'],['POST','/apply'],['GET','/crm-context'],['GET','/jobs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']])pilot.permitRoute(method,route);
  pilot.validateSelection(normalizeInput(selected));
  for(const input of [{...selected,projectId:102},{...selected,ems:{targetEventId:502}},
    {...selected,ems:{targetEventId:emsEventId,clientAccountId:68}},
    {...selected,crm:{targetEventId:602}},{...selected,crm:{destination:'PARTICIPANT'}},
    {...selected,crm:{targetEventId:crmEventId,clientCompanyId:6}},
    {...selected,contactLinks:[{sourcePersonKey:'participant:2',contactId:14}]},
    {...selected,schedule:{startAt:'2026-12-08T10:00:00Z',endAt:'2026-12-08T11:00:00Z',timezone:'Asia/Jakarta'}},
    {...selected,crmEntry:{clientId:'crm-clone',eventId:null}},{...selected,crmEntry:{clientId:'foreign-crm',eventId:crmEventId}}]){
    assert.throws(()=>pilot.validateSelection(normalizeInput(input)),error=>error.status===403);
  }
});

function syntheticBridge(assigned=false,fixtureIds={}){
  const {projectId=101,emsEventId=501,crmEventId=601}=fixtureIds;
  const pilot=manualSyncPilot(configuration(true),()=>now),apps=pilot.settings.companies[0].apps;
  const state={attendance:'ABSENT',checkedInAt:null,registrations:[{registrationId,fullName:'Synthetic Pilot',email,
    status:'CONFIRMED',registeredAt:'2026-12-08T10:00:00.123456Z'}],emsEvent:{...event,id:emsEventId},crmEvents:[{id:crmEventId,name:'Synthetic CRM',syncDestination:'participant'},
    {id:crmEventId+1,name:'Unrelated CRM',syncDestination:'COMPANY'}],emsLink:null,crmLink:null,crmRows:new Map(),requests:[],
    access:{scope:'WORKSPACE',canSyncCrm:true},attendanceIncluded:true,project:{id:projectId,name:'Synthetic PMS',sourceHash:'b'.repeat(64),links:null}};
  const owned=(app,body)=>({companyId,datasetId:apps[app].datasetId,...body});
  const response=value=>Response.json(value);
  const assertActor=async session=>{
    if(!pilot.isActor(session.user,session.passwordAuthenticated))throw new SyncError(403,'Pilot actor required.');
    return companyId;
  };
  const bridge=createDataSync({
    settings:pilot.settings,catalog:pilot.catalog,pilot:assigned?null:pilot,crmEventOnly:assigned,
    allowedCrmEventIds:fixtureIds.allowedCrmEventIds,selfServiceSetup:fixtureIds.selfServiceSetup,setupCrmEventIds:fixtureIds.setupCrmEventIds,iamOrigin:'http://127.0.0.1:19821',
    assertAccess:async session=>{
      if(fixtureIds.scopedOnly&&!state.actorHasPms)throw new SyncError(403,'No PMS access.');
      return assertActor(session);
    },
    assertSetupAccess:fixtureIds.scopedOnly?assertActor:undefined,
    iam:async()=>({code:'test-auth-code'}),
    fetch:async(url,{method='GET',headers,body}={})=>{
      const {origin,pathname}=new URL(url),app=ids.find(id=>origin===apps[id].apiUrl),input=body?JSON.parse(body):null;
      state.requests.push({app,method,pathname,input});
      if(pathname==='/api/sso/token')return response({accessToken:'ems-test-access-token'.repeat(2)});
      if(pathname.endsWith('/exchange'))return response({token:app+'-test-access-token'.repeat(2)});
      assert(app,'native origin is restricted');
      if(app!=='pms'&&pathname.startsWith('/api/integrations/')&&!pathname.endsWith('/context')){
        const timestamp=headers['X-Tagtog-Connector-Time'];
        const digest=crypto.createHash('sha256').update(body||'').digest('hex');
        const signature=crypto.createHmac('sha256',apps[app].connectorSecret).update(`${timestamp}\n${method}\n${pathname}\n${digest}`).digest('hex');
        assert.equal(headers['X-Tagtog-Connector-Signature'],signature);
      }
      if(app==='pms'&&pathname==='/api/integrations/tagtog/projects')return response([state.project,...(state.extraProjects||[])].map(p=>owned('pms',p)));
      if(pathname===`/api/integrations/tagtog/projects/${projectId}`)return response(owned(app,state.project));
      if(app==='ems' && pathname===`/api/integrations/tagtog/projects/${projectId+1}/link`)return Response.json({message:'Not assigned'},{status:403});
      if(pathname.endsWith('/link'))return response(app==='ems'?state.emsLink:state.crmLink);
      if(fixtureIds.scopedOnly&&app==='ems'&&pathname.startsWith('/api/integrations/tagtog/crm-events/')&&
        (!pathname.includes(`/${crmEventId}/`)||state.delegateRevoked)){
        return Response.json({message:'Izin QA tidak tersedia'},{status:403});
      }
      if(assigned&&app==='ems'&&pathname===`/api/integrations/tagtog/crm-events/${apps.crm.datasetId}/${crmEventId}/setup-sources`){
        if(fixtureIds.scopedOnly){
          const scoped={emsEventId,name:state.emsEvent.name,projectId,projectName:state.project.name,
            startAt:state.emsEvent.startAt,endAt:state.emsEvent.endAt,timezone:state.emsEvent.timezone};
          return response(owned('ems',{crmEventId,setupOnly:true,allowedPicSubject:String(actorId),sources:[scoped],
            ...state.scopedSourcesOverride}));
        }
        if(!state.access.canSyncCrm&&!state.sourceOwner)return Response.json({message:'Izin sumber tidak ada'},{status:403});
        return response(owned('ems',{crmEventId,sources:[{emsEventId,name:state.emsEvent.name,projectId:state.setup?.projectId??null,
          startAt:state.emsEvent.startAt,endAt:state.emsEvent.endAt,timezone:state.emsEvent.timezone,
          version:state.setup?.version??0}]}));
      }
      if(assigned && app==='ems' && pathname===`/api/integrations/tagtog/crm-events/${apps.crm.datasetId}/${crmEventId}/setup`){
        if(method==='POST'){
          assert(fixtureIds.scopedOnly||state.access.canSyncCrm||state.sourceOwner);
          assert.equal(input.expectedVersion,state.setup?.version??0);
          assert.equal(input.projectId,projectId);assert.equal(input.emsEventId,emsEventId);
          assert.equal(input.project.timezone,state.emsEvent.timezone);
          const subjects=input.picSubjects.map(Number);
          if(fixtureIds.scopedOnly){
            assert.deepEqual(subjects.filter(subject=>subject!==actorId),[]);
            assert.equal(input.project.name,state.project.name);
          }
          const version=state.setup?.picSubjects.join(',')===subjects.join(',')?input.expectedVersion:input.expectedVersion+1;
          state.setup={projectId,emsEventId,version,picSubjects:subjects};
          state.emsLink??=owned('ems',{eventId:emsEventId,version:1,clientAccountId:null,managed:false,sourceHash:input.sourceHash});
        }
        if(!fixtureIds.scopedOnly&&!state.access.canSyncCrm&&!state.sourceOwner&&state.setup&&!state.setup.picSubjects.includes(actorId))
          return Response.json({message:'Izin PIC dicabut'},{status:403});
        return response(owned('ems',{crmEventId,setup:state.setup??null,
          ...(fixtureIds.scopedOnly?{setupOnly:!state.stripSetupOnly}:{})}));
      }
      if(assigned&&app==='crm'&&pathname.endsWith(`/events/${crmEventId}/sync-pics`))
        return response(owned('crm',{eventId:crmEventId,pics:[{userId:12,name:'Joseph QA',iamSubject:String(actorId)},
          ...(fixtureIds.scopedOnly?[{userId:13,name:'Other QA PIC',iamSubject:String(actorId+1)}]:[])]}));
      if(pathname.endsWith('/links')){
        assert.equal(app,'pms');
        state.project.links={...input,version:1};
        return response(owned(app,state.project));
      }
      if(pathname===`/api/integrations/tagtog/projects/${projectId}/events/${emsEventId}/access`){
        if(state.setup && (state.access.canSyncCrm||state.sourceOwner||state.setup.picSubjects.includes(actorId)))
          return response(owned('ems',{scope:'EVENT',sourceProjectId:projectId,eventId:emsEventId,canSyncCrm:true,crmEventId,crmDatasetId:apps.crm.datasetId}));
        if(!state.eventGrant)return Response.json({message:'Event permission required'},{status:403});
        return response({data:owned('ems',state.eventGrant)});
      }
      if(pathname==='/api/my-access')return response(state.access);
      if(app==='ems'&&pathname===`/api/events/${emsEventId}`)return response(state.emsEvent);
      if(pathname==='/api/events'){
        const {timezone,...eventSummary}=state.emsEvent;
        return response(app==='ems'?[eventSummary,{id:emsEventId+1,name:'Unrelated EMS'}]:state.crmEvents);
      }
      if(pathname.endsWith(`/events/${emsEventId}/snapshot`))return response(owned(app,{event:state.emsEvent,
        attendanceIncluded:state.attendanceIncluded,registrations:state.registrations.map(row=>({...row,
          attendance:{status:state.attendance,checkedInAt:state.checkedInAt}}))}));
      if(pathname.endsWith('/ensure')){
        assert.equal(input.targetEventId,emsEventId);
        assert.equal(input.clientAccountId,null);
        state.emsLink??=owned(app,{eventId:emsEventId,version:1,clientAccountId:null,managed:false,sourceHash:input.sourceHash});
        return response({...state.emsLink,created:false,updated:false});
      }
      if(pathname.endsWith('/preview')||pathname.endsWith('/apply')){
        assert.equal(input.targetEventId,crmEventId);assert.equal(input.registrations.length,1);
        assert.deepEqual(input.contactLinks,[]);assert.equal(input.registrations[0].email,email);
        const previous=state.crmRows.get(registrationId),incoming=input.registrations[0];
        const result=owned(app,{eventId:crmEventId,destination:'PARTICIPANT',crmClientCompanyId:null,
          counts:{created:previous?0:1,updated:previous&&previous.attendance.status!==incoming.attendance.status?1:0,
            noOp:previous?.attendance.status===incoming.attendance.status}});
        if(pathname.endsWith('/preview'))return response({...result,canApply:true,conflicts:[],candidates:[]});
        state.crmRows.set(registrationId,incoming);
        state.crmLink=owned(app,{eventId:crmEventId,destination:'PARTICIPANT',crmClientCompanyId:null,sourceHash:input.sourceHash,version:1});
        return response(result);
      }
      if(pathname.endsWith(`/events/${crmEventId}/context`))return response(owned(app,{eventId:crmEventId,linked:!!state.crmLink,
        ...(assigned?{canSync:true,canBindSource:false}:{}),
        ...(state.crmLink?{pmsProjectId:projectId,emsEventId,pmsDatasetId:apps.pms.datasetId,emsDatasetId:apps.ems.datasetId}:{}),
        ...state.contextOverride}));
      if(fixtureIds.scopedOnly&&pathname.endsWith(`/events/${crmEventId+1}/context`))
        return response(owned('crm',{eventId:crmEventId+1,linked:false,canSync:true,canBindSource:true}));
      assert.fail('Unexpected synthetic route '+pathname);
    }
  });
  return {pilot,bridge,state,session:{user:human,passwordAuthenticated:true}};
}

test('CRM admin saves an EMS source and selected PIC without importing, then revokes a pending preview',async()=>{
  const projectId=102,emsEventId=502,crmEventId=602;
  const {bridge,state,session}=syntheticBridge(true,{projectId,emsEventId,crmEventId,selfServiceSetup:true,setupCrmEventIds:[crmEventId]});
  state.contextOverride={canBindSource:true};
  state.access.canSyncCrm=false;state.sourceOwner=true;
  state.emsEvent.timezone='Asia/Jakarta';
  const setupInput={projectId,emsEventId,crmEventId,crmClientId:'crm-clone',expectedVersion:0,picUserIds:[12]};
  const options=await bridge.crmSetup(session,'crm-clone',crmEventId);
  assert.equal(options.canSetup,true);assert.equal(options.settings,null);
  assert.deepEqual(options.pics,[{userId:12,name:'Joseph QA'}]);
  assert(options.sources.some(s=>s.eventId===emsEventId&&s.projectId===projectId));
  await assert.rejects(bridge.saveCrmSetup(session,{...setupInput,picUserIds:[13]}),e=>e.status===403);
  assert.equal(state.setup,undefined);
  assert.deepEqual((await bridge.saveCrmSetup(session,setupInput)).settings,{projectId,emsEventId,picUserIds:[12],version:1});
  assert.equal((await bridge.saveCrmSetup(session,{...setupInput,expectedVersion:1})).settings.version,1);
  assert.equal(state.crmRows.size,0);
  assert(!state.requests.some(r=>r.pathname.endsWith('/apply')||r.pathname.endsWith('/snapshot')));
  await assert.rejects(bridge.saveCrmSetup(session,setupInput),e=>e.status===409);
  state.sourceOwner=false;state.contextOverride={canBindSource:false};
  assert.equal((await bridge.crmSetup(session,'crm-clone',crmEventId)).canSetup,false);
  assert.equal((await bridge.crmSources(session,'crm-clone',crmEventId)).linked,true);
  await assert.rejects(bridge.saveCrmSetup(session,{...setupInput,expectedVersion:1,picUserIds:[]}),e=>e.status===403);
  const syncInput={projectId,ems:{targetEventId:emsEventId},crm:{targetEventId:crmEventId},contactLinks:[],crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  let preview=await bridge.preview(session,syncInput);
  assert.equal(preview.ems.participants[0].name,'Synthetic Pilot');
  const first=await bridge.apply(session,preview.previewToken);await bridge.waitForIdle();
  assert.equal((await bridge.job(session,first.id)).status,'SUCCEEDED');
  assert.equal(state.crmRows.size,1);
  preview=await bridge.preview(session,syncInput);
  state.contextOverride={canBindSource:true};state.sourceOwner=true;
  assert.equal((await bridge.saveCrmSetup(session,{...setupInput,expectedVersion:1,picUserIds:[]})).settings.version,2);
  state.contextOverride={canBindSource:false};state.sourceOwner=false;
  state.requests.length=0;
  const refused=await bridge.apply(session,preview.previewToken);await bridge.waitForIdle();
  assert.equal((await bridge.job(session,refused.id)).errorCode,403);
  assert.equal(state.crmRows.size,1);
  assert(!state.requests.some(r=>r.pathname.endsWith('/apply')||r.pathname.endsWith('/ensure')));
  await assert.rejects(bridge.crmSources(session,'crm-clone',crmEventId),e=>e.status===403);
});

test('reused PMS number cannot resume an old EMS-only link, including confirmation in an open tab',async t=>{
  const {bridge,state,session}=syntheticBridge(true,{selfServiceSetup:true,setupCrmEventIds:[crmEventId]});
  t.after(()=>bridge.close());
  state.contextOverride={canBindSource:true};
  const setup={projectId,emsEventId,crmEventId,crmClientId:'crm-clone',expectedVersion:0,picUserIds:[12]};
  const input={...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  await bridge.saveCrmSetup(session,setup);
  assert.equal((await bridge.crmSetup(session,'crm-clone',crmEventId)).sources.length,1);
  const preview=await bridge.preview(session,input);
  state.project.name='Unrelated project after migration';
  state.requests.length=0;
  assert.deepEqual((await bridge.crmSetup(session,'crm-clone',crmEventId)).sources,[]);
  const conflict=e=>e.status===409&&/Tautan lama/.test(e.message)&&/belum diimpor/.test(e.message);
  await assert.rejects(bridge.saveCrmSetup(session,{...setup,expectedVersion:1}),conflict);
  await assert.rejects(bridge.crmSources(session,'crm-clone',crmEventId),conflict);
  await assert.rejects(bridge.preview(session,input),conflict);
  const pending=await bridge.apply(session,preview.previewToken);
  await bridge.waitForIdle();
  assert.equal((await bridge.job(session,pending.id)).status,'CONFLICT');
  assert(!state.requests.some(r=>/\/(snapshot|ensure|apply)$/.test(r.pathname)));
  assert.equal(state.crmRows.size,0);
  state.project.name='Synthetic PMS';
  assert.equal((await bridge.crmSources(session,'crm-clone',crmEventId)).sources.length,1);
});

test('assigned PIC can choose a permitted PMS/EMS pair on an unlinked CRM event, preview and repeat without duplicates',async()=>{
  const projectId=102,emsEventId=502,crmEventId=602;
  const {bridge,state,session,pilot}=syntheticBridge(true,{projectId,emsEventId,crmEventId});
  const app=pilot.settings.companies[0].apps.ems;
  const source={projectId,projectName:state.project.name,eventId:emsEventId,name:event.name,clientAccountId:null,crmClientCompanyId:null};
  const input={projectId,ems:{targetEventId:emsEventId},crm:{targetEventId:crmEventId},contactLinks:[],crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  const sourceHash=crypto.createHash('sha256').update(JSON.stringify({clientAccountId:null,name:state.project.name,projectId,
    schedule:{endAt:new Date(event.endAt).toISOString(),startAt:new Date(event.startAt).toISOString(),timezone:event.timezone}})).digest('hex');
  state.emsLink={companyId,datasetId:app.datasetId,eventId:emsEventId,version:1,clientAccountId:null,managed:false,sourceHash};
  state.access.canSyncCrm=false;
  state.extraProjects=[{...state.project,id:projectId+1,name:'Invisible source'}];
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  state.eventGrant={scope:'EVENT',sourceProjectId:projectId,eventId:emsEventId,canSyncCrm:true};
  const list=await bridge.crmSources(session,'crm-clone',crmEventId);
  assert.deepEqual(list,{companyId,eventId:crmEventId,eventName:'Synthetic CRM',linked:false,sources:[source]});
  assert(!state.requests.some(r=>r.pathname.endsWith('/snapshot')||r.pathname.endsWith('/ensure')||r.pathname.endsWith('/apply')));
  for(let i=0;i<2;i++){
    const preview=await bridge.preview(session,input);
    assert.equal(preview.ems.participants[0].name,'Synthetic Pilot');
    const job=await bridge.apply(session,preview.previewToken);
    await bridge.waitForIdle();
    assert.equal((await bridge.job(session,job.id)).status,'SUCCEEDED');
    const linked=await bridge.crmSources(session,'crm-clone',crmEventId);
    assert.equal(linked.linked,true);
    assert.deepEqual(linked.sources,[source]);
  }
  assert.equal(state.crmRows.size,1);
  await assert.rejects(bridge.preview(session,selected),e=>e.status===403);
  await assert.rejects(bridge.preview(session,{...input,ems:{targetEventId:emsEventId+1}}),e=>e.status===409);
  for(const remove of ['crm','ems']){
    const preview=await bridge.preview(session,input);
    if(remove==='crm')state.contextOverride={canSync:false};else state.eventGrant=null;
    state.requests.length=0;
    const job=await bridge.apply(session,preview.previewToken);
    await bridge.waitForIdle();
    assert.equal((await bridge.job(session,job.id)).errorCode,403);
    assert(!state.requests.some(r=>r.pathname.endsWith('/ensure')||r.pathname.endsWith('/apply')||r.pathname.endsWith('/snapshot')));
    state.contextOverride={};
  }
});

test('delegated CRM admin can configure only one source and assigned PIC, without visiting PMS or reading participants',async()=>{
  const {bridge,state,session,pilot}=syntheticBridge(true,{selfServiceSetup:true,scopedOnly:true});
  state.contextOverride={canBindSource:true};
  const input={crmClientId:'crm-clone',crmEventId,projectId,emsEventId,picUserIds:[12],expectedVersion:0};
  const request={...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  assert.equal((await bridge.crmContext(session,'crm-clone',crmEventId,true)).setupOnly,true);
  const choices=await bridge.crmSetup(session,'crm-clone',crmEventId);
  assert.equal(choices.setupOnly,true);
  assert.deepEqual(choices.sources,[{projectId,projectName:state.project.name,eventId:emsEventId,name:state.emsEvent.name}]);
  assert.deepEqual(choices.pics,[{userId:12,name:'Joseph QA'}]);
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  for(const attempt of [
    ()=>bridge.crmContext(session,'crm-clone',crmEventId+1,true),
    ()=>bridge.saveCrmSetup(session,{...input,projectId:projectId+1}),
    ()=>bridge.saveCrmSetup(session,{...input,emsEventId:emsEventId+1}),
    ()=>bridge.saveCrmSetup(session,{...input,picUserIds:[13]}),
    ()=>bridge.preview(session,request)
  ])await assert.rejects(attempt(),error=>error.status===403);
  assert.equal(state.setup,undefined);
  assert.deepEqual((await bridge.saveCrmSetup(session,input)).settings.picUserIds,[12]);
  const app=pilot.settings.companies[0].apps;
  state.crmLink={companyId,datasetId:app.crm.datasetId,eventId:crmEventId};
  assert.equal((await bridge.crmContext(session,'crm-clone',crmEventId,true)).projectId,projectId);
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  assert.equal((await bridge.crmSetup(session,'crm-clone',crmEventId)).sources.length,1);
  state.actorHasPms=true;
  await assert.rejects(bridge.preview(session,request),error=>error.status===403&&/hanya dapat mengatur sumber/.test(error.message));
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  assert.equal(state.crmRows.size,0);
  assert.equal(state.requests.filter(({method,pathname})=>method==='POST'&&pathname.endsWith('/setup')).length,1);
  assert(!state.requests.some(({app,pathname})=>app==='pms'||app==='ems'&&!pathname.startsWith('/api/integrations/tagtog/crm-events/')));
});

test('a revoked, ambiguous or changed delegation cannot fall back to general setup access',async()=>{
  const {bridge,state,session}=syntheticBridge(true,{selfServiceSetup:true,scopedOnly:true});
  state.contextOverride={canBindSource:true};
  const input={crmClientId:'crm-clone',crmEventId,projectId,emsEventId,picUserIds:[12],expectedVersion:0};
  state.scopedSourcesOverride={sources:[{emsEventId,projectId,name:'Test',projectName:'Test',startAt:event.startAt,endAt:event.endAt,timezone:event.timezone},
    {emsEventId:emsEventId+1,projectId:projectId+1,name:'Outside',projectName:'Outside',startAt:event.startAt,endAt:event.endAt,timezone:event.timezone}]};
  await assert.rejects(bridge.crmSetup(session,'crm-clone',crmEventId),error=>error.status===502);
  await assert.rejects(bridge.saveCrmSetup(session,input),error=>error.status===502);
  state.scopedSourcesOverride={setupOnly:false};
  assert.equal((await bridge.crmSetup(session,'crm-clone',crmEventId)).canSetup,false);
  await assert.rejects(bridge.saveCrmSetup(session,input),error=>error.status===403);
  state.scopedSourcesOverride=undefined;
  state.stripSetupOnly=true;
  await assert.rejects(bridge.crmSetup(session,'crm-clone',crmEventId),error=>error.status===403);
  await assert.rejects(bridge.saveCrmSetup(session,input),error=>error.status===403);
  state.delegateRevoked=true;
  assert.equal((await bridge.crmSetup(session,'crm-clone',crmEventId)).canSetup,false);
  await assert.rejects(bridge.saveCrmSetup(session,input),error=>error.status===403);
  await assert.rejects(bridge.crmContext(session,'crm-clone',crmEventId,true),error=>error.status===403);
  assert(!state.requests.some(({app,method,pathname})=>app==='pms'||method==='POST'&&pathname.endsWith('/setup')));
});

test('only a CRM administrator with native EMS permission can initiate a new PMS-to-EMS binding',async()=>{
  const {bridge,state,session}=syntheticBridge(true);
  const input={...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  await assert.rejects(bridge.preview(session,input),e=>e.status===403);
  state.contextOverride={canBindSource:true};
  state.access.canSyncCrm=false;
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources,[]);
  await assert.rejects(bridge.preview(session,input),e=>e.status===403);
  state.access.canSyncCrm=true;
  assert.deepEqual((await bridge.crmSources(session,'crm-clone',crmEventId)).sources.map(e=>e.eventId),[emsEventId,emsEventId+1]);
  assert.equal((await bridge.preview(session,input)).ems.participants.length,1);
  state.contextOverride={canSync:false,canBindSource:true};
  await assert.rejects(bridge.crmSources(session,'crm-clone',crmEventId),e=>e.status===403);
  await assert.rejects(bridge.preview(session,input),e=>e.status===403);
});

test('a restricted CRM-event rollout rejects every other event before source discovery or preview',async()=>{
  const {bridge,state,session}=syntheticBridge(true,{allowedCrmEventIds:[crmEventId+1]});
  for(const operation of [
    ()=>bridge.crmContext(session,'crm-clone',crmEventId,true),
    ()=>bridge.crmSources(session,'crm-clone',crmEventId),
    ()=>bridge.preview(session,{...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}})
  ])await assert.rejects(operation(),e=>e.status===403);
  assert.deepEqual(state.requests,[]);
});

test('manual pilot synchronizes one synthetic draft and one existing CRM participant event, then updates the same attendance row',async()=>{
  const {bridge,state,session}=syntheticBridge();
  assert.deepEqual((await bridge.projects(session)).map(project=>project.id),[projectId]);
  const options=await bridge.choices(session,projectId);
  assert.equal(options.manualPilot,true);
  assert.deepEqual(options.emsEvents.map(event=>event.id),[emsEventId]);
  assert.deepEqual(options.crmEvents.map(event=>event.id),[crmEventId]);
  const launch=await bridge.crmContext(session,'crm-clone',crmEventId);
  assert.equal(launch.projectId,null);
  for(const status of ['ABSENT','PRESENT','PRESENT']){
    state.attendance=status;
    state.checkedInAt=status==='PRESENT'?'2026-12-08T10:31:10Z':null;
    const preview=await bridge.preview(session,selected);
    assert.equal(preview.crm.destination,'PARTICIPANT');
    assert.equal(preview.ems.registrationCount,1);
    const queued=await bridge.apply(session,preview.previewToken);
    await bridge.waitForIdle();
    const job=await bridge.job(session,queued.id);
    assert.equal(job.status,'SUCCEEDED',job.message);
    assert.equal(job.result.ems.created,false);
    assert.equal(job.result.crm.eventId,crmEventId);
  }
  assert.deepEqual((await bridge.jobs(session)).map(job=>job.result.crm.counts),[
    {created:0,updated:0,noOp:true},{created:0,updated:1,noOp:false},{created:1,updated:0,noOp:false}]);
  assert.equal(state.crmRows.size,1);
  assert.equal(state.crmRows.get(registrationId).attendance.status,'PRESENT');
  assert.equal(state.crmRows.get(registrationId).registeredAt,'2026-12-08T10:00:00.123456Z');
  assert.equal((await bridge.crmContext(session,'crm-clone',crmEventId)).projectId,projectId);
  assert(!state.requests.some(request=>/background|\/auto|\/email/.test(request.pathname)));
  await assert.rejects(bridge.auto(session,projectId,true),error=>error.status===404);
  await assert.rejects(bridge.backgroundRun(session,{},()=>true),error=>error.status===404);
});

test('a linked event can grant sync to a human without workspace-wide EMS sync permission',async()=>{
  const {bridge,state,session}=syntheticBridge();
  await bridge.apply(session,(await bridge.preview(session,selected)).previewToken);
  await bridge.waitForIdle();
  assert.equal((await bridge.jobs(session))[0].status,'SUCCEEDED');
  state.access.canSyncCrm=false;
  const grant={scope:'EVENT',sourceProjectId:projectId,eventId:emsEventId,canSyncCrm:true};
  for(const invalid of [null,{...grant,canSyncCrm:false},{...grant,eventId:502},{...grant,sourceProjectId:102},
      {...grant,companyId:2},{...grant,datasetId:'00000000-0000-4000-8000-000000000099'}]){
    state.eventGrant=invalid;
    state.requests.length=0;
    await assert.rejects(bridge.preview(session,selected),error=>[403,502].includes(error.status));
    assert(!state.requests.some(r=>r.method==='POST'&&r.pathname.includes('/integrations/')));
  }
  state.eventGrant=grant;
  assert.equal((await bridge.choices(session,projectId)).emsCanSyncCrm,true);
  state.attendance='PRESENT';
  state.checkedInAt='2026-12-08T11:32:00Z';
  assert.equal((await bridge.preview(session,selected)).ems.participants,undefined);
  const fromEvent={...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}};
  const current=await bridge.preview(session,fromEvent);
  assert.deepEqual(current.ems.participants,[{name:'Synthetic Pilot',status:'CONFIRMED',attendance:'PRESENT'}]);
  await assert.rejects(bridge.preview(session,{...fromEvent,crmEntry:{...fromEvent.crmEntry,eventId:crmEventId+1}}),error=>error.status===403);
  await assert.rejects(bridge.preview(session,{...fromEvent,crmEntry:{...fromEvent.crmEntry,clientId:'another-office'}}),error=>error.status===403);
  const queued=await bridge.apply(session,current.previewToken);
  await bridge.waitForIdle();
  assert.equal((await bridge.job(session,queued.id)).status,'SUCCEEDED');
  assert.equal(state.crmRows.get(registrationId).attendance.status,'PRESENT');
  assert.equal(state.crmRows.size,1);
});

test('different rows, roles, linked targets and native context fail before the next side effect',async()=>{
  for(const [mutate,status] of [
    [state=>{state.registrations.push({registrationId:702,email:'someone@unrelated.test'});},409],
    [state=>{state.registrations[0].email='different@unrelated.test';},409],
    [state=>{state.emsEvent={...event,status:'PUBLISHED'};},409],
    [state=>{state.emsEvent={...event,archived:true};},409],
    [state=>{state.attendanceIncluded=false;},409],
    [state=>{state.access={scope:'WORKSPACE',canSyncCrm:false};},403],
    [state=>{state.emsLink={companyId,datasetId:'00000000-0000-4000-8000-000000000002',eventId:502,managed:false,clientAccountId:null};},409]
  ]){
    const {bridge,state,session}=syntheticBridge();mutate(state);
    await assert.rejects(bridge.preview(session,selected),error=>error.status===status);
    assert(!state.requests.some(request=>request.pathname.endsWith('/ensure')||request.pathname.endsWith('/apply')));
    assert(!state.requests.some(request=>request.app==='crm'&&request.pathname.endsWith('/preview')));
  }
  const {bridge,state,session}=syntheticBridge();
  await assert.rejects(bridge.preview({...session,user:{...human,id:48}},selected),error=>error.status===403);
  await assert.rejects(bridge.choices(session,102),error=>error.status===403);
  await assert.rejects(bridge.crmContext(session,'crm-clone',602),error=>error.status===403);
  assert.deepEqual(state.requests,[]);
  const preview=await bridge.preview(session,selected);
  assert.equal(preview.canApply,true);
  state.registrations[0].email='changed@unrelated.test';
  const running=await bridge.apply(session,preview.previewToken);
  await bridge.waitForIdle();
  assert.equal((await bridge.job(session,running.id)).status,'CONFLICT');
  assert(!state.requests.some(request=>request.pathname.endsWith('/ensure')||request.pathname.endsWith('/apply')));
});

for(const assigned of [false,true])test(assigned
  ?'assigned-event Portal permits only native CRM-event manual routes and requires a real human session'
  :'actual Portal HTTP keeps launcher paths intact and protects pilot writes with matching human, Origin and CSRF',async t=>{
  const config=configuration(true),origin=config.portalOrigin;
  config.manualSyncPilot.expiresAt=new Date(Date.now()+3600000).toISOString();
  const [pms,ems,crm]=config.applicationCatalog;
  const pilotEmail='operator@fixture.example.test',outsiderEmail='outsider@fixture.example.test';
  const nativeCalls=[];
  let nativeCanSync=true,delegatedOnly=false,delegatedSetup=null;
  const scopedConfig={enabled:true,companyId,applications:config.manualSyncPilot.applications,
    allowedCrmEventIds:[crmEventId],selfServiceSetup:true,setupCrmEventIds:[crmEventId]};
  const server=createPortalServer({companyId,portalOrigin:origin,...(assigned?{assignedEventSync:scopedConfig}:{manualSyncPilot:config.manualSyncPilot}),
    ssoClientId:pms.clientId,pmsFrontendUrl:pms.frontendUrl,pmsCallbackUri:pms.callbackUri,
    crmEnabled:true,crmSsoClientId:crm.clientId,crmFrontendUrl:crm.frontendUrl,crmBaseUrl:crm.frontendUrl,crmCallbackUri:crm.callbackUri,
    emsEnabled:true,emsSsoClientId:ems.clientId,emsFrontendUrl:ems.frontendUrl,emsBaseUrl:ems.frontendUrl,emsCallbackUri:ems.callbackUri,
    cloneLaunchOnly:true,fetch:async(url,{headers,body,method}={})=>{
      const {origin:upstream,pathname:route}=new URL(url);
      const data=value=>Response.json({data:value});
      if(route==='/api/auth/login')return data({accessToken:JSON.parse(body).email===pilotEmail?'local-actor-token':'local-outsider-token',refreshToken:'local-refresh-token',expiresIn:300});
      if(route==='/api/me'){
        const actor=headers.Authorization==='Bearer local-actor-token';
        return data({...human,actorType:undefined,fullName:'Pilot Operator',email:actor?pilotEmail:outsiderEmail,id:actor?actorId:actorId+1});
      }
      if(route==='/api/me/applications')return data(config.applicationCatalog.filter(app=>!delegatedOnly||app.id!=='pms')
        .map(app=>({id:app.id,clientId:app.clientId,companyId,frontendUrl:app.frontendUrl,redirectUri:app.callbackUri})));
      if(route==='/api/me/systems'||route==='/api/me/permissions')return data([]);
      if(route==='/api/sso/authorize')return data({code:'local-authorize-code'});
      if(route==='/api/auth/tagtog/exchange'){
        assert(!delegatedOnly,'delegated setup must not exchange a PMS token');
        return data({token:'pms-test-native-token'.repeat(2)});
      }
      if(delegatedOnly&&route==='/api/sso/token')return data({accessToken:'ems-test-native-token'.repeat(2)});
      if(delegatedOnly&&upstream==='http://127.0.0.1:19848'){
        assert.ok(headers['X-Tagtog-Connector-Signature'],'EMS setup requires a connector signature');
        const datasetId=config.manualSyncPilot.applications.ems.datasetId;
        const base='/api/integrations/tagtog/crm-events/'+config.manualSyncPilot.applications.crm.datasetId+'/'+crmEventId+'/setup';
        if(route===base+'-sources')return data({companyId,datasetId,crmEventId,setupOnly:true,allowedPicSubject:String(actorId),
          sources:[{emsEventId,projectId,name:event.name,projectName:'Scoped PMS project',startAt:event.startAt,endAt:event.endAt,timezone:event.timezone}]});
        assert.equal(route,base,'delegated setup must not read any other EMS endpoint');
        if(method==='POST'){
          const input=JSON.parse(body);
          assert.deepEqual(input.picSubjects,[String(actorId)]);
          assert.equal(input.project.name,'Scoped PMS project');
          assert.equal(input.project.timezone,event.timezone);
          delegatedSetup={projectId,emsEventId,version:1,picSubjects:[actorId]};
        }
        return data({companyId,datasetId,crmEventId,setupOnly:true,setup:delegatedSetup});
      }
      if(upstream==='http://127.0.0.1:19842'){
        if(route==='/api/tagtog/exchange')return data({token:'crm-test-native-token'.repeat(2)});
        if(route===`/api/integrations/tagtog/events/${crmEventId}/context`)return data({
          eventId:crmEventId,linked:false,companyId,datasetId:config.manualSyncPilot.applications.crm.datasetId,...(assigned?{canSync:nativeCanSync,canBindSource:delegatedOnly}:{})
        });
        if(route==='/api/events')return data([{id:crmEventId,name:'Synthetic CRM',syncDestination:'PARTICIPANT'}]);
        if(delegatedOnly&&route.endsWith('/sync-pics'))return data({companyId,datasetId:config.manualSyncPilot.applications.crm.datasetId,
          eventId:crmEventId,pics:[{userId:12,name:'Joseph QA',iamSubject:String(actorId)}]});
        if(delegatedOnly&&route===`/api/integrations/tagtog/projects/${projectId}/link`)return data(null);
      }
      if(route.startsWith('/api/integrations/')){
        nativeCalls.push({upstream,route,method});
        assert.equal(upstream,'http://127.0.0.1:19844');
        assert.equal(route,`/api/integrations/tagtog/projects/${projectId}`);
        return data({id:projectId,name:'Pinned project',companyId,datasetId:config.manualSyncPilot.applications.pms.datasetId,sourceHash:'c'.repeat(64)});
      }
      assert.fail('Unexpected route '+route);
    }});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  function request(path,{method='GET',headers={},body}={}){
    return new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port:server.address().port,path,method,
        headers:{Host:new URL(origin).host,...headers}},res=>{
        const chunks=[];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
      });
      req.on('error',reject);req.end(body);
    });
  }
  async function login(email){
    const signin=await request('/api/auth/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email,password:'local-test-password'})});
    assert.equal(signin.status,200,signin.body);
    const Cookie=signin.headers['set-cookie'][0].split(';')[0];
    const session=await request('/api/session',{headers:{Cookie}});
    assert.equal(session.status,200);
    const view=JSON.parse(session.body);
    return {view,headers:{Cookie,Origin:origin,'Content-Type':'application/json','X-CSRF-Token':view.csrfToken}};
  }
  assert.equal((await request('/api/data-sync/projects')).status,401);
  const actor=await login(pilotEmail),other=await login(outsiderEmail);
  if(assigned){
    assert.equal(actor.view.dataSync.available,false);
    assert.equal((await request('/integrations',{headers:actor.headers})).headers.location,'/');
    for(const route of ['/projects','/options?projectId=101','/jobs','/auto','/background','/customers?search=a'])
      assert.equal((await request('/api/data-sync'+route,{headers:actor.headers})).status,404);
    for(const route of ['/auto/check','/background','/classification/apply'])
      assert.equal((await request('/api/data-sync'+route,{method:'POST',headers:actor.headers,body:'{}'})).status,404);
    const entry='/integrations/crm-event?crmClientId=crm-clone&crmEventId='+crmEventId;
    assert.equal((await request(entry)).status,401);
    assert.equal((await request(entry,{headers:actor.headers})).status,200);
    assert.equal((await request(entry.replace(/601$/,'602'),{headers:actor.headers})).status,403);
    const setup='/api/data-sync/crm-setup';
    const setupQuery=setup+'?crmClientId=crm-clone&crmEventId='+crmEventId;
    const setupBody=JSON.stringify({crmClientId:'crm-clone',crmEventId,projectId,emsEventId,expectedVersion:0,picUserIds:[]});
    assert.equal((await request(setupQuery)).status,401);
    assert.equal(JSON.parse((await request(setupQuery,{headers:actor.headers})).body).canSetup,false);
    assert.equal((await request(setup,{method:'POST',headers:actor.headers,body:setupBody})).status,403);
    assert.equal((await request(setup,{method:'POST',headers:{...actor.headers,'X-CSRF-Token':''},body:setupBody})).status,403);
    assert.equal((await request(setup,{method:'POST',headers:{...actor.headers,Origin:'https://other.invalid'},body:setupBody})).status,403);
    nativeCanSync=false;
    assert.equal((await request(entry,{headers:other.headers})).status,403);
    assert.equal((await request('/api/data-sync/preview',{method:'POST',headers:actor.headers,body:JSON.stringify(selected)})).status,403);
    assert.equal((await request('/api/data-sync/preview',{method:'POST',headers:{...actor.headers,Origin:'https://other.invalid'},body:'{}'})).status,403);
    delegatedOnly=true;
    nativeCanSync=true;
    const delegatedPage=await request(entry,{headers:actor.headers});
    assert.equal(delegatedPage.status,200,delegatedPage.body);
    assert.match(delegatedPage.headers['content-security-policy'],/frame-ancestors https:\/\/crm\.fixture\.test$/);
    const delegatedView=await request(setupQuery,{headers:actor.headers});
    assert.equal(delegatedView.status,200,delegatedView.body);
    const value=JSON.parse(delegatedView.body);
    assert.equal(value.setupOnly,true);
    assert.deepEqual(value.sources.map(s=>[s.projectId,s.eventId]),[[projectId,emsEventId]]);
    const roster=await request(setupQuery.replace('/crm-setup','/crm-sources'),{headers:actor.headers});
    assert.equal(roster.status,200,roster.body);
    assert.deepEqual(JSON.parse(roster.body).sources,[]);
    const preview=JSON.stringify({...selected,crmEntry:{clientId:'crm-clone',eventId:crmEventId}});
    assert.equal((await request('/api/data-sync/preview',{method:'POST',headers:actor.headers,body:preview})).status,403);
    const grant=JSON.stringify({...JSON.parse(setupBody),picUserIds:[12]});
    assert.equal((await request(setup,{method:'POST',headers:{...actor.headers,Origin:'https://other.invalid'},body:grant})).status,403);
    assert.equal((await request(setup,{method:'POST',headers:{...actor.headers,'X-CSRF-Token':''},body:grant})).status,403);
    assert.equal(delegatedSetup,null);
    const saved=await request(setup,{method:'POST',headers:actor.headers,body:grant});
    assert.equal(saved.status,200,saved.body);
    assert.deepEqual(JSON.parse(saved.body).settings.picUserIds,[12]);
    assert(!nativeCalls.some(call=>call.upstream==='http://127.0.0.1:19844'),'scoped setup never calls the PMS connector');
    return;
  }
  assert.equal(actor.view.dataSync.available,true);
  assert.equal(other.view.dataSync.available,false);
  assert.deepEqual(actor.view.apps,other.view.apps);
  assert.equal((await request('/integrations',{headers:other.headers})).headers.location,'/');
  const regular=await request('/integrations',{headers:actor.headers});
  assert.equal(regular.status,200);
  assert.equal(regular.headers['x-frame-options'],'DENY');
  const embedded='/integrations/crm-event?crmClientId=crm-clone&crmEventId='+crmEventId;
  const anonymous=await request(embedded);
  assert.equal(anonymous.status,401);
  assert.match(anonymous.body,/Masuk kembali ke TAGTOG/);
  assert.match(anonymous.body,/tab Portal TAGTOG/);
  assert.doesNotMatch(anonymous.body,/<a\s/i);
  assert.equal(anonymous.headers['cache-control'],'no-store');
  const page=await request(embedded,{headers:actor.headers});
  assert.equal(page.status,200,page.body);
  assert.equal(page.headers['x-frame-options'],undefined);
  assert.match(page.headers['content-security-policy'],/frame-ancestors https:\/\/crm\.fixture\.test$/);
  assert.match(page.body,/name="crm-parent-origin" content="https:\/\/crm\.fixture\.test"/);
  assert.doesNotMatch(page.body,/\{\{CRM_PARENT_ORIGIN\}\}/);
  assert.equal((await request(embedded,{headers:other.headers})).status,403);
  assert.equal((await request(embedded.replace(/601$/,'602'),{headers:actor.headers})).status,403);
  const unknown=await request(embedded.replace('crm-clone','another-office'),{headers:actor.headers});
  assert.equal(unknown.status,403);
  assert.equal(unknown.headers['x-frame-options'],'DENY');
  assert.equal((await request('/crm-event-sync.html',{headers:actor.headers})).status,404);
  assert.equal((await request('/integrations?crmClientId=crm-clone',{headers:actor.headers})).headers.location,'/integrations?crmClientId=crm-clone&crmEventId=601');
  assert.equal((await request('/integrations?crmClientId=crm-clone&crmEventId=602',{headers:actor.headers})).status,403);
  assert.equal((await request('/api/data-sync/projects',{headers:other.headers})).status,403);
  assert.equal((await request('/api/data-sync/options?projectId=102',{headers:actor.headers})).status,403);
  assert.equal((await request('/api/data-sync/crm-context?crmClientId=crm-clone&crmEventId=602',{headers:actor.headers})).status,403);
  for(const route of ['/auto','/auto/check','/background','/background/check','/classification/apply']){
    assert.equal((await request('/api/data-sync'+route,{method:'POST',headers:actor.headers,body:'{}'})).status,404);
  }
  for(const headers of [{...actor.headers,Origin:'https://foreign.fixture.test'},{...actor.headers,'X-CSRF-Token':''}]){
    assert.equal((await request('/api/data-sync/preview',{method:'POST',headers,body:JSON.stringify(selected)})).status,403);
  }
  assert.equal((await request('/api/data-sync/preview',{method:'POST',headers:actor.headers,body:JSON.stringify({...selected,projectId:102})})).status,403);
  assert.deepEqual(nativeCalls,[]);
  const response=await request('/api/data-sync/projects',{headers:actor.headers});
  assert.equal(response.status,200,response.body);
  assert.deepEqual(JSON.parse(response.body).map(project=>project.id),[projectId]);
  assert.equal(nativeCalls.length,1);
  assert.doesNotMatch(response.body,/secret|token|127\.0\.0\.1/);
});
