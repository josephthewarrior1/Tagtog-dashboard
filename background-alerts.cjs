'use strict';
const crypto=require('node:crypto');
const {BackgroundError}=require('./background-queue.cjs');
const positive=n=>Number.isSafeInteger(n)&&n>0;
const messages={FAILED:'Sinkron berhenti. Periksa layanan dan rencana perubahan sebelum mencoba lagi.',NEEDS_REVIEW:'Data memerlukan peninjauan. Buka penghubung data dan selesaikan konflik sebelum melanjutkan.',PAUSED_ACCESS:'Sinkron dijeda. Periksa akun, akses kantor, paket, dan hubungan aplikasi.',OFF_PENDING:'Jadwal lokal sudah dijeda. Konfirmasi jeda akses layanan masih perlu diselesaikan.'};
function createBackgroundAlerts({store,assertAccess,available,isServiceSession=()=>false}){
 return{async list(session){
  if(isServiceSession(session))throw new BackgroundError(403,'Notifikasi memerlukan sesi pengguna.');
  const companyId=await assertAccess(session),actorId=session?.user?.id;
  if(!positive(companyId)||!positive(actorId))throw new BackgroundError(401,'Masuk kembali ke TAGTOG.');
  if(!available(companyId))return{companyId,userId:actorId,available:false,total:0,items:[]};
  // Personal workflow notices contain no source data; the detail page rechecks native project access.
  const matching=store.forCompany(companyId).filter(row=>row.configuredBy===actorId&&positive(row.projectId)&&Object.hasOwn(messages,row.state)&&(row.enabled===true||row.state==='OFF_PENDING'));
  const items=matching.map(row=>{const changed=row.history?.at(-1)?.at||row.lastCheckedAt||null,at=Number.isFinite(Date.parse(changed))?new Date(changed).toISOString():null;return{id:crypto.createHash('sha256').update([companyId,actorId,row.projectId,row.revision,row.state,at].join('/')).digest('hex'),projectId:row.projectId,state:row.state,message:messages[row.state],changedAt:at};}).sort((a,b)=>(Date.parse(b.changedAt)||0)-(Date.parse(a.changedAt)||0)||a.projectId-b.projectId).slice(0,20);
  if(await assertAccess(session)!==companyId||session.user.id!==actorId)throw new BackgroundError(403,'Kantor atau akun berubah. Muat ulang workspace.');
  return{companyId,userId:actorId,available:true,total:matching.length,items};
 }};
}
module.exports={createBackgroundAlerts};
