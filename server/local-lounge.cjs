'use strict';
/**
 * 빵빵즈 오락실 로컬 서버 — 인증·방·좌석·서버 권위 맞고/오목 + SQLite 재시작 복구.
 * 운영 push·배포·클라우드 리소스·결제는 범위 밖.
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadEngine } = require('./engine-loader.cjs');
const omok = require('./omok-engine.cjs');
const wallet = require('./wallet.cjs');
const { openStore } = require('./store.cjs');
const {
  hashPasswordAsync,
  verifyPasswordAsync,
  needsRehash,
  validateUsername,
  validatePassword,
  createRateLimiter,
  SESSION_TTL_MS,
  SCRYPT,
  HASH_CONCURRENCY,
} = require('./auth.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROFILE = process.env.LOUNGE_PROFILE || 'local';
if (PROFILE !== 'local' && PROFILE !== 'pilot') {
  console.error('[lounge] LOUNGE_PROFILE must be local or pilot');
  process.exit(1);
}
const PORT = Number(process.env.LOUNGE_PORT || 8787);
const HOST = process.env.LOUNGE_HOST || '127.0.0.1';
const AUTH_MODE = process.env.LOUNGE_AUTH || (PROFILE === 'pilot' ? 'invite' : 'test');
if (AUTH_MODE !== 'test' && AUTH_MODE !== 'invite') {
  console.error('[lounge] LOUNGE_AUTH must be test or invite');
  process.exit(1);
}
const TEST_HOOKS = process.env.LOUNGE_ALLOW_TEST_HOOKS === '1';
const FAIL_PERSIST = process.env.LOUNGE_FAIL_PERSIST === '1';
const SECURE_COOKIES =
  process.env.LOUNGE_SECURE === '1' || process.env.LOUNGE_SECURE === 'true';
const PUBLIC_ORIGIN = (process.env.LOUNGE_PUBLIC_ORIGIN || '').replace(/\/$/, '');
const TRUST_PROXY = process.env.LOUNGE_TRUST_PROXY === '1';
const TLS_CERT = process.env.LOUNGE_TLS_CERT || '';
const TLS_KEY = process.env.LOUNGE_TLS_KEY || '';

if (AUTH_MODE === 'invite' && (TEST_HOOKS || FAIL_PERSIST)) {
  console.error('[lounge] invite mode cannot enable test hooks or persist-fail injection');
  process.exit(1);
}
if (PROFILE === 'pilot') {
  const missing = [];
  if (AUTH_MODE !== 'invite') missing.push('LOUNGE_AUTH=invite');
  if (!SECURE_COOKIES) missing.push('LOUNGE_SECURE=1');
  if (!process.env.LOUNGE_DB) missing.push('LOUNGE_DB=<explicit path>');
  if (!PUBLIC_ORIGIN.startsWith('https://')) missing.push('LOUNGE_PUBLIC_ORIGIN=https://…');
  if (TEST_HOOKS || FAIL_PERSIST) missing.push('no test hooks / fail-persist');
  if (missing.length) {
    console.error('[lounge] pilot profile refused before bind:', missing.join(', '));
    process.exit(1);
  }
}

const DEFAULT_DB =
  AUTH_MODE === 'invite'
    ? path.join(ROOT, '.data', 'lounge-invite.sqlite')
    : path.join(ROOT, '.data', 'lounge.sqlite');
const DB_PATH = path.resolve(process.env.LOUNGE_DB || DEFAULT_DB);
const VERSION = '1.0.0-beta.5.1';
const PROTOCOL = 2;
const RULESET = 'bbang-basic-1';
const OMOK_RULESET = 'omok-basic-1';
const KNOWN_GAME_TYPES = new Set(['matgo', 'omok']);
/** LOUNGE_OMOK_NEW_ROOMS=0|false|off|no -> omok new rooms closed; existing omok/matgo keep working. */
function envEnabled(name, defaultOn = true) {
  const raw = process.env[name];
  if (raw == null || raw === '') return defaultOn;
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}
const OMOK_NEW_ROOMS = envEnabled('LOUNGE_OMOK_NEW_ROOMS', true);

const engine = loadEngine(ROOT);
const rateLimit = createRateLimiter();

