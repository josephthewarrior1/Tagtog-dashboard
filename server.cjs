'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {createDataSync,settingsFor,SyncError}=require('./company-sync.cjs');
const {parseCrmHandoff}=require('./crm-handoff.cjs');
const {serviceSettingsFor,createServiceAuth}=require('./service-auth.cjs');
const {BackgroundError,createBackgroundStore,createBackgroundWorker}=require('./background-queue.cjs');
const {createBackgroundControl}=require('./background-control.cjs');
const {createBackgroundAlerts}=require('./background-alerts.cjs');
const {createAiQuotaService,AiQuotaError}=require('./ai-quota.cjs');
const {createAiHttp,AiHttpError}=require('./ai-http.cjs');
function crmHandoff(url,required=false){try{return parseCrmHandoff(url,required);}catch(error){throw new HttpError(400,error.message);}}

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const officeStaffRoute = /^\/api\/office\/staff(?:\/([1-9]\d*)\/(status|package-access))?$/;
const packageAccessCodes = new Set(['CRM','PMS','EMS']);
const normalizeEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validLookupEmail = value => value.length <= 320 && /^[^\s@\u0000-\u001f\u007f-\u009f]+@[^\s@\u0000-\u001f\u007f-\u009f]+\.[^\s@\u0000-\u001f\u007f-\u009f]+$/u.test(value);
const isOfficeAdmin = user => user?.status === 'ACTIVE' && activeCompany(user) !== null && user.officeAdmin === true;
function readPackageAccess(value) {
  const mode=value?.mode, applications=value?.applications;
  if (!['FOLLOW_PACKAGE','RESTRICTED'].includes(mode)||!Array.isArray(applications)
      || applications.some(code=>!packageAccessCodes.has(code))||new Set(applications).size!==applications.length
      || (mode==='FOLLOW_PACKAGE'&&applications.length!==0)) {
    throw new HttpError(400,'Pilih aturan akses aplikasi akun yang valid.');
  }
  return {mode,applications:[...applications].sort()};
}
function validatedStaffCreation(result) {
  const {limit,used,remaining}=result||{};
  if (!Number.isSafeInteger(used)||used<0 || (limit===null
    ? remaining!==null
    : !Number.isSafeInteger(limit)||limit<0||limit>100000||remaining!==Math.max(0,limit-used))) {
    throw new HttpError(502,'IAM belum mengonfirmasi jumlah akun kantor.');
  }
  return {limit,used,remaining};
}
function readCompanyWithOwner(body) {
  const {company,owner}=body;
  if (Object.keys(body).sort().join(',')!=='company,owner' || !company || !owner ||
      Object.keys(company).sort().join(',')!=='code,name,status' ||
      Object.keys(owner).sort().join(',')!=='email,fullName,password') {
    throw new HttpError(400,'Isi data kantor dan akun owner pertama.');
  }
  const code=typeof company.code==='string' ? company.code.trim() : '';
  const name=typeof company.name==='string' ? company.name.trim() : '';
  const email=normalizeEmail(owner.email);
  const fullName=typeof owner.fullName==='string' ? owner.fullName.trim() : '';
  const {password}=owner;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(code) || !name || name.length>160 || company.status!=='ACTIVE') {
    throw new HttpError(400,'Periksa nama dan kode kantor baru.');
  }
  if (!validLookupEmail(email) || !fullName || fullName.length>160 ||
      typeof password!=='string' || !password.trim() || password.length<8 || Buffer.byteLength(password)>72) {
    throw new HttpError(400,'Periksa nama, email, dan password awal owner. Gunakan 8 karakter atau lebih dengan ukuran maksimal 72 byte.');
  }
  return {company:{code:code.toUpperCase(),name,status:'ACTIVE'},owner:{email,fullName,password}};
}

const randomId = () => crypto.randomBytes(32).toString('base64url');
const json = (res, status, data) => {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
};
const redirect = (res, destination) => {
  res.writeHead(303, {Location:destination,'Cache-Control':'no-store'}); res.end();
};
const cookieValue = request => {
  const cookies = String(request.headers.cookie || '').split(';').map(item => item.trim());
  const entry = cookies.find(item => item.startsWith('tagtog_session='));
  return entry ? entry.slice('tagtog_session='.length) : '';
};
function safeReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\r\n]/.test(value)) return '/';
  try { const parsed = new URL(value, 'http://tagtog.invalid'); return parsed.origin === 'http://tagtog.invalid' ? parsed.pathname + parsed.search : '/'; }
  catch { return '/'; }
}
function validateSsoRequest(url, config) {
  const expected = ['client_id','redirect_uri','code_challenge','code_challenge_method','state'];
  for (const key of expected) if (url.searchParams.getAll(key).length !== 1) throw new HttpError(400,'Incomplete sign-in request. Start again from your application.');
  const clientId = url.searchParams.get('client_id');
  const redirectUri = url.searchParams.get('redirect_uri');
  const challenge = url.searchParams.get('code_challenge');
  const state = url.searchParams.get('state');
  const clients = config.applicationCatalog || applicationCatalog(config);
  const client = clients.find(item => item.clientId === clientId);
  if (!client || redirectUri !== client.callbackUri || url.searchParams.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new HttpError(400,'The application sign-in request is not valid. Start again from your application.');
  return {clientId,redirectUri,companyId:client.companyId,appId:client.id,codeChallenge:challenge,codeChallengeMethod:'S256',state};
}
function applicationCatalog(config) {
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const origin=value=>{const parsed=new URL(value);if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.pathname!=='/'||parsed.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))throw new Error('Invalid company application address');return parsed.origin;};
  if(!positive(config.companyId))throw new Error('Configure the original company ID');
  const original={companyId:config.companyId,apps:{pms:{clientId:config.ssoClientId,baseUrl:config.pmsBaseUrl,frontendUrl:config.pmsFrontendUrl,callbackUri:config.pmsCallbackUri},...(config.crmEnabled===true?{crm:{clientId:config.crmSsoClientId,baseUrl:config.crmBaseUrl,frontendUrl:config.crmFrontendUrl,callbackUri:config.crmCallbackUri}}:{}),...(config.emsEnabled===true?{ems:{clientId:config.emsSsoClientId,baseUrl:config.emsBaseUrl,frontendUrl:config.emsFrontendUrl,callbackUri:config.emsCallbackUri}}:{})}};
  if(config.companyInstances!==undefined&&!Array.isArray(config.companyInstances))throw new Error('Invalid company application catalog');
  const companies=new Set(),clients=new Set(),addresses=new Set([config.portalOrigin,config.iamBaseUrl]),rows=[];
  for(const company of [original,...(config.companyInstances||[])]){
    if(!company||!positive(company.companyId)||companies.has(company.companyId)||!company.apps||typeof company.apps!=='object'||Array.isArray(company.apps))throw new Error('Duplicate or invalid company application catalog');
    companies.add(company.companyId);
    for(const [id,app] of Object.entries(company.apps)){
      if(!['pms','crm','ems'].includes(id)||!app||typeof app.clientId!=='string'||!app.clientId.match(/^[A-Za-z0-9_-]{1,80}$/)||clients.has(app.clientId))throw new Error('Duplicate or invalid company application client');
      const baseUrl=origin(app.baseUrl),frontendUrl=origin(app.frontendUrl);
      if(baseUrl===frontendUrl||addresses.has(baseUrl)||addresses.has(frontendUrl)||app.callbackUri!==frontendUrl+'/api/tagtog/callback')throw new Error('Company application storage endpoints or callback overlap');
      clients.add(app.clientId);addresses.add(baseUrl);addresses.add(frontendUrl);
      rows.push(Object.freeze({id,companyId:company.companyId,clientId:app.clientId,baseUrl,frontendUrl,callbackUri:app.callbackUri}));
    }
  }
  return Object.freeze(rows);
}
async function readJson(request,limit=16384) {
  if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw new HttpError(415,'Use a JSON request.');
  let bytes=0; const chunks=[];
  for await (const chunk of request) { bytes+=chunk.length; if (bytes>limit) throw new HttpError(413,'Request is too large.'); chunks.push(chunk); }
  try { const value=JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value!=='object' || Array.isArray(value)) throw new Error(); return value; }
  catch { throw new HttpError(400,'Invalid request.'); }
}
function roleCodes(user) { return (user?.roles || []).map(role => typeof role==='string'?role:role.code); }
function isAdmin(user) { return user?.platformAdmin===true && user.company==null && roleCodes(user).includes('SUPER_ADMIN'); }
function activeCompany(user) {const company=user?.company;return Number.isSafeInteger(company?.id)&&company.id>0&&company.status==='ACTIVE'?company.id:null;}

