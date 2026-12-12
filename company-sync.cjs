'use strict';
// PMS is the linking origin. Native applications remain the authority for writes and permissions.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const OWNER='tagtog-data-sync-20261104',APPS=['pms','crm','ems'];
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const positive=value=>Number.isSafeInteger(value)&&value>0;
const crmDestination=value=>typeof value==='string'&&['COMPANY','PARTICIPANT'].includes(value.toUpperCase())?value.toUpperCase():null;
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
class SyncError extends Error{constructor(status,message,details,meta={}){super(message);this.status=status;this.details=details;this.retryable=meta.retryable===true;this.retryAfterMs=meta.retryAfterMs||0;}}
function check(value,status,message,details){if(!value)throw new SyncError(status,message,details);}
function validRegisteredAt(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));}
// Source-time provenance is forwarded unchanged, but is not a change to the
// existing project/contact/status payload. Preserve its historic business hash.
function registrationBusinessSnapshot(snapshot){if(!Array.isArray(snapshot?.registrations))return snapshot;return{...snapshot,registrations:snapshot.registrations.map(({registeredAt,...business})=>business)};}
function pin(base,file){const b=path.resolve(base),f=path.resolve(file);check(f===b||f.startsWith(b+path.sep),500,'Penyimpanan integrasi tidak valid.');let p=f;while(p!==b){if(fs.existsSync(p))check(!fs.lstatSync(p).isSymbolicLink(),500,'Penyimpanan integrasi tidak boleh mengikuti tautan.');const parent=path.dirname(p);check(parent!==p,500,'Penyimpanan integrasi tidak valid.');p=parent;}return f;}
function rawSettings(root){const file=pin(root,path.join(root,'.local','data-sync','settings.json'));if(!fs.existsSync(file))return null;const value=JSON.parse(fs.readFileSync(file,'utf8'));check(value.owner===OWNER&&value.enabled===true&&Array.isArray(value.companies),500,'Konfigurasi integrasi lokal tidak valid.');return value;}
function settingsFor(root,local){if(local?.dataSync?.enabled!==true)return null;check(local.dataSync.owner===OWNER,500,'Konfigurasi integrasi lokal tidak valid.');const settings=rawSettings(root);check(settings,500,'Konfigurasi integrasi lokal belum tersedia.');const runtime=require(path.join(root,'company-stack.cjs')).load();const seen=new Set();
 const companies=settings.companies.map(row=>{check(positive(row.companyId)&&!seen.has(row.companyId),500,'Company integrasi tidak valid.');seen.add(row.companyId);const company=runtime.companies.find(c=>c.id===row.companyId);check(company&&APPS.every(app=>company.apps[app]),500,'Aplikasi company belum disiapkan.');const apps=Object.fromEntries(APPS.map(app=>{const a=company.apps[app],secret=row[app+'Secret']||null;check(app==='pms'||typeof secret==='string'&&secret.length>=32,500,'Kunci integrasi belum tersedia.');return[app,{...a,connectorSecret:secret}];}));return{companyId:row.companyId,apps};});
 return{owner:OWNER,companies,stateDirectory:pin(root,path.join(root,'.local','data-sync','state'))};
}
function runtimeEnvironment(root,company,app){const local=JSON.parse(fs.readFileSync(path.join(root,'.local','local-config.json'),'utf8'));if(local.dataSync?.enabled!==true)return{TAGTOG_PROJECT_CONNECTOR_ENABLED:'false'};check(local.dataSync.owner===OWNER,500,'Konfigurasi integrasi tidak valid.');const settings=rawSettings(root);if(!settings)return{TAGTOG_PROJECT_CONNECTOR_ENABLED:'false'};const row=settings.companies.find(c=>c.companyId===company.id);if(!row)return{TAGTOG_PROJECT_CONNECTOR_ENABLED:'false'};check(APPS.every(a=>uuid(company.apps[a]?.datasetId)),500,'Namespace integrasi tidak valid.');const result={TAGTOG_PROJECT_CONNECTOR_ENABLED:'true',TAGTOG_SYNC_PMS_DATASET_ID:company.apps.pms.datasetId,TAGTOG_SYNC_EMS_DATASET_ID:company.apps.ems.datasetId,TAGTOG_SYNC_CRM_DATASET_ID:company.apps.crm.datasetId};if(app!=='pms'||row.pmsSecret){const secret=row[app+'Secret'];check(typeof secret==='string'&&secret.length>=32,500,'Kunci integrasi belum tersedia.');result.TAGTOG_PROJECT_CONNECTOR_SECRET=secret;}return result;}
function journal(directory,bootId){const memory=new Map();
 function read(companyId){if(!directory)return memory.get(companyId)||{owner:OWNER,companyId,jobs:[]};pin(directory,directory);fs.mkdirSync(directory,{recursive:true});const file=pin(directory,path.join(directory,companyId+'.json'));if(!fs.existsSync(file))return{owner:OWNER,companyId,jobs:[]};const value=JSON.parse(fs.readFileSync(file,'utf8'));check(value.owner===OWNER&&value.companyId===companyId&&Array.isArray(value.jobs),500,'Riwayat integrasi tidak valid.');for(const job of value.jobs)if(['QUEUED','RUNNING'].includes(job.status)&&job.bootId!==bootId){job.status='INTERRUPTED';job.message='Proses terputus. Pratinjau dan sinkronkan ulang untuk melanjutkan hubungan yang sudah terbentuk.';job.finishedAt=new Date().toISOString();}return value;}
 function save(value){value.jobs=value.jobs.slice(-200);if(!directory){memory.set(value.companyId,structuredClone(value));return;}const file=pin(directory,path.join(directory,value.companyId+'.json'));fs.mkdirSync(directory,{recursive:true});const temporary=pin(directory,file+'.'+crypto.randomBytes(8).toString('hex')+'.tmp');fs.writeFileSync(temporary,JSON.stringify(value,null,2),{mode:0o600,flag:'wx'});fs.renameSync(temporary,file);}
 return{list(companyId,actorId){const state=read(companyId);save(state);return state.jobs.filter(j=>j.actorId===actorId).slice(-30).reverse().map(publicJob);},put(companyId,job){const state=read(companyId),index=state.jobs.findIndex(j=>j.id===job.id);if(index<0)state.jobs.push(structuredClone(job));else state.jobs[index]=structuredClone(job);save(state);},get(companyId,actorId,id){const state=read(companyId);save(state);const job=state.jobs.find(j=>j.id===id&&j.actorId===actorId);check(job,404,'Proses integrasi tidak ditemukan.');return publicJob(job);}};
}
function publicJob(job){const{bootId,...value}=job;return value;}
function normalizeInput(input){check(input&&typeof input==='object'&&!Array.isArray(input),400,'Pilih proyek dan tujuan integrasi.');check(Object.keys(input).every(k=>['projectId','schedule','ems','crm','contactLinks','crmEntry'].includes(k)),400,'Gunakan company akun yang sedang login.');check(positive(input.projectId),400,'Pilih proyek PMS yang valid.');
 const ems=input.ems||{},crm=input.crm||{},schedule=input.schedule||{};check(Object.keys(ems).every(k=>['targetEventId','clientAccountId'].includes(k))&&Object.keys(crm).every(k=>['targetEventId','clientCompanyId','destination'].includes(k))&&Object.keys(schedule).every(k=>['startAt','endAt','timezone'].includes(k)),400,'Pilihan integrasi tidak valid.');
 for(const value of [ems,crm,schedule])check(typeof value==='object'&&!Array.isArray(value),400,'Pilihan integrasi tidak valid.');
 for(const value of [ems.targetEventId,ems.clientAccountId,crm.targetEventId,crm.clientCompanyId])check(value==null||positive(value),400,'ID tujuan integrasi tidak valid.');
 if(Object.hasOwn(crm,'destination'))check(['COMPANY','PARTICIPANT'].includes(crm.destination)&&crm.targetEventId==null,400,'Pilih jenis data untuk event CRM baru. Jenis event yang sudah ada mengikuti CRM.');
 let normalizedSchedule=null;
 if(schedule.startAt||schedule.endAt||schedule.timezone){for(const key of ['startAt','endAt'])check(typeof schedule[key]==='string'&&/(?:Z|[+-]\d{2}:\d{2})$/.test(schedule[key])&&Number.isFinite(Date.parse(schedule[key])),400,'Jadwal harus menyertakan zona waktu.');check(Date.parse(schedule.endAt)>Date.parse(schedule.startAt),400,'Akhir event harus sesudah awal event.');check(typeof schedule.timezone==='string'&&schedule.timezone.length<=80,400,'Zona waktu tidak valid.');try{new Intl.DateTimeFormat('en',{timeZone:schedule.timezone}).format(new Date());}catch{throw new SyncError(400,'Zona waktu tidak valid.');}normalizedSchedule={startAt:new Date(schedule.startAt).toISOString(),endAt:new Date(schedule.endAt).toISOString(),timezone:schedule.timezone};}
 check(Array.isArray(input.contactLinks||[])&&(input.contactLinks||[]).length<=2000,400,'Pilihan kontak terlalu banyak.');const used=new Set();const contactLinks=(input.contactLinks||[]).map(link=>{check(link&&Object.keys(link).every(k=>['sourcePersonKey','contactId'].includes(k))&&typeof link.sourcePersonKey==='string'&&/^(participant:[1-9]\d*|event:[1-9]\d*:registration:[1-9]\d*)$/.test(link.sourcePersonKey)&&positive(link.contactId)&&!used.has(link.sourcePersonKey),400,'Pemetaan kontak tidak valid atau berulang.');used.add(link.sourcePersonKey);return{sourcePersonKey:link.sourcePersonKey,contactId:link.contactId};}).sort((a,b)=>a.sourcePersonKey.localeCompare(b.sourcePersonKey));
 const entry=input.crmEntry;if(entry!==undefined)check(entry&&typeof entry==='object'&&!Array.isArray(entry)&&Object.keys(entry).length===2&&Object.keys(entry).every(k=>['clientId','eventId'].includes(k))&&typeof entry.clientId==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(entry.clientId)&&(entry.eventId===null||positive(entry.eventId)),400,'Tautan asal CRM tidak valid.');
 return{...(entry?{crmEntry:{clientId:entry.clientId,eventId:entry.eventId}}:{}),projectId:input.projectId,schedule:normalizedSchedule,ems:{targetEventId:ems.targetEventId??null,clientAccountId:ems.clientAccountId??null},crm:{targetEventId:crm.targetEventId??null,clientCompanyId:crm.clientCompanyId??null,...(crm.destination?{destination:crm.destination}:{})},contactLinks};
}
function createNativeSyncClient(options,assertCompany){
 const clock=options.clock||Date.now,fetcher=options.fetch||fetch;
 async function credentials(session,company,app,force=false){check(!company.setupAccess||app!=='pms',403,'Izin pengaturan event ini tidak membuka akses ke PMS.');await assertCompany(session,company);session.dataSyncTokens??=new Map();const a=company.apps[app],key=company.companyId+'/'+a.clientId+'/'+a.apiUrl,previous=session.dataSyncTokens.get(key);if(previous?.pending)return previous.pending;if(!force&&previous?.expiresAt>clock()+10000)return previous.token;
  const pending=(async()=>{if(options.ensureInstance&&!options.isServiceSession?.(session))await options.ensureInstance(company.companyId,app,true);
   const verifier=crypto.randomBytes(32).toString('base64url'),code=await options.iam(session,'/api/sso/authorize',{method:'POST',body:{clientId:a.clientId,redirectUri:a.callbackUri,codeChallenge:crypto.createHash('sha256').update(verifier).digest('base64url'),codeChallengeMethod:'S256'}});check(typeof code?.code==='string',502,'Kode SSO aplikasi tidak tersedia.');
   const origin=app==='ems'?options.iamOrigin:a.apiUrl,route=app==='ems'?'/api/sso/token':app==='pms'?'/api/auth/tagtog/exchange':'/api/tagtog/exchange',body=app==='ems'?{clientId:a.clientId,clientSecret:a.secret,redirectUri:a.callbackUri,code:code.code,codeVerifier:verifier}:{code:code.code,codeVerifier:verifier,redirectUri:a.callbackUri};
   const value=await request(origin,route,{method:'POST',body});const token=app==='ems'?value?.accessToken:value?.token;check(typeof token==='string'&&token.length>20,502,'Sesi SSO aplikasi tidak tersedia.');const expires=Number.isFinite(Date.parse(value.expiresAt))?Date.parse(value.expiresAt):clock()+(Number(value.expiresIn)||300)*1000;session.dataSyncTokens.set(key,{token,expiresAt:Math.min(expires,clock()+300000)});return token;
  })();session.dataSyncTokens.set(key,{pending});try{return await pending;}catch(error){if(session.dataSyncTokens.get(key)?.pending===pending)session.dataSyncTokens.delete(key);throw error;}
 }
 async function request(origin,route,{method='GET',body,token,secret}={}){check(route.startsWith('/')&&!route.startsWith('//')&&!/[\\\r\n]/.test(route),500,'Rute integrasi tidak valid.');const text=body===undefined?'':JSON.stringify(body),headers={Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})};if(secret){const time=String(Math.floor(clock()/1000));headers['X-Tagtog-Connector-Time']=time;headers['X-Tagtog-Connector-Signature']=crypto.createHmac('sha256',secret).update(time+'\n'+method+'\n'+route.split('?')[0]+'\n'+sha(text)).digest('hex');}
  let response;try{response=await fetcher(origin+route,{method,redirect:'error',signal:AbortSignal.timeout(45000),headers,...(body!==undefined?{body:text}:{})});}catch{throw new SyncError(503,'Aplikasi belum dapat dijangkau. Hubungan yang sudah tersimpan tetap dipakai saat mencoba ulang.',undefined,{retryable:true});}
  let value=null;try{value=await response.json();}catch{check(!response.ok||response.status===204,502,'Aplikasi mengembalikan respons tidak valid.');}
  if(!response.ok){const safe=[400,401,403,404,409,410,413,422,429].includes(response.status),status=safe?response.status:502;const upstream=safe&&(value?.error?.message||value?.message);throw new SyncError(status,typeof upstream==='string'?upstream.slice(0,500):'Aplikasi belum dapat menyelesaikan integrasi. Hubungan yang tersimpan tetap dipakai saat mencoba ulang.',safe?(value?.error?.details||value?.details):undefined,{retryable:[408,425,429,500,502,503,504].includes(response.status),retryAfterMs:Math.min(900000,Math.max(0,Number(response.headers.get('retry-after'))||0)*1000)});}
  return value&&Object.hasOwn(value,'data')?value.data:value;
 }
 async function native(session,company,app,route,{method='GET',body,signed=false}={}){await assertCompany(session,company);let token=await credentials(session,company,app);await assertCompany(session,company);try{return await request(company.apps[app].apiUrl,route,{method,body,token,secret:signed?company.apps[app].connectorSecret:undefined});}catch(error){if(error.status!==401||method!=='GET'&&!options.isServiceSession?.(session))throw error;token=await credentials(session,company,app,true);await assertCompany(session,company);return request(company.apps[app].apiUrl,route,{method,body,token,secret:signed?company.apps[app].connectorSecret:undefined});}}
 function owned(company,app,value){check(value&&value.companyId===company.companyId&&String(value.datasetId).toLowerCase()===company.apps[app].datasetId.toLowerCase(),502,'Respons aplikasi berada di namespace company lain.');return value;}
 return {credentials,native,owned,request};
}
function createDataSync(options){const settings=options.settings||null,pilot=options.pilot,clock=options.clock||Date.now,bootId=crypto.randomUUID(),store=journal(settings?.stateDirectory||null,bootId),plans=new Map(),queues=new Map(),active=new Map(),watches=new Map(),autoInterval=options.autoIntervalMs||60000;
 if (settings) {
  check(settings.owner === OWNER && Array.isArray(settings.companies),500,'Konfigurasi integrasi tidak valid.');
  const ids=new Set(), datasets=new Set(), secrets=new Set();
  for (const c of settings.companies) {
   check(positive(c.companyId) && !ids.has(c.companyId),500,'Company integrasi tidak valid.');
   ids.add(c.companyId);
   for (const app of APPS) {
    const a=c.apps[app];
    const trusted=options.catalog.find(t=>t.id===app && t.clientId===a?.clientId &&
      (t.companyId===c.companyId || t.sharedOffices===true));
    check(a && trusted && a.apiUrl===trusted.baseUrl && a.frontendUrl===trusted.frontendUrl &&
      a.callbackUri===trusted.callbackUri && uuid(a.datasetId) && !datasets.has(a.datasetId.toLowerCase()) &&
      typeof a.secret==='string' && a.secret.length>=32,500,'Namespace atau tujuan integrasi tidak tepercaya.');
    datasets.add(a.datasetId.toLowerCase());
    if (app!=='pms' || a.connectorSecret) {
     check(typeof a.connectorSecret==='string' && a.connectorSecret.length>=32 && !secrets.has(a.connectorSecret),
      500,'Kunci integrasi harus terpisah.');
     secrets.add(a.connectorSecret);
    }
   }
  }
 }
 async function context(session,setupAccess=false){
  const companyId=await (setupAccess?options.assertSetupAccess:options.assertAccess)(session);
  check(settings,404,'Integrasi data belum diaktifkan.');
  const company=settings.companies.find(c=>c.companyId===companyId);
  check(company,403,'Integrasi untuk company ini belum disiapkan.');
  return setupAccess?{...company,setupAccess:true}:company;
 }
 async function setupContext(session){
  try{return await context(session);}catch(error){
   if(error.status!==403||!options.assertSetupAccess)throw error;
   return context(session,true);
  }
 }
 async function assertCompany(session,company){
  check(await (company.setupAccess?options.assertSetupAccess:options.assertAccess)(session)===company.companyId,
   403,'Company akun berubah. Buka kembali pratinjau untuk kantor yang baru.');
 }
 const {credentials,native,owned}=createNativeSyncClient(options,assertCompany);
 async function source(session,company,id){const value=owned(company,'pms',await native(session,company,'pms','/api/integrations/tagtog/projects/'+id));check(value.id===id&&typeof value.sourceHash==='string'&&/^[a-f0-9]{64}$/.test(value.sourceHash),502,'Snapshot proyek PMS tidak valid.');return value;}
 const linkRoute=id=>'/api/integrations/tagtog/projects/'+id+'/link';
 async function readLink(session,company,app,id){const value=await native(session,company,app,linkRoute(id),{signed:true});return value===null?null:owned(company,app,value);}
 // An EMS-only office link can be a legitimate interrupted import, or a
 // project number reused after migration. Only resume the original source.
 function needsSourceCheck(project,ems,crm){
  return ems?.managed===false && ems.clientAccountId===null && !crm && !project.links;
 }
 const sourceMismatch='Tautan lama di EMS tidak cocok dengan proyek PMS saat ini. Minta admin memeriksa sumber event. Peserta belum diimpor.';
 function officeHash(project,event){
  if(!validScopedSchedule(event))return null;
  const schedule={startAt:new Date(event.startAt).toISOString(),endAt:new Date(event.endAt).toISOString(),timezone:event.timezone};
  return sha(canonical({projectId:project.id,name:project.name,schedule,clientAccountId:null}));
 }
 function matchesOfficeSource(project,ems,event){
  return event?.id===ems.eventId && typeof ems.sourceHash==='string' && officeHash(project,event)===ems.sourceHash;
 }
 function emsSource(snapshot){const{companyId,datasetId,event,registrations,attendanceIncluded}=snapshot;for(const r of registrations){check(positive(r.registrationId)&&(r.participantId==null||positive(r.participantId)),502,'ID peserta EMS tidak valid.');check(r.registeredAt==null||validRegisteredAt(r.registeredAt),502,'Waktu registrasi EMS harus memiliki zona waktu yang jelas.');}check(new Set(registrations.map(r=>r.registrationId)).size===registrations.length,409,'Snapshot EMS memiliki ID pendaftaran berulang.');return{companyId,datasetId,event:{...event,timezone:event.timezone||'UTC'},registrations:[...registrations].sort((a,b)=>a.registrationId-b.registrationId),attendanceIncluded};}
 function crmDigest(project,snapshot){return sha(canonical({pms:project.sourceHash,ems:registrationBusinessSnapshot(snapshot)}));}
 function day(instant,timezone){const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(instant)).map(p=>[p.type,p.value]));return parts.year+'-'+parts.month+'-'+parts.day;}
 async function eventSyncGrant(session, company, access, projectId, eventId, fromCrm=false, crmEventId=null) {
  if ((!pilot && !fromCrm) || !positive(eventId) || access?.scope !== 'WORKSPACE' || (!fromCrm && access.canSyncCrm === true)) return false;
  pilot?.permitProject(projectId);
  check((!pilot || eventId === pilot.emsEventId) && !options.isServiceSession?.(session), 403, 'Izin sinkronisasi event tidak sesuai.');
  const result=owned(company,'ems',await native(session,company,'ems',
   '/api/integrations/tagtog/projects/'+projectId+'/events/'+eventId+'/access',{signed:true}));
  check(result.scope==='EVENT' && result.sourceProjectId===projectId && result.eventId===eventId && result.canSyncCrm===true,
   403,'Akun ini belum memiliki izin sinkronisasi untuk event yang dipilih.');
  if(result.crmEventId!=null||result.crmDatasetId!=null)check(positive(crmEventId)&&result.crmEventId===crmEventId&&
   String(result.crmDatasetId).toLowerCase()===company.apps.crm.datasetId.toLowerCase(),
   403,'Sumber EMS ini disiapkan untuk event CRM yang berbeda.');
  return true;
 }
 function emsAccountForSync(access, link, selection, rentalOnly, eventGrant=false) {
  if (access?.scope === 'WORKSPACE') {
   check(!rentalOnly && (access.canSyncCrm === true || eventGrant), 403, 'Akun ini memerlukan izin sinkron CRM pada workspace EMS.');
   check(selection.clientAccountId == null && (!link || (link.clientAccountId === null && link.managed === false)), 403, 'Event ini berada di luar akses workspace EMS.');
   check(positive(link?.eventId || selection.targetEventId), 400, 'Pilih event workspace yang sudah dibuat di EMS.');
   return null;
  }
  const account = access?.account;
  check(access?.scope === 'CLIENT' && positive(account?.id) && account.writable === true && account.memberRole === 'CLIENT_ADMIN', 403, 'Penghubung proyek memerlukan admin EMS pada akun pelanggan company sendiri.');
  check((selection.clientAccountId == null || selection.clientAccountId === account.id) && (!link || link.clientAccountId === account.id), 403, 'Akun pelanggan EMS berada di luar akses akun ini.');
  return account.id;
 }
 async function prepare(session,input,rentalOnly=false){const company=await context(session),selection=normalizeInput(input);pilot?.validateSelection(selection);if(selection.crmEntry)check(selection.crmEntry.clientId===company.apps.crm.clientId,403,'Tautan CRM berasal dari company lain. Buka kembali dari CRM kantor Anda.');
  const entry=selection.crmEntry;
  if(options.crmEventOnly)check(entry?.eventId && entry.eventId===selection.crm.targetEventId && selection.ems.targetEventId &&
    !selection.schedule && !selection.crm.destination && !options.isServiceSession?.(session),403,'Pilih sumber dari event CRM yang sedang dibuka.');
  const metadata=entry?.eventId?await crmMetadata(session,company,entry.eventId,true):null;
  const setupAccess=options.selfServiceSetup&&metadata?await readCrmSetup(session,company,entry.eventId):null;
  check(!setupAccess?.setupOnly,403,'Akun ini hanya dapat mengatur sumber dan PIC. Pratinjau dibuka oleh PIC yang diberi izin.');
  const setup=setupAccess?.setup??null;
  if(setup)check(setup.projectId===selection.projectId&&setup.emsEventId===selection.ems.targetEventId,409,
   'Sumber EMS berbeda dari pengaturan event ini. Muat ulang pilihan sumber.');
  if(metadata?.linked)check(metadata.pmsProjectId===selection.projectId && (!selection.ems.targetEventId || metadata.emsEventId===selection.ems.targetEventId),
    409,'Event CRM sudah memiliki sumber. Gunakan proyek dan event EMS yang terhubung.');
  const project=await source(session,company,selection.projectId);const emsLink=await readLink(session,company,'ems',project.id),crmLink=await readLink(session,company,'crm',project.id);if(entry?.eventId)check((crmLink?.eventId||selection.crm.targetEventId)===entry.eventId,409,'Event CRM asal harus tetap menjadi tujuan. Pilih proyek yang benar sebelum melanjutkan.');
  if(metadata && !pilot){
   check(metadata.linked===Boolean(crmLink),409,'Hubungan event CRM berubah. Muat ulang pilihan sumber.');
   check(emsLink || metadata.canBindSource===true,403,'Admin perlu menghubungkan sumber EMS ke proyek ini terlebih dahulu.');
   check(selection.crm.clientCompanyId===null || selection.crm.clientCompanyId===crmLink?.crmClientCompanyId,409,'Pelanggan CRM harus mengikuti hubungan yang tersimpan.');
  }
  pilot?.validateLinks(project,emsLink,crmLink);
  for(const[app,link]of [['ems',emsLink],['crm',crmLink]])if(link){const target=selection[app].targetEventId;check(target===null||target===link.eventId,409,'Proyek sudah mempunyai hubungan '+app.toUpperCase()+'. Tujuan tidak dapat diganti diam-diam.');}
  if(project.links){check(emsLink&&crmLink&&project.links.ems.eventId===emsLink.eventId&&project.links.crm.eventId===crmLink.eventId&&project.links.ems.datasetId===company.apps.ems.datasetId&&project.links.crm.datasetId===company.apps.crm.datasetId,409,'Metadata hubungan antar aplikasi berbeda. Periksa hubungan sebelum melanjutkan.');}
  const access=await native(session,company,'ems','/api/my-access');
  if(pilot)check(access?.scope==='WORKSPACE',403,'Akun ini memerlukan akses workspace EMS.');
  const eventGrant=await eventSyncGrant(session,company,access,project.id,emsLink?.eventId,!!metadata && !pilot,entry?.eventId);
  const accountId=emsAccountForSync(access,emsLink,selection.ems,rentalOnly||options.isServiceSession?.(session),eventGrant);
  const targetEventId=emsLink?.eventId||selection.ems.targetEventId;let snapshot=null;
  if(needsSourceCheck(project,emsLink,crmLink)){
   const event=await native(session,company,'ems','/api/events/'+targetEventId);
   check(matchesOfficeSource(project,emsLink,event),409,sourceMismatch);
  }
  if(targetEventId){const raw=owned(company,'ems',await native(session,company,'ems','/api/integrations/tagtog/events/'+targetEventId+'/snapshot',{signed:true}));check(Array.isArray(raw.registrations),502,'Snapshot peserta EMS tidak valid.');if(metadata && !emsLink)check(!raw.link,409,'Event EMS ini sudah terhubung ke proyek lain.');snapshot=emsSource(raw);}
  if(snapshot)check(snapshot.event?.id===targetEventId&&Array.isArray(snapshot.registrations)&&snapshot.registrations.length<=2000,502,'Snapshot EMS tidak valid atau terlalu besar.');
  pilot?.validateSnapshot(snapshot);
  const schedule=selection.schedule||(snapshot?{startAt:new Date(snapshot.event.startAt).toISOString(),endAt:new Date(snapshot.event.endAt).toISOString(),timezone:snapshot.event.timezone}:null);check(schedule,400,'Tentukan tanggal, jam, dan zona waktu event terlebih dahulu.');
  if(snapshot&&(!emsLink||emsLink.managed===false))check(Date.parse(schedule.startAt)===Date.parse(snapshot.event.startAt)&&Date.parse(schedule.endAt)===Date.parse(snapshot.event.endAt)&&schedule.timezone===snapshot.event.timezone,409,'Event lama hanya dihubungkan. Jadwalnya tetap mengikuti data EMS yang sudah ada.');
  check(typeof project.name==='string'&&project.name.trim().length>0&&project.name.trim().length<=200,400,'Nama proyek harus berisi 1â€“200 karakter agar dapat dipakai sebagai event EMS.');
  const emsBody={sourceProjectId:project.id,sourceHash:sha(canonical({projectId:project.id,name:project.name,schedule,clientAccountId:accountId})),expectedVersion:emsLink?.version??0,clientAccountId:accountId,targetEventId:targetEventId||null,project:{name:project.name,...schedule}};
  if(needsSourceCheck(project,emsLink,crmLink))check(emsBody.sourceHash===emsLink.sourceHash,409,sourceMismatch);
  const event=snapshot?.event||{id:null,...schedule};const crmTarget=crmLink?.eventId||selection.crm.targetEventId;
  const customer=crmLink?crmLink.crmClientCompanyId??null:selection.crm.clientCompanyId;
  if(crmLink)check(selection.crm.clientCompanyId===null||selection.crm.clientCompanyId===customer,409,'Hubungan pelanggan CRM yang sudah tersimpan tidak dapat diganti.');
  const crmBody={sourceProjectId:project.id,sourceHash:crmDigest(project,snapshot||event),expectedVersion:crmLink?.version??0,emsEventId:event.id,targetEventId:crmTarget||null,crmClientCompanyId:customer,...(selection.crm.destination?{destination:selection.crm.destination}:{}),project:{name:project.name,dateStart:day(event.startAt,event.timezone),dateEnd:day(event.endAt,event.timezone)},registrations:snapshot?.registrations||[],contactLinks:selection.contactLinks};
  const preview=owned(company,'crm',await native(session,company,'crm','/api/integrations/tagtog/projects/preview',{method:'POST',body:crmBody,signed:true}));
  pilot?.validateCrmResult(preview);
  const setupVersion=setup?.version??null;
  const fingerprint=sha(canonical({companyId:company.companyId,datasets:APPS.map(app=>company.apps[app].datasetId),selection,sourceHash:project.sourceHash,links:project.links,emsLink,crmLink,snapshot,accountId,setupVersion}));return{company,selection,project,emsLink,crmLink,snapshot,emsBody,crmBody,preview,fingerprint,setupVersion};
 }
 function summary(plan){return{companyId:plan.company.companyId,project:{id:plan.project.id,name:plan.project.name,sourceHash:plan.project.sourceHash,links:plan.project.links},ems:{eventId:plan.emsLink?.eventId||plan.selection.ems.targetEventId||null,managed:plan.emsLink?.managed??!plan.selection.ems.targetEventId,action:plan.emsLink?'SYNC':plan.selection.ems.targetEventId?'LINK_EXISTING':'CREATE_DRAFT',schedule:plan.emsBody.project,registrationCount:plan.snapshot?.registrations.length||0},crm:{eventId:plan.crmLink?.eventId||plan.selection.crm.targetEventId||null,action:plan.crmLink?'SYNC':plan.selection.crm.targetEventId?'LINK_EXISTING':'CREATE',...plan.preview,destination:crmDestination(plan.preview.destination||plan.crmLink?.destination||plan.selection.crm.destination)},canApply:plan.preview.canApply===true};}
 async function preview(session,input){
  const plan=await prepare(session,input);
  const result=summary(plan);
  const entry=plan.selection.crmEntry;
  if(entry?.eventId && entry.eventId===result.crm.eventId &&
      plan.snapshot && plan.selection.ems.targetEventId===plan.snapshot.event.id &&
      !options.isServiceSession?.(session)){
   result.ems.participants=plan.snapshot.registrations.map(registration=>({
    name:typeof registration.fullName==='string'?registration.fullName:'',
    status:typeof registration.status==='string'?registration.status:null,
    attendance:plan.snapshot.attendanceIncluded===true && typeof registration.attendance?.status==='string'?
     registration.attendance.status:null
   }));
  }
  for(const[id,p]of plans)if(p.expiresAt<=clock())plans.delete(id);
  check(plans.size<200,503,'Pratinjau integrasi sedang penuh. Tunggu sebentar.');
  const token=crypto.randomBytes(32).toString('base64url');
  const expiresAt=clock()+5*60000;
  plans.set(token,{session,actorId:session.user.id,companyId:plan.company.companyId,selection:plan.selection,fingerprint:plan.fingerprint,expiresAt});
  return{...result,previewToken:token,expiresAt:new Date(expiresAt).toISOString()};
 }
 async function apply(session,token,guard){check(typeof token==='string'&&/^[A-Za-z0-9_-]{43}$/.test(token),400,'Buka pratinjau integrasi terlebih dahulu.');const company=await context(session),plan=plans.get(token);check(!guard||guard(),409,'Sinkron otomatis sudah dihentikan.');check(plan&&plan.session===session&&plan.actorId===session.user.id&&plan.companyId===company.companyId&&plan.expiresAt>clock(),409,'Pratinjau sudah berakhir. Muat pratinjau terbaru.');const key=company.companyId+'/'+plan.selection.projectId,existing=active.get(key);if(existing){try{return store.get(company.companyId,session.user.id,existing);}catch(error){if(error.status!==404)throw error;throw new SyncError(409,'Sinkronisasi lain sedang berjalan pada proyek ini.',{code:'SYNC_BUSY'});}}plans.delete(token);
  const job={id:crypto.randomUUID(),bootId,companyId:company.companyId,actorId:session.user.id,projectId:plan.selection.projectId,status:'QUEUED',phase:'VALIDATE',createdAt:new Date(clock()).toISOString(),updatedAt:new Date(clock()).toISOString(),message:'Menunggu pemeriksaan sumber terbaru.',result:null};store.put(company.companyId,job);active.set(key,job.id);
  const previous=queues.get(company.companyId)||Promise.resolve();const running=previous.catch(()=>{}).then(()=>execute(session,plan,job,guard)).catch(()=>{}).finally(()=>{if(active.get(key)===job.id)active.delete(key);if(queues.get(company.companyId)===running)queues.delete(company.companyId);});queues.set(company.companyId,running);return publicJob(job);
 }
 async function execute(session,saved,job,guard){const continuing=()=>check(!guard||guard(),409,'Sinkron otomatis sudah dihentikan. Hubungan yang tersimpan tetap aman.');const update=(phase,message)=>{continuing();job.status='RUNNING';job.phase=phase;job.message=message;job.updatedAt=new Date(clock()).toISOString();store.put(job.companyId,job);};let created=false;
  try{update('VALIDATE','Memeriksa hak akses dan snapshot sumber.');const plan=await prepare(session,saved.selection);check(plan.company.companyId===job.companyId&&plan.company.companyId===saved.companyId,403,'Company akun berubah. Mulai kembali dari kantor yang baru.');check(plan.fingerprint===saved.fingerprint,409,'Data atau hubungan berubah sejak pratinjau. Muat ulang sebelum menyimpan.');check(plan.preview.canApply===true,409,'Selesaikan konflik atau pilih kontak CRM sebelum menyimpan.',{conflicts:plan.preview.conflicts,candidates:plan.preview.candidates});
   update('EMS','Menyimpan hubungan event EMS.');const ems=owned(plan.company,'ems',await native(session,plan.company,'ems','/api/integrations/tagtog/projects/ensure',{method:'POST',body:plan.emsBody,signed:true}));check(positive(ems.eventId),502,'Event EMS tidak valid.');job.result={ems:{eventId:ems.eventId,datasetId:ems.datasetId,created:ems.created===true,updated:ems.updated===true}};created=ems.created===true;store.put(job.companyId,job);
   if(pilot)check(ems.eventId===pilot.emsEventId&&!created,502,'Hasil hubungan EMS berada di luar uji sinkron manual.');
   const rawSnapshot=owned(plan.company,'ems',await native(session,plan.company,'ems','/api/integrations/tagtog/events/'+ems.eventId+'/snapshot',{signed:true}));check(rawSnapshot.event?.id===ems.eventId&&Array.isArray(rawSnapshot.registrations)&&rawSnapshot.registrations.length<=2000,502,'Snapshot EMS tidak valid.');const snapshot=emsSource(rawSnapshot);if(plan.snapshot){check(sha(canonical(snapshot.registrations))===sha(canonical(plan.snapshot.registrations)),409,'Peserta EMS berubah saat proses berjalan. Pratinjau dan coba ulang.');if(plan.emsLink?.managed===false||!plan.emsLink&&plan.selection.ems.targetEventId)check(sha(canonical(snapshot.event))===sha(canonical(plan.snapshot.event)),409,'Event EMS lama berubah sejak pratinjau. Tinjau jadwal dan status terbaru sebelum melanjutkan.');}
   pilot?.validateSnapshot(snapshot);
   const body={...plan.crmBody,emsEventId:ems.eventId,sourceHash:crmDigest(plan.project,snapshot),project:{name:plan.project.name,dateStart:day(snapshot.event.startAt,snapshot.event.timezone),dateEnd:day(snapshot.event.endAt,snapshot.event.timezone)},registrations:snapshot.registrations};
   update('CRM','Memeriksa kontak dan menyimpan hubungan CRM.');const again=owned(plan.company,'crm',await native(session,plan.company,'crm','/api/integrations/tagtog/projects/preview',{method:'POST',body,signed:true}));pilot?.validateCrmResult(again);check(again.canApply===true,409,'Kontak atau event CRM memerlukan pilihan sebelum proses dapat dilanjutkan.',{conflicts:again.conflicts,candidates:again.candidates});
   if(options.selfServiceSetup&&plan.selection.crmEntry?.eventId){
    const current=await readCrmSetup(session,plan.company,plan.selection.crmEntry.eventId);
    check(!current.setupOnly&&(current.setup?.version??null)===plan.setupVersion,409,'Izin sinkronisasi berubah. Muat ulang pratinjau sebelum menyimpan.');
   }
   continuing();const crm=owned(plan.company,'crm',await native(session,plan.company,'crm','/api/integrations/tagtog/projects/apply',{method:'POST',body,signed:true}));check(positive(crm.eventId),502,'Event CRM tidak valid.');job.result.crm={eventId:crm.eventId,datasetId:crm.datasetId,counts:crm.counts};store.put(job.companyId,job);
   pilot?.validateCrmResult(crm);
   update('PMS','Mencatat ID penghubung pada proyek PMS.');const fresh=await source(session,plan.company,plan.project.id);check(fresh.sourceHash===plan.project.sourceHash,409,'Proyek PMS berubah saat proses berjalan. Hubungan yang sudah dibuat akan dipakai saat mencoba ulang.');continuing();const pms=owned(plan.company,'pms',await native(session,plan.company,'pms','/api/integrations/tagtog/projects/'+plan.project.id+'/links',{method:'POST',body:{expectedVersion:fresh.links?.version??0,sourceHash:fresh.sourceHash,ems:{datasetId:ems.datasetId,eventId:ems.eventId},crm:{datasetId:crm.datasetId,eventId:crm.eventId}}}));
   job.result.pms={projectId:pms.id,version:pms.links?.version};job.status='SUCCEEDED';job.phase='DONE';job.message='Proyek, event, dan hubungan CRM tersimpan. Jalankan sinkronisasi lagi untuk mengambil perubahan peserta terbaru.';
  }catch(error){job.status=job.result?'PARTIAL':error.status===409?'CONFLICT':'FAILED';job.errorCode=error.status||500;job.retryable=error.retryable===true;job.retryAfterMs=Math.min(900000,error.retryAfterMs||0);job.reasonCode=typeof (error.code||error.details?.code)==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code||error.details?.code)?(error.code||error.details.code):null;job.message=error instanceof SyncError?error.message:'Proses belum selesai. Hubungan yang sudah tersimpan tetap aman untuk dicoba ulang.';if(created)job.message+=' Event baru tetap DRAFT.';}
  finally{job.finishedAt=new Date(clock()).toISOString();job.updatedAt=job.finishedAt;store.put(job.companyId,job);}
 }
 async function projects(session){const c=await context(session);if(pilot)return[await source(session,c,pilot.projectId)];const rows=await native(session,c,'pms','/api/integrations/tagtog/projects');check(Array.isArray(rows),502,'Daftar proyek tidak valid.');return rows.map(row=>owned(c,'pms',row));}
 async function choices(session,projectId){
  check(positive(projectId),400,'Pilih proyek PMS.');const c=await context(session);
  pilot?.permitProject(projectId);
  const project=await source(session,c,projectId),emsLink=await readLink(session,c,'ems',projectId),crmLink=await readLink(session,c,'crm',projectId),access=await native(session,c,'ems','/api/my-access');
  let events=await native(session,c,'ems','/api/events'),crmEvents=await native(session,c,'crm','/api/events');
  check(Array.isArray(events)&&Array.isArray(crmEvents),502,'Daftar event tidak valid.');
  if(pilot){
   pilot.validateLinks(project,emsLink,crmLink);
   events=events.filter(event=>event.id===pilot.emsEventId);
   crmEvents=crmEvents.filter(event=>event.id===pilot.crmEventId);
   check(events.length===1&&crmEvents.length===1,409,'Event uji tidak tersedia pada workspace yang dipilih.');
   pilot.validateCrmEvent(crmEvents[0]);
  }
  const eventGrant=await eventSyncGrant(session,c,access,projectId,emsLink?.eventId);
  return{companyId:c.companyId,project,emsLink,crmLink,emsScope:access?.scope??null,emsCanSyncCrm:access?.scope==='WORKSPACE'&&(access.canSyncCrm===true||eventGrant),emsAccount:access?.account||null,emsEvents:events.map(e=>({id:e.id,name:e.name,startAt:e.startAt,endAt:e.endAt,timezone:e.timezone})),crmEvents:crmEvents.map(e=>({id:e.id,name:e.name,dateStart:e.dateStart,dateEnd:e.dateEnd,destination:crmDestination(e.syncDestination??e.destination)})),...(pilot?{manualPilot:true}:{})};
 }
 async function classificationContext(session,input,applying){
  check(!options.isServiceSession?.(session),403,'Penentuan jenis data memerlukan sesi administrator.');
  const keys=applying?['projectId','destination','expectedVersion','reviewHash','expiresAt']:['projectId','destination'];
  check(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===keys.length&&keys.every(k=>Object.hasOwn(input,k))&&positive(input.projectId)&&['COMPANY','PARTICIPANT'].includes(input.destination),400,'Pilih jenis data dan gunakan pemeriksaan terbaru.');
  if(applying)check(positive(input.expectedVersion)&&typeof input.reviewHash==='string'&&/^[a-f0-9]{64}$/.test(input.reviewHash)&&typeof input.expiresAt==='string'&&Number.isFinite(Date.parse(input.expiresAt)),400,'Periksa ulang dampak penentuan jenis data.');
  const company=await context(session),project=await source(session,company,input.projectId),emsLink=await readLink(session,company,'ems',project.id),crmLink=await readLink(session,company,'crm',project.id);
  check(!active.has(company.companyId+'/'+project.id),409,'Tunggu sinkron proyek selesai sebelum menentukan jenis data.');
  check(emsLink&&crmLink&&crmLink.destination==null,409,'Jenis data yang sudah tersimpan tetap digunakan. Muat ulang hubungan proyek.');
  if(applying)check(crmLink.version===input.expectedVersion,409,'Hubungan proyek berubah. Periksa ulang dampaknya.');
  const reverse=owned(company,'crm',await native(session,company,'crm','/api/integrations/tagtog/events/'+crmLink.eventId+'/context'));
  check(reverse.linked===true&&reverse.eventId===crmLink.eventId&&reverse.pmsProjectId===project.id&&reverse.emsEventId===emsLink.eventId&&reverse.pmsDatasetId===company.apps.pms.datasetId&&reverse.emsDatasetId===company.apps.ems.datasetId,409,'Hubungan sumber CRM berbeda. Periksa tautan sebelum menentukan jenis data.');
  if(project.links)check(project.links.crm?.eventId===crmLink.eventId&&project.links.ems?.eventId===emsLink.eventId&&project.links.crm?.datasetId===company.apps.crm.datasetId&&project.links.ems?.datasetId===company.apps.ems.datasetId,409,'Hubungan antar aplikasi berbeda. Muat ulang proyek.');
  const access=await native(session,company,'ems','/api/my-access');emsAccountForSync(access,emsLink,{},false);
  const snapshot=owned(company,'ems',await native(session,company,'ems','/api/integrations/tagtog/events/'+emsLink.eventId+'/snapshot',{signed:true}));check(snapshot.event?.id===emsLink.eventId,409,'Event sumber EMS berubah. Muat ulang proyek.');
  await assertCompany(session,company);return{company,project,crmLink};
 }
 async function classificationPreview(session,input){const c=await classificationContext(session,input,false),result=owned(c.company,'crm',await native(session,c.company,'crm','/api/integrations/tagtog/projects/'+input.projectId+'/classification/preview',{method:'POST',signed:true,body:{destination:input.destination}}));check(result.sourceProjectId===input.projectId&&result.eventId===c.crmLink.eventId&&result.destination===input.destination&&result.version===c.crmLink.version&&typeof result.canApply==='boolean'&&Array.isArray(result.conflicts)&&/^[a-f0-9]{64}$/.test(result.reviewHash||'')&&Number.isFinite(Date.parse(result.expiresAt)),502,'Pemeriksaan jenis data tidak sesuai hubungan proyek.');await assertCompany(session,c.company);return result;}
 async function classificationApply(session,input){const c=await classificationContext(session,input,true),result=owned(c.company,'crm',await native(session,c.company,'crm','/api/integrations/tagtog/projects/'+input.projectId+'/classification/apply',{method:'POST',signed:true,body:{destination:input.destination,expectedVersion:input.expectedVersion,reviewHash:input.reviewHash,expiresAt:input.expiresAt}}));check(result.sourceProjectId===input.projectId&&result.eventId===c.crmLink.eventId&&result.destination===input.destination&&result.version===input.expectedVersion+1&&result.nextAction==='PREVIEW_SYNC',502,'Hasil penentuan jenis data tidak sesuai hubungan proyek.');await assertCompany(session,c.company);return result;}
 async function customers(session,query){const c=await context(session);check(typeof query==='string'&&query.length<=120,400,'Pencarian pelanggan tidak valid.');const response=await native(session,c,'crm','/api/companies/list?search='+encodeURIComponent(query)+'&size=50');check(Array.isArray(response?.items),502,'Daftar pelanggan CRM tidak valid.');return{items:response.items.map(c=>({id:c.id,name:c.name})),total:response.total};}
 const watchKey=(companyId,actorId,projectId)=>companyId+'/'+actorId+'/'+projectId;
 function watchView(watch){return watch?{enabled:watch.enabled,status:watch.status,lastCheckedAt:watch.lastCheckedAt,message:watch.message,intervalSeconds:Math.ceil(autoInterval/1000),jobId:watch.jobId||null}:{enabled:false,status:'OFF',lastCheckedAt:null,message:'Sinkron otomatis belum diaktifkan untuk sesi ini.',intervalSeconds:Math.ceil(autoInterval/1000),jobId:null};}
 async function auto(session,projectId,enabled){check(!pilot,404,'Sinkron otomatis belum diaktifkan.');check(positive(projectId)&&typeof enabled==='boolean',400,'Pilihan sinkron otomatis tidak valid.');const c=await context(session);check(!enabled||!options.backgroundManaged?.(c.companyId,projectId),409,'Sinkron latar belakang sudah aktif. Gunakan pengaturan worker kantor.');const key=watchKey(c.companyId,session.user.id,projectId),existing=watches.get(key);if(!enabled){if(existing){existing.enabled=false;existing.status='OFF';existing.message='Pemeriksaan otomatis dihentikan.';clearInterval(existing.timer);}return watchView(existing);}
  const bound=await source(session,c,projectId);check(bound.links,409,'Simpan hubungan PMS, EMS, dan CRM terlebih dahulu.');const p=await prepare(session,{projectId,ems:{},crm:{},contactLinks:[]},true);check(p.company.companyId===c.companyId,403,'Company akun berubah. Buka kembali penghubung dari kantor yang baru.');check(p.emsLink&&p.crmLink,409,'Simpan hubungan PMS, EMS, dan CRM terlebih dahulu.');check(p.preview.canApply===true,409,'Selesaikan konflik data sebelum menyalakan sinkron otomatis.');if(existing?.enabled&&existing.session===session)return watchView(existing);if(existing){existing.enabled=false;clearInterval(existing.timer);}
  const watch={session,companyId:c.companyId,projectId,enabled:true,status:'WAITING',message:'Memeriksa perubahan setiap 60 detik selama sesi TAGTOG aktif.',lastCheckedAt:null,checking:false,jobId:null};watch.timer=setInterval(()=>autoTick(watch).catch(()=>{}),autoInterval);watch.timer.unref();watches.set(key,watch);return watchView(watch);
 }
 async function autoTick(watch){if(!watch.enabled||watch.checking)return;watch.checking=true;watch.status='CHECKING';watch.lastCheckedAt=new Date(clock()).toISOString();
  try{check(!options.backgroundManaged?.(watch.companyId,watch.projectId),409,'Sinkron latar belakang sudah aktif untuk proyek ini.');const p=await prepare(watch.session,{projectId:watch.projectId,ems:{},crm:{},contactLinks:[]},true);if(!watch.enabled)return;check(p.company.companyId===watch.companyId,403,'Company akun berubah. Aktifkan kembali dari kantor yang baru.');check(p.project.links&&p.emsLink&&p.crmLink,409,'Hubungan proyek memerlukan pemeriksaan ulang.');check(p.preview.canApply===true,409,'Ada kontak mirip atau edit manual yang harus ditinjau.');
   if(p.project.links.sourceHash===p.project.sourceHash&&p.emsLink.sourceHash===p.emsBody.sourceHash&&p.crmLink.sourceHash===p.crmBody.sourceHash){watch.status='WAITING';watch.message='Data sumber belum berubah. Pemeriksaan berikutnya berjalan otomatis.';return;}
   if(active.has(watch.companyId+'/'+watch.projectId)){watch.status='WAITING';watch.message='Menunggu proses sinkronisasi yang sedang berjalan.';return;}
   const plan=await preview(watch.session,{projectId:watch.projectId,ems:{},crm:{},contactLinks:[]});if(!watch.enabled){plans.delete(plan.previewToken);return;}if(plan.companyId!==watch.companyId){plans.delete(plan.previewToken);throw new SyncError(403,'Company akun berubah. Aktifkan kembali dari kantor yang baru.');}const job=await apply(watch.session,plan.previewToken,()=>watch.enabled);watch.status='RUNNING';watch.jobId=job.id;await queues.get(watch.companyId);if(!watch.enabled)return;const result=store.get(watch.companyId,watch.session.user.id,job.id);check(result.status==='SUCCEEDED',409,result.message);watch.status='WAITING';watch.message='Perubahan sumber sudah tersinkron. Pemeriksaan berikutnya tetap aktif.';
  }catch(error){if(!watch.enabled&&watch.status==='OFF')return;watch.enabled=false;watch.status=[401,403,404].includes(error.status)?'PAUSED':'NEEDS_REVIEW';watch.message=error instanceof SyncError?error.message:'Sinkron otomatis berhenti untuk pemeriksaan. Pratinjau ulang sebelum melanjutkan.';clearInterval(watch.timer);}
  finally{watch.checking=false;if(!watch.enabled&&watch.status==='WAITING')watch.status='OFF';}
 }
 async function autoStatus(session,projectId){check(positive(projectId),400,'Pilih proyek PMS.');const c=await context(session);await source(session,c,projectId);return watchView(watches.get(watchKey(c.companyId,session.user.id,projectId)));}
 async function autoCheck(session,projectId){const c=await context(session);check(positive(projectId),400,'Pilih proyek PMS.');const watch=watches.get(watchKey(c.companyId,session.user.id,projectId));check(watch?.enabled,409,'Aktifkan sinkron otomatis untuk proyek ini terlebih dahulu.');await autoTick(watch);return watchView(watch);}
 async function crmMetadata(session,c,eventId,requireSync){
  if(options.allowedCrmEventIds)check(options.allowedCrmEventIds.includes(eventId),403,'Event CRM ini belum diaktifkan untuk sinkronisasi peserta.');
  const metadata=owned(c,'crm',await native(session,c,'crm','/api/integrations/tagtog/events/'+eventId+'/context'));
  check(metadata.eventId===eventId&&typeof metadata.linked==='boolean',502,'Metadata hubungan CRM tidak valid.');
  if(requireSync)check(metadata.canSync===true || (pilot && metadata.canSync===undefined),
   403,'Sinkronisasi memerlukan Admin CRM atau PIC yang ditugaskan untuk event ini.');
  if(metadata.linked)check(positive(metadata.pmsProjectId)&&positive(metadata.emsEventId)&&
   String(metadata.pmsDatasetId).toLowerCase()===c.apps.pms.datasetId.toLowerCase()&&
   String(metadata.emsDatasetId).toLowerCase()===c.apps.ems.datasetId.toLowerCase(),502,'Sumber hubungan CRM berada di namespace lain.');
  return metadata;
 }
 async function crmContext(session,clientId,eventId,requireSync=false){
  const c=await (options.selfServiceSetup&&requireSync?setupContext(session):context(session));check(typeof clientId==='string'&&clientId===c.apps.crm.clientId,403,'Tautan CRM berasal dari company lain. Buka kembali dari CRM kantor Anda.');check(eventId===null||positive(eventId),400,'Pilih event CRM yang valid.');
  if(requireSync)check(positive(eventId)&&!options.isServiceSession?.(session),403,'Pilih event CRM dengan akun kantor pribadi.');
  pilot?.permitCrmEntry({clientId,eventId});
  const result={companyId:c.companyId,clientId,eventId,event:null,projectId:null,returnUrl:c.apps.crm.frontendUrl+'/dashboard/events'+(eventId?'?eventId='+eventId:'')};
  if(eventId){
   const metadata=await crmMetadata(session,c,eventId,requireSync);
   if(requireSync)result.canBindSource=metadata.canBindSource===true;
   if(c.setupAccess)check(metadata.canBindSource===true&&
    (!options.setupCrmEventIds||options.setupCrmEventIds.includes(eventId)),403,'Akun ini memerlukan izin pengaturan untuk event CRM tersebut.');
   const access=options.selfServiceSetup&&requireSync&&metadata.canBindSource===true&&(metadata.linked||c.setupAccess)?
    await readCrmSetup(session,c,eventId):null;
   if(c.setupAccess)check(access?.setupOnly,403,'Akun ini memerlukan izin pengaturan untuk event CRM tersebut.');
   if(access?.setupOnly){
    check(!options.setupCrmEventIds||options.setupCrmEventIds.includes(eventId),403,'Event CRM ini belum diaktifkan untuk pengaturan sumber.');
    result.setupOnly=true;
   }
   const events=await native(session,c,'crm','/api/events');check(Array.isArray(events),502,'Daftar event CRM tidak valid.');const event=events.find(e=>e.id===eventId);check(event,404,'Event CRM tidak ditemukan dalam akses kantor ini.');pilot?.validateCrmEvent(event);result.event={id:event.id,name:event.name};
   if(metadata.linked&&access?.setupOnly){
    check(access.setup?.projectId===metadata.pmsProjectId&&access.setup.emsEventId===metadata.emsEventId,
     403,'Hubungan event berada di luar izin pengaturan yang diberikan.');
    result.projectId=access.setup.projectId;
   }else if(metadata.linked){
    pilot?.permitProject(metadata.pmsProjectId);
    const project=await source(session,c,metadata.pmsProjectId),link=await readLink(session,c,'crm',project.id),ems=await readLink(session,c,'ems',project.id);
    pilot?.validateLinks(project,ems,link);
    check(link?.eventId===eventId&&ems?.eventId===metadata.emsEventId,409,'Hubungan tiga aplikasi berbeda. Periksa kembali sebelum sinkron.');
    if(project.links)check(project.links.crm.eventId===eventId&&project.links.ems.eventId===ems.eventId&&String(project.links.crm.datasetId).toLowerCase()===c.apps.crm.datasetId.toLowerCase()&&String(project.links.ems.datasetId).toLowerCase()===c.apps.ems.datasetId.toLowerCase(),409,'Tautan proyek PMS berbeda. Periksa kembali sebelum sinkron.');
    result.projectId=project.id;
   }
  }
  pilot?.validateCrmContext(result);
  await assertCompany(session,c);return result;
 }
 async function crmSources(session,clientId,eventId){
  const entry=await crmContext(session,clientId,eventId,true);
  if(entry.setupOnly)return {companyId:entry.companyId,eventId,eventName:entry.event.name,linked:entry.projectId!==null,sources:[],setupOnly:true};
  const c=await context(session);
  check(c.companyId===entry.companyId,403,'Kantor aktif sudah berubah.');
  const setupAccess=options.selfServiceSetup?await readCrmSetup(session,c,eventId):null;
  const setup=setupAccess?.setup??null;
  if(setup&&entry.projectId!==null)check(setup.projectId===entry.projectId,409,'Pengaturan sumber berbeda dari hubungan yang tersimpan.');
  const crmLinked=entry.projectId!==null;
  const result={companyId:c.companyId,eventId,eventName:entry.event.name,linked:crmLinked||setup!==null,sources:[]};
  if(setupAccess?.setupOnly){
   check(!options.setupCrmEventIds||options.setupCrmEventIds.includes(eventId),403,'Event CRM ini belum diaktifkan untuk pengaturan sumber.');
   return {...result,setupOnly:true};
  }
  const projectId=setup?.projectId??entry.projectId;
  const projectsToCheck=projectId?[await source(session,c,projectId)]:await projects(session);
  const access=await native(session,c,'ems','/api/my-access');
  const events=await native(session,c,'ems','/api/events');
  check(Array.isArray(events),502,'Daftar event EMS tidak valid.');
  const boundElsewhere=new Set(projectsToCheck.filter(p=>p.links?.crm?.eventId && p.links.crm.eventId!==eventId).map(p=>p.links.ems?.eventId));
  async function forProject(project){
   if(project.links?.crm?.eventId && project.links.crm.eventId!==eventId)return [];
   try{
    const ems=await readLink(session,c,'ems',project.id);
    const crm=await readLink(session,c,'crm',project.id);
    if(crm && crm.eventId!==eventId || Boolean(crm)!==crmLinked)return [];
    if(setup && ems?.eventId!==setup.emsEventId)return [];
    if(project.links && (!ems || !crm || ems.eventId!==project.links.ems?.eventId || crm.eventId!==project.links.crm?.eventId ||
      c.apps.ems.datasetId.toLowerCase()!==String(project.links.ems.datasetId).toLowerCase() ||
      c.apps.crm.datasetId.toLowerCase()!==String(project.links.crm.datasetId).toLowerCase()))return [];
    if(pilot)pilot.validateLinks(project,ems,crm);
    if(!ems && !entry.canBindSource && !pilot)return [];
    const candidates=events.filter(e=>positive(e.id)&&typeof e.name==='string'&&(!ems||e.id===ems.eventId)&&
      (!pilot||e.id===pilot.emsEventId)&&!boundElsewhere.has(e.id));
    if(!candidates.length)return [];
    const grant=await eventSyncGrant(session,c,access,project.id,ems?.eventId,!pilot,eventId);
    const clientAccountId=emsAccountForSync(access,ems,{targetEventId:candidates[0].id},false,grant);
    if(needsSourceCheck(project,ems,crm)){
     const detail=await native(session,c,'ems','/api/events/'+ems.eventId);
     if(!matchesOfficeSource(project,ems,detail)){
      if(projectId)throw new SyncError(409,sourceMismatch);
      return [];
     }
    }
    return candidates.map(e=>({projectId:project.id,projectName:project.name,eventId:e.id,name:e.name,
      clientAccountId,crmClientCompanyId:crm?.crmClientCompanyId??null}));
   }catch(error){
    if(error instanceof SyncError && [403,404].includes(error.status))return [];
    throw error;
   }
  }
  // A project can be visible in PMS without access to its linked data in the other applications.
  for(let offset=0;offset<projectsToCheck.length;offset+=4){
   const rows=await Promise.all(projectsToCheck.slice(offset,offset+4).map(forProject));
   for(const group of rows)result.sources.push(...group);
  }
  await assertCompany(session,c);
  return result;
 }
 const setupRoute=(company,eventId)=>'/api/integrations/tagtog/crm-events/'+company.apps.crm.datasetId.toLowerCase()+'/'+eventId+'/setup';
 function parseCrmSetup(company,eventId,value){
  const response=owned(company,'ems',value);
  check(response.crmEventId===eventId&&(response.setupOnly===undefined||typeof response.setupOnly==='boolean'),
   502,'Pengaturan EMS mengacu pada event CRM lain atau memiliki izin yang tidak valid.');
  const setup=response.setup;
  if(setup===null)return {setup:null,setupOnly:response.setupOnly===true};
  check(setup&&positive(setup.projectId)&&positive(setup.emsEventId)&&positive(setup.version)&&
   Array.isArray(setup.picSubjects)&&setup.picSubjects.length<=100&&setup.picSubjects.every(positive),
   502,'Pengaturan sumber EMS tidak lengkap.');
  return {setup:{...setup,picSubjects:setup.picSubjects.map(String)},setupOnly:response.setupOnly===true};
 }
 async function readCrmSetup(session,company,eventId){
  return parseCrmSetup(company,eventId,await native(session,company,'ems',setupRoute(company,eventId),{signed:true}));
 }
 function validScopedSchedule(event){
  if(!validRegisteredAt(event.startAt)||!validRegisteredAt(event.endAt)||Date.parse(event.endAt)<=Date.parse(event.startAt)||
   typeof event.timezone!=='string'||!event.timezone||event.timezone.length>80)return false;
  try{new Intl.DateTimeFormat('en',{timeZone:event.timezone});return true;}catch{return false;}
 }
 async function setupAuthority(session,clientId,eventId){
  check(options.selfServiceSetup&&!pilot,404,'Pengaturan sumber EMS belum diaktifkan.');
  const company=await setupContext(session);
  check(clientId===company.apps.crm.clientId&&positive(eventId)&&!options.isServiceSession?.(session),403,'Buka pengaturan dari event CRM kantor ini.');
  const metadata=await crmMetadata(session,company,eventId,true);
  if(metadata.canBindSource!==true||options.setupCrmEventIds&&!options.setupCrmEventIds.includes(eventId))return {company,metadata,canSetup:false};
  let value;
  try{
   value=owned(company,'ems',await native(session,company,'ems',setupRoute(company,eventId)+'-sources',{signed:true}));
  }catch(error){
   if(error instanceof SyncError&&error.status===403)return {company,metadata,canSetup:false};
   throw error;
  }
  check(value.crmEventId===eventId&&(value.setupOnly===undefined||typeof value.setupOnly==='boolean')&&Array.isArray(value.sources)&&
   value.sources.every(event=>event&&positive(event.emsEventId)&&typeof event.name==='string'&&(event.projectId===null||positive(event.projectId))),
   502,'Daftar sumber untuk pengaturan tidak valid.');
  const setupOnly=value.setupOnly===true;
  if(company.setupAccess&&!setupOnly)return {company,metadata,canSetup:false};
  if(setupOnly)check(typeof value.allowedPicSubject==='string'&&/^[1-9][0-9]{0,15}$/.test(value.allowedPicSubject)&&
   positive(Number(value.allowedPicSubject))&&value.sources.length<=1&&value.sources.every(event=>positive(event.projectId)&&
   typeof event.projectName==='string'&&event.projectName.trim()&&event.projectName.length<=200&&
   validScopedSchedule(event)),502,'Izin pengaturan sumber EMS tidak lengkap.');
  return {company,metadata,canSetup:true,eligible:value.sources,setupOnly,allowedPicSubject:setupOnly?value.allowedPicSubject:null};
 }
 async function assignedPics(session,company,eventId,allowedPicSubject){
  const value=owned(company,'crm',await native(session,company,'crm','/api/integrations/tagtog/events/'+eventId+'/sync-pics',{signed:true}));
  check(value.eventId===eventId&&Array.isArray(value.pics)&&value.pics.length<=100&&value.pics.every(pic=>positive(pic.userId)&&
   typeof pic.name==='string'&&typeof pic.iamSubject==='string'&&/^[1-9]\d{0,18}$/.test(pic.iamSubject)),502,'Daftar PIC dari CRM tidak valid.');
  return allowedPicSubject?value.pics.filter(pic=>pic.iamSubject===allowedPicSubject):value.pics;
 }
 function settingsView(setup,pics){
  return setup===null?null:{projectId:setup.projectId,emsEventId:setup.emsEventId,
   version:setup.version,picUserIds:pics.filter(pic=>setup.picSubjects.includes(pic.iamSubject)).map(pic=>pic.userId)};
 }
 async function setupChoices(session,company,eventId,metadata,setup,eligible,setupOnly){
  const current=setup??(metadata.linked?{projectId:metadata.pmsProjectId,emsEventId:metadata.emsEventId}:null);
  if(setupOnly){
   const [scoped]=eligible;
   if(!scoped||current&&(current.projectId!==scoped.projectId||current.emsEventId!==scoped.emsEventId))return [];
   const link=await readLink(session,company,'crm',scoped.projectId);
   if(link&&link.eventId!==eventId)return [];
   return [{projectId:scoped.projectId,projectName:scoped.projectName,eventId:scoped.emsEventId,name:scoped.name}];
  }
  const available=current?[await source(session,company,current.projectId)]:await projects(session);
  const linkedProjects=new Set(eligible.filter(event=>event.projectId!==null).map(event=>event.projectId));
  const candidates=[];
  for(let offset=0;offset<available.length;offset+=4){
   const verified=await Promise.all(available.slice(offset,offset+4).map(async project=>{
    if(project.links&&project.links.crm?.eventId!==eventId)return [];
    const link=await readLink(session,company,'crm',project.id);
    if(link&&link.eventId!==eventId)return [];
    if(!link&&!project.links&&linkedProjects.has(project.id)){
     const ems=await readLink(session,company,'ems',project.id);
     const event=eligible.find(e=>e.projectId===project.id && e.emsEventId===ems?.eventId);
     if(!event||!matchesOfficeSource(project,ems,{...event,id:event.emsEventId}))return [];
    }
    return eligible.filter(event=>(!current||current.emsEventId===event.emsEventId)&&
     (event.projectId===null||event.projectId===project.id)&&
     (!project.links?.ems||project.links.ems.eventId===event.emsEventId)&&
     (!linkedProjects.has(project.id)||event.projectId===project.id))
     .map(event=>({projectId:project.id,projectName:project.name,eventId:event.emsEventId,name:event.name}));
   }));
   for(const group of verified)candidates.push(...group);
  }
  return candidates;
 }
 async function crmSetup(session,clientId,eventId){
  const {company,metadata,canSetup,eligible,setupOnly,allowedPicSubject}=await setupAuthority(session,clientId,eventId);
  if(!canSetup)return {companyId:company.companyId,eventId,canSetup:false};
  const [access,pics,events]=await Promise.all([readCrmSetup(session,company,eventId),assignedPics(session,company,eventId,allowedPicSubject),
   native(session,company,'crm','/api/events')]);
  check(access.setupOnly===setupOnly,403,'Izin pengaturan berubah. Buka kembali event CRM.');
  const setup=access.setup;
  check(Array.isArray(events),502,'Daftar event CRM tidak valid.');
  const event=events.find(event=>event.id===eventId);
  check(event,404,'Event CRM tidak ditemukan dalam kantor ini.');
  const sources=await setupChoices(session,company,eventId,metadata,setup,eligible,setupOnly);
  return {companyId:company.companyId,eventId,eventName:event.name,canSetup:true,settings:settingsView(setup,pics),sources,
   pics:pics.map(({userId,name})=>({userId,name})),...(setupOnly?{setupOnly:true}:{})};
 }
 async function saveCrmSetup(session,input){
  const fields=['crmClientId','crmEventId','projectId','emsEventId','expectedVersion','picUserIds'];
  check(input&&Object.keys(input).length===fields.length&&fields.every(field=>Object.hasOwn(input,field)),400,'Pengaturan sumber EMS tidak lengkap.');
  const {crmClientId,crmEventId,projectId,emsEventId,expectedVersion,picUserIds}=input;
  check(typeof crmClientId==='string'&&positive(crmEventId)&&positive(projectId)&&positive(emsEventId)&&
   Number.isSafeInteger(expectedVersion)&&expectedVersion>=0&&Array.isArray(picUserIds)&&picUserIds.length<=100&&
   picUserIds.every(positive)&&new Set(picUserIds).size===picUserIds.length,400,'Sumber, versi atau pilihan PIC tidak valid.');
  const {company,metadata,canSetup,eligible,setupOnly,allowedPicSubject}=await setupAuthority(session,crmClientId,crmEventId);
  check(canSetup,403,'Pengaturan sumber memerlukan Admin CRM dengan izin sumber di EMS.');
  const choice=eligible.find(event=>event.emsEventId===emsEventId&&(event.projectId===null||event.projectId===projectId));
  check(choice&&!eligible.some(event=>event.projectId===projectId&&event.emsEventId!==emsEventId),
   403,'Sumber EMS dan proyek ini tidak tersedia untuk event CRM tersebut.');
  const [access,project,pics,crmLink]=await Promise.all([readCrmSetup(session,company,crmEventId),
   setupOnly?{name:choice.projectName,links:null}:source(session,company,projectId),
   assignedPics(session,company,crmEventId,allowedPicSubject),readLink(session,company,'crm',projectId)]);
  check(access.setupOnly===setupOnly,403,'Izin pengaturan berubah. Buka kembali event CRM.');
  const existing=access.setup;
  check((existing?.version??0)===expectedVersion,409,'Pengaturan sudah berubah. Muat ulang sebelum menyimpan.');
  check(!existing||existing.projectId===projectId&&existing.emsEventId===emsEventId,409,'Sumber yang tersimpan tidak dapat diganti dari pengaturan izin.');
  check(!metadata.linked||metadata.pmsProjectId===projectId&&metadata.emsEventId===emsEventId,409,'Event CRM sudah terhubung ke sumber yang berbeda.');
  check((!crmLink||crmLink.eventId===crmEventId)&&(!project.links||project.links.crm?.eventId===crmEventId&&project.links.ems?.eventId===emsEventId),
   403,'Sumber EMS dan proyek ini tidak tersedia untuk event CRM tersebut.');
  const selected=pics.filter(pic=>picUserIds.includes(pic.userId));
  check(selected.length===picUserIds.length,403,'Salah satu PIC sudah tidak ditugaskan di event ini. Muat ulang daftar PIC.');
  const event=setupOnly?{...choice,id:choice.emsEventId}:await native(session,company,'ems','/api/events/'+emsEventId);
  check(event?.id===emsEventId&&Number.isFinite(Date.parse(event.startAt))&&Date.parse(event.endAt)>Date.parse(event.startAt)&&
   typeof event.timezone==='string'&&event.timezone.trim(),409,'Jadwal atau zona waktu event EMS belum tersedia.');
  const schedule={startAt:new Date(event.startAt).toISOString(),endAt:new Date(event.endAt).toISOString(),timezone:event.timezone};
  const sourceHash=sha(canonical({projectId,name:project.name,schedule,clientAccountId:null}));
  if(!setupOnly&&!crmLink&&!project.links&&choice.projectId!==null){
   const ems=await readLink(session,company,'ems',projectId);
   check(ems?.eventId===emsEventId&&ems.sourceHash===sourceHash,409,sourceMismatch);
  }
  const savedAccess=parseCrmSetup(company,crmEventId,await native(session,company,'ems',setupRoute(company,crmEventId),{
   method:'POST',signed:true,body:{projectId,emsEventId,expectedVersion,picSubjects:selected.map(pic=>pic.iamSubject),
    sourceHash,project:{name:project.name,...schedule}}
  }));
  const saved=savedAccess.setup;
  const unchanged=existing&&existing.picSubjects.length===selected.length&&selected.every(pic=>existing.picSubjects.includes(pic.iamSubject));
  check(savedAccess.setupOnly===setupOnly&&saved&&saved.projectId===projectId&&saved.emsEventId===emsEventId&&
   (saved.version===expectedVersion+1||unchanged&&saved.version===expectedVersion)&&
   saved.picSubjects.length===selected.length&&selected.every(pic=>saved.picSubjects.includes(pic.iamSubject)),
   502,'Konfirmasi penyimpanan pengaturan EMS tidak sesuai.');
  return {companyId:company.companyId,eventId:crmEventId,settings:settingsView(saved,pics)};
 }
 async function backgroundDefinition(session,projectId){
  check(positive(projectId),400,'Pilih proyek PMS yang valid.');const c=await context(session),p=await source(session,c,projectId);check(p.links,409,'Simpan hubungan ketiga aplikasi sebelum mengaktifkan worker.');
  const plan=await prepare(session,{projectId,schedule:null,ems:{targetEventId:p.links.ems.eventId},crm:{targetEventId:p.links.crm.eventId},contactLinks:[]},true);
  check(plan.preview.canApply===true,409,'Selesaikan konflik atau pilihan kontak sebelum mengaktifkan worker.');check(plan.emsLink&&plan.crmLink,409,'Hubungan ketiga aplikasi belum lengkap.');
  return{companyId:c.companyId,sourceProjectId:projectId,pmsDatasetId:c.apps.pms.datasetId,emsDatasetId:c.apps.ems.datasetId,crmDatasetId:c.apps.crm.datasetId,emsEventId:plan.emsLink.eventId,crmEventId:plan.crmLink.eventId,emsAccountId:plan.emsBody.clientAccountId};
 }
 async function enrollBackground(human,serviceSession,definition){
  check(options.isServiceSession?.(serviceSession)&&!options.isServiceSession?.(human),403,'Pemberian akses worker memerlukan admin kantor.');const c=await context(human);check(c.companyId===definition.companyId,403,'Company berubah saat mengatur layanan.');
  for(const app of APPS){const token=await credentials(serviceSession,c,app),result=owned(c,app,await native(human,c,app,'/api/integrations/tagtog/projects/'+definition.sourceProjectId+'/background-access',{method:'POST',signed:true,body:{serviceToken:token}}));check(result.sourceProjectId===definition.sourceProjectId&&positive(result.serviceUserId)&&result.granted===true,502,'Konfirmasi akses layanan tidak valid.');}
 }
 async function backgroundRun(session,expected,guard){
  check(!pilot,404,'Sinkron latar belakang belum diaktifkan.');
  check(options.isServiceSession?.(session),403,'Proses memerlukan identitas layanan.');const c=await context(session);check(expected.companyId===c.companyId&&expected.mode==='SYNC',403,'Scope worker tidak sesuai company.');const projectId=expected.sourceProjectId,key=c.companyId+'/'+projectId;if(active.has(key))return{kind:'BUSY'};
  const project=await source(session,c,projectId);check(project.links&&project.links.crm.eventId===expected.crmEventId&&project.links.ems.eventId===expected.emsEventId&&String(project.links.crm.datasetId).toLowerCase()===expected.crmDatasetId.toLowerCase()&&String(project.links.ems.datasetId).toLowerCase()===expected.emsDatasetId.toLowerCase(),409,'Hubungan proyek berubah. Worker memerlukan pemeriksaan.');
  const input={projectId,schedule:null,ems:{targetEventId:expected.emsEventId,clientAccountId:expected.emsAccountId},crm:{targetEventId:expected.crmEventId},contactLinks:[]},plan=await prepare(session,input);check(plan.emsLink?.eventId===expected.emsEventId&&plan.crmLink?.eventId===expected.crmEventId,409,'Worker hanya memakai hubungan yang sudah lengkap.');check(plan.preview.canApply===true,409,'Selesaikan konflik data atau pilihan kontak sebelum melanjutkan worker.');check(!guard||guard(),409,'Worker sudah dihentikan.');
  if(project.links.sourceHash===project.sourceHash&&plan.emsLink.sourceHash===plan.emsBody.sourceHash&&plan.crmLink.sourceHash===plan.crmBody.sourceHash)return{kind:'NO_CHANGE'};
  const p=await preview(session,input);check(!guard||guard(),409,'Worker sudah dihentikan.');const queued=await apply(session,p.previewToken,guard);await queues.get(c.companyId);const job=store.get(c.companyId,session.user.id,queued.id);
  if(job.status!=='SUCCEEDED'){const error=new SyncError(job.errorCode||500,job.message,{code:job.reasonCode},{retryable:job.retryable,retryAfterMs:job.retryAfterMs});error.jobId=job.id;throw error;}return{kind:'SUCCEEDED',jobId:job.id,counts:job.result?.crm?.counts};
 }
 return{async projectForSync(session,id){check(positive(id),400,'Pilih proyek PMS.');const c=await context(session);return source(session,c,id);},classificationPreview,classificationApply,backgroundDefinition,enrollBackground,backgroundRun,crmContext,crmSources,crmSetup,saveCrmSetup,available(companyId){return !!settings?.companies.some(c=>c.companyId===companyId);},projects,choices,customers,preview,apply,auto,autoStatus,autoCheck,close(){for(const w of watches.values()){w.enabled=false;clearInterval(w.timer);}watches.clear();plans.clear();},async jobs(session){const c=await context(session);return store.list(c.companyId,session.user.id);},async job(session,id){check(uuid(id),400,'ID proses tidak valid.');const c=await context(session);return store.get(c.companyId,session.user.id,id);},async waitForIdle(){await Promise.allSettled([...queues.values()]);}};
}
module.exports={OWNER,SyncError,createNativeSyncClient,settingsFor,runtimeEnvironment,createDataSync,normalizeInput,canonical,sha,validRegisteredAt,registrationBusinessSnapshot};
