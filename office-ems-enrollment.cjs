'use strict';

const crypto = require('node:crypto');
const {normalizeEmail, validLookupEmail} = require('./iam-routing.cjs');

function readEnrollment(input, fail) {
  const email = normalizeEmail(input?.email);
  const fullName = typeof input?.fullName === 'string' ? input.fullName.trim() : '';
  const password = input?.password;
  const roleIds = input?.roleIds;
  if (Object.keys(input || {}).sort().join(',') !== 'email,fullName,password,roleIds' ||
      !validLookupEmail(email) || !fullName || fullName.length > 160 || /[\u0000-\u001f\u007f]/.test(fullName) ||
      typeof password !== 'string' || password.trim().length === 0 || password.length < 8 || Buffer.byteLength(password) > 72 ||
      !Array.isArray(roleIds) || roleIds.length > 64 ||
      roleIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(roleIds).size !== roleIds.length) {
    throw fail(400, 'Periksa nama, email, password awal, dan role EMS.');
  }
  return {email, fullName, password, roleIds};
}

async function enrollOfficeEmsUser({input, app, actorId, directory, ensureLoginRoute, createStaff, native, fail}) {
  const [office, roles, users] = await Promise.all([directory(), native('/roles'), native('/users')]);
  if (office?.company?.id !== app.companyId || !office.applications?.includes('EMS') ||
      !Array.isArray(office.users) || !Array.isArray(roles) || !Array.isArray(users)) {
    throw fail(403, 'Akun kantor ini belum memiliki akses EMS.');
  }
  const selected = roles.filter(role => input.roleIds.includes(role.id) && role.assignable === true);
  if (selected.length !== input.roleIds.length || selected.some(role => role.code === 'SCANNER') && selected.length !== 1) {
    throw fail(400, 'Pilih role EMS yang tersedia. Scanner Operator menggunakan satu role.');
  }
  const matching = list => list.filter(user => normalizeEmail(user.email) === input.email);
  const central = matching(office.users);
  const profiles = matching(users);
  if (central.length > 1 || profiles.length > 1 || !central.length && profiles.length) {
    throw fail(409, 'Periksa tautan akun lama sebelum membuat pengguna EMS.');
  }
  let member = central[0];
  if (!member) {
    await ensureLoginRoute(input.email);
    member = await createStaff({email:input.email, fullName:input.fullName, password:input.password});
  }
  if (!Number.isSafeInteger(member?.id) || member.id < 1 || member.id === actorId ||
      normalizeEmail(member.email) !== input.email || member.status !== 'ACTIVE' ||
      member.officeAdmin === true || member.manageable === false || !member.fullName ||
      !(member.packageAccess?.mode === 'FOLLOW_PACKAGE' ||
        member.packageAccess?.mode === 'RESTRICTED' && member.packageAccess.applications?.includes('EMS'))) {
    throw fail(403, 'Staf ini belum dapat dikelola di EMS kantor.');
  }
  const proof = {client:app.clientId, company:app.companyId, actor:actorId, subject:member.id, email:input.email,
    fullName:member.fullName, roleIds:input.roleIds, existingAccount:central.length === 1, issuedAt:Math.floor(Date.now()/1000)};
  const statement = Buffer.from(JSON.stringify(proof)).toString('base64url');
  const signature = crypto.createHmac('sha256', app.clientSecret)
    .update('tagtog-office-ems-enrollment-v1\0' + statement).digest('base64url');
  try {
    const result = await native('/users', {method:'POST', body:{statement, signature}});
    if (!Number.isSafeInteger(result?.id) || result.id <= 0 || String(result.tagtogUserId) !== String(member.id) ||
        normalizeEmail(result.email) !== input.email || result.status !== 'ACTIVE' ||
        !Array.isArray(result.roles) || result.roles.length !== input.roleIds.length ||
        !result.roles.every(role => input.roleIds.includes(role.id))) {
      throw fail(502, 'EMS belum mengonfirmasi role pengguna.');
    }
    return result;
  } catch (err) {
    if (err.status === 409) throw fail(409, 'Akun sudah ada. Periksa tautan dan ubah role melalui Users.');
    if (err.status >= 500) throw fail(err.status, 'Akun TAGTOG tersedia. Coba lagi untuk menyelesaikan pengaturan EMS.');
    throw err;
  }
}

module.exports = {readEnrollment, enrollOfficeEmsUser};