const TEST_ACCOUNTS = Object.freeze({
  'friend-a': { password: 'local-a-pass', display: '친구A' },
  'friend-b': { password: 'local-b-pass', display: '친구B' },
  'friend-c': { password: 'local-c-pass', display: '친구C' },
});

let store;
try {
  store = openStore(DB_PATH, { createIfMissing: true });
} catch (err) {
  console.error('[lounge] DB open/schema failed — refusing to start with a blank replacement.');
  console.error('[lounge]', err.message);
  process.exit(1);
}

const sessions = new Map(); // token -> { accountId, nickname, createdAt } — 재시작 후 메모리만, 재로그인 필요
const rooms = new Map();
const invites = new Map();
const sseClients = new Map();

try {
  const loaded = store.loadAll();
  for (const [id, room] of loaded.rooms) {
    if (!KNOWN_GAME_TYPES.has(room.gameType)) {
      throw new Error(`lounge-db-unknown-game: room ${id.slice(0, 8)}… type=${room.gameType}`);
    }
    if (room.st) {
      const ok = room.gameType === 'omok' ? omok.validState(room.st) : engine.validState(room.st);
      if (!ok) throw new Error(`lounge-db-invalid-state: room ${id.slice(0, 8)}…`);
    }
    rooms.set(id, room);
    invites.set(room.inviteToken, id);
  }
  // 세션은 재시작 후 재인증: DB에 남아 있어도 메모리에 올리지 않고 비운다
  store.clearSessions();
} catch (err) {
  console.error('[lounge] DB load failed — refusing to start with a blank replacement.');
  console.error('[lounge]', err.message);
  try {
    store.close();
  } catch {}
  process.exit(1);
}

function token(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function shortCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += A[crypto.randomInt(A.length)];
  return out;
}

function json(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) {
        reject(new Error('body-too-large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad-json'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setSessionCookie(res, sessionToken) {
  // Secure는 LOUNGE_SECURE=1 일 때만 (로컬 HTTP 시험과 HTTPS 시험 분리)
  const flags = `Path=/; HttpOnly; SameSite=Lax${SECURE_COOKIES ? '; Secure' : ''}`;
  res.setHeader(
    'Set-Cookie',
    `bbang_lounge_session=${encodeURIComponent(sessionToken)}; ${flags}`,
  );
}

function clearSessionCookie(res) {
  const flags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE_COOKIES ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', `bbang_lounge_session=; ${flags}`);
}

function sessionOf(req) {
  const cookies = parseCookies(req);
  const t = cookies.bbang_lounge_session;
  if (!t || !sessions.has(t)) return null;
  const row = sessions.get(t);
  if (row.expiresAt && row.expiresAt < Date.now()) {
    sessions.delete(t);
    return null;
  }
  return { token: t, ...row };
}

function clientKey(req) {
  // 기본: 직접 연결 주소. 배포에서 LOUNGE_TRUST_PROXY=1 일 때만 X-Forwarded-For 사용.
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim();
    if (fwd) return fwd;
  }
  return String(req.socket.remoteAddress || 'local');
}

function requireSession(req, res) {
  const s = sessionOf(req);
  if (!s) {
    json(res, 401, {
      error: 'auth-required',
      message: '서버 재시작 시 다시 로그인할 수 있어요.',
    });
    return null;
  }
  return s;
}

function safeNickname(raw, fallback) {
  const n = String(raw || '').trim().slice(0, 8);
  return n || fallback;
}

function isSafeReturnPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) return false;
  if (p.includes('\\') || p.includes('://')) return false;
  try {
    const u = new URL(p, 'http://local.invalid');
    if (u.origin !== 'http://local.invalid') return false;
    if (u.username || u.password) return false;
    return true;
  } catch {
    return false;
  }
}

function publicRoomSummary(room) {
  return {
    id: room.id,
    code: room.code,
    gameType: room.gameType,
    status: room.status,
    hostId: room.hostId,
    seatsFilled: room.seats.filter(Boolean).length,
    seatCapacity: 2,
    round: room.st ? room.st.round : 0,
    names: room.seats.map((s, i) => (s ? room.nicknames[i] : null)),
  };
}

function seatIndex(room, accountId) {
  return room.seats.findIndex((id) => id === accountId);
}