function createPortalServer(options={}) {
  const config={
    root:__dirname, portalOrigin:'http://127.0.0.1:4180', iamBaseUrl:'http://127.0.0.1:8181',
    pmsBaseUrl:'http://127.0.0.1:8182', pmsFrontendUrl:'http://127.0.0.1:8184',
    pmsCallbackUri:'http://127.0.0.1:8184/api/tagtog/callback', ssoClientId:'pms-local',
    crmEnabled:false, crmBaseUrl:'http://127.0.0.1:8186', crmFrontendUrl:'http://127.0.0.1:8188',
    crmCallbackUri:'http://127.0.0.1:8188/api/tagtog/callback', crmSsoClientId:'crm-local',
    emsEnabled:false, emsBaseUrl:'http://127.0.0.1:8189', emsFrontendUrl:'http://127.0.0.1:8190',
    emsCallbackUri:'http://127.0.0.1:8190/api/tagtog/callback', emsSsoClientId:'ems-local',
    sessionTtlMs:12*60*60*1000, fetch:globalThis.fetch, ...options
  };
  for (const name of ['portalOrigin','iamBaseUrl','pmsBaseUrl','pmsFrontendUrl','crmBaseUrl','crmFrontendUrl','emsBaseUrl','emsFrontendUrl']) {
    const parsed=new URL(config[name]);
    if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid '+name);
    config[name]=parsed.origin;
  }
  if (config.crmEnabled && (config.crmEnabled !== true || config.crmSsoClientId === config.ssoClientId || config.crmCallbackUri !== config.crmFrontendUrl+'/api/tagtog/callback')) throw new Error('Invalid CRM client registration');
  if (config.emsEnabled && (config.emsEnabled !== true || !config.emsSsoClientId || [config.ssoClientId, config.crmEnabled && config.crmSsoClientId].includes(config.emsSsoClientId) || config.emsCallbackUri !== config.emsFrontendUrl+'/api/tagtog/callback')) throw new Error('Invalid EMS client registration');
  config.applicationCatalog=applicationCatalog(config);
  if (config.officeOwnerOnCreate !== undefined && typeof config.officeOwnerOnCreate !== 'boolean') throw new Error('Invalid first owner configuration');
  const officeTools = config.officeOwnerOnCreate === true;
  const aiQuota=config.aiQuota?createAiQuotaService({stateDirectory:config.aiQuota.stateDirectory,allowedBaseUrls:config.aiQuota.allowedBaseUrls,fetch:config.fetch}):null;
  const aiHttp=createAiHttp({settings:config.aiQuota,catalog:config.applicationCatalog,iamOrigin:config.iamBaseUrl,fetch:config.fetch,service:aiQuota});
  const secure=new URL(config.portalOrigin).protocol==='https:';
  const sessions=new Map(); const loginAttempts=new Map();
  const serviceAuth=createServiceAuth({settings:config.backgroundSync||null,catalog:config.applicationCatalog,syncSettings:config.dataSync||null,iamOrigin:config.iamBaseUrl,fetch:config.fetch});
  const backgroundStore=createBackgroundStore({directory:config.backgroundSync?.stateDirectory||null,companyIds:serviceAuth.companyIds()});
  const dataSync=createDataSync({settings:config.dataSync||null,catalog:config.applicationCatalog,iamOrigin:config.iamBaseUrl,fetch:config.fetch,iam:(session,endpoint,options)=>iam(session,endpoint,options),ensureInstance:(companyId,app)=>ensureInstance(companyId,app,true),assertAccess:assertDataSyncAccess,isServiceSession:session=>serviceAuth.isServiceSession(session),backgroundManaged:(companyId,projectId)=>serviceAuth.available(companyId)&&backgroundStore.get(companyId,projectId)?.enabled===true});
  const backgroundControl=createBackgroundControl({auth:serviceAuth,bridge:dataSync,store:backgroundStore,iam:(session,endpoint,options)=>iam(session,endpoint,options),assertAccess:assertDataSyncAccess});
  const backgroundAlerts=createBackgroundAlerts({store:backgroundStore,assertAccess:assertDataSyncAccess,available:companyId=>serviceAuth.available(companyId),isServiceSession:session=>serviceAuth.isServiceSession(session)});
  const backgroundWorker=createBackgroundWorker({store:backgroundStore,lockDirectory:config.backgroundSync?.stateDirectory||null,execute:async(row,guard)=>dataSync.backgroundRun(serviceAuth.session(row.companyId,row.scope),row.scope,guard)});
  function setCookie(res, id, ttl=Math.floor(config.sessionTtlMs/1000)) { res.setHeader('Set-Cookie',`tagtog_session=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure?'; Secure':''}`); }
  function clearCookie(res) {setCookie(res,'',0);}
  function assertOrigin(request) {if (request.headers.origin!==config.portalOrigin) throw new HttpError(403,'This request must come from the TAGTOG portal.');}
  function assertCsrf(request, session) {
    const supplied=String(request.headers['x-csrf-token']||'');
    if (!/^[A-Za-z0-9_-]{43}$/.test(supplied) || !crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(session.csrfToken))) throw new HttpError(403,'Reload the portal and try again.');
  }
  async function upstream(base, endpoint, {token,method='GET',body}={}) {
    let response;
    try {response=await config.fetch(base+endpoint,{method,headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(8000),redirect:'error'});}
    catch {throw new HttpError(503,'The sign-in service is unavailable. Try again shortly.');}
    let payload=null;
    if (response.status!==204) {try {payload=await response.json();} catch {if(response.ok)throw new HttpError(502,'The sign-in service returned an invalid response.');}}
    if (!response.ok) {
      if (response.status===409 && ['OFFICE_STAFF_LIMIT_REACHED','PACKAGE_INACTIVE'].includes(payload?.error?.code)) {
        const {code}=payload.error;
        const message=code==='PACKAGE_INACTIVE'
          ? 'Paket perlu aktif sebelum membuat akun staf.'
          : endpoint.endsWith('/staff-creation') ? 'Batas slot tidak boleh lebih kecil dari jumlah akun aktif.' : 'Slot akun kantor sudah penuh.';
        throw new HttpError(409,message,code);
      }
      const conflict=endpoint==='/api/companies/with-owner'?'Kode kantor atau email owner sudah digunakan. Periksa akun dan kantor yang ada.':/^\/api\/companies\/[1-9]\d*\/package$/.test(endpoint)?'Paket sudah diubah admin lain. Muat ulang paket sebelum menyimpan.':endpoint.startsWith('/api/companies')?'Kode company sudah digunakan atau company masih memiliki anggota.': 'This account needs an explicit link to the correct existing application user.';
      const message=response.status===401?'Your sign-in details or session are not valid.':response.status===403?'You do not have permission for this action.':response.status===409?conflict:response.status===400?'Please check the entered details.':'The request could not be completed.';
      throw new HttpError([400,401,403,404,409,422,429].includes(response.status)?response.status:502,message);
    }
    return payload && Object.hasOwn(payload,'data') ? payload.data : payload;
  }
  async function refresh(session,force=false) {
    if (!force && session.accessExpiresAt>Date.now()+30000) return;
    if (!session.refreshing) session.refreshing=(async()=>{
      const result=await upstream(config.iamBaseUrl,'/api/auth/refresh',{method:'POST',body:{refreshToken:session.refreshToken}});
      if (!result?.accessToken || !result.refreshToken || !Number.isFinite(result.expiresIn)) throw new HttpError(502,'The sign-in service returned an invalid session.');
      session.accessToken=result.accessToken; session.refreshToken=result.refreshToken; session.accessExpiresAt=Date.now()+result.expiresIn*1000;
    })().finally(()=>{session.refreshing=null;});
    return session.refreshing;
  }
  async function iam(session,endpoint,options={}) {
    if(serviceAuth.isServiceSession(session)){if(endpoint!=='/api/sso/authorize'||options.method!=='POST')throw new BackgroundError(403,'Worker hanya dapat meminta akses penghubung data.');return serviceAuth.authorize(session,options.body);}
    await refresh(session);
    try {return await upstream(config.iamBaseUrl,endpoint,{...options,token:session.accessToken});}
    catch(error) {if(error.status!==401)throw error;await refresh(session,true);return upstream(config.iamBaseUrl,endpoint,{...options,token:session.accessToken});}
  }
  async function authenticate(request,res,{optional=false,admin=false}={}) {
    const id=cookieValue(request); const session=sessions.get(id);
    if (!session || session.signingOut || session.expiresAt<=Date.now()) {sessions.delete(id);if(id)clearCookie(res);if(optional)return null;throw new HttpError(401,'Please sign in to TAGTOG.');}
    try {session.user=await iam(session,'/api/me');} catch(error) {if(error.status===401 || error.status===403){sessions.delete(id);clearCookie(res);if(optional)return null;}throw error;}
    if (sessions.get(id)!==session || session.signingOut || session.user?.status!=='ACTIVE') {sessions.delete(id);clearCookie(res);if(optional)return null;throw new HttpError(401,'Your account is not active.');}
    if (admin && !isAdmin(session.user)) throw new HttpError(403,'Administrator access is required.');
    return session;
  }
  async function manageOfficeStaff(request,res,url,target) {
    if (!target) throw new HttpError(404,'Unknown office user-management action.');
    const session=await authenticate(request,res);
    if (!isOfficeAdmin(session.user)) {
      throw new HttpError(403,'Akses ini memerlukan admin kantor yang aktif.');
    }
    const endpoint=url.pathname;
    const [,rawId,action]=target;
    if (url.search || (rawId && !Number.isSafeInteger(Number(rawId)))) {
      throw new HttpError(400,'Permintaan pengguna kantor tidak valid.');
    }
    if (!(rawId ? request.method==='PUT' : ['GET','POST'].includes(request.method))) {
      throw new HttpError(405,'Method not allowed.');
    }
    const directory=async()=>{
      const result=await iam(session,endpoint);
      if (result?.company?.id!==activeCompany(session.user) || !Array.isArray(result.users) ||
          !Array.isArray(result.applications)) {
        throw new HttpError(502,'IAM belum mengonfirmasi daftar pengguna kantor.');
      }
      return result.staffCreation===undefined ? result : {...result,staffCreation:validatedStaffCreation(result.staffCreation)};
    };
    if (request.method==='GET') return json(res,200,await directory());
    assertOrigin(request);
    assertCsrf(request,session);
    const body=await readJson(request,2048);
    let payload;
    if (request.method==='POST') {
      const hasPolicy=Object.hasOwn(body,'packageAccess');
      const expectedKeys=hasPolicy?'email,fullName,packageAccess,password':'email,fullName,password';
      if (Object.keys(body).sort().join(',')!==expectedKeys ||
          !validLookupEmail(normalizeEmail(body.email)) ||
          typeof body.fullName!=='string' || typeof body.password!=='string') {
        throw new HttpError(400,'Periksa nama, email, dan password staf.');
      }
      let packageAccess;
      if (hasPolicy) {
        if (!body.packageAccess || Object.keys(body.packageAccess).sort().join(',')!=='applications,mode') {
          throw new HttpError(400,'Aturan akses aplikasi akun tidak valid.');
        }
        packageAccess=readPackageAccess(body.packageAccess);
        const current=await directory();
        if (current.supportsPackageAccessOnCreate!==true) {
          throw new HttpError(503,'Pengaturan akses saat membuat akun belum tersedia.');
        }
        if (packageAccess.applications.some(app=>!current.applications.includes(app))) {
          throw new HttpError(400,'Pilih aplikasi dari paket aktif kantor ini.');
        }
      }
      const email=normalizeEmail(body.email);
      payload={email,fullName:body.fullName.trim(),password:body.password,...(hasPolicy?{packageAccess}:{})};
    } else if (action==='status') {
      if (Object.keys(body).join(',')!=='status' || !['ACTIVE','INACTIVE'].includes(body.status)) {
        throw new HttpError(400,'Status akun tidak valid.');
      }
      payload={status:body.status};
    } else {
      if (Object.keys(body).sort().join(',')!=='applications,mode') {
        throw new HttpError(400,'Aturan akses aplikasi akun tidak valid.');
      }
      payload=readPackageAccess(body);
    }
    const result=await iam(session,endpoint,{method:request.method,body:payload});
    if (request.method==='POST') {
      if (!Number.isSafeInteger(result?.id) || result.id<1 || result.email!==payload.email) {
        throw new HttpError(502,'IAM belum mengonfirmasi akun yang dibuat.');
      }
      if (payload.packageAccess && (result.status!=='ACTIVE' || result.officeAdmin!==false ||
          result.packageAccess?.mode!==payload.packageAccess.mode || !Array.isArray(result.packageAccess.applications) ||
          JSON.stringify([...result.packageAccess.applications].sort())!==JSON.stringify(payload.packageAccess.applications))) {
        throw new HttpError(502,'IAM belum mengonfirmasi akses staf. Periksa daftar akun sebelum mencoba lagi.');
      }
      const configuredApps=config.applicationCatalog.some(app=>app.companyId===activeCompany(session.user));
      return json(res,201,configuredApps ? {...result,staffSetup:{pending:true,profiles:[]}} : result);
    }
    const targetId=Number(rawId);
    if (result?.id!==targetId || (action==='status'&&result.status!==payload.status)) {
      throw new HttpError(502,'IAM belum mengonfirmasi akun yang diperbarui.');
    }
    if (action==='status' && payload.status==='INACTIVE') {
      for (const [id,current] of sessions) if (current.user?.id===targetId) sessions.delete(id);
    }
    return json(res,200,result);
  }
  async function sessionView(session) {
    const [systems,permissions,available]=await Promise.all([iam(session,'/api/me/systems'),iam(session,'/api/me/permissions'),allowedApplications(session)]);
    const apps=available.map(app=>({id:app.id,companyId:app.companyId,launchUrl:config.portalOrigin+'/launch/'+app.id}));
    const enabled=dataSync.available(activeCompany(session.user));
    return {user:session.user,isAdmin:isAdmin(session.user),officeOwnerOnCreate:officeTools&&isAdmin(session.user),officeStaffCreationSettings:officeTools&&isAdmin(session.user),officeAdmin:officeTools&&isOfficeAdmin(session.user),csrfToken:session.csrfToken,apps,systems:systems||[],permissions:permissions||[],dataSync:{enabled,available:enabled&&['pms','crm','ems'].every(id=>apps.some(app=>app.id===id))}};
  }
  async function assertDataSyncAccess(session){
    if(serviceAuth.isServiceSession(session))return serviceAuth.assertAccess(session);
    if(!session||sessions.get(session.id)!==session||session.signingOut||session.expiresAt<=Date.now())throw new SyncError(401,'Masuk kembali ke TAGTOG untuk menjalankan integrasi.');
    session.user=await iam(session,'/api/me');const companyId=activeCompany(session.user);
    if(companyId===null||session.user.status!=='ACTIVE'||isAdmin(session.user))throw new SyncError(403,'Integrasi memerlukan akun anggota company yang aktif.');
    const available=await allowedApplications(session);
    if(!['pms','crm','ems'].every(id=>available.some(app=>app.id===id)))throw new SyncError(403,'Paket dan hak akun harus mengizinkan PMS, EMS, serta CRM untuk menjalankan penghubung data.');
    if(sessions.get(session.id)!==session||session.signingOut)throw new SyncError(401,'Sesi TAGTOG sudah berakhir.');
    return companyId;
  }
  async function allowedApplications(session) {
    const available=await iam(session,'/api/me/applications');
    if(!Array.isArray(available))throw new HttpError(502,'The application directory returned an invalid response.');
    const companyId=activeCompany(session.user);
    if(companyId===null)return [];
    const matches=available.flatMap(app=>{
      if(!app||typeof app!=='object'||Array.isArray(app))return [];
      const trusted=config.applicationCatalog.find(row=>row.companyId===companyId&&row.id===app.id&&row.clientId===app.clientId&&row.frontendUrl===app.frontendUrl&&row.callbackUri===app.redirectUri&&app.companyId===companyId);
      return trusted?[trusted]:[];
    });
    if(new Set(matches.map(app=>app.id)).size!==matches.length)throw new HttpError(502,'The application directory is ambiguous.');
    return matches;
  }
  async function ensureInstance(companyId,app,backendOnly=false) {
    if(typeof config.ensureInstance!=='function')return;
    try{await config.ensureInstance(companyId,app,backendOnly);}catch{throw new HttpError(503,'Workspace kantor sedang tidak tersedia. Coba lagi sebentar.');}
  }
  const publicFiles=new Set(['login.js','logout.js','auth.css','styles.css','app.js','config.js','admin.js','admin.css','integration.js','integration.css','classification-ui.js','sync-alerts-ui.js','ai-quota.js','ai-quota.css','theme.css','portal-shell.js','office.css','office.js','assets/inter-variable.woff2','assets/dm-sans-latin-600.woff2','assets/dm-sans-latin-700.woff2','assets/Inter-LICENSE.txt','assets/DM-Sans-LICENSE.txt']);
  const contentTypes={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.ico':'image/x-icon','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'};
  async function serve(res,relative) {
    const absolute=path.resolve(config.root,relative);
    if (!absolute.startsWith(path.resolve(config.root)+path.sep)) throw new HttpError(404,'Not found.');
    let content;try {content=await fs.readFile(absolute);} catch {throw new HttpError(404,'Not found.');}
    res.writeHead(200,{'Content-Type':contentTypes[path.extname(absolute)]||'application/octet-stream','Cache-Control':'no-store'});res.end(content);
  }
  const server=http.createServer(async(request,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');
    try {
      if (request.headers.host!==new URL(config.portalOrigin).host) throw new HttpError(400,'Open the configured local TAGTOG address.');
      const url=new URL(request.url,config.portalOrigin); const pathname=url.pathname;
      if (pathname==='/api/health' && request.method==='GET') return json(res,200,{service:'tagtog-portal',status:'up'});
      if (pathname==='/api/auth/login' && request.method==='POST') {
        assertOrigin(request);
        const ip=request.socket.remoteAddress||'local';const attempts=loginAttempts.get(ip)||{start:Date.now(),count:0};if(Date.now()-attempts.start>60000){attempts.start=Date.now();attempts.count=0;}attempts.count++;loginAttempts.set(ip,attempts);if(attempts.count>30)throw new HttpError(429,'Too many sign-in attempts. Wait one minute.');
        const body=await readJson(request);
        const previous=cookieValue(request);
        if(sessions.has(previous))throw new HttpError(409,'Sign out of all workspaces before switching accounts.');
        if(typeof body.email!=='string'||typeof body.password!=='string'||!body.email.trim()||body.email.length>320||body.password.length<1||body.password.length>2048)throw new HttpError(400,'Enter your email and password.');
        const result=await upstream(config.iamBaseUrl,'/api/auth/login',{method:'POST',body:{email:body.email.trim(),password:body.password}});
        if(!result?.accessToken||!result.refreshToken||!Number.isFinite(result.expiresIn))throw new HttpError(502,'The sign-in service returned an invalid session.');
        const id=randomId();const session={id,accessToken:result.accessToken,refreshToken:result.refreshToken,accessExpiresAt:Date.now()+result.expiresIn*1000,expiresAt:Date.now()+config.sessionTtlMs,csrfToken:randomId(),user:null};
        session.user=await iam(session,'/api/me');if(session.user.status!=='ACTIVE')throw new HttpError(403,'Your account is not active.');
        if(sessions.size>=1000)throw new HttpError(503,'The portal is busy. Try again shortly.');
        sessions.set(id,session);setCookie(res,id);return json(res,200,{user:session.user,returnTo:safeReturnTo(body.returnTo)});
      }
      if(pathname.startsWith('/api/internal/ai/'))return json(res,200,await aiHttp.internal(request,pathname));
      if (pathname==='/api/session' && request.method==='GET') {const session=await authenticate(request,res);return json(res,200,await sessionView(session));}
      if(pathname.startsWith('/api/data-sync/')){
        const session=await authenticate(request,res);
        const route=pathname.slice('/api/data-sync'.length);
        if(!['GET','POST'].includes(request.method))throw new HttpError(405,'Method not allowed.');
        if(request.method==='POST'){assertOrigin(request);assertCsrf(request,session);}
        const query=key=>{if(url.searchParams.getAll(key).length!==1||[...url.searchParams.keys()].some(k=>k!==key))throw new HttpError(400,'Invalid integration selection.');return url.searchParams.get(key);};
        if(route==='/alerts'&&request.method==='GET'){if(url.searchParams.size!==0)throw new HttpError(400,'Notifikasi mengikuti kantor akun yang sedang masuk.');return json(res,200,await backgroundAlerts.list(session));}
        if(route==='/background'&&request.method==='GET'){const value=query('projectId');if(!/^[1-9]\d*$/.test(value)||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'Pilih proyek PMS yang valid.');if(!serviceAuth.available(activeCompany(session.user))){await dataSync.projectForSync(session,Number(value));return json(res,200,{available:false,enabled:false,state:'OFF',revision:0,history:[],message:'Identitas layanan kantor belum disiapkan.'});}return json(res,200,await backgroundControl.status(session,Number(value)));}
        if(route==='/background'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==3||!['projectId','enabled','expectedRevision'].every(k=>Object.hasOwn(body,k)))throw new HttpError(400,'Pengaturan worker tidak valid.');return json(res,200,await backgroundControl.configure(session,body.projectId,body.enabled,body.expectedRevision));}
        if(route==='/background/check'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==2||!['projectId','expectedRevision'].every(k=>Object.hasOwn(body,k)))throw new HttpError(400,'Pilihan pemeriksaan worker tidak valid.');return json(res,200,await backgroundControl.checkNow(session,body.projectId,body.expectedRevision));}
        if(route==='/crm-context'&&request.method==='GET'){const entry=crmHandoff(url,true);return json(res,200,await dataSync.crmContext(session,entry.clientId,entry.eventId));}
        if(route==='/projects'&&request.method==='GET')return json(res,200,await dataSync.projects(session));
        if(route==='/options'&&request.method==='GET'){const value=query('projectId');if(!/^[1-9]\d*$/.test(value)||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'Pilih proyek PMS yang valid.');return json(res,200,await dataSync.choices(session,Number(value)));}
        if(route==='/customers'&&request.method==='GET')return json(res,200,await dataSync.customers(session,query('search')));
        if(route==='/classification/preview'&&request.method==='POST')return json(res,200,await dataSync.classificationPreview(session,await readJson(request,8192)));
        if(route==='/classification/apply'&&request.method==='POST')return json(res,200,await dataSync.classificationApply(session,await readJson(request,8192)));
        if(route==='/preview'&&request.method==='POST')return json(res,200,await dataSync.preview(session,await readJson(request,256*1024)));
        if(route==='/apply'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==1||!Object.hasOwn(body,'previewToken'))throw new HttpError(400,'Gunakan pratinjau integrasi terbaru.');return json(res,202,await dataSync.apply(session,body.previewToken));}
        if(route==='/jobs'&&request.method==='GET')return json(res,200,await dataSync.jobs(session));
        if(route==='/auto'&&request.method==='GET'){const value=query('projectId');if(!/^[1-9]\d*$/.test(value)||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'Pilih proyek PMS.');return json(res,200,await dataSync.autoStatus(session,Number(value)));}
        if(route==='/auto'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==2||!Object.hasOwn(body,'projectId')||!Object.hasOwn(body,'enabled'))throw new HttpError(400,'Pilihan sinkron otomatis tidak valid.');return json(res,200,await dataSync.auto(session,body.projectId,body.enabled));}
        if(route==='/auto/check'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==1||!Object.hasOwn(body,'projectId'))throw new HttpError(400,'Pilih proyek PMS.');return json(res,200,await dataSync.autoCheck(session,body.projectId));}
        const job=route.match(/^\/jobs\/([0-9a-f-]+)$/i);if(job&&request.method==='GET')return json(res,200,await dataSync.job(session,job[1]));
        throw new HttpError(404,'Unknown integration action.');
      }
      if(request.method==='GET'&&/^\/launch\/(pms|crm|ems)$/.test(pathname)){
        const session=await authenticate(request,res),companyId=activeCompany(session.user),appId=pathname.split('/')[2];
        const app=(await allowedApplications(session)).find(app=>app.id===appId);
        if(companyId===null||!app)throw new HttpError(403,'Akun ini belum memiliki akses ke aplikasi kantor tersebut.');
        await ensureInstance(companyId,appId);
        const current=await authenticate(request,res);
        if(current!==session||activeCompany(current.user)!==companyId||!(await allowedApplications(current)).some(row=>row.clientId===app.clientId))throw new HttpError(403,'Company atau hak akses akun berubah. Buka kembali portal.');
        return redirect(res,app.frontendUrl+'/api/tagtog/start');
      }
      if (pathname==='/api/auth/logout' && request.method==='POST') {
        assertOrigin(request);const session=sessions.get(cookieValue(request));
        if(!session){clearCookie(res);return json(res,200,{signedOut:true});}
        assertCsrf(request,session);
        const subject=String(session.user.id);
        const closing=[...sessions.entries()].filter(([,item])=>String(item.user.id)===subject);
        for(const [,item] of closing)item.signingOut=true;
        try {
          await iam(session,'/api/sso/logout',{method:'POST',body:{}});
          await upstream(config.iamBaseUrl,'/api/auth/logout',{method:'POST',body:{refreshToken:session.refreshToken}});
        }catch{throw new HttpError(503,'Signed out of TAGTOG. Application sign-out could not be confirmed; contact your administrator.');}
        finally{for(const [id] of closing)sessions.delete(id);clearCookie(res);}
        return json(res,200,{signedOut:true});
      }
      if (pathname==='/sso/authorize' && request.method==='GET') {
        const sso=validateSsoRequest(url,config);const session=await authenticate(request,res,{optional:true});
        if(!session)return redirect(res,'/login?returnTo='+encodeURIComponent(url.pathname+url.search));
        if(activeCompany(session.user)!==sso.companyId||!(await allowedApplications(session)).some(app=>app.clientId===sso.clientId))throw new HttpError(403,'Aplikasi tersebut berada di company lain atau aksesnya belum diberikan.');
        const authorization=await iam(session,'/api/sso/authorize',{method:'POST',body:{clientId:sso.clientId,redirectUri:sso.redirectUri,codeChallenge:sso.codeChallenge,codeChallengeMethod:'S256'}});
        if(session.signingOut || sessions.get(cookieValue(request))!==session || session.expiresAt<=Date.now())throw new HttpError(401,'Please sign in to TAGTOG again.');
        const current=await authenticate(request,res);
        if(current!==session||activeCompany(current.user)!==sso.companyId)throw new HttpError(403,'Company akun berubah. Buka kembali portal.');
        if(typeof authorization?.code!=='string')throw new HttpError(502,'Unable to open the application. Please try again.');
        const target=new URL(sso.redirectUri);target.searchParams.set('code',authorization.code);target.searchParams.set('state',sso.state);return redirect(res,target.href);
      }
      if(pathname.startsWith('/api/office/')) {
        if(!officeTools)throw new HttpError(404,'Not found.');
        return await manageOfficeStaff(request,res,url,pathname.match(officeStaffRoute));
      }
      if(pathname.startsWith('/api/admin/')) {
        const session=await authenticate(request,res,{admin:true});
        if(!['GET','POST','PUT','PATCH','DELETE'].includes(request.method))throw new HttpError(405,'Method not allowed.');
        if(request.method!=='GET'){assertOrigin(request);assertCsrf(request,session);}
        const route=pathname.slice('/api/admin'.length);
        if (route==='/companies/with-owner') {
          if (!officeTools) throw new HttpError(404,'Pembuatan kantor dengan owner belum tersedia.');
          if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
          if (url.search) throw new HttpError(400,'Isi data kantor dan akun owner pertama.');
          const body=readCompanyWithOwner(await readJson(request,4096));
          const {email}=body.owner;
          const result=await iam(session,'/api'+route,{method:request.method,body});
          const {company,owner}=result||{};
          if (!Number.isSafeInteger(company?.id)||company.id<1||company.code!==body.company.code||
              company.name!==body.company.name||company.status!=='ACTIVE'||
              !Number.isSafeInteger(owner?.id)||owner.id<1||owner.company?.id!==company.id||
              owner.email!==email||owner.fullName!==body.owner.fullName||owner.status!=='ACTIVE'||
              owner.officeAdmin!==true||owner.portalLoginRegistered!==true) {
            throw new HttpError(502,'IAM belum mengonfirmasi kantor dan akses owner. Periksa daftarnya sebelum mencoba lagi.');
          }
          return json(res,201,{
            company:{...body.company,id:company.id},
            owner:{id:owner.id,email,fullName:owner.fullName,status:owner.status,officeAdmin:true,
              company:{id:company.id},portalLoginRegistered:true},
          });
        }
        const creationRoute=route.match(/^\/companies\/([1-9]\d*)\/staff-creation$/);
        if (creationRoute) {
          if (!officeTools) throw new HttpError(404,'Pengaturan batas akun belum tersedia.');
          if (url.search || !Number.isSafeInteger(Number(creationRoute[1]))) throw new HttpError(400,'Pilih satu kantor.');
          if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
          const body=request.method==='PUT'?await readJson(request,256):undefined;
          if (body && (Object.keys(body).join()!=='limit' || (body.limit!==null &&
              (!Number.isSafeInteger(body.limit)||body.limit<0||body.limit>100000)))) {
            throw new HttpError(400,'Pilih batas akun dari 0 sampai 100.000.');
          }
          const result=validatedStaffCreation(await iam(session,'/api'+route,{method:request.method,body}));
          if (body && result.limit!==body.limit) throw new HttpError(502,'IAM belum mengonfirmasi batas akun kantor.');
          return json(res,200,result);
        }
        const officeGrant=route.match(/^\/office-admins\/([1-9]\d*)$/);
        if (officeGrant) {
          if (!officeTools) throw new HttpError(404,'Pengaturan admin kantor belum tersedia.');
          if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
          if (url.search || !Number.isSafeInteger(Number(officeGrant[1]))) {
            throw new HttpError(400,'Pilih satu akun pengguna yang valid.');
          }
          const body=request.method==='PUT'?await readJson(request,256):undefined;
          if (body && (Object.keys(body).sort().join(',')!=='enabled,expectedCompanyId' ||
              typeof body.enabled!=='boolean' || !Number.isSafeInteger(body.expectedCompanyId) || body.expectedCompanyId<1)) {
            throw new HttpError(400,'Status admin kantor tidak valid.');
          }
          const result=await iam(session,'/api/office/admins/'+officeGrant[1],{method:request.method,body});
          if (typeof result?.enabled!=='boolean' || (body && result.enabled!==body.enabled)) {
            throw new HttpError(502,'IAM belum mengonfirmasi akses admin kantor.');
          }
          return json(res,200,{enabled:result.enabled});
        }
        if(route.startsWith('/ai/'))return json(res,200,await aiHttp.admin(route,request.method,request.method==='GET'?undefined:await readJson(request),session,iam));
        const packageRoute=route.match(/^\/companies\/([1-9]\d*)\/package$/);
        if(packageRoute){
          if(!Number.isSafeInteger(Number(packageRoute[1])))throw new HttpError(400,'Select a valid company.');
          if(!['GET','PUT'].includes(request.method))throw new HttpError(405,'Method not allowed.');
          const body=request.method==='PUT'?await readJson(request):undefined;
          return json(res,200,await iam(session,'/api'+route,{method:request.method,body}));
        }
        if(route==='/application-instances'&&request.method==='GET')return json(res,200,[...new Set(config.applicationCatalog.map(app=>app.companyId))].map(companyId=>({companyId,apps:config.applicationCatalog.filter(app=>app.companyId===companyId).map(app=>({id:app.id,available:true}))})));
        if(/^\/(users(?:\/\d+(?:\/(?:roles|status|company))?)?|roles(?:\/\d+(?:\/(?:systems|permissions))?)?|companies(?:\/[1-9]\d*)?)$/.test(route)) {
          const body=request.method==='GET'||request.method==='DELETE'?undefined:await readJson(request);
          if(route===`/users/${session.user.id}`&&request.method==='DELETE')throw new HttpError(409,'Keep your own administrator account active.');
          if(route===`/users/${session.user.id}/status`&&body?.status!=='ACTIVE')throw new HttpError(409,'Keep your own administrator account active.');
          if(route===`/users/${session.user.id}/company`&&body?.companyId!=null)throw new HttpError(409,'Keep your platform administrator account outside company membership.');
          if(route===`/users/${session.user.id}/roles`&&request.method==='PUT') {const roles=await iam(session,'/api/roles');const adminRole=roles.find(role=>role.code==='SUPER_ADMIN');if(!Array.isArray(body?.roleIds)||!body.roleIds.includes(adminRole?.id))throw new HttpError(409,'Keep administrator access on your own account.');}
          if(/^\/roles\/\d+$/.test(route)&&['PUT','DELETE'].includes(request.method)){const roles=await iam(session,'/api/roles');const role=roles.find(item=>String(item.id)===route.split('/')[2]);if(role?.code==='SUPER_ADMIN'&&(request.method==='DELETE'||body?.status!=='ACTIVE'))throw new HttpError(409,'Keep the administrator role active.');}
          const result=await iam(session,'/api'+route,{method:request.method,body});return json(res,200,result??{saved:true});
        }
        const applicationRoute = route.match(/^\/(pms|crm)\/(users|links(?:\/[1-9]\d*)?)$/);
        if(applicationRoute) {
          const app = applicationRoute[1];
          const requested=url.searchParams.getAll('companyId');
          if(requested.length>1||(requested.length===1&&!/^[1-9]\d*$/.test(requested[0])))throw new HttpError(400,'Select a valid company.');
          const companyId=requested.length?Number(requested[0]):config.companyId;
          if(!Number.isSafeInteger(companyId))throw new HttpError(400,'Select a valid company.');
          const instance=config.applicationCatalog.find(row=>row.id===app&&row.companyId===companyId);
          if(!instance)throw new HttpError(404,'Aplikasi untuk company ini belum disiapkan.');
          await ensureInstance(companyId,app,true);
          const body=request.method==='GET'||request.method==='DELETE'?undefined:await readJson(request);
          if(request.method==='PUT'&&/^links\/[1-9]\d*$/.test(applicationRoute[2])){const subject=applicationRoute[2].split('/')[1],user=await iam(session,'/api/users/'+subject);if(user?.company?.id!==companyId)throw new HttpError(403,'Pilih akun dari company yang sama.');}
          const endpoint='/api/tagtog/admin/'+applicationRoute[2];
          const result=await upstream(instance.baseUrl,endpoint,{method:request.method,token:session.accessToken,body});return json(res,200,result??{saved:true});
        }
        throw new HttpError(404,'Unknown access-management action.');
      }
      if(request.method!=='GET'&&request.method!=='HEAD')throw new HttpError(405,'Method not allowed.');
      if(pathname==='/login'){
        const session=await authenticate(request,res,{optional:true});
        if(session)return redirect(res,safeReturnTo(url.searchParams.get('returnTo')));
        return await serve(res,'login.html');
      }
      if(pathname==='/office' && officeTools) {
        const session=await authenticate(request,res,{optional:true});
        if(!session)return redirect(res,'/login?returnTo=%2Foffice');
        if(!isOfficeAdmin(session.user))return redirect(res,'/');
        return await serve(res,'office.html');
      }
      if(pathname==='/'||pathname==='/index.html'||pathname==='/admin'||pathname==='/admin/ai-quota'||pathname==='/logout'||pathname==='/integrations'){
        const entry=pathname==='/integrations'?crmHandoff(url):null;
        const session=await authenticate(request,res,{optional:true,admin:pathname==='/admin'||pathname==='/admin/ai-quota'});
        if(!session)return redirect(res,'/login?returnTo='+encodeURIComponent(pathname+(entry?.search||'')));
        return await serve(res,pathname==='/admin/ai-quota'?'ai-quota.html':pathname==='/admin'?'admin.html':pathname==='/logout'?'logout.html':pathname==='/integrations'?'integration.html':'index.html');
      }
      const relative=pathname.slice(1);
      if(publicFiles.has(relative)||/^assets\/[A-Za-z0-9._-]+\.(svg|png|jpg|ico)$/.test(relative))return await serve(res,relative);
      throw new HttpError(404,'Not found.');
    } catch(error) {
      const known=error instanceof HttpError||error instanceof SyncError||error instanceof BackgroundError||error instanceof AiHttpError||error instanceof AiQuotaError;
      const status=known?error.status:500;
      const message=known?error.message:'The portal could not complete this request.';
      if(request.url.startsWith('/api/'))return json(res,status,{error:{message,...((error instanceof HttpError||error instanceof AiHttpError||error instanceof AiQuotaError)&&error.code?{code:error.code}:{}),...(error instanceof SyncError&&error.details?{details:error.details}:{})}});
      res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end(message);
    }
  });
  const cleanup=setInterval(()=>{const now=Date.now();for(const[id,session]of sessions)if(session.expiresAt<=now)sessions.delete(id);for(const[ip,attempts]of loginAttempts)if(now-attempts.start>60000)loginAttempts.delete(ip);},60000);cleanup.unref();server.on('listening',()=>{if(config.backgroundSync)backgroundWorker.start();});server.on('close',()=>{clearInterval(cleanup);backgroundWorker.close();dataSync.close();});
  return server;
}
class ConfigFileError extends Error {}

