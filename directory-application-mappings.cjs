'use strict';

const {constants} = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const defaultFile = path.join(__dirname, '.local', 'directory-app-mappings.json');
const applications = new Set(['PMS', 'CRM', 'EMS']);
const maxFileSize = 512 * 1024;
const validId = value => Number.isSafeInteger(value) && value > 0;

async function readDirectoryApplicationMappings(override) {
  const filename = override === undefined ? defaultFile : override;
  const invalid = () => new Error('Invalid application directory mappings');
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw invalid();

  let entry;
  try {
    entry = await fs.lstat(filename);
  } catch (error) {
    if (override === undefined && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!entry.isFile()) throw invalid();

  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > maxFileSize
        || (process.platform !== 'win32' && (stat.mode & 0o037))) throw invalid();

    const bytes = Buffer.alloc(stat.size + 1);
    const {bytesRead} = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw invalid();
    const records = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    if (!Array.isArray(records)) throw invalid();

    const seen = new Set();
    return records.map(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).length !== 3) throw invalid();
      const {companyId, subject, application} = record;
      if (!validId(companyId) || !validId(subject) || !applications.has(application)) throw invalid();
      const key = `${companyId}:${subject}:${application}`;
      if (seen.has(key)) throw invalid();
      seen.add(key);
      return {companyId, subject, application};
    });
  } finally {
    await file.close();
  }
}

module.exports = {readDirectoryApplicationMappings};