function viewForMatgo(room, seat) {
  const st = room.st;
  return {
    version: VERSION,
    protocol: PROTOCOL,
    rules: RULESET,
    gameType: 'matgo',
    roomId: room.id,
    revision: st.revision,
    me: seat,
    code: room.code,
    mode: 'server',
    phase: st.phase,
    turn: st.turn,
    floor: st.floor,
    hand: st.hands[seat],
    oppN: st.hands[1 - seat].length,
    deckN: st.deck.length,
    caps: st.caps,
    names: st.names,
    goCount: st.goCount,
    shakes: st.shakes,
    totals: st.totals,
    pending: st.pending
      ? { p: st.pending.p, F: st.pending.F, opts: st.pending.opts }
      : null,
    result: st.result,
    ready: st.ready,
    toast: st.toast,
    last: st.last,
    log: st.log,
    round: st.round,
    nagari: st.nagari,
    coinAward: st.phase === 'end' ? st.coinAward || null : null,
  };
}

function viewForOmok(room, seat) {
  const st = room.st;
  return {
    version: VERSION,
    protocol: PROTOCOL,
    rules: OMOK_RULESET,
    gameType: 'omok',
    roomId: room.id,
    revision: st.revision,
    me: seat,
    code: room.code,
    mode: 'server',
    phase: st.phase,
    turn: st.turn,
    board: st.board,
    blackSeat: st.blackSeat,
    names: st.names,
    last: st.last,
    winLine: st.winLine,
    result: st.result,
    ready: st.ready,
    round: st.round,
    coinAward: st.phase === 'end' ? st.coinAward || null : null,
  };
}

function cosmeticsFor(room, seat) {
  try {
    const db = store.getDb();
    return {
      me: wallet.getEquipped(db, room.seats[seat] || null),
      opp: wallet.getEquipped(db, room.seats[1 - seat] || null),
    };
  } catch {
    return { me: null, opp: null };
  }
}

function viewFor(room, seat) {
  const st = room.st;
  if (!st) return null;
  const view = room.gameType === 'omok' ? viewForOmok(room, seat) : viewForMatgo(room, seat);
  if (view) view.cosmetics = cosmeticsFor(room, seat);
  return view;
}

function reduceFor(room, seat, action) {
  if (room.gameType === 'omok') return omok.reduceAction(room.st, seat, action);
  return engine.reduceAction(room.st, seat, action);
}

function memberPayload(room, accountId) {
  const seat = seatIndex(room, accountId);
  if (seat < 0) return null;
  return {
    room: {
      ...publicRoomSummary(room),
      invitePath: `/lounge/?invite=${room.inviteToken}`,
      youAreHost: room.hostId === accountId,
      yourSeat: seat,
    },
    view: room.st ? viewFor(room, seat) : null,
  };
}

