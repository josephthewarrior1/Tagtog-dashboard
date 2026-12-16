'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const {Readable} = require('node:stream');
const {createDirectoryBridge, isDirectoryPage, isDirectoryAction} = require('../directory-pilot.cjs');

const canonical = 'https://portal.tagtog.id';

test('live Directory creation uses the approved office, Portal origin, and loopback bridge', async () => {
  const pilot = {live: true, companyId: 1, origin: 'http://127.0.0.1:4396', key: randomBytes(32).toString('hex')};
  const config = {pilot, portalOrigin: canonical};
  for (const override of [
    {portalOrigin: 'https://unrelated.invalid'},
    {pilot: {...pilot, companyId: 2}},
    {pilot: {...pilot, origin: 'https://unrelated.invalid'}},
    {pilot: {...pilot, live: false}},
  ]) {
    assert.throws(() => createDirectoryBridge({...config, ...override}), /Invalid Directory bridge/);
  }
  assert.ok(isDirectoryPage('/directory/new'));
  assert.ok(isDirectoryAction('/directory/companies/new'));
  assert.ok(!isDirectoryAction('/directory/companies/new/other'));

  const form = () => Object.assign(Readable.from([Buffer.from('displayName=Example')]), {
    method: 'POST', headers: {origin: canonical, 'content-type': 'application/x-www-form-urlencoded'},
  });
  const path = new URL('/directory/companies/new', canonical);
  let forwarded = 0;
  const bridge = createDirectoryBridge({...config, HttpError: Error, fetch: async (url, options) => {
    forwarded++;
    assert.equal(url, pilot.origin + path.pathname);
    assert.equal(options.headers.Origin, canonical);
    assert.equal(options.headers['X-TAGTOG-Directory-Bridge'], pilot.key);
    assert.equal(options.body.toString(), 'displayName=Example');
    return new Response(null, {status: 303, headers: {Location: '/directory?created=example'}});
  }});
  const outside = form();
  outside.headers.origin = 'https://unrelated.invalid';
  await assert.rejects(bridge.forward(outside, {}, path));
  assert.equal(forwarded, 0);
  await bridge.forward(form(), {writeHead(status) { assert.equal(status, 303); }, end() {}}, path);
  assert.equal(forwarded, 1);
});

test('creating a profile respects aliases, active tenant, and bounded native source lookup', async t => {
  let DatabaseSync;
  try { ({DatabaseSync} = require('node:sqlite')); }
  catch (error) {
    if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') return t.skip('Directory requires Node with SQLite');
    throw error;
  }
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {openDirectoryStore} = await import('../docker/local/directory/directory-store.mjs');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tagtog-directory-test-'));
  const database = path.join(fixture, 'directory.sqlite');
  const seed = new DatabaseSync(database);
  seed.exec(`
    CREATE TABLE directory_companies (
      tenant_key TEXT, directory_company_id TEXT, display_name TEXT, profile_status TEXT,
      PRIMARY KEY (tenant_key, directory_company_id)
    );
    CREATE TABLE company_source_links (
      tenant_key TEXT, source_app TEXT, source_dataset TEXT, entity_type TEXT, legacy_id TEXT,
      directory_company_id TEXT, original_name TEXT, snapshot_date TEXT, snapshot_sha256 TEXT
    );
    CREATE TABLE pilot_link_decisions (
      tenant_key TEXT, directory_company_id TEXT, decision_date TEXT, status TEXT, evidence TEXT
    );
    INSERT INTO directory_companies VALUES ('office-a','abc','Example Studio','pilot'), ('office-b','abc','Example Studio','pilot');
    INSERT INTO company_source_links VALUES ('office-a','CRM','test-crm','Company','10','abc','Studio Alias',NULL,NULL),
        ('office-a','PMS','test-pms','Client','11','abc','Agency',NULL,NULL),
        ('office-b','CRM','test-crm','Company','20','abc','Other Alias',NULL,NULL);
  `);
  seed.close();
  const store = openDirectoryStore(database, 'office-a', []);
  try {
    const browse = options => store.browse({query:'', app:'', page:1, pageSize:1, ...options});
    assert.equal(browse({query:'Other Alias'}).count, 0);
    assert.equal(store.searchCompanyReferences('Other Alias', 5).length, 0);
    assert.deepEqual(store.searchCompanyReferences("Example Agency alias", 5).map(row => row.id), ['abc']);
    assert.equal(store.searchCompanyReferences("Studio '", 5).length, 0);
    assert.deepEqual(browse({query:'alias', app:'PMS'}).rows[0].links.map(link => link.legacyId), ['10','11']);
    assert.equal(store.createCompany(' STUDIO   ALIAS ').matches[0].id, 'abc');
    const created = store.createCompany('Other Alias');
    assert.equal(created.status, 'created');
    assert.equal(store.getProfile(created.id).displayName, 'Other Alias');
    assert.equal(store.createCompany('other alias').matches[0].id, created.id);
    assert.deepEqual(store.findSourceIds('CRM', 'test-crm', 'Company', ['example', 'alias'], 1), ['10']);
    assert.deepEqual(store.findSourceIds('CRM', 'test-crm', 'Company', ['other'], 1), []);
    assert.equal(browse({page:4}).page, 2);
    assert.deepEqual(browse({page:2}).rows[0].links, []);
    assert.equal(browse({app:'CRM'}).count, 1);
    assert.equal(store.rename(created.id, 0, 'alpha'), 'saved');
    assert.equal(browse({}).rows[0].id, created.id);
    assert.deepEqual(store.searchCompanyReferences('', 1).map(row => row.id), [created.id]);
    assert.deepEqual(browse({page:2}).rows[0].links.map(link => link.app), ['CRM','PMS']);
  } finally {
    store.close();
    fs.rmSync(fixture, {recursive: true, force: true});
  }
});
