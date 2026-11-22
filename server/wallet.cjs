'use strict';
/**
 * 빵코인 · 캐릭터 꾸미기 (게임 전용).
 * 지급 키: award:{gameType}:{roomId}:{round}
 */
const FIRST_COSMETIC = Object.freeze({
  id: 'hat-ribbon',
  name: '리본 모자',
  price: 30,
});

const AWARD_AMOUNT = 10;

function ensureWalletTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coin_balances (
      account_id TEXT PRIMARY KEY,
      balance INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coin_ledger (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      reason TEXT NOT NULL,
      grant_key TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cosmetics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cosmetic_owned (
      account_id TEXT NOT NULL,
      cosmetic_id TEXT NOT NULL,
      equipped INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, cosmetic_id)
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO cosmetics(id, name, price) VALUES (?, ?, ?)`,
  ).run(FIRST_COSMETIC.id, FIRST_COSMETIC.name, FIRST_COSMETIC.price);
}

function ensureBalance(db, accountId) {
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO coin_balances(account_id, balance, updated_at) VALUES (?, 0, ?)`,
  ).run(accountId, now);
}

function getBalance(db, accountId) {
  ensureBalance(db, accountId);
  const row = db.prepare(`SELECT balance FROM coin_balances WHERE account_id = ?`).get(accountId);
  return row?.balance ?? 0;
}

function catalogFor(db, accountId) {
  ensureBalance(db, accountId);
  const owned = db
    .prepare(`SELECT cosmetic_id, equipped FROM cosmetic_owned WHERE account_id = ?`)
    .all(accountId);
  const ownedMap = new Map(owned.map((r) => [r.cosmetic_id, !!r.equipped]));
  const items = db.prepare(`SELECT id, name, price FROM cosmetics ORDER BY price, id`).all();
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    price: item.price,
    owned: ownedMap.has(item.id),
    equipped: !!ownedMap.get(item.id),
  }));
}

function walletSnapshot(db, accountId) {
  return {
    balance: getBalance(db, accountId),
    catalog: catalogFor(db, accountId),
  };
}

function getEquipped(db, accountId) {
  if (!accountId) return null;
  const row = db
    .prepare(
      `SELECT cosmetic_id AS id FROM cosmetic_owned WHERE account_id = ? AND equipped = 1`,
    )
    .get(accountId);
  return row ? row.id : null;
}

/**
 * Award both seats once per room/round. Same transaction as caller if provided via db.
 * Returns { awarded: boolean, amount, grantKey, accounts: string[] }
 */
function awardRoundCompletion(db, { gameType, roomId, round, accountIds }) {
  const seats = (accountIds || []).filter(Boolean);
  if (seats.length !== 2) return { awarded: false, amount: 0, grantKey: null, accounts: [] };
  if (!Number.isSafeInteger(round) || round < 1) return { awarded: false, amount: 0, grantKey: null, accounts: [] };
  const grantKey = `award:${gameType}:${roomId}:${round}`;
  const existing = db.prepare(`SELECT 1 FROM coin_ledger WHERE grant_key = ?`).get(grantKey);
  if (existing) return { awarded: false, amount: AWARD_AMOUNT, grantKey, accounts: seats, duplicate: true };

  const now = Date.now();
  const insertLedger = db.prepare(
    `INSERT INTO coin_ledger(id, account_id, amount, reason, grant_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const bump = db.prepare(
    `UPDATE coin_balances SET balance = balance + ?, updated_at = ? WHERE account_id = ?`,
  );
  for (const accountId of seats) {
    ensureBalance(db, accountId);
    insertLedger.run(
      `${grantKey}:${accountId}`,
      accountId,
      AWARD_AMOUNT,
      'round-complete',
      `${grantKey}:${accountId}`,
      now,
    );
    bump.run(AWARD_AMOUNT, now, accountId);
  }
  // marker row so grant_key uniqueness is room-round level too
  insertLedger.run(`${grantKey}:marker`, seats[0], 0, 'round-complete-marker', grantKey, now);
  return { awarded: true, amount: AWARD_AMOUNT, grantKey, accounts: seats };
}

function buyCosmetic(db, accountId, itemId) {
  ensureBalance(db, accountId);
  const item = db.prepare(`SELECT id, name, price FROM cosmetics WHERE id = ?`).get(itemId);
  if (!item) return { ok: false, error: 'unknown-item' };
  const owned = db
    .prepare(`SELECT 1 FROM cosmetic_owned WHERE account_id = ? AND cosmetic_id = ?`)
    .get(accountId, itemId);
  if (owned) return { ok: false, error: 'already-owned' };
  const bal = getBalance(db, accountId);
  if (bal < item.price) return { ok: false, error: 'insufficient-funds' };

  const now = Date.now();
  const grantKey = `buy:${accountId}:${itemId}`;
  const begin = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  begin.run();
  try {
    const again = db
      .prepare(`SELECT 1 FROM cosmetic_owned WHERE account_id = ? AND cosmetic_id = ?`)
      .get(accountId, itemId);
    if (again) {
      rollback.run();
      return { ok: false, error: 'already-owned' };
    }
    const row = db.prepare(`SELECT balance FROM coin_balances WHERE account_id = ?`).get(accountId);
    if (!row || row.balance < item.price) {
      rollback.run();
      return { ok: false, error: 'insufficient-funds' };
    }
    db.prepare(`UPDATE coin_balances SET balance = balance - ?, updated_at = ? WHERE account_id = ?`).run(
      item.price,
      now,
      accountId,
    );
    db.prepare(
      `INSERT INTO coin_ledger(id, account_id, amount, reason, grant_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(`buy-${accountId}-${itemId}-${now}`, accountId, -item.price, 'buy-cosmetic', grantKey, now);
    db.prepare(
      `INSERT INTO cosmetic_owned(account_id, cosmetic_id, equipped) VALUES (?, ?, 0)`,
    ).run(accountId, itemId);
    commit.run();
  } catch (err) {
    try {
      rollback.run();
    } catch {
      /* already rolled back */
    }
    return { ok: false, error: err.code || 'buy-failed' };
  }
  return { ok: true, itemName: item.name, wallet: walletSnapshot(db, accountId) };
}

function equipCosmetic(db, accountId, itemId) {
  const owned = db
    .prepare(`SELECT 1 FROM cosmetic_owned WHERE account_id = ? AND cosmetic_id = ?`)
    .get(accountId, itemId);
  if (!owned) return { ok: false, error: 'not-owned' };
  const begin = db.prepare('BEGIN IMMEDIATE');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');
  begin.run();
  try {
    db.prepare(`UPDATE cosmetic_owned SET equipped = 0 WHERE account_id = ?`).run(accountId);
    db.prepare(
      `UPDATE cosmetic_owned SET equipped = 1 WHERE account_id = ? AND cosmetic_id = ?`,
    ).run(accountId, itemId);
    commit.run();
  } catch (err) {
    try {
      rollback.run();
    } catch {
      /* already rolled back */
    }
    return { ok: false, error: 'equip-failed' };
  }
  return { ok: true, wallet: walletSnapshot(db, accountId) };
}

module.exports = {
  FIRST_COSMETIC,
  AWARD_AMOUNT,
  ensureWalletTables,
  ensureBalance,
  getBalance,
  walletSnapshot,
  getEquipped,
  awardRoundCompletion,
  buyCosmetic,
  equipCosmetic,
};
