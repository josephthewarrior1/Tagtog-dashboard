'use strict';

// Offline per-office maintenance for the local runner. No addresses, credentials,
// SQL identifiers or shell commands can be supplied by the Portal or CLI user.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {createDatabases}=require('./databases.cjs');
const {openArchive,privatePath,requireBackup:check}=require('./archive.cjs');

const load=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const rules={
  PMS:{tables:['public.projects','public.users'],auth:['public.users','public.user_roles','public.tagtog_identity_links'],
    skip:['public.sessions','public.tagtog_session_links']},
  CRM:{tables:['public.events','public.event_participants','public.database_emails','public.app_users'],
    auth:['public.app_users','public.user_roles','public.user_allowed_events','public.tagtog_identity_links'],
    skip:['public.session_tokens']},
  EMS:{tables:['ems.events','ems.registrations','ems.participants','iam.users'],
    auth:['iam.users','iam.user_roles','iam.roles','iam.role_system_access','iam.role_feature_permissions',
      'ems.tagtog_native_identity_links','ems.tagtog_office_roles','ems.tagtog_office_removed_users',
      'ems.tagtog_office_super_admin_grants','ems.tagtog_office_role_scan','ems.tagtog_office_role_systems','ems.tagtog_office_role_features'],
    skip:['iam.refresh_tokens','iam.sso_authorization_codes','iam.sso_sessions']},
};
const busy='Kantor ini sedang digunakan. Hentikan layanan kantor yang dituju sebelum pencadangan atau pemulihan.';
const roleChange='Akun atau hak akses aplikasi telah berubah. Pemulihan otomatis dihentikan agar izin lama tidak aktif kembali.';

function localOffice(config,id) {
  const root=fs.realpathSync(config.directory);
  const job=load(privatePath(root,'job-'+id+'.json'));
  const office=load(privatePath(root,'office-'+id+'.json'));
  const apps=Object.keys(office.apps).sort();
  const expected=[...new Set([...(job.previousApps || []),...job.plan.applications])].sort();
  check(job.company.id===id && office.companyId===id && job.company.code===office.code &&
    office.ownerId===job.ownerId && job.mounted===true && job.status==='ready' &&
    apps.length && JSON.stringify(apps)===JSON.stringify(expected));
  const rows=apps.map(code=>{
    check(Object.hasOwn(rules,code));
    const app=office.apps[code],{db}=app;
    const port=config.portBase+id*6+Object.keys(rules).indexOf(code)*2;
    check(app.baseUrl==='http://127.0.0.1:'+port && app.frontendUrl==='http://127.0.0.1:'+(port+1) &&
      new RegExp('^tt_'+code.toLowerCase()+'_'+id+'_[a-f0-9]{16}$').test(db.name) && /^[a-f0-9]{64}$/.test(db.password) &&
      /^[a-f0-9-]{36}$/.test(app.dataset));
    const directory=privatePath(privatePath(root,db.name),'api');
    check(fs.statSync(directory).isDirectory());
    return {code,app,db,port,directory,uploads:privatePath(directory,'uploads'),...rules[code]};
  });
  return {rows,company:job.company};
}
async function unused(port) {
  const server=net.createServer();
  return new Promise((resolve,reject)=>{
    server.once('error',()=>reject(new Error(busy)));
    server.listen(port,'127.0.0.1',()=>server.close(resolve));
  });
}

async function files(dir,visit,prefix=[]) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).sort()) {
    const file=privatePath(dir,name);
    const info=fs.lstatSync(file);
    const parts=[...prefix,name];
    if (info.isDirectory()) await files(file,visit,parts);
    else {
      check(info.isFile() && info.nlink===1);
      await visit(file,parts);
    }
  }
}

