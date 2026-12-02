'use strict';

const { createHash } = require('node:crypto');

const APPLICATIONS = [
  { code: 'PMS', id: 'pms', system: 'PMS', role: 'TAGTOG_APP_PMS' },
  { code: 'EMS', id: 'ems', system: 'EVENT_ADMIN', role: 'TAGTOG_APP_EMS' },
  { code: 'CRM', id: 'crm', system: 'CRM', role: 'TAGTOG_APP_CRM' },
];
const appCodes = new Set(APPLICATIONS.map(app => app.code));
const reservedCodes = new Set(APPLICATIONS.map(app => app.role));
const roleCode = value => String(value ?? '').trim().toUpperCase();
const isManagedRole = role => reservedCodes.has(roleCode(role.code));
const isPlatformRole = role => roleCode(role?.code) === 'SUPER_ADMIN';
const isPlatformAccount = user => user.platformAdmin === true || user.roles.some(isPlatformRole);
const validId = value => Number.isSafeInteger(value) && value > 0;
const roleIds = roles => roles.map(role => role.id).sort((a, b) => a - b);

function createAccountApplicationAccess({ iam, makeError, applicationCatalog }) {
  const locks = new Map();
  const fail = (status, message) => { throw makeError(status, message); };

  async function serialize(userId, work) {
    const previous = locks.get(userId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(work);
    locks.set(userId, pending);
    try {
      return await pending;
    } finally {
      if (locks.get(userId) === pending) locks.delete(userId);
    }
  }

  async function getRoles(session) {
    const roles = await iam(session, '/api/roles');
    if (!Array.isArray(roles) || roles.some(role => !validId(role?.id) || typeof role.code !== 'string') ||
        new Set(roles.map(role => roleCode(role.code))).size !== roles.length ||
        new Set(roleIds(roles)).size !== roles.length) {
      fail(502, 'IAM mengembalikan daftar role yang tidak valid.');
    }
    return roles;
  }

  async function getAccount(session, userId) {
    const [user, roles] = await Promise.all([iam(session, '/api/users/' + userId), getRoles(session)]);
    if (user?.id !== userId || !Array.isArray(user.roles)) {
      fail(502, 'IAM mengembalikan data akun yang tidak valid.');
    }
    const byCode = new Map(roles.map(role => [roleCode(role.code), role]));
    return resolveAccount(user, roles, byCode);
  }

  function resolveAccount(user, roles, byCode) {
    // IAM includes role codes, without IDs, on its user response.
    const assigned = user.roles.map(role => byCode.get(roleCode(role?.code)));
    if (assigned.some(role => !role)) fail(409, 'Daftar role akun berubah. Muat ulang lalu coba lagi.');
    return { user, roles, byCode, assigned };
  }

  async function readRoleSystems(session, roles, batchSize = 6) {
    const active = [...roles].filter(role => role.status === 'ACTIVE');
    const rows = new Map();
    for (let offset = 0; offset < active.length; offset += batchSize) {
      const batch = await Promise.all(active.slice(offset, offset + batchSize).map(async role => {
        const systems = await iam(session, '/api/roles/' + role.id + '/systems');
        if (!Array.isArray(systems) || systems.some(system => typeof system?.code !== 'string' || typeof system.hasAccess !== 'boolean')) {
          fail(502, 'IAM mengembalikan akses role yang tidak valid.');
        }
        return [role.id, systems.filter(system => system.hasAccess)];
      }));
      for (const [id, systems] of batch) rows.set(id, systems);
    }
    return rows;
  }

  function applicationGrant(account, app, plan, companyApps, systemsByRole) {
    const {user, byCode, assigned} = account;
    const company = user.company;
    const packagePolicy = user.packageAccess;
    const role = byCode.get(app.role);
    const systems = systemsByRole.get(role?.id) ?? [];
    const ready = systems.length === 1 && systems[0].code === app.system && systems[0].status === 'ENABLED';
    const inherited = assigned.some(other => !isManagedRole(other) &&
      systemsByRole.get(other.id)?.some(system => system.code === app.system && system.status === 'ENABLED'));
    const enabled = assigned.some(row => row.id === role?.id);
    const included = !!company && company.status === 'ACTIVE' && plan?.active === true &&
      Array.isArray(plan.applications) && plan.applications.includes(app.code) && companyApps.has(app.id);
    const followsPolicy = packagePolicy?.mode === 'FOLLOW_PACKAGE' || (packagePolicy?.mode === 'RESTRICTED' &&
      Array.isArray(packagePolicy.applications) && packagePolicy.applications.includes(app.code));
    const entitled = included && (packagePolicy ? followsPolicy : inherited || (ready && enabled));
    let reason = '';
    if (!company) reason = 'Pilih company untuk akun ini terlebih dahulu.';
    else if (company.status !== 'ACTIVE') reason = 'Company sedang tidak aktif.';
    else if (plan?.active !== true) reason = 'Paket company sedang tidak aktif.';
    else if (!Array.isArray(plan.applications) || !plan.applications.includes(app.code)) reason = 'Aplikasi tidak termasuk dalam paket company.';
    else if (!companyApps.has(app.id)) reason = 'Aplikasi belum tersambung untuk company ini.';
    else if (packagePolicy) reason = followsPolicy ? 'Akses mengikuti pengaturan paket akun.' : 'Aplikasi dibatasi untuk akun ini.';
    else if (inherited) reason = 'Akun mendapat akses dari role IAM yang sudah ada.';
    else if (!ready) reason = 'Role aplikasi di IAM belum siap.';
    else if (user.status !== 'ACTIVE' && enabled) reason = 'Akses siap saat akun diaktifkan.';
    const scannerEligible = app.id === 'ems' && included && (!packagePolicy || followsPolicy);
    return {
      entitled, scannerEligible,
      view: {code: app.code, enabled, inherited,
        canGrant: !packagePolicy && included && ready && !inherited,
        effective: entitled && user.status === 'ACTIVE', reason},
    };
  }

  async function snapshot(session, userId, expectedCompanyId) {
    const account = await getAccount(session, userId);
    const { user, byCode, assigned } = account;
    if (isPlatformAccount(user)) fail(409, 'Akses akun administrator platform tidak diatur dari menu anggota company.');
    const company = user.company;
    if (expectedCompanyId !== undefined &&
        (company?.id !== expectedCompanyId || company.status !== 'ACTIVE' || user.status !== 'ACTIVE')) {
      fail(403, 'Pilih akun anggota aktif dari company PMS yang sama.');
    }
    const relevantRoles = new Set([...assigned, ...APPLICATIONS.map(app => byCode.get(app.role)).filter(Boolean)]);
    const [plan, systemsByRole] = await Promise.all([
      company ? iam(session, '/api/companies/' + company.id + '/package') : null,
      readRoleSystems(session, relevantRoles),
    ]);
    const companyApps = new Set(applicationCatalog.filter(app => app.companyId === company?.id).map(app => app.id));
    const grants = APPLICATIONS.map(app => applicationGrant(account, app, plan, companyApps, systemsByRole));
    const apps = grants.map(grant => grant.view);
    const companyDetails = company ? { id: company.id, name: company.name, status: company.status } : null;
    const revision = createHash('sha256').update(JSON.stringify({
      userId, company: companyDetails, status: user.status, roles: roleIds(assigned),
      applicationRoles: APPLICATIONS.map(app => byCode.get(app.role)?.id ?? null),
      plan: plan?.active === true ? [plan.status, plan.startsAt, plan.endsAt, plan.applications] : null, packagePolicy: user.packageAccess, apps,
    })).digest('hex');
    const scannerEligible = user.status === 'ACTIVE' && grants.some(grant => grant.scannerEligible);
    return {
      ...account,
      scannerEligible,
      view: { company: companyDetails, accountActive: user.status === 'ACTIVE', apps, revision },
    };
  }

  function readRequestedRoles(body, roles) {
    if (body?.roleIds == null) return [];
    if (!Array.isArray(body.roleIds) || body.roleIds.some(id => !validId(id))) {
      fail(400, 'Pilih role IAM yang valid.');
    }
    const byId = new Map(roles.map(role => [role.id, role]));
    const requested = body.roleIds.map(id => byId.get(id));
    if (requested.some(role => !role)) fail(400, 'Pilih role IAM yang valid.');
    if (requested.some(isManagedRole)) fail(409, 'Gunakan menu Akses aplikasi untuk mengatur role aplikasi TAGTOG.');
    return requested;
  }

  async function handle(route, method, session, body) {
    const match = route.match(/^\/users\/([1-9]\d*)\/applications$/);
    if (!match || !validId(Number(match[1]))) fail(400, 'Pilih akun yang valid.');
    const userId = Number(match[1]);
    if (method === 'GET') return (await snapshot(session, userId)).view;
    if (method !== 'PUT') fail(405, 'Method not allowed.');
    const applications = body?.applications;
    if (!Array.isArray(applications) || applications.some(code => !appCodes.has(code)) ||
        new Set(applications).size !== applications.length ||
        typeof body.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(body.expectedRevision)) {
      fail(400, 'Pilih akses aplikasi yang valid dan coba lagi.');
    }
    return serialize(userId, async () => {
      const { user, assigned, byCode, view } = await snapshot(session, userId);
      if (user.packageAccess) fail(409, 'Gunakan Batasi akses akun untuk mengatur akses staf yang mengikuti paket.');
      if (body.expectedRevision !== view.revision) fail(409, 'Akses atau paket akun berubah. Buka kembali pengaturan akun.');
      const requestedApps = new Set(applications);
      if (view.apps.some(app => requestedApps.has(app.code) && !app.enabled && !app.canGrant)) {
        fail(409, 'Akses baru membutuhkan aplikasi yang tersambung dan paket company yang aktif.');
      }
      const requested = [
        ...assigned.filter(role => !isManagedRole(role)),
        ...APPLICATIONS.filter(app => requestedApps.has(app.code)).map(app => byCode.get(app.role)),
      ];
      const nextIds = roleIds(requested);
      if (nextIds.join(',') !== roleIds(assigned).join(',')) {
        await iam(session, '/api/users/' + userId + '/roles', { method: 'PUT', body: { roleIds: nextIds } });
      }
      return { saved: true };
    });
  }

  async function preparePmsStaff(session, userId, companyId, provision) {
    const eligible = async () => {
      const account = await snapshot(session, userId, companyId);
      const pms = account.view.apps.find(app => app.code === 'PMS');
      if (!pms.canGrant && !pms.effective) fail(409, pms.reason || 'Akses PMS belum siap.');
      return { ...account, pms };
    };
    return serialize(userId, async () => {
      const initial = await eligible();
      const profile = await provision(initial.user);
      const { user, assigned, byCode, pms } = await eligible();
      if (user.email !== initial.user.email) fail(409, 'Identitas akun berubah. Buka ulang pengaturan akun.');
      if (!pms.effective) {
        await iam(session, '/api/users/' + userId + '/roles', {
          method: 'PUT',
          body: { roleIds: roleIds([...assigned, byCode.get('TAGTOG_APP_PMS')]) },
        });
      }
      return { pmsUserId: profile.pmsUserId };
    });
  }

  async function runGeneric(route, method, session, body) {
    const forward = nextBody => iam(session, '/api' + route, { method, body: nextBody });
    if (method === 'GET') return forward(body);
    const userMatch = route.match(/^\/users\/(\d+)(?:\/(roles|company|status))?$/);
    if (userMatch) {
      const userId = Number(userMatch[1]);
      if (!validId(userId)) fail(400, 'Pilih akun yang valid.');
      return serialize(userId, async () => {
        if (method !== 'PUT' || (userMatch[2] !== 'roles' && userMatch[2] !== 'company')) return forward(body);
        const { user, roles, assigned } = await getAccount(session, userId);
        if (userMatch[2] === 'company') {
          if (body?.companyId != null && isPlatformAccount(user)) fail(409, 'Administrator platform harus tetap berada di luar company.');
          if ((body?.companyId ?? null) !== (user.company?.id ?? null) && assigned.some(isManagedRole)) {
            fail(409, 'Matikan akses aplikasi akun dari menu Akses aplikasi, lalu pindahkan company.');
          }
          return forward(body);
        }
        const incoming = readRequestedRoles(body, roles);
        if (user.company && incoming.some(isPlatformRole)) fail(409, 'Akun anggota company tidak dapat diberi role administrator platform.');
        const ids = [...new Set(roleIds([...incoming, ...assigned.filter(isManagedRole)]))];
        return forward({ ...body, roleIds: ids });
      });
    }
    if (route === '/users' && method === 'POST' && body?.roleIds != null) {
      const incoming = readRequestedRoles(body, await getRoles(session));
      if (body.companyId != null && incoming.some(isPlatformRole)) {
        fail(409, 'Akun anggota company tidak dapat diberi role administrator platform.');
      }
    }
    const roleMatch = route.match(/^\/roles\/(\d+)(?:\/(?:systems|permissions))?$/);
    if (roleMatch) {
      const existing = (await getRoles(session)).find(role => role.id === Number(roleMatch[1]));
      if (existing && isManagedRole(existing)) fail(409, 'Role ini dikelola oleh pengaturan aplikasi TAGTOG.');
    }
    if (route === '/roles' && method === 'POST' && reservedCodes.has(roleCode(body?.code))) {
      fail(409, 'Kode role ini dikelola oleh pengaturan aplikasi TAGTOG.');
    }
    return forward(body);
  }

  async function managementAccess(session, userId) {
    const { view, user, scannerEligible } = await snapshot(session, userId);
    return { ...view, scannerEligible, identity: { email: user.email, fullName: user.fullName } };
  }

  async function managementDirectory(session, companyId, appId) {
    const companyApps = new Set(applicationCatalog.filter(app => app.companyId === companyId).map(app => app.id));
    const app = APPLICATIONS.find(entry => entry.id === appId);
    if (!validId(companyId) || !app || !companyApps.has(app.id)) fail(404, 'Aplikasi ini belum tersambung untuk company.');
    const [company, plan, users, roles] = await Promise.all([
      iam(session, '/api/companies/' + companyId),
      iam(session, '/api/companies/' + companyId + '/package'),
      iam(session, '/api/users'),
      getRoles(session),
    ]);
    if (company?.id !== companyId || !Array.isArray(users)) fail(502, 'Daftar pengguna dari IAM tidak dapat dibaca.');
    if (company.status !== 'ACTIVE' || plan?.active !== true || !Array.isArray(plan.applications) || !plan.applications.includes(app.code)) {
      const unavailableReason = company.status !== 'ACTIVE' ? 'Company sedang tidak aktif.' :
        plan?.active !== true ? 'Paket company sedang tidak aktif.' : 'Aplikasi tidak termasuk dalam paket company.';
      return { members: [], unavailableReason };
    }
    const seen = new Set();
    const candidates = users.filter(user => user?.company?.id === companyId);
    for (const user of candidates) {
      if (!validId(user.id) || !Array.isArray(user.roles) || seen.has(user.id)) {
        fail(502, 'Daftar akun kantor mengandung data yang tidak valid.');
      }
      seen.add(user.id);
    }
    const byCode = new Map(roles.map(role => [roleCode(role.code), role]));
    const accounts = candidates.filter(user => user.id !== session.user.id && !isPlatformAccount(user))
      .map(user => resolveAccount({ ...user, company }, roles, byCode));
    const relevantRoles = new Set(accounts.filter(({user}) => !user.packageAccess)
      .flatMap(({assigned}) => assigned.filter(role => !isManagedRole(role) || roleCode(role.code) === app.role)));
    if (byCode.has(app.role)) relevantRoles.add(byCode.get(app.role));
    const systemsByRole = await readRoleSystems(session, relevantRoles);
    const members = accounts.flatMap(account => {
      const {user} = account;
      const grant = applicationGrant(account, app, plan, companyApps, systemsByRole);
      if (!grant.entitled && !grant.scannerEligible) return [];
      return [{
        id: user.id,
        fullName: typeof user.fullName === 'string' ? user.fullName : '',
        email: typeof user.email === 'string' ? user.email : '',
        status: user.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
        company: { id: companyId, name: company.name, status: company.status },
        workspace: grant.entitled === true,
        scannerEligible: grant.scannerEligible === true,
      }];
    });
    return { members, unavailableReason: null };
  }
  return { handle, preparePmsStaff, runGeneric, managementAccess, managementDirectory };
}

module.exports = { createAccountApplicationAccess };
