'use strict';
/**
 * 비밀번호 scrypt 해시·검증, 시도 제한.
 * OWASP: N=2^14, r=8, p=5. 구 p=1 해시는 검증 후 성공 시에만 재해시.
 */
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);

/** 신규 저장용 OWASP 권고 구성 */
const SCRYPT = Object.freeze({
  N: 16384,
  r: 8,
  p: 5,
  keylen: 64,
  maxmem: 128 * 1024 * 1024,
});

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 20;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX = 10;
const HASH_CONCURRENCY = Math.max(1, Number(process.env.LOUNGE_HASH_CONCURRENCY) || 2);

let hashInFlight = 0;
const hashWaiters = [];

function acquireHashSlot() {
  if (hashInFlight < HASH_CONCURRENCY) {
    hashInFlight++;
    return Promise.resolve();
  }
  return new Promise((resolve) => hashWaiters.push(resolve));
}

function releaseHashSlot() {
  const next = hashWaiters.shift();
  if (next) next();
  else hashInFlight--;
}

function encodeHash(salt, hash, { N, r, p }) {
  return `scrypt$N=${N}$r=${r}$p=${p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function parseStored(stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return null;
  const parts = stored.split('$');
  if (parts.length !== 6) return null;
  return {
    N: Number(parts[1].slice(2)),
    r: Number(parts[2].slice(2)),
    p: Number(parts[3].slice(2)),
    salt: Buffer.from(parts[4], 'base64url'),
    expected: Buffer.from(parts[5], 'base64url'),
  };
}

function needsRehash(stored) {
  const p = parseStored(stored);
  if (!p) return true;
  return p.N !== SCRYPT.N || p.r !== SCRYPT.r || p.p !== SCRYPT.p;
}

async function hashPasswordAsync(password) {
  await acquireHashSlot();
  try {
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(password, salt, SCRYPT.keylen, {
      N: SCRYPT.N,
      r: SCRYPT.r,
      p: SCRYPT.p,
      maxmem: SCRYPT.maxmem,
    });
    return encodeHash(salt, hash, SCRYPT);
  } finally {
    releaseHashSlot();
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  return encodeHash(salt, hash, SCRYPT);
}

async function verifyPasswordAsync(password, stored) {
  const parsed = parseStored(stored);
  if (!parsed) return false;
  await acquireHashSlot();
  try {
    const actual = await scryptAsync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT.maxmem,
    });
    if (actual.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  } finally {
    releaseHashSlot();
  }
}

function verifyPassword(password, stored) {
  const parsed = parseStored(stored);
  if (!parsed) return false;
  let actual;
  try {
    actual = crypto.scryptSync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT.maxmem,
    });
  } catch {
    return false;
  }
  if (actual.length !== parsed.expected.length) return false;
  return crypto.timingSafeEqual(actual, parsed.expected);
}

function digestToken(raw) {
  return crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex');
}

function validateUsername(u) {
  return typeof u === 'string' && USERNAME_RE.test(u);
}

function validatePassword(p) {
  return typeof p === 'string' && p.length >= 8 && p.length <= 128;
}

function createRateLimiter() {
  const buckets = new Map();
  function key(kind, id) {
    return kind + ':' + id;
  }
  function prune(now) {
    if (buckets.size < 500) return;
    for (const [k, v] of buckets) {
      if (v.resetAt < now) buckets.delete(k);
    }
  }
  function check(kind, id, max, windowMs) {
    const now = Date.now();
    prune(now);
    const k = key(kind, id);
    let b = buckets.get(k);
    if (!b || b.resetAt < now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(k, b);
    }
    if (b.count >= max) return { ok: false, retryAfterMs: b.resetAt - now };
    b.count++;
    return { ok: true };
  }
  return {
    login(id) {
      return check('login', id, LOGIN_MAX, LOGIN_WINDOW_MS);
    },
    register(id) {
      return check('register', id, REGISTER_MAX, REGISTER_WINDOW_MS);
    },
  };
}

module.exports = {
  SCRYPT,
  HASH_CONCURRENCY,
  SESSION_TTL_MS,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  needsRehash,
  digestToken,
  validateUsername,
  validatePassword,
  createRateLimiter,
};
