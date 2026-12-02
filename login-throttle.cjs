'use strict';

const { isIP } = require('node:net');

const windowMs = 60_000;
const failuresPerAccount = 5;
const failuresPerSource = 30;
const pendingPerAccount = 2;
const attemptsInFlightOrFailedPerSource = 48;
const pendingLimit = 64;
const maxTrackedKeys = 4_096;
const proxyHeader = 'x-tagtog-client-ip';

function numericAddress(value) {
  if (typeof value !== 'string') return null;
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6 || value.includes('%')) return null;
  const address = new URL('http://[' + value + ']/').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(address);
  if (!mapped) return address;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
}

function loginSource(request, trustLocalProxy) {
  const peer = numericAddress(request.socket.remoteAddress);
  if (trustLocalProxy && (peer === '127.0.0.1' || peer === '::1')) {
    const values = request.headersDistinct[proxyHeader];
    if (values?.length === 1) return numericAddress(values[0]) ?? peer;
  }
  return peer ?? 'unknown';
}

function createLoginThrottle({ limited, clock = Date.now }) {
  const sources = new Map();
  const accounts = new Map();
  let pending = 0;

  function prune(buckets, now) {
    for (const [key, bucket] of buckets) {
      if (bucket.pending === 0 && bucket.until <= now) buckets.delete(key);
    }
  }

  function bucketFor(buckets, key, now) {
    const existing = buckets.get(key);
    if (existing) {
      if (existing.until <= now) {
        existing.failed = 0;
        existing.until = 0;
      }
      return existing;
    }
    if (buckets.size >= maxTrackedKeys) {
      prune(buckets, now);
      if (buckets.size >= maxTrackedKeys) throw limited();
    }
    const bucket = { failed: 0, pending: 0, until: 0 };
    buckets.set(key, bucket);
    return bucket;
  }

  function settle(buckets, key, bucket, rejected, now) {
    bucket.pending--;
    if (rejected) {
      if (bucket.until <= now) {
        bucket.failed = 0;
        bucket.until = now + windowMs;
      }
      bucket.failed++;
    } else if (bucket.pending === 0 && bucket.until <= now) {
      buckets.delete(key);
    }
  }

  return {
    start(source) {
      if (pending >= pendingLimit) throw limited();
      const sourceBucket = bucketFor(sources, source, clock());
      if (sourceBucket.failed >= failuresPerSource
        || sourceBucket.pending + sourceBucket.failed >= attemptsInFlightOrFailedPerSource) throw limited();
      pending++;
      sourceBucket.pending++;
      let accountKey;
      let accountBucket;
      return {
        identify(key) {
          const bucket = bucketFor(accounts, key, clock());
          if (bucket.pending >= pendingPerAccount
            || bucket.pending + bucket.failed >= failuresPerAccount) throw limited();
          accountKey = key;
          accountBucket = bucket;
          bucket.pending++;
        },
        finish(rejected) {
          pending--;
          const now = clock();
          settle(sources, source, sourceBucket, rejected, now);
          if (accountBucket) settle(accounts, accountKey, accountBucket, rejected, now);
        }
      };
    },
    prune() {
      const now = clock();
      prune(sources, now);
      prune(accounts, now);
    }
  };
}

module.exports = { createLoginThrottle, loginSource };
