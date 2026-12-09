(() => {
  'use strict';
  const $=selector=>document.querySelector(selector);
  const entryParams=new URLSearchParams(location.search),entryClient=entryParams.get('crmClientId'),entryEvent=entryParams.has('crmEventId')?positive(entryParams.get('crmEventId')):null;
  const alertParams=new URLSearchParams(location.hash.slice(1)),alertProject=alertParams.size===1&&alertParams.getAll('projectId').length===1&&/^[1-9]\d*$/.test(alertParams.get('projectId')||'')&&Number.isSafeInteger(Number(alertParams.get('projectId')))?String(Number(alertParams.get('projectId'))):null;
  const entrySearch=entryClient?'?'+new URLSearchParams({crmClientId:entryClient,...(entryEvent?{crmEventId:String(entryEvent)}:{})}).toString():'',integrationReturnTo='/integrations'+entrySearch;
  const state={entry:null,session:null,projects:[],project:null,options:null,preview:null,contactLinks:new Map(),customer:null,job:null,auto:null,background:null,backgroundBusy:false,busy:false,needsRefresh:false,revision:0,pollFailures:0};
  const requests=new Set(),backgroundRequests=new Set(),terminal=new Set(['SUCCEEDED','PARTIAL','FAILED','CONFLICT','INTERRUPTED']);
  let pollTimer=null,previewTimer=null,customerTimer=null,autoTimer=null,backgroundTimer=null,customerRevision=0,autoRevision=0,backgroundRevision=0,backgroundFetch=0,bindingRefreshes=0,closed=false;
  const labels={QUEUED:'Menunggu giliran',RUNNING:'Sedang diproses',SUCCEEDED:'Selesai',PARTIAL:'Selesai sebagian',FAILED:'Perlu dicoba lagi',CONFLICT:'Perlu ditinjau',INTERRUPTED:'Proses terhenti'};
  const backgroundLabels={OFF:'Tidak aktif',OFF_PENDING:'Konfirmasi jeda',READY:'Aktif · menunggu pemeriksaan',RUNNING:'Sedang menyinkronkan',RETRY_WAIT:'Menunggu percobaan ulang',PAUSED_ACCESS:'Dijeda · periksa akses',NEEDS_REVIEW:'Perlu ditinjau',FAILED:'Batas percobaan tercapai'};
  const dateTime=value=>value&&Number.isFinite(Date.parse(value))?new Intl.DateTimeFormat('id-ID',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Jakarta'}).format(new Date(value))+' WIB':'Belum ditentukan';
  const dateOnly=value=>/^\d{4}-\d{2}-\d{2}$/.test(String(value||''))?new Intl.DateTimeFormat('id-ID',{dateStyle:'medium',timeZone:'UTC'}).format(new Date(value+'T00:00:00Z')):'Belum ditentukan';
  const activeJob=()=>state.job&&!terminal.has(state.job.status)&&['QUEUED','RUNNING'].includes(state.job.status);
  const workspaceEms=()=>state.options?.emsScope==='WORKSPACE';
  const emsCanWrite=()=>workspaceEms()?state.options.emsCanSyncCrm===true:state.options?.emsAccount?.writable===true&&state.options.emsAccount.memberRole==='CLIENT_ADMIN';
  const backgroundOwnsSync=()=>state.background?.enabled===true||state.background?.state==='OFF_PENDING';
  function positive(value){const number=Number(value);if(!Number.isSafeInteger(number)||number<=0)throw new Error('Pilihan data tidak valid. Muat ulang halaman ini.');return number;}
  function text(value,max=1000){return String(value??'').slice(0,max);}
  function node(tag,attrs={},...children){const element=document.createElement(tag);for(const[key,value]of Object.entries(attrs)){if(value===false||value==null)continue;if(key==='class')element.className=value;else if(key==='value')element.value=value;else if(value===true)element.setAttribute(key,'');else element.setAttribute(key,String(value));}for(const child of children.flat(Infinity))if(child!==null&&child!==undefined&&child!==false)element.append(child instanceof Node?child:document.createTextNode(String(child)));return element;}
  function option(value,label){return node('option',{value:String(value)},text(label,400));}
  function message(value,kind='error'){const target=$('#integration-message');target.textContent=text(value,700);target.className='integration-message '+kind;target.hidden=!value;}
  function stopPoll(){clearTimeout(pollTimer);pollTimer=null;}
  async function api(path,{method='GET',body,requestSet}={}){
    const coldRead=method==='GET'&&/^\/api\/data-sync\/(?:projects|options|crm-context)(?:\?|$)/.test(path);
    const classificationAction=/^\/api\/data-sync\/classification\/(?:preview|apply)$/.test(path);
    const timeout=coldRead||classificationAction?180000:path==='/api/data-sync/preview'?90000:30000;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout);requests.add(controller);requestSet?.add(controller);
    try{
      const response=await fetch(path,{method,credentials:'same-origin',cache:'no-store',redirect:'error',signal:controller.signal,
        headers:{Accept:'application/json',...(method==='POST'?{'Content-Type':'application/json','X-CSRF-Token':state.session?.csrfToken||''}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
      const payload=await response.json().catch(()=>null);
      if(!response.ok){const error=new Error(text(payload?.error?.message||payload?.message||'Permintaan belum berhasil. Muat ulang pilihan dan coba lagi.',600));error.status=response.status;if(response.status===401&&!closed)location.assign('/login?returnTo='+encodeURIComponent(integrationReturnTo));throw error;}
      return payload;
    }catch(error){if(closed)throw error;if(error.name==='AbortError')throw new Error(classificationAction?'Status penentuan jenis data belum terkonfirmasi. Muat ulang proyek untuk melihat jenis yang tersimpan sebelum mencoba lagi.':coldRead?'Persiapan aplikasi kantor belum selesai. Muat ulang proyek untuk melanjutkan.':path==='/api/data-sync/preview'?'Pemeriksaan memerlukan waktu lebih lama. Periksa ulang rencana setelah aplikasi siap.':'Permintaan memerlukan waktu lebih lama. Periksa riwayat sebelum mencoba kembali.');throw error;}
    finally{clearTimeout(timer);requests.delete(controller);requestSet?.delete(controller);}
  }
  const classification=window.TagtogClassificationUI.create({document,request:api,
    getBinding:()=>{const link=state.options?.crmLink;return link&&state.project&&state.session?{companyId:state.session.user.company.id,userId:state.session.user.id,datasetId:link.datasetId,projectId:state.project.id,eventId:link.eventId,version:link.version,destination:link.destination??null}:null;},
    isLocked:()=>state.busy||state.backgroundBusy||Boolean(activeJob())||bindingRefreshes>0||state.needsRefresh,
    setBusy:value=>{state.busy=value;controls();},onError:error=>message(error.message),
    onChange:()=>{state.contactLinks.clear();invalidatePreview();controls();},
    onApplied:async value=>{const id=positive(value.sourceProjectId);await selectProject(String(id));message('Jenis data event tersimpan. Sinkron berikutnya mengikuti pilihan ini. Periksa rencana perubahan untuk melanjutkan sinkron.','success');}
  });
  function invalidatePreview(note='Pilihan berubah. Periksa ulang rencana sebelum menjalankan sinkronisasi.'){
    state.revision++;state.preview=null;clearTimeout(previewTimer);$('#apply-sync').disabled=true;
    if(!$('#sync-preview').hidden)$('#preview-state').textContent=note;$('#preview-expiry').textContent='';
  }
  function controls(){
    const operationLocked=state.busy||state.backgroundBusy||activeJob()||bindingRefreshes>0,locked=operationLocked||state.needsRefresh,backgroundOn=backgroundOwnsSync();
    $('#integration-project').disabled=operationLocked||!state.projects.length;$('#refresh-projects').disabled=operationLocked;
    const pilot=state.options?.manualPilot===true;
    $('#integration-settings').disabled=locked||!state.options;$('#ems-target').disabled=pilot||Boolean(state.options?.emsLink);$('#crm-target').disabled=pilot||Boolean(state.options?.crmLink)||Boolean(state.entry?.eventId);
    $('#crm-destination').disabled=Boolean(state.options?.crmLink)||Boolean($('#crm-target').value);
    $('#customer-search').disabled=Boolean(state.options?.crmLink);$('#crm-customer').disabled=Boolean(state.options?.crmLink);
    const needsClassification=state.options?.crmLink&&state.options.crmLink.destination==null;
    $('#preview-sync').disabled=locked||!state.options||!emsCanWrite()||Boolean(needsClassification)||(workspaceEms()&&!$('#ems-target').value);$('#preview-again').disabled=$('#preview-sync').disabled;
    $('#apply-sync').disabled=locked||!state.preview?.canApply||!Number.isFinite(Date.parse(state.preview.expiresAt))||Date.parse(state.preview.expiresAt)<=Date.now();
    const backgroundPending=autoAllowed()&&(state.background===null||state.background.stale===true);
    $('#auto-sync').disabled=locked||backgroundOn||backgroundPending||$('#auto-sync-panel').hidden||!emsCanWrite();$('#auto-check').disabled=locked||backgroundOn||backgroundPending||!state.auto?.enabled||!emsCanWrite();
    $('#auto-background-note').hidden=!backgroundOn;
    const background=state.background,backgroundLocked=locked||background?.available!==true||background.stale===true||!Object.hasOwn(backgroundLabels,background?.state)||!Number.isSafeInteger(background?.revision)||background.revision<0||!autoAllowed()||!emsCanWrite();
    $('#background-sync').disabled=backgroundLocked||background?.state==='OFF_PENDING';
    $('#background-check').disabled=backgroundLocked||!background?.enabled||!['READY','RETRY_WAIT'].includes(background?.state);
    $('#background-retry').disabled=backgroundLocked||!['OFF_PENDING','PAUSED_ACCESS','NEEDS_REVIEW','FAILED'].includes(background?.state);
    $('#background-refresh').disabled=state.backgroundBusy||$('#background-sync-panel').hidden;
    classification.render();
  }
  function unavailable(copy){
    state.revision++;state.project=null;state.options=null;state.preview=null;state.projects=[];state.job=null;state.auto=null;state.needsRefresh=false;autoRevision++;
    stopPoll();clearTimeout(previewTimer);clearTimeout(customerTimer);clearTimeout(autoTimer);resetBackground();
    $('#integration-loading').hidden=true;$('#integration-content').hidden=true;$('#integration-unavailable').hidden=false;$('#integration-unavailable-copy').textContent=copy;
    classification.render();
    $('#project-summary').replaceChildren();$('#preview-summary').replaceChildren();$('#contact-resolutions').replaceChildren();$('#sync-history').replaceChildren();
  }
  function renderSource(){
    const project=state.project;$('#project-summary').hidden=!project;
    if(!project){$('#project-summary').replaceChildren();$('#rail-project').textContent='Pilih proyek';return;}
    $('#rail-project').textContent=text(project.name||'Proyek PMS #'+project.id,160);
    const description=text(project.description,450);
    const details=node('div',{},node('strong',{},project.name||'Proyek PMS #'+project.id),node('p',{},'PMS #'+project.id+' · '+dateOnly(project.startDate)+' → '+dateOnly(project.endDate)),description?node('p',{},description):null);
    $('#project-summary').replaceChildren(details,node('span',{class:'source-status'},'Sumber: PMS'));
  }
  function targetEvent(){const id=$('#ems-target').value;if(!id)return null;return(state.options?.emsEvents||[]).find(event=>String(event.id)===id)||null;}
  function editableSchedule(){return !workspaceEms()&&Boolean(state.options)&&(!$('#ems-target').value||state.options.emsLink?.managed===true);}
  function setCurrentEventSchedule(event){
    if(!event)return;
    const parts=value=>{const date=Date.parse(value);if(!Number.isFinite(date))return null;const wib=new Date(date+7*3600000).toISOString();return{date:wib.slice(0,10),time:wib.slice(11,23).replace(/\.000$/,'')};};
    const start=parts(event.startAt),end=parts(event.endAt);
    if(start){$('#sync-start-date').value=start.date;$('#sync-start-time').value=start.time;}
    if(end){$('#sync-end-date').value=end.date;$('#sync-end-time').value=end.time;}
  }
  function renderSchedule(prefill=false){
    const event=targetEvent(),editable=editableSchedule();$('#schedule-inputs').hidden=!editable;$('#schedule-existing').hidden=editable;
    for(const id of['sync-start-date','sync-start-time','sync-end-date','sync-end-time']){$('#'+id).disabled=!editable;$('#'+id).required=editable;}
    if(editable){
      if(prefill){for(const id of['sync-start-date','sync-start-time','sync-end-date','sync-end-time'])$('#'+id).value='';if(state.options?.emsLink?.managed===true)setCurrentEventSchedule(event);else{$('#sync-start-date').value=state.project?.startDate||'';$('#sync-end-date').value=state.project?.endDate||'';}}
      $('#schedule-help').textContent=state.options?.emsLink?.managed===true?'Jadwal draf ditampilkan dalam WIB. Zona event tetap '+text(event?.timezone||'UTC',80)+'. Perubahan diperiksa terhadap edit manual sebelum diterapkan.':'Tanggal PMS dapat menjadi awal rencana. Tentukan jam pelaksanaan event sebelum memeriksa perubahan.';
    }else if(workspaceEms()&&!event){
      $('#schedule-existing').replaceChildren();$('#schedule-help').textContent='Pilih event EMS untuk melihat jadwalnya.';
    }else{
      $('#schedule-help').textContent='Event yang dipilih memakai jadwalnya sendiri. Jadwal event lama dipertahankan.';
      $('#schedule-existing').replaceChildren(node('strong',{},event?.name||'Event EMS #'+$('#ems-target').value),node('div',{},dateTime(event?.startAt)+' → '+dateTime(event?.endAt)),node('small',{},event?.timezone?'Zona event: '+text(event.timezone,100):'Jadwal dibaca ulang saat pemeriksaan rencana.'));
    }
    $('#rail-ems').textContent=$('#ems-target').value?'Event EMS #'+$('#ems-target').value:workspaceEms()?'Pilih event EMS':'Event draf baru';$('#rail-crm').textContent=$('#crm-target').value?'Event CRM #'+$('#crm-target').value:'Event CRM baru';
  }
  function renderCustomers(items){
    const select=$('#crm-customer');select.replaceChildren(option('','Tanpa perusahaan pelanggan'));const seen=new Set();
    for(const customer of[state.customer,...items])if(customer&&Number.isSafeInteger(Number(customer.id))&&Number(customer.id)>0&&!seen.has(String(customer.id))){seen.add(String(customer.id));select.append(option(customer.id,customer.name||'Perusahaan CRM #'+customer.id));}
    select.value=state.customer?String(state.customer.id):'';
  }
  async function loadCrmEntry(){
    if(!entryClient)return;
    const entry=await api('/api/data-sync/crm-context'+entrySearch);
    if(entry.companyId!==state.session.user.company.id||entry.clientId!==entryClient||entry.eventId!==entryEvent)throw new Error('Konteks CRM berubah. Buka kembali dari CRM kantor Anda.');
    const back=new URL(entry.returnUrl);if(!['http:','https:'].includes(back.protocol)||back.username||back.password||back.pathname!=='/dashboard/events'||back.hash)throw new Error('Tautan kembali CRM tidak valid.');
    state.entry=entry;$('#crm-entry').hidden=false;$('#crm-return').href=back.href;
    $('#crm-entry-copy').textContent=entry.event?'Event CRM #'+entry.eventId+' · '+text(entry.event.name,200):'Pilih proyek PMS dan periksa hubungan event untuk kantor ini.';
    $('#crm-entry-status').textContent=entry.projectId?'Terhubung dengan proyek PMS #'+entry.projectId+'. Tujuan CRM dipertahankan. Periksa rencana sebelum menjalankan sinkronisasi.':entry.eventId?'Event ini belum memiliki hubungan proyek PMS yang lengkap. Pilih proyek PMS secara eksplisit; event CRM ini tetap menjadi tujuan.':'Hubungan yang sudah tersimpan tetap digunakan saat memilih proyek.';
  }
  function destinationLabel(value){return({PARTICIPANT:'Database Peserta',COMPANY:'Database Perusahaan'})[value]||'Belum dipilih';}
  function renderCrmDestination(){const selected=$('#crm-target').value,bound=state.options?.crmLink,event=state.options?.crmEvents?.find(e=>String(e.id)===selected),value=bound?.destination||event?.destination||'';const field=$('#crm-destination');if(selected||bound)field.value=['COMPANY','PARTICIPANT'].includes(value)?value:'';else field.value='';field.disabled=Boolean(selected||bound);field.required=!selected&&!bound;$('#crm-destination-help').textContent=selected||bound?value?'Jenis '+destinationLabel(value)+' mengikuti event CRM yang sudah dipilih.':bound?'Pilih jenis data pada panel event lama di bawah. Administrator harus meninjau dampaknya sebelum sinkron.':'Jenis data event belum tersedia. Tentukan jenisnya melalui Edit Event di CRM sebelum menyinkronkan.':'Pilih jenis data event baru. Pilihan disimpan untuk event ini dan dipakai sync berikutnya.';}
  function renderOptions(){
    const current=state.options;
    for(const[app,label]of[['ems',workspaceEms()?'Pilih event EMS':'Buat event draf baru'],['crm','Buat event CRM baru']]){
      const select=$('#'+app+'-target'),link=current[app+'Link'],events=current[app+'Events']||[];
      select.replaceChildren(option('',label),...events.map(event=>option(positive(event.id),(event.name||'Event '+app.toUpperCase())+' · #'+event.id)));
      if(app==='crm'&&state.entry?.eventId&&!link){const fixed=state.entry.eventId;if(!events.some(event=>Number(event.id)===fixed))throw new Error('Event CRM asal tidak tersedia. Buka kembali dari CRM.');select.value=String(fixed);}
      if(app==='crm'&&state.entry?.eventId&&link&&link.eventId!==state.entry.eventId)throw new Error('Proyek ini sudah terhubung ke event CRM lain. Pilih proyek yang sesuai.');
      if(link){const id=String(positive(link.eventId));if(!events.some(event=>String(event.id)===id))select.append(option(id,'Event '+app.toUpperCase()+' #'+id+' · sudah terhubung'));select.value=id;}else select.value=app==='crm'&&state.entry?.eventId?String(state.entry.eventId):'';
      if(current.manualPilot)select.value=String(positive(events[0]?.id));
      $('#'+app+'-binding').hidden=!link;
    }
    const account=current.emsAccount;
    $('#ems-target').required=workspaceEms();
    $('#ems-target-help').textContent=workspaceEms()?'Pilih event yang sudah dibuat di EMS untuk dihubungkan ke proyek ini.':'Event baru disimpan sebagai draf. Memilih event lama menghubungkannya dengan proyek ini.';
    $('#ems-account').textContent=workspaceEms()?(emsCanWrite()?'Workspace EMS kantor ini':'Akun ini memerlukan izin sinkron CRM pada workspace EMS.'):account?'Workspace EMS: '+text(account.name||'Akun '+account.id,200)+(emsCanWrite()?'':' · Penghubung proyek memerlukan admin EMS pada akun pelanggan kantor ini.'):'Akun pelanggan EMS belum tersedia. Minta administrator menyiapkan akses EMS.';
    $('#ems-binding-note').hidden=!current.emsLink;$('#ems-binding-note').textContent=current.emsLink?.managed===true?'Event draf dari penghubung data ini akan diperiksa kembali setiap sinkronisasi.':'Tautan yang sudah tersimpan dipertahankan untuk proyek ini.';
    const previousCustomer=state.customer;
    state.customer=current.crmLink?.crmClientCompanyId?{id:positive(current.crmLink.crmClientCompanyId),name:Number(previousCustomer?.id)===Number(current.crmLink.crmClientCompanyId)?previousCustomer.name:'Perusahaan CRM #'+current.crmLink.crmClientCompanyId}:null;
    $('#customer-search').value='';$('#customer-search-status').textContent=current.crmLink?'Pelanggan pada tautan yang sudah tersimpan dipertahankan.':'';
    const customerField=$('#crm-customer').closest('label');
    for(const element of [$('#customer-search').closest('label'),$('#customer-search-status'),customerField,customerField.nextElementSibling])element.hidden=current.manualPilot===true;
    renderCustomers([]);renderSource();renderSchedule(true);renderCrmDestination();controls();
  }
  async function searchCustomers(){
    const query=$('#customer-search').value.trim(),version=++customerRevision,revision=state.revision;
    if(query.length<2){$('#customer-search-status').textContent=query?'Ketik minimal 2 karakter nama pelanggan.':'';return;}
    $('#customer-search-status').textContent='Mencari pelanggan di kantor ini…';
    try{const result=await api('/api/data-sync/customers?search='+encodeURIComponent(query));if(version!==customerRevision||revision!==state.revision||closed)return;
      if(!Array.isArray(result?.items))throw new Error('Daftar pelanggan belum dapat dibaca. Coba cari kembali.');renderCustomers(result.items);
      $('#customer-search-status').textContent=result.items.length?result.items.length+' hasil. Pilih perusahaan pelanggan di bawah.':'Tidak ada pelanggan yang cocok. Ubah kata pencarian atau lanjutkan tanpa pelanggan.';
    }catch(error){if(version===customerRevision)$('#customer-search-status').textContent=error.message;}
  }
  async function selectProject(value){
    invalidatePreview('Proyek berubah. Periksa rencana untuk proyek yang dipilih.');const revision=state.revision;
    $('#crm-destination').value='';state.options=null;state.project=null;state.customer=null;state.auto=null;state.needsRefresh=false;state.contactLinks.clear();customerRevision++;autoRevision++;clearTimeout(customerTimer);clearTimeout(autoTimer);resetBackground();
    $('#auto-sync-panel').hidden=true;$('#auto-sync').checked=false;$('#sync-preview').hidden=true;$('#contact-resolutions').replaceChildren();$('#preview-conflicts').replaceChildren();renderSource();controls();
    $('#ems-target').replaceChildren(option('','Pilih event EMS'));$('#ems-target').required=false;$('#ems-target-help').textContent='';$('#crm-target').replaceChildren(option('','Buat event CRM baru'));renderCustomers([]);$('#customer-search').value='';$('#customer-search-status').textContent='';$('#ems-account').textContent='';$('#ems-binding').hidden=true;$('#crm-binding').hidden=true;$('#ems-binding-note').hidden=true;$('#rail-ems').textContent='Event dan peserta';$('#rail-crm').textContent='Event dan relasi';
    if(!value)return;const id=positive(value);$('#project-loading').textContent='Menyiapkan dan memuat aplikasi kantor untuk proyek ini…';$('#project-loading').hidden=false;message('');
    try{const result=await api('/api/data-sync/options?projectId='+id);if(revision!==state.revision||closed)return;
      if(positive(result.companyId)!==positive(state.session.user.company.id)||positive(result.project?.id)!==id)throw new Error('Kantor atau proyek berubah. Muat ulang halaman sebelum melanjutkan.');
      if(state.entry?.eventId&&result.crmLink&&result.crmLink.eventId!==state.entry.eventId)throw new Error('Proyek ini sudah terhubung ke event CRM lain. Pilih proyek yang sesuai.');
      state.options=result;state.project=result.project;renderOptions();await loadBackgroundStatus();await loadAutoStatus();
    }catch(error){if(revision===state.revision){state.options=null;state.project=null;state.preview=null;renderSource();message(error.message);}}
    finally{if(revision===state.revision){$('#project-loading').hidden=true;controls();}}
  }
  async function loadProjects(keepSelection=false){
    const selected=keepSelection?$('#integration-project').value:state.entry?.projectId?String(state.entry.projectId):alertProject||'';state.busy=true;$('#project-loading').textContent='Menyiapkan dan memuat aplikasi kantor. Proyek akan ditampilkan setelah aplikasi siap…';$('#project-loading').hidden=false;controls();
    try{const projects=await api('/api/data-sync/projects');if(!Array.isArray(projects))throw new Error('Daftar proyek belum dapat dibaca. Muat ulang proyek.');
      state.projects=projects;$('#integration-project').replaceChildren(option('','Pilih proyek PMS'),...projects.map(project=>option(positive(project.id),(project.name||'Proyek PMS')+' · #'+project.id)));$('#projects-empty').hidden=projects.length>0;
      if(selected&&projects.some(project=>String(project.id)===selected)){$('#integration-project').value=selected;await selectProject(selected);}else{$('#integration-project').value='';await selectProject('');}
    }finally{state.busy=false;$('#project-loading').hidden=true;controls();}
  }
  function scheduleInstant(date,time){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(time))throw new Error('Lengkapi tanggal dan jam event dalam WIB.');
    const instant=new Date(date+'T'+time+'+07:00');if(!Number.isFinite(instant.getTime())||new Date(instant.getTime()+7*3600000).toISOString().slice(0,10)!==date)throw new Error('Tanggal atau jam event tidak valid.');return instant.toISOString();
  }
  function requestBody(){
    if(!state.options||!state.project)throw new Error('Pilih proyek PMS terlebih dahulu.');if(workspaceEms()&&!$('#ems-target').value)throw new Error('Pilih event workspace yang sudah dibuat di EMS.');const creatingCrm=!$('#crm-target').value&&!state.options.crmLink,destination=$('#crm-destination').value;if(creatingCrm&&!['COMPANY','PARTICIPANT'].includes(destination))throw new Error('Pilih jenis data pada event CRM baru terlebih dahulu.');let schedule=null;
    if(editableSchedule()){
      const start=scheduleInstant($('#sync-start-date').value,$('#sync-start-time').value),end=scheduleInstant($('#sync-end-date').value,$('#sync-end-time').value);
      if(Date.parse(end)<=Date.parse(start))throw new Error('Waktu selesai harus setelah waktu mulai event.');
      let timezone='Asia/Jakarta';
      if(state.options.emsLink?.managed===true){const event=targetEvent();if(!event)throw new Error('Event terhubung belum dapat dibaca. Muat ulang proyek sebelum memeriksa jadwal.');timezone=event.timezone||'UTC';}
      schedule={startAt:start,endAt:end,timezone};
    }
    return{...(state.entry?{crmEntry:{clientId:state.entry.clientId,eventId:state.entry.eventId}}:{}),projectId:positive(state.project.id),schedule,ems:{targetEventId:$('#ems-target').value?positive($('#ems-target').value):null,clientAccountId:workspaceEms()?null:positive(state.options.emsLink?.clientAccountId||state.options.emsAccount?.id)},crm:{targetEventId:$('#crm-target').value?positive($('#crm-target').value):null,clientCompanyId:state.customer?positive(state.customer.id):null,...(creatingCrm?{destination}:{})},contactLinks:[...state.contactLinks.entries()].map(([sourcePersonKey,contactId])=>({sourcePersonKey,contactId:positive(contactId)}))};
  }
  function counts(value){
    const box=node('div',{class:'preview-counts'}),names={created:'Baru',updated:'Diperbarui',linked:'Ditautkan',sourceRegisteredAtUpdates:'Waktu registrasi diselaraskan',skipped:'Dilewati',noOp:'Sudah sesuai'};
    for(const[key,label]of Object.entries(names)){const number=value?.[key];if(Number.isSafeInteger(number)&&number>=0)box.append(node('span',{},label+': '+number));else if(key==='noOp'&&number===true)box.append(node('span',{},'Sudah sesuai'));}return box.childNodes.length?box:null;
  }
  function renderPreview(preview){
    const actions={CREATE_DRAFT:'Buat event draf baru',LINK_EXISTING:'Hubungkan event yang dipilih',SYNC:'Periksa dan sinkronkan event terhubung'},schedule=preview.ems?.schedule;
    const ems=node('article',{class:'preview-app'},node('span',{class:'app-tag tag-ems'},'EMS'),node('strong',{},actions[preview.ems?.action]||'Hubungkan event dan peserta'),node('p',{},schedule?.name||state.project.name),schedule?node('p',{},dateTime(schedule.startAt)+' → '+dateTime(schedule.endAt)):null,node('p',{},Number.isSafeInteger(preview.ems?.registrationCount)?preview.ems.registrationCount+' peserta diperiksa.':'Data peserta diperiksa pada event pilihan.'),preview.ems?.eventId?node('p',{},'Event EMS #'+preview.ems.eventId):null);
    const crm=node('article',{class:'preview-app'},node('span',{class:'app-tag tag-crm'},'CRM'),node('strong',{},preview.crm?.eventId?'Hubungkan event dan relasi peserta':'Buat event dan relasi peserta'),node('p',{},preview.crm?.eventId?'Event CRM #'+preview.crm.eventId:'Event CRM baru untuk proyek ini.'),node('p',{},'Jenis data: '+destinationLabel(preview.crm?.destination)),node('p',{},'Kontak lama hanya ditautkan melalui pilihan yang Anda periksa.'),counts(preview.crm?.counts));
    $('#preview-summary').replaceChildren(node('div',{class:'preview-columns'},ems,crm));
    const conflicts=Array.isArray(preview.crm?.conflicts)?preview.crm.conflicts:[];
    $('#preview-conflicts').replaceChildren(...(conflicts.length?[node('div',{class:'integration-conflicts'},node('h3',{},'Perlu ditinjau sebelum melanjutkan'),node('ul',{},...conflicts.map(conflict=>node('li',{},text(conflict.message||'Data ini perlu diperiksa kembali.',500)))))]:[]));
    const candidates=Array.isArray(preview.crm?.candidates)?preview.crm.candidates:[];
    $('#contact-resolutions').replaceChildren(...candidates.map((candidate,index)=>{
      const key=typeof candidate.sourcePersonKey==='string'?candidate.sourcePersonKey:null,id='candidate-contact-'+index,contacts=candidate.contacts||[];
      const related=conflicts.filter(conflict=>conflict.sourcePersonKey===key);
      const needsChoice=related.some(conflict=>conflict.code==='CONTACT_MATCH_REQUIRES_LINK');
      const card=node('div',{class:'contact-resolution'},node('h3',{},candidate.email||'Peserta #'+(candidate.registrationId||index+1)));
      if(!contacts.some(contact=>contact.active!==false)){card.append(node('p',{},'Periksa identitas dan email peserta di EMS. Jika peserta memang berbeda, siapkan identitas kontak CRM yang benar dan aktif, lalu periksa ulang rencana.'),node('a',{class:'integration-text-button',href:'/launch/crm',target:'_blank',rel:'noopener noreferrer'},'Buka CRM →'));return card;}
      if(!needsChoice){
        const chosen=key?state.contactLinks.get(key):null,contact=contacts.find(value=>Number(value.id)===Number(chosen));
        card.append(node('p',{},chosen?'Kontak pilihan Anda: '+(contact?.name||'Kontak CRM #'+chosen)+(contact?.email?' · '+contact.email:''):related.length?'Hubungan kontak sudah tersimpan. Tinjau perubahan yang ditandai di atas sebelum melanjutkan.':'Kontak peserta sudah terhubung. Tautan yang tersimpan dipertahankan.'));
        if(chosen){const change=node('button',{class:'integration-text-button',type:'button'},'Ubah pilihan kontak');change.addEventListener('click',()=>{state.contactLinks.delete(key);change.disabled=true;invalidatePreview('Pilihan kontak dilepas. Periksa ulang rencana untuk memilih kontak lainnya.');controls();});card.append(change);}
        return card;
      }
      const select=node('select',{id},option('','Pilih kontak CRM yang benar'),...contacts.map(contact=>{const choice=option(positive(contact.id),(contact.name||'Kontak #'+contact.id)+(contact.email?' · '+contact.email:'')+(contact.active===false?' · tidak aktif':''));choice.disabled=contact.active===false;return choice;}));
      if(key&&state.contactLinks.has(key))select.value=String(state.contactLinks.get(key));select.disabled=!key;
      select.addEventListener('change',()=>{if(!key)return;if(select.value)state.contactLinks.set(key,positive(select.value));else state.contactLinks.delete(key);invalidatePreview('Pilihan kontak berubah. Klik “Periksa ulang rencana” untuk memastikan tautannya.');controls();});
      card.append(node('p',{},'Ada kontak CRM yang mungkin sudah cocok. Pilih sendiri kontak yang benar; pemilihan tidak mengubah data kontak lama.'),node('label',{class:'integration-field',for:id},node('span',{},'Kontak CRM untuk peserta ini'),select));return card;
    }));
    const hasChoices=conflicts.some(conflict=>conflict.code==='CONTACT_MATCH_REQUIRES_LINK');
    $('#preview-state').textContent=preview.canApply===true?'Rencana siap dijalankan. Periksa proyek, jadwal, event tujuan, dan kontak di atas.':hasChoices?'Lengkapi pilihan kontak, lalu periksa ulang rencana.':'Rencana belum dapat dijalankan. Tinjau pesan di atas atau muat ulang pilihan proyek.';
    $('#preview-expiry').textContent=Number.isFinite(Date.parse(preview.expiresAt))?'Berlaku sampai '+dateTime(preview.expiresAt):'';$('#sync-preview').hidden=false;controls();
  }
  async function previewChanges(){
    if(state.busy||activeJob())return;if(!$('#integration-form').reportValidity())return;
    let body;try{body=requestBody();}catch(error){message(error.message);return;}
    state.busy=true;invalidatePreview('Memeriksa rencana perubahan…');const revision=state.revision;controls();message('');$('#preview-sync').textContent='Memeriksa rencana…';
    try{const preview=await api('/api/data-sync/preview',{method:'POST',body});if(revision!==state.revision||closed)return;
      if(typeof preview?.previewToken!=='string'||!Number.isFinite(Date.parse(preview.expiresAt)))throw new Error('Rencana belum dapat dibaca. Periksa kembali sebelum melanjutkan.');
      state.preview=preview;renderPreview(preview);const wait=Math.max(0,Date.parse(preview.expiresAt)-Date.now());previewTimer=setTimeout(()=>{if(state.preview===preview){invalidatePreview('Rencana sudah kedaluwarsa. Periksa ulang rencana sebelum melanjutkan.');controls();}},Math.min(wait,2147483647));$('#sync-preview').scrollIntoView({block:'start',behavior:'auto'});
    }catch(error){message(error.message);}
    finally{state.busy=false;$('#preview-sync').textContent='Periksa rencana perubahan →';controls();}
  }
  function renderJob(job){
    if(job.companyId!=null&&positive(job.companyId)!==positive(state.session.user.company.id))throw new Error('Kantor berubah. Muat ulang halaman untuk melihat proses yang sesuai.');
    state.job=job;$('#sync-job').hidden=false;$('#job-title').textContent=job.status==='SUCCEEDED'?'Data berhasil terhubung':'Proses penghubung data';
    const badge=$('#job-status');badge.textContent=labels[job.status]||'Status perlu dimuat ulang';badge.className='integration-badge '+(job.status==='SUCCEEDED'?'success':activeJob()?'working':'danger');
    const fallback=job.status==='SUCCEEDED'?'Event dan relasi peserta sudah terhubung dengan proyek PMS.':job.status==='PARTIAL'?'Sebagian data sudah terhubung. Periksa ulang rencana untuk melanjutkan dari data yang sudah ada.':job.status==='CONFLICT'?'Ada perubahan yang perlu ditinjau. Muat ulang pilihan dan periksa rencana lagi.':activeJob()?'Proses sedang berjalan. Hasil tiap aplikasi akan ditampilkan di sini.':'Proses perlu ditinjau. Periksa ulang rencana sebelum mencoba kembali.';
    $('#job-message').textContent=text(job.message||fallback,700);const result=job.result||{},parts=[];
    for(const[app,title]of[['ems','EMS'],['crm','CRM'],['pms','PMS']])if(result[app]){const value=result[app],id=app==='pms'?value.projectId:value.eventId;parts.push(node('div',{class:'job-result'},node('strong',{},title),node('p',{},id?(app==='pms'?'Proyek PMS #':'Event '+title+' #')+id:'Tahap sudah diperiksa.'),counts(value.counts)));}
    $('#job-phases').replaceChildren(...(parts.length?[node('div',{class:'job-results'},...parts)]:[]));$('#retry-sync').hidden=!terminal.has(job.status)||job.status==='SUCCEEDED';$('#refresh-job').disabled=false;controls();
  }
  function schedulePoll(id,delay=1600){stopPoll();if(!closed&&activeJob()&&state.job.id===id)pollTimer=setTimeout(()=>pollJob(id),delay);}
  async function refreshProjectBindings(job){
    if(job.status!=='SUCCEEDED'||Number(state.project?.id)!==Number(job.projectId)||closed)return;
    const projectId=positive(job.projectId);invalidatePreview('Hubungan sudah tersimpan. Periksa ulang rencana untuk perubahan berikutnya.');const revision=state.revision;
    state.needsRefresh=true;bindingRefreshes++;$('#sync-preview').hidden=true;$('#project-loading').textContent='Memuat hubungan event terbaru untuk proyek ini…';$('#project-loading').hidden=false;controls();
    try{const result=await api('/api/data-sync/options?projectId='+projectId);if(closed||revision!==state.revision||Number(state.project?.id)!==projectId)return;
      if(positive(result.companyId)!==positive(state.session.user.company.id)||positive(result.project?.id)!==projectId)throw new Error('Kantor atau proyek berubah. Muat ulang halaman.');
      state.options=result;state.project=result.project;state.contactLinks.clear();state.needsRefresh=false;renderOptions();await loadBackgroundStatus();await loadAutoStatus();
    }catch(error){if(revision===state.revision){state.needsRefresh=true;state.options=null;state.preview=null;message('Data sudah terhubung, tetapi pilihan terbaru belum dimuat. Klik “Muat ulang proyek” sebelum melanjutkan. '+error.message);}}
    finally{bindingRefreshes--;if(revision===state.revision)$('#project-loading').hidden=true;controls();}
  }
  async function pollJob(id){
    if(closed||state.job?.id!==id)return;
    try{const job=await api('/api/data-sync/jobs/'+encodeURIComponent(id));if(closed||state.job?.id!==id)return;state.pollFailures=0;renderJob(job);if(activeJob())schedulePoll(id);else{stopPoll();await refreshProjectBindings(job);loadHistory().catch(error=>message(error.message));loadAutoStatus().catch(()=>{});}}
    catch(error){if(closed||state.job?.id!==id)return;state.pollFailures++;$('#job-message').textContent=error.message;if(error.status!==401&&error.status!==403&&state.pollFailures<3)schedulePoll(id,3000);else stopPoll();}
  }
  async function watchJob(id){
    if(typeof id!=='string'||!/^[0-9a-fA-F-]{36}$/.test(id))throw new Error('Riwayat proses tidak valid. Muat ulang riwayat.');
    const job=await api('/api/data-sync/jobs/'+encodeURIComponent(id));stopPoll();state.pollFailures=0;renderJob(job);if(activeJob())schedulePoll(job.id);else{await refreshProjectBindings(job);loadAutoStatus().catch(()=>{});}$('#sync-job').scrollIntoView({block:'start',behavior:'auto'});
  }
  async function applyChanges(){
    if(state.busy||activeJob()||!state.preview?.canApply)return;if(Date.parse(state.preview.expiresAt)<=Date.now()){invalidatePreview('Rencana sudah kedaluwarsa. Periksa ulang rencana.');controls();return;}
    const previewToken=state.preview.previewToken;state.busy=true;invalidatePreview('Rencana sedang dijalankan. Pantau hasil proses di bawah.');controls();message('');
    try{const job=await api('/api/data-sync/apply',{method:'POST',body:{previewToken}});renderJob(job);state.pollFailures=0;if(activeJob())schedulePoll(job.id);else{await refreshProjectBindings(job);await loadAutoStatus();}await loadHistory();$('#sync-job').scrollIntoView({block:'start',behavior:'auto'});}
    catch(error){message(error.message+' Periksa riwayat sebelum menjalankan rencana berikutnya.');await loadHistory().catch(()=>{});}
    finally{state.busy=false;controls();}
  }
  async function loadHistory(){
    const response=await api('/api/data-sync/jobs'),jobs=Array.isArray(response)?response:response?.items;if(!Array.isArray(jobs))throw new Error('Riwayat belum dapat dibaca. Muat ulang riwayat.');
    if(!jobs.length){$('#sync-history').replaceChildren(node('p',{class:'integration-hint'},'Belum ada proses penghubung data untuk akun Anda di kantor ini.'));return;}
    $('#sync-history').replaceChildren(node('div',{class:'history-list'},...jobs.slice(0,30).map(job=>{const button=node('button',{class:'integration-text-button',type:'button'},'Lihat hasil');button.addEventListener('click',()=>watchJob(job.id).catch(error=>message(error.message)));return node('div',{class:'history-row'},node('div',{},node('strong',{},job.projectName||'Proyek PMS #'+job.projectId),node('p',{},job.createdAt?dateTime(job.createdAt):'Proses terakhir pada proyek ini')),node('span',{class:'integration-badge '+(job.status==='SUCCEEDED'?'success':['QUEUED','RUNNING'].includes(job.status)?'working':'danger')},labels[job.status]||'Perlu ditinjau'),button);})));}
  function autoAllowed(){if(workspaceEms()||state.options?.manualPilot)return false;const destination=state.options?.crmLink?.destination||(state.job?.status==='SUCCEEDED'&&Number(state.job.projectId)===Number(state.project?.id)?state.job.result?.crm?.destination:null);return ['COMPANY','PARTICIPANT'].includes(destination)&&Boolean(state.project&&(state.project.links||(state.job?.status==='SUCCEEDED'&&Number(state.job.projectId)===Number(state.project.id))));}
  function resetBackground(){
    backgroundRevision++;backgroundFetch++;clearTimeout(backgroundTimer);backgroundTimer=null;
    for(const request of backgroundRequests)request.abort();backgroundRequests.clear();
    state.background=null;state.backgroundBusy=false;
    $('#background-sync-panel').hidden=true;$('#background-sync').checked=false;$('#background-message').textContent='';
    $('#background-details').hidden=true;$('#background-retry').hidden=true;
    $('#background-history').replaceChildren(node('p',{class:'integration-hint'},'Belum ada aktivitas latar belakang.'));
  }
  function currentBackground(id,version){return !closed&&version===backgroundRevision&&Number(state.project?.id)===id&&autoAllowed();}
  function scheduleBackground(value){
    clearTimeout(backgroundTimer);backgroundTimer=null;
    if(closed||!autoAllowed()||value.available!==true)return;
    const delay=['RUNNING','RETRY_WAIT','OFF_PENDING'].includes(value.state)?5000:value.enabled===true&&value.state==='READY'?15000:0;
    if(delay)backgroundTimer=setTimeout(loadBackgroundStatus,delay);
  }
  function renderBackground(value){
    if(!value||typeof value!=='object')throw new Error('Status latar belakang belum dapat dibaca. Muat ulang status.');
    state.background=value;$('#background-sync-panel').hidden=false;$('#background-sync').checked=value.enabled===true;
    const badge=$('#background-status'),available=value.available===true;
    badge.textContent=available?(backgroundLabels[value.state]||'Status belum tersedia'):'Belum tersedia';
    badge.className='integration-badge '+(['RUNNING','RETRY_WAIT','OFF_PENDING'].includes(value.state)?'working':value.enabled&&value.state==='READY'?'success':['PAUSED_ACCESS','NEEDS_REVIEW','FAILED'].includes(value.state)?'danger':'');
    const fallback=available?(value.state==='OFF_PENDING'?'Jadwal lokal sudah dihentikan, tetapi jeda akses layanan belum terkonfirmasi. Pilih Konfirmasi jeda untuk menyelesaikannya.':value.enabled?'Proyek ini diperiksa oleh layanan latar belakang kantor.':'Aktifkan untuk mengikuti perubahan pada proyek yang sudah terhubung ini.'):'Layanan latar belakang kantor belum disiapkan. Minta administrator menyiapkannya; sinkronisasi manual tetap dapat digunakan.';
    $('#background-message').textContent=text(value.message||fallback,700);$('#background-details').hidden=!available;
    $('#background-next').textContent=value.nextRunAt?dateTime(value.nextRunAt):value.state==='RUNNING'?'Sedang berjalan':'Belum dijadwalkan';
    const attempt=Number.isSafeInteger(value.attempt)&&value.attempt>=0?Math.min(value.attempt,5):0;
    $('#background-attempt').textContent=attempt+' / 5';
    $('#background-last-checked').textContent=value.lastCheckedAt?dateTime(value.lastCheckedAt):'Belum ada';
    $('#background-last-success').textContent=value.lastSuccessAt?dateTime(value.lastSuccessAt):'Belum ada';
    $('#background-retry').hidden=!available||!['OFF_PENDING','PAUSED_ACCESS','NEEDS_REVIEW','FAILED'].includes(value.state);
    $('#background-retry').textContent=value.state==='OFF_PENDING'?'Konfirmasi jeda':'Coba lagi';
    const kinds={ENABLED:'Diaktifkan',DISABLED:'Dihentikan',CHECKED:'Pemeriksaan',CHECKING:'Memeriksa perubahan',RUNNING:'Sinkronisasi dimulai',RETRY_WAIT:'Percobaan ulang dijadwalkan',RETRY_SCHEDULED:'Percobaan ulang dijadwalkan',SUCCEEDED:'Sinkronisasi berhasil',SUCCESS:'Sinkronisasi berhasil',NO_CHANGE:'Data sudah sesuai',PAUSED_ACCESS:'Akses perlu diperiksa',NEEDS_REVIEW:'Data perlu ditinjau',FAILED:'Percobaan dihentikan',RECOVERED:'Dilanjutkan setelah portal dimulai ulang'};
    const history=Array.isArray(value.history)?value.history.slice(0,20):[];
    $('#background-history').replaceChildren(history.length?node('ol',{class:'background-history-list'},...history.map(item=>{
      const countNodes=[];for(const[app,title]of[['pms','PMS'],['ems','EMS'],['crm','CRM']]){const totals=counts(item?.counts?.[app]);if(totals)countNodes.push(node('div',{class:'background-history-counts'},node('span',{},title),totals));}
      if(!countNodes.length){const totals=counts(item?.counts);if(totals)countNodes.push(totals);}
      const attempt=Number.isSafeInteger(item?.attempt)&&item.attempt>0?' · Percobaan '+Math.min(item.attempt,5)+' / 5':'';
      return node('li',{},node('strong',{},kinds[item?.kind]||'Aktivitas sinkronisasi'),node('p',{class:'integration-hint'},(item?.at?dateTime(item.at):'Waktu belum tersedia')+attempt),item?.message?node('p',{class:'background-history-message'},text(item.message,700)):null,...countNodes);
    })):node('p',{class:'integration-hint'},'Belum ada aktivitas latar belakang.'));
    if(backgroundOwnsSync()){clearTimeout(autoTimer);autoTimer=null;autoRevision++;$('#auto-sync').checked=false;}
    controls();
  }
  async function loadBackgroundStatus(){
    clearTimeout(backgroundTimer);backgroundTimer=null;if(!autoAllowed()||closed)return;
    const id=positive(state.project.id),version=backgroundRevision,fetchVersion=++backgroundFetch;
    $('#background-sync-panel').hidden=false;
    try{
      const value=await api('/api/data-sync/background?projectId='+id,{requestSet:backgroundRequests});
      if(!currentBackground(id,version)||fetchVersion!==backgroundFetch)return;
      renderBackground(value);scheduleBackground(value);
    }catch(error){
      if(!currentBackground(id,version)||fetchVersion!==backgroundFetch)return;
      if(state.background)state.background={...state.background,stale:true};
      $('#background-message').textContent=text(error.message+' Muat ulang status sebelum mengubah pengaturan.',700);
      $('#background-status').textContent='Status belum dimuat';controls();
    }
  }
  async function changeBackground(enabled,checkOnly=false){
    const current=state.background;
    if(!autoAllowed()||state.busy||state.backgroundBusy||activeJob()||!emsCanWrite()||current?.available!==true||current.stale===true||!Number.isSafeInteger(current.revision)||current.revision<0)return;
    if(current.state==='OFF_PENDING'&&(enabled!==false||checkOnly))return;
    if(checkOnly&&(!current.enabled||!['READY','RETRY_WAIT'].includes(current.state)))return;
    const id=positive(state.project.id),version=backgroundRevision;clearTimeout(backgroundTimer);backgroundTimer=null;backgroundFetch++;
    for(const request of backgroundRequests)request.abort();backgroundRequests.clear();
    state.backgroundBusy=true;controls();$('#background-message').textContent=checkOnly?'Menjadwalkan pemeriksaan proyek ini…':enabled?'Memeriksa akses dan mengaktifkan sinkron latar belakang…':'Menghentikan sinkron latar belakang proyek ini…';
    try{
      const value=await api('/api/data-sync/background'+(checkOnly?'/check':''),{method:'POST',body:{projectId:id,...(checkOnly?{}:{enabled}),expectedRevision:current.revision},requestSet:backgroundRequests});
      if(!currentBackground(id,version))return;
      renderBackground(value);scheduleBackground(value);
      invalidatePreview('Pengaturan latar belakang berubah. Periksa ulang rencana sebelum menjalankan sinkronisasi manual.');
      await loadAutoStatus();
    }catch(error){
      if(!currentBackground(id,version))return;
      $('#background-sync').checked=current.enabled===true;
      await loadBackgroundStatus();
      if(currentBackground(id,version))$('#background-message').textContent=text(error.message+(error.status===409?' Status terbaru sudah dimuat. Periksa kembali sebelum mencoba lagi.':''),700);
    }finally{if(currentBackground(id,version)){state.backgroundBusy=false;controls();}}
  }
  function renderAuto(value){
    state.auto=value;$('#auto-sync-panel').hidden=false;$('#auto-sync').checked=value.enabled===true&&!backgroundOwnsSync();
    const names={OFF:'Tidak aktif',WAITING:'Menunggu pemeriksaan berikutnya',CHECKING:'Memeriksa perubahan',RUNNING:'Sinkronisasi sedang berjalan',NEEDS_REVIEW:'Perlu ditinjau',PAUSED:'Dijeda'};
    $('#auto-status').textContent=names[value.status]||'Status belum tersedia';$('#auto-message').textContent=text(value.message||(value.enabled?'Perubahan akan diperiksa setiap 60 detik selama sesi TAGTOG aktif.':'Aktifkan setelah Anda selesai memeriksa tautan proyek ini.'),600);
    $('#auto-last-checked').textContent=value.lastCheckedAt?'Terakhir diperiksa '+dateTime(value.lastCheckedAt):'';controls();
  }
  async function loadAutoStatus(){
    clearTimeout(autoTimer);if(!autoAllowed()||closed)return;
    if(backgroundOwnsSync()){renderAuto({enabled:false,status:'OFF',message:'Pengaturan sesi tidak digunakan selama latar belakang kantor aktif atau menunggu konfirmasi jeda.'});return;}
    const id=positive(state.project.id),version=autoRevision;
    try{const value=await api('/api/data-sync/auto?projectId='+id);if(closed||version!==autoRevision||Number(state.project?.id)!==id)return;renderAuto(value);
      if(value.enabled===true)autoTimer=setTimeout(loadAutoStatus,60000);
    }catch(error){if(version===autoRevision){$('#auto-sync-panel').hidden=false;$('#auto-message').textContent=error.message;}}
  }
  async function setAuto(enabled){
    if(!autoAllowed()||state.busy||state.backgroundBusy||backgroundOwnsSync()||state.background===null||state.background.stale===true||activeJob())return;const id=positive(state.project.id);state.busy=true;controls();
    try{const value=await api('/api/data-sync/auto',{method:'POST',body:{projectId:id,enabled}});if(Number(state.project?.id)!==id)return;renderAuto(value);invalidatePreview('Pengaturan sinkron otomatis berubah. Periksa ulang rencana untuk menjalankan perubahan manual.');clearTimeout(autoTimer);if(value.enabled===true)autoTimer=setTimeout(loadAutoStatus,60000);}
    catch(error){$('#auto-sync').checked=state.auto?.enabled===true;$('#auto-message').textContent=error.message;}
    finally{state.busy=false;controls();}
  }
  async function sessionCheck(initial=false){
    const session=await api('/api/session'),previous=state.session?.user?.company?.id,previousUser=state.session?.user?.id;
    if(!session?.dataSync?.available||!session.user?.company){state.session=session;unavailable('Akun kantor ini belum memiliki akses penghubung PMS, EMS, dan CRM. Minta administrator memeriksa paket, hak akses, dan kesiapan aplikasi.');return false;}
    if(previous!=null&&(positive(previous)!==positive(session.user.company.id)||String(previousUser)!==String(session.user.id))){state.session=session;unavailable('Akun atau kantor Anda berubah. Muat ulang halaman untuk membuka data yang sedang digunakan.');return false;}
    state.session=session;$('#integration-profile').replaceChildren(node('strong',{},session.user.fullName||session.user.email),node('small',{},session.user.company.name));$('#integration-company-name').textContent=session.user.company.name;
    if(initial){$('#integration-loading').hidden=true;$('#integration-unavailable').hidden=true;$('#integration-content').hidden=false;}return true;
  }
  $('#integration-project').addEventListener('change',event=>selectProject(event.target.value).catch(error=>message(error.message)));
  $('#ems-target').addEventListener('change',()=>{state.contactLinks.clear();invalidatePreview();renderSchedule(true);controls();});$('#crm-target').addEventListener('change',()=>{state.contactLinks.clear();invalidatePreview();renderSchedule(false);renderCrmDestination();controls();});$('#crm-destination').addEventListener('change',()=>{state.contactLinks.clear();invalidatePreview();controls();});
  for(const id of['sync-start-date','sync-start-time','sync-end-date','sync-end-time'])$('#'+id).addEventListener('input',()=>{invalidatePreview();controls();});
  $('#customer-search').addEventListener('input',()=>{clearTimeout(customerTimer);customerRevision++;customerTimer=setTimeout(searchCustomers,350);});$('#customer-search').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();clearTimeout(customerTimer);searchCustomers();}});
  $('#crm-customer').addEventListener('change',event=>{state.customer=event.target.value?{id:positive(event.target.value),name:event.target.selectedOptions[0].textContent}:null;state.contactLinks.clear();invalidatePreview();controls();});
  $('#integration-form').addEventListener('submit',event=>{event.preventDefault();previewChanges();});$('#preview-again').addEventListener('click',previewChanges);$('#apply-sync').addEventListener('click',applyChanges);
  $('#refresh-projects').addEventListener('click',()=>loadProjects(true).catch(error=>message(error.message)));$('#refresh-history').addEventListener('click',()=>loadHistory().catch(error=>message(error.message)));$('#refresh-job').addEventListener('click',()=>{if(state.job)watchJob(state.job.id).catch(error=>message(error.message));});
  $('#retry-sync').addEventListener('click',()=>{if(!state.job?.projectId)return;const id=String(positive(state.job.projectId));$('#integration-project').value=id;selectProject(id).then(()=>{message('Pilihan terbaru dimuat. Periksa ulang rencana untuk melanjutkan dari data yang sudah terhubung.','success');$('#integration-form').scrollIntoView({block:'start',behavior:'auto'});}).catch(error=>message(error.message));});
  $('#auto-sync').addEventListener('change',event=>setAuto(event.target.checked));$('#auto-check').addEventListener('click',async()=>{if(!autoAllowed()||state.busy||state.backgroundBusy||backgroundOwnsSync()||state.background===null||state.background.stale===true||activeJob())return;const id=positive(state.project.id);state.busy=true;controls();try{renderAuto(await api('/api/data-sync/auto/check',{method:'POST',body:{projectId:id}}));await loadHistory();await loadAutoStatus();}catch(error){$('#auto-message').textContent=error.message;}finally{state.busy=false;controls();}});
  $('#background-sync').addEventListener('change',event=>changeBackground(event.target.checked));
  $('#background-check').addEventListener('click',()=>changeBackground(true,true));
  $('#background-retry').addEventListener('click',()=>changeBackground(state.background?.state!=='OFF_PENDING'));
  $('#background-refresh').addEventListener('click',()=>{if(!state.backgroundBusy)loadBackgroundStatus();});
  window.addEventListener('focus',()=>{if(state.session&&!closed)sessionCheck().then(available=>{if(available&&!state.backgroundBusy)return loadBackgroundStatus();}).catch(error=>message(error.message));});
  window.addEventListener('pagehide',()=>{closed=true;classification.close();stopPoll();clearTimeout(previewTimer);clearTimeout(customerTimer);clearTimeout(autoTimer);resetBackground();for(const request of requests)request.abort();});
  window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
  (async()=>{try{if(!await sessionCheck(true))return;await loadCrmEntry();await Promise.all([loadProjects(),loadHistory()]);}catch(error){$('#integration-loading').hidden=true;if(entryClient)unavailable(error.message);else message(error.message);}})();
})();
