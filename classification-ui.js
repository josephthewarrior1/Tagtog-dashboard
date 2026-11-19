(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.TagtogClassificationUI=api;})(typeof window==='undefined'?null:window,function(){
  'use strict';
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const destinations=new Set(['COMPANY','PARTICIPANT']);
  const label=value=>value==='PARTICIPANT'?'Database Peserta':'Database Perusahaan';
  function create({document,request,getBinding,isLocked,setBusy,onApplied,onError,onChange,now=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout}){
    const $=id=>document.querySelector('#'+id),panel=$('classification-panel'),choice=$('classification-destination'),previewButton=$('classification-preview'),applyButton=$('classification-apply'),accept=$('classification-accept'),output=$('classification-impact'),status=$('classification-status');
    let key=null,revision=0,preview=null,busy=false,closed=false,expiryTimer=null;
    const binding=()=>{const b=getBinding();return b&&positive(b.companyId)&&positive(b.userId)&&positive(b.projectId)&&positive(b.eventId)&&positive(b.version)&&typeof b.datasetId==='string'?b:null;};
    const bindingKey=b=>b?[b.companyId,b.userId,b.datasetId,b.projectId,b.eventId,b.version,b.destination||''].join('/'):null;
    function reset(){revision++;preview=null;accept.checked=false;output.textContent='';status.textContent='';clearTimer(expiryTimer);expiryTimer=null;}
    function current(stamp,expected){return !closed&&stamp===revision&&bindingKey(binding())===expected;}
    function render(){
      const b=binding(),next=bindingKey(b);if(next!==key){key=next;reset();choice.value='';}
      panel.hidden=closed||!b||b.destination!=null;
      const blocked=closed||panel.hidden||busy||isLocked();choice.disabled=blocked;previewButton.disabled=blocked||!destinations.has(choice.value);
      accept.disabled=blocked||preview?.canApply!==true;applyButton.disabled=blocked||!accept.checked||preview?.canApply!==true||Date.parse(preview.expiresAt)<=now();
    }
    function validate(value,b,destination,applying){
      if(!value||value.companyId!==b.companyId||value.datasetId!==b.datasetId||value.sourceProjectId!==b.projectId||value.eventId!==b.eventId||value.destination!==destination||value.version!==b.version+(applying?1:0))throw Error('Hasil penentuan jenis data tidak sesuai akun atau hubungan proyek. Muat ulang proyek.');
      if(applying){if(value.nextAction!=='PREVIEW_SYNC')throw Error('Muat ulang hubungan proyek sebelum melanjutkan.');return;}
      if(typeof value.canApply!=='boolean'||!Array.isArray(value.conflicts)||value.conflicts.length>30||!/^[a-f0-9]{64}$/.test(value.reviewHash||'')||!Number.isFinite(Date.parse(value.expiresAt))||Date.parse(value.expiresAt)<=now()||Date.parse(value.expiresAt)>now()+301000)throw Error('Pemeriksaan jenis data belum dapat digunakan. Periksa ulang dampaknya.');
      const impact=value.impact,counts=['profilesCreated','profilesReused','participantsReassigned','emailsCopied','flagsCopied','removalsCopied'];
      if(!impact||counts.some(k=>!Number.isSafeInteger(impact[k])||impact[k]<0||impact[k]>1000000)||typeof impact.clientCompanyLinkCleared!=='boolean')throw Error('Dampak perubahan belum dapat dibaca. Periksa ulang.');
    }
    function showImpact(value){
      const p=value.impact;
      output.textContent='Tujuan tersimpan: '+label(value.destination)+'.\n'+p.profilesCreated+' profil baru, '+p.profilesReused+' profil digunakan kembali, '+p.participantsReassigned+' hubungan peserta diarahkan ke profil tujuan.\n'+p.emailsCopied+' email, '+p.flagsCopied+' penandaan, dan '+p.removalsCopied+' pembatasan penghapusan disalin.\nProfil sumber tetap tersimpan. ID kehadiran, catatan, dan persetujuan dipertahankan.'+(p.clientCompanyLinkCleared?'\nHubungan pelanggan master pada penghubung dilepas; data perusahaan lama tetap tersimpan.':'');
      status.textContent=value.canApply?'Tinjau dampak di atas, lalu konfirmasi untuk menyimpan jenis data event ini.':value.conflicts.map(c=>String(c?.message||'Data perlu ditinjau.').slice(0,700)).join('\n').slice(0,3000);
      clearTimer(expiryTimer);expiryTimer=setTimer(()=>{preview=null;accept.checked=false;status.textContent='Pemeriksaan kedaluwarsa. Periksa ulang dampaknya.';render();},Math.max(0,Date.parse(value.expiresAt)-now()));
    }
    async function examine(){
      render();const b=binding(),destination=choice.value;if(!b||panel.hidden||busy||isLocked()||!destinations.has(destination))return;
      reset();const stamp=revision,expected=key;busy=true;setBusy(true);render();
      try{const value=await request('/api/data-sync/classification/preview',{method:'POST',body:{projectId:b.projectId,destination}});if(!current(stamp,expected))return;validate(value,b,destination,false);preview=value;showImpact(value);}
      catch(error){if(current(stamp,expected)){preview=null;status.textContent=String(error.message||'Pemeriksaan belum berhasil.').slice(0,700);onError(error);}}
      finally{busy=false;setBusy(false);render();}
    }
    async function save(){
      render();const b=binding(),review=preview;if(!b||panel.hidden||busy||isLocked()||!accept.checked||review?.canApply!==true||Date.parse(review.expiresAt)<=now())return;
      const stamp=revision,expected=key;busy=true;setBusy(true);render();
      try{const value=await request('/api/data-sync/classification/apply',{method:'POST',body:{projectId:b.projectId,destination:review.destination,expectedVersion:review.version,reviewHash:review.reviewHash,expiresAt:review.expiresAt}});if(!current(stamp,expected))return;validate(value,b,review.destination,true);reset();await onApplied(value);}
      catch(error){if(current(stamp,expected)){reset();status.textContent=!Number.isFinite(error.status)||error.status>=500?'Status penentuan jenis data belum terkonfirmasi. Muat ulang proyek untuk melihat jenis yang tersimpan sebelum mencoba lagi.':String(error.message||'Jenis data belum tersimpan. Muat ulang proyek dan periksa lagi.').slice(0,700);onError(error);}}
      finally{busy=false;setBusy(false);render();}
    }
    choice.addEventListener('change',()=>{reset();onChange();render();});accept.addEventListener('change',render);
    previewButton.addEventListener('click',examine);applyButton.addEventListener('click',save);
    render();return{render,examine,save,close(){closed=true;reset();render();}};
  }
  return{create};
});
