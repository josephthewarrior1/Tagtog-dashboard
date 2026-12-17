'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual} = require('node:crypto');

const keyLabel = Buffer.from('TAGTOG Portal session key v1');
const rowLabel = Buffer.from('TAGTOG Portal session row v1');
const keyProof = Buffer.from('TAGTOG Portal session store');
const nonceLength = 12;
const tagLength = 16;
const maxSessionBytes = 65536;

function privatePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file !== path.normalize(file)) {
    throw new Error('Expected an absolute canonical Portal session file path');
  }
  const directory = path.dirname(file);
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || fs.realpathSync(directory) !== directory ||
      (process.getuid && (directoryStat.uid !== process.getuid() || (directoryStat.mode & 0o777) !== 0o700))) {
    throw new Error('Expected a private Portal session directory');
  }

  try {
    fs.closeSync(fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const fileStat = fs.lstatSync(file);
  if (!fileStat.isFile() || fileStat.nlink !== 1 ||
      (process.getuid && (fileStat.uid !== process.getuid() || (fileStat.mode & 0o777) !== 0o600))) {
    throw new Error('Expected a private Portal session file');
  }
  return file;
}

function idHash(id) {
  return createHash('sha256').update(id, 'utf8').digest();
}

function rowAad(hash, expiresAt) {
  const expiry = Buffer.alloc(8);
  expiry.writeBigUInt64BE(BigInt(expiresAt));
  return Buffer.concat([rowLabel, hash, expiry]);
}

function seal(key, plain, aad) {
  const nonce = randomBytes(nonceLength);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const payload = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), payload]);
}

function unseal(key, sealed, aad) {
  const value = Buffer.from(sealed);
  if (value.length <= nonceLength + tagLength || value.length > maxSessionBytes + nonceLength + tagLength) {
    throw new Error('Invalid encrypted Portal session record');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, nonceLength));
  decipher.setAAD(aad);
  decipher.setAuthTag(value.subarray(nonceLength, nonceLength + tagLength));
  return Buffer.concat([decipher.update(value.subarray(nonceLength + tagLength)), decipher.final()]);
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sessionData(id, session, issuers) {
  const {issuer, email, pmsStaff, accessToken, refreshToken, accessExpiresAt, expiresAt, csrfToken, user} = session;
  const text = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
  if (!text(id, 128) || id !== session.id || !issuers.has(issuer) || !text(email, 1024) ||
      typeof pmsStaff !== 'boolean' || !text(accessToken, 24576) || !text(refreshToken, 24576) ||
      !positiveInteger(accessExpiresAt) || !positiveInteger(expiresAt) || !text(csrfToken, 128) ||
      !positiveInteger(user?.id)) {
    throw new Error('Invalid persistent Portal session');
  }
  const data = {id, issuer, email, pmsStaff, accessToken, refreshToken, accessExpiresAt, expiresAt, csrfToken,
    user: {id: user.id}};
  if (typeof user.passwordChangeRequired === 'boolean') data.user.passwordChangeRequired = user.passwordChangeRequired;
  for (const field of ['officeCompanyId', 'officeSubject', 'projectImportSubject']) {
    if (session[field] === undefined) continue;
    if (!positiveInteger(session[field])) throw new Error('Invalid persistent Portal session subject');
    data[field] = session[field];
  }
  if (session.browserLogout === true) data.browserLogout = true;
  if (typeof session.passwordAuthenticated === 'boolean') data.passwordAuthenticated = session.passwordAuthenticated;
  return data;
}

