import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { companyProfileLink, renderDirectoryContent, renderDirectoryShell, renderReview } from './directory-ui.mjs'
import { openDirectoryStore } from './directory-store.mjs'

const host = '127.0.0.1'
const configFile = process.env.TAGTOG_DIRECTORY_LOCAL_CONFIG
if (!configFile) throw new Error('Set the local Directory configuration file')
const localConfig = JSON.parse(readFileSync(configFile, 'utf8'))
const { port, tenant, companyId } = localConfig
const live = localConfig.live === true
const liveAppOrigins = { CRM: 'https://crm.tagtog.id', PMS: 'https://pms.tagtog.id' }
if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
    !tenant || !localConfig.database || !localConfig.candidates || !localConfig.sources || !localConfig.appOrigins ||
    (companyId !== undefined && (!Number.isSafeInteger(companyId) || companyId < 1)) ||
    (live && companyId !== 1) ||
    !/^[a-f0-9]{64}$/.test(localConfig.readKey ?? '') ||
    ['CRM', 'PMS'].some(app => !localConfig.sources[app] ||
      !(live ? localConfig.appOrigins[app] === liveAppOrigins[app] :
        /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(localConfig.appOrigins[app] ?? '')))) {
  throw new Error('Invalid Directory configuration')
}
const hostHeader = host + ':' + port
const origin = 'http://' + hostHeader
const portalBase = '/directory'
const directoryView = 'content-v1'
const portalOrigin = process.env.TAGTOG_DIRECTORY_PORTAL_ORIGIN
const portalBridge = process.env.TAGTOG_DIRECTORY_BRIDGE_TOKEN
const portalEnabled = !!(portalOrigin && portalBridge)
const validPortal = live ? portalOrigin === 'https://portal.tagtog.id' : /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(portalOrigin)
if ((live || portalOrigin || portalBridge) && (!portalEnabled || !validPortal ||
    !/^[a-f0-9]{64}$/.test(portalBridge))) {
  throw new Error('Directory Portal bridge requires the configured portal origin and an explicit key')
}
const csrfToken = randomBytes(32).toString('hex')
const maxFormBytes = 4096
const pageSize = 25
const formatCount = new Intl.NumberFormat('id-ID')
const database = localConfig.database
const candidates = JSON.parse(readFileSync(localConfig.candidates, 'utf8'))
const directory = openDirectoryStore(database, tenant, candidates)
const portalAssets = fileURLToPath(new URL('../../../assets/', import.meta.url))
const publicAssets = new Map(['tagtog-logo.svg', 'tagtog-symbol.svg', 'workspace-nav-icons.svg', 'company-directory.css'].map(name => [
  '/assets/' + name, {
    content: readFileSync(portalAssets + '/' + name),
    type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'image/svg+xml',
  },
]))

const allowedSource = {
  CRM: { dataset: localConfig.sources.CRM, entity: 'Company' },
  PMS: { dataset: localConfig.sources.PMS, entity: 'Client' },
}
const appOrigins = localConfig.appOrigins
const companySearchPath = '/api/directory/companies'
const companyReferencePath = /^\/api\/directory\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const companyReference = ({ id, displayName }) => ({ id, displayName })
const maxCompanyName = 160
const cleanCompanyName = value => (value ?? '').trim().normalize('NFC')
const validCompanyName = value => value !== '' && Array.from(value).length <= maxCompanyName && !/[\p{Cc}\p{Cf}]/u.test(value)
const invalidCompanyName = 'Isi nama perusahaan 1 sampai 160 karakter tanpa karakter kontrol.'

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char])
const linkTo = (app, profile) => app === 'CRM'
  ? appOrigins.CRM + '/dashboard/companies?search=' + encodeURIComponent(profile.displayName)
  : appOrigins.PMS + '/admin'

