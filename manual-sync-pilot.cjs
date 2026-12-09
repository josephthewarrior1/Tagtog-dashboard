'use strict';

const {OWNER, SyncError}=require('./company-sync.cjs');

const cloneBackends=Object.freeze({pms:'http://127.0.0.1:16882',ems:'http://127.0.0.1:18061',crm:'http://127.0.0.1:18057'});
const fixtureBackends=Object.freeze({pms:'http://127.0.0.1:19844',ems:'http://127.0.0.1:19848',crm:'http://127.0.0.1:19842'});
const apps=Object.keys(cloneBackends);
const minKeyLength=32;
const maxPilotDurationMs=4*60*60*1000;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const key=value=>typeof value==='string'&&value.length>=minKeyLength&&value.length<=1024&&value.trim()===value;
const participantDestination=value=>typeof value==='string'&&value.toUpperCase()==='PARTICIPANT';
const apiRoutes=new Set(['GET /projects','GET /options','GET /crm-context','GET /crm-sources','POST /preview','POST /apply','GET /jobs']);

function configured(condition){
  if(!condition)throw new Error('Invalid manual synchronization pilot configuration.');
}

function inScope(condition,status=403){
  if(!condition)throw new SyncError(status,'Pilihan berada di luar uji sinkron manual.');
}

function cloneRegistrations(config,companyId,applications){
  const backends=config.portalOrigin==='https://portal.tagtog.id'&&companyId===1
    ?cloneBackends:config.portalOrigin==='http://127.0.0.1:19820'?fixtureBackends:null;
  configured(backends&&positive(companyId));
  configured(record(applications)&&Object.keys(applications).length===apps.length);
  const catalog=[],registrations={},datasets=new Set(),keys=new Set();
  for(const app of apps){
    const launcher=config.applicationCatalog.find(row=>row.id===app&&row.companyId===companyId);
    const registration=applications[app];
    configured(launcher&&record(registration)&&registration.clientId===launcher.clientId&&
      registration.apiUrl===backends[app]&&uuid(registration.datasetId)&&key(registration.secret));
    const datasetId=registration.datasetId.toLowerCase();
    configured(!datasets.has(datasetId)&&!keys.has(registration.secret));
    datasets.add(datasetId);
    keys.add(registration.secret);
    if(app!=='pms'){
      configured(key(registration.connectorSecret)&&!keys.has(registration.connectorSecret));
      keys.add(registration.connectorSecret);
    }else configured(registration.connectorSecret===undefined);
    catalog.push(Object.freeze({...launcher,baseUrl:backends[app],launchOnly:false}));
    registrations[app]=Object.freeze({clientId:launcher.clientId,frontendUrl:launcher.frontendUrl,
      callbackUri:launcher.callbackUri,apiUrl:backends[app],datasetId,secret:registration.secret,
      ...(app==='pms'?{}:{connectorSecret:registration.connectorSecret})});
  }

  return {catalog:Object.freeze(catalog),settings:Object.freeze({owner:OWNER,
    companies:Object.freeze([Object.freeze({companyId,apps:Object.freeze(registrations)})])})};
}

function assignedEventSync(config){
  const input=config.assignedEventSync;
  if(input===undefined)return null;
  configured(record(input)&&input.enabled===true&&!config.manualSyncPilot&&!config.dataSync&&!config.backgroundSync&&
    Object.keys(input).every(key=>['enabled','companyId','applications','allowedCrmEventIds','selfServiceSetup','setupCrmEventIds'].includes(key)));
  const ids=input.allowedCrmEventIds;
  configured(ids===undefined || Array.isArray(ids)&&ids.length>0&&ids.length<=100&&ids.every(positive)&&new Set(ids).size===ids.length);
  const setupIds=input.setupCrmEventIds;
  configured((input.selfServiceSetup===undefined||input.selfServiceSetup===true)&&
    (setupIds===undefined||input.selfServiceSetup===true&&Array.isArray(setupIds)&&setupIds.length>0&&setupIds.length<=100&&
      setupIds.every(positive)&&new Set(setupIds).size===setupIds.length));
  return {...cloneRegistrations(config,input.companyId,input.applications),allowedCrmEventIds:ids&&Object.freeze([...ids]),
    selfServiceSetup:input.selfServiceSetup===true,setupCrmEventIds:setupIds&&Object.freeze([...setupIds])};
}

