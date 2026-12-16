import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { openDirectoryReview } from './directory-review-store.mjs'

const companyNameKey = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

export function openDirectoryStore(database, tenant, candidates) {
  const db = new DatabaseSync(database)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000')
  db.function('directory_name_key', { deterministic: true }, companyNameKey)
  db.exec('BEGIN IMMEDIATE')
  try {
    const columns = db.prepare('PRAGMA table_info(directory_companies)').all()
    if (!columns.some(column => column.name === 'display_name_version')) {
      db.exec('ALTER TABLE directory_companies ADD COLUMN display_name_version INTEGER NOT NULL DEFAULT 0')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS company_source_links_by_profile
        ON company_source_links (tenant_key, directory_company_id, source_app);
      CREATE INDEX IF NOT EXISTS directory_companies_by_name
        ON directory_companies (tenant_key, display_name COLLATE NOCASE, directory_company_id);
      CREATE TABLE IF NOT EXISTS directory_imported_profiles (
        tenant_key TEXT NOT NULL,
        directory_company_id TEXT NOT NULL,
        PRIMARY KEY (tenant_key, directory_company_id),
        FOREIGN KEY (tenant_key, directory_company_id)
          REFERENCES directory_companies (tenant_key, directory_company_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS directory_name_changes (
        tenant_key TEXT NOT NULL,
        directory_company_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        previous_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (tenant_key, directory_company_id, revision),
        FOREIGN KEY (tenant_key, directory_company_id)
          REFERENCES directory_companies (tenant_key, directory_company_id)
      )
    `)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    db.close()
    throw error
  }

  const review = openDirectoryReview(db, tenant, candidates)
  // Native app overlays request each returned ID, so only publish profiles used as shared data.
  const managedLinks = `
    FROM company_source_links AS l
    JOIN directory_companies AS c USING (tenant_key, directory_company_id)
    LEFT JOIN directory_imported_profiles AS imported USING (tenant_key, directory_company_id)
    WHERE l.tenant_key = ? AND l.source_app = ? AND l.source_dataset = ? AND l.entity_type = ?
      AND (imported.directory_company_id IS NULL OR c.display_name_version > 0)
  `
  const sourceIds = db.prepare(`
    SELECT l.legacy_id AS id ${managedLinks} ORDER BY l.legacy_id
  `)
  const findSourceIds = db.prepare(`
    SELECT l.legacy_id AS id ${managedLinks}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS term
        WHERE instr(lower(c.display_name), lower(term.value)) = 0
          AND NOT EXISTS (
            SELECT 1 FROM company_source_links AS alias
            WHERE alias.tenant_key = c.tenant_key
              AND alias.directory_company_id = c.directory_company_id
              AND instr(lower(alias.original_name), lower(term.value)) > 0
          )
      )
      ORDER BY l.legacy_id LIMIT ?
  `)
  const bySource = db.prepare(`
    SELECT c.directory_company_id AS id, c.display_name AS displayName ${managedLinks}
      AND l.legacy_id = ?
  `)
  const getLinks = db.prepare(`
    SELECT source_app AS app, entity_type AS entity, legacy_id AS legacyId, original_name AS originalName
      FROM company_source_links WHERE tenant_key = ? AND directory_company_id = ?
     ORDER BY source_app, entity_type, legacy_id
  `)
  const pageLinks = db.prepare(`
    SELECT directory_company_id AS id, source_app AS app, entity_type AS entity,
           legacy_id AS legacyId, original_name AS originalName
      FROM company_source_links
     WHERE tenant_key = ? AND directory_company_id IN (SELECT value FROM json_each(?))
     ORDER BY directory_company_id, source_app, entity_type, legacy_id
  `)
  const listRows = db.prepare(`
    SELECT directory_company_id AS id, display_name AS displayName, display_name_version AS version
      FROM directory_companies WHERE tenant_key = ? ORDER BY display_name
  `)
  const countProfiles = db.prepare('SELECT count(*) AS total FROM directory_companies WHERE tenant_key = ?')
  // Collect matching aliases once per term, not once per profile visited in name order.
  const matchesName = `(instr(lower(c.display_name), lower(?)) > 0 OR c.directory_company_id IN (
    SELECT directory_company_id FROM company_source_links
     WHERE tenant_key = ? AND instr(lower(original_name), lower(?)) > 0
  ))`
  const nameArgs = term => [term, tenant, term]
  const filters = `
    FROM directory_companies AS c WHERE c.tenant_key = ?
     AND (? = '' OR c.directory_company_id IN (
       SELECT directory_company_id FROM company_source_links WHERE tenant_key = ? AND source_app = ?
     ))
     AND (? = '' OR ${matchesName})
  `
  const countResults = db.prepare('SELECT count(*) AS total ' + filters)
  const pageRows = db.prepare(`
    SELECT c.directory_company_id AS id, c.display_name AS displayName, c.display_name_version AS version
    ${filters}
    ORDER BY c.display_name COLLATE NOCASE, c.directory_company_id
    LIMIT ? OFFSET ?
  `)
  const getCompany = db.prepare(`
    SELECT directory_company_id AS id, display_name AS displayName, display_name_version AS version
      FROM directory_companies WHERE tenant_key = ? AND directory_company_id = ?
  `)
  const findCompanyNames = db.prepare(`
    SELECT c.directory_company_id AS id, c.display_name AS displayName
      FROM directory_companies AS c
     WHERE c.tenant_key = ? AND (
       directory_name_key(c.display_name) = ? OR EXISTS (
         SELECT 1 FROM company_source_links AS l
          WHERE l.tenant_key = c.tenant_key AND l.directory_company_id = c.directory_company_id
            AND directory_name_key(l.original_name) = ?
       )
     )
     ORDER BY c.display_name COLLATE NOCASE, c.directory_company_id
  `)
  const insertProfile = db.prepare(`
    INSERT INTO directory_companies (tenant_key, directory_company_id, display_name, profile_status)
    VALUES (?, ?, ?, 'pilot')
  `)
  function searchCompanyReferences(query, limit) {
    const terms = query ? [...new Set(query.split(/\s+/))] : []
    // Only the number of clauses varies. All search terms and tenant IDs stay bound.
    const conditions = terms.map(() => ' AND ' + matchesName).join('')
    return db.prepare(`
      SELECT c.directory_company_id AS id, c.display_name AS displayName
        FROM directory_companies AS c
       WHERE c.tenant_key = ? ${conditions}
       ORDER BY c.display_name COLLATE NOCASE, c.directory_company_id LIMIT ?
    `).all(tenant, ...terms.flatMap(nameArgs), limit)
  }
  const updateName = db.prepare(`
    UPDATE directory_companies
       SET display_name = ?, display_name_version = display_name_version + 1
     WHERE tenant_key = ? AND directory_company_id = ? AND display_name_version = ?
  `)
  const auditName = db.prepare(`
    INSERT INTO directory_name_changes
      (tenant_key, directory_company_id, revision, previous_name, display_name)
    VALUES (?, ?, ?, ?, ?)
  `)
  const enrich = row => ({ ...row, links: getLinks.all(tenant, row.id), source: 'TAGTOG' })

  function browse({ query, app, page, pageSize }) {
    const args = [tenant, app, tenant, app, query, ...nameArgs(query)]
    const total = countProfiles.get(tenant).total
    const count = app || query ? countResults.get(...args).total : total
    const pages = Math.max(1, Math.ceil(count / pageSize))
    const currentPage = Math.min(page, pages)
    const rows = pageRows.all(...args, pageSize, (currentPage - 1) * pageSize)
    const links = new Map(rows.map(row => [row.id, []]))
    if (rows.length) {
      for (const { id, ...link } of pageLinks.all(tenant, JSON.stringify([...links.keys()]))) {
        links.get(id).push(link)
      }
    }
    const profiles = rows.map(row => ({ ...row, links: links.get(row.id), source: 'TAGTOG' }))
    return { rows: profiles, total, count, pages, page: currentPage }
  }

  function rename(id, version, displayName) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = getCompany.get(tenant, id)
      if (!row || row.version !== version || row.displayName === displayName) {
        db.exec('COMMIT')
        if (!row) return 'missing'
        return row.version === version ? 'unchanged' : 'stale'
      }
      const updated = updateName.run(displayName, tenant, id, version)
      if (updated.changes !== 1) throw new Error('Directory rename affected an unexpected number of rows')
      auditName.run(tenant, id, version + 1, row.displayName, displayName)
      db.exec('COMMIT')
      return 'saved'
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function createCompany(displayName) {
    const key = companyNameKey(displayName)
    db.exec('BEGIN IMMEDIATE')
    try {
      const matches = findCompanyNames.all(tenant, key, key)
      if (matches.length) {
        db.exec('COMMIT')
        return { status: 'duplicate', matches }
      }
      const id = randomUUID()
      insertProfile.run(tenant, id, displayName)
      db.exec('COMMIT')
      return { status: 'created', id }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    close: () => db.close(),
    list: () => listRows.all(tenant).map(enrich),
    browse,
    searchCompanyReferences,
    getProfile: id => {
      const row = getCompany.get(tenant, id)
      return row ? enrich(row) : null
    },
    findBySource: (app, dataset, entity, legacyId) => {
      const row = bySource.get(tenant, app, dataset, entity, legacyId)
      return row ? enrich(row) : null
    },
    listSourceIds: (app, dataset, entity) => sourceIds.all(tenant, app, dataset, entity).map(row => row.id),
    findSourceIds: (app, dataset, entity, terms, limit) =>
      findSourceIds.all(tenant, app, dataset, entity, JSON.stringify(terms), limit).map(row => row.id),
    review,
    rename,
    createCompany,
  }
}
