'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-bad-'));
const dbPath = path.join(dir, 'bad.sqlite');
const db = new DatabaseSync(dbPath);
db.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('schema_version','999');");
db.close();

const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server', 'local-lounge.cjs')], {
  cwd: path.join(__dirname, '..'),
  env: {
    ...process.env,
    LOUNGE_DB: dbPath,
    LOUNGE_PORT: '59997',
    LOUNGE_HOST: '127.0.0.1',
    LOUNGE_FAIL_PERSIST: '',
  },
  encoding: 'utf8',
  timeout: 3000,
});

fs.rmSync(dir, { recursive: true, force: true });
const out = (r.stdout || '') + (r.stderr || '');
if (r.status === 1 && /schema-mismatch|schema/.test(out) && /refusing to start/.test(out)) {
  console.log('BAD SCHEMA REFUSE OK');
  process.exit(0);
}
console.error('BAD SCHEMA REFUSE FAIL', r.status, out);
process.exit(1);
