import { createHash } from 'node:crypto'

const sourceIdentity = side => [side.app, side.dataset, side.entity, side.legacyId]
const sourceKey = side => JSON.stringify(sourceIdentity(side))

function newProfileId(tenant, side) {
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update(JSON.stringify(['tagtog-directory-review', tenant, ...sourceIdentity(side)]))
    .digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function inTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const outcome = operation()
    db.exec('COMMIT')
    return outcome
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function validateSide(side, app, dataset, entity) {
  return side?.app === app && side.dataset === dataset && side.entity === entity
    && /^\d{1,20}$/.test(side.legacyId) && typeof side.legacyId === 'string'
    && typeof side.originalName === 'string' && side.originalName.trim().length > 0
    && /^\d{4}-\d{2}-\d{2}$/.test(side.snapshotDate)
    && /^[0-9a-f]{64}$/i.test(side.snapshotSha256)
}

function candidateRow(row) {
  return { ...row, left: JSON.parse(row.left), right: JSON.parse(row.right) }
}

function planMerge(candidate, { profiles, absorbableProfiles, separatePairs }) {
  const leftKey = sourceKey(candidate.left)
  const rightKey = sourceKey(candidate.right)
  const leftProfile = profiles.get(leftKey)
  const rightProfile = profiles.get(rightKey)
  let target = leftProfile ?? rightProfile
  let absorbed
  if (leftProfile && rightProfile && leftProfile.id !== rightProfile.id) {
    if (absorbableProfiles.has(rightProfile.id)) {
      absorbed = rightProfile
    } else if (absorbableProfiles.has(leftProfile.id)) {
      target = rightProfile
      absorbed = leftProfile
    } else {
      return { reason: 'Kedua data sudah terhubung ke profil TAGTOG yang berbeda. Periksa profil tersebut sebelum menyatukannya.' }
    }
  }
  const joinedIds = new Set([leftProfile?.id, rightProfile?.id].filter(Boolean))
  const included = key => key === leftKey || key === rightKey || joinedIds.has(profiles.get(key)?.id)
  if (separatePairs.some(pair => included(sourceKey(pair.left)) && included(sourceKey(pair.right)))) {
    return { reason: 'Gabungan ini bertentangan dengan keputusan Tetap pisah yang sudah disimpan.' }
  }
  return { target, absorbed }
}

export function openDirectoryReview(db, tenant, candidates) {
  inTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS directory_review_candidates (
        tenant_key TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        left_source TEXT NOT NULL,
        right_source TEXT NOT NULL,
        reason TEXT NOT NULL,
        decision TEXT CHECK (decision IN ('merge', 'separate')),
        decided_at TEXT,
        result_profile_id TEXT,
        PRIMARY KEY (tenant_key, candidate_id),
        FOREIGN KEY (tenant_key, result_profile_id)
          REFERENCES directory_companies (tenant_key, directory_company_id),
        CHECK (
          (decision IS NULL AND decided_at IS NULL AND result_profile_id IS NULL)
          OR (decision = 'merge' AND decided_at IS NOT NULL AND result_profile_id IS NOT NULL)
          OR (decision = 'separate' AND decided_at IS NOT NULL AND result_profile_id IS NULL)
        )
      )
    `)
    const seed = db.prepare(`
      INSERT INTO directory_review_candidates (tenant_key, candidate_id, left_source, right_source, reason)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_key, candidate_id) DO NOTHING
    `)
    const seen = new Set()
    for (const { id, left, right, reason } of candidates) {
      if (!validateSide(left, 'CRM', 'kim-crm-snapshot', 'Company')
          || !validateSide(right, 'PMS', 'kim-pms-snapshot', 'Client')
          || id !== 'crm-' + left.legacyId + '-pms-' + right.legacyId || seen.has(id)
          || typeof reason !== 'string' || !reason.trim()) {
        throw new Error('Invalid directory review candidate in local audit fixture')
      }
      seen.add(id)
      seed.run(tenant, id, JSON.stringify(left), JSON.stringify(right), reason)
    }
  })

  const candidatesQuery = db.prepare(`
    SELECT candidate_id AS id, left_source AS left, right_source AS right, reason, decision,
           decided_at AS decidedAt, result_profile_id AS resultProfileId
      FROM directory_review_candidates WHERE tenant_key = ? ORDER BY rowid
  `)
  const companyColumns = new Set(db.prepare('PRAGMA table_info(directory_companies)').all().map(row => row.name))
  const nameVersion = companyColumns.has('display_name_version') ? 'c.display_name_version' : 'NULL'
  const verifiedName = companyColumns.has('legal_name_verified') ? 'c.legal_name_verified' : 'NULL'
  const profilesQuery = db.prepare(`
    SELECT l.source_app AS app, l.source_dataset AS dataset, l.entity_type AS entity, l.legacy_id AS legacyId,
           c.directory_company_id AS id, c.display_name AS displayName, l.original_name AS originalName,
           ${nameVersion} AS version, ${verifiedName} AS verifiedName
      FROM company_source_links AS l
      JOIN directory_companies AS c USING (tenant_key, directory_company_id)
     WHERE l.tenant_key = ?
  `)
  const historyTablesQuery = db.prepare(`
    SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('directory_imported_profiles', 'directory_name_changes')
  `)
  const auditProfilesQuery = db.prepare('SELECT directory_company_id AS id FROM pilot_link_decisions WHERE tenant_key = ?')
  const createProfile = db.prepare(`
    INSERT INTO directory_companies (tenant_key, directory_company_id, display_name, profile_status)
    VALUES (?, ?, ?, 'pilot')
  `)
  const auditProfile = db.prepare(`
    INSERT INTO pilot_link_decisions (tenant_key, directory_company_id, decision_date, status, evidence)
    VALUES (?, ?, date('now'), 'linked_local_pilot', ?)
  `)
  const addLink = db.prepare(`
    INSERT INTO company_source_links (tenant_key, source_app, source_dataset, entity_type, legacy_id,
                                    directory_company_id, original_name, snapshot_date, snapshot_sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const moveLink = db.prepare(`
    UPDATE company_source_links SET directory_company_id = ?
     WHERE tenant_key = ? AND source_app = ? AND source_dataset = ?
       AND entity_type = ? AND legacy_id = ? AND directory_company_id = ?
  `)
  const removeProfile = db.prepare('DELETE FROM directory_companies WHERE tenant_key = ? AND directory_company_id = ?')
  const saveDecision = db.prepare(`
    UPDATE directory_review_candidates
       SET decision = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), result_profile_id = ?
     WHERE tenant_key = ? AND candidate_id = ? AND decision IS NULL
  `)

  function readImportedProfiles(linkRows, candidateRows) {
    const tables = new Set(historyTablesQuery.all().map(row => row.name))
    const importedProfiles = new Set()
    const absorbableProfiles = new Set()
    if (!tables.has('directory_imported_profiles')) return { importedProfiles, absorbableProfiles }

    const imported = db.prepare('SELECT directory_company_id AS id FROM directory_imported_profiles WHERE tenant_key = ?').all(tenant)
    const locked = new Set(auditProfilesQuery.all(tenant).map(row => row.id))
    for (const row of candidateRows) {
      if (row.resultProfileId) locked.add(row.resultProfileId)
    }
    if (tables.has('directory_name_changes')) {
      const edited = db.prepare('SELECT DISTINCT directory_company_id AS id FROM directory_name_changes WHERE tenant_key = ?').all(tenant)
      for (const row of edited) locked.add(row.id)
    }

    const links = new Map()
    for (const row of linkRows) {
      // A repeated profile ID means the profile has multiple source records.
      links.set(row.id, links.has(row.id) ? null : row)
    }
    for (const { id } of imported) {
      importedProfiles.add(id)
      const link = links.get(id)
      if (link?.version === 0 && link.verifiedName === null && link.displayName === link.originalName.trim() && !locked.has(id)) {
        absorbableProfiles.add(id)
      }
    }
    return { importedProfiles, absorbableProfiles }
  }

  function readState() {
    const linkRows = profilesQuery.all(tenant)
    const profiles = new Map(linkRows.map(row =>
      [sourceKey(row), { id: row.id, displayName: row.displayName }]
    ))
    const rows = candidatesQuery.all(tenant).map(candidateRow)
    const imported = readImportedProfiles(linkRows, rows)
    const separatePairs = rows.filter(row => row.decision === 'separate')
    const candidateCounts = new Map()
    for (const row of rows) {
      for (const side of [row.left, row.right]) {
        const key = sourceKey(side)
        candidateCounts.set(key, (candidateCounts.get(key) ?? 0) + 1)
      }
    }
    return { rows, profiles, ...imported, separatePairs, candidateCounts }
  }

  function decorate(row, state, merge = row.decision ? null : planMerge(row, state)) {
    const sideInfo = side => {
      const key = sourceKey(side)
      return {
        ...side,
        profile: state.profiles.get(key) ?? null,
        alternatives: (state.candidateCounts.get(key) ?? 1) - 1,
      }
    }
    const left = sideInfo(row.left)
    const right = sideInfo(row.right)
    return {
      ...row, left, right,
      blockedReason: merge?.reason ?? null,
      mergeTargetName: merge && !merge.reason ? merge.target?.displayName ?? left.originalName : null,
      separateBlockedReason: !row.decision && left.profile && left.profile.id === right.profile?.id
        ? 'Kedua data sudah terhubung ke profil TAGTOG yang sama.' : null,
    }
  }

  function list() {
    const state = readState()
    return state.rows.map(row => decorate(row, state))
  }

  function get(id) {
    const state = readState()
    const row = state.rows.find(item => item.id === id)
    return row ? decorate(row, state) : null
  }

  function decide(id, decision) {
    if (decision !== 'merge' && decision !== 'separate') return { status: 'invalid' }
    return inTransaction(db, () => {
      const state = readState()
      const row = state.rows.find(item => item.id === id)
      if (!row) return { status: 'missing' }
      const merge = row.decision ? null : planMerge(row, state)
      const candidate = decorate(row, state, merge)
      if (candidate.decision === decision) return { status: 'unchanged', candidate }
      if (candidate.decision) {
        return { status: 'conflict', reason: 'Keputusan untuk pasangan ini sudah disimpan.', candidate }
      }
      const blocker = decision === 'merge' ? candidate.blockedReason : candidate.separateBlockedReason
      if (blocker) return { status: 'conflict', reason: blocker, candidate }

      let profileId = null
      if (decision === 'merge') {
        const { left, right, reason } = candidate
        profileId = merge.target?.id ?? newProfileId(tenant, left)
        if (!merge.target) {
          createProfile.run(tenant, profileId, left.originalName)
          auditProfile.run(tenant, profileId, reason)
        }
        for (const side of [left, right]) {
          if (!side.profile) {
            addLink.run(tenant, ...sourceIdentity(side), profileId, side.originalName,
              side.snapshotDate, side.snapshotSha256)
          } else if (side.profile.id === merge.absorbed?.id) {
            if (moveLink.run(profileId, tenant, ...sourceIdentity(side), side.profile.id).changes !== 1) {
              throw new Error('Directory source link was not moved')
            }
          }
        }
        if (merge.absorbed && removeProfile.run(tenant, merge.absorbed.id).changes !== 1) {
          throw new Error('Redundant directory profile was not removed')
        }
        if (state.importedProfiles.has(profileId)) {
          const activateProfile = db.prepare('DELETE FROM directory_imported_profiles WHERE tenant_key = ? AND directory_company_id = ?')
          if (activateProfile.run(tenant, profileId).changes !== 1) {
            throw new Error('Merged directory profile was not activated')
          }
        }
      }
      if (saveDecision.run(decision, profileId, tenant, id).changes !== 1) {
        throw new Error('Directory candidate decision was not saved')
      }
      return { status: 'saved', candidate: get(id) }
    })
  }

  return { list, get, decide }
}
