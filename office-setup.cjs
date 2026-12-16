'use strict';

// IAM owns the account and the package. The private local runner owns databases,
// SSO registration and processes. Never accept an endpoint, database or role from the form.
const roles = Object.freeze({PMS:'ADMIN', CRM:'ADMIN', EMS:'OFFICE_EVENT_EDITOR'});
const exact = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(key => Object.hasOwn(o,key));
const equalApps = (apps, wanted) => Array.isArray(apps) && apps.length === wanted.length &&
  wanted.every(app => apps.includes(app));
const validId = id => Number.isSafeInteger(id) && id > 0;
const targets = job => job.plan.applications.filter(code=>!job.previousApps?.includes(code));
// Removing an entitlement never removes the database or its identity. A later
// renewal must find the same application, even after another upgrade and restart.
const allocated = job => [...new Set([...(job.previousApps || []),...job.plan.applications])];

function readPlan(input, makeError) {
  if (!exact(input,['name','applications','endsAt']) ||
      typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 120 ||
      !Array.isArray(input.applications) || !input.applications.length ||
      new Set(input.applications).size !== input.applications.length ||
      input.applications.some(app => typeof app !== 'string' || !Object.hasOwn(roles,app))) {
    throw makeError(400,'Isi nama paket dan pilih minimal satu aplikasi.');
  }
  if (typeof input.endsAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input.endsAt) ||
      !(Date.parse(input.endsAt) > Date.now()) ||
      new Date(input.endsAt).toISOString() !== input.endsAt.replace(/(\d\d:\d\d:\d\d)Z$/,'$1.000Z')) {
    throw makeError(400,'Pilih waktu berakhir setelah waktu sekarang.');
  }
  return {name:input.name.trim(), applications:Object.keys(roles).filter(app => input.applications.includes(app)),
    endsAt:new Date(input.endsAt).toISOString()};
}

