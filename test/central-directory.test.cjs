'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createCentralPermissions } = require('../central-permissions.cjs');
const { createAccountApplicationAccess } = require('../account-application-access.cjs');

const operator = { user: { id: 100 } };
const company = { id: 7, name: 'Demo Company', status: 'ACTIVE' };
const makeError = (status, message) => Object.assign(new Error(message), { status });
const role = (id, code) => ({ id, code, status: 'ACTIVE' });
const member = (id, extras = {}) => ({
  id, fullName: 'Staf ' + String(id).padStart(2,'0'), email: 'staf' + id + '@example.test',
  company, status: 'ACTIVE', ...extras,
});

test('company roster resolves plan and shared account grants without per-user IAM lookups', async () => {
  const users = [
    member(1,{roles:[{code:'TAGTOG_APP_CRM'}]}),
    member(2,{roles:[{code:'UMUM'}],status:'INACTIVE'}),
    member(3,{roles:[{code:'UMUM'}],packageAccess:{mode:'RESTRICTED',applications:['PMS']}}),
    member(4,{roles:[],packageAccess:{mode:'FOLLOW_PACKAGE',applications:[]}}),
    member(5,{roles:[{code:'SUPER_ADMIN'},{code:'UMUM'}]}),
    member(6,{roles:[{code:'UMUM'}],company:{id:8}}),
  ];
  const grant = (code) => [{ code, status:'ENABLED',hasAccess:true }];
  const requests = [];
  const directory = createAccountApplicationAccess({
    applicationCatalog:[{id:'crm',companyId:7}], makeError,
    async iam(_session, resource) {
      requests.push(resource);
      if (resource === '/api/users') return users;
      if (resource === '/api/companies/7') return company;
      if (resource === '/api/companies/7/package') return {active:true,applications:['CRM']};
      if (resource === '/api/roles') return [role(11,'TAGTOG_APP_CRM'),role(12,'UMUM'),role(13,'SUPER_ADMIN')];
      if (resource === '/api/roles/11/systems' || resource === '/api/roles/12/systems') return grant('CRM');
      throw Error('unexpected route ' + resource);
    },
  });
  const result = await directory.managementDirectory(operator,7,'crm');
  assert.deepEqual(result.members.map(x=>[x.id,x.status]),[[1,'ACTIVE'],[2,'INACTIVE'],[4,'ACTIVE']]);
  assert.ok(result.members.every(x=>x.workspace && x.company.id===7));
  assert.equal(requests.length,6);
  assert.equal(new Set(requests).size,6);
  await assert.rejects(directory.managementDirectory(operator,8,'crm'),{status:404});
});

function field(key, type, options) {
  return { key, type, label:key, ...(options?{options:options.map(value=>({value,label:value}))}:{}) };
}
function document(fields, values, extra = {}) { return { version:'fixture',fields,values,...extra }; }