function databaseTool(pg,environment,row,archive,restore) {
  const reading=!restore;
  const bin=path.join(path.dirname(pg.psql), (reading?'pg_dump':'pg_restore')+(process.platform==='win32'?'.exe':''));
  const args=['--no-password','--no-owner','--no-privileges','--format=custom','--dbname',reading?row.db.name:row.stage,
    ...(reading ? ['--lock-wait-timeout=6000',...row.skip.map(table=>'--exclude-table-data='+table)] :
      ['--exit-on-error','--single-transaction'])];
  const child=spawn(bin,args,{windowsHide:true,timeout:300000,stdio:reading?['ignore','pipe','ignore']:['pipe','ignore','ignore'],
    env:{...environment,PGHOST:'127.0.0.1',PGPORT:String(pg.port),PGUSER:row.db.name,PGPASSWORD:row.db.password,PGCONNECT_TIMEOUT:'5'}});
  const end=new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',code=>code===0 ? resolve() : reject(new Error('PostgreSQL belum menyelesaikan '+(reading?'pencadangan.':'pemulihan.'))));
  });
  const io=reading ? archive.write(child.stdout) : archive.read(restore,child.stdin);
  return Promise.all([io,end]).then(([entry])=>entry).catch(async error=>{
    if (child.exitCode===null) child.kill();
    await Promise.allSettled([io,end]);
    throw error;
  });
}

// Counts ensure the staged business data matches. Hash account and grant state
// separately, so restoring historical data cannot silently revert role changes.
async function inspect(db,row,name) {
  const counts=row.tables.map(table=>'(SELECT count(*) FROM '+table+')');
  const auth=row.auth.map(table=>"(SELECT encode(sha256(convert_to(coalesce(string_agg(value,'|' ORDER BY value),''),'UTF8')),'hex') FROM "+
    "(SELECT (to_jsonb(t)-'last_login_at'-'updated_at'-'last_used_at')::text AS value FROM "+table+" t) values_for_hash)");
  const result=await db.sql('SELECT json_build_object(\'counts\',json_build_array('+counts.join(',')+
    '),\'access\',json_build_array('+auth.join(',')+'));',name,row.db);
  return JSON.parse(result);
}

async function saveSnapshot(root,id,company,rows,db,pg,env) {
  const archive=openArchive(root,id);
  const records=[];
  for (const row of rows) {
    await db.verify(company,row.code,row.app);
    const totals=await inspect(db,row,row.db.name);
    const database=await databaseTool(pg,env,row,archive);
    const uploads=[];
    await files(row.uploads,async (file,parts)=>{
      uploads.push({parts,entry:await archive.write(fs.createReadStream(file))});
    });
    records.push({code:row.code,dataset:row.app.dataset,source:row.db.name,totals,database,uploads});
  }
  archive.seal({office:company.code,records});
  return archive.id;
}

async function checkSnapshot(root,id,company,rows,db,reference) {
  const archive=openArchive(root,id,reference);
  const snapshot=archive.load();
  check(snapshot.office===company.code && snapshot.records.length===rows.length);
  let n=0;
  for (const [index,row] of rows.entries()) {
    const record=snapshot.records[index];
    check(record.code===row.code && record.dataset===row.app.dataset && record.source===row.db.name);
    for (const entry of [record.database,...record.uploads.map(upload=>upload.entry)]) {
      check(entry.n===n++);
      // Finish authenticating ALL streams before invoking pg_restore, which
      // processes SQL as it reads rather than waiting for the final tag.
      await archive.read(entry);
    }
    await db.verify(company,row.code,row.app);
    const current=await inspect(db,row,row.db.name);
    if (JSON.stringify(current.access)!==JSON.stringify(record.totals.access)) throw new Error(roleChange);
  }
  check(n===snapshot.count);
  return {archive,snapshot};
}