function createOfficeSetup({runner, createOffice, attach, iam, readRoles, provision, active, makeError}) {
  const jobs = new Map();
  const running = new Set();
  const editing = new Set();
  let closed = false;
  const blocked = {
    workspace:'Aplikasi belum bisa dijalankan. Kantor dan Admin Kantor sudah tersimpan.',
    package:'Paket belum bisa dipastikan aktif. Periksa status dan masa berlakunya.',
    profiles:'Peran Admin Kantor belum lengkap. Peran yang sudah tersimpan tetap dipertahankan.',
    owner:'Periksa apakah kantor dan Admin Kantor masih aktif dan sesuai.',
    session:'Sesi admin berakhir. Masuk kembali untuk melanjutkan.',
    interrupted:'Penyiapan terhenti. Lanjutkan dari kantor ini tanpa membuat akun lagi.',
    changed:'Paket sudah diubah. Periksa pengaturan kantor sebelum melanjutkan.',
  };
  function view(job) {
    const message=job.previousApps && job.reason==='workspace' && !job.attempted
      ? 'Aplikasi baru belum siap. Paket belum diubah. Pilih Lanjutkan penyiapan untuk mencoba lagi.'
      : blocked[job.reason] || '';
    return {companyId:job.company.id, name:job.company.name, plan:job.plan.name, endsAt:job.plan.endsAt,
      ...(job.previousApps && {upgrade:true}),
      status:job.status, step:job.step, message,
      applications:targets(job).map(application => ({application, role:roles[application],
        state:job.apps[application]}))};
  }
  function save(job, changes) {
    // A late callback from a stopped process must never overwrite a resumed job.
    if (closed) throw new Error('Local office setup stopped');
    const next = {...job,...changes};
    runner.save(next);
    Object.assign(job,next);
    jobs.set(job.company.id,job);
  }
  for (const job of runner.list()) {
    if (!validId(job.company?.id) || !validId(job.ownerId) || jobs.has(job.company.id) ||
        !job.plan?.applications?.length || !job.plan.applications.every(code => Object.hasOwn(roles,code))) {
      throw new Error('Invalid local office state');
    }
    if (job.previousApps && (!Array.isArray(job.previousApps) || !job.previousApps.length ||
        !validId(job.baseVersion) || !targets(job).length || !job.previousApps.every(app=>Object.hasOwn(roles,app)))) {
      throw new Error('Invalid local upgrade state');
    }
    if (job.mounted) attach(job,runner.registration(job),allocated(job));
    else if (job.previousApps) attach(job,runner.registration(job,true),job.previousApps);
    if (job.status === 'running') save(job,{status:'blocked',reason:'interrupted'});
    jobs.set(job.company.id,job);
  }
  async function run(session, job) {
    const {company, ownerId, plan} = job;
    const baseVersion = job.baseVersion ?? 0;
    const requested = targets(job);
    const id = company.id, api = '/api/companies/' + id;
    let reason = 'owner';
    const checkSession = () => {
      if (closed || !active(session)) { reason = 'session'; throw new Error(); }
    };
    async function checkOwner() {
      checkSession();
      reason = 'owner';
      const user = await iam(session,'/api/users/'+ownerId);
      const current = await iam(session,api);
      const grant = await iam(session,'/api/office/admins/'+ownerId);
      if (user?.id !== ownerId || user.company?.id !== id || grant?.enabled !== true ||
          user.status !== 'ACTIVE' || current?.id !== id || current.code !== company.code ||
          current.status !== 'ACTIVE') throw new Error();
    }
    function confirmPackage(result) {
      // Only resume a matching IAM write if THIS job actually attempted one.
      // An identical edit from another admin is not consent to set up roles.
      if (!job.attempted || result?.effectiveStatus !== 'ACTIVE' || result.status !== 'ACTIVE' ||
          result.name !== plan.name || result.version !== baseVersion + 1 || !equalApps(result.applications,plan.applications) ||
          Date.parse(result.startsAt) !== Date.parse(plan.startsAt) || Date.parse(result.endsAt) !== Date.parse(plan.endsAt)) {
        reason = 'changed';
        throw new Error();
      }
    }
    try {
      await checkOwner();
      reason = 'package';
      if (Date.parse(plan.endsAt) <= Date.now()) throw new Error();
      const existing = await iam(session,api+'/package');
      if ((existing?.version ?? 0)!==baseVersion) confirmPackage(existing);

      reason = 'workspace';
      save(job,{step:'workspace'});
      if (!job.mounted) await runner.prepare(job,(code,state) => {
        checkSession();
        if (!requested.includes(code) || !['starting','connected','failed'].includes(state)) throw new Error();
        if (job.apps[code] !== 'ready') save(job,{apps:{...job.apps,[code]:state}});
      });
      checkSession();
      if (!job.mounted) {
        attach(job,runner.registration(job),allocated(job));
        save(job,{mounted:true});
      }

      await checkOwner();
      reason = 'package';
      save(job,{step:'package'});
      const policy = await iam(session,api+'/package');
      if ((existing?.version ?? 0) > (policy?.version ?? 0)) { reason = 'changed'; throw new Error(); }
      checkSession();
      if ((policy?.version ?? 0)===baseVersion) {
        save(job,{attempted:true});
        confirmPackage(await iam(session,api+'/package',{method:'PUT',
          body:{...plan,status:'ACTIVE',expectedVersion:baseVersion}}));
      } else confirmPackage(policy);

      reason = 'profiles';
      save(job,{step:'profiles'});
      const profiles = async () => {
        checkSession();
        const result = await readRoles(session,id,ownerId,requested);
        const items = result.profiles;
        if (!equalApps(items.map(item=>item.application),requested)) throw new Error();
        const missing = {};
        const apps = {};
        for (const {application:code,state,role} of items) {
          if (state === 'ready' && role === roles[code]) apps[code] = 'ready';
          else if (state === 'missing' && job.apps[code] !== 'ready') {
            missing[code] = roles[code];
            apps[code] = 'connected';
          } else apps[code] = 'failed';
        }
        save(job,{apps});
        return missing;
      };
      const missing = await profiles();
      if (Object.keys(missing).length) {
        checkSession();
        await provision(session,id,ownerId,missing);
        await profiles();
      }
      if (requested.some(code=>job.apps[code]!=='ready')) throw new Error();
      await checkOwner();
      reason = 'package';
      confirmPackage(await iam(session,api+'/package'));
      save(job,{status:'ready',step:'done',reason:null});
    } catch (error) {
      if (error?.status === 401) reason = 'session';
      if (closed) return;
      const failed = {status:'blocked',reason};
      try { save(job,failed); } catch { Object.assign(job,failed); }
    } finally { running.delete(id); }
  }
  function start(session,job) {
    if (running.has(job.company.id) || job.status === 'ready') return view(job);
    save(job,{status:'running',reason:null});
    running.add(job.company.id);
    void run(session,job);
    return view(job);
  }
  return {
    managed:id=>jobs.has(id),
    async changePackage(session,id,input,savePolicy) {
      const existing=jobs.get(id);
      if (!existing) return savePolicy();
      if (runner.maintenance?.(id)) throw makeError(423,'Pencadangan atau pemulihan kantor ini sedang berjalan. Coba lagi sebentar.');
      // Serialize ordinary edits with preparation. The IAM version still guards
      // against a write made outside this Portal between preflight and activation.
      if (editing.has(id) || running.has(id) || existing.status!=='ready') {
        throw makeError(423,'Selesaikan penyiapan kantor ini dari daftar kantor terlebih dahulu.');
      }
      editing.add(id);
      try {
        const previousApps=allocated(existing);
        if (!Array.isArray(input?.applications)) throw makeError(400,'Periksa pilihan aplikasi.');
        if (input.applications.every(code=>previousApps.includes(code))) return await savePolicy();
        if (!active(session)) throw makeError(403,'Penambahan aplikasi baru memerlukan Super Admin TAGTOG.');
        if (!exact(input,['name','status','applications','startsAt','endsAt','expectedVersion']) ||
            !validId(input.expectedVersion)) throw makeError(400,'Periksa data paket.');
        const {name,applications,endsAt,startsAt}=input;
        const plan=readPlan({name,applications,endsAt},makeError);
        if (input.status!=='ACTIVE' || typeof startsAt!=='string' ||
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(startsAt) ||
            !(Date.parse(startsAt)<=Date.now()) ||
            new Date(startsAt).toISOString()!==startsAt.replace(/(\d\d:\d\d:\d\d)Z$/,'$1.000Z')) {
          throw makeError(400,'Untuk menambah aplikasi baru, pilih paket aktif yang sudah dimulai.');
        }
        plan.startsAt=new Date(startsAt).toISOString();
        const policy=await iam(session,'/api/companies/'+id+'/package');
        if (policy?.version!==input.expectedVersion) throw makeError(409,'Paket sudah diubah. Muat ulang paket.');
        const job={company:existing.company,ownerId:existing.ownerId,plan,previousApps,baseVersion:policy.version,
          step:'workspace',mounted:false,apps:{}};
        const additions=targets(job);
        job.apps=Object.fromEntries(additions.map(code=>[code,'waiting']));
        try { await runner.preflight(additions); }
        catch { throw makeError(503,'Layanan aplikasi belum siap. Paket lama tetap berlaku.'); }
        if (closed || !active(session)) throw makeError(403,'Masuk kembali sebelum mengubah paket.');
        if (runner.maintenance?.(id)) throw makeError(423,'Pencadangan atau pemulihan kantor ini sedang berjalan. Coba lagi sebentar.');
        return {officeSetup:start(session,job)};
      } finally { editing.delete(id); }
    },
    async create(session,body) {
      if (!exact(body,['company','owner','package'])) throw makeError(400,'Periksa data kantor, admin, dan paket.');
      const plan = readPlan(body.package,makeError);
      try { await runner.preflight(plan.applications); }
      catch { throw makeError(503,'Layanan aplikasi lokal belum siap. Kantor belum dibuat.'); }
      const {company,owner} = await createOffice(session,{company:body.company,owner:body.owner});
      plan.startsAt = new Date(Math.floor(Date.now()/1000)*1000).toISOString();
      const job = {company,ownerId:owner.id,plan,step:'workspace',mounted:false,
        apps:Object.fromEntries(plan.applications.map(code=>[code,'waiting']))};
      try { return start(session,job); }
      catch {
        jobs.set(company.id,Object.assign(job,{status:'blocked',reason:'interrupted'}));
        return view(job);
      }
    },
    get(id) {
      if (!jobs.has(id)) throw makeError(404,'Penyiapan kantor tidak ditemukan.');
      return view(jobs.get(id));
    },
    retry(session,id) {
      if (!jobs.has(id)) throw makeError(404,'Penyiapan kantor tidak ditemukan.');
      return start(session,jobs.get(id));
    },
    pending:()=>[...jobs.values()].filter(job=>job.status!=='ready').map(view),
    close() {
      if (closed) return;
      for (const id of running) {
        try { save(jobs.get(id),{status:'blocked',reason:'interrupted'}); }
        catch { /* On next launch a persisted running job also becomes interrupted. */ }
      }
      closed=true;
      runner.close();
    },
  };
}

module.exports = {createOfficeSetup};
