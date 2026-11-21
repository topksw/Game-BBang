'use strict';
/**
 * 초대 전용 모드 계정 등록 초대 발급·취소·목록.
 * 비밀번호·초대 원문은 로그에 남기지 않는다. 발급 시에만 원문 URL을 한 번 출력한다.
 *
 *   set LOUNGE_AUTH=invite
 *   set LOUNGE_DB=...   (기본 .data/lounge-invite.sqlite)
 *   node server/admin-invite.cjs issue [--hours 48] [--base http://127.0.0.1:8787]
 *   node server/admin-invite.cjs cancel <inviteId>
 *   node server/admin-invite.cjs list
 */
const path = require('node:path');
const { openStore } = require('./store.cjs');

const ROOT = path.resolve(__dirname, '..');
const AUTH_MODE = process.env.LOUNGE_AUTH || 'invite';
const DB_PATH = path.resolve(
  process.env.LOUNGE_DB || path.join(ROOT, '.data', 'lounge-invite.sqlite'),
);

function usage() {
  console.error(`usage:
  node server/admin-invite.cjs issue [--hours 24] [--base http://127.0.0.1:8787]
  node server/admin-invite.cjs cancel <inviteId>
  node server/admin-invite.cjs list`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hours') out.hours = Number(argv[++i]);
    else if (a === '--base') out.base = argv[++i];
    else out._.push(a);
  }
  return out;
}

if (AUTH_MODE !== 'invite' && AUTH_MODE !== 'test') {
  console.error('LOUNGE_AUTH must be invite or test');
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
if (!cmd) usage();

let store;
try {
  store = openStore(DB_PATH, { createIfMissing: true });
} catch (err) {
  console.error('DB failed:', err.message);
  process.exit(1);
}

try {
  if (cmd === 'issue') {
    const hours = args.hours || 48;
    const base = (args.base || 'http://127.0.0.1:8787').replace(/\/$/, '');
    const invite = store.createRegInvite({ hours });
    const url = `${base}/lounge/register.html?reg=${invite.rawToken}`;
    console.log('inviteId:', invite.id);
    console.log('expiresAt:', new Date(invite.expiresAt).toISOString());
    console.log('registerUrl:', url);
    console.log('(원문 토큰은 이 출력에만 표시됩니다. DB에는 다이제스트만 저장됩니다.)');
  } else if (cmd === 'cancel') {
    const id = args._[1];
    if (!id) usage();
    const r = store.cancelRegInvite(id);
    if (!r.ok) {
      console.error('cancel failed:', r.error);
      process.exit(1);
    }
    console.log('cancelled:', id);
  } else if (cmd === 'list') {
    const rows = store.listRegInvites();
    for (const r of rows) {
      console.log(
        [r.id, r.status, new Date(r.expires_at).toISOString(), r.used_by || '-', r.used_at || '-'].join(
          '\t',
        ),
      );
    }
  } else usage();
} finally {
  store.close();
}
