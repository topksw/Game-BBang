'use strict';
/**
 * SQLite WAL 일관 백업·검증. DB 경로·내용을 로그에 남기지 않는다.
 *
 *   node server/backup.cjs backup --db <path> --out <file>
 *   node server/backup.cjs verify --db <backup-or-copy>
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('./store.cjs');

function usage() {
  console.error(`usage:
  node server/backup.cjs backup --db <sqlite> --out <backup.sqlite>
  node server/backup.cjs verify --db <sqlite>`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else out._.push(a);
  }
  return out;
}

function backupDb(srcPath, destPath) {
  const src = path.resolve(srcPath);
  const dest = path.resolve(destPath);
  if (!fs.existsSync(src)) throw new Error('source-missing');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) throw new Error('dest-exists');

  const db = new DatabaseSync(src, { readOnly: true });
  try {
    if (typeof db.backup === 'function') {
      db.backup(dest);
    } else {
      // fallback: VACUUM INTO
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    }
  } finally {
    db.close();
  }
  return dest;
}

function verifyDb(dbPath) {
  const store = openStore(path.resolve(dbPath), { createIfMissing: false });
  try {
    const { rooms } = store.loadAll();
    const summary = [...rooms.values()].map((r) => ({
      idPrefix: r.id.slice(0, 8),
      code: r.code,
      status: r.status,
      seats: r.seats.map((s) => (s ? 'set' : null)),
      round: r.st?.round ?? 0,
      revision: r.st?.revision ?? null,
      phase: r.st?.phase ?? null,
      ready: r.st?.ready ?? null,
    }));
    return { roomCount: rooms.size, rooms: summary };
  } finally {
    store.close();
  }
}

module.exports = { backupDb, verifyDb };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd) usage();

  try {
    if (cmd === 'backup') {
      if (!args.db || !args.out) usage();
      const dest = backupDb(args.db, args.out);
      const check = verifyDb(dest);
      console.log('backup-ok rooms=' + check.roomCount);
      console.log('verify-summary-json=' + JSON.stringify(check));
    } else if (cmd === 'verify') {
      if (!args.db) usage();
      const check = verifyDb(args.db);
      console.log('verify-ok rooms=' + check.roomCount);
      console.log('verify-summary-json=' + JSON.stringify(check));
    } else usage();
  } catch (err) {
    console.error('backup-failed:', err.message);
    process.exit(1);
  }
}
