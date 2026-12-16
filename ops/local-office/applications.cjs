'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');

const host='127.0.0.1';
function unused(origin) {
  return new Promise((resolve,reject)=>{
    const socket = net.createServer();
    socket.once('error',reject);
    socket.listen(Number(new URL(origin).port),host,()=>socket.close(resolve));
  });
}

function backend(config,office,code,app) {
  const {portalOrigin,iamBaseUrl,pg} = config;
  const {apps,keys} = office;
  const dbUrl='jdbc:postgresql://127.0.0.1:'+pg.port+'/'+app.db.name;
  const env={
    SERVER_PORT:new URL(app.baseUrl).port,SERVER_ADDRESS:host,
    TAGTOG_SSO_ENABLED:'true', TAGTOG_SSO_CLIENT_ID:app.clientId, TAGTOG_SSO_CLIENT_SECRET:app.secret,
    TAGTOG_SSO_REDIRECT_URI:app.frontendUrl+'/api/tagtog/callback', TAGTOG_COMPANY_ID:String(office.companyId),
    TAGTOG_IAM_BASE_URL:iamBaseUrl,TAGTOG_IAM_ISSUER:iamBaseUrl,
    SPRING_DATASOURCE_URL:dbUrl,SPRING_DATASOURCE_USERNAME:app.db.name,SPRING_DATASOURCE_PASSWORD:app.db.password,
    SPRING_CONFIG_LOCATION:'classpath:/',AWS_EC2_METADATA_DISABLED:'true',
    APP_ADMIN_BOOTSTRAP:'false',APP_DATA_SEED:'false',STORAGE_TYPE:'local',
    TAGTOG_PROJECT_CONNECTOR_ENABLED:String(!!apps.CRM && !!apps.PMS),
    TAGTOG_PROJECT_CONNECTOR_SECRET:code==='EMS' ? keys.events : keys.project,
    TAGTOG_DATASET_ID:app.dataset,
  };
  for (const [name,peer] of Object.entries(apps)) {
    if (name!==code) env['TAGTOG_SYNC_'+name+'_DATASET_ID']=peer.dataset;
  }
  const args=['--server.tomcat.threads.max=8','--server.tomcat.threads.min-spare=1',
    '--spring.datasource.hikari.maximum-pool-size=4','--spring.datasource.hikari.minimum-idle=1',
    '--spring.jpa.open-in-view=false','--spring.jmx.enabled=false','--spring.jpa.show-sql=false'];
  if (code==='PMS') {
    Object.assign(env,{SPRING_PROFILES_ACTIVE:'tagtog-local',TAGTOG_CRM_ADMIN_READ_SECRET:keys.projectRead});
    args.push('--app.kimo.bootstrap.enabled=false','--pms.email.enabled=false','--hermes.api.enabled=false',
      '--tagtog.ai.managed=false','--tagtog.management.enabled=false','--pms.meetings.poll-ms=86400000',
      '--pms.tasks.poll-ms=86400000','--pms.recurrence.poll-ms=86400000','--asset.storage.type=database',
      '--storage.local-dir=./uploads','--app.cors.allowed-origins='+app.frontendUrl+','+portalOrigin);
  } else if (code==='CRM') {
    args.push('--spring.liquibase.contexts=tagtog-empty-office');
    Object.assign(env,{SPRING_PROFILES_ACTIVE:'postgres',STORAGE_LOCALDIR:'./uploads',EMS_INTEGRATION_ENABLED:'false',
      SPRING_TASK_SCHEDULING_ENABLED:'false',TAGTOG_ROLE_MANAGEMENT_ENABLED:'true',
      TAGTOG_ROLE_MANAGEMENT_SECRET:keys.roles,TAGTOG_ROLE_MANAGEMENT_DATASET_ID:app.dataset});
    if (apps.EMS) Object.assign(env,{
      TAGTOG_CRM_ADMIN_EMS_READ_URL:apps.EMS.baseUrl+'/api/integrations/tagtog/crm-admin/ems-read',
      TAGTOG_CRM_ADMIN_READ_SECRET:keys.participants});
  } else {
    Object.assign(env,{
      DATABASE_URL:dbUrl, DB_USERNAME:app.db.name,DB_PASSWORD:app.db.password,
      TAGTOG_IAM_URL:iamBaseUrl,JWT_ISSUER:iamBaseUrl,JWKS_URL:iamBaseUrl+'/.well-known/jwks.json',
      TAGTOG_WORKSPACE_ENABLED:'true',TAGTOG_NATIVE_IDENTITY_LINKS_REQUIRED:'true',
      TAGTOG_EMS_NATIVE_WORKSPACE_ROLES:'true',TAGTOG_EMS_OFFICE_ROLE_MANAGEMENT_ENABLED:'true',
      TAGTOG_CRM_ADMIN_READ_ENABLED:String(!!apps.CRM),
      TAGTOG_CRM_ADMIN_READ_SECRET:apps.CRM ? keys.participants : '', PUBLIC_API_BASE_URL:app.baseUrl,ADMIN_BASE_URL:app.frontendUrl,
      PORTAL_BASE_URL:portalOrigin,CORS_ALLOWED_ORIGINS:app.frontendUrl+','+portalOrigin,
      BREVO_API_KEY:'',BREVO_TEST_API_KEY:'',BREVO_BASE_URL:'http://127.0.0.1:1',BREVO_TEST_BASE_URL:'http://127.0.0.1:1',
      MEDIA_S3_BUCKET:'',MEDIA_S3_ACCESS_KEY:'',MEDIA_S3_SECRET_KEY:'',CLIENT_EXPIRY_CRON:'-',GAMES_PLAY_BASE_URL:app.baseUrl,
    });
    args.push('--spring.main.lazy-initialization=true','--spring.data.jpa.repositories.bootstrap-mode=lazy',
      '--ems.email.scheduler.initial-delay-ms=86400000','--ems.email.scheduler.interval-ms=86400000',
      '--ems.print-relay.sweep-interval-ms=86400000','--springdoc.api-docs.enabled=false','--springdoc.swagger-ui.enabled=false');
  }
  // Small, synthetic office databases only. Return unused heap after schema
  // initialization instead of retaining a startup-sized heap in every JVM.
  return {env,bin:config.java[code],args:['-Xms28m','-Xmx160m','-Xss512k','-XX:ReservedCodeCacheSize=48m',
    ...(code==='EMS'?['-XX:NewRatio=4']:[]),
    '-XX:MinHeapFreeRatio=12','-XX:MaxHeapFreeRatio=30','-XX:-ShrinkHeapInSteps',
    '-XX:+UseSerialGC','-XX:ActiveProcessorCount=2','-XX:TieredStopAtLevel=1','-Dfile.encoding=UTF-8',
    '-jar',config.jars[code],...args]};
}

