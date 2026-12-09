'use strict';

const el = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const clientId = params.get('crmClientId');
const crmEventId = Number(params.get('crmEventId'));
const parentOrigin = document.querySelector('meta[name="crm-parent-origin"]').content;
const state = { session: null, sources: [], source: null, linked: false, preview: null, rows: [], shown: 0, busy: false, jobId: null };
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
  el('preview').disabled = !state.source || state.busy || !!state.jobId;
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
function showLinkedSource() {
  el('source-picker').hidden = state.linked;
  el('linked-source').hidden = !state.linked;
  el('source-name').textContent = state.source?.name || 'Sumber belum tersedia';
}
function showSources(result) {
  checkCompany(result);
  if (result.eventId !== crmEventId || !Array.isArray(result.sources) || typeof result.linked !== 'boolean'
      || (result.linked && result.sources.length > 1)) throw new Error('Sumber peserta belum dapat dicocokkan dengan event CRM ini.');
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
  el('destination').textContent = 'Event CRM tujuan · ' + (result.eventName || '#' + crmEventId);
  el('destination').hidden = false;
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
    message(state.linked ? 'Sumber EMS untuk event ini belum tersedia bagi akunmu. Minta admin kantor memeriksa izin sync pada event EMS yang terhubung.' :
      'Belum ada event EMS yang bisa kamu pilih. Minta admin kantor memeriksa izin sync dan hubungan proyek PMS dengan event EMS.');
    el('retry-sources').hidden = false;
  }
}
async function start() {
  state.busy = true; state.sources = []; state.source = null; state.linked = false;
  contactLinks.clear(); resetPreview(); showLinkedSource();
  el('retry-sources').hidden = true;
  el('ems').replaceChildren(new Option('Pilih event EMS', ''));
  message('Memuat pilihan event EMS…');
  try {
    state.session = await api('/api/session');
    const query = new URLSearchParams({ crmClientId: clientId, crmEventId: String(crmEventId) });
    showSources(await api('/api/data-sync/crm-sources?' + query));
  } catch (err) { message(err.message, 'error'); el('retry-sources').hidden = false; }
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
  if (state.busy || state.jobId || !state.source) return;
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