function companyCard(profile, state, base) {
  const id = escapeHtml(profile.id)
  const anchor = '#company-' + id
  const home = base || '/'
  const linkedApps = [...new Set(profile.links.map(link => link.app))]
  const editing = state.editId === profile.id
  const form = editing ? `
    <form class="name-form" method="post" action="${base}/companies/${id}/name">
      ${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}
      <input type="hidden" name="csrfToken" value="${csrfToken}">
      <input type="hidden" name="version" value="${profile.version}">
      <label for="name-${id}">Nama perusahaan</label>
      <input type="text" id="name-${id}" name="displayName" maxlength="160" required
        value="${escapeHtml(state.value ?? profile.displayName)}" autofocus>
      <div class="form-actions">
        <button type="submit">Simpan nama</button>
        <a class="cancel-link" href="${companyProfileLink(base, id)}">Batal</a>
      </div>
    </form>` : ''
  return `
  <article id="company-${id}">
    <div class="company">
      <h2>${escapeHtml(profile.displayName)}</h2>
      ${state.updatedId === profile.id ? '<p class="notice" role="status">Nama perusahaan disimpan.</p>' : ''}
      ${state.createdId === profile.id ? '<p class="notice" role="status">Perusahaan berhasil ditambahkan.</p>' : ''}
    </div>
    <div class="apps">
      ${linkedApps.map(app => `
      <a href="${escapeHtml(linkTo(app, profile))}">
        <span>${app === 'CRM' ? 'Companies CRM' : 'Clients PMS'} <b aria-hidden="true">↗</b></span>
      </a>`).join('')}
      ${editing ? '' : `<a class="edit-link" href="${home}?edit=${id}${anchor}">Ubah nama</a>`}
    </div>
    ${form}
  </article>`
}

function writeDirectory(res, status, view) {
  if (view.base === portalBase) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'X-TAGTOG-Directory-View': directoryView })
    return res.end(renderDirectoryContent(view))
  }

  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  })
  res.end(renderDirectoryShell(view))
}

function pendingCount(candidates) {
  return candidates.filter(candidate => !candidate.decision).length
}

function companyList(state, base) {
  const home = base || '/'
  const profileId = state.editId || state.updatedId || state.createdId || state.companyId
  const focused = profileId ? directory.getProfile(profileId) : null
  if (focused) {
    return `<a class="directory-back" href="${home}">← Semua perusahaan</a>
      <section class="directory-companies" aria-label="Profil perusahaan">${companyCard(focused, state, base)}</section>`
  }

  const query = state.query ?? ''
  const app = state.app ?? ''
  const result = directory.browse({ query, app, page: state.page ?? 1, pageSize })
  const count = formatCount.format(result.count)
  const total = formatCount.format(result.total)
  const summary = app || query ? `${count} dari ${total} profil` : `${total} profil perusahaan`
  const pageUrl = page => {
    const params = new URLSearchParams({ page: String(page) })
    if (query) params.set('q', query)
    if (app) params.set('app', app)
    return escapeHtml(home + '?' + params)
  }
  const pagination = result.pages > 1 ? `
    <nav class="directory-pagination" aria-label="Halaman perusahaan">
      ${result.page > 1 ? `<a class="portal-button secondary" href="${pageUrl(result.page - 1)}">Sebelumnya</a>` : ''}
      <span>Halaman ${formatCount.format(result.page)} dari ${formatCount.format(result.pages)}</span>
      ${result.page < result.pages ? `<a class="portal-button secondary" href="${pageUrl(result.page + 1)}">Berikutnya</a>` : ''}
    </nav>` : ''
  return `
    ${base === portalBase ? `<a class="portal-button primary directory-add" href="${base}/new">Tambah perusahaan</a>` : ''}
    <form class="directory-filters" action="${home}" method="get" role="search" aria-label="Cari di Direktori Perusahaan">
      <label>Nama perusahaan
        <input type="search" name="q" value="${escapeHtml(query)}" placeholder="Cari nama di TAGTOG, CRM, atau PMS" maxlength="160">
      </label>
      <label>Sumber
        <select name="app">
          <option value="">Semua sumber</option>
          <option value="CRM"${app === 'CRM' ? ' selected' : ''}>CRM</option>
          <option value="PMS"${app === 'PMS' ? ' selected' : ''}>PMS</option>
        </select>
      </label>
      <button type="submit" class="portal-button primary">Cari</button>
    </form>
    <p class="directory-count">${summary}</p>
    <section class="directory-companies" aria-label="Profil perusahaan">
      ${result.rows.length ? result.rows.map(profile => companyCard(profile, state, base)).join('') : '<p class="empty-queue">Perusahaan tidak ditemukan.</p>'}
    </section>
    ${pagination}`
}