async function stageCopy({snapshot,archive},company,rows,db,pg,env) {
  const nonce=crypto.randomBytes(12).toString('hex');
  for (const [index,row] of rows.entries()) {
    const record=snapshot.records[index];
    const suffix=company.id+'_'+row.code.toLowerCase()+'_'+nonce;
    row.stage='tt_verify_'+suffix;
    row.held='tt_prior_'+suffix;
    row.pending=privatePath(row.directory,'restore-'+nonce);
    row.prior=privatePath(row.directory,'prior-'+nonce);
    check(!fs.existsSync(row.pending) && !fs.existsSync(row.prior));
    fs.mkdirSync(row.pending,{mode:0o700});
    row.folderCreated=true;
    await db.sql("CREATE DATABASE "+row.stage+" WITH TEMPLATE template0 ENCODING 'UTF8' OWNER "+row.db.name+" ALLOW_CONNECTIONS false;");
    row.created=true;
    await db.sql('BEGIN; REVOKE ALL ON DATABASE '+row.stage+' FROM PUBLIC; ALTER DATABASE '+row.stage+' ALLOW_CONNECTIONS true; COMMIT;');
    await databaseTool(pg,env,row,archive,record.database);
    check(await db.sql(db.marker(company,row.code,row.app),row.stage,row.db)==='1');
    check(JSON.stringify(await inspect(db,row,row.stage))===JSON.stringify(record.totals));
    for (const {entry,parts} of record.uploads) {
      let parent=row.pending;
      for (const name of parts.slice(0,-1)) {
        parent=privatePath(parent,name);
        if (!fs.existsSync(parent)) fs.mkdirSync(parent,{mode:0o700});
      }
      const file=privatePath(parent,parts.at(-1));
      await archive.read(entry,fs.createWriteStream(file,{flags:'wx',mode:0o600}));
    }
  }
  return nonce;
}

// Cleanup is restricted to fresh verification databases and staging folders
// generated by this invocation. Never drop the original or the rollback copy.
async function discardCopies(rows,db) {
  for (const row of rows) {
    if (row.created) {
      check(/^tt_verify_\d+_(pms|crm|ems)_[a-f0-9]{24}$/.test(row.stage));
      const owner=await db.sql("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='"+row.stage+"';");
      check(owner===row.db.name);
      await db.sql('DROP DATABASE '+row.stage+';');
    }
    if (row.folderCreated && fs.existsSync(row.pending)) {
      const name=path.basename(row.pending);
      check(/^restore-[0-9a-f]{24}$/.test(name) && privatePath(row.directory,name)===row.pending);
      await files(row.pending,async()=>{});
      fs.rmSync(row.pending,{recursive:true});
    }
  }
}

async function publish(rows,db,root,company,nonce,reference) {
  const receipt=privatePath(root,'switch-'+nonce+'.json');
  const note={companyId:company.id,reference,nonce,state:'switching',
    apps:rows.map(row=>({code:row.code,original:row.db.name,rollback:row.held,stage:row.stage,hadUploads:fs.existsSync(row.uploads)}))};
  fs.writeFileSync(receipt,JSON.stringify(note,null,2),{flag:'wx',mode:0o600});
  for (const row of rows) {
    check(privatePath(row.directory,'uploads')===row.uploads &&
      privatePath(row.directory,'restore-'+nonce)===row.pending && privatePath(row.directory,'prior-'+nonce)===row.prior);
    if (fs.existsSync(row.uploads)) fs.renameSync(row.uploads,row.prior);
    fs.renameSync(row.pending,row.uploads);
  }
  // The operating databases retain stable names, owners and credentials. All
  // database renames commit in a single transaction, with the prior set closed.
  await db.sql("BEGIN; SET LOCAL lock_timeout='5s';\n"+rows.map(row=>
    'ALTER DATABASE '+row.db.name+' RENAME TO '+row.held+';\n'+
    'ALTER DATABASE '+row.held+' ALLOW_CONNECTIONS false;\n'+
    'ALTER DATABASE '+row.stage+' RENAME TO '+row.db.name+';').join('\n')+'\nCOMMIT;');
  for (const row of rows) await db.verify(company,row.code,row.app);
  fs.writeFileSync(receipt,JSON.stringify({...note,state:'verified'},null,2),{mode:0o600});
}

