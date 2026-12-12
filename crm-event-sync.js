'use strict';

const el = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const clientId = params.get('crmClientId');
const crmEventId = Number(params.get('crmEventId'));
const parentOrigin = document.querySelector('meta[name="crm-parent-origin"]').content;
const state = { session: null, sources: [], source: null, linked: false, setupOnly: false, preview: null, rows: [], shown: 0, busy: false, jobId: null };
let setup = null;
const contactLinks = new Map();
let expiryTimer;

function message(text, kind = '') {
  el('notice').dataset.kind = kind;
  el('notice').textContent = text;
}
function signal(type, extra = {}) {
  if (parent !== window) parent.postMessage({ type: 'tagtog.crm-event-sync.' + type, crmEventId, ...extra }, parentOrigin);
}
function controls() {
  el('ems').disabled = state.linked || !state.sources.length || state.busy || !!state.jobId;
  el('preview').disabled = state.setupOnly || !state.source || state.busy || !!state.jobId;
  el('apply').disabled = state.busy || !!state.jobId || !state.preview?.canApply ||
    !(Date.parse(state.preview.expiresAt) > Date.now());
  el('retry-sources').disabled = state.busy || !!state.jobId;
  setupControls();
}
function resetPreview() {
  clearTimeout(expiryTimer);
  state.preview = null;
  el('review').hidden = true;
  controls();
}
async function api(path, body) {
  const init = { credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    init.method = 'POST';
    init.headers['Content-Type'] = 'application/json';
    init.headers['X-CSRF-Token'] = state.session.csrfToken;
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(result?.error?.message || result?.message || 'Permintaan gagal. Buka kembali menu sync untuk mencoba lagi.');
    error.status = response.status;
    throw error;
  }
  if (!result) throw new Error('Jawaban aplikasi belum lengkap. Coba lagi.');
  return result;
}
function checkCompany(result) {
  if (result.companyId !== state.session.user.company.id) throw new Error('Kantor aktif berubah. Buka kembali event dari CRM.');
}
function showLinkedSource() {
  el('source-picker').hidden = state.linked;
  el('linked-source').hidden = !state.linked;
  el('source-name').textContent = state.source?.name || 'Sumber belum tersedia';
}
function showDestination(result) {
  el('destination').textContent = 'Event CRM tujuan · ' + (result.eventName || '#' + crmEventId);
  el('destination').hidden = false;
}
function showSetupOnly() {
  state.setupOnly = true;
  el('source').hidden = true;
  el('retry-sources').hidden = true;
  message('Akun ini dapat mengatur sumber dan izin PIC untuk event ini. PIC yang diberi izin dapat melihat pratinjau dan menarik peserta.');
}
function showSources(result) {
  checkCompany(result);
  if (result.eventId !== crmEventId || !Array.isArray(result.sources) || typeof result.linked !== 'boolean'
      || (result.linked && result.sources.length > 1)) throw new Error('Sumber peserta belum dapat dicocokkan dengan event CRM ini.');
  if (result.setupOnly === true) {
    if (result.sources.length) throw new Error('Daftar sumber memuat akses yang tidak sesuai.');
    showDestination(result);
    state.linked = result.linked;
    showSetupOnly();
    return;
  }
  const ids = new Set();
  const names = new Map();
  for (const item of result.sources) {
    const key = item.projectId + '/' + item.eventId;
    if (typeof item.name !== 'string' || !item.name.trim() || !Number.isSafeInteger(item.eventId) || item.eventId < 1 ||
        !Number.isSafeInteger(item.projectId) || item.projectId < 1 || ids.has(key)) throw new Error('Pilihan event EMS belum valid. Muat ulang pilihan event.');
    ids.add(key);
    names.set(item.name, (names.get(item.name) || 0) + 1);
  }
  state.sources = result.sources;
  state.linked = result.linked;
  state.source = state.linked ? state.sources[0] || null : null;
  showDestination(result);
  const labels = state.sources.map(item => names.get(item.name) > 1 ? item.name + ' · ' + (item.projectName || 'Proyek PMS #' + item.projectId) : item.name);
  const seen = new Set(), duplicates = new Set();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  for (const [index, item] of state.sources.entries()) {
    const base = labels[index];
    const label = duplicates.has(base) ? base + ' (EMS #' + item.eventId + ', PMS #' + item.projectId + ')' : base;
    el('ems').add(new Option(label, item.projectId + '/' + item.eventId));
  }
  showLinkedSource();
  if (state.sources.length) message('');
  else {
    message(state.linked ? 'Sumber EMS untuk event ini belum tersedia bagi akunmu. Minta Admin CRM memeriksa izin sync PIC pada event yang terhubung, lalu muat ulang.' :
      'Belum ada event EMS yang bisa kamu pilih. Minta Admin CRM memeriksa sumber EMS dan penugasan PIC untuk event ini, lalu muat ulang.');
    el('retry-sources').hidden = false;
  }
}
const sourceKey = (projectId, eventId) => projectId + '/' + eventId;
const validId = id => Number.isSafeInteger(id) && id > 0;
function setupMessage(text, kind = '') {
  el('setup-notice').dataset.kind = kind;
  el('setup-notice').textContent = text;
}
function pickedPics() {
  return Array.from(el('setup-pic-list').querySelectorAll('input:checked'), input => Number(input.value));
}
function setupControls() {
  el('setup-retry').disabled = state.busy || !!state.jobId;
  if (!setup) return;
  const settings = setup.settings;
  const locked = !!settings || state.linked;
  const unavailable = !setup.sources.some(s => sourceKey(s.projectId, s.eventId) === el('setup-source').value);
  const busy = state.busy || !!state.jobId;
  const selected = pickedPics();
  const previous = settings?.picUserIds || [];
  const dirty = !settings || previous.length !== selected.length || selected.some(id => !previous.includes(id));
  el('setup-source').disabled = busy || locked;
  el('setup-pics').disabled = busy || unavailable;
  el('setup-save').disabled = busy || unavailable || !dirty;
}
function renderSetup(result) {
  checkCompany(result);
  if (result.eventId !== crmEventId || typeof result.canSetup !== 'boolean') throw new Error('Pengaturan event CRM belum dapat diverifikasi.');
  if (!result.canSetup) { setup = null; el('setup').hidden = true; return; }
  const { sources, pics, settings } = result;
  const keys = new Set();
  if (!Array.isArray(sources) || !Array.isArray(pics) || !sources.every(s => {
    const key = sourceKey(s.projectId, s.eventId);
    if (!validId(s.projectId) || !validId(s.eventId) || !s.name?.trim() || keys.has(key)) return false;
    keys.add(key); return true;
  }) || !pics.every(p => validId(p.userId) && p.name?.trim()) ||
      (settings !== null && (!validId(settings?.projectId) || !validId(settings.emsEventId) ||
        !validId(settings.version) || !Array.isArray(settings.picUserIds) || !settings.picUserIds.every(validId)))) {
    throw new Error('Daftar sumber atau PIC belum lengkap. Muat ulang pengaturan.');
  }
  setup = result;
  if (result.setupOnly === true) {
    showDestination(result);
    showSetupOnly();
  }
  el('setup').hidden = false;
  el('setup-form').hidden = false;
  el('setup-retry').hidden = true;
  const select = el('setup-source');
  select.replaceChildren(new Option('Pilih event EMS', ''));
  const groups = new Map();
  const nameCounts = new Map();
  for (const s of sources) {
    const key = sourceKey(s.projectId, s.name);
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }
  for (const s of sources) {
    if (!groups.has(s.projectId)) {
      const group = document.createElement('optgroup');
      group.label = s.projectName || 'Proyek PMS #' + s.projectId; groups.set(s.projectId, group); select.append(group);
    }
    const label = nameCounts.get(sourceKey(s.projectId, s.name)) > 1
      ? s.name + ' (EMS #' + s.eventId + ')' : s.name;
    groups.get(s.projectId).append(new Option(label, sourceKey(s.projectId, s.eventId)));
  }
  const connectedSource = state.linked ? state.source || (sources.length === 1 ? sources[0] : null) : null;
  const fixed = settings ? sourceKey(settings.projectId, settings.emsEventId) :
    connectedSource ? sourceKey(connectedSource.projectId, connectedSource.eventId) : '';
  if (fixed && !keys.has(fixed)) select.add(new Option('Sumber tersimpan belum tersedia', fixed));
  select.value = fixed;
  el('setup-source-help').textContent = fixed && !keys.has(fixed) ? 'Periksa izin sumber di EMS sebelum mengubah akses PIC.' :
    fixed ? 'Sumber ini terhubung ke event CRM ini.' : state.linked ? 'Sumber yang terhubung belum dapat diakses. Periksa izin sumber di EMS.' :
      sources.length ? '' : 'Belum ada sumber untuk kantor ini. Periksa hubungan proyek PMS dan event EMS serta izin sumbernya.';
  const people = new Map(pics.map(p => [p.userId, p]));
  const assigned = new Set(settings?.picUserIds || []);
  for (const id of assigned) if (!people.has(id)) people.set(id, { userId: id, name: 'PIC sebelumnya (akun tidak tersedia)' });
  const names = new Map();
  for (const person of people.values()) names.set(person.name, (names.get(person.name) || 0) + 1);
  const list = el('setup-pic-list'); list.replaceChildren();
  for (const p of people.values()) {
    const label = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox'; box.value = String(p.userId); box.checked = assigned.has(p.userId);
    label.append(box, names.get(p.name) > 1 ? p.name + ' · ' + (p.email || '#' + p.userId) : p.name);
    list.append(label);
  }
  el('setup-pic-help').textContent = people.size ? 'Hilangkan centang dan simpan untuk mencabut akses PIC pada event ini.' :
    'Belum ada PIC yang ditugaskan. Tambahkan PIC di bagian PIC event di CRM.';
  if (state.setupOnly || !settings && !state.sources.length) el('setup').open = true;
  if (settings && !state.linked) {
    const approved = state.sources.find(s => sourceKey(s.projectId, s.eventId) === fixed);
    state.linked = true;
    state.source = approved || null;
    showLinkedSource();
    if (!approved && !state.setupOnly) message('Sumber peserta sudah diatur. Akun ini belum bisa melihat peserta dari sumber tersebut.');
  }
}
async function start() {
  const hadSetupAccess = !el('setup').hidden;
  setup = null; el('setup').hidden = true;
  state.busy = true; state.sources = []; state.source = null; state.linked = false; state.setupOnly = false;
  el('source').hidden = false;
  contactLinks.clear(); resetPreview(); showLinkedSource();
  el('retry-sources').hidden = true;
  el('ems').replaceChildren(new Option('Pilih event EMS', ''));
  message('Memuat pilihan event EMS…');
  try {
    state.session = await api('/api/session');
    const query = new URLSearchParams({ crmClientId: clientId, crmEventId: String(crmEventId) });
    const [sourceResult, setupResult] = await Promise.allSettled([
      api('/api/data-sync/crm-sources?' + query), api('/api/data-sync/crm-setup?' + query)
    ]);
    if (sourceResult.status === 'fulfilled') showSources(sourceResult.value);
    if (setupResult.status === 'fulfilled') renderSetup(setupResult.value);
    else if ([403, 404].includes(setupResult.reason?.status)) {
      setup = null; el('setup').hidden = true;
    } else {
      if (hadSetupAccess) {
        el('setup').hidden = false;
        el('setup-form').hidden = true;
        el('setup-retry').hidden = false;
        setupMessage('Pengaturan belum dapat dimuat. Coba lagi.', 'error');
      } else {
        // An unavailable optional administration view must not interrupt the participant workflow.
        el('retry-sources').hidden = false;
      }
      setup = null;
    }
    if (sourceResult.status === 'rejected' && !state.setupOnly) throw sourceResult.reason;
  } catch (err) { message(err.message, 'error'); el('retry-sources').hidden = false; }
  finally { state.busy = false; controls(); }
}
el('setup-retry').onclick = () => { setupMessage(''); start(); };
el('setup-form').onchange = () => { setupMessage(''); setupControls(); };
el('setup-form').onsubmit = async event => {
  event.preventDefault();
  if (!setup || el('setup-save').disabled) return;
  const [projectId, emsEventId] = el('setup-source').value.split('/').map(Number);
  const picUserIds = pickedPics(), expectedVersion = setup.settings?.version || 0;
  state.busy = true; resetPreview(); signal('busy', { busy: true });
  setupMessage('Menyimpan pengaturan…');
  try {
    const result = await api('/api/data-sync/crm-setup', { crmClientId: clientId, crmEventId, projectId, emsEventId, picUserIds, expectedVersion });
    checkCompany(result);
    if (result.eventId !== crmEventId || result.settings?.projectId !== projectId || result.settings.emsEventId !== emsEventId ||
        !validId(result.settings.version) || !Array.isArray(result.settings.picUserIds) ||
        result.settings.picUserIds.length !== picUserIds.length || picUserIds.some(id => !result.settings.picUserIds.includes(id))) {
      throw new Error('Hasil penyimpanan belum bisa dipastikan. Muat ulang pengaturan.');
    }
    setupMessage(picUserIds.length ? 'Pengaturan tersimpan. PIC yang dipilih dapat menarik peserta dari sumber ini.' :
      'Pengaturan tersimpan. Akses sinkronisasi PIC untuk event ini telah dikosongkan.', 'success');
    await start();
  } catch (error) {
    setupMessage(error.message, 'error');
    el('setup-retry').hidden = false;
    if (error.status === 403) el('setup-form').hidden = true;
  } finally { state.busy = false; controls(); signal('busy', { busy: false }); }
};
function addRows() {
  const fragment = document.createDocumentFragment();
  const next = Math.min(state.shown + 50, state.rows.length);
  for (const row of state.rows.slice(state.shown, next)) {
    const tr = document.createElement('tr');
    for (const text of [row.name, row.status, row.attendance]) {
      const td = document.createElement('td'); td.textContent = text || '—'; tr.append(td);
    }
    fragment.append(tr);
  }
  el('participants').append(fragment);
  state.shown = next;
  el('more').hidden = next >= state.rows.length;
}
function countText(counts = {}) {
  const names = { created: 'baru', updated: 'diperbarui', linked: 'ditautkan', noOp: 'sudah sesuai', skipped: 'dilewati', sourceRegisteredAtUpdates: 'waktu registrasi diselaraskan' };
  return Object.entries(names).filter(([key]) => Number.isFinite(counts[key]))
    .map(([key, text]) => counts[key] + ' ' + text).join(' · ');
}
function renderReview(result) {
  state.rows = result.ems.participants;
  state.shown = 0;
  el('participants').replaceChildren();
  addRows();
  const counts = countText(result.crm.counts);
  el('counts').textContent = state.rows.length + ' peserta dari ' + state.source.name + (counts ? ' · ' + counts : '');
  el('conflicts').replaceChildren();
  for (const conflict of result.crm.conflicts || []) {
    const p = document.createElement('p'); p.textContent = conflict.message || 'Periksa data peserta ini.'; el('conflicts').append(p);
  }
  for (const candidate of result.crm.candidates || []) {
    const key = candidate.sourcePersonKey;
    if (!key || !(result.crm.conflicts || []).some(c => c.sourcePersonKey === key && c.code === 'CONTACT_MATCH_REQUIRES_LINK')) continue;
    const label = document.createElement('label');
    label.textContent = 'Kontak CRM untuk ' + (candidate.email || 'peserta ini');
    const select = document.createElement('select'); select.add(new Option('Pilih kontak', ''));
    for (const contact of candidate.contacts || []) {
      if (contact.active !== false) select.add(new Option([contact.name, contact.email].filter(Boolean).join(' · '), contact.id));
    }
    select.value = String(contactLinks.get(key) || '');
    select.onchange = () => {
      if (select.value) contactLinks.set(key, Number(select.value)); else contactLinks.delete(key);
      state.preview = null; controls(); message('Klik Preview peserta untuk memeriksa pilihan kontak.');
    };
    label.append(select); el('conflicts').append(label);
  }
  el('review').hidden = false;
  el('review-heading').focus();
}
el('retry-sources').onclick = start;
el('ems').onchange = () => {
  if (state.linked) return;
  state.source = state.sources.find(item => item.projectId + '/' + item.eventId === el('ems').value) || null;
  contactLinks.clear(); resetPreview(); message('');
};
el('more').onclick = addRows;
el('source').onsubmit = async event => {
  event.preventDefault();
  if (state.setupOnly || state.busy || state.jobId || !state.source) return;
  state.busy = true; resetPreview(); message('Memeriksa peserta EMS…');
  const source = state.source;
  try {
    const result = await api('/api/data-sync/preview', {
      projectId: source.projectId, crmEntry: { clientId, eventId: crmEventId },
      ems: { targetEventId: source.eventId, clientAccountId: source.clientAccountId ?? null },
      crm: { targetEventId: crmEventId, clientCompanyId: source.crmClientCompanyId ?? null },
      contactLinks: Array.from(contactLinks, ([sourcePersonKey, contactId]) => ({ sourcePersonKey, contactId }))
    });
    checkCompany(result);
    if (Number(result.crm.eventId) !== crmEventId || Number(result.ems.eventId) !== source.eventId ||
        Number(result.project.id) !== source.projectId || !Array.isArray(result.ems.participants) ||
        result.ems.registrationCount !== result.ems.participants.length) throw new Error('Daftar peserta belum bisa diverifikasi. Muat ulang event dan coba lagi.');
    state.preview = result; renderReview(result);
    message(!state.rows.length ? 'Belum ada peserta di sumber EMS ini. Periksa pilihan event atau ulangi pratinjau setelah peserta mendaftar.' :
      result.canApply ? '' : 'Periksa data yang ditandai lalu ulangi pratinjau.');
    expiryTimer = setTimeout(() => { state.preview = null; controls(); message('Pratinjau kedaluwarsa. Klik Preview peserta lagi.'); }, Math.max(0, Date.parse(result.expiresAt) - Date.now()));
  } catch (err) { message(err.message, 'error'); }
  finally { state.busy = false; controls(); }
};
async function watch(job) {
  const id = state.jobId;
  while (['QUEUED', 'RUNNING'].includes(job.status)) {
    message('Sync sedang berjalan…');
    await new Promise(resolve => setTimeout(resolve, 1200));
    job = await api('/api/data-sync/jobs/' + encodeURIComponent(id));
    if (job.id !== id) throw new Error('Status sync belum dapat dipastikan.');
  }
  state.jobId = null;
  if (job.status !== 'SUCCEEDED') throw new Error(job.message || 'Sync belum selesai. Periksa ulang pratinjau.');
  if (Number(job.result?.crm?.eventId) !== crmEventId || Number(job.result?.ems?.eventId) !== state.source?.eventId ||
      Number(job.result?.pms?.projectId) !== state.source?.projectId) throw new Error('Hasil sync belum dapat dicocokkan dengan event ini.');
  state.linked = true; showLinkedSource();
  const summary = countText(job.result.crm.counts);
  message('Sync selesai.' + (summary ? ' ' + summary + '.' : ''), 'success');
  signal('completed');
}
async function runJob(resume) {
  if (state.busy || (resume ? !state.jobId : el('apply').disabled)) return;
  state.busy = true; signal('busy', { busy: true }); controls();
  el('retry-job').hidden = true;
  const token = state.preview?.previewToken;
  resetPreview(); message('Memeriksa hasil sync…');
  try {
    const job = resume ? await api('/api/data-sync/jobs/' + encodeURIComponent(state.jobId)) :
      await api('/api/data-sync/apply', { previewToken: token });
    if (!job?.id || (resume && job.id !== state.jobId)) throw new Error('Hasil sync belum dapat dipastikan. Periksa daftar peserta sebelum mencoba lagi.');
    state.jobId = job.id; await watch(job);
  } catch (err) { message(err.message, 'error'); el('retry-job').hidden = !state.jobId; }
  finally { state.busy = false; controls(); signal('busy', { busy: false }); }
}
el('apply').onclick = () => runJob(false);
el('retry-job').onclick = () => runJob(true);
start();