function render(res, status, state = {}) {
  const base = state.base || ''
  writeDirectory(res, status, {
    tab: 'companies',
    title: 'Direktori Perusahaan',
    description: 'Cari profil perusahaan untuk CRM, PMS, dan EMS.',
    body: companyList(state, base),
    pending: pendingCount(directory.review.list()),
    base,
  })
}

function renderNewCompany(res, status, { base, value = '', error, matches = [] }) {
  const existing = matches.length ? `<ul class="directory-existing">${matches.map(({ id, displayName }) =>
    `<li><a href="${companyProfileLink(base, escapeHtml(id))}">${escapeHtml(displayName)}</a></li>`).join('')}</ul>` : ''
  writeDirectory(res, status, {
    tab: 'companies',
    title: 'Direktori Perusahaan',
    pending: pendingCount(directory.review.list()),
    base,
    body: `<section class="directory-companies" aria-label="Tambah perusahaan">
      <article>
        <h2>Tambah perusahaan</h2>
        <form class="name-form" method="post" action="${base}/companies/new">
          ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
          ${existing}
          <input type="hidden" name="csrfToken" value="${csrfToken}">
          <label for="new-company-name">Nama perusahaan</label>
          <input id="new-company-name" type="text" name="displayName" value="${escapeHtml(value)}" maxlength="${maxCompanyName}" required autofocus>
          <div class="form-actions">
            <button type="submit">Simpan perusahaan</button>
            <a class="cancel-link" href="${base}">Batal</a>
          </div>
        </form>
      </article>
    </section>`,
  })
}

function renderQueue(res, status, state = {}) {
  const candidates = directory.review.list()
  writeDirectory(res, status, {
    tab: 'review',
    title: 'Direktori Perusahaan',
    description: 'Bandingkan rekaman CRM dan PMS sebelum menghubungkannya ke profil yang sama.',
    pending: pendingCount(candidates),
    body: renderReview({ candidates, csrfToken, ...state }),
    base: state.base,
  })
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sameSecret(value, secret) {
  if (typeof value !== 'string' || value.length !== secret.length) return false
  const supplied = Buffer.from(value, 'utf8')
  const expected = Buffer.from(secret, 'ascii')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

async function readForm(req) {
  if (Number(req.headers['content-length']) > maxFormBytes) return null
  let length = 0
  const parts = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > maxFormBytes) return null
    parts.push(chunk)
  }
  return new URLSearchParams(Buffer.concat(parts).toString('utf8'))
}

async function postForm(req, res, expectedOrigin) {
  if (req.headers.origin !== expectedOrigin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    json(res, 403, { error: 'LocalDirectoryOriginRequired' })
    return null
  }
  if (req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/x-www-form-urlencoded') {
    json(res, 415, { error: 'FormRequired' })
    return null
  }

  const form = await readForm(req)
  if (!form) json(res, 413, { error: 'FormTooLarge' })
  return form
}

async function saveName(req, res, id, context) {
  const form = await postForm(req, res, context.base === portalBase ? portalOrigin : origin)
  const state = { ...context, editId: id }
  if (!form) return
  if (!sameSecret(form.get('csrfToken'), csrfToken)) {
    return render(res, 403, { ...state, error: 'Form perlu dimuat ulang. Coba simpan lagi.' })
  }

  const requestedName = cleanCompanyName(form.get('displayName'))
  if (!validCompanyName(requestedName)) {
    return render(res, 400, { ...state, error: invalidCompanyName, value: requestedName.slice(0, maxCompanyName) })
  }
  const versionValue = form.get('version') || ''
  if (!/^\d{1,15}$/.test(versionValue)) {
    return render(res, 400, { ...state, error: 'Form perlu dimuat ulang. Coba simpan lagi.' })
  }
  const result = directory.rename(id, Number(versionValue), requestedName)
  if (result === 'missing') return json(res, 404, { error: 'DirectoryCompanyNotFound' })
  if (result === 'stale') {
    return render(res, 409, { ...state, error: 'Nama sudah diubah di tab lain. Periksa nama terbaru, lalu coba lagi.' })
  }
  res.writeHead(303, { Location: (context.base || '/') + '?updated=' + id + '#company-' + id })
  res.end()
}

