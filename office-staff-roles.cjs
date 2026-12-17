'use strict';

const {createHash} = require('node:crypto');
const {createStaffRoles, validRoleOptions} = require('./staff-roles.cjs');

// Keep the legacy contract when the coordinated application release is disabled.
const basicRoles = {
  PMS: ['USER', 'MANAGER'],
  CRM: ['MANAGER', 'USER'],
  EMS: ['WORKSPACE_READER', 'OFFICE_EVENT_READER', 'OFFICE_EVENT_EDITOR'],
};
const officeRoles = {
  PMS: [...basicRoles.PMS, 'ADMIN'],
  CRM: [...basicRoles.CRM, 'ADMIN'],
  EMS: [], // Loaded from the office catalog only when the form opens.
};
const same = (a,b) => Array.isArray(a) && Array.isArray(b) &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const samePolicy = (a,b) => a?.mode === b?.mode && same(a?.applications,b?.applications);
const revision = (companyId,id,apps,access) => createHash('sha256')
  .update(JSON.stringify([companyId,id,[...apps].sort(),access.mode,[...access.applications].sort()])).digest('hex');

function createOfficeStaffRoles({backends,authorize,ensureReady,request,makeError,readDirectory,officeAppAdmins=false}) {
  const roles = officeAppAdmins ? officeRoles : basicRoles;
  // EMS can also return roles created by this office. service.prepare always re-reads
  // the target's native catalog and its revision before making any access change.
  const fromCatalog = (app, role) => officeAppAdmins && app === 'EMS' &&
    typeof role === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(role);
  const service = createStaffRoles({
    backends, authorize, ensureReady, request, makeError,
    rolePath: id => '/api/tagtog/office/staff/' + id + '/role',
    async provision(session,companyId,id,code,initialRole) {
      const entry = [...backends].find(([app]) => app.companyId === companyId && app.id === code.toLowerCase());
      const result = await request(entry[1].baseUrl, '/api/tagtog/office/staff/' + id + '/provision',
        {method:'POST',token:session.accessToken,body:{initialRole},timeoutMs:15000});
      const state = result?.subject !== String(id) ? 'pending'
        : result.state === 'review' ? 'review'
        : result.active === false || result.approved === false ? 'inactive' : 'ready';
      // createStaffRoles re-reads the exact subject and role from the application after provision.
      return {profiles:[{application:code,state}]};
    },
  });

  function options(session,companyId) {
    if (!authorize(session)) return {};
    const apps = [...backends.keys()].filter(app => app.companyId === companyId).map(app => app.id.toUpperCase());
    return Object.fromEntries(Object.entries(roles).filter(([code]) => apps.includes(code)));
  }
  async function emsOptions(session,companyId) {
    if (!officeAppAdmins || !authorize(session) || session.user.company?.id !== companyId) {
      throw makeError(403,'Pengaturan peran EMS tidak tersedia.');
    }
    const entry = [...backends].find(([app]) => app.companyId === companyId && app.id === 'ems');
    if (!entry) throw makeError(403,'EMS tidak tersedia untuk kantor ini.');
    await ensureReady(companyId,'ems',true);
    const data = await request(entry[1].baseUrl,'/api/tagtog/office/staff/role-options',
      {method:'GET',token:session.accessToken,timeoutMs:7000});
    if (data?.companyId !== companyId || !validRoleOptions(data.options,'EMS') ||
        data.options.some(item => !fromCatalog('EMS',item.code))) {
      throw makeError(502,'Peran EMS belum bisa dimuat. Coba lagi.');
    }
    return data.options.map(({code,label,eventsView,fullOfficeAccess})=>({code,label,
      ...(typeof eventsView==='boolean' ? {eventsView} : {}),
      ...(code==='SUPER_ADMIN' && fullOfficeAccess===true ? {fullOfficeAccess:true} : {})}));
  }
  function selectedApps(directory,policy) {
    const selected = policy.mode === 'FOLLOW_PACKAGE' ? directory.applications : policy.applications;
    if (selected.some(code => !directory.applications.includes(code))) {
      throw makeError(400,'Pilih aplikasi dari paket aktif kantor ini.');
    }
    return selected;
  }
  function checkChanges(session,companyId,selected,values,initial) {
    const allowed = options(session,companyId);
    if (!authorize(session) || !Object.keys(allowed).length) throw makeError(403,'Pengaturan peran tidak tersedia.');
    if (!values || typeof values !== 'object' || Array.isArray(values) ||
        Object.entries(values).some(([code,entry]) => !selected.includes(code) ||
          !(allowed[code]?.includes(initial ? entry : entry?.role) || allowed[code] && fromCatalog(code,initial ? entry : entry?.role)))) {
      throw makeError(400,'Pilih peran staf yang tersedia untuk aplikasi yang dicentang.');
    }
  }
  async function scope(session,companyId,id) {
    if (!authorize(session) || id === session.user.id || !Number.isSafeInteger(id) || id < 1) {
      throw makeError(403,'Pilih staf aktif di kantor Anda.');
    }
    const directory = await readDirectory(session,companyId);
    const members = directory.users.filter(user => user.id === id);
    const member = members[0];
    if (members.length !== 1 || member.status !== 'ACTIVE' || member.officeAdmin !== false || member.manageable === false ||
        member.platformAdmin === true || member.actorType === 'SERVICE' ||
        (member.companyId != null && member.companyId !== companyId) ||
        (member.company?.id != null && member.company.id !== companyId)) {
      throw makeError(403,'Pilih staf aktif di kantor Anda.');
    }
    const access = member.packageAccess;
    if (!['RESTRICTED','FOLLOW_PACKAGE'].includes(access?.mode) || !Array.isArray(access.applications)) {
      throw makeError(409,'Muat ulang daftar staf untuk memeriksa akses aplikasi.');
    }
    return {directory,member,revision:revision(companyId,id,directory.applications,access)};
  }
  async function read(session,companyId,id) {
    const {directory,member,revision} = await scope(session,companyId,id);
    const {profiles} = await service.list(session,companyId,id,directory.applications);
    for (const profile of profiles) {
      profile.options = profile.options.filter(option => roles[profile.application].includes(option.code) ||
        fromCatalog(profile.application, option.code));
    }
    return {applications:directory.applications,packageAccess:member.packageAccess,revision,profiles};
  }
  async function prepare(session,companyId,id,policy,changes,expectedRevision) {
    const current = await scope(session,companyId,id);
    if (expectedRevision !== current.revision) {
      throw makeError(409,'Akses staf atau paket kantor sudah berubah. Buka kembali Kelola staf.');
    }
    const selected = selectedApps(current.directory,policy);
    checkChanges(session,companyId,selected,changes,false);
    const save = await service.prepare(session,companyId,id,changes,selected);
    return {unchanged:samePolicy(current.member.packageAccess,policy), member:current.member, save};
  }
  async function checkInitial(session,companyId,directory,policy,values) {
    const selected = selectedApps(directory,policy);
    checkChanges(session,companyId,selected,values,true);
    if (officeAppAdmins && selected.some(code => !Object.hasOwn(values,code))) {
      throw makeError(400,'Pilih peran untuk setiap aplikasi yang dicentang.');
    }
    if (officeAppAdmins && selected.includes('EMS') &&
        !(await emsOptions(session,companyId)).some(option => option.code === values.EMS)) {
      throw makeError(409,'Pilihan peran EMS sudah berubah. Buka kembali Tambah staf.');
    }
  }
  async function setupNew(session,companyId,id,initialRoles) {
    // IAM has already created the staff member. Never repeat creation after a partial app failure.
    const profiles = await Promise.all(Object.entries(initialRoles).map(async ([application,role]) => {
      try {
        const save = await service.prepare(session,companyId,id,{[application]:{role,version:null}},[application]);
        return (await save()).profiles[0];
      } catch (error) {
        return {application,state:error.status === 409 ? 'conflict' : 'pending'};
      }
    }));
    return {profiles};
  }
  return {read,prepare,options,checkInitial,setupNew,samePolicy,emsOptions,officeAppAdmins};
}
module.exports = {createOfficeStaffRoles};
