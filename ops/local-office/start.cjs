'use strict';

// An explicit local-only entry point. Production config and environment variables
// cannot enable office database creation on the regular Portal server.
const fs = require('node:fs');
const path = require('node:path');
const {createPortalServer, applicationCatalog} = require('../../server.cjs');
const {createLocalOfficeRunner} = require('./runner.cjs');

const local = value => {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password) throw Error('Loopback URL required');
  return url;
};

function createLocalPortal({portal,localOffice}) {
  for (const name of ['portalOrigin','iamBaseUrl']) {
    const address = local(localOffice[name]);
    if (address.origin !== localOffice[name] || (portal[name] && portal[name] !== address.origin))
      throw Error('Local address mismatch');
  }
  const options = {
    pmsEnabled:false, crmEnabled:false, emsEnabled:false, ...portal,
    portalOrigin: localOffice.portalOrigin, iamBaseUrl: localOffice.iamBaseUrl,
    tagtogIamOnly:true, nativePermissionOwner:'application',
    officeOwnerOnCreate:true, packageAccessPolicy:true,
    fetch(url,opts) { return fetch(local(url),{...opts,redirect:'error'}); },
  };
  for (const app of applicationCatalog(options)) {
    local(app.baseUrl);
    local(app.frontendUrl);
    if (app.scannerOrigin) local(app.scannerOrigin);
  }
  const runner = createLocalOfficeRunner(localOffice);
  try {
    const server = createPortalServer({...options,localOfficeRunner:runner});
    server.once('error',()=>runner.close());
    return server;
  } catch (error) {
    runner.close();
    throw error;
  }
}

function start(file) {
  if (!file || !path.isAbsolute(file)) throw Error('An absolute path to the private local config is required');
  const root=fs.realpathSync(path.resolve(__dirname,'../..'))+path.sep;
  if (fs.realpathSync(file).startsWith(root)) throw Error('Keep private settings outside Portal');
  const config=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  const origin=local(config.localOffice.portalOrigin);
  const server=createLocalPortal(config);
  const shutdown=()=>{server.close();server.closeAllConnections();};
  server.once('error',()=>{
    process.stderr.write('Portal lokal gagal dibuka. Periksa port yang dipilih.\n');
    process.exitCode=1;
  });
  server.listen(Number(origin.port),'127.0.0.1',()=>console.log('Portal lokal '+origin.origin));
  process.once('SIGINT',shutdown);
  process.once('SIGTERM',shutdown);
  return server;
}

if (require.main===module) {
  try { start(process.argv[2]); }
  catch {
    process.stderr.write('Konfigurasi kantor lokal belum valid atau masih digunakan. Periksa panduan ops/local-office.\n');
    process.exitCode=1;
  }
}

module.exports={createLocalPortal,start};