async function saveNewCompany(req, res, context) {
  const form = await postForm(req, res, portalOrigin)
  if (!form) return
  const value = cleanCompanyName(form.get('displayName'))
  if (!sameSecret(form.get('csrfToken'), csrfToken)) {
    return renderNewCompany(res, 403, { ...context, value, error: 'Form perlu dimuat ulang. Coba simpan lagi.' })
  }
  if (!validCompanyName(value)) {
    return renderNewCompany(res, 400, { ...context, value: value.slice(0, maxCompanyName), error: invalidCompanyName })
  }
  const result = directory.createCompany(value)
  if (result.status === 'duplicate') {
    return renderNewCompany(res, 409, {
      ...context, value, matches: result.matches, error: 'Nama ini sudah ada di Direktori. Pilih profil yang tersedia.',
    })
  }
  res.writeHead(303, { Location: portalBase + '?created=' + result.id + '#company-' + result.id })
  res.end()
}

async function saveDecision(req, res, id, context) {
  const form = await postForm(req, res, context.base === portalBase ? portalOrigin : origin)
  if (!form) return
  const state = { ...context, selectedId: id, filter: 'all' }
  if (!sameSecret(form.get('csrfToken'), csrfToken)) {
    return renderQueue(res, 403, { ...state, error: 'Form perlu dimuat ulang. Coba simpan lagi.' })
  }

  const result = directory.review.decide(id, form.get('decision'))
  if (result.status === 'missing') return json(res, 404, { error: 'ReviewCandidateNotFound' })
  if (result.status !== 'saved' && result.status !== 'unchanged') {
    return renderQueue(res, result.status === 'conflict' ? 409 : 400, {
      ...state,
      error: result.reason || 'Pilihan review tidak dapat disimpan.',
    })
  }
  res.writeHead(303, { Location: context.base + '/review?filter=all&candidate=' + id + '&updated=' + id })
  res.end()
}

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (req.headers.host !== hostHeader) return json(res, 403, { error: 'LocalDirectoryHostRequired' })

  const [requestPath, query] = (req.url || '/').split('?', 2)
  const isPortalRoute = requestPath === portalBase || requestPath.startsWith(portalBase + '/')
  let pathname = requestPath
  const context = { base: '' }
  if (isPortalRoute) {
    if (!portalEnabled || !sameSecret(req.headers['x-tagtog-directory-bridge'], portalBridge)) {
      return json(res, 403, { error: 'PortalDirectoryBridgeRequired' })
    }
    if (req.headers['x-tagtog-directory-view'] !== directoryView) {
      return json(res, 400, { error: 'PortalDirectoryViewRequired' })
    }
    pathname = requestPath.slice(portalBase.length) || '/'
    context.base = portalBase
  } else if (portalEnabled && (pathname === '/' || pathname === '/review' || pathname === '/new' ||
      pathname.startsWith('/review/') || pathname.startsWith('/companies/'))) {
    if (req.method !== 'GET') return json(res, 403, { error: 'OpenDirectoryThroughPortal' })
    const location = portalOrigin + portalBase + (pathname === '/' ? '' : pathname) + (query ? '?' + query : '')
    res.writeHead(303, { Location: location })
    return res.end()
  }
  const namePath = /^\/companies\/([0-9a-f-]{36})\/name$/.exec(pathname)
  const decisionPath = /^\/review\/(crm-\d{1,20}-pms-\d{1,20})\/decision$/.exec(pathname)
  const createPath = pathname === '/companies/new' && context.base === portalBase
  if (req.method === 'POST' && namePath) return saveName(req, res, namePath[1], context)
  if (req.method === 'POST' && decisionPath) return saveDecision(req, res, decisionPath[1], context)
  if (req.method === 'POST' && createPath) return saveNewCompany(req, res, context)
  if (req.method !== 'GET' || namePath || decisionPath || createPath) {
    res.setHeader('Allow', namePath || decisionPath || createPath ? 'POST' : 'GET')
    return json(res, 405, { error: 'MethodNotAllowed' })
  }
  const asset = publicAssets.get(pathname)
  if (asset) {
    res.writeHead(200, { 'Content-Type': asset.type })
    return res.end(asset.content)
  }

  const params = new URLSearchParams(query)
  if (pathname === '/') {
    const page = Number(params.get('page'))
    const app = params.get('app')
    return render(res, 200, {
      ...context,
      editId: params.get('edit'),
      updatedId: params.get('updated'),
      createdId: params.get('created'),
      companyId: params.get('company'),
      page: Number.isSafeInteger(page) && page > 0 ? page : 1,
      app: app === 'CRM' || app === 'PMS' ? app : '',
      query: (params.get('q') || '').trim().slice(0, 160),
    })
  }
  if (pathname === '/new' && context.base === portalBase) {
    const value = cleanCompanyName(params.get('name'))
    return renderNewCompany(res, 200, { ...context, value: validCompanyName(value) ? value : '' })
  }
  if (pathname === '/review') {
    return renderQueue(res, 200, {
      ...context,
      selectedId: params.get('candidate'),
      updatedId: params.get('updated'),
      filter: params.get('filter'),
      confirm: params.get('confirm'),
    })
  }
  if (pathname === '/health') return json(res, 200, { ready: true })

  const companyMatch = companyReferencePath.exec(requestPath)
  if (requestPath === companySearchPath || companyMatch) {
    if (!sameSecret(req.headers['x-tagtog-directory-read'], localConfig.readKey)) {
      return json(res, 403, { error: 'DirectoryReadKeyRequired' })
    }
    // The verified office ID is mapped to this instance's fixed Directory tenant.
    if (companyId === undefined || req.headers['x-tagtog-directory-company-id'] !== String(companyId)) {
      return json(res, 403, { error: 'DirectoryOfficeRequired' })
    }
    if (companyMatch) {
      const row = directory.getProfile(companyMatch[1])
      return row ? json(res, 200, companyReference(row)) : json(res, 404, { error: 'CompanyNotFound' })
    }
    const text = (params.get('q') ?? '').trim()
    const limit = Number(params.get('limit') ?? pageSize)
    if (text.length > 160 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      return json(res, 400, { error: 'InvalidCompanySearch' })
    }
    return json(res, 200, { companies: directory.searchCompanyReferences(text, limit) })
  }

  const sourceIdsPath = /^\/api\/directory\/source-ids\/(CRM|PMS)\/(Company|Client)$/.exec(pathname)
  const sourcePath = /^\/api\/directory\/companies\/by-source\/(CRM|PMS)\/(Company|Client)\/([0-9]{1,20})$/.exec(pathname)
  if (sourceIdsPath || sourcePath) {
    if (!sameSecret(req.headers['x-tagtog-directory-read'], localConfig.readKey)) {
      return json(res, 403, { error: 'DirectoryReadKeyRequired' })
    }
    const [, app, entity, legacyId] = sourceIdsPath || sourcePath
    const source = allowedSource[app]
    if (entity === source.entity) {
      if (sourceIdsPath) {
        if (!params.has('q') && !params.has('limit')) {
          return json(res, 200, { ids: directory.listSourceIds(app, source.dataset, entity) })
        }
        const search = (params.get('q') ?? '').trim()
        const limit = Number(params.get('limit') ?? 24)
        const terms = search ? search.split(/\s+/u) : []
        if (search.length > 160 || terms.length > 12 || !Number.isInteger(limit) || limit < 1 || limit > 32) {
          return json(res, 400, { error: 'InvalidCompanySearch' })
        }
        return json(res, 200, { ids: directory.findSourceIds(app, source.dataset, entity, terms, limit) })
      }
      const row = directory.findBySource(app, source.dataset, entity, legacyId)
      if (row) return json(res, 200, row)
    }
  }
  return json(res, 404, { error: 'CompanyLinkNotFound' })
}

const server = createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) json(res, 503, { error: 'LocalDirectoryUnavailable' })
    else res.end()
  })
})
server.listen(port, host, () => console.log('TAGTOG Directory pilot at ' + origin))
