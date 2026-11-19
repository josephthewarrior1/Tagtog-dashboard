'use strict';
const {BackgroundError}=require('./background-queue.cjs');
const positive=n=>Number.isSafeInteger(n)&&n>0;
const fields=['companyId','sourceProjectId','pmsDatasetId','emsDatasetId','crmDatasetId','emsEventId','crmEventId','emsAccountId'];
function sameTuple(a,b){return !!a&&!!b&&fields.every(k=>typeof a[k]==='string'?a[k].toLowerCase()===String(b[k]).toLowerCase():a[k]===b[k]);}
function requireValue(value,status,message){if(!value)throw new BackgroundError(status,message);}
function createBackgroundControl({auth,bridge,store,iam,assertAccess}){
 const pending=new Map();
 async function access(session,projectId,{offlineOwner=false}={}){requireValue(positive(projectId),400,'Pilih proyek PMS yang valid.');const companyId=await assertAccess(session),row=store.get(companyId,projectId);try{await bridge.projectForSync(session,projectId);}catch(error){if(!(offlineOwner&&row?.configuredBy===session.user.id&&error.retryable===true))throw error;}return{companyId,row};}
 function view(companyId,projectId){return{available:auth.available(companyId),...store.summary(companyId,projectId)};}
 async function workflows(session,companyId){const identity=auth.publicIdentity(companyId);requireValue(identity.available,503,'Identitas layanan kantor belum disiapkan.');const values=await iam(session,'/api/service/workflows?serviceAccountId='+encodeURIComponent(identity.serviceAccountId));requireValue(Array.isArray(values),502,'Daftar workflow layanan tidak valid.');return values;}
 async function activate(session,companyId,workflowId,enabled,expectedVersion){return iam(session,'/api/service/workflows/'+encodeURIComponent(workflowId)+'/activation',{method:'POST',body:auth.controlBody(companyId,{enabled,expectedVersion})});}
 async function configure(session,projectId,enabled,expectedRevision){requireValue(typeof enabled==='boolean'&&Number.isSafeInteger(expectedRevision)&&expectedRevision>=0,400,'Muat ulang pengaturan worker sebelum menyimpan.');const{companyId,row}=await access(session,projectId,{offlineOwner:!enabled});requireValue(auth.available(companyId),503,'Identitas layanan kantor ini belum disiapkan.');requireValue((row?.revision||0)===expectedRevision,409,'Pengaturan worker sudah diubah. Muat ulang status.');const key=companyId+'/'+projectId;requireValue(!pending.has(key),409,'Pengaturan worker proyek ini sedang disimpan. Tunggu sebentar.');
  const task=(async()=>{if(!enabled){if(!row)return view(companyId,projectId);const local=store.configure(companyId,projectId,{scope:row.scope,enabled:false,expectedRevision,configuredBy:session.user.id});try{const existing=(await workflows(session,companyId)).find(w=>w.id===row.workflowId);requireValue(existing,404,'Workflow layanan tidak ditemukan.');await activate(session,companyId,row.workflowId,false,existing.workflowVersion);store.note(companyId,projectId,local.revision,{state:'OFF',message:'Sinkron latar belakang dihentikan dan akses workflow dijeda.'});}catch(error){store.note(companyId,projectId,local.revision,{state:'OFF_PENDING',message:'Worker lokal dijeda; konfirmasi ke layanan belum selesai. Ulangi jeda.'});throw error;}return view(companyId,projectId);}
   const definition=await bridge.backgroundDefinition(session,projectId),identity=auth.publicIdentity(companyId);requireValue(definition.companyId===companyId,403,'Company berubah saat menyiapkan worker.');
   const {companyId:ignoredCompanyId,...binding}=definition;
   const meta=await iam(session,'/api/service/workflows',{method:'POST',body:auth.controlBody(companyId,{serviceAccountId:identity.serviceAccountId,...binding})});requireValue(meta&&typeof meta.id==='string'&&meta.id===meta.workflowId&&meta.companyId===companyId&&sameTuple(meta.scope,definition),502,'Workflow layanan tidak sesuai sumber dan tujuan.');
   let live=await auth.status(companyId,meta.id),activated=false;
   try{
    // A paused workflow cannot issue setup grants. Activation is not queued locally until enrollment is confirmed.
    if(live.state==='PAUSED'){await activate(session,companyId,meta.id,true,live.workflowVersion);activated=true;live=await auth.status(companyId,meta.id);}
    requireValue(live.state==='SETUP'||live.state==='ACTIVE'&&live.active,403,'Layanan atau paket belum mengizinkan worker.');requireValue(sameTuple(live.scope,definition),409,'Hubungan workflow berubah. Periksa data sebelum melanjutkan.');
    const workerSession=auth.session(companyId,live.scope,{setup:true});await bridge.enrollBackground(session,workerSession,definition);
    if(live.state!=='ACTIVE'){await activate(session,companyId,meta.id,true,live.workflowVersion);activated=true;}
    const confirmed=await auth.status(companyId,meta.id);requireValue(confirmed.active&&confirmed.state==='ACTIVE'&&sameTuple(confirmed.scope,definition),403,'Pengaktifan layanan belum dapat dikonfirmasi.');
    await bridge.auto(session,projectId,false);return{available:true,...store.configure(companyId,projectId,{scope:confirmed.scope,enabled:true,expectedRevision,configuredBy:session.user.id})};
   }catch(error){if(activated){try{const current=await auth.status(companyId,meta.id);await activate(session,companyId,meta.id,false,current.workflowVersion);}catch{ /* Local execution was never enabled; preserve the failed setup for explicit review. */ }}throw error;}
  })();pending.set(key,task);try{return await task;}finally{if(pending.get(key)===task)pending.delete(key);}
 }
 return{async status(session,projectId){const{companyId}=await access(session,projectId,{offlineOwner:true});return view(companyId,projectId);},configure,async checkNow(session,projectId,expectedRevision){const{companyId,row}=await access(session,projectId);requireValue(row?.enabled&&row.revision===expectedRevision,409,'Worker tidak aktif atau pengaturan berubah.');requireValue(['READY','RETRY_WAIT','RUNNING'].includes(row.state),409,'Periksa penyebab worker berhenti, lalu aktifkan kembali.');const live=await auth.status(companyId,row.workflowId);requireValue(live.active&&live.workflowVersion===row.scope.workflowVersion&&live.serviceVersion===row.scope.serviceVersion,403,'Akses layanan berubah. Periksa dan aktifkan kembali worker.');store.requestCheck(companyId,projectId,expectedRevision);return view(companyId,projectId);}};
}
module.exports={createBackgroundControl};
