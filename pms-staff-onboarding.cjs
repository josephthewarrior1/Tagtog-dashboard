'use strict';

const { normalizeEmail } = require('./iam-routing.cjs');

const validId = value => Number.isSafeInteger(value) && value > 0;
const needsLink = 'PMS_EXISTING_PROFILE_NEEDS_LINK';
const setupPending = 'PMS_STAFF_SETUP_PENDING';

function createPmsStaffOnboarding({ companyId, iam, accountAppAccess, ensureReady, provision, makeError }) {
  const fail = (status, message, code) => { throw makeError(status, message, code); };

  async function complete(session, userId, justCreated) {
    try {
      const { pmsUserId } = await accountAppAccess.preparePmsStaff(session, userId, companyId, async account => {
        await ensureReady();
        const profile = await provision(session, account.id);
        if (String(profile?.subject) !== String(account.id) || !validId(profile?.pmsUserId)) {
          fail(502, 'PMS mengembalikan tautan akun yang tidak valid.');
        }
        if (profile.active !== true || profile.approved !== true) {
          fail(409, 'Aktifkan dan setujui profil yang tertaut di pengaturan pengguna PMS.');
        }
        return profile;
      });
      return { userId, pmsUserId };
    } catch (error) {
      if (error.code === needsLink) {
        fail(409, 'Profil dengan email ini sudah ada di PMS. Tautkan akun secara manual di Account links, lalu pilih Siapkan akses PMS di daftar akun.', needsLink);
      }
      if (justCreated) {
        fail(error.status ?? 502, `Akun TAGTOG sudah dibuat. ${error.message} Pilih Siapkan akses PMS di daftar akun untuk melanjutkan.`, setupPending);
      }
      throw error;
    }
  }

  async function create(session, body) {
    if (Object.keys(body).length !== 4 || !['email', 'password', 'fullName', 'companyId'].every(key => Object.hasOwn(body, key))) {
      fail(400, 'Lengkapi nama, email, password, dan company staf.');
    }
    const email = normalizeEmail(body.email);
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const password = body.password;
    if (!fullName || fullName.length > 160 || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)
        || typeof password !== 'string' || !password.trim() || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      fail(400, 'Isi nama dan email yang valid. Password harus minimal 8 karakter dan maksimal 72 byte.');
    }
    if (body.companyId !== companyId) fail(403, 'Pilih company yang sudah terhubung ke PMS.');

    const [company, plan] = await Promise.all([
      iam(session, '/api/companies/' + companyId),
      iam(session, '/api/companies/' + companyId + '/package'),
    ]);
    if (company?.id !== companyId || company.status !== 'ACTIVE'
        || plan?.active !== true || !Array.isArray(plan.applications) || !plan.applications.includes('PMS')) {
      fail(409, 'Akun staf PMS membutuhkan company dan paket PMS yang aktif.');
    }
    let account;
    try {
      account = await iam(session, '/api/users', { method: 'POST', body: { email, fullName, password, companyId, roleIds: [] } });
    } catch (error) {
      if (error.status === 409) {
        fail(409, 'Email ini sudah terdaftar di TAGTOG. Periksa pemiliknya di daftar akun dan pilih Siapkan akses PMS bila akunnya benar.', 'PMS_IAM_ACCOUNT_EXISTS');
      }
      throw error;
    }
    if (!validId(account?.id) || normalizeEmail(account.email) !== email || account.company?.id !== companyId
        || !Array.isArray(account.roles) || account.roles.length !== 0) {
      fail(502, 'IAM mengembalikan identitas staf yang tidak valid. Periksa akun di daftar pengguna.');
    }
    return complete(session, account.id, true);
  }

  async function resume(session, userId, body) {
    if (!validId(userId) || Object.keys(body).length !== 0) fail(400, 'Pilih satu akun TAGTOG yang valid.');
    return complete(session, userId, false);
  }

  return { create, resume };
}

module.exports = { createPmsStaffOnboarding, needsLink };
