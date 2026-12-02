'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {readEnrollment, enrollOfficeEmsUser} = require('../office-ems-enrollment.cjs');

const fail = (status, message) => Object.assign(new Error(message), {status});
const body = {email:' Local@EXAMPLE.test ',fullName:'Local Example',password:'fixture-password',roleIds:[2]};
function localFixture() {
  const app = {companyId:41, clientId:'local-ems', clientSecret:crypto.randomBytes(32).toString('hex')};
  const member = {id:17,email:'local@example.test',fullName:'Local Example',status:'ACTIVE',officeAdmin:false,
    packageAccess:{mode:'FOLLOW_PACKAGE',applications:[]}};
  const state = {directory:{company:{id:41},applications:['EMS'],users:[]}, nativeUsers:[], assignments:[], centralCreates:0};
  const native = async (path, options) => {
    if (path === '/roles') return [{id:2,code:'ADMIN',assignable:true},{id:3,code:'SCANNER',assignable:true},{id:4,code:'SUPER_ADMIN',assignable:false}];
    if (!options) return state.nativeUsers;
    assert.equal(path,'/users');
    const {statement,signature}=options.body;
    assert.equal(signature,crypto.createHmac('sha256',app.clientSecret).update('tagtog-office-ems-enrollment-v1\0'+statement).digest('base64url'));
    const proof=JSON.parse(Buffer.from(statement,'base64url'));
    assert.equal(Object.hasOwn(proof,'password'),false);
    assert.equal(proof.actor,1); assert.equal(proof.subject,member.id); assert.equal(proof.company,app.companyId);
    state.assignments.push(proof);
    return {id:11,email:member.email,status:'ACTIVE',tagtogUserId:String(member.id),roles:proof.roleIds.map(id=>({id}))};
  };
  const run = async (input=body) => enrollOfficeEmsUser({app,input:readEnrollment(input,fail),actorId:1,fail,native,
    directory:async()=>state.directory, ensureLoginRoute:async()=>{},
    createStaff:async input=>{
      state.centralCreates++;
      assert.equal(input.password,body.password);
      state.directory.users.push(member); return member;
    }});
  return {state,member,run};
}

test('new EMS account uses central login, and an existing central member keeps its credentials on retry',async()=>{
  const {state,run}=localFixture();
  assert.equal((await run()).roles[0].id,2);
  assert.equal(state.assignments[0].existingAccount,false);
  await run({...body,password:'different-dummy-password'});
  assert.equal(state.assignments[1].existingAccount,true);
  assert.equal(state.centralCreates,1);
});

test('wrong company, disabled application, ambiguous native match and privileged roles reject before creating a login',async()=>{
  for(const modify of [
    f=>{f.state.directory.company.id=42}, f=>{f.state.directory.applications=[]},
    f=>{f.state.nativeUsers=[{email:f.member.email}]},
    f=>{f.state.directory.users=[{...f.member,officeAdmin:true}]},
    f=>{f.state.directory.users=[{...f.member,packageAccess:{mode:'RESTRICTED',applications:['CRM']}}]},
    f=>{f.state.directory.users=[f.member,{...f.member,id:18}]},
  ]) {
    const f=localFixture(); modify(f); await assert.rejects(f.run()); assert.equal(f.state.centralCreates,0);
    assert.deepEqual(f.state.assignments,[]);
  }
  const f=localFixture();
  for(const roleIds of [[4],[2,3],[2,2]]) await assert.rejects(f.run({...body,roleIds}));
  assert.equal(f.state.centralCreates,0);
});

test('a native account can be created without roles and assigned later',async()=>{
  const {run}=localFixture();
  assert.deepEqual((await run({...body,roleIds:[]})).roles,[]);
});
