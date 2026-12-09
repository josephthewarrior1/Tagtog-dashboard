'use strict';

const el = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const clientId = params.get('crmClientId');
const crmEventId = Number(params.get('crmEventId'));
const parentOrigin = document.querySelector('meta[name="crm-parent-origin"]').content;
const state = { session: null, options: null, preview: null, rows: [], shown: 0, busy: false, jobId: null };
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
  el('project').disabled = state.busy || !!state.jobId;
  el('ems').disabled = !state.options || state.busy || !!state.jobId;
  el('preview').disabled = el('ems').disabled || !el('ems').value;
  el('apply').disabled = state.busy || !!state.jobId || !state.preview?.canApply ||
    !(Date.parse(state.preview.expiresAt) > Date.now());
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
  if (!response.ok) throw new Error(result?.error?.message || result?.message || 'Permintaan gagal. Buka kembali menu sync untuk mencoba lagi.');
  if (!result) throw new Error('Jawaban aplikasi belum lengkap. Coba lagi.');
  return result;
}
function checkCompany(result) {
  if (result.companyId !== state.session.user.company.id) throw new Error('Kantor aktif berubah. Buka kembali event dari CRM.');
}
async function loadOptions(projectId) {
  state.options = null;
  contactLinks.clear();
  resetPreview();
  el('ems').replaceChildren(new Option('Pilih event EMS', ''));
  if (!projectId) { message('Pilih proyek PMS untuk memuat event EMS.'); return; }
  const options = await api('/api/data-sync/options?projectId=' + encodeURIComponent(projectId));
  checkCompany(options);
  const allowedCrm = options.crmLink ? Number(options.crmLink.eventId) === crmEventId :
    options.crmEvents.some(event => Number(event.id) === crmEventId);
  if (Number(options.project.id) !== Number(projectId) || !allowedCrm) throw new Error('Proyek ini tidak dapat digunakan dengan event CRM tersebut.');
  const writable = options.emsScope === 'WORKSPACE' ? options.emsCanSyncCrm :
    options.emsAccount?.writable && options.emsAccount.memberRole === 'CLIENT_ADMIN';
  if (!writable) throw new Error('Akun ini belum memiliki izin untuk menarik peserta dari EMS pada proyek ini.');
  const events = options.emsEvents.filter(event => !options.emsLink || Number(event.id) === Number(options.emsLink.eventId));
  for (const event of events) el('ems').add(new Option(event.name || 'Event EMS #' + event.id, event.id));
  if (options.emsLink && events.length) el('ems').value = String(options.emsLink.eventId);
  state.options = options;
  message(events.length ? '' : 'Belum ada event EMS yang tersedia untuk proyek ini.');
}
async function start() {
  state.busy = true;
  try {
    state.session = await api('/api/session');
    const query = new URLSearchParams({ crmClientId: clientId, crmEventId: String(crmEventId) });
    const entry = await api('/api/data-sync/crm-context?' + query);
    checkCompany(entry);
    if (entry.clientId !== clientId || Number(entry.eventId) !== crmEventId) throw new Error('Event CRM berubah. Buka kembali menu sync dari event tujuan.');
    el('destination').textContent = 'Event CRM tujuan · ' + (entry.event?.name || '#' + crmEventId);
    el('destination').hidden = false;
    if (entry.projectId) await loadOptions(entry.projectId);
    else {
      const projects = await api('/api/data-sync/projects');
      el('project').replaceChildren(new Option('Pilih proyek PMS', ''));
      for (const project of projects) {
        if (!project.links?.crm?.eventId || Number(project.links.crm.eventId) === crmEventId)
          el('project').add(new Option(project.name || 'Proyek #' + project.id, project.id));
      }
      el('project-field').hidden = false;
      message('Pilih proyek PMS yang terhubung ke event ini.');
    }
  } catch (err) { message(err.message, 'error'); }
  finally { state.busy = false; controls(); }
}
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
  el('counts').textContent = state.rows.length + ' peserta' + (counts ? ' · ' + counts : '');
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
el('project').onchange = async () => {
  state.busy = true; controls();
  try { await loadOptions(el('project').value); }
  catch (err) { message(err.message, 'error'); }
  finally { state.busy = false; controls(); }
};
el('ems').onchange = () => { contactLinks.clear(); resetPreview(); message(''); };
el('more').onclick = addRows;
el('source').onsubmit = async event => {
  event.preventDefault();
  if (state.busy || state.jobId || !el('ems').value) return;
  state.busy = true; resetPreview(); message('Memeriksa peserta EMS…');
  const opts = state.options, target = Number(el('ems').value);
  try {
    const result = await api('/api/data-sync/preview', {
      projectId: opts.project.id, crmEntry: { clientId, eventId: crmEventId },
      ems: { targetEventId: target, clientAccountId: opts.emsScope === 'WORKSPACE' ? null : opts.emsAccount.id },
      crm: { targetEventId: crmEventId, clientCompanyId: opts.crmLink?.crmClientCompanyId || null },
      contactLinks: Array.from(contactLinks, ([sourcePersonKey, contactId]) => ({ sourcePersonKey, contactId }))
    });
    checkCompany(result);
    if (Number(result.crm.eventId) !== crmEventId || Number(result.ems.eventId) !== target ||
        Number(result.project.id) !== Number(opts.project.id) || !Array.isArray(result.ems.participants) ||
        result.ems.registrationCount !== result.ems.participants.length) throw new Error('Daftar peserta belum bisa diverifikasi. Muat ulang event dan coba lagi.');
    state.preview = result; renderReview(result);
    message(result.canApply ? '' : 'Periksa data yang ditandai lalu ulangi pratinjau.');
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
  if (Number(job.result?.crm?.eventId) !== crmEventId || Number(job.result?.ems?.eventId) !== Number(el('ems').value) ||
      Number(job.result?.pms?.projectId) !== Number(state.options.project.id)) throw new Error('Hasil sync belum dapat dicocokkan dengan event ini.');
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
