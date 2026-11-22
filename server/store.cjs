'use strict';
/**
 * 로컬 SQLite 지속 저장. 정적 서비스 경로 밖의 DB 파일만 사용한다.
 * DB·초대·세션·비밀번호 원문을 로그에 남기지 않는다.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ensureWalletTables, awardRoundCompletion } = require('./wallet.cjs');
const { digestToken } = require('./auth.cjs');

const SCHEMA_VERSION = '3';

function openStore(dbPath, { createIfMissing = true } = {}) {
  const resolved = path.resolve(dbPath);
  const dir = path.dirname(resolved);
  const existed = fs.existsSync(resolved);

  if (!existed && !createIfMissing) {
    throw new Error(`lounge-db-missing: ${resolved}`);
  }
  fs.mkdirSync(dir, { recursive: true });

  let db;
  try {
    db = new DatabaseSync(resolved);
  } catch (err) {
    throw new Error(`lounge-db-open-failed: ${err.message}`);
  }

  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
  } catch (err) {
    db.close();
    throw new Error(`lounge-db-pragma-failed: ${err.message}`);
  }

  try {
    if (!existed) initSchema(db);
    else migrate(db);
    ensureWalletTables(db);
    assertSchema(db);
  } catch (err) {
    db.close();
    throw err;
  }

  return {
    path: resolved,
    db,
    getDb: () => db,
    close() {
      db.close();
    },
    loadAll() {
      return loadAll(db);
    },
    replaceSession(token, row) {
      db.prepare(
        `INSERT INTO sessions(token, account_id, nickname, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           account_id=excluded.account_id,
           nickname=excluded.nickname,
           created_at=excluded.created_at,
           expires_at=excluded.expires_at`,
      ).run(token, row.accountId, row.nickname, row.createdAt, row.expiresAt);
    },
    deleteSession(token) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    },
    clearSessions() {
      db.exec('DELETE FROM sessions');
    },
    saveRoomAtomic(room, opts) {
      return saveRoomAtomic(db, room, opts);
    },
    findAccountByUsername(username) {
      return db
        .prepare(
          `SELECT id, username, password_hash, nickname, created_at
           FROM accounts WHERE username = ? COLLATE NOCASE`,
        )
        .get(username);
    },
    findAccountById(id) {
      return db
        .prepare(
          `SELECT id, username, password_hash, nickname, created_at FROM accounts WHERE id = ?`,
        )
        .get(id);
    },
    updateNickname(accountId, nickname) {
      db.prepare('UPDATE accounts SET nickname = ? WHERE id = ?').run(nickname, accountId);
    },
    updatePasswordHash(accountId, passwordHash) {
      db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(passwordHash, accountId);
    },
    getPasswordHash(accountId) {
      const row = db.prepare('SELECT password_hash FROM accounts WHERE id = ?').get(accountId);
      return row?.password_hash || null;
    },
    createRegInvite({ hours }) {
      const id = crypto.randomBytes(8).toString('hex');
      const rawToken = crypto.randomBytes(24).toString('hex');
      const tokenDigest = digestToken(rawToken);
      const now = Date.now();
      const h = Number(hours);
      const hoursVal = Number.isFinite(h) && h > 0 ? h : 24;
      const expiresAt = now + hoursVal * 3600 * 1000;
      db.prepare(
        `INSERT INTO reg_invites(id, token_digest, status, expires_at, created_at)
         VALUES (?, ?, 'pending', ?, ?)`,
      ).run(id, tokenDigest, expiresAt, now);
      return { id, rawToken, expiresAt, status: 'pending' };
    },
    listRegInvites() {
      return db
        .prepare(
          `SELECT id, status, expires_at, used_by, created_at, used_at FROM reg_invites
           ORDER BY created_at DESC LIMIT 100`,
        )
        .all();
    },
    cancelRegInvite(id) {
      const row = db.prepare('SELECT id, status FROM reg_invites WHERE id = ?').get(id);
      if (!row) return { ok: false, error: 'not-found' };
      if (row.status !== 'pending') return { ok: false, error: 'not-pending' };
      db.prepare(`UPDATE reg_invites SET status = 'cancelled' WHERE id = ? AND status = 'pending'`).run(
        id,
      );
      return { ok: true };
    },
    peekRegInvite(rawToken) {
      expirePending(db);
      const digest = digestToken(rawToken);
      const row = db
        .prepare(
          `SELECT id, status, expires_at, used_by FROM reg_invites WHERE token_digest = ?`,
        )
        .get(digest);
      if (!row) return { ok: false, error: 'invite-unknown' };
      if (row.status === 'cancelled') return { ok: false, error: 'invite-cancelled', id: row.id };
      if (row.status === 'used') return { ok: false, error: 'invite-used', id: row.id };
      if (row.status === 'expired' || row.expires_at < Date.now()) {
        return { ok: false, error: 'invite-expired', id: row.id };
      }
      return { ok: true, id: row.id, expiresAt: row.expires_at };
    },
    registerWithInvite({ rawToken, username, passwordHash, nickname }) {
      return registerWithInvite(db, { rawToken, username, passwordHash, nickname });
    },
  };
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE sessions (
      token TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      nickname TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      game_type TEXT NOT NULL,
      status TEXT NOT NULL,
      host_id TEXT NOT NULL,
      invite_token TEXT NOT NULL UNIQUE,
      seat0 TEXT,
      seat1 TEXT,
      nick0 TEXT NOT NULL,
      nick1 TEXT NOT NULL,
      state_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE processed (
      room_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT,
      PRIMARY KEY (room_id, request_id),
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      nickname TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE reg_invites (
      id TEXT PRIMARY KEY,
      token_digest TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_by TEXT,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    );
  `);
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
}

function migrate(db) {
  let version;
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    version = row?.value;
  } catch (err) {
    throw new Error(`lounge-db-schema-unreadable: ${err.message}`);
  }
  if (version === SCHEMA_VERSION) return;
  if (version === '1') {
    migrateV1toV2(db);
    version = '2';
  }
  if (version === '2') {
    migrateV2toV3(db);
    return;
  }
  if (version === SCHEMA_VERSION) return;
  throw new Error(`lounge-db-schema-mismatch: expected ${SCHEMA_VERSION}, got ${version || 'none'}`);
}

function migrateV2toV3(db) {
  const tx = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  tx.run();
  try {
    ensureWalletTables(db);
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(SCHEMA_VERSION, 'schema_version');
    commit.run();
  } catch (err) {
    try { rollback.run(); } catch {}
    throw err;
  }
}

function migrateV1toV2(db) {
  const tx = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  tx.run();
  try {
    // sessions: add expires_at if missing
    const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
    if (!cols.includes('expires_at')) {
      db.exec('ALTER TABLE sessions ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0');
      db.exec(`UPDATE sessions SET expires_at = created_at + ${12 * 3600 * 1000} WHERE expires_at = 0`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        nickname TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reg_invites (
        id TEXT PRIMARY KEY,
        token_digest TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_by TEXT,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      );
    `);
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(SCHEMA_VERSION, 'schema_version');
    commit.run();
  } catch (err) {
    try {
      rollback.run();
    } catch {}
    throw new Error(`lounge-db-migrate-failed: ${err.message}`);
  }
}

function assertSchema(db) {
  let version;
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    version = row?.value;
  } catch (err) {
    throw new Error(`lounge-db-schema-unreadable: ${err.message}`);
  }
  if (version !== SCHEMA_VERSION) {
    throw new Error(`lounge-db-schema-mismatch: expected ${SCHEMA_VERSION}, got ${version || 'none'}`);
  }
  for (const table of ['sessions', 'rooms', 'processed', 'meta', 'accounts', 'reg_invites', 'coin_balances', 'coin_ledger', 'cosmetics', 'cosmetic_owned']) {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(table);
    if (!row) throw new Error(`lounge-db-schema-missing-table: ${table}`);
  }
}

function expirePending(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE reg_invites SET status = 'expired'
     WHERE status = 'pending' AND expires_at < ?`,
  ).run(now);
}

function registerWithInvite(db, { rawToken, username, passwordHash, nickname }) {
  expirePending(db);
  const digest = digestToken(rawToken);
  const tx = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  tx.run();
  try {
    const invite = db
      .prepare(`SELECT id, status, expires_at FROM reg_invites WHERE token_digest = ?`)
      .get(digest);
    if (!invite) {
      rollback.run();
      return { ok: false, error: 'invite-unknown' };
    }
    if (invite.status === 'cancelled') {
      rollback.run();
      return { ok: false, error: 'invite-cancelled' };
    }
    if (invite.status === 'used') {
      rollback.run();
      return { ok: false, error: 'invite-used' };
    }
    if (invite.status !== 'pending' || invite.expires_at < Date.now()) {
      db.prepare(`UPDATE reg_invites SET status = 'expired' WHERE id = ?`).run(invite.id);
      commit.run();
      return { ok: false, error: 'invite-expired' };
    }
    const existing = db
      .prepare(`SELECT id FROM accounts WHERE username = ? COLLATE NOCASE`)
      .get(username);
    if (existing) {
      rollback.run();
      return { ok: false, error: 'username-taken' };
    }
    const accountId = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    db.prepare(
      `INSERT INTO accounts(id, username, password_hash, nickname, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(accountId, username, passwordHash, nickname, now);
    const used = db
      .prepare(
        `UPDATE reg_invites SET status = 'used', used_by = ?, used_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(accountId, now, invite.id);
    if (used.changes !== 1) {
      rollback.run();
      return { ok: false, error: 'invite-race' };
    }
    commit.run();
    return {
      ok: true,
      account: { id: accountId, username, nickname, createdAt: now },
    };
  } catch (err) {
    try {
      rollback.run();
    } catch {}
    if (String(err.message || '').includes('UNIQUE')) {
      return { ok: false, error: 'username-taken' };
    }
    throw err;
  }
}

function loadAll(db) {
  const sessions = new Map();
  for (const row of db
    .prepare('SELECT token, account_id, nickname, created_at, expires_at FROM sessions')
    .all()) {
    sessions.set(row.token, {
      accountId: row.account_id,
      nickname: row.nickname,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    });
  }

  const rooms = new Map();
  const invites = new Map();
  const roomRows = db
    .prepare(
      `SELECT id, code, game_type, status, host_id, invite_token,
              seat0, seat1, nick0, nick1, state_json, created_at, updated_at
       FROM rooms`,
    )
    .all();

  for (const row of roomRows) {
    let st = null;
    if (row.state_json != null) {
      try {
        st = JSON.parse(row.state_json);
      } catch {
        throw new Error(`lounge-db-state-corrupt: room ${row.id.slice(0, 8)}…`);
      }
    }
    const processed = new Map();
    const procs = db
      .prepare('SELECT request_id, ok, error FROM processed WHERE room_id = ?')
      .all(row.id);
    for (const p of procs) {
      processed.set(p.request_id, {
        ok: !!p.ok,
        error: p.error || undefined,
      });
    }
    const room = {
      id: row.id,
      code: row.code,
      gameType: row.game_type,
      status: row.status,
      hostId: row.host_id,
      inviteToken: row.invite_token,
      seats: [row.seat0 || null, row.seat1 || null],
      nicknames: [row.nick0 || '', row.nick1 || ''],
      st,
      processed,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    rooms.set(room.id, room);
    invites.set(room.inviteToken, room.id);
  }

  return { sessions, rooms, invites };
}

function saveRoomAtomic(db, room, opts = {}) {
  const now = Date.now();
  const tx = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  let coinAward = null;
  tx.run();
  try {
    const wantAward = !!(opts && opts.awardRoundCompletion);
    if (
      wantAward &&
      room.st &&
      room.st.phase === 'end' &&
      room.seats[0] &&
      room.seats[1]
    ) {
      coinAward = awardRoundCompletion(db, {
        gameType: room.gameType,
        roomId: room.id,
        round: room.st.round,
        accountIds: room.seats,
      });
      room.st.coinAward = {
        amount: coinAward.amount,
        awarded: !!coinAward.awarded,
        duplicate: !!coinAward.duplicate,
      };
    } else if (room.st && room.st.phase !== 'end' && room.st.coinAward) {
      delete room.st.coinAward;
    }
    const stateJson = room.st == null ? null : JSON.stringify(room.st);
    db.prepare(
      `INSERT INTO rooms(
         id, code, game_type, status, host_id, invite_token,
         seat0, seat1, nick0, nick1, state_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         code=excluded.code,
         game_type=excluded.game_type,
         status=excluded.status,
         host_id=excluded.host_id,
         invite_token=excluded.invite_token,
         seat0=excluded.seat0,
         seat1=excluded.seat1,
         nick0=excluded.nick0,
         nick1=excluded.nick1,
         state_json=excluded.state_json,
         updated_at=excluded.updated_at`,
    ).run(
      room.id,
      room.code,
      room.gameType,
      room.status,
      room.hostId,
      room.inviteToken,
      room.seats[0],
      room.seats[1],
      room.nicknames[0] || '',
      room.nicknames[1] || '',
      stateJson,
      room.createdAt || now,
      now,
    );

    db.prepare('DELETE FROM processed WHERE room_id = ?').run(room.id);
    const insertProc = db.prepare(
      `INSERT INTO processed(room_id, request_id, ok, error) VALUES (?, ?, ?, ?)`,
    );
    for (const [requestId, info] of room.processed) {
      insertProc.run(room.id, requestId, info.ok ? 1 : 0, info.error || null);
    }
    commit.run();
    room.updatedAt = now;
    return { ok: true, coinAward };
  } catch (err) {
    try {
      rollback.run();
    } catch {}
    throw err;
  }
}


module.exports = { openStore, SCHEMA_VERSION };