test('native roster paginates, searches username and filters role across the company inventory', async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(),'tagtog-roster-test-'));
  const nativeSecret = 'b'.repeat(64);
  const apps = ['crm','pms','ems'];
  const settings = apps.map((app,index)=>({
    companyId:7,app,origin:'http://127.0.0.1:'+(19861+index),
    keyFile:path.join(temporary,app+'.key'),manageAccounts:true,
  }));
  t.after(()=>fs.rm(temporary,{recursive:true,force:true}));
  await Promise.all(settings.map(row=>fs.writeFile(row.keyFile,nativeSecret,{mode:0o600})));
  const staff = Array.from({length:9},(_,index)=>member(index+1,{
    workspace:index!==6,scannerEligible:index===6,...(index===1?{status:'INACTIVE'}:{}),
  }));
  const calls = [];
  let simultaneous = 0;
  let peak = 0;
  const crmAccount = id => document([field('username','text'),field('enabled','toggle')],
    {username:id===9?'nama-panggilan':'user'+id,enabled:true},{linked:true});
  const directory = createCentralPermissions({
    settings,catalog:settings.map(row=>({companyId:7,id:row.app})),
    getAccess:()=>assert.fail('Do not resolve IAM by subject while listing'), makeError,
    getRoster:async(_session,_company,app)=>({
      members:app==='crm'?staff:[staff[app==='ems'?6:0]],unavailableReason:null,
    }),
    async fetch(address, request) {
      const url = new URL(address);
      const { app } = settings.find(row=>row.origin===url.origin);
      const [, target, resource] = /\/users\/(\d+)\/(account|permissions)$/.exec(url.pathname);
      const id = Number(target);
      const headers = new Headers(request.headers);
      assert.equal(headers.get('authorization'),'Bearer '+nativeSecret);
      assert.equal(headers.get('x-tagtog-actor'),'100');
      assert.equal(headers.get('x-tagtog-company'),'7');
      if (resource==='account') assert.equal(headers.get('x-tagtog-target-email'),Buffer.from('staf'+id+'@example.test').toString('base64url'));
      if (app==='ems') assert.equal(headers.get('x-tagtog-access-mode'),'scanner-only');
      calls.push([app,id,resource]);
      peak = Math.max(peak,++simultaneous);
      await delay(1);
      simultaneous--;
      if (app==='crm') {
        if (id===8) return Response.json({privateContent:'must-not-escape'}, {status:502});
        if (resource==='account') return Response.json(id===3?document([],{}, {linked:false}):crmAccount(id));
        const userRole = id===1?'ADMIN':id===9?'MANAGER':'USER';
        return Response.json(document([field('roles','multi',['ADMIN','MANAGER','USER']),field('allowedEventIds','multi',['21','22'])],
          {roles:[userRole],allowedEventIds:id===1?['21']:['21','22']}));
      }
      if (app==='pms' && resource==='account') return Response.json(document(
        [field('employmentType','select',['INTERNAL']),field('approved','toggle'),field('enabled','toggle')],
        {employmentType:'INTERNAL',approved:false,enabled:true},{linked:true}));
      if (app==='pms') return Response.json(document([{...field('systemRoles','multi',['ADMIN']),readOnly:true},
        field('projectRole_4','select',['4'])],{systemRoles:['ADMIN'],projectRole_4:'4'}));
      if (resource==='account') return Response.json(document([field('kind','select',['scanner'])],{kind:'scanner'},{linked:true}));
      return Response.json(document([field('checkpointIds','multi',['11','16']),field('enabled','toggle')],
        {checkpointIds:['11','16'],enabled:false}));
    },
  });
  const browse = (app,query='')=>directory.roster(operator,7,app,new URLSearchParams(query));
  const first = await browse('crm','limit=2');
  assert.equal(first.total,8);
  assert.deepEqual(calls.map(row=>row[1]).sort(),[1,1,2,2]);
  assert.deepEqual(first.items[0].events,{all:true,count:1});
  assert.equal(first.items[0].enabledResource,'account');
  assert.equal(first.items[1].accountEditable,false);
  assert.equal(first.items[1].status,'INACTIVE');
  assert.equal((await browse('crm','role=PIC&limit=2')).items[0].roles[0].label,'PIC');
  assert.equal((await browse('crm','q=nama-panggilan')).items[0].id,9);
  assert.deepEqual((await browse('crm','status=unlinked')).items.map(x=>x.id),[3]);
  const withMissing = await browse('crm','limit=12');
  const missing = withMissing.items.find(x=>x.id===8);
  assert.equal(withMissing.unavailableCount,1);
  assert.equal(missing.linked,null);
  assert.equal(missing.available,false);
  assert.doesNotMatch(JSON.stringify(missing),/must-not-escape/);
  const pms = (await browse('pms','status=unapproved')).items[0];
  assert.equal(pms.employment.code,'INTERNAL');
  assert.equal(pms.roleEditable,false);
  assert.equal(pms.canToggleApproved,true);
  assert.deepEqual(pms.projects,{count:1});
  const scanner = (await browse('ems','role=scanner&status=inactive')).items[0];
  assert.deepEqual(scanner.roles,[{code:'SCANNER',label:'Scanner'}]);
  assert.deepEqual(scanner.checkpoints,{count:2});
  assert.equal(scanner.scope.code,'scanner');
  assert.equal(scanner.enabledResource,'permissions');
  assert.ok(peak<=6);
  await assert.rejects(browse('crm','role=ADMIN&role=USER'),{status:400});
  await assert.rejects(browse('crm','limit=99'),{status:400});
  await assert.rejects(browse('crm','subject=8'),{status:400});
});