async function loadConfig(environment = process.env) {
  const configuredFile = environment.TAGTOG_CONFIG_FILE || environment.TAGTOG_LOCAL_CONFIG;
  const filename = configuredFile || path.join(__dirname, '.local', 'local-config.json');
  let local = {};
  try {
    local = JSON.parse(await fs.readFile(filename, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (configuredFile) throw new ConfigFileError('The configured TAGTOG JSON file was not found.');
  }
  if (!local || typeof local !== 'object' || Array.isArray(local)
    || (local.portal !== undefined && (!local.portal || typeof local.portal !== 'object' || Array.isArray(local.portal)))) {
    throw new ConfigFileError('TAGTOG configuration must be a JSON object with a portal object.');
  }
  if (local.companyIsolation?.enabled) {
    throw new ConfigFileError('Company automatic startup is unavailable in this checkout. Start apps separately and configure portal.companyInstances.');
  }
  const portal = {
    ...local.portal,
    dataSync: settingsFor(__dirname, local),
    backgroundSync: serviceSettingsFor(__dirname, local)
  };
  const originOverrides = {
    TAGTOG_ORIGIN: 'portalOrigin',
    TAGTOG_IAM_URL: 'iamBaseUrl',
    TAGTOG_PMS_API_URL: 'pmsBaseUrl',
    TAGTOG_PMS_URL: 'pmsFrontendUrl',
    TAGTOG_CRM_API_URL: 'crmBaseUrl',
    TAGTOG_CRM_URL: 'crmFrontendUrl',
    TAGTOG_EMS_API_URL: 'emsBaseUrl',
    TAGTOG_EMS_URL: 'emsFrontendUrl',
    TAGTOG_EMS_CALLBACK_URI: 'emsCallbackUri',
    TAGTOG_EMS_CLIENT_ID: 'emsSsoClientId'
  };
  for (const [name, field] of Object.entries(originOverrides)) {
    if (environment[name]) portal[field] = environment[name];
  }
  if (environment.TAGTOG_CRM_ENABLED) portal.crmEnabled = environment.TAGTOG_CRM_ENABLED === 'true';
  if (environment.TAGTOG_EMS_ENABLED) portal.emsEnabled = environment.TAGTOG_EMS_ENABLED === 'true';
  if (environment.TAGTOG_OFFICE_OWNER_ON_CREATE) portal.officeOwnerOnCreate = environment.TAGTOG_OFFICE_OWNER_ON_CREATE === 'true';
  return portal;
}

if (require.main === module) loadConfig().then(config => {
  const origin = new URL(config.portalOrigin || 'http://127.0.0.1:4180');
  const port = Number(process.env.TAGTOG_PORT || origin.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigFileError('TAGTOG_PORT must be a valid TCP port.');
  const server = createPortalServer(config);
  server.listen(port, '127.0.0.1', () => process.stdout.write('TAGTOG portal: ' + origin.origin + '\n'));
}).catch(error => {
  const message = error instanceof ConfigFileError ? error.message : 'TAGTOG configuration is invalid. Check the portal options.';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});

module.exports={createPortalServer,loadConfig,safeReturnTo,validateSsoRequest,applicationCatalog,crmHandoff};
