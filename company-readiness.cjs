'use strict';

const applicationIds = ['pms', 'crm', 'ems'];
const applicationCodes = applicationIds.map(id => id.toUpperCase());
const effectivePackageStates = ['ACTIVE', 'SCHEDULED', 'EXPIRED', 'SUSPENDED'];
const validId = value => Number.isSafeInteger(value) && value > 0;
const unknownOwner = {state:'UNKNOWN',name:null,activeAdminCount:null};
const unknownPackage = {state:'UNKNOWN',name:null,active:null,startsAt:null,endsAt:null,applications:[]};
const unknownSlots = {state:'UNKNOWN',limit:null,used:null,remaining:null};
const iamTimeoutMs = 3000;
const delegationTimeoutMs = 1000;
const delegationBatchSize = 6;
const maxDelegationLookups = 24;

function companyMember(account, companyId) {
  return account?.company?.id === companyId && account.platformAdmin !== true;
}

function displayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= 160 && !/[@\x00-\x1f\x7f]/.test(name) ? name : null;
}

async function ownerState(directory, companyId, get) {
  if (!Array.isArray(directory)) return unknownOwner;
  const members = directory.filter(account => companyMember(account,companyId));
  if (members.some(account => !validId(account.id) || typeof account.status !== 'string')
      || new Set(members.map(account => account.id)).size !== members.length) return unknownOwner;

  const missing = members.filter(account => typeof account.officeAdmin !== 'boolean');
  const pending = [...missing.filter(account => account.status === 'ACTIVE'),
    ...missing.filter(account => account.status !== 'ACTIVE')].slice(0,maxDelegationLookups);
  let complete = pending.length === missing.length;
  const delegated = new Set(members.filter(account => account.officeAdmin === true).map(account => account.id));
  for (let start = 0; start < pending.length; start += delegationBatchSize) {
    const batch = pending.slice(start,start+delegationBatchSize);
    const results = await Promise.all(batch.map(account => get('/api/office/admins/'+account.id,delegationTimeoutMs).catch(() => undefined)));
    for (const [index,result] of results.entries()) {
      if (typeof result?.enabled !== 'boolean') complete = false;
      else if (result.enabled) delegated.add(batch[index].id);
    }
    if (results.every(result => typeof result?.enabled !== 'boolean')
        || (pending.length < missing.length && members.some(account => account.status === 'ACTIVE' && delegated.has(account.id)))) break;
  }

  const admins = members.filter(account => delegated.has(account.id));
  const active = admins.filter(account => account.status === 'ACTIVE');
  const candidate = complete ? (active.length ? active : admins) : active.slice(0,1);
  if (!complete && !candidate.length) return unknownOwner;
  const state = active.length ? 'ACTIVE' : admins.length ? 'INACTIVE' : 'MISSING';
  let name = null;
  if (candidate.length === 1) {
    const member = candidate[0];
    if (member.officeAdmin === true) name = displayName(member.fullName);
    else {
      const current = await get('/api/users/'+member.id,delegationTimeoutMs).catch(() => undefined);
      if (!companyMember(current,companyId) || current.id !== member.id || current.status !== member.status) return unknownOwner;
      name = displayName(current.fullName);
    }
  }
  return {state,name:complete ? name : null,activeAdminCount:complete ? active.length : null};
}

function packageState(plan) {
  if (plan === null) return {...unknownPackage,state:'MISSING',active:false};
  if (!effectivePackageStates.includes(plan?.effectiveStatus) || plan.active !== (plan.effectiveStatus === 'ACTIVE')
      || !Array.isArray(plan.applications) || plan.applications.some(code => !applicationCodes.includes(code))
      || new Set(plan.applications).size !== plan.applications.length) return unknownPackage;
  const starts = typeof plan.startsAt === 'string' ? Date.parse(plan.startsAt) : NaN;
  const ends = typeof plan.endsAt === 'string' ? Date.parse(plan.endsAt) : NaN;
  if (!(ends > starts)) return unknownPackage;
  return {state:plan.effectiveStatus,name:displayName(plan.name),active:plan.active,startsAt:new Date(starts).toISOString(),
    endsAt:new Date(ends).toISOString(),applications:[...plan.applications]};
}

function applicationState(id, configured, company, plan) {
  const included = plan.state === 'UNKNOWN' ? null : plan.applications.includes(id.toUpperCase());
  let state = 'ACTIVE';
  if (company.status !== 'ACTIVE') state = 'COMPANY_INACTIVE';
  else if (included === null) state = 'UNKNOWN';
  else if (plan.active !== true) state = 'PACKAGE_INACTIVE';
  else if (!included) state = 'NOT_INCLUDED';
  else if (!configured) state = 'NOT_CONFIGURED';
  return {id,included,configured,state};
}

async function readCompanyReadiness({companyId, catalog, get, validateSlots, fail}) {
  const raw = await get('/api/companies/'+companyId,iamTimeoutMs);
  if (raw?.id !== companyId || typeof raw.name !== 'string' || !['ACTIVE','INACTIVE','SUSPENDED'].includes(raw.status)) {
    throw fail(502,'IAM belum mengonfirmasi kantor ini.');
  }
  const company = {id:companyId,name:raw.name,status:raw.status};
  const [owner, plan, slots] = await Promise.all([
    get('/api/users',iamTimeoutMs).then(users => ownerState(users,companyId,get)).catch(() => unknownOwner),
    get('/api/companies/'+companyId+'/package',iamTimeoutMs).then(packageState).catch(() => unknownPackage),
    get('/api/companies/'+companyId+'/staff-creation',iamTimeoutMs).then(validateSlots)
      .then(values => ({state:values.limit === null ? 'UNLIMITED' : values.remaining > 0 ? 'AVAILABLE' : 'FULL',...values}))
      .catch(() => unknownSlots),
  ]);
  const configuredIds = new Set(catalog.filter(entry => entry.companyId === companyId).map(entry => entry.id));
  const apps = applicationIds.map(id => applicationState(id,configuredIds.has(id),company,plan));
  return {company,owner,package:plan,slots,apps};
}

module.exports = {readCompanyReadiness};
