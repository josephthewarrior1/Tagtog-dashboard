'use strict';

const codes = ['PMS', 'CRM', 'EMS'];
const validId = id => Number.isSafeInteger(id) && id > 0;
const transient = error => [502, 503, 504].includes(error?.status);
const validInitialRole = (application, role) => codes.includes(application) &&
  (role === 'USER' || (application === 'EMS'
    ? ['WORKSPACE_READER', 'OFFICE_EVENT_READER', 'OFFICE_EVENT_EDITOR'].includes(role)
    : ['ADMIN', 'MANAGER'].includes(role)));
const crmRoleMatches = (roles, requested) => ['ADMIN', 'MANAGER', 'USER'].find(role => roles.includes(role)) === requested;

function createStaffProvisioning({catalog, iam, ensureReady, provision, makeError, supportsInitialRole = () => false,
  available = instance => !instance.launchOnly,
  readEntitlement = (session, companyId, userId) => iam(session, '/api/users/' + userId + '/staff-entitlements?companyId=' + companyId),
}) {
  async function run(session, companyId, userId, confirmation = {}, onlyApplication, selections = {}, verifiedEmsRole = false) {
    const keys = Object.keys(confirmation);
    const confirming = keys.length > 0;
    if (!validId(companyId) || !validId(userId) || (onlyApplication !== undefined &&
        (confirming || !codes.includes(onlyApplication))) || (confirming && (keys.length !== 2 ||
        !codes.includes(confirmation.application) || !validId(confirmation.existingUserId))) ||
        !selections || typeof selections !== 'object' || Array.isArray(selections) ||
        (confirming && Object.keys(selections).length > 0) ||
        Object.entries(selections).some(([code, role]) => (!validInitialRole(code, role) &&
          !(verifiedEmsRole && onlyApplication === 'EMS' && code === 'EMS')) ||
          (onlyApplication !== undefined && code !== onlyApplication))) {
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
    if (Object.keys(selections).some(code => !entitlement.applications.includes(code))) {
      throw makeError(403, 'Pilih peran untuk aplikasi yang diizinkan.');
    }
    const selected = confirming ? [confirmation.application] : entitlement.applications.filter(code =>
      onlyApplication ? code === onlyApplication : !Object.keys(selections).length || Object.hasOwn(selections,code));
    const profiles = await Promise.all(selected.map(async application => {
      const app = application.toLowerCase();
      const instance = catalog.find(row => row.companyId === companyId && row.id === app);
      if (!instance || !available(instance)) return {application, state:'unavailable'};
      const initialRole = selections[application];
      const initialRoleSupported = supportsInitialRole(session, instance, initialRole);
      if (initialRole && initialRole !== 'USER' && !initialRoleSupported) return {application, state:'role_pending'};
      const body = confirming ? {existingUserId:confirmation.existingUserId}
        : initialRole && initialRoleSupported && !(application === 'EMS' && initialRole === 'USER') ? {initialRole} : {};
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
        const roles = Array.isArray(result.roles) && result.roles.every(role => typeof role === 'string') ? result.roles : [];
        const active = result.active && result.approved !== false;
        const roleApplied = application === 'CRM' && initialRole && (initialRoleSupported || roles.length)
          ? crmRoleMatches(roles, initialRole)
          : !initialRole || (initialRole === 'USER' && !roles.length) ||
            roles.includes(application === 'EMS' && initialRole === 'USER' ? 'WORKSPACE_READER' : initialRole);
        const state = !active ? 'inactive' : roleApplied ? 'ready' : 'role_pending';
        return {application, state, nativeId, ...(roles.length && {roles})};
      } catch (error) {
        if (application === 'PMS' && error.code === 'PMS_EXISTING_PROFILE_NEEDS_LINK') return {application, state:'link_required'};
        return {application, state: [403,409].includes(error.status) ? 'conflict' : 'pending'};
      }
    }));
    return {profiles};
  }
  return {run};
}
module.exports = {createStaffProvisioning, validInitialRole, crmRoleMatches};
