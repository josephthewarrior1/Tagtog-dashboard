'use strict';

const assert = require('node:assert/strict');
const {createHash, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {createPortalSessions} = require('../portal-sessions.cjs');

let DatabaseSync;
try { ({DatabaseSync} = require('node:sqlite')); }
catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }

test('Portal storage protects session contents and rejects an altered record without dropping healthy sessions',
  {skip: !DatabaseSync && 'Persistent Portal sessions require Node with node:sqlite'}, t => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tagtog-session-storage-')));
    t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
    const file = path.join(directory, 'sessions.sqlite');
    const issuer = 'https://iam.example.test';
    const options = {file, key:randomBytes(32)};
    const makeSession = suffix => ({
      id: randomBytes(32).toString('base64url'),
      issuer,
      email: 'forge-' + suffix + '@example.test',
      pmsStaff: false,
      accessToken: 'synthetic-opaque-access-token-' + suffix,
      refreshToken: 'synthetic-opaque-refresh-token-' + suffix,
      accessExpiresAt: Date.now() + 3600000,
      expiresAt: Date.now() + 3600000,
      csrfToken: randomBytes(32).toString('base64url'),
      user: {id:suffix, roles:['UNPERSISTED_ROLE']},
    });
    const healthy = makeSession(1);
    const altered = makeSession(2);

    const store = createPortalSessions(options, [issuer]);
    try {
      store.set(healthy.id, healthy);
      store.set(altered.id, altered);
      assert.throws(() => createPortalSessions(options, [issuer]), /locked/i);
    } finally {
      store.close();
    }
    const encryptedFile = fs.readFileSync(file);
    for (const value of [healthy.id, healthy.email, healthy.accessToken, healthy.refreshToken,
      healthy.csrfToken, healthy.user.roles[0]]) {
      assert.equal(encryptedFile.includes(value), false);
    }
    assert.throws(() => createPortalSessions({...options, key:randomBytes(32)}, [issuer]));

    const db = new DatabaseSync(file);
    try {
      const hash = createHash('sha256').update(altered.id).digest();
      db.prepare('UPDATE portal_sessions SET expires_at = expires_at + 1000 WHERE id_hash = ?').run(hash);
    } finally {
      db.close();
    }
    const reopened = createPortalSessions(options, [issuer]);
    try {
      assert.deepEqual(reopened.get(healthy.id)?.user, {id:healthy.user.id});
      assert.equal(reopened.get(healthy.id)?.refreshToken, healthy.refreshToken);
      assert.equal(reopened.get(healthy.id)?.expiresAt, healthy.expiresAt);
      assert.equal(reopened.get(altered.id), undefined);
    } finally {
      reopened.close();
    }
  });
