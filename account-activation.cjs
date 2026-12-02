'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { normalizeEmail } = require('./iam-routing.cjs');
const { readPrivateHexKey } = require('./private-key-file.cjs');

const badInvitation = 'Kode aktivasi atau email tidak cocok atau sudah kedaluwarsa. Hubungi admin kantor untuk meminta kode baru.';
const serviceUnavailable = 'Aktivasi sedang tidak tersedia. Coba lagi sebentar.';
const loopback = 'http://127.0.0.1:16886';
const windowMs = 60_000;

function readFields(body, makeError) {
  if (Object.keys(body).length !== 3 || typeof body.email !== 'string'
      || typeof body.code !== 'string' || typeof body.password !== 'string') {
    throw makeError(400, badInvitation);
  }
  const email = normalizeEmail(body.email);
  const code = body.code.trim();
  const password = body.password;
  if (body.email.length > 320 || !/^[^\s@\u0000-\u001f\u007f-\u009f]+@[^\s@\u0000-\u001f\u007f-\u009f]+$/u.test(email)
      || Buffer.from(email, 'utf8').toString('utf8') !== email
      || body.code.length > 64 || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
    throw makeError(400, badInvitation);
  }
  if (Buffer.byteLength(password, 'utf8') > 72 || [...password].length < 12
      || /[\u0000-\u001f\u007f-\u009f]/u.test(password)
      || Buffer.from(password, 'utf8').toString('utf8') !== password) {
    throw makeError(400, 'Pakai minimal 12 karakter. Gunakan password yang lebih pendek jika banyak memakai emoji atau karakter khusus.');
  }
  return { email, code, password };
}

function activationConfigured(helper, keyFile, routing) {
  if (helper === undefined && keyFile === undefined) return false;
  if (helper !== loopback || !routing.pmsStaffEnabled || typeof keyFile !== 'string' || !path.isAbsolute(keyFile)) {
    throw new Error('Invalid activation helper configuration');
  }
  return true;
}

async function validateActivationConfig(helper, keyFile, routing) {
  if (activationConfigured(helper, keyFile, routing)) await readPrivateHexKey(keyFile);
}

function createAccountActivation({ helper, keyFile, routing, fetch, makeError }) {
  if (!activationConfigured(helper, keyFile, routing)) return null;

  const rateKey = crypto.randomBytes(32);
  const perEmail = new Map();
  let startedAt = Date.now();
  let attempts = 0;
  let inFlight = 0;

  function takeAttempt(email) {
    const now = Date.now();
    if (now - startedAt >= windowMs) {
      perEmail.clear();
      startedAt = now;
      attempts = 0;
    }
    const key = crypto.createHmac('sha256', rateKey).update(email).digest('base64url');
    const emailAttempts = perEmail.get(key) || 0;
    if (attempts >= 90 || emailAttempts >= 8 || inFlight >= 6) {
      throw makeError(429, 'Terlalu banyak percobaan aktivasi. Tunggu satu menit.');
    }
    attempts++;
    perEmail.set(key, emailAttempts + 1);
  }

  return async function activate(body) {
    const fields = readFields(body, makeError);
    takeAttempt(fields.email);
    inFlight++;
    try {
      const selected = await routing.selectPms(fields.email).catch(() => {
        throw makeError(503, serviceUnavailable);
      });
      if (selected !== routing.modern) throw makeError(400, badInvitation);
      const key = await readPrivateHexKey(keyFile).catch(() => {
        throw makeError(503, serviceUnavailable);
      });
      const response = await fetch(loopback + '/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(fields),
        redirect: 'error',
        signal: AbortSignal.timeout(6_000)
      }).catch(() => {
        throw makeError(503, serviceUnavailable);
      });
      if (response.status === 400 || response.status === 429) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 429) throw makeError(429, 'Terlalu banyak percobaan aktivasi. Tunggu satu menit.');
        throw makeError(400, badInvitation);
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw makeError(503, serviceUnavailable);
      }
      const result = await response.json().catch(() => null);
      if (result?.activated !== true) throw makeError(503, serviceUnavailable);
      return { activated: true };
    } finally {
      inFlight--;
    }
  };
}

module.exports = { createAccountActivation, validateActivationConfig };