function manualSyncPilot(config,clock=Date.now){
  const input=config.manualSyncPilot;
  if(input===undefined)return null;
  configured(record(input)&&input.enabled===true&&!config.assignedEventSync&&!config.dataSync&&!config.backgroundSync);
  const {companyId,actorId,testerActorId,projectId,emsEventId,crmEventId,registrationId,registrationEmail,expiresAt,applications}=input;
  configured([companyId,actorId,projectId,emsEventId,crmEventId,registrationId].every(positive));
  configured(testerActorId===undefined||(positive(testerActorId)&&testerActorId!==actorId));
  configured(typeof registrationEmail==='string'&&/^sync-pilot-[a-z0-9-]{4,50}@[a-z0-9-]+\.example\.test$/.test(registrationEmail));
  const expiry=Date.parse(expiresAt);
  configured(typeof expiresAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiresAt)&&
    Number.isFinite(expiry)&&expiry<=clock()+maxPilotDurationMs);
  const configuredApps=cloneRegistrations(config,companyId,applications);
  const configuredCrmClient=configuredApps.settings.companies[0].apps.crm.clientId;
  const isTester=user=>testerActorId!==undefined&&user?.id===testerActorId&&user.company?.id===companyId;
  // IAM omits actorType from some /api/me profiles. Its password-login lane and refresh reject service users.
  const isActor=(user,passwordAuthenticated)=>passwordAuthenticated===true&&clock()<expiry&&user?.status==='ACTIVE'&&
    (user.actorType==null||user.actorType==='HUMAN')&&
    user.platformAdmin!==true&&(user.id===actorId||isTester(user))&&user.company?.id===companyId&&user.company.status==='ACTIVE';
  const permitProject=id=>inScope(id===projectId);
  const permitCrmEntry=entry=>inScope(entry?.clientId===configuredCrmClient&&entry.eventId===crmEventId);
  return Object.freeze({
    projectId,emsEventId,crmEventId,isActor,isTester,
    ...configuredApps,
    permitRoute(method,route){
      inScope(apiRoutes.has(method+' '+route)||(method==='GET'&&/^\/jobs\/[0-9a-f-]+$/i.test(route)),404);
    },
    permitProject,permitCrmEntry,
    validateSelection(selection){
      permitProject(selection.projectId);
      if(selection.crmEntry)permitCrmEntry(selection.crmEntry);
      inScope(selection.ems.targetEventId===emsEventId&&selection.crm.targetEventId===crmEventId&&
        selection.ems.clientAccountId===null&&selection.crm.clientCompanyId===null&&
        selection.schedule===null&&selection.contactLinks.length===0);
    },
    validateLinks(project,ems,crm){
      permitProject(project.id);
      inScope((!ems||(ems.eventId===emsEventId&&ems.managed===false&&ems.clientAccountId===null))&&
        (!crm||(crm.eventId===crmEventId&&participantDestination(crm.destination)&&crm.crmClientCompanyId==null))&&
        (!project.links||(project.links.ems?.eventId===emsEventId&&project.links.crm?.eventId===crmEventId)),409);
    },
    validateCrmEvent(event){
      inScope(event?.id===crmEventId&&participantDestination(event.syncDestination??event.destination),409);
    },
    validateCrmResult(result){
      inScope(result?.eventId===crmEventId&&participantDestination(result.destination)&&result.crmClientCompanyId==null,409);
    },
    validateSnapshot(snapshot){
      const [participant]=snapshot?.registrations??[];
      inScope(snapshot?.event?.id===emsEventId&&snapshot.event.status==='DRAFT'&&snapshot.event.archived===false&&
        snapshot.attendanceIncluded===true&&
        snapshot.registrations.length===1&&participant?.registrationId===registrationId&&
        participant.email===registrationEmail,409);
    },
    validateCrmContext(context){
      inScope(context.eventId===crmEventId&&(context.projectId===null||context.projectId===projectId),409);
    }
  });
}

module.exports={manualSyncPilot,assignedEventSync};
