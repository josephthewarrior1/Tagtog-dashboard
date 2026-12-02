'use strict';

const PARALLEL_STAFF = 4;
const validId = value => Number.isSafeInteger(value) && value > 0;
const activeEms = policy => policy?.active === true && policy.applications?.includes('EMS') === true;
const transient = error => [429, 502, 503, 504].includes(error?.status);
const pending = state => state === 'queued' || state === 'running';
const outcomeCounts = ['ready', 'review', 'inactive', 'conflict', 'pending', 'unavailable', 'skipped'];

function createPackageEmsSetup({iam, provision, sessionActive,
  readPackage = (session, companyId) => iam(session, '/api/companies/' + companyId + '/package'),
  readDelegatedStaff,
  delegated = () => false,
  readStaff = async (session, companyId) => {
    const users = await iam(session, '/api/users');
    if (!Array.isArray(users)) throw Error('IAM did not return a staff directory');
    return users.filter(user => user?.status === 'ACTIVE' && user.platformAdmin !== true &&
      user.company?.id === companyId && user.company.status === 'ACTIVE').map(user => user.id);
  },
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const companies = new Map();
  let draining = false;
  let closed = false;

  function status(companyId, policy) {
    const summary = companies.get(companyId)?.summary;
    if (!summary || policy && (!activeEms(policy) || summary.packageVersion !== policy.version)) return null;
    return {...summary};
  }

  function update(session, companyId, policy, retry = false) {
    if (closed || !validId(companyId) || !validId(policy?.version)) return null;
    const latest = companies.get(companyId);
    if (latest?.version > policy.version) return status(companyId, policy);
    if (!activeEms(policy)) {
      const summary = latest?.summary && {...latest.summary, state:'cancelled', packageVersion:policy.version};
      companies.set(companyId, {version:policy.version, summary, job:null});
      return null;
    }
    if (latest?.version === policy.version && latest.summary &&
        (pending(latest.summary.state) || !retry && latest.summary.state === 'completed')) {
      return status(companyId, policy);
    }
    const summary = {state:'queued', packageVersion:policy.version, total:0, processed:0};
    for (const outcome of outcomeCounts) summary[outcome] = 0;
    companies.set(companyId, {version:policy.version, summary, job:{session, companyId}});
    if (!draining) {
      draining = true;
      setImmediate(drain);
    }
    return {...summary};
  }

  async function retried(operation, available) {
    try {
      return await operation();
    } catch (error) {
      if (!transient(error) || !available()) throw error;
      await wait(300);
      if (!available()) throw error;
      return operation();
    }
  }

  async function drain() {
    try {
      while (!closed) {
        const record = Array.from(companies.values()).find(item => item.job);
        if (!record) return;
        const {session, companyId} = record.job;
        record.job = null;
        await reconcile(record, session, companyId);
      }
    } finally {
      draining = false;
    }
  }

  async function reconcile(record, session, companyId) {
    const {summary} = record;
    const current = () => !closed && companies.get(companyId) === record;
    let permissionLost = false;
    const available = () => current() && !permissionLost && sessionActive(session);
    summary.state = 'running';
    try {
      if (!available()) throw Error('The initiating admin session expired');
      const policy = await retried(() => readPackage(session,companyId), available);
      if (!activeEms(policy) || policy.version !== record.version) {
        if (current()) summary.state = 'cancelled';
        return;
      }
      if (!available()) throw Error('The initiating admin session expired');
      const read = delegated(session) ? readDelegatedStaff : readStaff;
      const users = await retried(() => read(session,companyId), available);
      if (!Array.isArray(users)) throw Error('IAM did not return a staff directory');
      const staff = [...new Set(users.filter(validId))];
      summary.total = staff.length;
      let offset = 0;
      async function worker() {
        while (available() && offset < staff.length) {
          const id = staff[offset++];
          let state;
          try {
            const result = await retried(() => provision(session, companyId, id), available);
            state = result.profiles[0]?.state ?? 'skipped';
            if (!outcomeCounts.includes(state)) state = 'pending';
          } catch (error) {
            if (error?.status === 401) permissionLost = true;
            // Staff may move or become inactive after the roster was read.
            state = [403,404].includes(error?.status) ? 'skipped' : 'pending';
          }
          if (!current()) return;
          summary[state]++;
          summary.processed++;
        }
      }
      await Promise.all(Array.from({length:Math.min(PARALLEL_STAFF, staff.length)}, worker));
      if (!current()) return;
      const unfinished = ['pending', 'unavailable', 'review', 'conflict'].some(state => summary[state] > 0);
      summary.state = available() && !unfinished ? 'completed' : 'partial';
    } catch {
      if (current()) summary.state = 'partial';
    }
  }

  function close() {
    closed = true;
    companies.clear();
  }

  return {update, status, close};
}

module.exports = {activeEms, createPackageEmsSetup};
