'use strict';
/**
 * 오목 새 방 게이트 + 같은 DB에서 맞고/오목 공존·재기동·백업 두 시점.
 * LOUNGE_OMOK_NEW_ROOMS=0 이면 신규 오목만 막고 기존 오목·맞고는 유지.
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const { backupDb, verifyDb } = require('../server/backup.cjs');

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

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function request(method, urlPath, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : JSON.stringify(body);
    const base = globalThis.__LOUNGE_VERIFY_BASE;
    const req = http.request(
      `${base}${urlPath}`,
      {
        method,
        headers: {
          ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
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
  assert(line, 'session cookie missing');
  return line.split(';')[0];
}

async function login(accountId, password, nickname) {
  const res = await request('POST', '/api/auth/login', {
    body: { accountId, password, nickname },
  });
  assert(res.status === 200, `login ${accountId}`);
  return { cookie: cookieFrom(res.setCookie), body: res.json };
}

async function startServer(dbPath, port, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_DB: dbPath,
      LOUNGE_AUTH: 'test',
      LOUNGE_ALLOW_TEST_HOOKS: '1',
      LOUNGE_FAIL_PERSIST: '',
      LOUNGE_OMOK_NEW_ROOMS: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let boot = '';
  child.stdout.on('data', (d) => (boot += d));
  child.stderr.on('data', (d) => (boot += d));
  const stop = () => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else child.kill('SIGTERM');
    } catch {}
  };
  for (let i = 0; i < 60; i++) {
    try {
      const h = await request('GET', '/api/health');
      if (h.status === 200 && h.json?.testHooks) return { stop, boot, health: h.json };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  stop();
  throw new Error('server did not start: ' + boot);
}

async function main() {
  const log = [];
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-omok-gate-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  const bakBeforeOmok = path.join(dbDir, 'before-omok.sqlite');
  const bakAfterOmok = path.join(dbDir, 'after-omok.sqlite');
  let stop = () => {};

  try {
    // --- phase A: matgo only, backup before omok ---
    let PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    let srv = await startServer(dbPath, PORT, { LOUNGE_OMOK_NEW_ROOMS: '1' });
    stop = srv.stop;
    assert(srv.health.omokNewRooms === true, 'health open default');
    log.push('health omokNewRooms=true');

    const a = await login('friend-a', 'local-a-pass', '빵아');
    const b = await login('friend-b', 'local-b-pass', '친구');
    const matgo = await request('POST', '/api/rooms', { cookie: a.cookie, body: { gameType: 'matgo' } });
    assert(matgo.status === 201 && matgo.json.room.gameType === 'matgo', 'matgo create');
    const matgoId = matgo.json.room.id;
    const matgoInvite = matgo.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${matgoInvite}`, { cookie: b.cookie, body: {} });
    const matgoView = (await request('GET', `/api/rooms/${matgoId}`, { cookie: a.cookie })).json.view;
    assert(matgoView?.hand?.length > 0, 'matgo dealt');
    log.push('matgo room open');

    stop();
    await new Promise((r) => setTimeout(r, 250));
    backupDb(dbPath, bakBeforeOmok);
    const beforeSummary = verifyDb(bakBeforeOmok);
    assert(beforeSummary.roomCount === 1, 'before backup 1 room');
    assert(beforeSummary.rooms.every((r) => !String(r.code).includes('omok')), 'before backup no omok marker needed');
    // game_type not in backup summary — reopen with store via second server check later
    log.push('backup before-omok');

    // --- phase B: reopen, add omok + first stone, backup after ---
    PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    srv = await startServer(dbPath, PORT, { LOUNGE_OMOK_NEW_ROOMS: '1' });
    stop = srv.stop;
    const a2 = await login('friend-a', 'local-a-pass', '빵아');
    const b2 = await login('friend-b', 'local-b-pass', '친구');
    const omok = await request('POST', '/api/rooms', { cookie: a2.cookie, body: { gameType: 'omok' } });
    assert(omok.status === 201 && omok.json.room.gameType === 'omok', 'omok create');
    const omokId = omok.json.room.id;
    const omokInvite = omok.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${omokInvite}`, { cookie: b2.cookie, body: {} });
    let ov = (await request('GET', `/api/rooms/${omokId}`, { cookie: a2.cookie })).json.view;
    const placed = await request('POST', `/api/rooms/${omokId}/act`, {
      cookie: a2.cookie,
      body: {
        requestId: 'first-stone',
        round: ov.round,
        revision: ov.revision,
        action: { type: 'place', i: 112 },
      },
    });
    assert(placed.status === 200 && placed.json.ok, 'first stone');
    ov = placed.json.view;
    assert(ov.board[112] === 'black' && ov.revision >= 1 && ov.turn === 1, 'stone+turn');
    const stoneSnap = {
      round: ov.round,
      revision: ov.revision,
      turn: ov.turn,
      last: ov.last,
      board112: ov.board[112],
    };
    log.push('omok first stone');

    const matgoStill = await request('GET', `/api/rooms/${matgoId}`, { cookie: a2.cookie });
    assert(matgoStill.status === 200 && matgoStill.json.view?.hand?.length > 0, 'matgo still');
    log.push('same DB matgo+omok');

    stop();
    await new Promise((r) => setTimeout(r, 250));
    backupDb(dbPath, bakAfterOmok);
    const afterSummary = verifyDb(bakAfterOmok);
    assert(afterSummary.roomCount === 2, 'after backup 2 rooms');
    log.push('backup after-omok');

    // --- phase C: restart with gate closed ---
    PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    srv = await startServer(dbPath, PORT, { LOUNGE_OMOK_NEW_ROOMS: '0' });
    stop = srv.stop;
    assert(srv.health.omokNewRooms === false, 'health closed');
    log.push('restart gate closed');

    const a3 = await login('friend-a', 'local-a-pass', '빵아');
    const b3 = await login('friend-b', 'local-b-pass', '친구');
    const blocked = await request('POST', '/api/rooms', {
      cookie: a3.cookie,
      body: { gameType: 'omok' },
    });
    assert(blocked.status === 403 && blocked.json.error === 'omok-new-rooms-closed', 'new omok blocked');
    log.push('new omok rejected');

    const matgoNew = await request('POST', '/api/rooms', {
      cookie: a3.cookie,
      body: { gameType: 'matgo' },
    });
    assert(matgoNew.status === 201, 'matgo still creatable');
    log.push('matgo create while gate closed');

    const restored = await request('GET', `/api/rooms/${omokId}`, { cookie: a3.cookie });
    assert(restored.status === 200, 'existing omok get');
    const rv = restored.json.view;
    assert(rv.board[112] === stoneSnap.board112, 'stone kept');
    assert(rv.revision === stoneSnap.revision, 'revision kept');
    assert(rv.turn === stoneSnap.turn, 'turn kept');
    assert(rv.round === stoneSnap.round, 'round kept');
    const next = await request('POST', `/api/rooms/${omokId}/act`, {
      cookie: b3.cookie,
      body: {
        requestId: 'second-stone',
        round: rv.round,
        revision: rv.revision,
        action: { type: 'place', i: 113 },
      },
    });
    assert(next.status === 200 && next.json.ok, 'continue play');
    assert(next.json.view.board[113] === 'white', 'second stone');
    log.push('existing omok playable under gate');

    const lounge = await request('GET', '/lounge/');
    assert(/준비 중/.test(lounge.text) || /playOmok/.test(lounge.text), 'lounge has omok UI');
    const app = await request('GET', '/lounge/lounge-app.js');
    assert(/omokNewRooms/.test(app.text) && /omok-new-rooms-closed/.test(app.text), 'lobby gate UI');
    log.push('lobby gate wiring');

    stop();
    await new Promise((r) => setTimeout(r, 250));

    // --- phase D: reopen gate ---
    PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    srv = await startServer(dbPath, PORT, { LOUNGE_OMOK_NEW_ROOMS: '1' });
    stop = srv.stop;
    assert(srv.health.omokNewRooms === true, 'health reopen');
    const a4 = await login('friend-a', 'local-a-pass', '빵아');
    const again = await request('POST', '/api/rooms', {
      cookie: a4.cookie,
      body: { gameType: 'omok' },
    });
    assert(again.status === 201, 'omok create after reopen');
    log.push('gate reopen works');

    // --- phase E: restore before-omok backup copy (matgo recovery scenario) ---
    stop();
    await new Promise((r) => setTimeout(r, 250));
    const restoreMatgoDb = path.join(dbDir, 'restore-matgo.sqlite');
    fs.copyFileSync(bakBeforeOmok, restoreMatgoDb);
    PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    srv = await startServer(restoreMatgoDb, PORT, { LOUNGE_OMOK_NEW_ROOMS: '1' });
    stop = srv.stop;
    const a5 = await login('friend-a', 'local-a-pass', '빵아');
    const b5 = await login('friend-b', 'local-b-pass', '친구');
    const listBefore = await request('GET', '/api/rooms');
    assert(listBefore.json.rooms.length === 1, 'before restore 1 room');
    assert(listBefore.json.rooms[0].gameType === 'matgo', 'before restore matgo only');
    assert(!listBefore.json.rooms.some((r) => r.id === omokId), 'omok absent in before backup');
    const mRest = await request('GET', `/api/rooms/${matgoId}`, { cookie: a5.cookie });
    assert(mRest.status === 200 && mRest.json.view?.hand?.length > 0, 'matgo hand restored');
    const bSeat = await request('GET', `/api/rooms/${matgoId}`, { cookie: b5.cookie });
    assert(bSeat.json.room.yourSeat === 1, 'matgo seat1');
    log.push('SCENARIO matgo-restore: before-omok backup restores matgo only');

    stop();
    await new Promise((r) => setTimeout(r, 250));

    // --- phase F: restore after-omok backup (omok recovery scenario) ---
    const restoreOmokDb = path.join(dbDir, 'restore-omok.sqlite');
    fs.copyFileSync(bakAfterOmok, restoreOmokDb);
    PORT = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT}`;
    srv = await startServer(restoreOmokDb, PORT, { LOUNGE_OMOK_NEW_ROOMS: '0' });
    stop = srv.stop;
    const a6 = await login('friend-a', 'local-a-pass', '빵아');
    const listAfter = await request('GET', '/api/rooms');
    assert(listAfter.json.rooms.length === 2, 'after restore 2 rooms');
    const oRest = await request('GET', `/api/rooms/${omokId}`, { cookie: a6.cookie });
    assert(oRest.status === 200, 'omok restored');
    assert(oRest.json.view.board[112] === 'black', 'first stone in after backup');
    assert(oRest.json.view.revision === stoneSnap.revision, 'revision in after backup');
    log.push('SCENARIO omok-restore: after-omok backup keeps matgo+omok first stone');

    console.log('VERIFY OMOK GATE OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY OMOK GATE FAIL', err.message);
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