async function maintain(config,id,action,reference) {
  const {pg,directory,portalOrigin,iamBaseUrl}=config;
  check(Number.isSafeInteger(id) && id>0 && ['save','check','restore'].includes(action));
  check(action==='save' ? reference===undefined : typeof reference==='string' && /^[0-9a-f]{24}$/.test(reference));
  check([portalOrigin,iamBaseUrl].every(url=>/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) && path.isAbsolute(directory));
  const root=fs.realpathSync(directory);
  check(!root.startsWith(fs.realpathSync(path.resolve(__dirname,'../..'))+path.sep));
  const lock=privatePath(root,'maintenance-'+id+'.json');
  if (fs.existsSync(lock)) throw new Error(busy);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(SystemRoot|windir|PATH|PATHEXT|TEMP|TMP|COMSPEC|OS|PROCESSOR_ARCHITECTURE)$/i.test(key)));
  const db=createDatabases(pg,config.iamMigrations,env);
  let switching=false;
  fs.writeFileSync(lock,JSON.stringify({pid:process.pid,id,action,reference}),{flag:'wx',mode:0o600});
  try {
    await db.preflight();
    const {company,rows}=localOffice(config,id);
    const idle=async()=>{
      for (const row of rows) {
        await unused(row.port);
        await unused(row.port+1);
        if (await db.sql("SELECT count(*) FROM pg_stat_activity WHERE datname='"+row.db.name+"' AND backend_type='client backend';")!=='0') {
          throw new Error(busy);
        }
      }
    };
    await idle();
    if (action==='save') reference=await saveSnapshot(root,id,company,rows,db,pg,env);
    const input=await checkSnapshot(root,id,company,rows,db,reference);
    const result={action,id,reference,applications:rows.map(row=>row.code),created:input.snapshot.createdAt,
      uploads:input.snapshot.records.reduce((n,row)=>n+row.uploads.length,0),authenticated:true};
    if (action==='save') return result;
    try {
      const nonce=await stageCopy(input,company,rows,db,pg,env);
      result.stagedAndVerified=true;
      if (action==='restore') {
        await idle();
        // Never replace local files with unexpected links or over a changed grant.
        for (const [i,row] of rows.entries()) {
          await files(row.uploads,async()=>{});
          const current=await inspect(db,row,row.db.name);
          if (JSON.stringify(current.access)!==JSON.stringify(input.snapshot.records[i].totals.access)) throw new Error(roleChange);
        }
        const job=load(privatePath(root,'job-'+id+'.json'));
        check(job.status==='ready' && job.company.id===id && job.company.code===company.code);
        switching=true;
        await publish(rows,db,root,company,nonce,reference);
        result.rollbackReceipt='switch-'+nonce+'.json';
        result.restored=true;
        switching=false;
      }
    } finally {
      if (!switching && !result.restored) await discardCopies(rows,db);
    }
    return result;
  } finally {
    // An ambiguous commit after an interruption requires inspection, never
    // automatic cleanup. The Portal keeps just this office unavailable.
    if (!switching) fs.unlinkSync(lock);
  }
}

if (require.main===module) {
  const [file,action,company,reference,confirm,...extra]=process.argv.slice(2);
  Promise.resolve().then(()=>{
    if (!file || !path.isAbsolute(file) || !/^[1-9]\d*$/.test(company) || extra.length ||
        (action==='restore' ? confirm!=='--apply' : confirm!==undefined)) {
      throw new Error('Periksa perintah. Pemulihan memerlukan --apply.');
    }
    return maintain(load(file).localOffice,Number(company),action,reference);
  }).then(result=>console.log(JSON.stringify(result))).catch(error=>{
    console.error([busy,roleChange,'Periksa perintah. Pemulihan memerlukan --apply.'].includes(error.message)
      ? error.message : 'Operasi dihentikan. Periksa kantor, layanan lokal, kunci, dan integritas cadangan.');
    process.exitCode=1;
  });
}
module.exports={maintain};
