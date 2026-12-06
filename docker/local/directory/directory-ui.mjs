const labels = { merge: 'Disatukan', separate: 'Tetap terpisah', pending: 'Menunggu review' }

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char])
}

function reviewLink(base, id, filter, confirm) {
  const params = new URLSearchParams()
  if (id) params.set('candidate', id)
  if (filter && filter !== 'pending') params.set('filter', filter)
  if (confirm) params.set('confirm', confirm)
  const query = params.toString()
  return base + '/review' + (query ? '?' + query : '') + (id ? '#review-detail' : '')
}

function activeLink(active) {
  return active ? ' aria-current="page"' : ''
}

export function companyProfileLink(base, id) {
  const safeId = encodeURIComponent(id)
  return (base || '/') + '?company=' + safeId + '#company-' + safeId
}

function sidebarIcon(name) {
  return `<svg class="sidebar-icon" aria-hidden="true"><use href="/assets/workspace-nav-icons.svg#${name}"/></svg>`
}

export function renderDirectoryContent({ tab, title, description, body, pending, base = '' }) {
  const reviewActive = tab === 'review'
  return `<div class="company-directory-view" lang="id">
    <div class="directory-heading">
      <h1>${escapeHtml(title)}</h1>
      ${description ? `<p>${escapeHtml(description)}</p>` : ''}
    </div>
    <nav class="directory-tabs" aria-label="Bagian Direktori">
      <a href="${base || '/'}"${activeLink(!reviewActive)}>Perusahaan</a>
      <a href="${base}/review"${activeLink(reviewActive)}>Review kandidat ${pending > 0 ? `<span class="queue-count" aria-label="${Number(pending)} menunggu">${Number(pending)}</span>` : ''}</a>
    </nav>
    ${body}
  </div>`
}

export function renderDirectoryShell(view) {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(view.title)} · TAGTOG</title>
<link rel="icon" href="/assets/tagtog-symbol.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/company-directory.css">
<style>${styles}</style>
</head>
<body class="directory-shell">
  <a class="skip-link" href="#main">Lewati ke isi</a>
  <header class="portal-topbar">
    <a class="portal-brand" href="/" aria-label="Direktori TAGTOG">
      <img src="/assets/tagtog-logo.svg" width="145" height="32" alt="TAGTOG">
    </a>
    <div class="breadcrumbs"><span>Workspace</span><span aria-hidden="true">/</span><strong>Direktori Perusahaan</strong></div>
    <div class="office"><span class="office-avatar" aria-hidden="true">KC</span><span><strong>KIM Communication</strong><small>Preview lokal</small></span></div>
  </header>
  <aside class="portal-sidebar" aria-label="Workspace">
    <div class="sidebar-label">Workspace</div>
    <div class="sidebar-context">${sidebarIcon('office')}Pengguna Kantor</div>
    <a class="sidebar-current" id="directory-nav" href="/" aria-current="page">${sidebarIcon('directory')}Direktori Perusahaan</a>
  </aside>
  <main id="main" class="workspace-content">
    ${renderDirectoryContent(view)}
  </main>
