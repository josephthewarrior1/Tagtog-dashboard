'use strict';

const el = id => document.getElementById(id);
const clientId = new URLSearchParams(location.search).get('crmClientId');
const parentOrigin = document.querySelector('meta[name="crm-parent-origin"]').content;
const dateFormat = new Intl.DateTimeFormat('id-ID', { dateStyle: 'long', timeZone: 'UTC' });
const databaseNames = { COMPANY: 'Database Perusahaan', PARTICIPANT: 'Database Peserta' };
const validId = value => Number.isSafeInteger(value) && value > 0;
const validAddOn = value => typeof value === 'string' && value.trim() !== '' && value.trim() !== '-';
const state = { companyId: null, csrfToken: null, projects: new Map(), preview: null, busy: false, completed: false };
let expiryTimer;

function notify(type, details) {
  if (window.parent !== window) window.parent.postMessage({ type: 'tagtog.crm-project-import.' + type, ...details }, parentOrigin);
}
function message(text, kind = '') {
  el('notice').textContent = text;
  el('notice').dataset.kind = kind;
}
function selectedProject() {
  return state.projects.get(Number(el('project').value));
}
function controls() {
  const locked = state.busy || state.completed;
  el('project').disabled = locked || !state.projects.size;
  el('database').disabled = locked || !selectedProject();
  el('preview').disabled = locked || !selectedProject() || !Object.hasOwn(databaseNames, el('database').value);
  el('apply').disabled = locked || !state.preview || Date.parse(state.preview.expiresAt) <= Date.now();
  el('reload').disabled = locked;
}
function resetPreview() {
  clearTimeout(expiryTimer);
  state.preview = null;
  el('review').hidden = true;
  controls();
}
function displayDate(value) {
  if (value === null) return 'Belum diisi di PMS';
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Tanggal proyek PMS tidak valid.');
  const date = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error('Tanggal proyek PMS tidak valid.');
  return dateFormat.format(date);
}
async function api(path, body) {
  const init = { credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) };
  if (body) {
    init.method = 'POST';
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
    init.headers['X-CSRF-Token'] = state.csrfToken;
  }
  let response;
  try { response = await fetch('/api/project-import/' + path, init); }
  catch { throw new Error('Koneksi ke TAGTOG terputus. Periksa koneksi Anda.'); }
  const data = await response.json().catch(() => null);
  const detail = data?.error?.message || data?.message;
  if (response.status === 401 || response.status === 403) {
    state.csrfToken = null;
    state.projects.clear();
    el('project').replaceChildren(new Option('Pilih proyek', ''));
    el('database').value = '';
    el('reload').hidden = false;
    if (response.status === 401) throw new Error('Sesi TAGTOG berakhir. Masuk kembali melalui TAGTOG, lalu buka CRM.');
    throw new Error(detail || 'Periksa izin impor di CRM dan paket PMS kantor Anda.');
  }
  if (!response.ok) throw new Error(detail || 'Permintaan gagal. Coba lagi.');
  if (!data) throw new Error('Jawaban aplikasi belum lengkap.');
  return data;
}

async function loadProjects() {
  if (state.busy || state.completed) return;
  state.busy = true;
  state.projects.clear();
  state.companyId = state.csrfToken = null;
  el('project').replaceChildren(new Option('Pilih proyek', ''));
  el('database').value = '';
  el('reload').hidden = true;
  resetPreview();
  message('Memuat proyek PMS…');
  try {
    const data = await api('projects?crmClientId=' + encodeURIComponent(clientId));
    if (!validId(data.companyId) || typeof data.csrfToken !== 'string' || !data.csrfToken || !Array.isArray(data.projects)) {
      throw new Error('Daftar proyek PMS belum dapat diverifikasi.');
    }
    const projects = new Map();
    for (const project of data.projects) {
      if (!validId(project?.id) || typeof project.name !== 'string' || !project.name.trim() ||
          !validAddOn(project.addOn) || projects.has(project.id)) {
        throw new Error('Daftar proyek PMS belum dapat diverifikasi.');
      }
      projects.set(project.id, project);
    }
    state.companyId = data.companyId;
    state.csrfToken = data.csrfToken;
    state.projects = projects;
    for (const project of projects.values()) {
      el('project').add(new Option([project.name, project.addOn, '#' + project.id].join(' · '), String(project.id)));
    }
    message(projects.size ? '' : 'Belum ada proyek PMS dengan add-on yang dapat Anda akses. Pilih dan simpan add-on pada proyek di PMS, lalu muat ulang. Jika add-on sudah ada, minta Admin PMS memeriksa akses Anda ke proyek tersebut.');
    el('reload').hidden = projects.size > 0;
  } catch (err) {
    message(err.message, 'error');
    el('reload').hidden = false;
  } finally {
    state.busy = false;
    controls();
  }
}

