'use strict';

const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {createDatabases}=require('./databases.cjs');
const {createApplications}=require('./applications.cjs');

const systems={PMS:'PMS',CRM:'CRM',EMS:'EVENT_ADMIN'};
const secret=()=>crypto.randomBytes(32).toString('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const check=ok=>{if(!ok) throw new Error('Invalid local office configuration');};

function write(file,value) {
  const tmp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});
  fs.renameSync(tmp,file);
}

function createLocalOfficeRunner(config) {
  const {directory,clientsFile,portBase,portalOrigin,iamBaseUrl}=config;
  check([directory,clientsFile].every(file=>path.isAbsolute(file)) &&
    [portalOrigin,iamBaseUrl].every(url=>/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) &&
    Number.isInteger(portBase) && portBase>1024 && portBase<64000);
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const root=fs.realpathSync(path.resolve(__dirname,'../..'))+path.sep;
  for (const file of [directory,clientsFile]) check(!fs.realpathSync(file).startsWith(root));
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(SystemRoot|windir|PATH|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|PROGRAMFILES|ProgramData|TEMP|TMP|APPDATA|LOCALAPPDATA|COMSPEC|OS|PROCESSOR_ARCHITECTURE)$/i.test(key)));
  const db=createDatabases(config.pg,config.iamMigrations,environment);
  const apps=createApplications(config,environment,db.verify,id=>!maintenance(id));
  const installed=new Map();
  const switching=new Map();
  let closed=false;
  const pathFor=(kind,id)=>{
    check(Number.isSafeInteger(id) && id>0);
    return path.join(directory,kind+'-'+id+'.json');
  };
  const maintenance=id=>fs.existsSync(pathFor('maintenance',id));
  // Only one Portal process may write this IAM registry. An interrupted runner may be resumed.
  const lock=clientsFile+'.runner';
  if (fs.existsSync(lock)) {
    const {pid}=read(lock);
    check(Number.isSafeInteger(pid)&&pid>0);
    try { process.kill(pid,0); throw new Error('Local office runner already active'); }
    catch (err) {if(err.code!=='ESRCH') throw err;}
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock,JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});

  function workspace(job,create=false,priorOnly=false) {
    const companyId=job.company.id;
    const file=pathFor('office',companyId);
    const exists=fs.existsSync(file);
    const previous=job.previousApps || [];
    const allocated=[...new Set([...previous,...job.plan.applications])];
    check(exists || (create && !job.mounted && !previous.length && !read(clientsFile).some(c=>c.companyId===companyId)));
    const office=exists ? read(file) : {companyId,ownerId:job.ownerId,code:job.company.code,apps:{},
      keys:{project:secret(),projectRead:secret(),events:secret(),roles:secret(),participants:secret()}};
    check(office.companyId===companyId && office.ownerId===job.ownerId && office.code===job.company.code &&
      previous.every(code=>Object.hasOwn(office.apps,code)) &&
      Object.keys(office.apps).every(code=>{
        const app=office.apps[code];
        const port=portBase+companyId*6+Object.keys(systems).indexOf(code)*2;
        return allocated.includes(code) && Object.hasOwn(systems,code) && app?.baseUrl==='http://127.0.0.1:'+port &&
          app.frontendUrl==='http://127.0.0.1:'+(port+1) && app.clientId===code.toLowerCase()+'-office-'+companyId;
      }));
    const missing=allocated.filter(code=>!Object.hasOwn(office.apps,code));
    if (missing.length) {
      // The file is atomic. Never issue replacement credentials for a workspace
      // that was partially lost or for a client already registered with IAM.
      check(!exists || Object.keys(office.apps).length===previous.length);
      check(!read(clientsFile).some(c=>c.companyId===companyId && missing.some(code=>c.systemCode===systems[code])));
      if (priorOnly) return office;
      check(create && !job.mounted);
      for (const code of missing) {
        check(Object.hasOwn(systems,code));
        const id=code.toLowerCase();
        const port=portBase+companyId*6+Object.keys(systems).indexOf(code)*2;
        check(port<65535);
        office.apps[code]={clientId:id+'-office-'+companyId,secret:secret(),dataset:crypto.randomUUID(),
          db:{name:'tt_'+id+'_'+companyId+'_'+secret().slice(0,16),password:secret()},
          baseUrl:'http://127.0.0.1:'+port,frontendUrl:'http://127.0.0.1:'+(port+1)};
      }
      write(file,office);
    }
    return office;
  }
  function register(office,create,prior) {
    const clients=read(clientsFile),originalLength=clients.length;
    check(Array.isArray(clients));
    for (const [code,app] of Object.entries(office.apps)) {
      const expected={clientId:app.clientId,clientSecret:app.secret,companyId:office.companyId,
        systemCode:systems[code],redirectUri:app.frontendUrl+'/api/tagtog/callback'};
      const matches=clients.filter(c=>c.clientId===app.clientId || c.redirectUri===expected.redirectUri ||
        (c.companyId===office.companyId && c.systemCode===systems[code]));
      if (!matches.length && prior && !prior.includes(code)) {
        if (create) clients.push(expected);
      } else if (!matches.length && create && !prior) clients.push(expected);
      else check(matches.length===1 && !matches[0].sharedOffices &&
        Object.entries(expected).every(([key,value])=>matches[0][key]===value));
    }
    check(clients.filter(c=>c.companyId===office.companyId).every(c=>
      Object.values(office.apps).some(app=>app.clientId===c.clientId)));
    if (clients.length!==originalLength) write(clientsFile,clients);
  }
  function registration(job,priorOnly=false) {
    const office=workspace(job,false,priorOnly);
    register(office,false,priorOnly ? job.previousApps : undefined);
    if (priorOnly) office.apps=Object.fromEntries(job.previousApps.map(code=>[code,office.apps[code]]));
    const instance={companyId:office.companyId,apps:{}};
    for (const [code,{clientId,baseUrl,frontendUrl}] of Object.entries(office.apps)) {
      instance.apps[code.toLowerCase()]={clientId,baseUrl,frontendUrl,callbackUri:frontendUrl+'/api/tagtog/callback'};
    }
    const {PMS,CRM}=office.apps;
    const importSource=PMS && CRM ? {companyId:office.companyId,apps:{
      pms:{clientId:PMS.clientId,apiUrl:PMS.baseUrl,datasetId:PMS.dataset,connectorSecret:office.keys.projectRead},
      crm:{clientId:CRM.clientId,apiUrl:CRM.baseUrl,datasetId:CRM.dataset,connectorSecret:office.keys.project},
    }} : undefined;
    installed.set(office.companyId,office);
    return {instance,importSource};
  }

  async function preflight(codes) {
    check(!closed);
    check(Array.isArray(read(clientsFile)));
    fs.accessSync(directory,fs.constants.W_OK);
    fs.accessSync(path.dirname(clientsFile),fs.constants.W_OK);
    for (const code of codes) {
      check(Object.hasOwn(systems,code));
      for (const file of [config.java[code],config.jars[code],config.frontends[code]]) {
        check(path.isAbsolute(file));
        fs.accessSync(file,fs.constants.R_OK);
      }
      if (code==='EMS') {
        fs.accessSync(path.join(config.emsDist,'index.html'));
        fs.accessSync(path.join(config.frontends.EMS,'office-ems-bff.cjs'));
        fs.accessSync(config.iamMigrations);
      } else fs.accessSync(path.join(config.frontends[code],'node_modules','next','package.json'));
    }
    await db.preflight();
  }
  async function prepare(job,progress) {
    check(!maintenance(job.company.id));
    const additions=job.plan.applications.filter(code=>!job.previousApps?.includes(code));
    await preflight(additions);
    const office=workspace(job,true);
    const result=await Promise.allSettled(additions.map(async code=>{
      progress(code,'starting');
      const app=office.apps[code];
      try {
        await db.create(job.company,code,app);
        await apps.start(office,code);
        if (code==='CRM' && !job.mounted) await db.checkEmptyCrm(app);
        if (code==='EMS') await db.emsRoles(job.company,app);
        // Start the lightweight EMS BFF here. Next dev servers compile on first
        // launch so unused PMS/CRM frontends don't consume memory per office.
        if (code==='EMS') await apps.start(office,code,true);
        progress(code,'connected');
      } catch(error) {
        progress(code,'failed');
        throw error;
      }
    }));
    const error=result.find(r=>r.status==='rejected');
    if (error) throw error.reason;
    check(!closed);
    if (job.previousApps) {
      const prior=installed.get(office.companyId);
      check(prior && job.previousApps.every(code=>prior.apps[code]?.dataset===office.apps[code].dataset));
      // A running API read its peer dataset IDs at startup. Reload only affected
      // backends in this office. Other tenants and the web sessions stay up.
      const changed=job.previousApps.filter(code=>code==='CRM' || additions.includes('CRM'));
      const refresh=apps.refresh(office,changed);
      switching.set(office.companyId,refresh);
      try { await refresh; } finally { switching.delete(office.companyId); }
    }
    check(!closed);
    register(office,true,job.previousApps);
  }
  return {
    portalOrigin,iamBaseUrl,preflight,prepare,registration,maintenance,
    dormant(id,app) {
      const code=app.toUpperCase();
      return !!installed.get(id)?.apps[code] && !apps.started(id,code) && !maintenance(id);
    },
    list:()=>fs.readdirSync(directory).filter(f=>/^job-[1-9]\d*\.json$/.test(f)).map(f=>read(path.join(directory,f))),
    save:job=>write(pathFor('job',job.company.id),job),
    async ensure(id,app,backendOnly) {
      if (switching.has(id)) await switching.get(id);
      const office=installed.get(id),code=app.toUpperCase();
      if (!office) return false;
      check(!maintenance(id));
      check(Object.hasOwn(office.apps,code));
      // CRM calls the office EMS API directly. A cold Portal restart must not
      // require an EMS login just to see the source event dropdown. An offline
      // source must still allow the rest of CRM to open.
      const peers = !backendOnly && code==='CRM' && office.apps.EMS
        ? [apps.start(office,'EMS').catch(()=>{
            if (!closed) process.emitWarning('Local EMS source unavailable for office '+id);
          })] : [];
      await Promise.all([apps.start(office,code),...peers]);
      if (!backendOnly) await apps.start(office,code,true);
      return true;
    },
    close() {
      if (closed) return;
      closed=true;
      apps.close();
      if (fs.existsSync(lock) && read(lock).pid===process.pid) fs.unlinkSync(lock);
    },
  };
}

module.exports={createLocalOfficeRunner};
