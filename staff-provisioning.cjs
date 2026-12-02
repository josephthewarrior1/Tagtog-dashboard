'use strict';

const codes = ['PMS', 'CRM', 'EMS'];
const validId = id => Number.isSafeInteger(id) && id > 0;
const transient = error => [502, 503, 504].includes(error?.status);

function createStaffProvisioning({catalog, iam, ensureReady, provision, makeError,
  readEntitlement = (session, companyId, userId) => iam(session, '/api/users/' + userId + '/staff-entitlements?companyId=' + companyId),
}) {
  async function run(session, companyId, userId, confirmation = {}, onlyApplication) {
    const keys = Object.keys(confirmation);
    const confirming = keys.length > 0;
    if (!validId(companyId) || !validId(userId) || (onlyApplication !== undefined &&
        (confirming || !codes.includes(onlyApplication))) || (confirming && (keys.length !== 2 ||
        !codes.includes(confirmation.application) || !validId(confirmation.existingUserId)))) {
      throw makeError(400, 'Pilih akun aplikasi yang valid.');
    }
    const entitlement = await readEntitlement(session, companyId, userId);
    if (entitlement?.subject !== String(userId) || entitlement.companyId !== companyId ||
        !Array.isArray(entitlement.applications) || !entitlement.applications.every(code => codes.includes(code)) ||
        new Set(entitlement.applications).size !== entitlement.applications.length) {
      throw makeError(502, 'IAM belum mengonfirmasi hak aplikasi akun ini.');
    }
    if (confirming && !entitlement.applications.includes(confirmation.application)) {
      throw makeError(403, 'Aplikasi ini tidak tersedia untuk akun tersebut.');
    }
    const selected = confirming ? [confirmation.application]
      : entitlement.applications.filter(code => !onlyApplication || code === onlyApplication);
    const profiles = await Promise.all(selected.map(async application => {
      const app = application.toLowerCase();
      const instance = catalog.find(row => row.companyId === companyId && row.id === app);
      if (!instance || instance.launchOnly) return {application, state:'unavailable'};
      const body = confirming ? {existingUserId:confirmation.existingUserId} : {};
      try {
        await ensureReady(companyId, app, true);
        let result;
        try {
          result = await provision(session, instance, userId, body);
        } catch (error) {
          if (!transient(error)) throw error;
          result = await provision(session, instance, userId, body);
        }
        if (String(result?.subject) !== String(userId)) throw makeError(502, 'Identitas aplikasi tidak sesuai.');
        if (result.state === 'review' && validId(result.candidateId)) {
          return {application, state:'review', candidateId:result.candidateId};
        }
        const nativeId = result[app + 'UserId'];
        if (!validId(nativeId) || typeof result.active !== 'boolean' ||
            (app === 'pms' && typeof result.approved !== 'boolean') ||
            (confirming && nativeId !== confirmation.existingUserId)) {
          throw makeError(502, 'Tautan aplikasi belum dikonfirmasi.');
        }
        return {application, state: result.active && result.approved !== false ? 'ready' : 'inactive', nativeId};
      } catch (error) {
        return {application, state: [403,409].includes(error.status) ? 'conflict' : 'pending'};
      }
    }));
    return {profiles};
  }
  return {run};
}
module.exports = {createStaffProvisioning};
