'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');

const sqlString = value => "convert_from(decode('" + Buffer.from(value,'utf8').toString('hex') + "','hex'),'UTF8')";
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,55}$/.test(value);
const requireMatch = ok => { if (!ok) throw new Error('Local database ownership check failed'); };

function createDatabases(pg, migrations, environment) {
  requireMatch(Number.isInteger(pg.port) && pg.port>1024 && pg.port<=65535 && identifier(pg.user) &&
    identifier(pg.database) && path.isAbsolute(pg.dataDir) && path.isAbsolute(pg.psql));
  const dir = fs.realpathSync(pg.dataDir);
  const admin = {name:pg.user,password:fs.readFileSync(pg.passwordFile,'utf8').trim()};

  // Use stdin, never command-line credentials. No shell, startup files or inherited PG service.
  function sql(query, db = pg.database, login = admin) {
    requireMatch(identifier(db) && identifier(login.name));
    return new Promise((resolve,reject)=>{
      const child = spawn(pg.psql,['-X','-Aqt','-w','-v','ON_ERROR_STOP=1','-d',db],{
        windowsHide:true,timeout:30000,env:{...environment,PGHOST:'127.0.0.1',PGPORT:String(pg.port),
          PGUSER:login.name,PGPASSWORD:login.password,PGCLIENTENCODING:'UTF8',PGCONNECT_TIMEOUT:'4'}});
      const fail=()=>reject(new Error('Local PostgreSQL operation failed'));
      let out = '';
      child.on('error',fail);
      child.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
      child.stderr.resume(); // PostgreSQL diagnostics may include SQL or generated credentials.
      child.stdin.on('error',fail);
      child.once('close',code=>code===0 ? resolve(out.trim()) : fail());
      child.stdin.end(query+'\n');
    });
  }

  async function preflight() {
    const result=await sql("SELECT current_setting('data_directory') WHERE inet_server_addr()='127.0.0.1' AND inet_server_port()="+pg.port);
    requireMatch(result && fs.realpathSync(result)===dir);
  }
  function marker(company,code,app) {
    requireMatch(Number.isSafeInteger(company.id) && company.id>0 &&
      ['PMS','CRM','EMS'].includes(code) && /^[0-9a-f-]{36}$/.test(app.dataset));
    return "SELECT count(*) FROM tagtog.instance_owner WHERE id=1 AND application='"+code+
      "' AND company_id="+company.id+" AND dataset_id='"+app.dataset+"';";
  }
  async function verify(company,code,app) {
    const {db}=app;
    await preflight();
    requireMatch(await sql(marker(company,code,app),db.name,db)==='1');
  }

  async function create(company,code,app) {
    const {db}=app, name=db.name;
    requireMatch(/^tt_(pms|crm|ems)_\d+_[a-f0-9]{16}$/.test(name) &&
      name.startsWith('tt_'+code.toLowerCase()+'_'+company.id+'_') && /^[0-9a-f]{64}$/.test(db.password));
    const owned=marker(company,code,app);
    await preflight();
    const owner=await sql("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='"+name+"';");
    requireMatch(!owner || owner===name);
    const flags=await sql("SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname='"+name+"';");
    if (!flags && !owner) {
      await sql("CREATE ROLE "+name+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '"+db.password+"';");
    } else requireMatch(flags==='t');
    // Create with connections disabled. PostgreSQL grants CONNECT to PUBLIC by
    // default. Reopen only after revoking it, even if setup stopped in between.
    if (!owner) await sql("CREATE DATABASE "+name+" WITH TEMPLATE template0 ENCODING 'UTF8' OWNER "+name+" ALLOW_CONNECTIONS false;");
    const open=await sql("SELECT datallowconn FROM pg_database WHERE datname='"+name+"' AND pg_get_userbyid(datdba)='"+name+"';");
    requireMatch(open==='t'||open==='f');
    if (open==='f') await sql("BEGIN; REVOKE ALL ON DATABASE "+name+" FROM PUBLIC; ALTER DATABASE "+name+" ALLOW_CONNECTIONS true; COMMIT;");
    // Verify possession of the original secret before touching an existing database.
    const state=await sql("SELECT CASE WHEN to_regclass('tagtog.instance_owner') IS NOT NULL THEN 'marked' "+
      "WHEN NOT EXISTS(SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace) THEN 'empty' END "+
      "WHERE current_user=current_database();",name,db);
    if (state==='marked') return verify(company,code,app);
    requireMatch(state==='empty');
    let bootstrap = '';
    if (code==='EMS') {
      const files=fs.readdirSync(migrations).filter(f=>/^V\d+__\w+\.sql$/.test(f)).sort((a,b)=>parseInt(a.slice(1))-parseInt(b.slice(1)));
      // This snapshot initializes only EMS's own identity/role tables, never IAM user data.
      requireMatch(files.length===16 && files.every((f,index)=>parseInt(f.slice(1))===index+1));
      bootstrap='CREATE SCHEMA iam;\n'+files.map(f=>fs.readFileSync(path.join(migrations,f),'utf8')).join('\n')+
        '\nINSERT INTO iam.companies(id,code,name,status) VALUES('+company.id+','+sqlString(company.code)+','+sqlString(company.name)+",'ACTIVE');"+
        // Explicit IDs from Portal don't advance BIGSERIAL on a fresh EMS database.
        "\nSELECT setval(pg_get_serial_sequence('iam.companies','id'), (SELECT max(id) FROM iam.companies));";
    }
    await sql('BEGIN;\n'+
      'CREATE SCHEMA tagtog;\nCREATE TABLE tagtog.instance_owner(id smallint PRIMARY KEY CHECK(id=1),'+
      'application text NOT NULL,company_id bigint NOT NULL,dataset_id uuid NOT NULL UNIQUE);\n'+
      "INSERT INTO tagtog.instance_owner VALUES(1,'"+code+"',"+company.id+",'"+app.dataset+"');\n"+
      bootstrap+'\nCOMMIT;',name,db);
    await verify(company,code,app);
  }
  async function emsRoles(company,app) {
    await verify(company,'EMS',app);
    const {db}=app;
    const n=await sql("SELECT count(*) FROM iam.roles WHERE code IN ('WORKSPACE_READER','OFFICE_EVENT_EDITOR','OFFICE_EVENT_MANAGER');",db.name,db);
    if (n==='3') return;
    requireMatch(n==='0');
    await sql(fs.readFileSync(path.join(__dirname,'ems-roles.sql'),'utf8'),db.name,db);
  }
  async function checkEmptyCrm(app) {
    requireMatch(await sql('SELECT count(*) FROM public.app_users;',app.db.name,app.db)==='0');
  }
  return {preflight,create,verify,emsRoles,checkEmptyCrm,sql,marker};
}

module.exports={createDatabases};