function frontend(config,office,code,app) {
  const callback=app.frontendUrl+'/api/tagtog/callback';
  const env={NODE_ENV:'development',NEXT_TELEMETRY_DISABLED:'1',NEXT_DISABLE_SOURCEMAPS:'true',
    NEXT_PUBLIC_TAGTOG_SSO_ENABLED:'true',NEXT_PUBLIC_TAGTOG_ROLE_MANAGEMENT_ENABLED:'true',
    NEXT_PUBLIC_TAGTOG_MANAGED_USERS:'true',TAGTOG_CLIENT_ID:app.clientId,TAGTOG_PORTAL_URL:config.portalOrigin,
    API_BASE_URL:app.baseUrl,TAGTOG_COMPANY_ID:String(office.companyId),RAYON_NUM_THREADS:'2',
    UV_THREADPOOL_SIZE:'2',npm_config_offline:'true',LOCAL_APP_ORIGIN:app.frontendUrl,
    NEXT_FONT_GOOGLE_MOCKED_RESPONSES:path.join(__dirname,'offline-fonts.cjs')};
  // The handoff is same-origin on Next. The PMS client calls the office API directly.
  if (code==='PMS') Object.assign(env,{NEXT_PUBLIC_API_BASE_URL:app.baseUrl,PMS_TAGTOG_CALLBACK_URL:callback});
  else if (code==='CRM') env.CRM_TAGTOG_CALLBACK_URL=callback;
  else Object.assign(env,{EMS_SSO_CLIENT_SECRET:app.secret,LOCAL_IAM_URL:config.iamBaseUrl,EMS_WEB_DIR:config.emsDist});
  return {env,bin:process.execPath,args:['--max-old-space-size=1180',path.join(__dirname,'web.cjs'),code,config.frontends[code]]};
}