</body>
</html>`
}

function sourceDetails(record, base) {
  const region = [record.city, record.country].filter(Boolean).join(' · ')
  const fields = [
    ['Merek', record.brandName],
    ['Lokasi', region],
    ['Domain', record.domain],
    ['Industri', record.industry],
    ['Tanggal salinan', record.snapshotDate],
  ].filter(([, value]) => value)
  const existing = record.profile
    ? `<div class="profile-link"><span>Profil TAGTOG saat ini</span><a href="${companyProfileLink(base, record.profile.id)}">${escapeHtml(record.profile.displayName)}</a></div>`
    : '<div class="profile-link">Belum terhubung ke profil TAGTOG</div>'
  return `<section class="source-card" aria-label="Rekaman ${escapeHtml(record.app)}">
    <p class="record-id"><span class="source-tag source-tag-${record.app === 'CRM' ? 'crm' : 'pms'}">${escapeHtml(record.app)}</span>
      <span>${escapeHtml(record.entity)} #${escapeHtml(record.legacyId)}</span></p>
    <h3>${escapeHtml(record.originalName)}</h3>
    ${fields.length ? `<dl class="record-fields">${fields.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>` : ''}
    ${existing}
    ${record.alternatives > 0 ? `<p class="alternative-count">${Number(record.alternatives)} kandidat lain memakai rekaman ini.</p>` : ''}
  </section>`
}

function renderCandidate(candidate, active, filter, base) {
  const badge = labels[candidate.decision ?? 'pending']
  return `<li><a class="candidate-row" data-candidate-id="${escapeHtml(candidate.id)}" href="${escapeHtml(reviewLink(base, candidate.id, filter))}"${activeLink(active)}>
    <span><strong>${escapeHtml(candidate.left.originalName)}</strong><small>${escapeHtml(candidate.right.originalName)}</small></span>
    ${candidate.decision ? `<span class="review-status ${escapeHtml(candidate.decision)}">${escapeHtml(badge)}</span>` : '<span class="row-arrow" aria-hidden="true">›</span>'}
  </a></li>`
}

function renderDecision({ candidate, confirm, selectedId, filter, csrfToken, base }) {
  if (candidate.decision) {
    return `<div class="decision-result" data-testid="review-decision" data-decision="${escapeHtml(candidate.decision)}">
      <strong>${labels[candidate.decision]}</strong>
      ${candidate.resultProfileId ? `<a href="${companyProfileLink(base, candidate.resultProfileId)}">Lihat profil perusahaan</a>` : ''}
    </div>`
  }
  const sameProfile = candidate.left.profile && candidate.left.profile.id === candidate.right.profile?.id
  const cannotSeparate = candidate.separateBlockedReason || (sameProfile ? 'Kedua rekaman sudah merujuk ke profil yang sama.' : '')
  const existing = candidate.left.profile || candidate.right.profile
  const name = candidate.mergeTargetName ?? existing?.displayName ?? candidate.left.originalName

  if (confirm === 'merge' && !candidate.blockedReason || confirm === 'separate' && !cannotSeparate) {
    const merging = confirm === 'merge'
    return `<form class="decision-confirm" method="post" action="${base}/review/${encodeURIComponent(candidate.id)}/decision" aria-label="Konfirmasi keputusan">
      <strong>${merging ? 'Satukan kedua rekaman?' : 'Simpan sebagai perusahaan terpisah?'}</strong>
      <p>${merging ? `CRM dan PMS akan merujuk profil <strong>${escapeHtml(name)}</strong>.` : 'Pasangan ini akan dicatat sebagai keputusan tetap pisah.'}</p>
      <input name="csrfToken" type="hidden" value="${escapeHtml(csrfToken)}">
      <input name="decision" type="hidden" value="${confirm}">
      <div class="decision-actions">
        <button class="portal-button primary" type="submit">${merging ? 'Konfirmasi satukan' : 'Konfirmasi pisah'}</button>
        <a class="portal-button secondary" href="${escapeHtml(reviewLink(base, selectedId, filter))}">Batal</a>
      </div>
    </form>`
  }
  const action = (label, key, blocked) => blocked
    ? `<button class="portal-button ${key === 'merge' ? 'primary' : 'secondary'}" type="button" disabled>${label}</button>`
    : `<a class="portal-button ${key === 'merge' ? 'primary' : 'secondary'}" href="${escapeHtml(reviewLink(base, selectedId, filter, key))}">${label}</a>`
  return `<div class="decision-bar">
    ${candidate.blockedReason || cannotSeparate ? `<p class="decision-warning">${escapeHtml(candidate.blockedReason || cannotSeparate)}</p>` : ''}
    <div class="decision-actions">
      ${action('Satukan profil', 'merge', candidate.blockedReason)}
      ${action('Tetap pisah', 'separate', cannotSeparate)}
    </div>
  </div>`
}

export function renderReview({ candidates, selectedId, csrfToken, updatedId, error, filter, confirm, base = '' }) {
  const pending = candidates.filter(candidate => !candidate.decision)
  const all = filter === 'all'
  const visible = all ? candidates : pending
  const selected = candidates.find(candidate => candidate.id === selectedId) || visible[0]
  const saved = updatedId && candidates.find(candidate => candidate.id === updatedId && candidate.decision)
  const done = candidates.length - pending.length

  return `<section class="review-workspace" aria-label="Antrean review">
    <div class="review-summary">
      <span aria-live="polite"><strong>${done} dari ${candidates.length}</strong> kandidat diputuskan</span>
      <progress aria-label="Kandidat diputuskan" max="${Math.max(1, candidates.length)}" value="${done}"></progress>
    </div>
    ${saved ? `<p class="review-notice" role="status">Keputusan disimpan. ${labels[saved.decision]}.</p>` : ''}
    ${error ? `<p class="review-error" role="alert">${escapeHtml(error)}</p>` : ''}
    <div class="review-layout">
      <aside class="candidate-panel" aria-label="Daftar kandidat">
        <div class="candidate-head">
          <h2>Daftar kandidat</h2>
          <nav class="candidate-filters" aria-label="Filter kandidat">
            <a href="${reviewLink(base, null, 'pending')}"${activeLink(!all)}>Menunggu <span>${pending.length}</span></a>
            <a href="${reviewLink(base, null, 'all')}"${activeLink(all)}>Semua <span>${candidates.length}</span></a>
          </nav>
        </div>
        ${visible.length ? `<ul class="candidate-list">${visible.map(candidate => renderCandidate(candidate, candidate.id === selected?.id, filter, base)).join('')}</ul>` : '<p class="empty-queue">Semua kandidat sudah diputuskan.</p>'}
      </aside>
      ${selected ? `<article id="review-detail" class="review-detail" aria-label="Perbandingan kandidat" data-candidate-id="${escapeHtml(selected.id)}">
        <header class="detail-heading"><h2>Bandingkan rekaman</h2><span class="review-status ${escapeHtml(selected.decision ?? 'pending')}">${labels[selected.decision ?? 'pending']}</span></header>
        <div class="record-grid">${sourceDetails(selected.left, base)}${sourceDetails(selected.right, base)}</div>
        <div class="review-evidence"><h3>Alasan masuk review</h3><p>${escapeHtml(selected.reason)}</p></div>
        ${renderDecision({ candidate: selected, confirm, selectedId: selected.id, filter, csrfToken, base })}
      </article>` : '<article id="review-detail" class="review-detail"><h2>Antrean selesai</h2><p>Lihat semua kandidat untuk membuka keputusan yang tersimpan.</p></article>'}
    </div>
  </section>`
}

const styles = `
:root {
  color-scheme: light;
  --nav-width: 238px;
  --topbar-height: 64px;
  --base: #f8f9fc;
  --panel: #fff;
  --ink: #22242c;
  --muted: #647084;
  --border: #e4e8f0;
  --accent: #3949a0;
  --accent-strong: #303d89;
  --tint: #eaedf9;
  font: 15px/1.45 "Segoe UI Variable Text", "Segoe UI", Arial, sans-serif;
  background: var(--base);
  color: var(--ink);
}
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; min-width: 0; }
button, input { font: inherit; }
a { color: var(--accent-strong); text-decoration: none; }
a:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid #555fb4; outline-offset: 3px; }
h1, h2, h3, p { margin: 0; }
.skip-link { position: fixed; top: .5rem; left: .5rem; z-index: 10; padding: .6rem .9rem; background: var(--panel); transform: translateY(-160%); }
.skip-link:focus { transform: none; }
.portal-topbar { position: sticky; top: 0; z-index: 3; display: flex; align-items: center; gap: 20px; height: var(--topbar-height); background: var(--panel); border-bottom: 1px solid var(--border); }
.portal-brand { display: flex; align-items: center; width: var(--nav-width); min-width: var(--nav-width); height: 100%; padding: 0 22px; }
.portal-brand img { display: block; width: 128px; height: auto; object-fit: contain; }
.breadcrumbs { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: .87rem; }
.breadcrumbs strong { color: var(--ink); font-weight: 680; }
.office { display: flex; align-items: center; gap: 10px; margin-left: auto; padding-right: 25px; font-size: .85rem; }
.office small { display: block; color: var(--muted); }
.office-avatar { display: grid; place-items: center; width: 34px; height: 34px; color: var(--accent-strong); background: var(--tint); border-radius: 50%; font-weight: 700; }
.portal-sidebar { position: fixed; inset: var(--topbar-height) auto 0 0; width: var(--nav-width); background: var(--panel); border-right: 1px solid var(--border); padding: 24px 12px; }
.sidebar-label { padding: 0 11px 8px; color: var(--muted); font-size: .73rem; font-weight: 750; text-transform: uppercase; letter-spacing: .055em; }
.sidebar-context, .sidebar-current { display: flex; align-items: center; gap: 11px; padding: 10px 11px; border-radius: 9px; color: var(--muted); font-size: .9rem; white-space: nowrap; }
.sidebar-current { color: var(--accent-strong); background: var(--tint); font-weight: 700; }
.sidebar-icon { flex: none; width: 19px; height: 19px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.workspace-content { margin-left: var(--nav-width); max-width: 1500px; padding: 32px clamp(18px, 3vw, 46px) 52px; }
@media (max-width: 1050px) { :root { --nav-width: 208px; } }
@media (max-width: 820px) {
  .portal-brand { width: auto; min-width: 0; padding-left: 15px; }
  .portal-topbar { gap: 8px; }
  .office { padding-right: 15px; }
  .portal-sidebar { position: static; display: flex; flex-wrap: wrap; align-items: center; gap: 7px; padding: 8px 13px; width: auto; border-right: none; border-bottom: 1px solid var(--border); }
  .sidebar-label { padding: 0 3px 0 0; font-size: .68rem; }
  .sidebar-context, .sidebar-current { padding: 7px; font-size: .77rem; gap: 6px; }
  .workspace-content { margin-left: 0; padding: 19px 14px 38px; }
}
@media (max-width: 630px) {
  .breadcrumbs { display: none; }
}
@media (max-width: 345px) {
  .office { gap: 5px; }
  .office-avatar { display: none; }
}
`