function transaction(db, write, begin = 'BEGIN IMMEDIATE') {
  db.exec(begin);
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function loadPersistent(options, issuers, sessions) {
  if (!Buffer.isBuffer(options.key) || options.key.length !== 32) throw new Error('Invalid Portal session storage key');
  const key = Buffer.from(options.key);
  // A Portal with no persistent storage configured can still run without node:sqlite.
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(privatePath(options.file));
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL');
    transaction(db, () => {
      if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
        throw new Error('Unsupported Portal session journal mode');
      }
      db.exec(
        'CREATE TABLE IF NOT EXISTS portal_session_key (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), sealed BLOB NOT NULL) STRICT;' +
        'CREATE TABLE IF NOT EXISTS portal_sessions (id_hash BLOB NOT NULL PRIMARY KEY CHECK (length(id_hash) = 32), ' +
        'expires_at INTEGER NOT NULL, sealed BLOB NOT NULL) STRICT, WITHOUT ROWID;'
      );
      const verifier = db.prepare('SELECT sealed FROM portal_session_key WHERE singleton = 1').get();
      if (!verifier) {
        if (db.prepare('SELECT 1 FROM portal_sessions LIMIT 1').get()) throw new Error('Missing Portal session key verifier');
        db.prepare('INSERT INTO portal_session_key (singleton, sealed) VALUES (1, ?)').run(seal(key, keyProof, keyLabel));
      } else {
        const proof = unseal(key, verifier.sealed, keyLabel);
        if (proof.length !== keyProof.length || !timingSafeEqual(proof, keyProof)) {
          throw new Error('Portal session storage key does not match');
        }
      }

      const now = Date.now();
      db.prepare('DELETE FROM portal_sessions WHERE expires_at <= ?').run(now);
      const invalidRows = [];
      for (const row of db.prepare('SELECT id_hash, expires_at, sealed FROM portal_sessions').iterate()) {
        const hash = Buffer.from(row.id_hash);
        try {
          const plain = unseal(key, row.sealed, rowAad(hash, row.expires_at));
          const parsed = JSON.parse(plain.toString('utf8'));
          const data = sessionData(parsed.id, parsed, issuers);
          if (data.expiresAt !== row.expires_at || !timingSafeEqual(idHash(data.id), hash)) {
            throw new Error('Invalid Portal session record binding');
          }
          sessions.set(data.id, data);
        } catch {
          invalidRows.push(hash);
        }
      }
      if (invalidRows.length) {
        const removeInvalid = db.prepare('DELETE FROM portal_sessions WHERE id_hash = ?');
        for (const hash of invalidRows) removeInvalid.run(hash);
      }
    }, 'BEGIN EXCLUSIVE');

    const insert = db.prepare('INSERT INTO portal_sessions (id_hash, expires_at, sealed) VALUES (?, ?, ?)');
    const update = db.prepare('UPDATE portal_sessions SET expires_at = ?, sealed = ? WHERE id_hash = ?');
    const remove = db.prepare('DELETE FROM portal_sessions WHERE id_hash = ?');
    function record(id, session) {
      const data = sessionData(id, session, issuers);
      const plain = Buffer.from(JSON.stringify(data));
      if (plain.length > maxSessionBytes) throw new Error('Persistent Portal session is too large');
      const hash = idHash(id);
      return {hash, expiresAt: data.expiresAt, sealed: seal(key, plain, rowAad(hash, data.expiresAt))};
    }

    return {
      set(id, session) {
        const {hash, expiresAt, sealed} = record(id, session);
        insert.run(hash, expiresAt, sealed);
      },
      save(session) {
        const {hash, expiresAt, sealed} = record(session.id, session);
        if (Number(update.run(expiresAt, sealed, hash).changes) !== 1) {
          throw new Error('Portal session record no longer exists');
        }
      },
      deleteMany(ids) {
        transaction(db, () => {
          for (const id of ids) remove.run(idHash(id));
        });
      },
      close() {
        try { db.close(); } finally { key.fill(0); }
      },
    };
  } catch (error) {
    try { db.close(); } finally { key.fill(0); }
    throw error;
  }
}

function createPortalSessions(options, issuers) {
  const sessions = new Map();
  const disk = options ? loadPersistent(options, new Set(issuers), sessions) : null;
  let closed = false;
  const store = {
    get size() { return sessions.size; },
    get(id) { return sessions.get(id); },
    has(id) { return sessions.has(id); },
    entries() { return sessions.entries(); },
    [Symbol.iterator]() { return sessions.entries(); },
    set(id, session) {
      if (closed) throw new Error('Portal session store is closed');
      disk?.set(id, session);
      sessions.set(id, session);
      return store;
    },
    save(session) {
      if (sessions.get(session.id) !== session) return false;
      disk?.save(session);
      return true;
    },
    delete(id) {
      return store.deleteMany([id]) > 0;
    },
    deleteMany(ids) {
      const existing = [...new Set(ids)].filter(id => sessions.has(id));
      if (existing.length) {
        disk?.deleteMany(existing);
        for (const id of existing) sessions.delete(id);
      }
      return existing.length;
    },
    close() {
      if (closed) return;
      closed = true;
      try { disk?.close(); } finally { sessions.clear(); }
    },
  };
  return store;
}

module.exports = {createPortalSessions};
