'use strict';
/**
 * 구버전 종료 판·stale 요청이 빵코인을 소급 지급하지 않는지 확인.
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { openStore } = require('../server/store.cjs');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}
function assert(c, m) {
  if (!c) throw new Error(m);
}
function request(method, urlPath, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : JSON.stringify(body);
    const req = http.request(
      `${globalThis.__BASE}${urlPath}`,
      {
        method,
        headers: {
          ...(raw
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
            : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({
            status: res.statusCode,
            json,
            text,
            setCookie: res.headers['set-cookie'] || [],
          });
        });
      },
    );
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}
function cookieFrom(setCookie) {
  const line = setCookie.find((c) => c.startsWith('bbang_lounge_session='));
  assert(line, 'cookie');
  return line.split(';')[0];
}
async function login(id, pass, nick) {
  const res = await request('POST', '/api/auth/login', {
    body: { accountId: id, password: pass, nickname: nick },
  });
  assert(res.status === 200, 'login ' + id);
  return cookieFrom(res.setCookie);
}
async function start(dbPath, port) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_DB: dbPath,
      LOUNGE_AUTH: 'test',
      LOUNGE_PROFILE: 'local',
      LOUNGE_OMOK_NEW_ROOMS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let boot = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('boot timeout ' + boot)), 8000);
    const onData = (buf) => {
      boot += buf.toString('utf8');
      if (boot.includes('http://') || boot.includes('authMode=')) {
        clearTimeout(t);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => reject(new Error('exit ' + code + ' ' + boot)));
  });
  return {
    stop() {
      try {
        child.kill();
      } catch {}
    },
  };
}

async function finishOmok(aCookie, bCookie, roomId) {
  const board = await request('GET', `/api/rooms/${roomId}`, { cookie: aCookie });
  let view = board.json.view;
  const black = [0, 1, 2, 3, 4];
  const white = [15, 16, 17, 18];
  for (let i = 0; i < 4; i++) {
    let r = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: aCookie,
      body: {
        requestId: `nr-a-${i}`,
        round: view.round,
        revision: view.revision,
        action: { type: 'place', i: black[i] },
      },
    });
    assert(r.status === 200 && r.json.ok, 'a ' + i);
    view = r.json.view;
    r = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: bCookie,
      body: {
        requestId: `nr-b-${i}`,
        round: view.round,
        revision: view.revision,
        action: { type: 'place', i: white[i] },
      },
    });
    assert(r.status === 200 && r.json.ok, 'b ' + i);
    view = r.json.view;
  }
  const win = await request('POST', `/api/rooms/${roomId}/act`, {
    cookie: aCookie,
    body: {
      requestId: 'nr-a-4',
      round: view.round,
      revision: view.revision,
      action: { type: 'place', i: black[4] },
    },
  });
  assert(win.status === 200 && win.json.view.phase === 'end', 'end');
  return win.json;
}

async function main() {
  const log = [];
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-noretro-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  let stop = () => {};
  try {
    let PORT = await freePort();
    globalThis.__BASE = `http://127.0.0.1:${PORT}`;
    ({ stop } = await start(dbPath, PORT));
    const a = await login('friend-a', 'local-a-pass', '빵아');
    const b = await login('friend-b', 'local-b-pass', '친구');

    const room = await request('POST', '/api/rooms', {
      cookie: a,
      body: { gameType: 'omok' },
    });
    const roomId = room.json.room.id;
    const invite = room.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${invite}`, { cookie: b, body: {} });
    const ended = await finishOmok(a, b, roomId);
    assert(ended.coinAward?.awarded === true, 'first award');
    let wa = await request('GET', '/api/wallet', { cookie: a });
    assert(wa.json.balance === 10, 'bal 10');
    log.push('fresh end awards once');

    // Wipe ledger/balances to simulate pre-wallet ended room still in DB.
    stop();
    await new Promise((r) => setTimeout(r, 250));
    const store = openStore(dbPath, { createIfMissing: false });
    store.getDb().exec('DELETE FROM coin_ledger; UPDATE coin_balances SET balance = 0;');
    // keep ended room rows; clear coinAward marker so old clients look unpaid
    const row = store.getDb().prepare('SELECT state_json FROM rooms WHERE id = ?').get(roomId);
    const st = JSON.parse(row.state_json);
    delete st.coinAward;
    assert(st.phase === 'end', 'still end');
    store
      .getDb()
      .prepare('UPDATE rooms SET state_json = ?, status = ? WHERE id = ?')
      .run(JSON.stringify(st), 'ended', roomId);
    store.close();

    PORT = await freePort();
    globalThis.__BASE = `http://127.0.0.1:${PORT}`;
    ({ stop } = await start(dbPath, PORT));
    const a2 = await login('friend-a', 'local-a-pass', '빵아');
    const b2 = await login('friend-b', 'local-b-pass', '친구');
    wa = await request('GET', '/api/wallet', { cookie: a2 });
    assert(wa.json.balance === 0, 'start unpaid 0');

    const board = await request('GET', `/api/rooms/${roomId}`, { cookie: a2 });
    assert(board.json.view.phase === 'end', 'reopen end');
    const stale = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a2,
      body: {
        requestId: 'stale-old-end',
        round: board.json.view.round,
        revision: board.json.view.revision - 1,
        action: { type: 'place', i: 0 },
      },
    });
    assert(stale.status === 409 && stale.json.error === 'stale', 'stale 409');
    wa = await request('GET', '/api/wallet', { cookie: a2 });
    assert(wa.json.balance === 0, 'stale did not award');
    log.push('stale on old end keeps 0');

    // rematch waiting should not award
    await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a2,
      body: {
        requestId: 'next-a',
        round: board.json.view.round,
        revision: board.json.view.revision,
        action: { type: 'next' },
      },
    });
    const v2 = (await request('GET', `/api/rooms/${roomId}`, { cookie: b2 })).json.view;
    await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: b2,
      body: {
        requestId: 'next-b',
        round: v2.round,
        revision: v2.revision,
        action: { type: 'next' },
      },
    });
    wa = await request('GET', '/api/wallet', { cookie: a2 });
    assert(wa.json.balance === 0, 'rematch ready no award');
    log.push('rematch wait keeps 0');

    // new finish awards
    const room2 = await request('POST', '/api/rooms', {
      cookie: a2,
      body: { gameType: 'omok' },
    });
    const inv2 = room2.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${inv2}`, { cookie: b2, body: {} });
    const ended2 = await finishOmok(a2, b2, room2.json.room.id);
    assert(ended2.coinAward?.awarded === true, 'new award');
    wa = await request('GET', '/api/wallet', { cookie: a2 });
    assert(wa.json.balance === 10, 'new end +10');
    log.push('new end awards again');

    console.log('VERIFY NO-RETRO AWARD OK');
    for (const line of log) console.log(' -', line);
  } catch (e) {
    console.error('VERIFY NO-RETRO AWARD FAIL', e.message);
    console.error(log.join('\n'));
    process.exitCode = 1;
  } finally {
    stop();
    try {
      fs.rmSync(dbDir, { recursive: true, force: true });
    } catch {}
  }
}
main();
