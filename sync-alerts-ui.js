(() => {
  'use strict';
  const panel=document.querySelector('#sync-alerts');if(!panel)return;
  const list=document.querySelector('#sync-alert-items'),count=document.querySelector('#sync-alert-count'),status=document.querySelector('#sync-alert-status'),refresh=document.querySelector('#sync-alert-refresh');
  const labels={FAILED:'Sinkron berhenti',NEEDS_REVIEW:'Data perlu ditinjau',PAUSED_ACCESS:'Akses perlu diperiksa',OFF_PENDING:'Konfirmasi jeda'};
  const positive=n=>Number.isSafeInteger(n)&&n>0;
  let identity=null,epoch=0,controller=null,timer=null,closed=false;
  function clear(){clearTimeout(timer);timer=null;controller?.abort();controller=null;panel.hidden=true;list.replaceChildren();count.textContent='';status.textContent='';refresh.disabled=false;}
  function setSession(value){epoch++;clear();identity=value?.available===true&&positive(value.companyId)&&positive(value.userId)?{companyId:value.companyId,userId:value.userId}:null;if(identity&&!closed)load();}
  function render(value){if(value?.companyId!==identity.companyId||value?.userId!==identity.userId||!Array.isArray(value.items)||!Number.isSafeInteger(value.total)||value.total<value.items.length||value.items.length>20)throw new Error('Respons status tidak sesuai workspace.');
    const nodes=value.items.map(item=>{if(!positive(item.projectId)||!Object.hasOwn(labels,item.state)||!/^[0-9a-f]{64}$/.test(item.id||''))throw new Error('Notifikasi sinkron belum dapat dibaca.');const entry=document.createElement('article'),heading=document.createElement('strong'),message=document.createElement('p'),link=document.createElement('a');entry.className='sync-alert-item';heading.textContent=labels[item.state]+' · Proyek PMS #'+item.projectId;message.textContent=String(item.message||'Periksa status pada penghubung data.').slice(0,700);link.href='/integrations#projectId='+item.projectId;link.textContent='Periksa sinkron';entry.append(heading,message,link);return entry;});list.replaceChildren(...nodes);count.textContent=String(value.total);panel.hidden=value.total===0;status.textContent=value.total>nodes.length?'Menampilkan '+nodes.length+' dari '+value.total+' notifikasi.':'';
  }
  async function load(){clearTimeout(timer);timer=null;if(!identity||closed||controller)return;const current=epoch,boundary={...identity},request=new AbortController();let expired=false;const deadline=setTimeout(()=>{expired=true;request.abort();},15000);controller=request;refresh.disabled=true;
    try{const response=await fetch('/api/data-sync/alerts',{credentials:'same-origin',cache:'no-store',redirect:'error',signal:request.signal,headers:{Accept:'application/json'}});const value=await response.json().catch(()=>null);if(current!==epoch||closed||identity?.companyId!==boundary.companyId||identity?.userId!==boundary.userId)return;if(response.status===401||response.status===403){clear();return;}if(!response.ok)throw new Error('Status sinkron belum dapat dimuat.');render(value);
    }catch(error){if(current===epoch&&!closed&&(error.name!=='AbortError'||expired)){list.replaceChildren();count.textContent='';panel.hidden=false;status.textContent='Status sinkron belum dapat dimuat. Muat ulang untuk memeriksa lagi.';}}
    finally{clearTimeout(deadline);if(controller===request)controller=null;if(current===epoch&&!closed&&identity){refresh.disabled=false;timer=setTimeout(load,30000);}}
  }
  function close(){closed=true;epoch++;clear();}
  refresh.addEventListener('click',load);window.addEventListener('pagehide',close);window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
  window.TagtogSyncAlerts=Object.freeze({setSession,close});
})();