function broadcastRoom(roomId) {
  const room = rooms.get(roomId);
  const clients = sseClients.get(roomId);
  if (!room || !clients || !clients.size) return;
  for (const client of clients) {
    const payload = memberPayload(room, client.accountId);
    if (!payload) continue;
    client.res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}

function persistRoom(room, opts) {
  if (FAIL_PERSIST) throw new Error('persist-forced-fail');
  return store.saveRoomAtomic(room, opts);
}

function snapshotRoom(room) {
  return {
    seats: [...room.seats],
    nicknames: [...room.nicknames],
    status: room.status,
    st: room.st == null ? null : structuredClone(room.st),
    processed: new Map(room.processed),
  };
}

function restoreRoom(room, snap) {
  room.seats = snap.seats;
  room.nicknames = snap.nicknames;
  room.status = snap.status;
  room.st = snap.st;
  room.processed = snap.processed;
}

function createRoom(hostId, nickname, gameType = 'matgo') {
  if (!KNOWN_GAME_TYPES.has(gameType)) {
    const err = new Error('unknown-game-type');
    err.code = 'unknown-game-type';
    throw err;
  }
  const id = token(16);
  const inviteToken = token(18);
  const room = {
    id,
    code: shortCode(),
    gameType,
    status: 'waiting',
    hostId,
    inviteToken,
    seats: [hostId, null],
    nicknames: [nickname, ''],
    st: null,
    processed: new Map(),
    createdAt: Date.now(),
  };
  persistRoom(room);
  rooms.set(id, room);
  invites.set(inviteToken, id);
  return room;
}

function ensureGame(room) {
  if (room.st) return;
  if (!room.seats[0] || !room.seats[1]) return;
  if (room.gameType === 'omok') {
    room.st = omok.newGame([room.nicknames[0], room.nicknames[1]], 0);
  } else {
    room.st = engine.newGame([room.nicknames[0], room.nicknames[1]]);
    engine.deal(room.st);
  }
  room.status = 'playing';
}

function joinRoom(room, accountId, nickname) {
  const existing = seatIndex(room, accountId);
  if (existing >= 0) {
    const snap = snapshotRoom(room);
    room.nicknames[existing] = nickname;
    if (room.st) room.st.names[existing] = nickname;
    try {
      persistRoom(room);
    } catch (err) {
      restoreRoom(room, snap);
      return { ok: false, error: 'persist-failed' };
    }
    return { ok: true, seat: existing, rejoin: true };
  }
  const empty = room.seats.findIndex((s) => !s);
  if (empty < 0) return { ok: false, error: 'room-full' };

  const snap = snapshotRoom(room);
  room.seats[empty] = accountId;
  room.nicknames[empty] = nickname;
  ensureGame(room);
  try {
    persistRoom(room);
  } catch (err) {
    restoreRoom(room, snap);
    return { ok: false, error: 'persist-failed' };
  }
  return { ok: true, seat: empty, rejoin: false };
}

function applyAction(room, accountId, body) {
  const seat = seatIndex(room, accountId);
  if (seat < 0) return { status: 403, body: { error: 'not-a-member' } };
  if (!room.st) return { status: 409, body: { error: 'game-not-started' } };

  const requestId = String(body.requestId || '');
  if (!requestId || requestId.length > 64) return { status: 400, body: { error: 'bad-request-id' } };

  if (room.processed.has(requestId)) {
    const prev = room.processed.get(requestId);
    return {
      status: 200,
      body: {
        ok: prev.ok,
        duplicate: true,
        view: viewFor(room, seat),
        error: prev.error || null,
      },
    };
  }

  const expectedRound = body.round;
  const expectedRev = body.revision;
  if (expectedRound !== room.st.round || expectedRev !== room.st.revision) {
    const snap = snapshotRoom(room);
    room.processed.set(requestId, { ok: false, error: 'stale' });
    try {
      persistRoom(room);
    } catch {
      restoreRoom(room, snap);
      return { status: 500, body: { error: 'persist-failed', view: viewFor(room, seat) } };
    }
    return {
      status: 409,
      body: { ok: false, error: 'stale', view: viewFor(room, seat) },
    };
  }

  const action = body.action;
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
    return { status: 400, body: { error: 'bad-action' } };
  }

  const snap = snapshotRoom(room);
  const beforeRound = room.st.round;
  const beforePhase = room.st.phase;
  const ok = reduceFor(room, seat, action);
  if (!ok) {
    room.processed.set(requestId, { ok: false, error: 'illegal' });
    try {
      persistRoom(room);
    } catch {
      restoreRoom(room, snap);
      return { status: 500, body: { error: 'persist-failed', view: viewFor(room, seat) } };
    }
    return { status: 400, body: { ok: false, error: 'illegal', view: viewFor(room, seat) } };
  }

  room.st.revision++;
  if (room.st.phase === 'end') room.status = 'ended';
  else if (room.st.round !== beforeRound) room.status = 'playing';
  else room.status = 'playing';

  room.processed.set(requestId, { ok: true });
  if (room.processed.size > 400) {
    const first = room.processed.keys().next().value;
    room.processed.delete(first);
  }

  const awardRoundCompletion = room.st.phase === 'end' && beforePhase !== 'end';
  let coinAward = null;
  try {
    const persisted = persistRoom(room, { awardRoundCompletion });
    coinAward = persisted && persisted.coinAward ? persisted.coinAward : null;
  } catch {
    restoreRoom(room, snap);
    return { status: 500, body: { error: 'persist-failed', view: viewFor(room, seat) } };
  }

  broadcastRoom(room.id);
  const out = { ok: true, view: viewFor(room, seat) };
  if (coinAward) out.coinAward = coinAward;
  return { status: 200, body: out };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function safeJoin(root, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const cleaned = decoded.replace(/^\/+/, '');
  if (cleaned.split(/[/\\]/).some((p) => p === '.data' || p === 'node_modules' || p.startsWith('.'))) {
    return null;
  }
  const full = path.normalize(path.join(root, cleaned));
  if (!full.startsWith(root)) return null;
  return full;
}

function serveStatic(req, res, urlPath) {
  let filePath = safeJoin(ROOT, urlPath === '/' ? '/index.html' : urlPath);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=60',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (pathname === '/api/health' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      version: VERSION,
      profile: PROFILE,
      authMode: AUTH_MODE,
      testHooks: AUTH_MODE === 'test' && TEST_HOOKS,
      persist: true,
      dbConfigured: true,
      secureCookies: SECURE_COOKIES,
      publicOrigin: PUBLIC_ORIGIN || null,
      trustProxy: TRUST_PROXY,
      scrypt: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
      hashConcurrency: HASH_CONCURRENCY,
      tls: !!(TLS_CERT && TLS_KEY),
      omokNewRooms: OMOK_NEW_ROOMS,
    });
  }

  if (pathname === '/api/auth/mode' && req.method === 'GET') {
    return json(res, 200, {
      mode: AUTH_MODE,
      registration: AUTH_MODE === 'invite',
      testAccounts: AUTH_MODE === 'test',
      notice: '서버 재시작 시 다시 로그인할 수 있어요.',
    });
  }

  if (pathname === '/api/auth/accounts' && req.method === 'GET') {
    if (AUTH_MODE !== 'test') return json(res, 404, { error: 'api-unknown' });
    return json(res, 200, {
      accounts: Object.keys(TEST_ACCOUNTS).map((id) => ({
        id,
        hint: TEST_ACCOUNTS[id].display,
      })),
    });
  }

  const regPeek = pathname.match(/^\/api\/reg-invites\/([a-f0-9]{48})$/);
  if (regPeek && req.method === 'GET') {
    if (AUTH_MODE !== 'invite') return json(res, 404, { error: 'api-unknown' });
    const peek = store.peekRegInvite(regPeek[1]);
    if (!peek.ok) {
      return json(res, 400, {
        error: peek.error,
        hint:
          peek.error === 'invite-used'
            ? '이미 등록된 초대예요. 로그인해 주세요.'
            : '발급자에게 새 등록 초대를 받아 주세요.',
        canLogin: peek.error === 'invite-used',
      });
    }
    return json(res, 200, {
      ok: true,
      expiresAt: peek.expiresAt,
      returnPath: `/lounge/register.html?reg=${regPeek[1]}`,
    });
  }

  const regRegister = pathname.match(/^\/api\/reg-invites\/([a-f0-9]{48})\/register$/);
  if (regRegister && req.method === 'POST') {
    if (AUTH_MODE !== 'invite') return json(res, 404, { error: 'api-unknown' });
    const rl = rateLimit.register(clientKey(req));
    if (!rl.ok) return json(res, 429, { error: 'rate-limited', retryAfterMs: rl.retryAfterMs });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: 'bad-json' });
    }
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const nickname = safeNickname(body.nickname, username.slice(0, 8));
    if (!validateUsername(username)) return json(res, 400, { error: 'bad-username' });
    if (!validatePassword(password)) return json(res, 400, { error: 'bad-password' });
    const passwordHash = await hashPasswordAsync(password);
    const result = store.registerWithInvite({
      rawToken: regRegister[1],
      username,
      passwordHash,
      nickname,
    });
    if (!result.ok) {
      return json(res, 409, {
        error: result.error,
        hint:
          result.error === 'invite-used'
            ? '이미 등록된 초대예요. 로그인해 주세요.'
            : '발급자에게 새 등록 초대를 받아 주세요.',
        canLogin: result.error === 'invite-used' || result.error === 'username-taken',
      });
    }
    const sessionToken = token(24);
    const now = Date.now();
    const row = {
      accountId: result.account.id,
      nickname: result.account.nickname,
      username: result.account.username,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    sessions.set(sessionToken, row);
    setSessionCookie(res, sessionToken);
    return json(res, 201, {
      ok: true,
      accountId: result.account.id,
      username: result.account.username,
      nickname: result.account.nickname,
      notice: '등록했어요. 서버 재시작 시 다시 로그인할 수 있어요.',
    });
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const rl = rateLimit.login(clientKey(req));
    if (!rl.ok) return json(res, 429, { error: 'rate-limited', retryAfterMs: rl.retryAfterMs });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: 'bad-json' });
    }
    const password = String(body.password || '');
    let accountId = null;
    let nickname = null;
    let username = null;
    let rehashed = false;

    if (AUTH_MODE === 'test') {
      accountId = String(body.accountId || body.username || '');
      const account = TEST_ACCOUNTS[accountId];
      if (!account || account.password !== password) {
        return json(res, 401, { error: 'bad-credentials' });
      }
      nickname = safeNickname(body.nickname, account.display);
      username = accountId;
    } else {
      username = String(body.username || body.accountId || '').trim();
      const row = store.findAccountByUsername(username);
      if (!row) return json(res, 401, { error: 'bad-credentials' });
      const ok = await verifyPasswordAsync(password, row.password_hash);
      if (!ok) return json(res, 401, { error: 'bad-credentials' });
      accountId = row.id;
      nickname = safeNickname(body.nickname, row.nickname);
      if (nickname !== row.nickname) store.updateNickname(accountId, nickname);
      username = row.username;
      if (needsRehash(row.password_hash)) {
        const next = await hashPasswordAsync(password);
        store.updatePasswordHash(accountId, next);
        rehashed = true;
      }
    }

    const sessionToken = token(24);
    const now = Date.now();
    const sessionRow = {
      accountId,
      nickname,
      username,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    sessions.set(sessionToken, sessionRow);
    try { wallet.ensureBalance(store.getDb(), accountId); } catch {}
    setSessionCookie(res, sessionToken);
    const returnPath = isSafeReturnPath(body.returnPath) ? body.returnPath : null;
    const myRooms = [...rooms.values()]
      .filter((r) => seatIndex(r, accountId) >= 0)
      .map(publicRoomSummary);
    return json(res, 200, {
      ok: true,
      accountId,
      username,
      nickname,
      returnPath,
      rooms: myRooms,
      passwordRehashed: rehashed,
      notice: '서버 재시작 시 다시 로그인할 수 있어요.',
    });
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const s = sessionOf(req);
    if (s) sessions.delete(s.token);
    clearSessionCookie(res);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) {
      return json(res, 401, {
        error: 'auth-required',
        message: '서버 재시작 시 다시 로그인할 수 있어요.',
      });
    }
    const myRooms = [...rooms.values()]
      .filter((r) => seatIndex(r, s.accountId) >= 0)
      .map(publicRoomSummary);
    return json(res, 200, {
      accountId: s.accountId,
      username: s.username || null,
      nickname: s.nickname,
      rooms: myRooms,
    });
  }

  if (pathname === '/api/auth/nickname' && req.method === 'POST') {
    const s = requireSession(req, res);
    if (!s) return;
    let body;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: 'bad-json' });
    }
    const fallback =
      AUTH_MODE === 'test'
        ? TEST_ACCOUNTS[s.accountId]?.display || '나'
        : store.findAccountById(s.accountId)?.nickname || '나';
    const nickname = safeNickname(body.nickname, fallback);
    sessions.set(s.token, { ...sessions.get(s.token), nickname });
    if (AUTH_MODE === 'invite') store.updateNickname(s.accountId, nickname);
    return json(res, 200, { ok: true, nickname });
  }

  if (pathname === '/api/rooms' && req.method === 'GET') {
    const list = [...rooms.values()]
      .filter((r) => r.status !== 'closed')
      .map(publicRoomSummary);
    return json(res, 200, { rooms: list });
  }

  if (pathname === '/api/rooms' && req.method === 'POST') {
    const s = requireSession(req, res);
    if (!s) return;
    let body;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, { error: 'bad-json' });
    }
    const rawType = body.gameType;
    const gameType =
      rawType == null || rawType === '' ? 'matgo' : String(rawType);
    if (!KNOWN_GAME_TYPES.has(gameType)) {
      return json(res, 400, { error: 'unknown-game-type' });
    }
    if (gameType === 'omok' && !OMOK_NEW_ROOMS) {
      return json(res, 403, {
        error: 'omok-new-rooms-closed',
        message: '오목 새 방은 잠시 준비 중이에요.',
      });
    }
    try {
      const room = createRoom(s.accountId, s.nickname, gameType);
      return json(res, 201, {
        ok: true,
        ...memberPayload(room, s.accountId),
      });
    } catch (err) {
      if (err?.code === 'unknown-game-type') {
        return json(res, 400, { error: 'unknown-game-type' });
      }
      return json(res, 500, { error: 'persist-failed' });
    }
  }

  const inviteMatch = pathname.match(/^\/api\/invites\/([a-f0-9]{36})$/);
  if (inviteMatch && req.method === 'GET') {
    const roomId = invites.get(inviteMatch[1]);
    if (!roomId || !rooms.has(roomId)) return json(res, 404, { error: 'invite-unknown' });
    const room = rooms.get(roomId);
    return json(res, 200, {
      inviteToken: inviteMatch[1],
      room: publicRoomSummary(room),
      returnPath: `/lounge/?invite=${inviteMatch[1]}`,
    });
  }

  if (inviteMatch && req.method === 'POST') {
    const s = requireSession(req, res);
    if (!s) return;
    const roomId = invites.get(inviteMatch[1]);
    if (!roomId || !rooms.has(roomId)) return json(res, 404, { error: 'invite-unknown' });
    const room = rooms.get(roomId);
    const result = joinRoom(room, s.accountId, s.nickname);
    if (!result.ok) {
      if (result.error === 'persist-failed') {
        return json(res, 500, { error: 'persist-failed' });
      }
      return json(res, 409, { error: result.error, hint: '대기실로 돌아가 주세요.' });
    }
    broadcastRoom(room.id);
    return json(res, 200, { ok: true, ...memberPayload(room, s.accountId) });
  }

  const roomMatch = pathname.match(/^\/api\/rooms\/([a-f0-9]{32})(?:\/(act|events|state))?$/);
  if (roomMatch) {
    const s = requireSession(req, res);
    if (!s) return;
    const room = rooms.get(roomMatch[1]);
    if (!room) return json(res, 404, { error: 'room-unknown' });
    const sub = roomMatch[2] || 'state';

    if (sub === 'events' && req.method === 'GET') {
      if (seatIndex(room, s.accountId) < 0) return json(res, 403, { error: 'not-a-member' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      const client = { res, accountId: s.accountId };
      if (!sseClients.has(room.id)) sseClients.set(room.id, new Set());
      sseClients.get(room.id).add(client);
      res.write(`event: state\ndata: ${JSON.stringify(memberPayload(room, s.accountId))}\n\n`);
      const keep = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(keep);
        sseClients.get(room.id)?.delete(client);
      });
      return;
    }

    if ((sub === 'state' || !roomMatch[2]) && req.method === 'GET') {
      const payload = memberPayload(room, s.accountId);
      if (!payload) return json(res, 403, { error: 'not-a-member' });
      return json(res, 200, payload);
    }

    if (sub === 'act' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        return json(res, 400, { error: 'bad-json' });
      }
      const result = applyAction(room, s.accountId, body);
      return json(res, result.status, result.body);
    }
  }

  if (
    AUTH_MODE === 'test' &&
    TEST_HOOKS &&
    pathname.match(/^\/api\/test\/rooms\/([a-f0-9]{32})\/bot-step$/) &&
    req.method === 'POST'
  ) {
    const s = requireSession(req, res);
    if (!s) return;
    const roomId = pathname.split('/')[4];
    const room = rooms.get(roomId);
    if (!room) return json(res, 404, { error: 'room-unknown' });
    if (seatIndex(room, s.accountId) < 0) return json(res, 403, { error: 'not-a-member' });
    if (!room.st) return json(res, 409, { error: 'game-not-started' });
    if (room.gameType !== 'matgo') return json(res, 400, { error: 'bot-step-matgo-only' });
    if (room.st.phase === 'end') {
      return json(res, 200, { ok: true, phase: 'end', view: viewFor(room, seatIndex(room, s.accountId)) });
    }
    const p =
      room.st.phase === 'chooseFlip' ? room.st.pending?.p : room.st.turn;
    if (p !== 0 && p !== 1) return json(res, 409, { error: 'no-turn' });
    const snap = snapshotRoom(room);
    const beforePhase = room.st.phase;
    const ok = engine.botAct(room.st, p);
    if (ok) {
      room.st.revision++;
      if (room.st.phase === 'end') room.status = 'ended';
      try {
        persistRoom(room, {
          awardRoundCompletion: room.st.phase === 'end' && beforePhase !== 'end',
        });
      } catch {
        restoreRoom(room, snap);
        return json(res, 500, { error: 'persist-failed' });
      }
      broadcastRoom(room.id);
    }
    return json(res, 200, {
      ok,
      phase: room.st.phase,
      view: viewFor(room, seatIndex(room, s.accountId)),
    });
  }

  if (pathname === '/api/wallet' && req.method === 'GET') {
    const s = requireSession(req, res);
    if (!s) return;
    return json(res, 200, wallet.walletSnapshot(store.getDb(), s.accountId));
  }

  if (pathname === '/api/wallet/buy' && req.method === 'POST') {
    const s = requireSession(req, res);
    if (!s) return;
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad-json' }); }
    const result = wallet.buyCosmetic(store.getDb(), s.accountId, String(body.itemId || ''));
    if (!result.ok) {
      const messages = {
        'insufficient-funds': '빵코인이 부족해요.',
        'already-owned': '이미 가진 장식이에요.',
        'unknown-item': '없는 장식이에요.',
      };
      return json(res, 400, { error: result.error, message: messages[result.error] || '구매 실패' });
    }
    return json(res, 200, { ok: true, itemName: result.itemName, ...result.wallet });
  }

  if (pathname === '/api/wallet/equip' && req.method === 'POST') {
    const s = requireSession(req, res);
    if (!s) return;
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad-json' }); }
    const result = wallet.equipCosmetic(store.getDb(), s.accountId, String(body.itemId || ''));
    if (!result.ok) return json(res, 400, { error: result.error });
    return json(res, 200, { ok: true, ...result.wallet });
  }

  return json(res, 404, { error: 'api-unknown' });
}