el('project-form').onchange = () => { resetPreview(); message(''); };
el('reload').onclick = loadProjects;
el('project-form').onsubmit = async event => {
  event.preventDefault();
  if (el('preview').disabled) return;
  const projectId = selectedProject().id, destination = el('database').value;
  state.busy = true;
  resetPreview();
  message('Memeriksa proyek dan event CRM…');
  try {
    const data = await api('preview', { crmClientId: clientId, projectId, destination });
    const project = data.project;
    if (data.companyId !== state.companyId || project?.id !== projectId || data.destination !== destination ||
        typeof project.name !== 'string' || !project.name.trim() || !validAddOn(project.addOn) || !['CREATE', 'UPDATE', 'EXISTING'].includes(data.action) ||
        (data.action !== 'CREATE' && !validId(data.eventId)) || typeof data.previewToken !== 'string' || !data.previewToken ||
        !(Date.parse(data.expiresAt) > Date.now())) throw new Error('Pratinjau belum dapat diverifikasi. Tinjau kembali proyek.');
    el('project-name').textContent = project.name;
    el('date-start').textContent = displayDate(project.dateStart);
    el('date-end').textContent = displayDate(project.dateEnd);
    el('project-addon').textContent = project.addOn;
    el('database-name').textContent = databaseNames[destination];
    const actions = {
      CREATE: ['Proyek ini akan menjadi event baru di CRM.', 'Buat event CRM'],
      UPDATE: ['Data proyek dan add-on di event CRM #' + data.eventId + ' akan diperbarui dari PMS.', 'Perbarui event CRM'],
      EXISTING: ['Proyek ini sudah terhubung ke event CRM #' + data.eventId + ' dan datanya sudah sesuai.', 'Buka event CRM'],
    };
    [el('action').textContent, el('apply').textContent] = actions[data.action];
    state.preview = data;
    el('review').hidden = false;
    el('review-title').focus();
    message('');
    expiryTimer = setTimeout(() => {
      resetPreview();
      message('Pratinjau kedaluwarsa. Tinjau kembali proyek sebelum konfirmasi.');
    }, Date.parse(data.expiresAt) - Date.now());
  } catch (err) {
    message(err.message, 'error');
  } finally {
    state.busy = false;
    controls();
  }
};

el('apply').onclick = async () => {
  if (el('apply').disabled) return;
  const preview = state.preview;
  state.busy = true;
  resetPreview();
  notify('busy', { busy: true });
  message('Memastikan hasil impor di CRM…');
  try {
    const result = await api('apply', { previewToken: preview.previewToken });
    if (result.companyId !== state.companyId || result.projectId !== preview.project.id || result.destination !== preview.destination ||
        (result.action !== preview.action && result.action !== 'EXISTING') ||
        !validId(result.eventId) || (preview.action !== 'CREATE' && result.eventId !== preview.eventId)) {
      throw new Error('Hasil impor belum dapat dicocokkan dengan proyek ini.');
    }
    state.completed = true;
    message('Event CRM #' + result.eventId + ' siap dibuka.', 'success');
    notify('completed', { crmEventId: result.eventId });
  } catch (err) {
    message(err.message + ' Tinjau kembali proyek untuk memeriksa hasilnya.', 'error');
  } finally {
    state.busy = false;
    controls();
    notify('busy', { busy: false });
  }
};

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(([entry]) => notify('resize', { height: Math.ceil(entry.target.getBoundingClientRect().height) })).observe(document.querySelector('main'));
}
void loadProjects();
