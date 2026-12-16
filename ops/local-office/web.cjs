'use strict';

// One dev frontend per active office/app. Stage source files, never .env or build output.
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const [code,source]=process.argv.slice(2);
const env=process.env;
const origin=env.LOCAL_APP_ORIGIN;
const {hostname,host,port}=new URL(origin);
if (hostname!=='127.0.0.1' || !['PMS','CRM','EMS'].includes(code)) throw new Error('Local office expected');
// Next dev request logs can contain a transient authorization code or session state.
for (const stream of [process.stdout,process.stderr]) {
  const write=stream.write.bind(stream);
  stream.write=(chunk,...args)=>write(String(chunk).replace(/\?[^\s]+/g,'?[redacted]')
    .replace(/[A-Za-z\d._~-]{40,}/g,'[redacted]'),...args);
}

async function start() {
  let handler;
  if (code==='EMS') {
    const {createEmsServer}=require(path.join(source,'office-ems-bff.cjs'));
    const {server}=createEmsServer({
      origin,portalUrl:env.TAGTOG_PORTAL_URL,iamUrl:env.LOCAL_IAM_URL,apiUrl:env.API_BASE_URL,
      clientId:env.TAGTOG_CLIENT_ID,companyId:Number(env.TAGTOG_COMPANY_ID),clientSecret:env.EMS_SSO_CLIENT_SECRET,
      nativeWorkspaceRoles:true,distDir:env.EMS_WEB_DIR,
      fetch:(url,opts)=>{
        if (![env.LOCAL_IAM_URL,env.API_BASE_URL].includes(new URL(url).origin)) throw new Error('Local EMS only');
        return fetch(url,{...opts,redirect:'error'});
      }
    });
    handler=(req,res)=>server.emit('request',req,res);
  } else {
    const dir=process.cwd();
    for (const entry of fs.readdirSync(source)) {
      if (!/^(app|public|components|lib|styles|package(-lock)?\.json|tsconfig\.json|(tailwind|postcss|next)\.config\.js|App[-\w]*\.tsx)$/.test(entry)) continue;
      fs.cpSync(path.join(source,entry),path.join(dir,entry),{recursive:true,force:true});
    }
    const deps=path.join(source,'node_modules');
    if (!fs.existsSync('node_modules')) fs.symlinkSync(deps,'node_modules','junction');
    if (fs.realpathSync('node_modules')!==fs.realpathSync(deps)) throw new Error('Unexpected local dependencies');
    const next=require(path.join(deps,'next'));
    const config=require(path.join(dir,'next.config.js'));
    const native=typeof config==='function'?config('phase-development-server'):config;
    const conf={...native,devIndicators:false,logging:false,allowedDevOrigins:[hostname],
      experimental:{...native.experimental,cpus:1,webpackMemoryOptimizations:true},
      webpack(opts,options) {
        const result=native.webpack?.(opts,options)??opts;
        result.parallelism=2;
        if (code==='PMS') result.devtool=false;
        return result;
      }};
    const app=next({dev:true,webpack:true,hostname,port:Number(port),dir,conf});
    await app.prepare();
    handler=app.getRequestHandler();
  }
  http.createServer((req,res)=>{
    if (req.headers.host!==host) return res.writeHead(400).end();
    if (req.url==='/__local_office_ready') return res.writeHead(204).end();
    return handler(req,res);
  }).listen(Number(port),hostname);
}
start().catch(error=>{console.error('Local web start failed',error.code||error.name);process.exit(1);});