function createApplications(config,environment,verify,available=()=>true) {
  const children=new Map();
  let closed=false;

  async function launch(office,code,web,key) {
    const app=office.apps[code], origin=web ? app.frontendUrl : app.baseUrl;
    if (!web) await verify({id:office.companyId},code,app);
    await unused(origin);
    if (closed) throw new Error('Runner closed');
    if (!available(office.companyId)) throw new Error('This office is undergoing maintenance');
    const {bin,args,env}=web ? frontend(config,office,code,app) : backend(config,office,code,app);
    const cwd=path.join(config.directory,app.db.name,web?'web':'api');
    fs.mkdirSync(cwd,{recursive:true,mode:0o700});
    const log=fs.openSync(path.join(cwd,'service.log'),'w',0o600);
    let child;
    try { child=spawn(bin,args,{cwd,windowsHide:true,stdio:['ignore',log,log],env:{...environment,...env}}); }
    finally { fs.closeSync(log); }
    children.get(key).process=child;
    let failed=false;
    const stopped=()=>{
      failed=true;
      if (children.get(key)?.process===child) children.delete(key);
    };
    child.once('exit',stopped);
    child.once('error',stopped);
    const route=web ? '/__local_office_ready' : code==='EMS' ? '/actuator/health' : '/api/auth/me';
    const end=Date.now()+90000;
    while (!failed && !closed && Date.now()<end) {
      try {
        const r=await fetch(origin+route,{redirect:'error',signal:AbortSignal.timeout(1600)});
        const ready = web ? r.status===204 : code==='EMS' ? r.ok && (await r.json()).status==='UP' : [401,403].includes(r.status);
        if (!r.bodyUsed) await r.body?.cancel();
        if (ready && !failed) return;
      } catch { /* Initializing the native schema. */ }
      await delay(450);
    }
    if (!failed) child.kill();
    throw new Error('Local application did not start');
  }
  function start(office,code,web=false) {
    if (closed) return Promise.reject(new Error('Runner closed'));
    const key=office.companyId+'-'+code+(web?'-web':'-api');
    if (!children.has(key)) {
      const entry={};
      children.set(key,entry);
      entry.ready=launch(office,code,web,key).catch(error=>{
        if (children.get(key)===entry) children.delete(key);
        throw error;
      });
    }
    return children.get(key).ready;
  }
  async function stop(key) {
    const entry=children.get(key);
    if (!entry) return false;
    await entry.ready.catch(()=>{});
    if (children.get(key)!==entry) return false;
    const child=entry.process;
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Local application did not stop')),12000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});
      if (!child.kill()) { clearTimeout(timer); reject(new Error('Unable to pause local application')); }
    });
    return true;
  }
  async function refresh(office,codes) {
    for (const code of codes) {
      if (await stop(office.companyId+'-'+code+'-api')) await start(office,code);
    }
  }
  function close() {
    closed=true;
    for (const {process:child} of children.values()) child?.kill();
  }
  return {start,close,refresh,started:(id,code)=>children.has(id+'-'+code+'-api')};
}

module.exports={createApplications};
