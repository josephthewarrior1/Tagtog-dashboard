'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {createCentralPermissions,requestRoute:centralPermissionRoute,rosterRoute:centralRosterRoute}=require('./central-permissions.cjs');
const {readCompanyReadiness}=require('./company-readiness.cjs');
const {createDataSync,settingsFor,SyncError}=require('./company-sync.cjs');
const {manualSyncPilot,assignedEventSync}=require('./manual-sync-pilot.cjs');
const {parseCrmHandoff}=require('./crm-handoff.cjs');
const {createProjectImport}=require('./project-import.cjs');
const {serviceSettingsFor,createServiceAuth}=require('./service-auth.cjs');
const {BackgroundError,createBackgroundStore,createBackgroundWorker}=require('./background-queue.cjs');
const {createBackgroundControl}=require('./background-control.cjs');
const {createBackgroundAlerts}=require('./background-alerts.cjs');
const {createAiQuotaService,AiQuotaError}=require('./ai-quota.cjs');
const {createAiHttp,AiHttpError}=require('./ai-http.cjs');
const {createIamRouting,createLoginRoutingLookup,validateLoginLookupConfig,normalizeEmail,validLookupEmail}=require('./iam-routing.cjs');
const {createAccountApplicationAccess}=require('./account-application-access.cjs');
const {readDirectoryApplicationMappings}=require('./directory-application-mappings.cjs');
const {composeDirectoryPage,createDirectoryBridge,isDirectoryPage,isDirectoryAction}=require('./directory-pilot.cjs');
const {composeSettingsPage,embeddedSettingsEnabled,settingsApplications}=require('./embedded-settings.cjs');
const {nativeProfileBackends,verifiedProfile}=require('./native-app-profiles.cjs');
const {createPmsStaffOnboarding,needsLink}=require('./pms-staff-onboarding.cjs');
const {createStaffProvisioning,validInitialRole,crmRoleMatches}=require('./staff-provisioning.cjs');
const {createStaffRoles}=require('./staff-roles.cjs');
const {createOfficeStaffRoles}=require('./office-staff-roles.cjs');
const {readEnrollment,enrollOfficeEmsUser}=require('./office-ems-enrollment.cjs');
const {activeEms,createPackageEmsSetup}=require('./package-ems-setup.cjs');
const {createAccountActivation,validateActivationConfig}=require('./account-activation.cjs');
const {createLoginThrottle,loginSource}=require('./login-throttle.cjs');
const {readPrivateHexKey}=require('./private-key-file.cjs');
const {createPortalSessions}=require('./portal-sessions.cjs');
const localPageCsp="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const defaultIamTimeoutMs=8000;
const maxModernLoginTimeoutMs=50000;
const maxModernInitialIdentityTimeoutMs=15000;
const authOperations = new Map([
  ['/api/auth/login', 'login'], ['/api/auth/refresh', 'refresh'], ['/api/sso/authorize', 'authorize'],
  ['/api/me', 'identity'], ['/api/me/applications', 'applications'],
  ['/api/me/systems', 'systems'], ['/api/me/permissions', 'permissions']
]);
const connectFailures = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const interruptedReads = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'ETIMEDOUT']);
const temporaryStatuses = new Set([502, 503, 504]);
const authUnavailable = 'Layanan masuk TAGTOG sedang terganggu. Coba lagi sebentar.';

async function fetchAuth(fetch, url, options, operation) {
  // Keep one deadline across both attempts. Never replay a password or a
  // rotating refresh token if the first request may have reached IAM.
  const read = options.method === 'GET';
  for (let attempt = 1; ; attempt++) {
    let response;
    let reason;
    let safeToRetry;
    try {
      response = await fetch(url, options);
      if (response.status < 500) return response;
      reason = 'HTTP_' + response.status;
      safeToRetry = read && temporaryStatuses.has(response.status) && !response.headers.has('retry-after');
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      const code = error.cause?.code ?? error.code;
      const beforeConnect = connectFailures.has(code);
      const interrupted = interruptedReads.has(code);
      reason = beforeConnect || interrupted ? code : options.signal.aborted ? 'deadline' : 'transport';
      safeToRetry = beforeConnect || (read && interrupted);
    }
    const retry = attempt === 1 && safeToRetry && !options.signal.aborted;
    console.warn('[portal-auth]', {operation, reason, attempt, retry});
    if (!retry) throw new HttpError(503, authUnavailable);
    await delay(150);
    if (options.signal.aborted) throw new HttpError(503, authUnavailable);
  }
}
const adminPasswordRoute=/^\/users\/([1-9]\d*)\/password$/;
const platformAdminRoute=/^\/platform-admins(?:\/([1-9]\d*)(\/password)?)?$/;
const tagtogAdminPackageRoute=/^\/api\/tagtog-admin\/companies\/([1-9]\d*)\/(package|ems-staff-setup)$/;
const tagtogAdminStaffRoute=/^\/api\/tagtog-admin\/companies\/([1-9]\d*)\/staff(?:\/([1-9]\d*)\/(package-access|status|password))?$/;
const officeStaffPasswordRoute=/^\/api\/office\/staff\/([1-9]\d*)\/password$/;
const packageAccessRoute=/^\/users\/([1-9]\d*)\/package-access$/;
const officeStaffRoute=/^\/api\/office\/staff(?:\/([1-9]\d*)\/(status|package-access|roles))?$/;
const officeEmsRoute=/^\/api\/office\/staff\/([1-9]\d*)\/ems-(settings|checkpoints\/([1-9]\d*))$/;
const officeEmsManagementPrefix='/api/office/ems-admin';
const officeEmsMemberProfile=/^\/users\/[1-9]\d{0,18}$/;
const officeEmsMemberStatus=/^\/users\/[1-9]\d{0,18}\/status$/;
const officeEmsManagementRoutes=[
  [/^\/session$/,['GET']],
  [/^\/roles$/,['GET','POST']],
  [/^\/roles\/[1-9]\d{0,18}$/,['GET','PUT','DELETE']],
  [/^\/roles\/[1-9]\d{0,18}\/(?:systems|permissions)$/,['GET','PUT']],
  [/^\/registry\/systems$/,['GET','POST']],
  [/^\/registry\/systems\/[1-9]\d{0,18}$/,['GET','PUT','DELETE']],
  [/^\/registry\/systems\/[1-9]\d{0,18}\/status$/,['PATCH']],
  [/^\/registry\/systems\/[1-9]\d{0,18}\/features$/,['GET','POST']],
  [/^\/registry\/features\/[1-9]\d{0,18}$/,['PUT','DELETE']],
  [/^\/users$/,['GET','POST']],
  [officeEmsMemberProfile,['PUT','DELETE']],
  [officeEmsMemberStatus,['PATCH']],
  [/^\/users\/[1-9]\d{0,18}\/roles$/,['PUT']],
];
const officeEmsManagementBodyLimit=32*1024;
const officeEmsCorsHeaders=new Set(['content-type','x-csrf-token']);
const officeAdminGrantRoute=/^\/office-admins\/([1-9]\d*)$/;
const packageAccessCodes=new Set(['CRM','PMS','EMS']);
const followCompanyPackage={mode:'FOLLOW_PACKAGE',applications:[]};
const defaultTagtogAdminPermissions=['VIEW_PACKAGE','EDIT_PACKAGE'];
const tagtogStaffPermissions={list:'VIEW_STAFF',create:'CREATE_STAFF','package-access':'EDIT_STAFF_APPS',
  status:'EDIT_STAFF_STATUS',password:'RESET_STAFF_PASSWORD'};
