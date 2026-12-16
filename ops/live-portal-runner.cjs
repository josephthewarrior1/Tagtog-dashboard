'use strict';
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const {timingSafeEqual} = require('node:crypto');
const {spawn} = require('node:child_process');

function directorySource(method, url) {
  if (method !== 'GET') return;
  const match = /^\/api\/directory\/(?:source-ids\/(CRM\/Company|PMS\/Client)|companies\/by-source\/(CRM\/Company|PMS\/Client)\/[1-9]\d{0,19})$/.exec(url);
  if (match) return (match[1] || match[2]).split('/')[0];
  // The CRM picker sends URLSearchParams({q, limit: '24'}), including an empty search.
  if (!url.startsWith('/api/directory/source-ids/CRM/Company?')) return;
  const query = url.slice(url.indexOf('?') + 1);
  const q = new URLSearchParams(query).get('q');
  if (q !== null && q.length <= 160 && q.trim().split(/\s+/).length <= 12 &&
      new URLSearchParams({q, limit:'24'}).toString() === query) return 'CRM';
}

module.exports = {directorySource};
if (require.main === module) runPortal();

function runPortal() {
  const root = '/app';
  const priv = '/private';
  const children = [];
  const listeners = [];
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    for (const listener of listeners) listener.close();
    for (const child of children) child.kill('SIGTERM');
    setTimeout(() => process.exit(code),350).unref();
  }
  process.once('SIGTERM',()=>stop(0));
  process.once('SIGINT',()=>stop(0));
  function equal(a,b) {
    return typeof a==='string' && /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a,'hex'), Buffer.from(b,'hex'));
  }
  const directoryConfig = JSON.parse(fs.readFileSync(priv+'/directory.json'));
  const crmKey = fs.readFileSync(priv+'/crm-read-key','utf8').trim();
  const portalConfig = JSON.parse(fs.readFileSync(priv+'/portal.json')).portal;
  const ip = Object.values(os.networkInterfaces()).flat().filter(e=>e.family==='IPv4'&&!e.internal);
  if (ip.length!==1 || process.getuid()!==993) throw new Error('Unexpected network or service identity.');
  function listen(server,port,host) {
    listeners.push(server);
    return new Promise((resolve,reject)=>server.once('error',reject).listen(port,host,resolve));
  }
  function forward(port,alias) {
    return listen(net.createServer(s=>{
      const remote=alias.startsWith('/') ? net.connect({path:alias}) : net.connect(8080,alias);
      s.on('error',()=>remote.destroy());remote.on('error',()=>s.destroy());s.on('close',()=>remote.destroy());
      remote.pipe(s).pipe(remote);
    }),port,'127.0.0.1');
  }
  function directoryRead(req,res) {
    const service=directorySource(req.method,req.url);
    if (!service) return res.writeHead(403).end();
    const key=service==='CRM'?crmKey:directoryConfig.readKey;
    if (!equal(req.headers['x-tagtog-directory-read'],key)) return res.writeHead(403).end();
    const upstream=http.get({host:'127.0.0.1',port:19740,path:req.url,timeout:3000,
      headers:{'x-tagtog-directory-read':directoryConfig.readKey}}, reply=>{
      res.writeHead(reply.statusCode,{'Content-Type':'application/json','Cache-Control':'no-store'});reply.pipe(res);
    });
    upstream.on('timeout',()=>upstream.destroy());
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(503);res.end();});
  }
  function start(path,env) {
    const child=spawn(process.execPath,[path],{env:{PATH:'/usr/local/bin:/usr/bin:/bin',NODE_ENV:'production',...env},stdio:'inherit'});
    children.push(child);child.on('error',()=>stop(1));child.on('exit',code=>stop(code||1));
  }
  (async()=>{
    const emsStaff = portalConfig.nativeApplicationProfiles?.some(profile =>
      profile.companyId === portalConfig.companyId && profile.app === 'ems' &&
      profile.baseUrl === 'http://127.0.0.1:18061' && profile.provisioningOnly === true);
    await Promise.all([forward(16986,'move-live-iam'),forward(16882,'move-live-pms'),
      forward(18057,'move-live-crm'),forward(18061,emsStaff ? '/run/tagtog-staff/ems.sock' : 'move-live-ems'),forward(16886,'move-live-activation'),
      listen(http.createServer(directoryRead),19681,ip[0].address)]);
    start(root+'/directory/docker/local/directory/directory-server.mjs',{
      TAGTOG_DIRECTORY_LOCAL_CONFIG:priv+'/directory.json',TAGTOG_DIRECTORY_BRIDGE_TOKEN:portalConfig.directoryPilot.key,
      TAGTOG_DIRECTORY_PORTAL_ORIGIN:portalConfig.portalOrigin});
    start(root+'/portal/server.cjs',{TAGTOG_CONFIG_FILE:priv+'/portal.json',TAGTOG_PORT:'19680',TAGTOG_BIND_HOST:'0.0.0.0',
      TAGTOG_OFFICE_LOGIN_LOOKUP_KEY_FILE:priv+'/lookup-key',TAGTOG_OFFICE_STAFF_CRM_PROVISIONING:'true',
      TAGTOG_CRM_SETTINGS_EMBED_ENABLED:'true',TAGTOG_OFFICE_STAFF_CREATION_SETTINGS:'true',
      TAGTOG_OFFICE_OWNER_ON_CREATE:'true',TAGTOG_OFFICE_STAFF_PASSWORD_ENABLED:'true',
      TAGTOG_NATIVE_PERMISSION_OWNER:'application',TAGTOG_OFFICE_EMS_FIRST_ADMIN_ORIGIN:'https://ems.tagtog.id',
      TAGTOG_EMS_SCANNER_ORIGIN:'https://scan.tagtog.id'});
  })().catch(()=>stop(1));
}