async function onRequest(req, res) {
  try {
    const proto = TLS_CERT && TLS_KEY ? 'https' : 'http';
    const url = new URL(req.url || '/', `${proto}://${req.headers.host || '127.0.0.1'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    // SSE buffering note: reverse proxies must disable response buffering for /api/*/events
    serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[lounge] request error:', err.message);
    if (!res.headersSent) json(res, 500, { error: 'server-error' });
  }
}

let server;
if (TLS_CERT && TLS_KEY) {
  server = https.createServer(
    {
      cert: fs.readFileSync(path.resolve(TLS_CERT)),
      key: fs.readFileSync(path.resolve(TLS_KEY)),
    },
    onRequest,
  );
} else {
  if (PROFILE === 'pilot') {
    console.error('[lounge] pilot profile requires TLS cert/key or an HTTPS reverse proxy in front');
    console.error('[lounge] set LOUNGE_TLS_CERT and LOUNGE_TLS_KEY for same-origin local HTTPS, or terminate TLS at the proxy and still set LOUNGE_PUBLIC_ORIGIN');
    // Pilot may sit behind a TLS proxy with plain HTTP on loopback — allow if PUBLIC_ORIGIN is https
    if (!PUBLIC_ORIGIN.startsWith('https://')) {
      process.exit(1);
    }
  }
  server = http.createServer(onRequest);
}

server.listen(PORT, HOST, () => {
  const scheme = TLS_CERT && TLS_KEY ? 'https' : 'http';
  console.log(`빵빵즈 오락실 ${PROFILE} ${scheme}://${HOST}:${PORT}/lounge/`);
  console.log(`authMode=${AUTH_MODE}`);
  if (AUTH_MODE === 'test') {
    console.log('합성 계정: friend-a / local-a-pass , friend-b / local-b-pass');
  } else {
    console.log('초대 전용: node server/admin-invite.cjs issue');
  }
  console.log(`저장: ${process.env.LOUNGE_DB ? 'LOUNGE_DB 명시' : '기본 경로'}`);
  console.log('서버 재시작 시 다시 로그인할 수 있어요. 같은 계정으로 방·좌석이 복구돼요.');
  if (SECURE_COOKIES) console.log('Secure cookies enabled');
  if (PUBLIC_ORIGIN) console.log('publicOrigin set');
  if (TRUST_PROXY) console.log('trust proxy X-Forwarded-For enabled');
  if (AUTH_MODE === 'test' && TEST_HOOKS) console.log('TEST HOOKS enabled');
});