const tagtogPermissionCodes=new Set([...defaultTagtogAdminPermissions,...Object.values(tagtogStaffPermissions)]);
function crmHandoff(url,required=false){try{return parseCrmHandoff(url,required);}catch(error){throw new HttpError(400,error.message);}}

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
function readPackageAccess(value) {
  const mode=value?.mode, applications=value?.applications;
  if (!['FOLLOW_PACKAGE','RESTRICTED'].includes(mode)||!Array.isArray(applications)
      || applications.some(code=>!packageAccessCodes.has(code))||new Set(applications).size!==applications.length
      || (mode==='FOLLOW_PACKAGE'&&applications.length!==0)) {
    throw new HttpError(400,'Pilih aturan akses aplikasi akun yang valid.');
  }
  return {mode,applications:[...applications].sort()};
}
function confirmPackageAccess(account, expected, message) {
  const actual=account?.packageAccess;
  if (!Number.isSafeInteger(actual?.version)||actual.version<1||actual.mode!==expected.mode
      || !Array.isArray(actual.applications)||[...actual.applications].sort().join(',')!==expected.applications.join(',')) {
    throw new HttpError(502,message);
  }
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
const positiveId = id => Number.isSafeInteger(id) && id>0;
const validCompanyScope = ids => Array.isArray(ids) && ids.length<=500 &&
  ids.every(positiveId) && new Set(ids).size===ids.length;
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
  try { const parsed = new URL(value, 'http://tagtog.invalid'); return parsed.origin === 'http://tagtog.invalid' && !parsed.pathname.startsWith('//') ? parsed.pathname + parsed.search : '/'; }
  catch { return '/'; }
}
const isApplicationLaunchPath = pathname => /^\/launch\/(pms|crm|ems|ems-scanner)$/.test(pathname);
const acceptsHtml = request => (request.headers.accept || '').split(',').some(entry => {
  const [type,...parameters]=entry.split(';').map(value=>value.trim().toLowerCase());
  return type==='text/html' && !parameters.some(value=>/^q\s*=\s*0(?:\.0*)?$/.test(value));
});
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
  return {clientId,redirectUri,sharedOffices:client.sharedOffices===true,companyId:client.companyId,appId:client.id,codeChallenge:challenge,codeChallengeMethod:'S256',state};
}
function applicationCatalog(config) {
  const positive=value=>Number.isSafeInteger(value)&&value>0;
  const origin=value=>{const parsed=new URL(value);if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.pathname!=='/'||parsed.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))throw new Error('Invalid company application address');return parsed.origin;};
  if(!positive(config.companyId))throw new Error('Configure the original company ID');
  if(config.pmsEnabled!==undefined&&typeof config.pmsEnabled!=='boolean')throw new Error('Invalid PMS enablement');
  const shared=config.sharedOfficeApps??[];
  if(!Array.isArray(shared)||new Set(shared).size!==shared.length||shared.some(id=>!['pms','crm','ems'].includes(id)))throw new Error('Invalid shared application catalog');
  const original={companyId:config.companyId,apps:{}};
  if(config.pmsEnabled!==false)original.apps.pms={clientId:config.ssoClientId,baseUrl:config.pmsBaseUrl,frontendUrl:config.pmsFrontendUrl,callbackUri:config.pmsCallbackUri};
  if(config.crmEnabled===true)original.apps.crm={clientId:config.crmSsoClientId,baseUrl:config.crmBaseUrl,frontendUrl:config.crmFrontendUrl,callbackUri:config.crmCallbackUri};
  if(config.emsEnabled===true)original.apps.ems={clientId:config.emsSsoClientId,baseUrl:config.emsBaseUrl,frontendUrl:config.emsFrontendUrl,callbackUri:config.emsCallbackUri,scannerOrigin:config.emsScannerOrigin};
  else if (config.emsScannerOrigin!==undefined) throw new Error('Scanner origin requires an enabled EMS workspace');
  if(config.companyInstances!==undefined&&!Array.isArray(config.companyInstances))throw new Error('Invalid company application catalog');
  const companies=new Set(),clients=new Set(),addresses=new Set([config.portalOrigin,config.iamBaseUrl,config.legacyIamBaseUrl]),rows=[];
  for(const company of [original,...(config.companyInstances||[])]){
    if(!company||!positive(company.companyId)||companies.has(company.companyId)||!company.apps||typeof company.apps!=='object'||Array.isArray(company.apps))throw new Error('Duplicate or invalid company application catalog');
    companies.add(company.companyId);
    for(const [id,app] of Object.entries(company.apps)){
      if(!['pms','crm','ems'].includes(id)||!app||typeof app.clientId!=='string'||!app.clientId.match(/^[A-Za-z0-9_-]{1,80}$/)||clients.has(app.clientId))throw new Error('Duplicate or invalid company application client');
      const baseUrl=origin(app.baseUrl),frontendUrl=origin(app.frontendUrl);
      const launchOnly=config.cloneLaunchOnly===true && company===original && ['crm','ems'].includes(id) && baseUrl===frontendUrl;
      if(launchOnly && (config.dataSync || config.backgroundSync))throw new Error('A dedicated backend is required for sync');
      if((baseUrl===frontendUrl && !launchOnly)||addresses.has(baseUrl)||addresses.has(frontendUrl)||app.callbackUri!==frontendUrl+'/api/tagtog/callback')throw new Error('Company application storage endpoints or callback overlap');
      clients.add(app.clientId);addresses.add(baseUrl);addresses.add(frontendUrl);
      const scannerOrigin=app.scannerOrigin===undefined ? undefined : origin(app.scannerOrigin);
      if (scannerOrigin!==undefined) {
        if (id!=='ems' || addresses.has(scannerOrigin)) throw new Error('Scanner origin must be separate from other application addresses');
        addresses.add(scannerOrigin);
      }
      rows.push(Object.freeze({id,sharedOffices:company===original&&shared.includes(id),companyId:company.companyId,clientId:app.clientId,baseUrl,launchOnly,frontendUrl,callbackUri:app.callbackUri,
        ...(scannerOrigin && {scannerOrigin})}));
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
function isAdmin(user) { return user?.passwordChangeRequired!==true && user?.platformAdmin===true && user.company==null && roleCodes(user).includes('SUPER_ADMIN'); }
function isTagtogAdmin(user) {
  return user?.status==='ACTIVE' && user.company==null && user.platformAdmin!==true &&
    user.passwordChangeRequired!==true && roleCodes(user).includes('TAGTOG_ADMIN');
}
function explicitTagtogPermissions(value) {
  if (!Array.isArray(value) || value.some(permission=>!tagtogPermissionCodes.has(permission)) ||
      new Set(value).size!==value.length) return null;
  const permissions=new Set(value);
  if (permissions.has('EDIT_PACKAGE')) permissions.add('VIEW_PACKAGE');
  if (Object.values(tagtogStaffPermissions).some(permission=>permissions.has(permission))) permissions.add('VIEW_STAFF');
  return [...permissions].sort();
}
function tagtogPermissions(user) {
  if (!isTagtogAdmin(user)) return [];
  if (user.tagtogAdminPermissions===undefined) return defaultTagtogAdminPermissions;
  return explicitTagtogPermissions(user.tagtogAdminPermissions)??[];
}
function requireTagtogPermission(session,permission) {
  if (!tagtogPermissions(session.user).includes(permission)) {
    throw new HttpError(403,'Izin untuk tindakan ini belum diberikan.','TAGTOG_PERMISSION_REQUIRED');
  }
}
function isOfficeAdmin(user) { return user?.officeAdmin===true && user.status==='ACTIVE' && activeCompany(user)!==null; }
const platformAdminPage = '/admin/platform-admins';
const isAdminPage = pathname => pathname==='/admin'||pathname==='/admin/ai-quota'||pathname===platformAdminPage;
const canOpenAdminPage = (page,user) => isAdmin(user) || (page==='/admin' && isTagtogAdmin(user));
function pageAfterLogin(value, user) {
  if (user.passwordChangeRequired===true) return '/set-password';
  const destination=safeReturnTo(value);
  const page=destination.split('?')[0];
  if ((isAdminPage(page)&&!canOpenAdminPage(page,user)) || (page==='/office'&&!isOfficeAdmin(user))) return '/';
  if (page==='/' && isTagtogAdmin(user)) return '/admin';
  return destination;
}
function activeCompany(user) {const company=user?.company;return Number.isSafeInteger(company?.id)&&company.id>0&&company.status==='ACTIVE'?company.id:null;}

function officeLoginPath(id) {
  return '/login?office='+id;
}

function createPortalServer(options={}) {
  const config={
    root:__dirname, portalOrigin:'http://127.0.0.1:4180', iamBaseUrl:'http://127.0.0.1:8181',
    pmsBaseUrl:'http://127.0.0.1:8182', pmsFrontendUrl:'http://127.0.0.1:8184',
    pmsCallbackUri:'http://127.0.0.1:8184/api/tagtog/callback', ssoClientId:'pms-local',
    crmEnabled:false, crmBaseUrl:'http://127.0.0.1:8186', crmFrontendUrl:'http://127.0.0.1:8188',
    crmCallbackUri:'http://127.0.0.1:8188/api/tagtog/callback', crmSsoClientId:'crm-local',
    emsEnabled:false, emsBaseUrl:'http://127.0.0.1:8189', emsFrontendUrl:'http://127.0.0.1:8190',
    emsCallbackUri:'http://127.0.0.1:8190/api/tagtog/callback', emsSsoClientId:'ems-local',
    sessionTtlMs:180*24*60*60*1000, fetch:globalThis.fetch, ...options
  };
  for (const name of ['portalOrigin','iamBaseUrl','pmsBaseUrl','pmsFrontendUrl','crmBaseUrl','crmFrontendUrl','emsBaseUrl','emsFrontendUrl']) {
    const parsed=new URL(config[name]);
    if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Invalid '+name);
    config[name]=parsed.origin;
  }
  const canonicalEmsOrigin='https://ems.tagtog.id';
  let emsScopeRelay=null;
  if (config.emsScopeRelayUrl!==undefined) {
    const parsed=new URL(config.emsScopeRelayUrl);
    if (config.portalOrigin!=='https://portal.tagtog.id' || parsed.protocol!=='http:' ||
        !/^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(parsed.hostname) ||
        !parsed.port || config.emsScopeRelayUrl!==parsed.origin) {
      throw new Error('Invalid private EMS scope relay');
    }
    emsScopeRelay=parsed.origin;
  }
  const applicationSettingsEnabled=embeddedSettingsEnabled(config);
  const directoryBridges = new Map();
  if (config.directoryPilots !== undefined && !Array.isArray(config.directoryPilots)) {
    throw new Error('Invalid local Directory pilots');
  }
  for (const pilot of [config.directoryPilot, ...(config.directoryPilots ?? [])]) {
    const bridge = createDirectoryBridge({pilot, portalOrigin:config.portalOrigin, fetch:config.fetch, HttpError});
    if (!bridge) continue;
    if (directoryBridges.has(bridge.companyId)) throw new Error('Duplicate local Directory company');
    directoryBridges.set(bridge.companyId, bridge);
  }
  if (config.crmEnabled && (config.crmEnabled !== true || config.crmSsoClientId === config.ssoClientId || config.crmCallbackUri !== config.crmFrontendUrl+'/api/tagtog/callback')) throw new Error('Invalid CRM client registration');
  if (config.emsEnabled && (config.emsEnabled !== true || !config.emsSsoClientId || [config.ssoClientId, config.crmEnabled && config.crmSsoClientId].includes(config.emsSsoClientId) || config.emsCallbackUri !== config.emsFrontendUrl+'/api/tagtog/callback')) throw new Error('Invalid EMS client registration');
  if(config.loginTrustLocalProxy!==undefined&&typeof config.loginTrustLocalProxy!=='boolean')throw new Error('Invalid login proxy trust configuration');
  if(config.packageAccessPolicy!==undefined&&typeof config.packageAccessPolicy!=='boolean')throw new Error('Invalid package access policy configuration');
  if(config.officeOwnerOnCreate!==undefined&&typeof config.officeOwnerOnCreate!=='boolean')throw new Error('Invalid first owner configuration');
  if(config.officeStaffPmsProvisioning!==undefined&&typeof config.officeStaffPmsProvisioning!=='boolean')throw new Error('Invalid office staff PMS provisioning configuration');
  if(config.officeStaffCrmProvisioning!==undefined&&typeof config.officeStaffCrmProvisioning!=='boolean')throw new Error('Invalid office staff CRM provisioning configuration');
  const packageAccessPolicy=config.packageAccessPolicy===true;
  if(config.nativePermissionOwner!==undefined && !['application','portal'].includes(config.nativePermissionOwner)) {
    throw new Error('Invalid native permission owner');
  }
  const applicationOwnedPermissions=config.nativePermissionOwner==='application';
  if(config.loginModernTimeoutMs!==undefined&&(!Number.isSafeInteger(config.loginModernTimeoutMs)||config.loginModernTimeoutMs<defaultIamTimeoutMs||config.loginModernTimeoutMs>maxModernLoginTimeoutMs))throw new Error('Invalid modern IAM login timeout');
  const routing=createIamRouting(config);
  const officeLookupKeyFile=config.officeLoginLookupKeyFile;
  const officeLinkEnabled=officeLookupKeyFile!==undefined;
  if (officeLinkEnabled && (!routing.enabled || typeof officeLookupKeyFile!=='string' || !path.isAbsolute(officeLookupKeyFile))) {
    throw new Error('Invalid office sign-in configuration');
  }
  const officeIamOrigin=config.officeIamBaseUrl;
  if (officeIamOrigin!==undefined && (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(officeIamOrigin)
      || Number(officeIamOrigin.split(':').at(-1))>65535)) {
    throw new Error('Invalid office IAM origin');
  }
  const loginRoutingLookup=createLoginRoutingLookup({
    config,routing,fetch:config.fetch,makeError:(status,message)=>new HttpError(status,message),
  });
  const activateAccount=createAccountActivation({
    helper:config.accountActivationHelper, keyFile:config.accountActivationHelperKeyFile, routing, fetch:config.fetch,
    makeError:(status,message)=>new HttpError(status,message)
  });
  config.legacyIamBaseUrl=routing.legacy;
  config.applicationCatalog=applicationCatalog(config);
  const localRunner = config.localOfficeRunner;
  if (localRunner) {
    if (config.tagtogIamOnly!==true || !applicationOwnedPermissions || !packageAccessPolicy ||
        config.officeOwnerOnCreate !== true || officeIamOrigin || officeLinkEnabled ||
        config.sharedOfficeApps?.length || localRunner.portalOrigin!==config.portalOrigin || localRunner.iamBaseUrl!==config.iamBaseUrl ||
        ![config.portalOrigin,config.iamBaseUrl].every(origin=>/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) ||
        typeof localRunner.prepare !== 'function') throw new Error('Office setup requires a dedicated local TAGTOG runner');
    config.applicationCatalog = [...config.applicationCatalog];
    config.projectImport ??= {companies:[]};
  }
  const syncPilot=manualSyncPilot(config);
  const assignedSync=assignedEventSync(config);
  const privateSyncApps=syncPilot||assignedSync;
  const nativeProfiles=nativeProfileBackends(config.applicationCatalog,config.nativeApplicationProfiles,
    [config.portalOrigin,config.iamBaseUrl,config.legacyIamBaseUrl,config.officeIamBaseUrl]);
  const officeEmsApp=config.officeEmsFirstAdminOrigin && config.applicationCatalog.find(app=>
    app.id==='ems' && app.companyId===config.companyId && app.launchOnly &&
    app.frontendUrl===config.officeEmsFirstAdminOrigin && app.baseUrl===config.officeEmsFirstAdminOrigin);
  if (config.officeEmsFirstAdminOrigin!==undefined && (!routing.enabled || !officeEmsApp)) {
    throw new Error('Invalid office EMS clone configuration');
  }
  const officeEmsClients=new Map();
  if (config.officeEmsManagementDist!==undefined && (typeof config.officeEmsManagementDist!=='string' || !path.isAbsolute(config.officeEmsManagementDist))) {
    throw new Error('Configure an absolute EMS Management build directory');
  }
  if (config.officeEmsSettings!==undefined && !Array.isArray(config.officeEmsSettings)) {
    throw new Error('Invalid office EMS settings configuration');
  }
  for (const row of config.officeEmsSettings||[]) {
    const app=config.applicationCatalog.find(item=>item.companyId===row?.companyId&&item.id==='ems');
    if (!app || officeEmsClients.has(app.companyId) || typeof row.clientSecret!=='string' || row.clientSecret.length<32) {
      throw new Error('Invalid office EMS client registration');
    }
    officeEmsClients.set(app.companyId,{...app,clientSecret:row.clientSecret});
  }
  const accountAppAccess=routing.enabled?createAccountApplicationAccess({
    iam, makeError:(status,message)=>new HttpError(status,message), applicationCatalog:config.applicationCatalog
  }):null;
  const centralPermissions=applicationOwnedPermissions ? null : createCentralPermissions({
    settings:config.centralPermissions,catalog:config.applicationCatalog,fetch:config.fetch,
    reservedOrigins:[config.portalOrigin,config.iamBaseUrl,config.legacyIamBaseUrl],
    getAccess:accountAppAccess?.managementAccess,getRoster:accountAppAccess?.managementDirectory,
    makeError:(status,message)=>new HttpError(status,message)
  });
  const staffPmsInstance=routing.pmsStaffOnboarding
    ?config.applicationCatalog.find(app=>app.id==='pms'&&app.companyId===config.companyId):null;
  const pmsStaffOnboarding=staffPmsInstance?createPmsStaffOnboarding({
    companyId:config.companyId, iam, accountAppAccess,
    ensureReady:()=>ensureInstance(config.companyId,'pms',true),
    provision:(session,subject)=>upstream(staffPmsInstance.baseUrl,`/api/tagtog/admin/links/${subject}/provision`,{method:'POST',token:session.accessToken}),
    makeError:(status,message,code)=>new HttpError(status,message,code)
  }):null;
  const hasWorkspaceApplications=config.applicationCatalog.length>0 || !!localRunner;
  const browserLogoutEnabled = config.browserLogout ?? (process.env.TAGTOG_BROWSER_LOGOUT === 'true');
  // Only newly issued Portal sessions can identify all the SSO grants they issued.
  // Do not accept a client-supplied session ID or forward the Portal cookie to IAM.
  const scopedLogout = session => session.browserLogout === true && session.issuer === routing.modern;
  const loginGroup = session => crypto.createHash('sha256').update('tagtog:portal-login:v1:').update(session.id).digest('hex');
  const delegatedEmsStaff=(session,companyId)=>iam(session,'/api/tagtog-admin/companies/'+companyId+'/ems-staff');
  const packageProvisioning = applicationOwnedPermissions && packageAccessPolicy;
  const roleBackends = new Map(nativeProfiles);
  if (staffPmsInstance && !roleBackends.has(staffPmsInstance) && applicationOwnedPermissions) {
    roleBackends.set(staffPmsInstance, {baseUrl:staffPmsInstance.baseUrl});
  }
  if (packageProvisioning) {
    for (const app of config.applicationCatalog) {
      if (!app.launchOnly && !roleBackends.has(app) && ['pms','crm','ems'].includes(app.id)) {
        roleBackends.set(app, {baseUrl:app.baseUrl});
      }
    }
  }
  const staffProvisioning = packageProvisioning || roleBackends.size ? createStaffProvisioning({
    catalog:config.applicationCatalog, iam, ensureReady:ensureInstance,
    available:instance=>roleBackends.has(instance),
    supportsInitialRole:(session,instance)=>roleBackends.has(instance) && isAdmin(session.user),
    readEntitlement:(session,companyId,userId)=>isTagtogAdmin(session.user)
      ? iam(session,'/api/tagtog-admin/companies/'+companyId+'/ems-staff/'+userId)
      : iam(session,'/api/users/'+userId+'/staff-entitlements?companyId='+companyId),
    provision:(session, instance, subject, body)=>upstream(nativeProfiles.get(instance)?.baseUrl ?? instance.baseUrl, '/api/tagtog/admin/links/'+subject+'/provision',
      {method:'POST',token:session.accessToken,body,timeoutMs:15000}),
    makeError:(status,message)=>new HttpError(status,message)
  }) : null;
  const staffRoles = createStaffRoles({
    backends: roleBackends, authorize: session => isAdmin(session.user) && !legacySession(session),
    ensureReady: ensureInstance, request: upstream,
    provision: (session,companyId,userId,code,role) =>
      staffProvisioning.run(session,companyId,userId,{},code,{[code]:role},code==='EMS'),
    makeError: (status,message) => new HttpError(status,message),
  });
  const packageEmsSetup = packageProvisioning ? createPackageEmsSetup({
    iam,
    readPackage:(session,companyId)=>iam(session,(isTagtogAdmin(session.user)?'/api/tagtog-admin':'/api')+'/companies/'+companyId+'/package'),
    readDelegatedStaff:delegatedEmsStaff,
    delegated:session=>isTagtogAdmin(session.user),
    provision:(session,companyId,userId)=>staffProvisioning.run(session,companyId,userId,{},'EMS'),
    sessionActive:session=>!session.signingOut && session.expiresAt>Date.now() &&
      (isAdmin(session.user)||tagtogPermissions(session.user).includes('EDIT_PACKAGE'))
  }) : null;
  const aiQuota=config.aiQuota?createAiQuotaService({stateDirectory:config.aiQuota.stateDirectory,allowedBaseUrls:config.aiQuota.allowedBaseUrls,fetch:config.fetch}):null;
  const aiHttp=createAiHttp({settings:config.aiQuota,catalog:config.applicationCatalog,iamOrigin:config.iamBaseUrl,fetch:config.fetch,service:aiQuota});
  const secure=new URL(config.portalOrigin).protocol==='https:';
  const sessions=createPortalSessions(config.sessionStore,[routing.modern,routing.legacy]);
  const loginThrottle=createLoginThrottle({limited:()=>new HttpError(429,'Too many sign-in attempts. Wait one minute.')});
  const passwordChangeThrottle=createLoginThrottle({limited:()=>new HttpError(429,'Terlalu banyak percobaan. Coba lagi dalam satu menit.')});
  const serviceAuth=createServiceAuth({settings:config.backgroundSync||null,catalog:config.applicationCatalog,syncSettings:config.dataSync||null,iamOrigin:config.iamBaseUrl,fetch:config.fetch});
  const isPilotActor=session=>syncPilot?.isActor(session.user,
    sessions.get(session.id)===session&&session.passwordAuthenticated===true&&!serviceAuth.isServiceSession(session));
  const backgroundStore=createBackgroundStore({directory:config.backgroundSync?.stateDirectory||null,companyIds:serviceAuth.companyIds()});
  const projectImport=createProjectImport({settings:config.projectImport,catalog:config.applicationCatalog,profiles:nativeProfiles,
    fetch:config.fetch,iam,ensureInstance,assertAccess:assertProjectImportAccess});
  function attachLocalOffice(job,{instance,importSource},apps) {
    const id=job.company.id;
    if (instance?.companyId!==id || Object.keys(instance.apps).length!==apps.length ||
        !apps.every(code=>Object.hasOwn(instance.apps,code.toLowerCase())) ||
        (importSource && importSource.companyId!==id)) throw new Error('Office scope mismatch');
    const current=config.companyInstances||[];
    const companyInstances=[...current.filter(r=>r.companyId!==id),instance];
    const all=applicationCatalog({...config,companyInstances}).filter(r=>r.companyId===id);
    const attached=config.applicationCatalog;
    const previous=attached.filter(r=>r.companyId===id);
    if (previous.some(r=>!all.some(next=>next.id===r.id && next.clientId===r.clientId &&
        next.baseUrl===r.baseUrl && next.frontendUrl===r.frontendUrl && next.callbackUri===r.callbackUri))) {
      throw new Error('Existing office applications cannot be replaced');
    }
    // Preserve the actual instance objects. They key the active SSO and role maps.
    const rows=all.filter(row=>!previous.some(old=>old.id===row.id));
    if (!rows.length) return;
    if (!rows.every(row=>[row.frontendUrl,row.baseUrl].every(u=>/^http:\/\/127\.0\.0\.1:\d+$/.test(u)))) {
      throw new Error('Local office addresses required');
    }
    const entries=rows.map(row=>({companyId:id,app:row.id}));
    const profiles=nativeProfileBackends([...attached,...rows],entries,
      [config.portalOrigin,config.iamBaseUrl,...Array.from(nativeProfiles.values(),p=>p.baseUrl)]);
    attached.push(...rows);
    try {
      if (importSource && rows.some(r=>r.id==='pms'||r.id==='crm')) projectImport.addOffice(importSource);
    } catch(error) { attached.splice(-rows.length); throw error; }
    for (const [app,backend] of profiles) {
      roleBackends.set(app,backend);
      nativeProfiles.set(app,backend);
    }
    config.companyInstances=companyInstances;
  }
  const officeSetup = localRunner ? require('./office-setup.cjs').createOfficeSetup({
    runner:localRunner,createOffice:createOfficeWithOwner,attach:attachLocalOffice,iam,readRoles:staffRoles.list,
    provision:(session,companyId,userId,roles)=>staffProvisioning.run(session,companyId,userId,{},undefined,roles),
    active:session=>sessions.get(session.id)===session && !session.signingOut && session.expiresAt>Date.now() &&
      session.issuer===routing.modern && isAdmin(session.user),
    makeError:(status,message)=>new HttpError(status,message),
  }) : null;
  function localPackageUpdate(request,session,companyId,body,commit) {
    if (!officeSetup || request.method!=='PUT') return commit();
    if (!['127.0.0.1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) throw new HttpError(404,'Not found.');
    if (!officeSetup.managed(companyId) && Array.isArray(body?.applications) &&
        body.applications.some(code=>!config.applicationCatalog.some(r=>r.companyId===companyId && r.id.toUpperCase()===code))) {
      throw new HttpError(422,'Kantor ini belum terdaftar untuk penyiapan otomatis. Paket belum diubah.');
    }
    return officeSetup.changePackage(session,companyId,body,commit);
  }
  const dataSync=createDataSync({settings:privateSyncApps?.settings||config.dataSync||null,catalog:privateSyncApps?.catalog||config.applicationCatalog,pilot:syncPilot,crmEventOnly:!!assignedSync,allowedCrmEventIds:assignedSync?.allowedCrmEventIds,selfServiceSetup:assignedSync?.selfServiceSetup,setupCrmEventIds:assignedSync?.setupCrmEventIds,iamOrigin:config.iamBaseUrl,fetch:config.fetch,iam:(session,endpoint,options)=>iam(session,endpoint,options),ensureInstance:(companyId,app)=>ensureInstance(companyId,app,true),assertAccess:assertDataSyncAccess,
    assertSetupAccess:assignedSync?.selfServiceSetup===true ? session=>assertDataSyncAccess(session,true) : undefined,
    isServiceSession:session=>serviceAuth.isServiceSession(session),backgroundManaged:(companyId,projectId)=>serviceAuth.available(companyId)&&backgroundStore.get(companyId,projectId)?.enabled===true});
  const backgroundControl=createBackgroundControl({auth:serviceAuth,bridge:dataSync,store:backgroundStore,iam:(session,endpoint,options)=>iam(session,endpoint,options),assertAccess:assertDataSyncAccess});
  const backgroundAlerts=createBackgroundAlerts({store:backgroundStore,assertAccess:assertDataSyncAccess,available:companyId=>serviceAuth.available(companyId),isServiceSession:session=>serviceAuth.isServiceSession(session)});
  const backgroundWorker=createBackgroundWorker({store:backgroundStore,lockDirectory:config.backgroundSync?.stateDirectory||null,execute:async(row,guard)=>dataSync.backgroundRun(serviceAuth.session(row.companyId,row.scope),row.scope,guard)});
  function setCookie(res, id, ttl=Math.floor(config.sessionTtlMs/1000)) { res.setHeader('Set-Cookie',`tagtog_session=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl}${secure?'; Secure':''}`); }
  function clearCookie(res) {setCookie(res,'',0);}
  function writeSessions(write) {
    try {return write();}
    catch {throw new HttpError(503,'Penyimpanan sesi TAGTOG sedang tidak tersedia. Coba lagi sebentar.');}
  }
  function removeSessions(predicate) {
    const closing=[...sessions].filter(([,session])=>predicate(session));
    writeSessions(()=>sessions.deleteMany(closing.map(([id])=>id)));
    for(const [,session] of closing)session.signingOut=true;
  }
  function assertOrigin(request) {if (request.headers.origin!==config.portalOrigin) throw new HttpError(403,'This request must come from the TAGTOG portal.');}
  function assertCsrf(request, session, expected=session.csrfToken) {
    const supplied=String(request.headers['x-csrf-token']||'');
    if (!/^[A-Za-z0-9_-]{43}$/.test(supplied) || !crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected))) throw new HttpError(403,'Reload the portal and try again.');
  }
  async function upstream(base, endpoint, {token,method='GET',body,timeoutMs=defaultIamTimeoutMs,includeStatus=false}={}) {
    const options = {method, headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{}), signal:AbortSignal.timeout(timeoutMs), redirect:'error'};
    const operation = authOperations.get(endpoint);
    let response;
    if (operation) {
      response = await fetchAuth(config.fetch, base + endpoint, options, operation);
    } else {
      try { response = await config.fetch(base + endpoint, options); }
      catch { throw new HttpError(503,'The sign-in service is unavailable. Try again shortly.'); }
    }
    let payload=null;
    const passwordChange=endpoint==='/api/me/password'||officeStaffPasswordRoute.test(endpoint)||
      endpoint.match(tagtogAdminStaffRoute)?.[3]==='password'||
      (endpoint.startsWith('/api/')&&(adminPasswordRoute.test(endpoint.slice(4))||Boolean(endpoint.slice(4).match(platformAdminRoute)?.[2])));
    if (response.ok&&passwordChange&&response.status!==204) throw new HttpError(502,'Perubahan password belum dapat dikonfirmasi.');
    if (response.status!==204) {try {payload=await response.json();} catch {if(response.ok)throw new HttpError(502,'The sign-in service returned an invalid response.');}}
    if (!response.ok) {
      if (/^\/api\/tagtog\/admin\/companies\/[1-9]\d*\/first-super-admin$/.test(endpoint)) {
        if (response.status===409) throw new HttpError(409,'Kantor sudah memiliki Super Admin EMS. Buka kembali pengaturan untuk melihatnya.');
        if (response.status===422) throw new HttpError(422,'Staf ini belum memiliki profil EMS aktif dengan akses kantor yang sesuai.');
      }
      if (passwordChange&&response.status===400&&payload?.error?.code==='CURRENT_PASSWORD_INVALID') {
        throw new HttpError(400,'Password saat ini salah.','CURRENT_PASSWORD_INVALID');
      }
      if (passwordChange&&response.status===400&&payload?.error?.code==='PASSWORD_UNCHANGED') {
        throw new HttpError(400,'Pilih password baru yang berbeda dari password pengguna saat ini.','PASSWORD_UNCHANGED');
      }
      if (response.status===409 && payload?.error?.code==='OFFICE_STAFF_LIMIT_REACHED') {
        const message=endpoint.endsWith('/staff-creation')
          ? 'Batas akun tidak bisa lebih kecil dari jumlah staf aktif.'
          : 'Kantor ini sudah mencapai batas akun staf aktif.';
        throw new HttpError(409,message,'OFFICE_STAFF_LIMIT_REACHED');
      }
      if (response.status===409 && payload?.error?.code==='PACKAGE_INACTIVE') {
        throw new HttpError(409,'Paket kantor harus aktif untuk menambah atau mengaktifkan staf.','PACKAGE_INACTIVE');
      }
      if (method === 'PUT' && response.status === 409 &&
          /^\/api\/tagtog\/office\/staff\/[1-9]\d*\/role$/.test(endpoint) &&
          ['CRM_LAST_ADMIN','PMS_MANAGEMENT_LAST_ADMIN','EMS_LAST_OFFICE_ADMIN'].includes(payload?.error?.code ?? payload?.error)) {
        throw new HttpError(409,'Tetapkan admin lain sebelum mengganti peran ini.','LAST_OFFICE_APP_ADMIN');
      }
      const conflict=endpoint==='/api/companies/with-owner'?'Kode kantor atau email owner sudah digunakan. Periksa akun dan kantor yang ada.'
        :/^\/api\/(?:tagtog-admin\/)?companies\/[1-9]\d*\/package$/.test(endpoint)?'Paket sudah diubah admin lain. Muat ulang paket sebelum menyimpan.'
        :endpoint==='/api/platform-admins'?'Email admin sudah terdaftar. Periksa daftar akun.'
        :/^\/api\/platform-admins\/[1-9]\d*$/.test(endpoint)?'Pengaturan admin sudah berubah. Buka kembali akun sebelum menyimpan.'
        :/\/package-access$/.test(endpoint)?'Pengaturan akses sudah berubah. Buka kembali pengaturan staf.'
        :((packageAccessPolicy&&endpoint==='/api/users')||endpoint==='/api/office/staff'||/^\/api\/tagtog-admin\/companies\/[1-9]\d*\/staff$/.test(endpoint))&&method==='POST'?'Email akun sudah terdaftar. Cari akun yang ada di daftar pengguna.'
        :endpoint.startsWith('/api/companies')?'Kode company sudah digunakan atau company masih memiliki anggota.': 'This account needs an explicit link to the correct existing application user.';
      const message=response.status===401?'Your sign-in details or session are not valid.':response.status===403?'You do not have permission for this action.':response.status===409?conflict:response.status===400?'Please check the entered details.':'The request could not be completed.';
      const pmsLinkConflict=response.status===409&&/^\/api\/tagtog\/admin\/links\/[1-9]\d*\/provision$/.test(endpoint)
        &&[payload?.code,payload?.error?.code,payload?.error,payload?.message].includes(needsLink);
      throw new HttpError([400,401,403,404,409,422,429].includes(response.status)?response.status:502,message,pmsLinkConflict?needsLink:undefined);
    }
    const data=payload && Object.hasOwn(payload,'data') ? payload.data : payload;
    return includeStatus ? {data,status:response.status} : data;
  }
  const legacySession = session => session.issuer===routing.legacy;
  const canChangePassword = session => session.issuer===routing.modern;
  async function selectIam(email, pmsStaff=false) {
    try {return await (pmsStaff ? routing.selectPms(email) : routing.select(email));}
    catch {
      console.warn('[portal-auth]', {operation:'routing', reason:'roster'});
      throw new HttpError(503, authUnavailable);
    }
  }
  async function resolveLoginIssuer(email, pmsStaff) {
    const issuer=await selectIam(email,pmsStaff);
    if (!loginRoutingLookup||pmsStaff||issuer!==routing.legacy) return {issuer};
    if (!validLookupEmail(email)) return {issuer:null};
    // Only a new, registered modern identity can override the legacy default.
    const legacy=await loginRoutingLookup(routing.legacy,email);
    if (legacy.exists) return {issuer:routing.legacy};
    const modern=await loginRoutingLookup(routing.modern,email);
    return modern.registered ? {issuer:routing.modern,subject:modern.subject} : {issuer:null};
  }
  async function officeLoginRecord(email) {
    try {
      const key=await readPrivateHexKey(officeLookupKeyFile);
      const response=await config.fetch(routing.modern+'/api/internal/login-routing/lookup',{
        method:'POST',headers:{Accept:'application/json','Content-Type':'application/json',Authorization:'Bearer '+key},
        body:JSON.stringify({email}),redirect:'error',signal:AbortSignal.timeout(3500),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(()=>{});
        throw new Error('Office login lookup rejected');
      }
      const {data}=await response.json();
      if (typeof data?.exists!=='boolean'||typeof data.registered!=='boolean'
          || (data.registered ? !data.exists||!positiveId(data.subject) : Object.hasOwn(data,'subject'))) {
        throw new Error('Invalid office lookup response');
      }
      return data;
    } catch {
      throw new HttpError(503,'Login kantor sedang tidak tersedia. Coba lagi sebentar.');
    }
  }
  async function checkNewStaffLogin(email) {
    if (loginRoutingLookup) return registerStaffLogin({email});
    if (officeLinkEnabled) {
      if ((await officeLoginRecord(email)).exists) throw new HttpError(409,'Email ini sudah terdaftar di TAGTOG.');
      return;
    }
    if (await selectIam(email)!==routing.modern) {
      throw new HttpError(409,'Email baru belum dapat dipakai untuk masuk TAGTOG.');
    }
  }
  async function registerStaffLogin(body) {
    const email=normalizeEmail(body.email);
    if (!validLookupEmail(email)) throw new HttpError(400,'Gunakan alamat email yang valid.');
    if ((await loginRoutingLookup(routing.legacy,email)).exists
        ||(await loginRoutingLookup(routing.modern,email)).exists) {
      throw new HttpError(409,'Email sudah terdaftar. Cari akun yang sudah ada sebelum menambahkan staf.');
    }
    return {...body,email,registerPortalLogin:true};
  }
  async function updateStaffProfile(session,targetId,body) {
    if ((!applicationOwnedPermissions && !centralPermissions?.accountManagement) || legacySession(session) || session.issuer!==routing.modern)
      throw new HttpError(404,'Pengaturan profil staf belum tersedia.');
    if (!Number.isSafeInteger(targetId)||targetId===session.user.id||
        Object.keys(body).sort().join(',')!=='companyId,email,expectedEmail,expectedName,fullName'||
        !Number.isSafeInteger(body.companyId)||body.companyId<1)
      throw new HttpError(400,'Pilih staf dan company yang valid.');
    const email=normalizeEmail(body.email);
    const fullName=typeof body.fullName==='string'?body.fullName.trim():'';
    if (!validLookupEmail(email)||!fullName||fullName.length>160||/[\u0000-\u001f\u007f]/.test(fullName))
      throw new HttpError(400,'Periksa nama dan alamat email staf.');
    const target=await iam(session,'/api/users/'+targetId);
    if (target?.id!==targetId||target.company?.id!==body.companyId||target.platformAdmin===true||roleCodes(target).includes('SUPER_ADMIN'))
      throw new HttpError(404,'Staf tidak ditemukan di company ini.');
    if (target.email!==body.expectedEmail||target.fullName!==body.expectedName)
      throw new HttpError(409,'Profil staf sudah berubah. Muat ulang lalu coba lagi.');
    if (email!==target.email) {
      if (loginRoutingLookup) await registerStaffLogin({email});
      else if (await selectIam(email)!==routing.modern) throw new HttpError(409,'Alamat baru belum dapat dipakai untuk masuk TAGTOG.');
    }
    const result=await iam(session,'/api/users/'+targetId+'/profile',{method:'PUT',body:{...body,email,fullName}});
    if (result?.id!==targetId||result.email!==email||result.fullName!==fullName)
      throw new HttpError(502,'IAM belum mengonfirmasi perubahan profil. Muat ulang sebelum mencoba lagi.');
    if (email!==target.email) revokePortalSessions(session.issuer,targetId);
    return result;
  }
  async function refresh(session,force=false) {
    if (session.tokensAwaitingSave) {
      writeSessions(()=>sessions.save(session));
      session.tokensAwaitingSave=false;
    }
    if (!force && session.accessExpiresAt>Date.now()+30000) return;
    if (!session.refreshing) session.refreshing=(async()=>{
      const result=await upstream(session.issuer,'/api/auth/refresh',{method:'POST',body:{refreshToken:session.refreshToken}});
      if (!result?.accessToken || !result.refreshToken || !Number.isFinite(result.expiresIn)) throw new HttpError(502,'The sign-in service returned an invalid session.');
      session.accessToken=result.accessToken; session.refreshToken=result.refreshToken; session.accessExpiresAt=Date.now()+result.expiresIn*1000;
      session.tokensAwaitingSave=true;
      writeSessions(()=>sessions.save(session));
      session.tokensAwaitingSave=false;
    })().finally(()=>{session.refreshing=null;});
    return session.refreshing;
  }
  async function iam(session,endpoint,options={}) {
    if(serviceAuth.isServiceSession(session)){if(endpoint!=='/api/sso/authorize'||options.method!=='POST')throw new BackgroundError(403,'Worker hanya dapat meminta akses penghubung data.');return serviceAuth.authorize(session,options.body);}
    if (endpoint === '/api/sso/authorize' && scopedLogout(session)) {
      if (session.signingOut) throw new HttpError(401, 'Sesi TAGTOG berakhir.');
      options = {...options, body:{...options.body,portalLoginGroup:loginGroup(session)}};
      const pending = session.authorizing ??= new Set();
      const op = authorizedRequest(session, endpoint, options);
      pending.add(op);
      try { return await op; } finally { pending.delete(op); }
    }
    return authorizedRequest(session, endpoint, options);
  }
  async function authorizedRequest(session,endpoint,options) {
    await refresh(session);
    try {return await upstream(session.issuer,endpoint,{...options,token:session.accessToken});}
    catch(error) {if(error.status!==401)throw error;await refresh(session,true);return upstream(session.issuer,endpoint,{...options,token:session.accessToken});}
  }
  async function officeIam(session,endpoint,options={}) {
    if (!officeIamOrigin) return iam(session,endpoint,options);
    await refresh(session);
    return upstream(officeIamOrigin,endpoint,{...options,token:session.accessToken});
  }
  async function officeIdentity(session,user) {
    if (!officeIamOrigin || session.issuer!==routing.modern) return user;
    try {
      const record=await upstream(officeIamOrigin,'/api/me',{token:session.accessToken,timeoutMs:1200});
      if (record?.id===user.id && normalizeEmail(record.email)===normalizeEmail(user.email) &&
          record.status===user.status && activeCompany(record)===activeCompany(user) &&
          typeof record.officeAdmin==='boolean') return {...user,officeAdmin:record.officeAdmin};
    } catch {
      // Office operations require confirmation from the configured office IAM.
    }
    return {...user,officeAdmin:undefined};
  }
  async function identity(session,initialTimeoutMs) {
    const user=initialTimeoutMs===undefined
      ? await iam(session,'/api/me')
      : await upstream(session.issuer,'/api/me',{token:session.accessToken,timeoutMs:initialTimeoutMs});
    if (routing.enabled && (!Number.isSafeInteger(user?.id) || user.id<1
      || normalizeEmail(user.email)!==session.email
      || (session.user && user.id!==session.user.id)
      || (session.pmsStaff && activeCompany(user)!==config.companyId)
      || (session.officeCompanyId && (session.issuer!==routing.modern||user.id!==session.officeSubject||
          activeCompany(user)!==session.officeCompanyId||user.platformAdmin===true||user.actorType==='SERVICE')))) {
      throw new HttpError(403,'Your sign-in details or session are not valid.');
    }
    return legacySession(session) ? {...user,company:null,platformAdmin:false,officeAdmin:false,passwordChangeRequired:false,
      roles:(user.roles||[]).filter(role=>(typeof role==='string'?role:role.code)!=='TAGTOG_ADMIN')} : officeIdentity(session,user);
  }
  async function authenticate(request,res,{optional=false,admin=false,allowPasswordSetup=false}={}) {
    const id=cookieValue(request); const session=sessions.get(id);
    if (!session || session.signingOut || session.expiresAt<=Date.now()) {writeSessions(()=>sessions.delete(id));if(id)clearCookie(res);if(optional)return null;throw new HttpError(401,'Please sign in to TAGTOG.');}
    try {session.user=await identity(session);} catch(error) {if(error.status===401 || error.status===403){writeSessions(()=>sessions.delete(id));clearCookie(res);if(optional)return null;}throw error;}
    if (sessions.get(id)!==session || session.signingOut || session.user?.status!=='ACTIVE') {writeSessions(()=>sessions.delete(id));clearCookie(res);if(optional)return null;throw new HttpError(401,'Your account is not active.');}
    if (session.user.passwordChangeRequired===true && !allowPasswordSetup) {
      throw new HttpError(403,'Ganti password sementara sebelum membuka TAGTOG.','PASSWORD_CHANGE_REQUIRED');
    }
    if (admin && !isAdmin(session.user)) throw new HttpError(403,'Administrator access is required.');
    return session;
  }
  const officeStaffEnabled = session => session.issuer===routing.modern && typeof session.user?.officeAdmin==='boolean';
  const canOpenOfficeUsers = session => session.issuer===routing.modern && isOfficeAdmin(session.user);
  const officeRoles = createOfficeStaffRoles({
    officeAppAdmins: config.officeAppAdmins ?? (process.env.TAGTOG_OFFICE_APP_ADMINS === 'true'),
    backends: roleBackends, ensureReady: ensureInstance, request: upstream,
    authorize: session => packageProvisioning && canOpenOfficeUsers(session) && !session.pmsStaff &&
      !session.user.platformAdmin && session.user.actorType!=='SERVICE' && !session.user.passwordChangeRequired,
    readDirectory: (session,companyId) => readOfficeDirectory(session,'/api/office/staff',companyId),
    makeError: (status,message) => new HttpError(status,message),
  });
  const canManageCloneEms = (session, app, rights) => Boolean(officeEmsApp && app===officeEmsApp &&
    session.issuer===routing.modern && activeCompany(session.user)===officeEmsApp.companyId &&
    rights?.scope==='WORKSPACE' && rights.canManageEms===true);
  const canReviewDirectory = session => directoryBridges.has(activeCompany(session.user)) && session.issuer===routing.modern &&
    !session.pmsStaff && session.user.actorType!=='SERVICE' && session.user.platformAdmin!==true &&
    session.user.passwordChangeRequired!==true && isOfficeAdmin(session.user);
  const canChangeStaffCreationSettings = session => session.issuer===routing.modern && isAdmin(session.user) &&
    (config.officeStaffCreationSettings ?? !officeLinkEnabled);
  const canCreateOfficeStaff = session => session.issuer===routing.modern && isOfficeAdmin(session.user) &&
    ((!officeLinkEnabled && config.officeStaffCreationSettings===undefined) || (config.officeOwnerOnCreate===true && !session.pmsStaff &&
      (!session.officeCompanyId || session.officeCompanyId===activeCompany(session.user))));
  const canChangeOfficeStaffPassword = session => officeStaffEnabled(session) && isOfficeAdmin(session.user) &&
    !session.pmsStaff && (config.officeStaffPasswordEnabled ?? typeof session.user.passwordChangeRequired==='boolean');
  const officeOwnerOnCreate = session => config.officeOwnerOnCreate===true && session.issuer===routing.modern && isAdmin(session.user)
    && (!officeLinkEnabled || officeStaffEnabled(session));
  async function sessionView(session) {
    if (session.user.passwordChangeRequired===true) {
      return {user:session.user,passwordChangeRequired:true,canChangePassword:true,csrfToken:session.csrfToken,apps:[],hasWorkspaceApplications:false,
        ...(session.officeCompanyId?{officeLoginPath:officeLoginPath(session.officeCompanyId)}:{})};
    }
    const [systems,permissions,available]=await Promise.all([iam(session,'/api/me/systems'),iam(session,'/api/me/permissions'),allowedApplications(session)]);
    const ems=available.find(app=>app.id==='ems');
    // Loading the Portal home page must not boot a JVM for every cold local
    // app. The real profile is still required at launch and SSO authorization.
    const deferred=new Set(localRunner && !applicationSettingsEnabled
      ? available.filter(app=>app.id!=='ems' && localRunner.dormant(app.companyId,app.id)) : []);
    const [nativeAccess,profiles]=await Promise.all([
      probeEmsScope(session,ems),readNativeProfiles(session,available.filter(app=>!deferred.has(app)))]);
    const scanner=Boolean(ems?.scannerOrigin && nativeAccess?.scope==='SCANNER');
    const apps=available.map(app=>{
      const id=app.id==='ems' && scanner ? 'ems-scanner' : app.id;
      if (profiles.has(app) && profiles.get(app)?.ready!==true) {
        return {id,companyId:app.companyId,profileReady:false,profileStatus:profiles.get(app) ? 'pending' : 'unknown'};
      }
      return {id,companyId:app.companyId,launchUrl:config.portalOrigin+'/launch/'+id,
        ...(deferred.has(app) && {profileStatus:'on_launch'})};
    });
    const enabled=!assignedSync&&dataSync.available(activeCompany(session.user))&&(!syncPilot||isPilotActor(session)&&!isAdmin(session.user));
    const managesStaff=isAdmin(session.user)&&!legacySession(session);
    const emsAdmin=!scanner && (canManageCloneEms(session,ems,nativeAccess) || Boolean(await visibleOfficeEmsClient(session,available)));
    const officeEmsSettingsEnabled=emsAdmin;
    const roleNavigation=config.officeEmsUnifiedNavigation===true||Boolean(config.officeEmsManagementDist);
    const officeStaffCreationSettings=canChangeStaffCreationSettings(session);
    return {user:session.user,isAdmin:isAdmin(session.user),
      isTagtogAdmin:isTagtogAdmin(session.user),platformAdminManagement:managesStaff&&typeof session.user.passwordChangeRequired==='boolean',
      tagtogAdminPermissions:tagtogPermissions(session.user),officeStaffCreateEnabled:canCreateOfficeStaff(session),
      canReviewDirectory:canReviewDirectory(session),
      ...(applicationSettingsEnabled?{
        embeddedSettingsApps:settingsApplications(config,available,settingsRights(available,profiles,emsAdmin)).map(app=>app.key),
        embeddedSettingsOfficeUsers:canOpenOfficeUsers(session),
      }:{}),
      ...(session.officeCompanyId?{officeLoginPath:officeLoginPath(session.officeCompanyId)}:{}),
      ...(managesStaff && roleBackends.size ? {staffProfileSetup:[...roleBackends.keys()].map(app=>({
        companyId:app.companyId,application:app.id.toUpperCase(),
      }))}:{}),
      officeStaffPasswordEnabled:canChangeOfficeStaffPassword(session),
      ...(scopedLogout(session) ? {browserLogout:true} : {}),
      ...(officeSetup && officeOwnerOnCreate(session) ? {officeSetup:true} : {}),
      officeStaffEnabled:officeStaffEnabled(session),officeStaffCreationSettings,officeOwnerOnCreate:officeOwnerOnCreate(session),officeEmsSettingsEnabled,officeEmsRegistryEnabled:officeEmsSettingsEnabled&&Boolean(config.officeEmsManagementDist),officeEmsRoleAdminEnabled:officeEmsSettingsEnabled&&roleNavigation,officeAdmin:isOfficeAdmin(session.user),centralPermissions:!!centralPermissions&&managesStaff,centralAccountManagement:centralPermissions?.accountManagement===true&&managesStaff,applicationOwnedPermissions:applicationOwnedPermissions&&managesStaff,canChangePassword:canChangePassword(session),...(session.pmsStaff?{signInWorkspace:'pms'}:{}),accountApplicationSettings:!!accountAppAccess&&isAdmin(session.user),packageAccessPolicy:packageAccessPolicy&&managesStaff,...(pmsStaffOnboarding&&isAdmin(session.user)?{pmsStaffOnboardingCompanyId:config.companyId}:{}),csrfToken:session.csrfToken,apps,hasWorkspaceApplications:hasWorkspaceApplications&&!legacySession(session),systems:systems||[],permissions:permissions||[],dataSync:{enabled,available:enabled&&['pms','crm','ems'].every(id=>apps.some(app=>app.id===id&&app.launchUrl))}};
  }
  function officeEmsClient(session) {
    if (session.issuer!==routing.modern || session.user.status!=='ACTIVE' || !activeCompany(session.user)) {
      throw new HttpError(403,'Akun ini memerlukan kantor aktif untuk mengelola EMS.');
    }
    const app=officeEmsClients.get(activeCompany(session.user));
    if (!app) throw new HttpError(404,'Pengaturan EMS belum tersedia untuk kantor ini.');
    return app;
  }
  async function firstEmsAdmin(request, res, url, session, companyId) {
    if (session.issuer!==routing.modern || !isAdmin(session.user)) throw new HttpError(403,'Admin TAGTOG diperlukan.');
    const app=officeEmsClients.get(companyId) || (officeEmsApp?.companyId===companyId ? officeEmsApp : null);
    if (!app) throw new HttpError(404,'Pengaturan EMS belum tersedia untuk kantor ini.');
    if (url.search || !Number.isSafeInteger(companyId)) throw new HttpError(400,'Pilih satu kantor.');
    if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
    const saving=request.method==='PUT';
    const input=saving ? await readJson(request,256) : null;
    if (saving && (Object.keys(input).join()!=='subject' || typeof input.subject!=='string' ||
        !/^[1-9]\d*$/.test(input.subject) || !Number.isSafeInteger(Number(input.subject)))) {
      throw new HttpError(400,'Pilih satu staf.');
    }
    const policy=await iam(session,'/api/companies/'+companyId+'/package');
    if (!activeEms(policy)) throw new HttpError(409,'Paket EMS kantor ini harus aktif.');
    const eligible=user=>activeCompany(user)===companyId && user.status==='ACTIVE'
      && (user.packageAccess?.mode!=='RESTRICTED' || user.packageAccess.applications?.includes('EMS'))
      && (user.actorType==null || user.actorType==='HUMAN') && user.platformAdmin!==true && positiveId(user.id);
    const users=await iam(session,'/api/users');
    if (!Array.isArray(users)) throw new HttpError(502,'Daftar staf belum tersedia.');
    const members=users.filter(eligible);
    if (saving && !members.some(user=>String(user.id)===input.subject)) throw new HttpError(422,'Pilih staf aktif di kantor ini.');
    await ensureInstance(companyId,'ems',true);
    const endpoint='/api/tagtog/admin/companies/'+companyId+'/first-super-admin';
    const result=await upstream(app.baseUrl,endpoint,{method:request.method,token:session.accessToken,...(saving?{body:input}:{})});
    if (result?.companyId!==companyId) throw new HttpError(502,'Kantor belum dikonfirmasi oleh EMS.');
    if (saving) {
      if (result.assigned!==true || result.subject!==input.subject) throw new HttpError(502,'Penunjukan belum dikonfirmasi oleh EMS.');
      return json(res,200,{companyId,subject:result.subject,assigned:true});
    }
    if (typeof result.configured!=='boolean' || !Array.isArray(result.managerSubjects) || !Array.isArray(result.eligibleSubjects)) {
      throw new HttpError(502,'Pengaturan Super Admin belum dikonfirmasi oleh EMS.');
    }
    const byId=new Map(members.map(user=>[String(user.id),{id:user.id,name:user.fullName||user.name||user.email,email:user.email}]));
    const directory=subjects=>subjects.map(id=>byId.get(id)).filter(Boolean);
    return json(res,200,{companyId,configured:result.configured,managers:directory(result.managerSubjects),
      candidates:result.configured?[]:directory(result.eligibleSubjects)});
  }
  async function officeEmsActorToken(session,app,available) {
    if (!(available??await allowedApplications(session)).some(item=>item.clientId===app.clientId && item.companyId===app.companyId)) {
      throw new HttpError(403,'Akses EMS belum diberikan untuk akun ini.');
    }
    await ensureInstance(app.companyId,'ems',true);
    const verifier=randomId();
    const {code}=await iam(session,'/api/sso/authorize',{method:'POST',body:{clientId:app.clientId,
      redirectUri:app.callbackUri,codeChallenge:crypto.createHash('sha256').update(verifier).digest('base64url'),codeChallengeMethod:'S256'}})||{};
    if (typeof code!=='string' || !code) throw new HttpError(502,'Kode SSO EMS belum tersedia.');
    const {accessToken,user}=await upstream(routing.modern,'/api/sso/token',{method:'POST',body:{clientId:app.clientId,
      clientSecret:app.clientSecret,redirectUri:app.callbackUri,code,codeVerifier:verifier}})||{};
    if (typeof accessToken!=='string' || accessToken.length<20 || String(user?.id)!==String(session.user.id)) {
      throw new HttpError(502,'Sesi SSO EMS belum tersedia.');
    }
    if (sessions.get(session.id)!==session || session.signingOut || session.expiresAt<=Date.now()) {
      throw new HttpError(401,'Sesi TAGTOG sudah berakhir.');
    }
    if (session.user.status!=='ACTIVE' || activeCompany(session.user)!==app.companyId) {
      throw new HttpError(403,'Akses kantor sudah berubah.');
    }
    return accessToken;
  }
  async function probeEmsScope(session,app) {
    if (!app || (!app.scannerOrigin && app!==officeEmsApp)) return null;
    const verifier=randomId();
    try {
      const authorization=await iam(session,'/api/sso/authorize',{method:'POST',timeoutMs:3500,body:{
        clientId:app.clientId,redirectUri:app.callbackUri,codeChallenge:crypto.createHash('sha256').update(verifier).digest('base64url'),
        codeChallengeMethod:'S256',
      }});
      if (typeof authorization?.code!=='string'||!/^[A-Za-z0-9_-]{32,256}$/.test(authorization.code)) return null;
      const scopeOrigin=emsScopeRelay && app.frontendUrl===canonicalEmsOrigin ? emsScopeRelay : app.frontendUrl;
      const result=await upstream(scopeOrigin,'/api/tagtog/scanner-access',{method:'POST',timeoutMs:3500,
        body:{code:authorization.code,codeVerifier:verifier}});
      return sessions.get(session.id)===session && !session.signingOut &&
        activeCompany(session.user)===app.companyId ? result : null;
    } catch (error) {
      if (![400,401,403,404,429,502,503,504].includes(error.status)) throw error;
      return null;
    }
  }
  async function readNativeProfile(session,app) {
    const backend=nativeProfiles.get(app);
    if (!backend || backend.provisioningOnly || app.id==='ems') return undefined;
    if (session.issuer!==routing.modern || activeCompany(session.user)!==app.companyId) return null;
    const subject=session.user.id;
    try {
      if (localRunner) await ensureInstance(app.companyId,app.id,true);
      const result=await upstream(backend.baseUrl,'/api/tagtog/profile-readiness',{token:session.accessToken,timeoutMs:3500});
      if (sessions.get(session.id)!==session || session.signingOut || activeCompany(session.user)!==app.companyId ||
          session.user.id!==subject) return null;
      return verifiedProfile(result,subject,app.companyId);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return null;
    }
  }
  async function readNativeProfiles(session,available) {
    const entries=await Promise.all(available.filter(app=>app.id!=='ems'&&nativeProfiles.get(app)?.provisioningOnly===false).map(async app=>
      [app,await readNativeProfile(session,app)]));
    return new Map(entries);
  }
  function settingsRights(available,profiles,emsAdmin) {
    const canManage=appId=>profiles.get(available.find(app=>app.id===appId))?.canManageSettings===true;
    return {emsAdmin,pmsAdmin:canManage('pms'),crmAdmin:canManage('crm')};
  }
  async function officeEmsManagerToken(session,app,available) {
    const token=await officeEmsActorToken(session,app,available);
    const endpoint=app.launchOnly?'/api/office-ems/management/capabilities':'/api/me/tagtog-access';
    let rights;
    try {
      rights=await upstream(app.baseUrl,endpoint,{token});
    } catch (error) {
      // EMS may reject an active portal identity that has no native workspace role.
      if (error.status!==401 && error.status!==403) throw error;
    }
    if (rights?.canManageEms!==true || rights.scope!=='WORKSPACE' ||
        rights.subject!==String(session.user.id) || rights.companyId!==app.companyId) {
      throw new HttpError(403,'Pengaturan ini memerlukan Super Administrator EMS di kantor ini.');
    }
    return token;
  }
  async function visibleOfficeEmsClient(session,available) {
    const app=officeEmsClients.get(activeCompany(session.user));
    if (!app || session.issuer!==routing.modern || !available.some(item=>item.clientId===app.clientId)) return null;
    try {
      await officeEmsManagerToken(session,app,available);
      return app;
    } catch (error) {
      if (error instanceof HttpError) return null;
      throw error;
    }
  }
  function setOfficeEmsCors(res,origin) {
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Credentials','true');
  }
  function officeEmsPreflight(request,res,origin,methods,trustedOrigin) {
    res.setHeader('Vary','Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    const method=request.headers['access-control-request-method'];
    const rawHeaders=request.headers['access-control-request-headers'];
    const requested=rawHeaders===undefined ? [] : rawHeaders.split(',').map(value=>value.trim().toLowerCase());
    if (!trustedOrigin || !methods.includes(method) || requested.some(name=>!officeEmsCorsHeaders.has(name))) {
      throw new HttpError(403,'Permintaan lintas origin EMS tidak diizinkan.');
    }
    setOfficeEmsCors(res,origin);
    res.setHeader('Access-Control-Allow-Methods',method);
    if (requested.length) res.setHeader('Access-Control-Allow-Headers',requested.join(', '));
    res.writeHead(204,{'Cache-Control':'no-store'});
    res.end();
  }
  async function manageOfficeEmsManagement(request,res) {
    const route=request.url.slice(officeEmsManagementPrefix.length);
    const grant=officeEmsManagementRoutes.find(([pattern])=>pattern.test(route));
    if (!grant || !request.url.startsWith(officeEmsManagementPrefix+'/')) throw new HttpError(404,'Pengaturan EMS tidak ditemukan.');
    const method=request.method;
    const origin=request.headers.origin;
    const crossOrigin=origin!==undefined && origin!==config.portalOrigin;
    const trustedOrigin=crossOrigin && config.officeEmsUnifiedNavigation===true
      && [...officeEmsClients.values()].some(app=>app.frontendUrl===origin);
    res.setHeader('Vary','Origin');
    if (method==='OPTIONS') return officeEmsPreflight(request,res,origin,grant[1],trustedOrigin);
    if (!grant[1].includes(method)) throw new HttpError(405,'Method not allowed.');
    if (crossOrigin && !trustedOrigin) throw new HttpError(403,'Origin EMS tidak diizinkan.');
    const session=await authenticate(request,res);
    const app=officeEmsClient(session);
    if (crossOrigin) {
      if (app.frontendUrl!==origin) throw new HttpError(403,'Origin EMS tidak sesuai dengan kantor ini.');
      setOfficeEmsCors(res,origin);
    }
    const csrfToken=crossOrigin
      ? crypto.createHmac('sha256',session.csrfToken).update('office-ems-management\0'+origin).digest('base64url')
      : session.csrfToken;
    if (route==='/session') {
      await officeEmsManagerToken(session,app);
      return json(res,200,{csrfToken,userId:session.user.id,companyId:app.companyId,canCreateUser:isOfficeAdmin(session.user)});
    }
    if (method!=='GET' && !crossOrigin) assertOrigin(request);
    if (crossOrigin || method!=='GET') assertCsrf(request,session,csrfToken);
    let body;
    if (method!=='GET' && method!=='DELETE') {
      if (Number(request.headers['content-length'])>officeEmsManagementBodyLimit) throw new HttpError(413,'Request is too large.');
      body=await readJson(request,officeEmsManagementBodyLimit);
    }
    if (method==='PUT' && officeEmsMemberProfile.test(route)) {
      const fullName=typeof body.fullName==='string' ? body.fullName.trim() : '';
      if (Object.keys(body).join(',')!=='fullName' || !fullName || fullName.length>160 || /[\u0000-\u001f\u007f-\u009f]/.test(fullName)) {
        throw new HttpError(400,'Periksa nama pengguna EMS.');
      }
      body={fullName};
    }
    if (officeEmsMemberStatus.test(route) &&
        (Object.keys(body).join(',')!=='status' || !['ACTIVE','INACTIVE'].includes(body.status))) {
      throw new HttpError(400,'Status pengguna EMS tidak valid.');
    }
    if (method==='DELETE' && officeEmsMemberProfile.test(route) &&
        (request.headers['transfer-encoding']!==undefined || Number(request.headers['content-length'])>0)) {
      throw new HttpError(400,'Permintaan hapus pengguna EMS tidak menerima isi.');
    }
    const newUser=method==='POST' && route==='/users';
    const fail=(status,message)=>new HttpError(status,message);
    const input=newUser ? readEnrollment(body,fail) : null;
    const token=await officeEmsManagerToken(session,app);
    if (input) {
      if (!isOfficeAdmin(session.user)) throw fail(403,'Pembuatan akun TAGTOG memerlukan Admin Kantor.');
      const member=await enrollOfficeEmsUser({input,app,actorId:session.user.id,fail,
        directory:()=>officeIam(session,'/api/office/staff'),
        createStaff:body=>officeIam(session,'/api/office/staff',{method:'POST',body}),
        ensureLoginRoute:checkNewStaffLogin,
        native:(path,options={})=>upstream(app.baseUrl,'/api/office-ems/management'+path,{...options,token}),
      });
      return json(res,201,{data:member,error:null});
    }
    const result=await upstream(app.baseUrl,'/api/office-ems/management'+route,{method,body,token,includeStatus:true});
    if (result.status===204) { res.writeHead(204,{'Cache-Control':'no-store'}); res.end(); return; }
    return json(res,result.status,{data:result.data,error:null});
  }
  async function manageOfficeEms(request,res,url,[,rawId,action,rawCheckpoint]) {
    const session=await authenticate(request,res);
    if (!isOfficeAdmin(session.user)) throw new HttpError(403,'Pengaturan staf ini memerlukan Admin Kantor.');
    const app=officeEmsClient(session);
    const companyId=app.companyId;
    const targetId=Number(rawId), checkpointId=rawCheckpoint ? Number(rawCheckpoint) : null;
    if (url.search || !Number.isSafeInteger(targetId) || checkpointId!==null && !Number.isSafeInteger(checkpointId)) {
      throw new HttpError(400,'Permintaan pengaturan EMS tidak valid.');
    }
    const reading=action==='settings';
    if (request.method!==(reading?'GET':'PUT')) throw new HttpError(405,'Method not allowed.');
    let body;
    if (!reading) {
      assertOrigin(request);
      assertCsrf(request,session);
      body=await readJson(request,1024);
      if (Object.keys(body).join(',')!=='assigned' || typeof body.assigned!=='boolean') {
        throw new HttpError(400,'Periksa pos scanner yang dipilih.');
      }
    }
    const directory=await iam(session,'/api/office/staff');
    if (directory?.company?.id!==companyId || !Array.isArray(directory.users) || !Array.isArray(directory.applications)) {
      throw new HttpError(502,'IAM belum mengonfirmasi daftar pengguna kantor.');
    }
    const member=directory.users.find(row=>row.id===targetId && row.status==='ACTIVE');
    if (!member || !directory.applications.includes('EMS') ||
      (member.packageAccess?.mode==='RESTRICTED' && !member.packageAccess.applications?.includes('EMS')) ||
      (targetId!==session.user.id && (member.officeAdmin===true || member.manageable===false))) {
      throw new HttpError(403,'Akun ini tidak dapat dikelola melalui pengaturan EMS kantor.');
    }
    const accessToken=await officeEmsActorToken(session,app);
    const nativePath='/api/office-ems/staff/'+targetId+(reading?'':'/'+action);
    try {
      const result=await upstream(app.baseUrl,nativePath,{method:request.method,body,token:accessToken});
      if (!reading) return json(res,200,{saved:true});
      const {canManageScanner,checkpoints}=result||{};
      const positive=id=>Number.isSafeInteger(id)&&id>0;
      if (typeof canManageScanner!=='boolean' || !Array.isArray(checkpoints)
        || checkpoints.some(row=>!positive(row?.id)||typeof row?.eventName!=='string'
          || typeof row?.name!=='string'||typeof row?.assigned!=='boolean')) {
        throw new HttpError(502,'EMS belum mengonfirmasi pengaturan akun.');
      }
      return json(res,200,{canManageScanner,checkpoints:checkpoints.map(({id,eventName,name,assigned})=>({id,eventName,name,assigned}))});
    } catch(error) {
      if (reading && error.status===404) return json(res,200,{available:false,message:'Pengaturan EMS belum tersedia untuk akun ini.'});
      if (error.status===409) throw new HttpError(409,'Pengaturan EMS sudah berubah. Muat ulang sebelum menyimpan.');
      throw error;
    }
  }
  async function manageOfficeStaff(request,res,url,target) {
    const emsTarget=url.pathname.match(officeEmsRoute);
    if (emsTarget) return manageOfficeEms(request,res,url,emsTarget);
    const emsOptions = url.pathname === '/api/office/staff/role-options';
    if (!target && !emsOptions) throw new HttpError(404,'Unknown office user-management action.');
    const session=await authenticate(request,res);
    if (session.issuer!==routing.modern || !isOfficeAdmin(session.user)) {
      throw new HttpError(403,'Akses ini memerlukan admin kantor yang aktif.');
    }
    if (emsOptions) {
      if (!packageProvisioning || !officeRoles.officeAppAdmins) throw new HttpError(404,'Pengaturan peran belum tersedia.');
      if (request.method!=='GET' || url.search) throw new HttpError(400,'Permintaan tidak valid.');
      return json(res,200,{options:await officeRoles.emsOptions(session,activeCompany(session.user))});
    }
    const [,rawId,action]=target;
    return forwardOfficeStaff(request,res,url,session,activeCompany(session.user),rawId,action,true);
  }
  async function readOfficeDirectory(session,endpoint,companyId) {
    const requestIam=endpoint==='/api/office/staff'?officeIam:iam;
    const result=await requestIam(session,endpoint);
    if (result?.company?.id!==companyId || !Array.isArray(result.users) || !Array.isArray(result.applications)) {
      throw new HttpError(502,'IAM belum mengonfirmasi daftar pengguna kantor.');
    }
    return result.staffCreation===undefined ? result : {...result,staffCreation:validatedStaffCreation(result.staffCreation)};
  }
  async function provisionOfficeStaffProfile(session,companyId,subject,app,backend) {
    try {
      await ensureInstance(companyId,app,true);
      // Each application independently verifies the office roster and target access.
      const profile=await upstream(backend,'/api/tagtog/office/staff/'+subject+'/provision',{
        method:'POST',token:session.accessToken,timeoutMs:8000,
      });
      if (profile?.subject!==String(subject)) return 'pending';
      if (app==='pms' && positiveId(profile.pmsUserId) &&
          typeof profile.active==='boolean' && typeof profile.approved==='boolean') {
        return profile.active && profile.approved ? 'ready' : 'inactive';
      }
      if (app==='crm') {
        if (profile.state==='review' && positiveId(profile.candidateId)) return 'review';
        if (positiveId(profile.crmUserId) && typeof profile.active==='boolean' && Array.isArray(profile.roles)) {
          if (!profile.active) return 'inactive';
          return crmRoleMatches(profile.roles,'MANAGER') ? 'ready' : 'role_pending';
        }
      }
    } catch (error) {
      if (error?.status===409) return 'review';
    }
    return 'pending';
  }
  async function prepareOfficeStaffProfiles(session,companyId,member,readDirectory) {
    if (!applicationOwnedPermissions || !packageAccessPolicy ||
        member.status!=='ACTIVE' || member.officeAdmin!==false || member.id===session.user.id) return;
    const policy=member.packageAccess;
    if (!policy || !['FOLLOW_PACKAGE','RESTRICTED'].includes(policy.mode) || !Array.isArray(policy.applications)) return;
    const officeApps=config.applicationCatalog.filter(app=>app.companyId===companyId);
    const enabledApps=[
      ['pms',config.officeStaffPmsProvisioning],
      ['crm',config.officeStaffCrmProvisioning],
    ].flatMap(([id,enabled])=>{
      const instance=enabled===true && officeApps.find(app=>app.id===id);
      const backend=nativeProfiles.get(instance)?.baseUrl;
      return backend ? [{id,backend,application:id.toUpperCase()}] : [];
    });
    if (!enabledApps.length) return;
    let applications;
    try {
      applications=policy.mode==='FOLLOW_PACKAGE' ? (await readDirectory()).applications : policy.applications;
    } catch {
      return {pending:true,profiles:enabledApps.map(({application})=>({application,state:'pending'}))};
    }
    const selected=enabledApps.filter(app=>applications.includes(app.application));
    if (!selected.length) return;
    const profiles=await Promise.all(selected.map(async ({id,backend,application})=>({
      application,state:await provisionOfficeStaffProfile(session,companyId,member.id,id,backend),
    })));
    const otherAppsPending=officeApps.some(app=>applications.includes(app.id.toUpperCase()) &&
      !selected.some(profile=>profile.id===app.id));
    return {pending:otherAppsPending || profiles.some(profile=>profile.state!=='ready'),profiles};
  }
  async function forwardOfficeStaff(request,res,url,session,companyId,rawId,action,allowRestricted) {
    const endpoint=url.pathname;
    const ownOffice=Boolean(endpoint.match(officeStaffRoute));
    if (url.search || (rawId && !Number.isSafeInteger(Number(rawId)))) {
      throw new HttpError(400,'Permintaan pengguna kantor tidak valid.');
    }
    if (ownOffice && action==='roles') {
      if (!packageProvisioning) throw new HttpError(404,'Pengaturan peran belum tersedia di kantor ini.');
      if (request.method!=='GET') throw new HttpError(405,'Method not allowed.');
      return json(res,200,await officeRoles.read(session,companyId,Number(rawId)));
    }
    if (!(rawId ? request.method==='PUT' : ['GET','POST'].includes(request.method))) {
      throw new HttpError(405,'Method not allowed.');
    }
    const directory=()=>readOfficeDirectory(session,ownOffice?'/api/office/staff':endpoint,companyId);
    if (request.method==='GET') {
      const result=await directory();
      const roleOptions=ownOffice ? officeRoles.options(session,companyId) : {};
      const available=Object.fromEntries(Object.entries(roleOptions).filter(([code])=>result.applications.includes(code)));
      return json(res,200,Object.keys(available).length ? {...result,roleOptions:available,
        ...(officeRoles.officeAppAdmins && available.EMS ? {loadEmsRoles:true} : {})} : result);
    }
    assertOrigin(request);
    assertCsrf(request,session);
    const body=await readJson(request,ownOffice ? 4096 : 2048);
    let payload, roleUpdate, initialRoles;
    if (request.method==='POST') {
      if (ownOffice && !canCreateOfficeStaff(session)) {
        throw new HttpError(409,'Penyiapan email staf baru belum tersedia di portal ini.');
      }
      const hasPolicy=Object.hasOwn(body,'packageAccess');
      const withRoles=ownOffice && hasPolicy && Object.hasOwn(body,'initialRoles');
      const expectedKeys=withRoles?'email,fullName,initialRoles,packageAccess,password':
        hasPolicy?'email,fullName,packageAccess,password':'email,fullName,password';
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
        if (!allowRestricted && packageAccess.mode==='RESTRICTED') requireTagtogPermission(session,'EDIT_STAFF_APPS');
        const current=await directory();
        if (current.supportsPackageAccessOnCreate!==true &&
            !(ownOffice && officeLinkEnabled && current.supportsPackageAccessOnCreate===undefined) &&
            (allowRestricted || packageAccess.mode==='RESTRICTED')) {
          throw new HttpError(503,'Pengaturan akses saat membuat akun belum tersedia.');
        }
        if (packageAccess.applications.some(app=>!current.applications.includes(app))) {
          throw new HttpError(400,'Pilih aplikasi dari paket aktif kantor ini.');
        }
        if (withRoles) {
          await officeRoles.checkInitial(session,companyId,current,packageAccess,body.initialRoles);
          initialRoles=body.initialRoles;
        }
      }
      const email=normalizeEmail(body.email);
      await checkNewStaffLogin(email);
      payload={email,fullName:body.fullName.trim(),password:body.password,...(hasPolicy?{packageAccess}:{})};
    } else if (action==='status') {
      if (Object.keys(body).join(',')!=='status' || !['ACTIVE','INACTIVE'].includes(body.status)) {
        throw new HttpError(400,'Status akun tidak valid.');
      }
      payload={status:body.status};
    } else {
      const withRoles=ownOffice && Object.hasOwn(body,'roleChanges');
      if (Object.keys(body).sort().join(',')!==(withRoles?'applications,expectedRevision,mode,roleChanges':'applications,mode')) {
        throw new HttpError(400,'Aturan akses aplikasi akun tidak valid.');
      }
      payload=readPackageAccess(body);
      if (withRoles) {
        roleUpdate=await officeRoles.prepare(session,companyId,Number(rawId),payload,body.roleChanges,body.expectedRevision);
      }
    }
    const requestIam=ownOffice?officeIam:iam;
    const result=roleUpdate?.unchanged ? roleUpdate.member :
      await requestIam(session,endpoint,{method:request.method,body:payload});
    if (request.method==='POST') {
      if (!Number.isSafeInteger(result?.id) || result.id<1 || result.email!==payload.email) {
        throw new HttpError(502,'IAM belum mengonfirmasi akun yang dibuat.');
      }
      if (payload.packageAccess && (result.status!=='ACTIVE' || result.officeAdmin!==false ||
          result.packageAccess?.mode!==payload.packageAccess.mode || !Array.isArray(result.packageAccess.applications) ||
          JSON.stringify([...result.packageAccess.applications].sort())!==JSON.stringify(payload.packageAccess.applications))) {
        throw new HttpError(502,'IAM belum mengonfirmasi akses staf. Periksa daftar akun sebelum mencoba lagi.');
      }
      const configuredApps=config.applicationCatalog.some(app=>app.companyId===companyId);
      const setup=initialRoles ? await officeRoles.setupNew(session,companyId,result.id,initialRoles) :
        ownOffice ? await prepareOfficeStaffProfiles(session,companyId,result,directory) : undefined;
      return json(res,201,{...result,...(setup ? {staffSetup:setup} : configuredApps ? {staffSetup:{pending:true,profiles:[]}} : {}),
        ...(ownOffice&&officeLinkEnabled?{loginPath:officeLoginPath(companyId)}:{})});
    }
    const targetId=Number(rawId);
    if (result?.id!==targetId || (action==='status'&&result.status!==payload.status)) {
      throw new HttpError(502,'IAM belum mengonfirmasi akun yang diperbarui.');
    }
    if (action==='status' && payload.status==='INACTIVE') revokePortalSessions(session.issuer,targetId);
    if (roleUpdate) {
      if (result.officeAdmin!==false || result.status!=='ACTIVE' || !officeRoles.samePolicy(result.packageAccess,payload)) {
        throw new HttpError(502,'IAM belum mengonfirmasi akses staf. Peran belum diubah.');
      }
      return json(res,200,{...result,staffSetup:await roleUpdate.save()});
    }
    const setup=ownOffice && action==='package-access'
      ? await prepareOfficeStaffProfiles(session,companyId,result,directory) : undefined;
    return json(res,200,setup ? {...result,staffSetup:setup} : result);
  }
  async function passwordChangeBody(request,url) {
    if (url.search) throw new HttpError(400,'Invalid request.');
    const body=await readJson(request,2048);
    const {currentPassword,newPassword}=body;
    if (Object.keys(body).length!==2||!Object.hasOwn(body,'currentPassword')||!Object.hasOwn(body,'newPassword')
      ||typeof currentPassword!=='string'||!currentPassword.trim()||Buffer.byteLength(currentPassword)>72
      ||typeof newPassword!=='string'||!newPassword.trim()||newPassword.length<12||Buffer.byteLength(newPassword)>72) {
      throw new HttpError(400,'Masukkan password saat ini dan password baru dengan minimal 12 karakter dan maksimal 72 byte.');
    }
    if (currentPassword===newPassword) throw new HttpError(400,'Gunakan password baru yang berbeda.');
    return body;
  }
  async function updateIamPassword(request,session,endpoint,body) {
    const attempt=passwordChangeThrottle.start(loginSource(request,config.loginTrustLocalProxy));
    let rejected=false;
    try {
      attempt.identify(JSON.stringify([session.issuer,session.user.id]));
      await upstream(session.issuer,endpoint,{method:'POST',token:session.accessToken,body});
    } catch(error) {
      rejected=error instanceof HttpError&&error.code==='CURRENT_PASSWORD_INVALID';
      throw error;
    } finally { attempt.finish(rejected); }
  }
  function revokePortalSessions(issuer,userId) {
    removeSessions(item=>item.issuer===issuer&&item.user.id===userId);
  }
  async function changeOwnPassword(request,res,url) {
    if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
    const session=await authenticate(request,res,{allowPasswordSetup:true});
    if (!canChangePassword(session)) throw new HttpError(403,'Gunakan pengaturan password di layanan asal akun ini.');
    assertOrigin(request);
    assertCsrf(request,session);
    const body=await passwordChangeBody(request,url);
    await updateIamPassword(request,session,'/api/me/password',body);
    revokePortalSessions(session.issuer,session.user.id);
    clearCookie(res);
    return json(res,200,{passwordChanged:true,...(session.officeCompanyId?{loginPath:officeLoginPath(session.officeCompanyId)}:{})});
  }
  async function managesUserPassword(session,target) {
    const email=normalizeEmail(target.email);
    if (!email) return false;
    if (await selectIam(email)===routing.modern) return true;
    if (loginRoutingLookup&&target.portalLoginRegistered===true) {
      const route=await resolveLoginIssuer(email,false);
      return route.issuer===routing.modern&&route.subject===target.id;
    }
    if (activeCompany(target)!==config.companyId) return false;
    if (await selectIam(email,true)===routing.modern) return true;
    if (!pmsStaffOnboarding||target.status!=='ACTIVE') return false;
    // PMS-onboarded accounts can sign in without appearing in the login rosters.
    const access=await accountAppAccess.handle(`/users/${target.id}/applications`,'GET',session);
    return access.company?.id===config.companyId&&access.apps.some(app=>app.code==='PMS'&&app.effective);
  }
  function readInitialRoles(session,companyId,roles,selected) {
    if (roles===undefined) return undefined;
    if (!isAdmin(session.user)||legacySession(session)|| !Number.isSafeInteger(companyId) ||
        !roles || typeof roles!=='object' || Array.isArray(roles) ||
        (selected!==undefined && !Array.isArray(selected)) ||
        Object.entries(roles).some(([code,role])=> !validInitialRole(code,role) ||
          (selected && !selected.includes(code)) ||
          ![...roleBackends.keys()].some(app=>app.companyId===companyId && app.id.toUpperCase()===code))) {
      throw new HttpError(400,'Pilih peran untuk aplikasi yang tersedia di kantor ini.');
    }
    return roles;
  }
  async function finishSelectedProfiles(session,companyId,userId,roles) {
    if (!Object.keys(roles).length) return {profiles:[]};
    try {
      return await staffProvisioning.run(session,companyId,userId,{},undefined,roles);
    } catch {
      // Access was saved. Retry the app profile setup on the same account.
      return {pending:true,profiles:[]};
    }
  }
  async function finishStaffSetup(session,account) {
    if (packageProvisioning && activeCompany(account)) {
      try {
        return {...account, staffSetup:await staffProvisioning.run(session,account.company.id,account.id)};
      } catch {
        // IAM already committed the account. An administrator can resume setup by its immutable ID.
        return {...account, staffSetup:{pending:true,profiles:[]}};
      }
    }
    if (!pmsStaffOnboarding || activeCompany(account)!==config.companyId
        || (account.packageAccess.mode==='RESTRICTED'&&!account.packageAccess.applications.includes('PMS'))) return account;
    try {
      const plan=await iam(session,'/api/companies/'+config.companyId+'/package');
      if (plan?.active===true&&plan.applications?.includes('PMS')) {
        await pmsStaffOnboarding.resume(session,account.id,{});
      }
      return account;
    } catch {
      return {...account,pmsSetupPending:true};
    }
  }
  async function changeUserPassword(request,res,url,session,targetId) {
    if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
    if (!canChangePassword(session)) throw new HttpError(403,'Administrator TAGTOG diperlukan untuk mengubah password pengguna.');
    if (!Number.isSafeInteger(targetId)) throw new HttpError(400,'Pilih satu akun TAGTOG yang valid.');
    if (targetId===session.user.id) throw new HttpError(403,'Gunakan menu profil untuk mengubah password sendiri.');
    const body=await passwordChangeBody(request,url);
    const endpoint='/api/users/'+targetId;
    const target=await iam(session,endpoint);
    if (target?.id!==targetId) throw new HttpError(404,'Akun TAGTOG tidak ditemukan.');
    if (target.platformAdmin===true||roleCodes(target).some(role=>role==='SUPER_ADMIN'||role==='TAGTOG_ADMIN')) {
      throw new HttpError(403,'Gunakan pengaturan Admin TAGTOG untuk akun administrator internal.');
    }
    if (!await managesUserPassword(session,target)) {
      throw new HttpError(409,'Password akun ini dikelola di layanan asalnya.');
    }
    await updateIamPassword(request,session,endpoint+'/password',body);
    revokePortalSessions(session.issuer,targetId);
    return json(res,200,{passwordChanged:true});
  }
  async function changeOfficeStaffPassword(request,res,url,targetId) {
    const session=await authenticate(request,res);
    if (!canChangeOfficeStaffPassword(session) || targetId===session.user.id) {
      throw new HttpError(403,'Akses ini memerlukan admin kantor yang aktif.');
    }
    if (request.method!=='PUT') throw new HttpError(405,'Method not allowed.');
    if (url.search || !positiveId(targetId)) throw new HttpError(400,'Pilih satu staf kantor.');
    assertOrigin(request);
    assertCsrf(request,session);
    const body=await readJson(request,512);
    const {newPassword}=body;
    if (Object.keys(body).join()!=='newPassword' || typeof newPassword!=='string' ||
        !newPassword.trim() || newPassword.length<12 || Buffer.byteLength(newPassword)>72) {
      throw new HttpError(400,'Gunakan minimal 12 karakter dan maksimal 72 byte.');
    }
    await assertStaffPasswordTarget(session,'/api/office/staff',activeCompany(session.user),targetId);
    await officeIam(session,url.pathname,{method:'PUT',body:{newPassword}});
    revokePortalSessions(session.issuer,targetId);
    return json(res,200,{passwordChanged:true});
  }
  async function assertStaffPasswordTarget(session,endpoint,companyId,targetId) {
    const directory=await readOfficeDirectory(session,endpoint,companyId);
    const target=directory.users.find(user=>user.id===targetId && user.status==='ACTIVE' && user.officeAdmin===false);
    if (!target) throw new HttpError(404,'Pilih staf aktif di kantor ini.');
    const email=normalizeEmail(target.email);
    const login=validLookupEmail(email) ? await resolveLoginIssuer(email,false) : null;
    if (login?.issuer===routing.modern && (login.subject===undefined || login.subject===targetId)) return;
    if (officeLinkEnabled && validLookupEmail(email) && endpoint==='/api/office/staff') {
      if (await selectIam(email,true)===routing.modern) return;
      const officeLogin=await officeLoginRecord(email);
      if (officeLogin.registered && officeLogin.subject===targetId) return;
    }
    throw new HttpError(409,'Password akun ini dikelola di layanan asalnya.');
  }
  async function managePlatformAdmins(request,res,url,session,route) {
    if (session.issuer!==routing.modern || typeof session.user.passwordChangeRequired!=='boolean') {
      throw new HttpError(404,'Pengaturan Admin TAGTOG belum tersedia.');
    }
    const [,rawId,passwordAction]=route;
    const adminId=Number(rawId);
    const endpoint='/api/platform-admins'+(rawId?'/'+rawId:'')+(passwordAction||'');
    if (url.search || (rawId&&!positiveId(adminId))) throw new HttpError(400,'Pilih akun Admin TAGTOG yang valid.');
    if (passwordAction) {
      if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
      if (adminId===session.user.id) throw new HttpError(403,'Gunakan profil untuk mengubah password sendiri.');
      await updateIamPassword(request,session,endpoint,await passwordChangeBody(request,url));
      revokePortalSessions(session.issuer,adminId);
      return json(res,200,{passwordChanged:true});
    }
    if (!rawId && request.method==='GET') return json(res,200,await iam(session,endpoint));
    if (rawId ? request.method!=='PUT' : request.method!=='POST') throw new HttpError(405,'Method not allowed.');
    const body=await readJson(request,8192);
    const {companyIds,permissions,...settings}=body;
    const selected=permissions===undefined ? undefined : explicitTagtogPermissions(permissions);
    if (selected===null) throw new HttpError(400,'Pilih izin Admin TAGTOG yang valid.');
    if (!validCompanyScope(companyIds)) throw new HttpError(400,'Pilih cakupan kantor yang valid.');
    if (!rawId) {
      const {level,password}=body;
      const email=normalizeEmail(body.email);
      const fullName=typeof body.fullName==='string' ? body.fullName.trim() : '';
      if (Object.keys(settings).sort().join()!=='email,fullName,level,password' ||
          !['TAGTOG_ADMIN','SUPER_ADMIN'].includes(level) ||
          (level==='TAGTOG_ADMIN' ? !companyIds.length : companyIds.length!==0 || selected?.length>0) ||
          !validLookupEmail(email) || !fullName || fullName.length>160 ||
          typeof password!=='string' || !password.trim() || password.length<12 || Buffer.byteLength(password)>72) {
        throw new HttpError(400,'Periksa nama, email, level, cakupan kantor, dan password sementara.');
      }
      let payload={email,fullName,password,level,companyIds,...(selected!==undefined&&{permissions:selected})};
      if (loginRoutingLookup) payload=await registerStaffLogin(payload);
      else if (await selectIam(email)!==routing.modern) throw new HttpError(409,'Email admin belum dapat dipakai untuk masuk TAGTOG.');
      return json(res,201,await iam(session,endpoint,{method:'POST',body:payload}));
    }
    if (Object.keys(settings).sort().join()!=='expectedVersion,status' || !companyIds.length ||
        !positiveId(body.expectedVersion) || !['ACTIVE','INACTIVE'].includes(body.status)) {
      throw new HttpError(400,'Periksa cakupan kantor dan status admin.');
    }
    const updated=await iam(session,endpoint,{method:'PUT',body:{
      ...settings,companyIds,...(selected!==undefined&&{permissions:selected}),
    }});
    if (updated?.id!==adminId || updated?.status!==body.status) throw new HttpError(502,'IAM belum mengonfirmasi perubahan admin.');
    if (body.status==='INACTIVE') revokePortalSessions(session.issuer,adminId);
    return json(res,200,updated);
  }
  async function manageDelegatedStaff(request,res,url,session,route) {
    const [,rawCompanyId,rawId,action]=route;
    const companyId=Number(rawCompanyId);
    const targetId=Number(rawId);
    if (!positiveId(companyId) || (rawId&&!positiveId(targetId))) throw new HttpError(400,'Pilih satu kantor dan akun yang valid.');
    const method=action ? (action==='password'?'POST':'PUT') : null;
    if (method ? request.method!==method : !['GET','POST'].includes(request.method)) {
      throw new HttpError(405,'Method not allowed.');
    }
    const permission=tagtogStaffPermissions[action || (request.method==='GET'?'list':'create')];
    requireTagtogPermission(session,permission);
    if (action==='password') {
      assertOrigin(request);
      assertCsrf(request,session);
      const body=await passwordChangeBody(request,url);
      const directory='/api/tagtog-admin/companies/'+companyId+'/staff';
      await assertStaffPasswordTarget(session,directory,companyId,targetId);
      await updateIamPassword(request,session,url.pathname,body);
      revokePortalSessions(session.issuer,targetId);
      return json(res,200,{passwordChanged:true});
    }
    return forwardOfficeStaff(request,res,url,session,companyId,rawId,action,tagtogPermissions(session.user).includes('EDIT_STAFF_APPS'));
  }
  async function manageDelegatedCompanies(request,res,url) {
    const session=await authenticate(request,res);
    if (session.issuer!==routing.modern || !isTagtogAdmin(session.user)) {
      throw new HttpError(403,'Akses ini memerlukan Admin TAGTOG.');
    }
    const endpoint=url.pathname;
    if (url.search) throw new HttpError(400,'Pilih satu kantor.');
    if (endpoint==='/api/tagtog-admin/companies') {
      if (request.method!=='GET') throw new HttpError(405,'Method not allowed.');
      const companies=await iam(session,endpoint);
      if (!Array.isArray(companies)) throw new HttpError(502,'Daftar kantor belum bisa dimuat.');
      const canViewPackage=tagtogPermissions(session.user).includes('VIEW_PACKAGE');
      return json(res,200,canViewPackage?companies:companies.map(company=>({...company,package:null})));
    }
    const staffRoute=endpoint.match(tagtogAdminStaffRoute);
    if (staffRoute) return manageDelegatedStaff(request,res,url,session,staffRoute);
    const route=endpoint.match(tagtogAdminPackageRoute);
    if (!route) throw new HttpError(404,'Pengaturan kantor tidak ditemukan.');
    const companyId=Number(route[1]);
    if (!positiveId(companyId)) throw new HttpError(400,'Pilih satu kantor.');
    if (request.method!=='GET') {assertOrigin(request);assertCsrf(request,session);}
    if (route[2]==='ems-staff-setup') {
      if (!packageEmsSetup) throw new HttpError(404,'Penyiapan EMS belum tersedia.');
      if (!['GET','POST'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
      requireTagtogPermission(session,request.method==='GET'?'VIEW_PACKAGE':'EDIT_PACKAGE');
      const policy=await iam(session,'/api/tagtog-admin/companies/'+companyId+'/package');
      if (request.method==='GET') return json(res,200,activeEms(policy)?packageEmsSetup.status(companyId,policy):null);
      if (Object.keys(await readJson(request,256)).length) throw new HttpError(400,'Permintaan penyiapan EMS tidak valid.');
      if (!activeEms(policy)) throw new HttpError(409,'Aktifkan EMS di paket company dahulu.');
      return json(res,200,packageEmsSetup.update(session,companyId,policy,true));
    }
    if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
    requireTagtogPermission(session,request.method==='GET'?'VIEW_PACKAGE':'EDIT_PACKAGE');
    const body=request.method==='PUT'?await readJson(request):undefined;
    const commit=()=>iam(session,endpoint,{method:request.method,body});
    const saved=await localPackageUpdate(request,session,companyId,body,commit);
    const setup=packageEmsSetup && saved && (request.method==='PUT'
      ? packageEmsSetup.update(session,companyId,saved) : activeEms(saved)&&packageEmsSetup.status(companyId,saved));
    return json(res,200,setup?{...saved,emsStaffSetup:setup}:saved);
  }
  async function assertProjectImportAccess(session,company,sourceAccess) {
    const active=()=>sessions.get(session.id)===session && !session.signingOut && session.expiresAt>Date.now();
    const actor=session.projectImportSubject;
    if (!active() || !Number.isSafeInteger(actor) || actor<1 || legacySession(session) || serviceAuth.isServiceSession(session)) {
      throw new HttpError(403,'Masuk ke TAGTOG dengan akun pribadi kantor ini.');
    }
    session.user=await identity(session);
    const user=session.user, companyId=activeCompany(user);
    if (user.id!==actor || user.status!=='ACTIVE' || user.passwordChangeRequired || user.platformAdmin || syncPilot?.isTester(user) ||
        (user.actorType!=null && user.actorType!=='HUMAN') || companyId!==company.companyId) {
      throw new HttpError(403,'Akun kantor aktif diperlukan untuk mengimpor proyek.');
    }
    const apps=await allowedApplications(session);
    const requiredApps=sourceAccess==='personal' ? ['pms','crm'] : ['crm'];
    if (!active() || activeCompany(session.user)!==companyId || !requiredApps.every(id=>apps.some(app=>
      app.id===id && app.clientId===company.apps[id].clientId && app.companyId===companyId))) {
      throw new HttpError(403,sourceAccess==='personal'?'Akun memerlukan akses PMS dan CRM.':'Akses CRM kantor ini diperlukan.');
    }
    if (sourceAccess==='office') {
      const policy=user.company.package;
      if (policy?.active!==true || policy.effectiveStatus!=='ACTIVE' || !Array.isArray(policy.applications) ||
          !['CRM','PMS'].every(id=>policy.applications.includes(id))) {
        throw new HttpError(403,'Paket kantor perlu mengaktifkan CRM dan PMS untuk mengimpor proyek.');
      }
    }
    return companyId;
  }
  async function assertDataSyncAccess(session,setupOnly=false){
    if(!setupOnly&&!privateSyncApps&&serviceAuth.isServiceSession(session))return serviceAuth.assertAccess(session);
    if(!session||sessions.get(session.id)!==session||session.signingOut||session.expiresAt<=Date.now())throw new SyncError(401,'Masuk kembali ke TAGTOG untuk menjalankan integrasi.');
    if(legacySession(session))throw new SyncError(403,'Integrasi memerlukan akun anggota company yang aktif.');
    session.user=await identity(session);const companyId=activeCompany(session.user);
    if(companyId===null||session.user.status!=='ACTIVE'||isAdmin(session.user))throw new SyncError(403,'Integrasi memerlukan akun anggota company yang aktif.');
    if(syncPilot&&!isPilotActor(session))throw new SyncError(403,'Uji sinkron manual tidak tersedia untuk akun ini.');
    if(assignedSync && (!session.passwordAuthenticated || ![undefined,null,'HUMAN'].includes(session.user.actorType)))
      throw new SyncError(403,'Sinkronisasi event memerlukan sesi pribadi anggota kantor.');
    const available=await allowedApplications(session);
    const requiredApps=setupOnly?['crm','ems']:['pms','crm','ems'];
    if(!requiredApps.every(id=>available.some(app=>app.id===id)))throw new SyncError(403,setupOnly
      ?'Pengaturan sumber terbatas memerlukan akses CRM dan EMS untuk akun ini.'
      :'Paket dan hak akun harus mengizinkan PMS, EMS, serta CRM untuk menjalankan penghubung data.');
    if(sessions.get(session.id)!==session||session.signingOut)throw new SyncError(401,'Sesi TAGTOG sudah berakhir.');
    return companyId;
  }
  async function allowedApplications(session,initialTimeoutMs) {
    if(!hasWorkspaceApplications||legacySession(session))return [];
    const available=initialTimeoutMs===undefined
      ?await iam(session,'/api/me/applications')
      :await upstream(session.issuer,'/api/me/applications',{token:session.accessToken,timeoutMs:initialTimeoutMs});
    if(!Array.isArray(available))throw new HttpError(502,'The application directory returned an invalid response.');
    const companyId=activeCompany(session.user);
    if(companyId===null)return [];
    const matches=available.flatMap(app=>{
      if(!app||typeof app!=='object'||Array.isArray(app))return [];
      const trusted=config.applicationCatalog.find(row=>(row.sharedOffices===true||row.companyId===companyId)&&row.id===app.id&&row.clientId===app.clientId&&row.frontendUrl===app.frontendUrl&&row.callbackUri===app.redirectUri&&app.companyId===companyId);
      return trusted?[trusted.sharedOffices?Object.freeze({...trusted,companyId}):trusted]:[];
    });
    if(new Set(matches.map(app=>app.id)).size!==matches.length)throw new HttpError(502,'The application directory is ambiguous.');
    return matches;
  }
  async function ensureInstance(companyId,app,backendOnly=false) {
    try {
      if (localRunner && await localRunner.ensure(companyId,app,backendOnly)) return;
      if (typeof config.ensureInstance==='function') await config.ensureInstance(companyId,app,backendOnly);
    } catch { throw new HttpError(503,'Workspace kantor sedang tidak tersedia. Coba lagi sebentar.'); }
  }
  const publicFiles=new Set(['login.js','logout.js','set-password.js','auth.css','styles.css','app.js','config.js','admin.js','admin.css','staff-role-fields.js','office.js','office.css','integration.js','integration.css','classification-ui.js','sync-alerts-ui.js','ai-quota.js','ai-quota.css','theme.css','portal-shell.js','profile-password.js','account-menu.js','assets/company-directory.css','assets/inter-variable.woff2','assets/dm-sans-latin-600.woff2','assets/dm-sans-latin-700.woff2','assets/Inter-LICENSE.txt','assets/DM-Sans-LICENSE.txt']);
  publicFiles.add('crm-event-sync.js');
  publicFiles.add('crm-event-sync.css');
  publicFiles.add('crm-project-import.js');
  publicFiles.add('crm-project-import.css');
  if (applicationSettingsEnabled) {
    publicFiles.add('application-settings.js');
    publicFiles.add('assets/application-settings.css');
  }
  const contentTypes={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.ico':'image/x-icon','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'};
  async function serveEmsManagement(request,res,url) {
    const unified=config.officeEmsUnifiedNavigation===true && !config.officeEmsManagementDist;
    if ((!unified&&!config.officeEmsManagementDist) || request.method!=='GET') throw new HttpError(404,'Not found.');
    const route=url.pathname.slice('/office/ems'.length);
    const page=/^(?:\/|\/admin\/(?:users|registry|roles(?:\/[1-9]\d*\/access)?))?$/.test(route);
    const asset=!unified&&(route==='/ems-mark.svg'||/^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|svg|png|woff2)$/.test(route));
    if (!page && !asset) throw new HttpError(404,'Not found.');
    if (page) {
      const session=await authenticate(request,res,{optional:true});
      if (!session) return redirect(res,'/login?returnTo='+encodeURIComponent(url.pathname+url.search));
      const app=await visibleOfficeEmsClient(session,await allowedApplications(session));
      if (!app) return redirect(res,'/');
      if (unified) {
        await ensureInstance(app.companyId,'ems');
        let returnTo=route.startsWith('/admin/')?route:'/admin/roles';
        const staff=url.searchParams.get('staff');
        if (route==='/admin/users' && url.searchParams.size===1 && /^[1-9]\d{0,15}$/.test(staff||'') && Number.isSafeInteger(Number(staff))) {
          returnTo+='?staff='+staff;
        }
        const start=new URL('/api/tagtog/start',app.frontendUrl);
        start.searchParams.set('returnTo',returnTo);
        return redirect(res,start.href);
      }
      res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data:; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    }
    const file=page?'index.html':route.slice(1);
    let content;
    try { content=await fs.readFile(path.join(config.officeEmsManagementDist,file)); }
    catch { throw new HttpError(404,'Not found.'); }
    res.writeHead(200,{'Content-Type':contentTypes[path.extname(file)],'Cache-Control':'no-store'});
    return res.end(content);
  }
  async function serve(res,relative,{pmsLogin=false,officeLogin=false,directoryPage,settingsPage,accessDeniedPage,crmParentOrigin}={}) {
    const absolute=path.resolve(config.root,relative);
    if (!absolute.startsWith(path.resolve(config.root)+path.sep)) throw new HttpError(404,'Not found.');
    let content;try {content=await fs.readFile(absolute);} catch {throw new HttpError(404,'Not found.');}
    if(['crm-event-sync.html','crm-project-import.html'].includes(relative) && crmParentOrigin){
      content=content.toString('utf8').replaceAll('{{CRM_PARENT_ORIGIN}}',crmParentOrigin);
    } else if(accessDeniedPage){
      if(accessDeniedPage.settings){
        content=content.toString('utf8')
          .replaceAll('Akses aplikasi belum tersedia','Pengaturan belum tersedia')
          .replace(
            'Akunmu belum punya akses ke aplikasi ini untuk kantor tersebut. Minta admin kantor memeriksa akses akunmu.',
            'Akunmu perlu akses aplikasi dan izin admin di aplikasi tersebut. Minta admin kantor memeriksa akses akunmu.'
          );
      } else if(accessDeniedPage.directory)content=content.toString('utf8')
        .replace('href="/" class="auth-denied-link">Kembali ke TAGTOG','href="/directory" class="auth-denied-link">Kembali ke Direktori');
      res.setHeader('Content-Security-Policy',localPageCsp);
    } else if(settingsPage){
      const {applications,officeUsers}=settingsPage;
      content=composeSettingsPage(content.toString('utf8'),applications,{officeUsers});
      res.setHeader('Content-Security-Policy',localPageCsp+"; frame-src "+["'self'",...applications.map(app=>app.origin)].join(' '));
    } else if(directoryPage){
      content=composeDirectoryPage(content.toString('utf8'),directoryPage.fragment);
      res.setHeader('Content-Security-Policy',localPageCsp);
    } else if(relative==='login.html'&&officeLogin){
      content=content.toString('utf8')
        .replace('<h1 id="signin-title">Welcome back.</h1>','<h1 id="signin-title" lang="id">Masuk ke kantor</h1>')
        .replace('<p>Sign in with your work account.</p>','<p lang="id">Masukkan email dan password TAGTOG kantor.</p>')
        .replace('<!-- workspace sign-in -->','<p class="auth-help"><a href="/login" lang="id">Halaman login umum</a></p>');
    } else if(relative==='login.html'&&routing.pmsStaffEnabled){
      const activateLink=activateAccount?'<a href="/activate" lang="id">Aktifkan akun</a>':'';
      const switchLink=pmsLogin
        ?'<a href="/login" data-workspace-switch lang="id">Kembali ke login TAGTOG</a>'
        :'<a href="/login?workspace=pms" data-workspace-switch lang="id">Masuk ke PMS</a>';
      const links=[switchLink,activateLink].filter(Boolean).join(' <span aria-hidden="true">·</span> ');
      content=content.toString('utf8').replace('<!-- workspace sign-in -->','<p class="auth-help">'+links+'</p>');
      if(pmsLogin)content=content
        .replace('<h1 id="signin-title">Welcome back.</h1>','<h1 id="signin-title" lang="id">Masuk ke PMS</h1>')
        .replace('<p>Sign in with your work account.</p>','<p lang="id">Gunakan email kerja dan password TAGTOG.</p>');
    }
    res.writeHead(accessDeniedPage ? 403 : (directoryPage?.status ?? 200),{'Content-Type':contentTypes[path.extname(absolute)]||'application/octet-stream','Cache-Control':'no-store'});res.end(content);
  }
  async function serveDirectory(request, res, url) {
    const page=isDirectoryPage(url.pathname);
    const action=isDirectoryAction(url.pathname);
    if (!directoryBridges.size || (!page && !action)) throw new HttpError(404,'Direktori Perusahaan belum tersedia.');
    if (request.method!==(page?'GET':'POST')) throw new HttpError(405,'Method not allowed.');
    const session=await authenticate(request,res,{optional:page,allowPasswordSetup:page});
    if (!session) return redirect(res,'/login?returnTo='+encodeURIComponent(url.pathname+url.search));
    if (session.user.passwordChangeRequired===true) return redirect(res,'/set-password');
    if (!canReviewDirectory(session)) throw new HttpError(403,'Direktori Perusahaan memerlukan akses Admin Kantor.');
    const directoryBridge=directoryBridges.get(activeCompany(session.user));
    return directoryBridge.forward(request,res,url,(fragment,status)=>serve(res,'index.html',{directoryPage:{fragment,status}}));
  }
  function projectImportClient(url) {
    const entry=crmHandoff(url,true);
    if (entry.eventId!==null) throw new HttpError(400,'Buka impor proyek dari daftar event CRM.');
    return entry.clientId;
  }
  async function serveProjectImport(request,res,url) {
    if (request.method!=='GET') throw new HttpError(405,'Method not allowed.');
    const clientId=projectImportClient(url);
    const app=config.applicationCatalog.find(row=>row.id==='crm' && row.clientId===clientId);
    if (!app) throw new HttpError(403,'Buka impor proyek dari CRM kantor aktif.');
    const crmParentOrigin=new URL(app.frontendUrl).origin;
    res.setHeader('Content-Security-Policy',localPageCsp.replace("frame-ancestors 'none'","frame-ancestors "+crmParentOrigin));
    res.removeHeader('X-Frame-Options');
    const session=await authenticate(request,res,{optional:true});
    if (!session) {
      res.writeHead(401,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end('<!doctype html><html lang="id"><title>Masuk ke TAGTOG</title><main><h1>Sesi TAGTOG berakhir</h1><p>Masuk kembali ke Portal TAGTOG dengan akun kantor, lalu buka kembali impor proyek di CRM.</p></main></html>');
    }
    return serve(res,'crm-project-import.html',{crmParentOrigin});
  }
  async function serveCrmEventSync(request,res,url) {
    if(request.method!=='GET')throw new HttpError(405,'Method not allowed.');
    const entry=crmHandoff(url,true);
    if(!entry.eventId)throw new HttpError(400,'Buka sinkronisasi dari event CRM yang ingin diisi.');
    const session=await authenticate(request,res,{optional:true});
    const companyId=session && activeCompany(session.user);
    const app=config.applicationCatalog.find(row=>row.id==='crm' && row.clientId===entry.clientId &&
      (!session || row.sharedOffices===true || row.companyId===companyId));
    if(!app)throw new HttpError(403,'Tautan sinkronisasi tidak sesuai dengan aplikasi CRM kantor ini.');
    const crmParentOrigin=new URL(app.frontendUrl).origin;
    res.setHeader('Content-Security-Policy',localPageCsp.replace("frame-ancestors 'none'","frame-ancestors "+crmParentOrigin));
    res.removeHeader('X-Frame-Options');
    if(!session){
      res.writeHead(401,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end('<!doctype html><html lang="id"><meta charset="utf-8"><title>Sesi TAGTOG berakhir</title><h1>Masuk kembali ke TAGTOG</h1><p>Buka tab Portal TAGTOG dan masuk dengan akun kantor yang sama. Kembali ke event CRM ini, tutup dialog, lalu buka lagi menu sync EMS.</p></html>');
    }
    if(!dataSync.available(companyId))throw new HttpError(403,'Sinkronisasi peserta EMS belum aktif untuk kantor ini. Hubungi admin kantor.');
    const context=await dataSync.crmContext(session,entry.clientId,entry.eventId,true);
    if(context.companyId!==companyId || new URL(context.returnUrl).origin!==crmParentOrigin)
      throw new HttpError(403,'Akses sinkronisasi tidak sesuai dengan kantor aktif.');
    return serve(res,'crm-event-sync.html',{crmParentOrigin});
  }
  async function createOfficeWithOwner(session,input) {
    const body=readCompanyWithOwner(input);
    const {email}=body.owner;
    await checkNewStaffLogin(email);
    const result=await officeIam(session,'/api/companies/with-owner',{method:'POST',body});
    const {company,owner}=result||{};
    if (!positiveId(company?.id)||company.code!==body.company.code||
        company.name!==body.company.name||company.status!=='ACTIVE'||
        !positiveId(owner?.id)||owner.company?.id!==company.id||
        owner.email!==email||owner.fullName!==body.owner.fullName||owner.status!=='ACTIVE'||
        owner.officeAdmin!==true||owner.portalLoginRegistered!==true) {
      throw new HttpError(502,'IAM belum mengonfirmasi kantor dan akses owner. Periksa daftarnya sebelum mencoba lagi.');
    }
    return {
      company:{...body.company,id:company.id},
      owner:{id:owner.id,email,fullName:owner.fullName,status:owner.status,officeAdmin:true,
        company:{id:company.id},portalLoginRegistered:true},
      ...(officeLinkEnabled?{loginPath:officeLoginPath(company.id)}:{}),
    };
  }
  const server=http.createServer(async(request,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');
    let applicationAccessSession;
    try {
      if (request.headers.host!==new URL(config.portalOrigin).host) throw new HttpError(400,'Open the configured local TAGTOG address.');
      const url=new URL(request.url,config.portalOrigin); const pathname=url.pathname;
      if (pathname==='/integrasi/crm/proyek-pms') return await serveProjectImport(request,res,url);
      if (pathname.startsWith('/api/project-import/')) {
        const session=await authenticate(request,res);
        if (request.method==='GET' && pathname==='/api/project-import/projects') {
          return json(res,200,await projectImport.projects(session,projectImportClient(url)));
        }
        if (request.method==='POST' && ['/api/project-import/preview','/api/project-import/apply','/api/project-import/sync'].includes(pathname)) {
          assertOrigin(request);assertCsrf(request,session);
          if (url.searchParams.size) throw new HttpError(400,'Gunakan pilihan proyek di dalam permintaan.');
          const body=await readJson(request,1024);
          const action=pathname.slice('/api/project-import/'.length);
          return json(res,200,await projectImport[action](session,body));
        }
        throw new HttpError(404,'Pilihan impor proyek tidak ditemukan.');
      }
      if(pathname==='/integrations/crm-event')return await serveCrmEventSync(request,res,url);
      if (pathname==='/pengaturan' && applicationSettingsEnabled) {
        if (request.method!=='GET') throw new HttpError(405,'Method not allowed.');
        const session=await authenticate(request,res,{optional:true,allowPasswordSetup:true});
        if (!session) return redirect(res,'/login?returnTo=%2Fpengaturan');
        if (session.user.passwordChangeRequired===true) return redirect(res,'/set-password');
        const available=await allowedApplications(session);
        const ems=available.find(app=>app.id==='ems');
        const [profiles,emsRights,officeEms]=await Promise.all([readNativeProfiles(session,available),
          config.emsSettingsEmbedEnabled===true && ems ? probeEmsScope(session,ems) : null,
          config.emsSettingsEmbedEnabled===true && ems ? visibleOfficeEmsClient(session,available) : null]);
        const applications=settingsApplications(config,available,settingsRights(available,profiles,
          canManageCloneEms(session,ems,emsRights)||Boolean(officeEms)));
        const officeUsers=canOpenOfficeUsers(session);
        if (!applications.length && !officeUsers) {
          res.setHeader('Vary','Accept');
          if(acceptsHtml(request)) return await serve(res,'application-access-denied.html',{accessDeniedPage:{settings:true}});
          throw new HttpError(403,'Pengaturan aplikasi belum tersedia untuk akun ini.');
        }
        return await serve(res,'index.html',{settingsPage:{applications,officeUsers}});
      }
      if (pathname==='/directory' || pathname.startsWith('/directory/')) return await serveDirectory(request,res,url);
      if (pathname==='/office/ems' && officeEmsApp && !officeEmsClients.has(officeEmsApp.companyId)) {
        if (request.method!=='GET' || url.search) throw new HttpError(404,'Not found.');
        const session=await authenticate(request,res,{optional:true});
        if (!session) return redirect(res,'/login?returnTo=%2Foffice%2Fems');
        if (session.issuer!==routing.modern || activeCompany(session.user)!==officeEmsApp.companyId ||
            !(await allowedApplications(session)).includes(officeEmsApp)) throw new HttpError(403,'Akses EMS belum tersedia.');
        const rights=await probeEmsScope(session,officeEmsApp);
        if (!canManageCloneEms(session,officeEmsApp,rights)) {
          throw new HttpError(403,'Akses ini memerlukan Super Admin EMS di kantor ini.');
        }
        const start=new URL('/api/tagtog/start',officeEmsApp.frontendUrl);
        start.searchParams.set('returnTo','/admin/roles');
        return redirect(res,start.href);
      }
      if (pathname==='/office/ems' || pathname.startsWith('/office/ems/')) return await serveEmsManagement(request,res,url);
      if (pathname==='/api/health' && request.method==='GET') return json(res,200,{service:'tagtog-portal',status:'up'});
      if(pathname==='/api/activate'){
        if(!activateAccount)throw new HttpError(404,'Not found.');
        if(request.method!=='POST')throw new HttpError(405,'Method not allowed.');
        assertOrigin(request);
        if(url.search)throw new HttpError(400,'Masukkan kode di formulir aktivasi.');
        return json(res,200,await activateAccount(await readJson(request,2048)));
      }
      if (pathname==='/api/auth/login' && request.method==='POST') {
        assertOrigin(request);
        const attempt=loginThrottle.start(loginSource(request,config.loginTrustLocalProxy));
        let rejected=false;
        try {
          const body=await readJson(request);
          const previous=cookieValue(request);
          if(sessions.has(previous))throw new HttpError(409,'Sign out of all workspaces before switching accounts.');
          if(typeof body.email!=='string'||typeof body.password!=='string'||!body.email.trim()||body.email.length>320||body.password.length<1||body.password.length>2048)throw new HttpError(400,'Enter your email and password.');
          const email=normalizeEmail(body.email);
          const pmsStaff=Object.hasOwn(body,'workspace');
          if(pmsStaff&&body.workspace!=='pms')throw new HttpError(401,'Your sign-in details or session are not valid.');
          const officeLogin=Object.hasOwn(body,'office');
          if (officeLogin && (!officeLinkEnabled || pmsStaff || !positiveId(body.office) || !validLookupEmail(email))) {
            throw new HttpError(401,'Your sign-in details or session are not valid.');
          }
          const selected=officeLogin?{issuer:routing.modern}:await resolveLoginIssuer(email,pmsStaff);
          const requiresPmsGrant=pmsStaff&&!selected.issuer&&!!pmsStaffOnboarding;
          const issuer=requiresPmsGrant?routing.modern:selected.issuer;
          if(!issuer)throw new HttpError(401,'Your sign-in details or session are not valid.');
          attempt.identify(JSON.stringify([issuer,email]));
          let officeSubject;
          if (officeLogin) {
            const record=await officeLoginRecord(email);
            if (!record.registered) throw new HttpError(401,'Your sign-in details or session are not valid.');
            officeSubject=record.subject;
          }
          const timeoutMs=routing.enabled&&issuer===routing.modern?config.loginModernTimeoutMs:undefined;
          const deadline=timeoutMs===undefined?undefined:performance.now()+timeoutMs+defaultIamTimeoutMs;
          const result=await upstream(issuer,'/api/auth/login',{method:'POST',body:{email:body.email.trim(),password:body.password},timeoutMs});
          if(!result?.accessToken||!result.refreshToken||!Number.isFinite(result.expiresIn))throw new HttpError(502,'The sign-in service returned an invalid session.');
          const id=randomId();const session={id,issuer,pmsStaff,email,accessToken:result.accessToken,refreshToken:result.refreshToken,accessExpiresAt:Date.now()+result.expiresIn*1000,expiresAt:Date.now()+config.sessionTtlMs,csrfToken:randomId(),user:null,
            ...(officeLogin?{officeCompanyId:body.office,officeSubject}:{})};
          const initialTimeoutMs=deadline===undefined?undefined:Math.max(1,Math.min(maxModernInitialIdentityTimeoutMs,Math.floor(deadline-performance.now())));
          try {
            session.user=await identity(session,initialTimeoutMs);
            if (selected.subject!==undefined&&session.user?.id!==selected.subject) throw new HttpError(403,'Your sign-in details or session are not valid.');
            if(session.user?.status!=='ACTIVE')throw new HttpError(403,'Your account is not active.');
          } catch (error) {
            if (officeLogin) {
              await upstream(issuer,'/api/auth/logout',{method:'POST',body:{refreshToken:result.refreshToken},timeoutMs:1000}).catch(()=>{});
              if (error.status===401 || error.status===403) throw new HttpError(401,'Your sign-in details or session are not valid.');
            }
            throw error;
          }
          if(requiresPmsGrant){
            const appTimeoutMs=deadline===undefined?defaultIamTimeoutMs:Math.max(1,Math.min(defaultIamTimeoutMs,Math.floor(deadline-performance.now())));
            const applications=await allowedApplications(session,appTimeoutMs);
            if(!applications.some(app=>app.id==='pms'))throw new HttpError(401,'Your sign-in details or session are not valid.');
          }
          if(sessions.size>=1000)throw new HttpError(503,'The portal is busy. Try again shortly.');
          if(browserLogoutEnabled && session.issuer===routing.modern)session.browserLogout=true;
          if(privateSyncApps)session.passwordAuthenticated=true;
          if(config.projectImport)session.projectImportSubject=session.user.id;
          writeSessions(()=>sessions.set(id,session));setCookie(res,id);return json(res,200,{user:session.user,returnTo:pageAfterLogin(body.returnTo,session.user)});
        } catch(error) {
          rejected=error instanceof HttpError&&[400,401,403,404,413,415,422].includes(error.status);
          throw error;
        } finally {
          attempt.finish(rejected);
        }
      }
      if(pathname.startsWith('/api/internal/ai/'))return json(res,200,await aiHttp.internal(request,pathname));
      if (pathname==='/api/session' && request.method==='GET') {const session=await authenticate(request,res,{allowPasswordSetup:true});return json(res,200,await sessionView(session));}
      if (pathname==='/api/me/password') return await changeOwnPassword(request,res,url);
      if (pathname.startsWith('/api/tagtog-admin/')) return await manageDelegatedCompanies(request,res,url);
      const officePassword=pathname.match(officeStaffPasswordRoute);
      if (officePassword) return await changeOfficeStaffPassword(request,res,url,Number(officePassword[1]));
      if (pathname.startsWith(officeEmsManagementPrefix+'/')) return await manageOfficeEmsManagement(request,res);
      if (pathname.startsWith('/api/office/')) return await manageOfficeStaff(request,res,url,pathname.match(officeStaffRoute));
      if(pathname.startsWith('/api/data-sync/')){
        const session=await authenticate(request,res);
        if(legacySession(session))throw new HttpError(403,'Integrasi memerlukan akun anggota company yang aktif.');
        const route=pathname.slice('/api/data-sync'.length);
        if(!['GET','POST'].includes(request.method))throw new HttpError(405,'Method not allowed.');
        if(request.method==='POST'){assertOrigin(request);assertCsrf(request,session);}
        if(syncPilot&&route==='/alerts'&&request.method==='GET'){
          if(url.searchParams.size!==0)throw new HttpError(400,'Notifikasi mengikuti kantor akun yang sedang masuk.');
          const companyId=await assertDataSyncAccess(session);
          return json(res,200,{companyId,userId:session.user.id,items:[],total:0});
        }
        if(syncPilot)syncPilot.permitRoute(request.method,route);
        if(assignedSync && !(
          request.method==='GET' && (route==='/crm-sources'||route==='/crm-context'||/^\/jobs\/[0-9a-f-]{36}$/i.test(route)) ||
          request.method==='POST' && (route==='/preview'||route==='/apply') ||
          assignedSync.selfServiceSetup && route==='/crm-setup'
        ))throw new HttpError(404,'Tindakan ini tidak tersedia untuk sinkronisasi event CRM.');
        const query=key=>{if(url.searchParams.getAll(key).length!==1||[...url.searchParams.keys()].some(k=>k!==key))throw new HttpError(400,'Invalid integration selection.');return url.searchParams.get(key);};
        if(route==='/alerts'&&request.method==='GET'){if(url.searchParams.size!==0)throw new HttpError(400,'Notifikasi mengikuti kantor akun yang sedang masuk.');return json(res,200,await backgroundAlerts.list(session));}
        if(route==='/background'&&request.method==='GET'){const value=query('projectId');if(!/^[1-9]\d*$/.test(value)||!Number.isSafeInteger(Number(value)))throw new HttpError(400,'Pilih proyek PMS yang valid.');if(!serviceAuth.available(activeCompany(session.user))){await dataSync.projectForSync(session,Number(value));return json(res,200,{available:false,enabled:false,state:'OFF',revision:0,history:[],message:'Identitas layanan kantor belum disiapkan.'});}return json(res,200,await backgroundControl.status(session,Number(value)));}
        if(route==='/background'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==3||!['projectId','enabled','expectedRevision'].every(k=>Object.hasOwn(body,k)))throw new HttpError(400,'Pengaturan worker tidak valid.');return json(res,200,await backgroundControl.configure(session,body.projectId,body.enabled,body.expectedRevision));}
        if(route==='/background/check'&&request.method==='POST'){const body=await readJson(request);if(Object.keys(body).length!==2||!['projectId','expectedRevision'].every(k=>Object.hasOwn(body,k)))throw new HttpError(400,'Pilihan pemeriksaan worker tidak valid.');return json(res,200,await backgroundControl.checkNow(session,body.projectId,body.expectedRevision));}
        if(route==='/crm-context'&&request.method==='GET'){const entry=crmHandoff(url,true);return json(res,200,await dataSync.crmContext(session,entry.clientId,entry.eventId,!!assignedSync));}
        if(route==='/crm-sources'&&request.method==='GET'){const entry=crmHandoff(url,true);return json(res,200,await dataSync.crmSources(session,entry.clientId,entry.eventId));}
        if(route==='/crm-setup'&&assignedSync?.selfServiceSetup){
          if(request.method==='GET'){
            const entry=crmHandoff(url,true);
            return json(res,200,await dataSync.crmSetup(session,entry.clientId,entry.eventId));
          }
          if(url.searchParams.size!==0)throw new HttpError(400,'Pengaturan sumber memakai target event di dalam permintaan.');
          return json(res,200,await dataSync.saveCrmSetup(session,await readJson(request,8192)));
        }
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
      if(request.method==='GET'&&isApplicationLaunchPath(pathname)){
        const session=await authenticate(request,res),companyId=activeCompany(session.user);
        applicationAccessSession=session;
        if(syncPilot?.isTester(session.user))throw new HttpError(403,'Akun uji hanya dapat menjalankan sinkronisasi di Portal.');
        const scanner=pathname==='/launch/ems-scanner';
        const appId=scanner?'ems':pathname.split('/')[2];
        const app=(await allowedApplications(session)).find(app=>app.id===appId);
        if(companyId===null||!app)throw new HttpError(403,'Akun ini belum memiliki akses ke aplikasi kantor tersebut.');
        await ensureInstance(companyId,appId);
        const current=await authenticate(request,res);
        const available=await allowedApplications(current);
        if(current!==session||activeCompany(current.user)!==companyId||!available.some(row=>row.clientId===app.clientId))throw new HttpError(403,'Company atau hak akses akun berubah. Buka kembali portal.');
        const profile=await readNativeProfile(current,app);
        if (profile!==undefined && profile?.ready!==true) {
          throw new HttpError(403,'Profil akun aplikasi belum siap. Minta admin kantor memeriksa pengaturannya.');
        }
        if (appId==='ems' && app.scannerOrigin && (await probeEmsScope(current,app))?.scope==='SCANNER') return redirect(res,app.scannerOrigin+'/');
        if (scanner) throw new HttpError(403,'Akun ini tidak memiliki akses khusus Scanner EMS.');
        return redirect(res,app.frontendUrl+'/api/tagtog/start');
      }
      if ((pathname==='/api/auth/logout' || pathname==='/api/auth/logout-browser') && request.method==='POST') {
        assertOrigin(request);const session=sessions.get(cookieValue(request));
        if(!session){clearCookie(res);return json(res,200,{signedOut:true});}
        assertCsrf(request,session);
        const subject=String(session.user.id);
        const closeApplications=hasWorkspaceApplications&&!legacySession(session)&&session.user.passwordChangeRequired!==true;
        const here = pathname==='/api/auth/logout-browser';
        if(here && !scopedLogout(session))throw new HttpError(409,'Sesi ini belum mendukung keluar per perangkat. Buka ulang menu akun.');
        const matches = item => here ? item.id===session.id : item.issuer===session.issuer && String(item.user.id)===subject;
        const pending = [...sessions].filter(([,item])=>matches(item)).flatMap(([,item])=>[...(item.authorizing || [])]);
        removeSessions(matches);
        try {
          if(pending.length)await Promise.allSettled(pending);
          if(closeApplications)await iam(session,here?'/api/sso/logout-browser':'/api/sso/logout',{
            method:'POST',body:here?{portalLoginGroup:loginGroup(session)}:{}});
          await upstream(session.issuer,'/api/auth/logout',{method:'POST',body:{refreshToken:session.refreshToken}});
        }catch{
          const message=closeApplications
            ?'Signed out of TAGTOG. Application sign-out could not be confirmed; contact your administrator.'
            :'Signed out of TAGTOG. IAM sign-out could not be confirmed; contact your administrator.';
          throw new HttpError(503,message);
        }
        finally{clearCookie(res);}
        return json(res,200,{signedOut:true,...(session.officeCompanyId?{loginPath:officeLoginPath(session.officeCompanyId)}:{})});
      }
      if (pathname==='/sso/authorize' && request.method==='GET') {
        const sso=validateSsoRequest(url,config);const session=await authenticate(request,res,{optional:true});
        if(!session)return redirect(res,'/login?returnTo='+encodeURIComponent(url.pathname+url.search));
        applicationAccessSession=session;
        if(syncPilot?.isTester(session.user))throw new HttpError(403,'Akun uji hanya dapat menjalankan sinkronisasi di Portal.');
        const authorizedCompany=activeCompany(session.user);
        if(authorizedCompany===null||(!sso.sharedOffices&&authorizedCompany!==sso.companyId)||!(await allowedApplications(session)).some(app=>app.companyId===authorizedCompany&&app.clientId===sso.clientId))throw new HttpError(403,'Aplikasi tersebut berada di company lain atau aksesnya belum diberikan.');
        if (officeSetup?.managed(authorizedCompany)) {
          const native=config.applicationCatalog.find(row=>row.companyId===authorizedCompany && row.clientId===sso.clientId);
          if (!native) throw new HttpError(403,'Aplikasi tidak tersedia untuk kantor ini.');
          await ensureInstance(authorizedCompany,native.id,true);
          const current=await authenticate(request,res);
          if (current!==session || activeCompany(current.user)!==authorizedCompany ||
              !(await allowedApplications(current)).some(app=>app.clientId===native.clientId)) {
            throw new HttpError(403,'Akses sudah berubah. Buka kembali Portal.');
          }
          if (native.id!=='ems' && (await readNativeProfile(current,native))?.ready!==true) {
            throw new HttpError(403,'Profil akun aplikasi belum siap. Minta admin kantor memeriksa pengaturannya.');
          }
        }
        const authorization=await iam(session,'/api/sso/authorize',{method:'POST',body:{clientId:sso.clientId,redirectUri:sso.redirectUri,codeChallenge:sso.codeChallenge,codeChallengeMethod:'S256'}});
        if(session.signingOut || sessions.get(cookieValue(request))!==session || session.expiresAt<=Date.now())throw new HttpError(401,'Please sign in to TAGTOG again.');
        const current=await authenticate(request,res);
        if(current!==session||activeCompany(current.user)!==authorizedCompany)throw new HttpError(403,'Company akun berubah. Buka kembali portal.');
        if(typeof authorization?.code!=='string')throw new HttpError(502,'Unable to open the application. Please try again.');
        const target=new URL(sso.redirectUri);target.searchParams.set('code',authorization.code);target.searchParams.set('state',sso.state);return redirect(res,target.href);
      }
      if(pathname.startsWith('/api/admin/')) {
        const session=await authenticate(request,res,{admin:true});
        if(!['GET','POST','PUT','PATCH','DELETE'].includes(request.method))throw new HttpError(405,'Method not allowed.');
        if(request.method!=='GET'){assertOrigin(request);assertCsrf(request,session);}
        const route=pathname.slice('/api/admin'.length);
        const platformAdmin=route.match(platformAdminRoute);
        if (platformAdmin) return await managePlatformAdmins(request,res,url,session,platformAdmin);
        const setupRoute = route.match(/^\/office-setup(?:\/([1-9]\d*))?$/);
        if (setupRoute) {
          if (!officeSetup || !officeOwnerOnCreate(session) || !['127.0.0.1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress) ||
              request.headers.host!==new URL(config.portalOrigin).host || url.search) throw new HttpError(404,'Not found.');
          const id=Number(setupRoute[1]);
          if (request.method==='GET') return json(res,200,setupRoute[1]?officeSetup.get(id):officeSetup.pending());
          if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
          const input=await readJson(request,4096);
          if (!setupRoute[1]) return json(res,202,await officeSetup.create(session,input));
          if (Object.keys(input).length) throw new HttpError(400,'Lanjutkan penyiapan kantor yang sudah dipilih.');
          return json(res,202,officeSetup.retry(session,id));
        }
        if (route==='/companies/with-owner') {
          if (!officeOwnerOnCreate(session)) throw new HttpError(404,'Pembuatan kantor dengan owner belum tersedia.');
          if (request.method!=='POST') throw new HttpError(405,'Method not allowed.');
          if (url.search) throw new HttpError(400,'Isi data kantor dan akun owner pertama.');
          return json(res,201,await createOfficeWithOwner(session,await readJson(request,4096)));
        }
        const firstAdminRoute=route.match(/^\/companies\/([1-9]\d*)\/first-super-admin$/);
        if (firstAdminRoute) return await firstEmsAdmin(request,res,url,session,Number(firstAdminRoute[1]));
        const readinessRoute=route.match(/^\/companies\/([1-9]\d*)\/readiness$/);
        if (readinessRoute) {
          if (session.issuer!==routing.modern) throw new HttpError(404,'Kesiapan kantor belum tersedia.');
          if (request.method!=='GET') throw new HttpError(405,'Method not allowed.');
          const companyId=Number(readinessRoute[1]);
          if (url.search || !Number.isSafeInteger(companyId)) throw new HttpError(400,'Pilih satu kantor.');
          const result=await readCompanyReadiness({
            companyId,catalog:config.applicationCatalog,validateSlots:validatedStaffCreation,
            get:(endpoint,timeoutMs)=>(/\/staff-creation$|^\/api\/office\/admins\//.test(endpoint)?officeIam:iam)(session,endpoint,{timeoutMs}),
            fail:(status,message)=>new HttpError(status,message),
          });
          return json(res,200,result);
        }
        const creationRoute=route.match(/^\/companies\/([1-9]\d*)\/staff-creation$/);
        if (creationRoute) {
          if (!canChangeStaffCreationSettings(session)) throw new HttpError(404,'Pengaturan batas akun belum tersedia.');
          if (url.search || !Number.isSafeInteger(Number(creationRoute[1]))) throw new HttpError(400,'Pilih satu kantor.');
          if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
          const body=request.method==='PUT'?await readJson(request,256):undefined;
          if (body && (Object.keys(body).join()!=='limit' || (body.limit!==null &&
              (!Number.isSafeInteger(body.limit)||body.limit<0||body.limit>100000)))) {
            throw new HttpError(400,'Pilih batas akun dari 0 sampai 100.000.');
          }
          const result=validatedStaffCreation(await officeIam(session,'/api'+route,{method:request.method,body}));
          if (body && result.limit!==body.limit) throw new HttpError(502,'IAM belum mengonfirmasi batas akun kantor.');
          return json(res,200,result);
        }
        const officeGrant=route.match(officeAdminGrantRoute);
        if (officeGrant) {
          if (!officeStaffEnabled(session)) throw new HttpError(404,'Pengaturan admin kantor belum tersedia.');
          if (!['GET','PUT'].includes(request.method)) throw new HttpError(405,'Method not allowed.');
          if (url.search || !Number.isSafeInteger(Number(officeGrant[1]))) {
            throw new HttpError(400,'Pilih satu akun pengguna yang valid.');
          }
          const body=request.method==='PUT'?await readJson(request,256):undefined;
          if (body && (Object.keys(body).sort().join(',')!=='enabled,expectedCompanyId' ||
              typeof body.enabled!=='boolean' || !Number.isSafeInteger(body.expectedCompanyId) || body.expectedCompanyId<1)) {
            throw new HttpError(400,'Status admin kantor tidak valid.');
          }
          const result=await officeIam(session,'/api/office/admins/'+officeGrant[1],{method:request.method,body});
          if (typeof result?.enabled!=='boolean' || (body && result.enabled!==body.enabled)) {
            throw new HttpError(502,'IAM belum mengonfirmasi akses admin kantor.');
          }
          return json(res,200,{enabled:result.enabled});
        }
        const roleTarget = route.match(/^\/companies\/([1-9]\d*)\/users\/([1-9]\d*)\/staff-roles$/);
        if (roleTarget) {
          if (request.method!=='GET' || url.search) throw new HttpError(405,'Gunakan GET untuk membaca peran.');
          return json(res,200,await staffRoles.list(session,Number(roleTarget[1]),Number(roleTarget[2])));
        }
        const setup = route.match(/^\/companies\/([1-9]\d*)\/users\/([1-9]\d*)\/staff-profiles$/);
        if (setup && staffProvisioning && !legacySession(session)) {
          if (request.method !== 'POST' || url.search) throw new HttpError(405,'Gunakan tindakan Siapkan aplikasi.');
          const companyId=Number(setup[1]), userId=Number(setup[2]);
          const body=await readJson(request,2048);
          const keys=Object.keys(body).sort().join(',');
          let result;
          if (keys==='initialRoles') {
            result=await staffProvisioning.run(session,companyId,userId,{},undefined,body.initialRoles);
          } else if (keys==='application' || keys==='application,initialRole') {
            result=await staffProvisioning.run(session,companyId,userId,{},body.application,
              Object.hasOwn(body,'initialRole') ? {[body.application]:body.initialRole} : {});
          } else {
            result=await staffProvisioning.run(session,companyId,userId,body);
          }
          return json(res,200,result);
        }
        if(applicationOwnedPermissions && /^\/roles\/\d+\/permissions$/.test(route)) {
          throw new HttpError(404,'Izin fitur dikelola di aplikasi masing-masing.');
        }
        const rosterTarget=route.match(centralRosterRoute);
        if(rosterTarget) {
          if(!centralPermissions)throw new HttpError(404,'Pengaturan terpusat belum tersedia.');
          if(session.issuer!==routing.modern)throw new HttpError(403,'Administrator TAGTOG diperlukan.');
          if(request.method!=='GET')throw new HttpError(405,'Method not allowed.');
          const [,company,app]=rosterTarget;
          return json(res,200,await centralPermissions.roster(session,Number(company),app,url.searchParams));
        }
        const permissionTarget=route.match(centralPermissionRoute);
        if(permissionTarget) {
          if(!centralPermissions)throw new HttpError(404,'Pengaturan terpusat belum tersedia.');
          if(session.issuer!==routing.modern)throw new HttpError(403,'Administrator TAGTOG diperlukan.');
          if(url.search)throw new HttpError(400,'Gunakan kantor dan akun yang dipilih.');
          const [,company,subject,app,resource]=permissionTarget;
          const body=request.method==='PUT'?await readJson(request,262144):undefined;
          return json(res,200,await centralPermissions.handle(session,Number(company),Number(subject),app,request.method,body,resource));
        }
        if(route==='/user-application-mappings') {
          if(session.issuer!==routing.modern)throw new HttpError(403,'Administrator access is required.');
          if(request.method!=='GET')throw new HttpError(405,'Method not allowed.');
          if(url.search)throw new HttpError(400,'Invalid application directory request.');
          const rows=await readDirectoryApplicationMappings(config.directoryApplicationMappingsFile).catch(()=>{
            throw new HttpError(503,'Daftar tautan aplikasi belum tersedia.');
          });
          return json(res,200,rows);
        }
        const passwordTarget=route.match(adminPasswordRoute);
        if(passwordTarget)return await changeUserPassword(request,res,url,session,Number(passwordTarget[1]));
        const profileTarget=route.match(/^\/users\/([1-9]\d*)\/profile$/);
        if(profileTarget) {
          if(request.method!=='PUT') throw new HttpError(405,'Method not allowed.');
          return json(res,200,await updateStaffProfile(session,Number(profileTarget[1]),await readJson(request)));
        }
        const policyTarget=route.match(packageAccessRoute);
        if (policyTarget&&packageAccessPolicy&&!legacySession(session)) {
          if (request.method!=='PUT') throw new HttpError(405,'Method not allowed.');
          const targetId=Number(policyTarget[1]);
          if (url.search||!Number.isSafeInteger(targetId)||targetId===session.user.id) throw new HttpError(400,'Pilih akun staf yang valid.');
          const input=await readJson(request);
          const {expectedVersion,expectedCompanyId}=input;
          if (Object.keys(input).some(key=>!['mode','applications','expectedVersion','expectedCompanyId','initialRoles','roleChanges'].includes(key))
              || (input.roleChanges!==undefined && (input.initialRoles!==undefined || expectedCompanyId===undefined))
              ||!Number.isSafeInteger(expectedVersion)||expectedVersion<1
              ||(expectedCompanyId!==undefined&&(!Number.isSafeInteger(expectedCompanyId)||expectedCompanyId<1))) {
            throw new HttpError(400,'Muat ulang pengaturan akses akun lalu coba lagi.');
          }
          const policy=readPackageAccess(input);
          const roles=readInitialRoles(session,expectedCompanyId,input.initialRoles,
            policy.mode==='RESTRICTED'?policy.applications:undefined);
          let saveRoles;
          if (input.roleChanges!==undefined) {
            const selected=policy.mode==='RESTRICTED'?policy.applications:
              (await iam(session,'/api/companies/'+expectedCompanyId+'/package'))?.applications;
            saveRoles=await staffRoles.prepare(session,expectedCompanyId,targetId,input.roleChanges,selected);
          }
          const result=await iam(session,'/api'+route,{method:'PUT',body:{
            ...policy,expectedVersion,...(expectedCompanyId!==undefined?{expectedCompanyId}:{}),
          }});
          if (result?.id!==targetId||expectedCompanyId!==undefined&&result.company?.id!==expectedCompanyId) {
            throw new HttpError(502,'IAM belum mengonfirmasi akun yang diperbarui.');
          }
          confirmPackageAccess(result,policy,'IAM belum mengonfirmasi perubahan akses akun.');
          const staffSetup=saveRoles ? await saveRoles() : roles && await finishSelectedProfiles(session,expectedCompanyId,targetId,roles);
          return json(res,200,staffSetup ? {...result,staffSetup} : result);
        }
        const staffRoute=route.match(/^\/pms\/onboarding(?:\/([1-9]\d*))?$/);
        if(staffRoute&&pmsStaffOnboarding&&session.issuer===routing.modern){
          if(centralPermissions?.managesAccounts(config.companyId,'pms')) throw new HttpError(409,'Siapkan akun PMS dari menu Kelola → Akun & izin aplikasi.');
          if(request.method!=='POST')throw new HttpError(405,'Method not allowed.');
          if(url.search)throw new HttpError(400,'Pilih satu akun TAGTOG yang valid.');
          const body=await readJson(request,2048);
          return staffRoute[1]
            ?json(res,200,await pmsStaffOnboarding.resume(session,Number(staffRoute[1]),body))
            :json(res,201,await pmsStaffOnboarding.create(session,body));
        }
        if(accountAppAccess&&/^\/users\/\d+\/applications$/.test(route)){
          const body=request.method==='PUT'?await readJson(request):undefined;
          if (!body || (!Object.hasOwn(body,'initialRoles') && !Object.hasOwn(body,'roleChanges'))) {
            return json(res,200,await accountAppAccess.handle(route,request.method,session,body));
          }
          const settings=await accountAppAccess.handle(route,'GET',session);
          const {initialRoles,roleChanges,...access}=body;
          const companyId=settings.company?.id;
          if (roleChanges!==undefined) {
            if (initialRoles!==undefined || !Array.isArray(access.applications)) throw new HttpError(400,'Pilih aplikasi dan peran yang valid.');
            const selected=[...access.applications,...settings.apps.filter(app=>app.effective && app.inherited).map(app=>app.code)];
            const saveRoles=await staffRoles.prepare(session,companyId,Number(route.split('/')[2]),roleChanges,selected);
            const result=await accountAppAccess.handle(route,'PUT',session,access);
            return json(res,200,{...result,staffSetup:await saveRoles()});
          }
          const roles=readInitialRoles(session,companyId,initialRoles,access.applications);
          const result=await accountAppAccess.handle(route,'PUT',session,access);
          return json(res,200,{...result,staffSetup:await finishSelectedProfiles(session,companyId,Number(route.split('/')[2]),roles)});
        }
        if(route.startsWith('/ai/'))return json(res,200,await aiHttp.admin(route,request.method,request.method==='GET'?undefined:await readJson(request),session,iam));
        const emsSetupRoute=route.match(/^\/companies\/([1-9]\d*)\/ems-staff-setup$/);
        if(emsSetupRoute && packageEmsSetup && !legacySession(session)){
          const companyId=Number(emsSetupRoute[1]);
          if(!Number.isSafeInteger(companyId)||url.search)throw new HttpError(400,'Pilih company yang valid.');
          if(!['GET','POST'].includes(request.method))throw new HttpError(405,'Method not allowed.');
          const policy=await iam(session,'/api/companies/'+companyId+'/package');
          if(request.method==='GET')return json(res,200,policy && activeEms(policy) ? packageEmsSetup.status(companyId,policy) : null);
          const body=await readJson(request,2048);
          if(!body || Array.isArray(body) || typeof body!=='object' || Object.keys(body).length)throw new HttpError(400,'Permintaan penyiapan EMS tidak valid.');
          if(!activeEms(policy))throw new HttpError(409,'Aktifkan EMS di paket company dahulu.');
          return json(res,200,packageEmsSetup.update(session,companyId,policy,true));
        }
        const packageRoute=route.match(/^\/companies\/([1-9]\d*)\/package$/);
        if(packageRoute){
          const companyId=Number(packageRoute[1]);
          if(!Number.isSafeInteger(companyId))throw new HttpError(400,'Select a valid company.');
          if(!['GET','PUT'].includes(request.method))throw new HttpError(405,'Method not allowed.');
          const body=request.method==='PUT'?await readJson(request):undefined;
          const commit=()=>iam(session,'/api'+route,{method:request.method,body});
          const saved=await localPackageUpdate(request,session,companyId,body,commit);
          if (saved?.officeSetup && officeSetup) return json(res,202,saved);
          const setup=packageEmsSetup && !legacySession(session) && saved &&
            (request.method==='PUT' ? packageEmsSetup.update(session,companyId,saved)
              : activeEms(saved) && packageEmsSetup.status(companyId,saved));
          return json(res,200,setup ? {...saved,emsStaffSetup:setup} : saved);
        }
        if(route==='/application-instances'&&request.method==='GET')return json(res,200,[...new Set(config.applicationCatalog.map(app=>app.companyId))].map(companyId=>({
          ...(officeSetup?.managed(companyId) && {managedSetup:true}),
          companyId,apps:config.applicationCatalog.filter(app=>app.companyId===companyId).map(app=>({
            id:app.id,available:true,...(app.id==='ems' && (officeEmsClients.has(companyId) || officeEmsApp?.companyId===companyId) && session.issuer===routing.modern?{firstSuperAdmin:true}:{}),
            ...(centralPermissions?.managesAccounts(companyId,app.id)?{accountManagement:true}:{})
          }))
        })));
        if(/^\/(users(?:\/\d+(?:\/(?:roles|status|company))?)?|roles(?:\/\d+(?:\/(?:systems|permissions))?)?|companies(?:\/[1-9]\d*)?)$/.test(route)) {
          let body=request.method==='GET'||request.method==='DELETE'?undefined:await readJson(request);
          const creatingUser=route==='/users'&&request.method==='POST';
          const changingEmail=/^\/users\/\d+$/.test(route)&&Object.hasOwn(body||{},'email');
          let newStaffPolicy;
          let initialRoles;
          if (creatingUser) {
            if (Object.hasOwn(body,'initialRoles')) {
              const {initialRoles:roles,...identity}=body;
              initialRoles=readInitialRoles(session,identity.companyId,roles,
                identity.packageAccess?.mode==='RESTRICTED'?identity.packageAccess.applications:undefined);
              body=identity;
            }
            if (Object.hasOwn(body,'registerPortalLogin')) throw new HttpError(400,'Pengaturan rute login diisi oleh TAGTOG.');
            if (Object.hasOwn(body,'packageAccess')&&(!packageAccessPolicy||legacySession(session)||body.companyId==null)) {
              throw new HttpError(400,'Aturan akses paket hanya tersedia untuk staf yang memiliki company.');
            }
            if (packageAccessPolicy&&!legacySession(session)&&body.companyId!=null) {
              if (!Number.isSafeInteger(body.companyId)||body.companyId<1) throw new HttpError(400,'Pilih company staf yang valid.');
              newStaffPolicy=Object.hasOwn(body,'packageAccess')?readPackageAccess(body.packageAccess):followCompanyPackage;
              body={...body,packageAccess:newStaffPolicy};
            }
          }
          if (creatingUser&&newStaffPolicy&&loginRoutingLookup) {
            body=await registerStaffLogin(body);
          } else if (creatingUser && newStaffPolicy && officeLinkEnabled) {
            const email=normalizeEmail(body.email);
            if (!validLookupEmail(email)) throw new HttpError(400,'Gunakan alamat email yang valid.');
            await checkNewStaffLogin(email);
            body={...body,email,registerPortalLogin:true};
          } else if (routing.enabled&&(creatingUser||changingEmail)&&await selectIam(body?.email)!==routing.modern) {
            throw new HttpError(409,'Daftarkan email akun di daftar login TAGTOG sebelum menyimpan.');
          }
          if(route===`/users/${session.user.id}`&&request.method==='DELETE')throw new HttpError(409,'Keep your own administrator account active.');
          if(route===`/users/${session.user.id}/status`&&body?.status!=='ACTIVE')throw new HttpError(409,'Keep your own administrator account active.');
          if(route===`/users/${session.user.id}/company`&&body?.companyId!=null)throw new HttpError(409,'Keep your platform administrator account outside company membership.');
          if(route===`/users/${session.user.id}/roles`&&request.method==='PUT') {const roles=await iam(session,'/api/roles');const adminRole=roles.find(role=>role.code==='SUPER_ADMIN');if(!Array.isArray(body?.roleIds)||!body.roleIds.includes(adminRole?.id))throw new HttpError(409,'Keep administrator access on your own account.');}
          if(/^\/roles\/\d+$/.test(route)&&['PUT','DELETE'].includes(request.method)){const roles=await iam(session,'/api/roles');const role=roles.find(item=>String(item.id)===route.split('/')[2]);if(role?.code==='SUPER_ADMIN'&&(request.method==='DELETE'||body?.status!=='ACTIVE'))throw new HttpError(409,'Keep the administrator role active.');}
          const result=accountAppAccess
            ?await accountAppAccess.runGeneric(route,request.method,session,body)
            :await iam(session,'/api'+route,{method:request.method,body});
          if (newStaffPolicy || initialRoles) {
            if (newStaffPolicy) {
              confirmPackageAccess(result,newStaffPolicy,'IAM belum mengonfirmasi akses staf. Periksa daftar akun sebelum mencoba lagi.');
            }
            if (!Number.isSafeInteger(result.id)||result.id<1||result.company?.id!==body.companyId) {
              throw new HttpError(502,'IAM belum mengonfirmasi company akun staf. Periksa daftar akun sebelum mencoba lagi.');
            }
            if (body.registerPortalLogin&&
                (result.portalLoginRegistered!==true||normalizeEmail(result.email)!==body.email)) {
              throw new HttpError(502,'IAM belum mengonfirmasi rute login staf. Periksa daftar akun sebelum mencoba lagi.');
            }
            if (body.registerPortalLogin && officeLinkEnabled && !loginRoutingLookup) {
              result.loginPath=officeLoginPath(body.companyId);
            }
            if (initialRoles) {
              const applications=Object.keys(initialRoles);
              if (!newStaffPolicy && applications.length) {
                const appRoute='/users/'+result.id+'/applications';
                try {
                  const settings=await accountAppAccess.handle(appRoute,'GET',session);
                  if (settings.company?.id!==body.companyId) throw new HttpError(409,'Company staf berubah.');
                  await accountAppAccess.handle(appRoute,'PUT',session,{applications,expectedRevision:settings.revision});
                } catch {
                  return json(res,200,{...result,staffSetup:{pending:true,profiles:[]}});
                }
              }
              return json(res,200,{...result,staffSetup:await finishSelectedProfiles(session,body.companyId,result.id,initialRoles)});
            }
            return json(res,200,centralPermissions?.managesAccounts(body.companyId,'pms') ? result : await finishStaffSetup(session,result));
          }
          return json(res,200,result??{saved:true});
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
          const linkSubject=applicationRoute[2].match(/^links\/([1-9]\d*)$/)?.[1];
          if(applicationOwnedPermissions) {
            if(session.issuer!==routing.modern)throw new HttpError(403,'Administrator TAGTOG diperlukan.');
            if(request.method!=='GET' && !(linkSubject && ['PUT','DELETE'].includes(request.method))) {
              throw new HttpError(405,'Di TAGTOG hanya tautan identitas yang dapat diubah.');
            }
          }
          if(request.method!=='GET'&&centralPermissions?.managesAccounts(companyId,app))
            throw new HttpError(409,'Kelola tautan dari menu Akun & izin aplikasi pada staf.');
          if(instance.launchOnly)throw new HttpError(409,'Tautan akun aplikasi ini dikelola di clone.');
          await ensureInstance(companyId,app,true);
          const body=request.method==='GET'||request.method==='DELETE'?undefined:await readJson(request);
          if(applicationOwnedPermissions && request.method==='PUT' &&
              (Object.keys(body).length!==1 || !Number.isSafeInteger(body[app+'UserId']) || body[app+'UserId']<1)) {
            throw new HttpError(400,'Pilih satu identitas akun aplikasi yang valid.');
          }
          if(linkSubject && (request.method==='PUT' || (applicationOwnedPermissions && request.method==='DELETE'))){
            const user=await iam(session,'/api/users/'+linkSubject);
            if(user?.company?.id!==companyId)throw new HttpError(403,'Pilih akun dari company yang sama.');
          }
          const endpoint='/api/tagtog/admin/'+applicationRoute[2];
          const result=await upstream(instance.baseUrl,endpoint,{method:request.method,token:session.accessToken,body});return json(res,200,result??{saved:true});
        }
        throw new HttpError(404,'Unknown access-management action.');
      }
      if(request.method!=='GET'&&request.method!=='HEAD')throw new HttpError(405,'Method not allowed.');
      if(activateAccount&&(pathname==='/activate'||pathname==='/activate.js')){
        if(url.search)throw new HttpError(400,'Masukkan kode di formulir aktivasi.');
        res.setHeader('Content-Security-Policy',localPageCsp);
        return await serve(res,pathname==='/activate'?'activate.html':'activate.js');
      }
      if(pathname==='/login'){
        const workspace=url.searchParams.getAll('workspace');
        const pmsLogin=workspace.length===1&&workspace[0]==='pms'&&routing.pmsStaffEnabled;
        if(workspace.length&&!pmsLogin)throw new HttpError(404,'Not found.');
        const office=url.searchParams.getAll('office');
        const officeId=office.length===1 && /^[1-9]\d{0,15}$/.test(office[0]) ? Number(office[0]) : null;
        if (office.length && (!officeLinkEnabled || workspace.length || !positiveId(officeId))) throw new HttpError(404,'Not found.');
        const session=await authenticate(request,res,{optional:true,allowPasswordSetup:true});
        if(session){
          if (officeId && officeId!==session.officeCompanyId) return redirect(res,'/logout?office='+officeId);
          return redirect(res,pageAfterLogin(url.searchParams.get('returnTo'),session.user));
        }
        return await serve(res,'login.html',{pmsLogin,officeLogin:!!officeId});
      }
      if(pathname==='/'||pathname==='/index.html'||isAdminPage(pathname)||pathname==='/office'||pathname==='/logout'||pathname==='/integrations'||pathname==='/set-password'){
        const entry=pathname==='/integrations'?crmHandoff(url):null;
        const session=await authenticate(request,res,{optional:true,allowPasswordSetup:true});
        if(!session){
          const section=url.searchParams.get('section');
          const adminSearch=pathname==='/admin' && ['companies','users','roles','links','platform-admins'].includes(section)
            ? '?section='+section : '';
          const office=url.searchParams.getAll('office');
          if (pathname==='/logout' && officeLinkEnabled && office.length===1 &&
              /^[1-9]\d{0,15}$/.test(office[0]) && positiveId(Number(office[0]))) return redirect(res,officeLoginPath(Number(office[0])));
          return redirect(res,'/login?returnTo='+encodeURIComponent(pathname+(entry?.search||adminSearch)));
        }
        if (pathname==='/set-password') {
          if (session.user.passwordChangeRequired!==true) return redirect(res,pageAfterLogin('/',session.user));
          return await serve(res,'set-password.html');
        }
        if (session.user.passwordChangeRequired===true && pathname!=='/logout') return redirect(res,'/set-password');
        if(isAdminPage(pathname)&&!canOpenAdminPage(pathname,session.user))return redirect(res,'/');
        const managesPlatform = isAdmin(session.user) && typeof session.user.passwordChangeRequired==='boolean';
        if (pathname===platformAdminPage && !managesPlatform) return redirect(res,'/admin');
        if (pathname==='/admin' && managesPlatform && url.searchParams.get('section')==='platform-admins') {
          return redirect(res,platformAdminPage);
        }
        if(pathname==='/office'){
          if(!canOpenOfficeUsers(session))return redirect(res,'/');
          return await serve(res,'office.html');
        }
        if(pathname==='/integrations'&&assignedSync)return redirect(res,'/');
        if(pathname==='/integrations'&&syncPilot){
          if(!isPilotActor(session)||isAdmin(session.user))return redirect(res,'/');
          if(entry && entry.eventId===null){
            syncPilot.permitCrmEntry({...entry,eventId:syncPilot.crmEventId});
            const query=new URLSearchParams({crmClientId:entry.clientId,crmEventId:String(syncPilot.crmEventId)});
            return redirect(res,'/integrations?'+query);
          }
          if(entry)syncPilot.permitCrmEntry(entry);
        }
        return await serve(res,pathname==='/admin/ai-quota'?'ai-quota.html':
          pathname==='/admin'||pathname===platformAdminPage?'admin.html':
          pathname==='/logout'?'logout.html':pathname==='/integrations'?'integration.html':'index.html');
      }
      const relative=pathname.slice(1);
      if(publicFiles.has(relative)||/^assets\/[A-Za-z0-9._-]+\.(svg|png|jpg|ico)$/.test(relative))return await serve(res,relative);
      throw new HttpError(404,'Not found.');
    } catch(error) {
      const known=error instanceof HttpError||error instanceof SyncError||error instanceof BackgroundError||error instanceof AiHttpError||error instanceof AiQuotaError;
      const status=known?error.status:500;
      const message=known?error.message:'The portal could not complete this request.';
      if(request.url.startsWith('/api/'))return json(res,status,{error:{message,...(known&&error.code?{code:error.code}:{}),...(error instanceof SyncError&&error.details?{details:error.details}:{})}});
      if (temporaryStatuses.has(status) && request.method === 'GET' && request.url.startsWith('/sso/authorize?') && acceptsHtml(request)) {
        res.writeHead(status, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store',
          'Content-Security-Policy':localPageCsp, Vary:'Accept'});
        // An empty relative link reloads this validated SSO request, including
        // its original state and challenge, without reflecting either in HTML.
        return res.end(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sesi belum bisa diperiksa · TAGTOG</title>
  <link rel="icon" href="/assets/tagtog-symbol.svg?v=tg2" type="image/svg+xml">
  <link rel="stylesheet" href="/theme.css">
  <link rel="stylesheet" href="/auth.css">
</head>
<body class="auth-page">
  <main class="auth-form-panel auth-denied-panel">
    <img class="auth-denied-brand" src="/assets/tagtog-logo.svg" width="132" height="54" alt="TAGTOG">
    <div class="auth-form-wrap">
      <h1>Sesi belum bisa diperiksa</h1>
      <p class="auth-intro">Koneksi ke layanan masuk TAGTOG sedang terganggu. Coba lagi untuk melanjutkan ke aplikasi.</p>
      <a class="auth-denied-link" href="">Coba lagi</a>
      <p class="auth-help"><a href="/">Kembali ke TAGTOG</a></p>
    </div>
  </main>
</body>
</html>`);
      }
      if(status===403 && applicationAccessSession && error.code!=='PASSWORD_CHANGE_REQUIRED') {
        res.setHeader('Vary','Accept');
        if(acceptsHtml(request)) {
          const directory=canReviewDirectory(applicationAccessSession);
          return await serve(res,'application-access-denied.html',{accessDeniedPage:{directory}});
        }
      }
      res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end(message);
    }
  });
  const cleanup=setInterval(()=>{
    const now=Date.now();
    const expired=[...sessions].filter(([,session])=>session.expiresAt<=now).map(([id])=>id);
    try {sessions.deleteMany(expired);} catch { /* Authentication still checks expiry. Retry cleanup on the next tick. */ }
    loginThrottle.prune();
    passwordChangeThrottle.prune();
  },60000);
  cleanup.unref();
  server.on('listening',()=>{if(config.backgroundSync)backgroundWorker.start();});
  server.on('close',()=>{clearInterval(cleanup);officeSetup?.close();packageEmsSetup?.close();backgroundWorker.close();dataSync.close();sessions.close();});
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
    dataSync: local.portal?.sharedOfficeSync ?? settingsFor(__dirname, local),
    backgroundSync: serviceSettingsFor(__dirname, local)
  };
  const originOverrides = {
    TAGTOG_ORIGIN: 'portalOrigin',
    TAGTOG_IAM_URL: 'iamBaseUrl',
    TAGTOG_OFFICE_IAM_URL: 'officeIamBaseUrl',
    TAGTOG_OFFICE_LOGIN_LOOKUP_KEY_FILE: 'officeLoginLookupKeyFile',
    TAGTOG_OFFICE_EMS_FIRST_ADMIN_ORIGIN: 'officeEmsFirstAdminOrigin',
    TAGTOG_PMS_API_URL: 'pmsBaseUrl',
    TAGTOG_PMS_URL: 'pmsFrontendUrl',
    TAGTOG_CRM_API_URL: 'crmBaseUrl',
    TAGTOG_CRM_URL: 'crmFrontendUrl',
    TAGTOG_EMS_API_URL: 'emsBaseUrl',
    TAGTOG_EMS_URL: 'emsFrontendUrl',
    TAGTOG_EMS_SCANNER_ORIGIN: 'emsScannerOrigin',
    TAGTOG_EMS_CALLBACK_URI: 'emsCallbackUri',
    TAGTOG_EMS_CLIENT_ID: 'emsSsoClientId',
    TAGTOG_MODERN_LOGIN_LOOKUP_KEY_FILE: 'modernLoginLookupKeyFile',
    TAGTOG_LEGACY_LOGIN_LOOKUP_KEY_FILE: 'legacyLoginLookupKeyFile'
  };
  for (const [name, field] of Object.entries(originOverrides)) {
    if (environment[name]) portal[field] = environment[name];
  }
  if (environment.TAGTOG_PMS_ENABLED) portal.pmsEnabled = environment.TAGTOG_PMS_ENABLED === 'true';
  if (environment.TAGTOG_PMS_SETTINGS_EMBED_ENABLED !== undefined) {
    portal.pmsSettingsEmbedEnabled = environment.TAGTOG_PMS_SETTINGS_EMBED_ENABLED === 'true';
  }
  if (environment.TAGTOG_CRM_SETTINGS_EMBED_ENABLED !== undefined) {
    portal.crmSettingsEmbedEnabled = environment.TAGTOG_CRM_SETTINGS_EMBED_ENABLED === 'true';
  }
  if (environment.TAGTOG_EMS_SETTINGS_EMBED_ENABLED !== undefined) {
    portal.emsSettingsEmbedEnabled = environment.TAGTOG_EMS_SETTINGS_EMBED_ENABLED === 'true';
  }
  if (environment.TAGTOG_CRM_ENABLED) portal.crmEnabled = environment.TAGTOG_CRM_ENABLED === 'true';
  if (environment.TAGTOG_EMS_ENABLED) portal.emsEnabled = environment.TAGTOG_EMS_ENABLED === 'true';
  if (environment.TAGTOG_PACKAGE_ACCESS_POLICY_ENABLED) portal.packageAccessPolicy = environment.TAGTOG_PACKAGE_ACCESS_POLICY_ENABLED === 'true';
  if (environment.TAGTOG_OFFICE_OWNER_ON_CREATE) portal.officeOwnerOnCreate = environment.TAGTOG_OFFICE_OWNER_ON_CREATE === 'true';
  if (environment.TAGTOG_OFFICE_STAFF_CREATION_SETTINGS) portal.officeStaffCreationSettings = environment.TAGTOG_OFFICE_STAFF_CREATION_SETTINGS === 'true';
  if (environment.TAGTOG_OFFICE_STAFF_PMS_PROVISIONING !== undefined) {
    portal.officeStaffPmsProvisioning = environment.TAGTOG_OFFICE_STAFF_PMS_PROVISIONING === 'true';
  }
  if (environment.TAGTOG_OFFICE_STAFF_CRM_PROVISIONING !== undefined) {
    portal.officeStaffCrmProvisioning = environment.TAGTOG_OFFICE_STAFF_CRM_PROVISIONING === 'true';
  }
  if (environment.TAGTOG_OFFICE_STAFF_PASSWORD_ENABLED) portal.officeStaffPasswordEnabled = environment.TAGTOG_OFFICE_STAFF_PASSWORD_ENABLED === 'true';
  if (environment.TAGTOG_NATIVE_PERMISSION_OWNER !== undefined) portal.nativePermissionOwner = environment.TAGTOG_NATIVE_PERMISSION_OWNER;
  const routing = createIamRouting(portal);
  if (routing.enabled) {
    try { await routing.validate(); }
    catch { throw new ConfigFileError('The configured modern IAM accounts file is invalid or unreadable.'); }
  }
  try { await validateActivationConfig(portal.accountActivationHelper,portal.accountActivationHelperKeyFile,routing); }
  catch { throw new ConfigFileError('The activation helper configuration or key file is invalid.'); }
  try { await validateLoginLookupConfig(portal,routing); }
  catch { throw new ConfigFileError('The IAM login routing key files are invalid or unreadable.'); }
  if (portal.officeLoginLookupKeyFile!==undefined) {
    try { await readPrivateHexKey(portal.officeLoginLookupKeyFile); }
    catch { throw new ConfigFileError('The office sign-in key file is invalid or unreadable.'); }
  }
  if (portal.sessionStore!==undefined) {
    const {file,keyFile}=portal.sessionStore||{};
    if (typeof file!=='string' || !path.isAbsolute(file) ||
        typeof keyFile!=='string' || !path.isAbsolute(keyFile)) {
      throw new ConfigFileError('The Portal session store requires an absolute database and key file path.');
    }
    try {portal.sessionStore={file,key:Buffer.from(await readPrivateHexKey(keyFile),'hex')};}
    catch {throw new ConfigFileError('The Portal session encryption key is invalid or unreadable.');}
  }
  return portal;
}

if (require.main === module) loadConfig().then(config => {
  const origin = new URL(config.portalOrigin || 'http://127.0.0.1:4180');
  const port = Number(process.env.TAGTOG_PORT || origin.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigFileError('TAGTOG_PORT must be a valid TCP port.');
  const server = createPortalServer(config);
  server.listen(port, process.env.TAGTOG_BIND_HOST || '127.0.0.1', () => process.stdout.write('TAGTOG portal: ' + origin.origin + '\n'));
}).catch(error => {
  const message = error instanceof ConfigFileError ? error.message : 'TAGTOG configuration is invalid. Check the portal options.';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});

module.exports={createPortalServer,loadConfig,safeReturnTo,validateSsoRequest,applicationCatalog,crmHandoff};
