'use strict';

const el = id => document.getElementById(id);
const clientId = new URLSearchParams(location.search).get('crmClientId');
const parentOrigin = document.querySelector('meta[name="crm-parent-origin"]').content;
const prefix = 'tagtog.crm-project-import.';
const validId = value => Number.isSafeInteger(value) && value > 0;
const counter = new Map([['CREATE', 'created'], ['UPDATE', 'updated'], ['EXISTING', 'existing']]);
let started = false;

function notify(type, details = {}) {
  if (window.parent !== window) window.parent.postMessage({ type: prefix + type, ...details }, parentOrigin);
}
function status(title, detail, error = false) {
  el('headline').textContent = title;
  el('notice').textContent = detail;
  el('notice').dataset.kind = error ? 'error' : '';
}
function issue(title, reason, count = 1) {
  const row = document.createElement('li'), label = document.createElement('strong');
  label.textContent = title;
  row.append(label, reason);
  el('errors').append(row);
  el('review').hidden = false;
  el('issues').textContent = String(Number(el('issues').textContent) + count);
  el('issues').dataset.warning = 'true';
}
async function api(path, body, csrf) {
  const init = { credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(60000) };
  if (body) {
    init.method = 'POST';
    init.headers['Content-Type'] = 'application/json';
    init.headers['X-CSRF-Token'] = csrf;
    init.body = JSON.stringify(body);
  }
  let response;
  try { response = await fetch('/api/project-import/' + path, init); }
  catch { throw new Error('Koneksi terputus. Periksa daftar event sebelum mencoba lagi.'); }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data?.error?.message;
    const reason = {
      401: 'Sesi berakhir. Masuk kembali ke TAGTOG.',
      403: 'Akses ditolak. Periksa izin impor CRM dan paket PMS kantor.',
      404: 'Proyek tidak ditemukan di PMS.',
      409: 'Data berbeda dengan event CRM. Periksa hubungan proyek atau perubahan di CRM.',
      410: 'Daftar proyek kedaluwarsa. Jalankan sinkronisasi lagi.',
      422: 'Periksa nama, tanggal, dan Add-on proyek di PMS.',
      429: 'Terlalu banyak permintaan. Tunggu sebentar, lalu coba lagi.',
    }[response.status] || 'Hasil sinkronisasi belum dapat dipastikan. Periksa daftar event sebelum mencoba lagi.';
    const error = new Error(typeof detail === 'string' && /^(Proyek|Data event|Event CRM|Nama sudah|Beberapa proyek|Hubungan event|Paket kantor|Akun CRM|Periksa nama)/.test(detail) ? detail : reason);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function run() {
  notify('busy', {busy:true});
  let checked = 0, total = 0;
  const events = new Set();
  try {
    status('Membaca proyek PMS', 'Mencari proyek dengan Add-on yang dapat Anda akses…');
    const data = await api('projects?crmClientId=' + encodeURIComponent(clientId));
    if (!validId(data?.companyId) || !data.csrfToken || !data.batchToken || !Array.isArray(data.projects)
        || !Number.isSafeInteger(data.invalidCount) || data.invalidCount < 0 ||
        data.projects.some(p => !validId(p?.id) || typeof p.name !== 'string' || !p.name.trim() ||
          typeof p.addOn !== 'string' || !p.addOn.trim() || p.addOn.trim() === '-') ||
        new Set(data.projects.map(p => p.id)).size !== data.projects.length) {
      throw new Error('Daftar proyek tidak valid. Muat ulang CRM dan coba lagi.');
    }
    total = data.projects.length;
    if (!total && !data.invalidCount) {
      status('Belum ada proyek yang bisa disinkronkan', 'Pastikan Add-on sudah disimpan di PMS dan Anda memiliki akses ke proyek tersebut.');
      return;
    }
    el('totals').hidden = false;
    if (data.invalidCount) issue(data.invalidCount + ' proyek belum lengkap', 'Periksa nama dan tanggal di PMS.', data.invalidCount);
    el('progress').max = total || 1;
    el('progress').value = 0;
    el('progress').hidden = !total;
    for (const project of data.projects) {
      status('Memeriksa proyek ' + (checked + 1) + ' dari ' + total, project.name);
      try {
        const result = await api('sync', {batchToken:data.batchToken, projectId:project.id}, data.csrfToken);
        if (result?.companyId !== data.companyId || result.projectId !== project.id || result.destination !== 'AUTO' ||
            !validId(result.eventId) || !counter.has(result.action)) {
          throw new Error('Hasil tidak sesuai dengan proyek. Periksa daftar event di CRM.');
        }
        events.add(result.eventId);
        const metric = el(counter.get(result.action));
        metric.textContent = String(Number(metric.textContent) + 1);
      } catch (error) {
        if (![404, 409, 422].includes(error.status)) throw error;
        issue(project.name, error.message);
      }
      el('progress').value = ++checked;
    }
    const review = !el('review').hidden;
    el('review').open = review;
    status(review ? 'Ada proyek yang perlu dicek' : 'Sinkronisasi selesai',
      (total + data.invalidCount) + ' proyek dengan Add-on diperiksa. ' + events.size +
      ' event berbeda di CRM. Peserta EMS belum ditarik.');
    el('next').hidden = events.size === 0;
  } catch (err) {
    status('Sinkronisasi terhenti', (total ? checked + ' dari ' + total + ' proyek selesai diperiksa. ' : '') + err.message, true);
  } finally {
    el('progress').hidden = true;
    notify('busy', {busy:false});
    notify('batch-completed');
  }
}

// Opening a URL or reloading this frame never authorizes a write. Only the CRM
// dialog created by the user's button sends start, once per click.
if (window.parent !== window && clientId) {
  window.addEventListener('message', event => {
    if (started || event.origin !== parentOrigin || event.source !== window.parent) return;
    if (event.data?.type === prefix + 'hello') notify('ready');
    if (event.data?.type === prefix + 'start') {
      started = true;
      void run();
    }
  });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(([entry]) => notify('resize', {height:Math.ceil(entry.target.getBoundingClientRect().height)})).observe(document.querySelector('main'));
  }
  notify('ready');
}
