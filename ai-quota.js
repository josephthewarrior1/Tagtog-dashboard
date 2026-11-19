(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const state = { session: null, provider: null, companies: [], users: [], companyId: '', company: null, history: [], tab: 'quota', busy: false, member: null, review: null, returnFocus: null, reviewReturnFocus: null };
  const integerFormat = new Intl.NumberFormat('id-ID');
  const dateFormat = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const monthFormat = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', month: 'long', year: 'numeric' });
  const historyStatuses = {
    RESERVED: ['Dicadangkan', ''], DISPATCHING: ['Sedang diproses', ''], SETTLED: ['Selesai', 'active'],
    UNKNOWN: ['Perlu diperiksa', 'review'], RELEASED: ['Reservasi dilepas', 'inactive'], OVERRUN: ['Melebihi reservasi', 'overrun']
  };
  const knownErrors = {
    REVISION_CONFLICT: 'Pengaturan sudah berubah. Muat ulang sebelum menyimpan kembali.',
    AI_REVISION_CONFLICT: 'Pengaturan sudah berubah. Muat ulang sebelum menyimpan kembali.',
    INVALID_COMPANY: 'Company ini tidak tersedia. Muat ulang daftar company.',
    USER_COMPANY_MISMATCH: 'Akun sudah tidak berada di company ini. Muat ulang daftar anggota.',
    API_KEY_REQUIRED: 'Pasang API key sebelum mengaktifkan koneksi bot.',
    INVALID_API_KEY: 'API key belum valid. Periksa key bot lalu masukkan kembali.',
    AI_CONFIG_INVALID: 'Pengaturan belum valid. Periksa batas token dan koneksi bot.',
    AI_PROVIDER_UNAVAILABLE: 'Koneksi bot belum tersedia. Coba muat ulang pengaturan.',
    PROVIDER_NOT_CONFIGURED: 'Koneksi ke bot PMS belum siap. Buka Koneksi bot, pasang token akses server, atur reservasi, lalu aktifkan koneksinya.',
    INVALID_PROVIDER: 'Pengaturan bot belum valid. Periksa token akses server bot dan nilai reservasinya.',
    ENDPOINT_NOT_ALLOWED: 'Endpoint bot belum diizinkan oleh konfigurasi TAGTOG. Hubungi pengelola server.',
    INVALID_INPUT: 'Nilai pengaturan belum valid. Periksa batas token dan isian yang diwajibkan.',
    AI_COMPANY: 'Company tidak ditemukan. Muat ulang daftar company.',
    AI_MEMBER_SCOPE: 'Akun bukan anggota company yang dipilih. Muat ulang daftar anggota.',
    AI_REVIEW_ID: 'Identitas pemeriksaan tidak valid. Muat ulang riwayat pemakaian.',
    REQUEST_CONFLICT: 'Status atau identitas permintaan sudah berubah. Muat ulang riwayat sebelum memeriksa kembali.',
    RECONCILIATION_REQUIRED: 'Pemakaian sebelumnya perlu diperiksa. Buka Riwayat pemakaian untuk melanjutkan pemeriksaan.',
    INVALID_USAGE: 'Jumlah token aktual tidak cocok dengan laporan pemakaian. Periksa input, output, dan total token.',
    REQUEST_NOT_FOUND: 'Permintaan tidak ditemukan. Muat ulang riwayat pemakaian.',
    AI_UNCONFIGURED: 'Pengaturan AI di server TAGTOG belum disiapkan. Hubungi pengelola server.',
    VAULT_UNAVAILABLE: 'Token akses server bot belum dapat dibaca oleh TAGTOG. Hubungi pengelola server.',
    LEDGER_BUSY: 'Pencatatan pemakaian sedang sibuk. Muat ulang untuk memeriksa pengaturan terbaru.'
  };

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (value === false || value == null) continue;
      if (name === 'class') node.className = value;
      else if (name === 'value') node.value = String(value);
      else node.setAttribute(name, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
  }
  const number = value => Number.isSafeInteger(value) && value >= 0 ? integerFormat.format(value) : '—';
  const safeId = value => {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result <= 0) throw new Error('Identitas akun atau company tidak valid. Muat ulang halaman.');
    return result;
  };
  const nameOf = user => user.fullName || user.name || user.email || `Akun ${user.id}`;
  const badge = (text, kind = '') => element('span', { class: `badge ${kind}` }, text);
  const dateText = value => value && Number.isFinite(new Date(value).getTime()) ? `${dateFormat.format(new Date(value))} WIB` : '—';
  function numericValue(selector, minimum = 0) {
    const raw = $(selector).value.trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) throw new Error('Batas token harus berupa bilangan bulat yang sesuai.');
    return value;
  }
  function announce(message, kind = 'success') {
    const target = $('#page-message');
    target.className = `message ${kind}`;
    target.textContent = message;
    target.hidden = false;
  }
  function errorText(error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'Permintaan memerlukan waktu terlalu lama. Muat ulang untuk memeriksa apakah perubahan sudah tersimpan.';
    if (error instanceof TypeError) return 'Koneksi ke TAGTOG terputus. Muat ulang untuk memeriksa pengaturan terbaru.';
    return error instanceof Error ? error.message : 'Permintaan belum berhasil. Coba muat ulang halaman.';
  }
  async function api(path, method = 'GET', body) {
    const mutating = method !== 'GET';
    if (mutating && !state.session?.csrfToken) throw new Error('Sesi tidak tersedia. Masuk kembali ke TAGTOG.');
    const response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', ...(mutating ? { 'Content-Type': 'application/json', 'X-CSRF-Token': state.session.csrfToken } : {}) },
      ...(mutating ? { body: JSON.stringify(body) } : {})
    });
    const data = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) {
        window.location.replace('/login?returnTo=%2Fadmin%2Fai-quota');
        throw new Error('Sesi sudah berakhir. Masuk kembali ke TAGTOG.');
      }
      const code = typeof data?.error?.code === 'string' ? data.error.code : typeof data?.code === 'string' ? data.code : '';
      const message = knownErrors[code] || (response.status === 403 ? 'Akses ditolak. Pengaturan ini hanya untuk administrator platform TAGTOG.' : response.status === 409 ? 'Permintaan belum dapat diterapkan. Muat ulang pengaturan atau riwayat sebelum mencoba kembali.' : response.status === 400 || response.status === 422 ? 'Pengaturan belum valid. Periksa nilai token dan konfigurasi bot.' : 'Permintaan belum berhasil. Muat ulang untuk memeriksa pengaturan terbaru.');
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return data;
  }
  function keyActionChanged() {
    const action = $('#key-action').value;
    const replacing = action === 'replace';
    const clearing = action === 'clear';
    $('#key-input-field').hidden = !replacing;
    $('#provider-key').disabled = state.busy || !replacing;
    $('#provider-key').required = replacing;
    $('#key-clear-field').hidden = !clearing;
    $('#confirm-clear-key').disabled = state.busy || !clearing;
    $('#confirm-clear-key').required = clearing;
    if (!replacing) $('#provider-key').value = '';
    if (!clearing) $('#confirm-clear-key').checked = false;
    if (clearing) $('#provider-enabled').checked = false;
    const minimum = $('#provider-enabled').checked ? '1' : '0';
    $('#provider-input-limit').min = minimum;
    $('#provider-output-limit').min = minimum;
  }
  function setBusy(value) {
    state.busy = value;
    $('#ai-content').setAttribute('aria-busy', String(value));
    for (const control of document.querySelectorAll('#ai-content button, #ai-content input, #ai-content select, #member-dialog button, #member-dialog input, #review-dialog button, #review-dialog input, #review-dialog select')) control.disabled = value;
    keyActionChanged();
    reviewResolutionChanged();
  }
  async function operation(task, errorTarget = null) {
    if (state.busy) return;
    setBusy(true);
    if (errorTarget) errorTarget.textContent = '';
    try { await task(); }
    catch (error) {
      const message = errorText(error);
      if (errorTarget) errorTarget.textContent = message;
      else announce(message, 'error');
    } finally { setBusy(false); }
  }
  function normalizeProvider(value) {
    if (!value || !Number.isSafeInteger(value.revision) || typeof value.enabled !== 'boolean' || typeof value.configured !== 'boolean' || value.protocol !== 'hermes-metered') throw new Error('Pengaturan koneksi belum dapat dimuat. Muat ulang halaman.');
    return { revision: value.revision, configured: value.configured, enabled: value.enabled, protocol: value.protocol, baseUrl: value.baseUrl, model: value.model, maxInputTokens: value.maxInputTokens, maxOutputTokens: value.maxOutputTokens, updatedAt: value.updatedAt };
  }
  function endpointText(value) {
    try {
      if (typeof value !== 'string' || value.length > 500) return 'Endpoint belum tersedia';
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return 'Endpoint belum tersedia';
      return url.origin + url.pathname.replace(/\/$/, '');
    } catch { return 'Endpoint belum tersedia'; }
  }
  function reservationTokens() {
    const { maxInputTokens, maxOutputTokens } = state.provider || {};
    return Number.isSafeInteger(maxInputTokens) && maxInputTokens > 0 && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxInputTokens + maxOutputTokens : 0;
  }
  function renderReadiness() {
    if (!state.provider) return;
    const provider = state.provider;
    const reservation = reservationTokens();
    const providerReady = provider.configured && provider.enabled && reservation > 0;
    $('#provider-readiness').textContent = !provider.configured ? 'Token akses belum tersimpan' : !provider.enabled ? 'Token tersimpan · Koneksi dinonaktifkan' : !reservation ? 'Reservasi per permintaan belum diatur' : 'Pengaturan koneksi diaktifkan';
    const company = state.company;
    if (!company) {
      $('#setup-summary-title').textContent = 'Gunakan bot PMS yang sudah ada';
      $('#setup-summary-copy').textContent = 'Atur koneksi TAGTOG ke bot sekali, lalu pilih company untuk membagi kuota pemakaiannya.';
      $('#company-readiness').textContent = 'Pilih company';
      $('#members-readiness').textContent = 'Pilih company';
      return;
    }
    const allMembers = members();
    const enabledMembers = allMembers.filter(user => { const policy = memberPolicy(user); return (policy ? policy.enabled === true : true) && (policy ? policy.monthlyTokenLimit : company.defaultUserTokenLimit) > 0; }).length;
    const enoughForReservation = reservation > 0 && company.usage?.remainingTokens >= reservation;
    $('#company-readiness').textContent = company.usage?.needsReview ? 'Pemakaian perlu diperiksa' : !company.enabled ? 'AI company dinonaktifkan' : company.monthlyTokenLimit === 0 ? 'AI diaktifkan · Pool 0 token' : !providerReady ? 'AI company diaktifkan · Koneksi belum siap' : !enoughForReservation ? 'Sisa pool belum cukup untuk 1 reservasi' : 'AI company diaktifkan';
    $('#members-readiness').textContent = allMembers.length ? `${number(enabledMembers)} dari ${number(allMembers.length)} akun memiliki aturan AI aktif dan batas lebih dari 0` : 'Belum ada anggota di company ini';
    $('#setup-summary-title').textContent = !providerReady ? 'Siapkan koneksi TAGTOG ke bot PMS' : company.usage?.needsReview ? 'Periksa pemakaian sebelum melanjutkan' : !company.enabled || !enoughForReservation ? 'Atur kuota untuk company ini' : !enabledMembers ? 'Atur batas untuk anggota company ini' : 'Pengaturan company sudah diaktifkan';
    $('#setup-summary-copy').textContent = reservation ? `Setiap permintaan mencadangkan ${number(reservation)} token. Sisa pool kantor dan kuota akun masing-masing perlu mencukupi reservasi ini.` : 'Atur reservasi input dan output pada Koneksi bot, lalu tentukan pool kantor serta batas standar tiap orang.';
  }
  function renderProvider() {
    const provider = state.provider;
    $('#provider-revision').value = provider.revision;
    $('#provider-enabled').checked = provider.enabled;
    $('#provider-status').replaceWith(Object.assign(badge(provider.enabled ? 'Pengaturan diaktifkan' : 'Pengaturan nonaktif', provider.enabled ? 'active' : 'inactive'), { id: 'provider-status' }));
    $('#provider-protocol').textContent = 'Hermes · pemakaian terlapor';
    $('#provider-model').textContent = typeof provider.model === 'string' ? provider.model : '—';
    $('#provider-endpoint').textContent = endpointText(provider.baseUrl);
    $('#key-state').textContent = provider.configured ? 'Sudah tersimpan' : 'Belum dipasang';
    $('#provider-input-limit').value = Number.isSafeInteger(provider.maxInputTokens) ? provider.maxInputTokens : '';
    $('#provider-output-limit').value = Number.isSafeInteger(provider.maxOutputTokens) ? provider.maxOutputTokens : '';
    $('#provider-updated').textContent = provider.updatedAt ? `Diperbarui ${dateText(provider.updatedAt)}` : 'Belum ada pengaturan tersimpan';
    $('#key-action').value = 'keep';
    $('#provider-key').value = '';
    $('#confirm-clear-key').checked = false;
    keyActionChanged();
    if (state.company) renderMembers();
    renderReadiness();
  }
  function renderCompanyOptions() {
    $('#company-select').replaceChildren(element('option', { value: '' }, 'Pilih company'), ...state.companies.map(company => element('option', { value: String(safeId(company.id)) }, `${company.name || `Company ${company.id}`}${company.status === 'ACTIVE' ? '' : ' · Tidak aktif'}`)));
    $('#company-select').value = state.companyId;
  }
  function members() { return state.users.filter(user => String(user.company?.id) === state.companyId); }
  function memberPolicy(user) { return state.company?.users?.find(policy => String(policy.iamUserId) === String(user.id)); }
  function renderMembers() {
    const allMembers = members();
    const search = $('#member-search').value.trim().toLocaleLowerCase('id-ID');
    const shown = allMembers.filter(user => `${nameOf(user)} ${user.email || ''}`.toLocaleLowerCase('id-ID').includes(search));
    $('#members-count').textContent = `${number(allMembers.length)} akun di ${state.companies.find(company => String(company.id) === state.companyId)?.name || 'company ini'}`;
    if (!shown.length) {
      $('#members-table').replaceChildren(element('div', { class: 'empty' }, allMembers.length ? 'Tidak ada anggota yang cocok dengan pencarian.' : 'Belum ada akun di company ini. Atur anggota dari ', !allMembers.length && element('a', { href: '/admin#users' }, 'menu Users'), !allMembers.length && '.'));
      return;
    }
    const rows = shown.map(user => {
      const policy = memberPolicy(user);
      const limit = policy ? policy.monthlyTokenLimit : state.company.defaultUserTokenLimit;
      const enabled = policy ? policy.enabled === true : true;
      const edit = element('button', { type: 'button', class: 'text-button', 'aria-label': `Atur batas ${nameOf(user)}` }, 'Atur batas');
      edit.addEventListener('click', () => openMember(user, edit));
      const status = !enabled ? 'AI akun dinonaktifkan' : !limit ? 'Batas 0 token' : reservationTokens() && limit < reservationTokens() ? 'Batas di bawah 1 reservasi' : 'Aturan akun aktif';
      const statusKind = !enabled || !limit ? 'inactive' : reservationTokens() && limit < reservationTokens() ? 'review' : 'active';
      return element('tr', {}, element('td', { class: 'member-cell' }, element('strong', {}, nameOf(user)), element('small', {}, user.email || 'Tanpa email'), element('small', {}, `IAM ID ${user.id}`)), element('td', {}, element('strong', {}, `${number(limit)} token`), element('small', {}, policy ? 'Batas khusus' : 'Mengikuti standar kantor')), element('td', {}, badge(status, statusKind)), element('td', {}, edit));
    });
    $('#members-table').replaceChildren(makeTable(['Anggota', 'Batas / bulan', 'Aturan akun', ''], rows));
  }
  function makeTable(headers, rows) {
    return element('table', {}, element('thead', {}, element('tr', {}, ...headers.map(title => element('th', { scope: 'col' }, title || element('span', { class: 'sr-only' }, 'Tindakan'))))), element('tbody', {}, rows));
  }
  function periodText(period) {
    if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return '—';
    return `${monthFormat.format(new Date(`${period}-15T00:00:00Z`))} · WIB`;
  }
  function renderCompany() {
    const value = state.company;
    $('#company-empty').hidden = Boolean(value);
    $('#company-content').hidden = !value;
    $('#period-label').textContent = value ? periodText(value.period) : '—';
    renderReadiness();
    if (!value) { renderHistory(); return; }
    $('#ledger-title').textContent = state.companies.find(company => String(company.id) === state.companyId)?.name || 'Company';
    const needsReview = value.usage?.needsReview === true;
    const companyActive = value.enabled === true;
    $('#company-ai-status').replaceWith(Object.assign(badge(needsReview ? 'Perlu diperiksa' : companyActive ? 'AI diaktifkan' : 'AI nonaktif', needsReview ? 'review' : companyActive ? 'active' : 'inactive'), { id: 'company-ai-status' }));
    const usage = value.usage || {};
    for (const [selector, amount] of [['#used-tokens', usage.usedTokens], ['#reserved-tokens', usage.reservedTokens], ['#remaining-tokens', usage.remainingTokens]]) $(selector).replaceChildren(number(amount), element('small', {}, 'token'));
    const used = Number.isSafeInteger(usage.usedTokens) && usage.usedTokens >= 0 ? usage.usedTokens : 0;
    const reserved = Number.isSafeInteger(usage.reservedTokens) && usage.reservedTokens >= 0 ? usage.reservedTokens : 0;
    const total = Math.max(value.monthlyTokenLimit || 0, used + reserved);
    const usedPercent = total > 0 ? Math.min(100, used / total * 100) : 0;
    const reservedPercent = total > 0 ? Math.min(100 - usedPercent, reserved / total * 100) : 0;
    $('.usage-used').style.width = `${usedPercent}%`;
    $('.usage-reserved').style.width = `${reservedPercent}%`;
    $('#usage-bar').setAttribute('aria-label', `${number(usage.usedTokens)} token terpakai, ${number(usage.reservedTokens)} dicadangkan, ${number(usage.remainingTokens)} tersisa dari pool ${number(value.monthlyTokenLimit)} token.`);
    const debt = Number.isSafeInteger(usage.debtTokens) && usage.debtTokens > 0 ? usage.debtTokens : 0;
    $('#quota-debt').hidden = !needsReview && !debt;
    $('#quota-debt').textContent = debt ? `${number(debt)} token melebihi reservasi. Jumlah ini sudah termasuk pemakaian. Permintaan baru diblokir sampai diperiksa.` : 'Ada permintaan yang perlu diperiksa. Reservasi tetap ditahan; periksa riwayat sebelum melanjutkan pemakaian.';
    $('#company-revision').value = value.revision;
    $('#company-enabled').checked = companyActive;
    $('#company-limit').value = Number.isSafeInteger(value.monthlyTokenLimit) ? value.monthlyTokenLimit : '';
    $('#default-user-limit').value = Number.isSafeInteger(value.defaultUserTokenLimit) ? value.defaultUserTokenLimit : '';
    renderMembers();
    renderHistory();
  }
  function renderHistory() {
    const company = state.companies.find(item => String(item.id) === state.companyId);
    $('#history-description').textContent = company ? `Permintaan bot PMS terbaru untuk ${company.name}. Waktu ditampilkan dalam WIB.` : 'Pilih company untuk melihat permintaan bot PMS terbaru.';
    const unknown = state.history.filter(item => item.status === 'UNKNOWN').length;
    const overruns = state.history.filter(item => item.status === 'OVERRUN').length;
    $('#history-summary').hidden = !unknown && !overruns;
    $('#history-summary').replaceChildren(...[unknown > 0 && badge(`${number(unknown)} perlu diperiksa`, 'review'), overruns > 0 && badge(`${number(overruns)} melebihi reservasi`, 'overrun')].filter(Boolean));
    if (!state.companyId || !state.history.length) {
      $('#history-table').replaceChildren(element('div', { class: 'empty' }, state.companyId ? 'Belum ada permintaan bot pada riwayat company ini.' : 'Pilih company untuk melihat riwayat pemakaian.'));
      return;
    }
    const rows = state.history.map(request => {
      const user = state.users.find(item => String(item.id) === String(request.iamUserId));
      const status = historyStatuses[request.status] || ['Status belum dikenal', 'review'];
      let action = '—';
      if (['UNKNOWN', 'OVERRUN'].includes(request.status)) {
        action = element('button', { type: 'button', class: 'text-button', 'aria-label': `Periksa permintaan ${request.requestId}` }, 'Periksa');
        const trigger = action;
        action.addEventListener('click', () => openReview(request, trigger));
      }
      return element('tr', {}, element('td', {}, element('strong', {}, dateText(request.createdAt)), element('small', { class: 'history-id' }, request.requestId || '—')), element('td', {}, element('strong', {}, user ? nameOf(user) : `IAM ID ${request.iamUserId || '—'}`), element('small', {}, 'Bot PMS')), element('td', {}, badge(...status)), element('td', {}, `${number(request.reservedTokens)} token`), element('td', {}, request.usage && Number.isSafeInteger(request.usage.totalTokens) ? element('div', {}, element('strong', {}, `${number(request.usage.totalTokens)} token`), element('small', {}, `Input ${number(request.usage.inputTokens)} · Output ${number(request.usage.outputTokens)}`)) : 'Belum diketahui'), element('td', { class: 'history-review-cell' }, action));
    });
    $('#history-table').replaceChildren(makeTable(['Waktu & permintaan', 'Anggota', 'Status', 'Reservasi', 'Pemakaian aktual', ''], rows));
  }
  async function loadCompany() {
    if (!state.companyId) { state.company = null; state.history = []; renderCompany(); return; }
    const id = safeId(state.companyId);
    const [company, history] = await Promise.all([api(`/api/admin/ai/companies/${id}`), api(`/api/admin/ai/companies/${id}/history`)]);
    if (!company || !Number.isSafeInteger(company.revision) || String(company.companyId) !== state.companyId || !Array.isArray(company.users) || !Array.isArray(history?.requests)) throw new Error('Data kuota company belum dapat dimuat. Coba muat ulang.');
    state.company = company;
    state.history = history.requests.slice(0, 100);
    renderCompany();
  }
  async function loadAll() {
    const [provider, companies, users] = await Promise.all([api('/api/admin/ai/provider'), api('/api/admin/companies'), api('/api/admin/users')]);
    if (!Array.isArray(companies) || !Array.isArray(users)) throw new Error('Daftar company dan anggota belum dapat dimuat. Coba muat ulang.');
    state.provider = normalizeProvider(provider);
    state.companies = companies;
    state.users = users;
    if (state.companyId && !companies.some(company => String(company.id) === state.companyId)) state.companyId = '';
    renderProvider();
    renderCompanyOptions();
    await loadCompany();
  }
  function selectTab(name, focus = false) {
    if (!['quota', 'connection', 'history'].includes(name)) return;
    state.tab = name;
    for (const tab of document.querySelectorAll('[data-ai-tab]')) {
      const selected = tab.dataset.aiTab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $(`#${tab.dataset.aiTab}-panel`).hidden = !selected;
      if (selected && focus) tab.focus();
    }
    $('#company-context').hidden = name === 'connection';
  }
  function openMember(user, trigger) {
    if (state.busy || !state.company) return;
    state.member = { user, companyId: state.companyId };
    state.returnFocus = trigger;
    const policy = memberPolicy(user);
    $('#member-dialog-title').textContent = `Batas ${nameOf(user)}`;
    $('#member-dialog-description').textContent = 'Atur pemakaian bot PMS untuk akun ini.';
    $('#member-identity').textContent = `${user.email || 'Tanpa email'} · IAM ID ${user.id} · ${state.companies.find(item => String(item.id) === state.companyId)?.name || 'Company'}`;
    $('#member-revision').value = state.company.revision;
    $('#member-enabled').checked = policy ? policy.enabled === true : true;
    $('#member-limit').value = policy ? policy.monthlyTokenLimit : state.company.defaultUserTokenLimit;
    $('#member-error').textContent = '';
    $('#member-dialog').showModal();
    $('#member-limit').focus();
  }
  function closeMember() { if (!state.busy) $('#member-dialog').close(); }
  function reviewTotalChanged() {
    const input = $('#review-input-tokens').value;
    const output = $('#review-output-tokens').value;
    const total = Number(input) + Number(output);
    $('#review-total-tokens').value = /^\d+$/.test(input) && /^\d+$/.test(output) && Number.isSafeInteger(total) ? total : '';
  }
  function reviewResolutionChanged() {
    const releasing = $('#review-resolution').value === 'release';
    const unknown = state.review?.request.status === 'UNKNOWN';
    $('#review-usage-fields').hidden = releasing;
    for (const selector of ['#review-input-tokens', '#review-output-tokens', '#review-total-tokens']) {
      $(selector).required = !releasing;
      $(selector).disabled = state.busy || releasing;
    }
    $('#review-release-confirm').hidden = !releasing;
    $('#review-not-dispatched').required = releasing;
    $('#review-not-dispatched').disabled = state.busy || !releasing || !unknown;
    if (!releasing) $('#review-not-dispatched').checked = false;
  }
  function openReview(request, trigger) {
    if (state.busy || !['UNKNOWN', 'OVERRUN'].includes(request.status)) return;
    state.review = { request: { ...request, usage: request.usage ? { ...request.usage } : null }, companyId: state.companyId };
    state.reviewReturnFocus = trigger;
    const overrun = request.status === 'OVERRUN';
    const user = state.users.find(item => String(item.id) === String(request.iamUserId));
    $('#review-dialog-title').textContent = overrun ? 'Periksa kelebihan pemakaian' : 'Periksa hasil yang belum pasti';
    $('#review-identity').replaceChildren(element('strong', {}, user ? nameOf(user) : `IAM ID ${request.iamUserId}`), element('br'), request.requestId, element('br'), dateText(request.createdAt));
    $('#review-resolution').replaceChildren(...[element('option', { value: 'settle' }, overrun ? 'Konfirmasi pemakaian yang dilaporkan' : 'Catat pemakaian aktual'), !overrun && element('option', { value: 'release' }, 'Provider memastikan belum dijalankan')].filter(Boolean));
    $('#review-resolution').value = 'settle';
    $('#review-input-tokens').value = overrun ? request.usage?.inputTokens ?? '' : '';
    $('#review-output-tokens').value = overrun ? request.usage?.outputTokens ?? '' : '';
    $('#review-input-tokens').readOnly = overrun;
    $('#review-output-tokens').readOnly = overrun;
    $('#review-usage-note').textContent = overrun ? 'Pemakaian dari provider sudah tercatat. Angkanya dikunci dan tidak boleh dikurangi saat pemeriksaan.' : 'Masukkan seluruh token input dan output berdasarkan laporan provider untuk permintaan ini.';
    $('#review-reference').value = '';
    $('#review-not-dispatched').checked = false;
    $('#review-error').textContent = '';
    reviewTotalChanged();
    reviewResolutionChanged();
    $('#review-dialog').showModal();
    (overrun ? $('#review-reference') : $('#review-input-tokens')).focus();
  }
  function closeReview() { if (!state.busy) $('#review-dialog').close(); }

  $('#key-action').addEventListener('change', keyActionChanged);
  $('#setup-open-connection').addEventListener('click', () => { selectTab('connection'); $('#provider-enabled').focus(); });
  $('#provider-enabled').addEventListener('change', keyActionChanged);
  $('#provider-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    operation(async () => {
      const action = $('#key-action').value;
      const enabled = action === 'clear' ? false : $('#provider-enabled').checked;
      const body = { expectedRevision: Number($('#provider-revision').value), enabled, protocol: state.provider.protocol, baseUrl: state.provider.baseUrl, model: state.provider.model, maxInputTokens: numericValue('#provider-input-limit', enabled ? 1 : 0), maxOutputTokens: numericValue('#provider-output-limit', enabled ? 1 : 0) };
      if (action === 'replace') body.apiKey = $('#provider-key').value;
      if (action === 'clear') body.clearApiKey = true;
      try { await api('/api/admin/ai/provider', 'PATCH', body); }
      finally { $('#provider-key').value = ''; delete body.apiKey; }
      state.provider = normalizeProvider(await api('/api/admin/ai/provider'));
      renderProvider();
      announce('Koneksi bot berhasil disimpan.');
    });
  });
  $('#company-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    operation(async () => {
      const id = safeId(state.companyId);
      await api(`/api/admin/ai/companies/${id}`, 'PATCH', { expectedRevision: Number($('#company-revision').value), enabled: $('#company-enabled').checked, monthlyTokenLimit: numericValue('#company-limit'), defaultUserTokenLimit: numericValue('#default-user-limit') });
      await loadCompany();
      announce('Kuota kantor berhasil disimpan.');
    });
  });
  $('#member-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    operation(async () => {
      if (!state.member || state.member.companyId !== state.companyId) throw new Error('Company yang dipilih berubah. Buka kembali pengaturan anggota.');
      const companyId = safeId(state.member.companyId);
      const userId = safeId(state.member.user.id);
      await api(`/api/admin/ai/companies/${companyId}/users/${userId}`, 'PATCH', { expectedRevision: Number($('#member-revision').value), enabled: $('#member-enabled').checked, monthlyTokenLimit: numericValue('#member-limit') });
      await loadCompany();
      $('#member-dialog').close();
      announce('Batas anggota berhasil disimpan.');
    }, $('#member-error'));
  });
  $('#review-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    operation(async () => {
      if (!state.review || state.review.companyId !== state.companyId) throw new Error('Company yang dipilih berubah. Buka kembali pemeriksaan.');
      const { request } = state.review;
      const companyId = safeId(state.review.companyId);
      const resolution = $('#review-resolution').value;
      const body = { iamUserId: safeId(request.iamUserId), expectedStatus: request.status, resolution, reference: $('#review-reference').value.trim() };
      if (!/^[A-Za-z0-9 ._:/-]{5,160}$/.test(body.reference)) throw new Error('Isi referensi pemeriksaan 5–160 karakter sesuai petunjuk.');
      if (resolution === 'release') {
        if (request.status !== 'UNKNOWN' || !$('#review-not-dispatched').checked) throw new Error('Reservasi hanya boleh dilepas setelah provider memastikan permintaan belum dijalankan.');
        body.confirmedNotDispatched = true;
      } else if (resolution === 'settle') {
        body.usage = request.status === 'OVERRUN' ? { inputTokens: request.usage.inputTokens, outputTokens: request.usage.outputTokens, totalTokens: request.usage.totalTokens } : { inputTokens: numericValue('#review-input-tokens'), outputTokens: numericValue('#review-output-tokens'), totalTokens: numericValue('#review-total-tokens') };
        if (body.usage.inputTokens + body.usage.outputTokens !== body.usage.totalTokens) throw new Error('Total token harus sama dengan jumlah input dan output.');
        if (body.usage.totalTokens > 1000000000000) throw new Error('Total token melebihi nilai yang didukung. Periksa kembali laporan provider.');
      } else throw new Error('Pilih hasil pemeriksaan yang valid.');
      if (typeof request.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(request.requestId)) throw new Error('Identitas permintaan tidak valid. Muat ulang riwayat.');
      await api(`/api/admin/ai/companies/${companyId}/requests/${request.requestId}/reconcile`, 'POST', body);
      await loadCompany();
      $('#review-dialog').close();
      announce(resolution === 'release' ? 'Hasil pemeriksaan disimpan dan reservasi dilepas.' : 'Hasil pemeriksaan dan pemakaian aktual sudah disimpan.');
    }, $('#review-error'));
  });
  $('#refresh-button').addEventListener('click', () => operation(async () => { await loadAll(); announce('Pengaturan dan pemakaian sudah dimuat ulang.'); }));
  $('#company-select').addEventListener('change', event => {
    state.companyId = event.target.value;
    state.company = null; state.history = [];
    $('#member-search').value = '';
    renderCompany();
    operation(loadCompany);
  });
  $('#member-search').addEventListener('input', renderMembers);
  for (const tab of document.querySelectorAll('[data-ai-tab]')) tab.addEventListener('click', () => selectTab(tab.dataset.aiTab));
  $('.quota-tabs').addEventListener('keydown', event => {
    const tabs = [...document.querySelectorAll('[data-ai-tab]')];
    const index = tabs.indexOf(event.target);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    selectTab(tabs[next].dataset.aiTab, true);
  });
  $('#close-member-dialog').addEventListener('click', closeMember);
  $('#cancel-member-dialog').addEventListener('click', closeMember);
  $('#member-dialog').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
  $('#member-dialog').addEventListener('close', () => { state.member = null; if (state.returnFocus?.isConnected) state.returnFocus.focus(); else $('#member-search').focus(); });
  $('#review-resolution').addEventListener('change', reviewResolutionChanged);
  $('#review-input-tokens').addEventListener('input', reviewTotalChanged);
  $('#review-output-tokens').addEventListener('input', reviewTotalChanged);
  $('#close-review-dialog').addEventListener('click', closeReview);
  $('#cancel-review-dialog').addEventListener('click', closeReview);
  $('#review-dialog').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
  $('#review-dialog').addEventListener('close', () => { state.review = null; if (state.reviewReturnFocus?.isConnected) state.reviewReturnFocus.focus(); else $('#history-tab').focus(); });
  window.addEventListener('pagehide', () => { $('#provider-key').value = ''; });

  (async () => {
    try {
      state.session = await api('/api/session');
      if (state.session?.isAdmin !== true) throw new Error('Akses ditolak. Pengaturan ini hanya untuk administrator platform TAGTOG.');
      const user = state.session.user || {};
      $('#admin-profile').replaceChildren(element('div', { class: 'profile-row' }, element('span', { class: 'avatar', 'aria-hidden': 'true' }, nameOf(user).slice(0, 1).toUpperCase()), element('span', {}, element('strong', {}, nameOf(user)), element('small', {}, 'Administrator platform'))));
      setBusy(true);
      await loadAll();
      $('#ai-content').hidden = false;
    } catch (error) {
      announce(errorText(error), 'error');
      $('#page-message').append(' ', element('a', { href: '/' }, 'Kembali ke workspace'), '.');
    } finally { $('#loading-state').hidden = true; setBusy(false); }
  })();
})();
