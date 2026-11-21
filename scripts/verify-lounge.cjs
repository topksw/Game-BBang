'use strict';
/**
 * 합성 계정 두 개로 로그인 → 초대 복귀 → 좌석 → 한 판 → 재대국 검증.
 * LOUNGE_ALLOW_TEST_HOOKS=1 서버가 떠 있어야 한다.
 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');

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

function request(method, urlPath, { cookie, body, headers } = {}) {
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
          ...(headers || {}),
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
          const setCookie = res.headers['set-cookie'] || [];
          resolve({ status: res.statusCode, json, text, setCookie });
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

async function login(accountId, password, nickname, returnPath) {
  const res = await request('POST', '/api/auth/login', {
    body: { accountId, password, nickname, returnPath },
  });
  assert(res.status === 200, `login failed for ${accountId}: ${res.status}`);
  return { cookie: cookieFrom(res.setCookie), body: res.json };
}

async function main() {
  const log = [];
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  globalThis.__LOUNGE_VERIFY_BASE = BASE;
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-verify-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'server', 'local-lounge.cjs')],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        LOUNGE_PORT: String(PORT),
        LOUNGE_HOST: '127.0.0.1',
        LOUNGE_DB: dbPath,
        LOUNGE_AUTH: 'test',
        LOUNGE_ALLOW_TEST_HOOKS: '1',
        LOUNGE_FAIL_PERSIST: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let boot = '';
  child.stdout.on('data', (d) => (boot += d));
  child.stderr.on('data', (d) => (boot += d));

  const stop = () => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
  };

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const h = await request('GET', '/api/health');
        if (h.status === 200 && h.json?.testHooks) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
      if (i === 49) throw new Error('server did not start: ' + boot);
    }
    log.push('health ok on ' + PORT);

    // 미인증 방 상태 거부
    const denied = await request('GET', '/api/rooms/ffffffffffffffffffffffffffffffff');
    assert(denied.status === 401, 'unauth room must 401');
    log.push('unauth room denied');

    // A 로그인 + 방 생성
    const a = await login('friend-a', 'local-a-pass', '빵아', null);
    const created = await request('POST', '/api/rooms', { cookie: a.cookie, body: {} });
    assert(created.status === 201, 'create room');
    const roomId = created.json.room.id;
    const inviteToken = created.json.room.invitePath.split('invite=')[1];
    assert(/^[a-f0-9]{36}$/.test(inviteToken), 'invite token');
    log.push(`room ${created.json.room.code} invite ok`);

    // 공개 목록에 비밀 없음
    const list = await request('GET', '/api/rooms');
    assert(list.status === 200, 'list');
    const pub = JSON.stringify(list.json);
    assert(!pub.includes(inviteToken), 'public list leaked invite');
    assert(!/"hand"/.test(pub), 'public list leaked hand key');
    assert(!/"deck"/.test(pub), 'public list leaked deck key');
    log.push('public list sanitized');

    // 로그인 전 초대 조회 + returnPath
    const inviteInfo = await request('GET', `/api/invites/${inviteToken}`);
    assert(inviteInfo.status === 200, 'invite info');
    assert(inviteInfo.json.returnPath === `/lounge/?invite=${inviteToken}`, 'return path');

    // B가 로그인 없이 참가 시도
    const joinUnauth = await request('POST', `/api/invites/${inviteToken}`, { body: {} });
    assert(joinUnauth.status === 401, 'join requires auth');

    // B 로그인 시 returnPath 보존
    const bLogin = await login('friend-b', 'local-b-pass', '친구', `/lounge/?invite=${inviteToken}`);
    assert(bLogin.body.returnPath === `/lounge/?invite=${inviteToken}`, 'login return');
    log.push('invite return path preserved');

    const joined = await request('POST', `/api/invites/${inviteToken}`, {
      cookie: bLogin.cookie,
      body: {},
    });
    assert(joined.status === 200, 'join');
    assert(joined.json.room.yourSeat === 1, 'B seat 1');
    assert(joined.json.view && joined.json.view.hand.length > 0, 'B has private hand');
    log.push('seats assigned');

    // A 재접속 같은 좌석
    const aState = await request('GET', `/api/rooms/${roomId}`, { cookie: a.cookie });
    assert(aState.status === 200 && aState.json.room.yourSeat === 0, 'A rejoin seat 0');
    assert(aState.json.view.hand.join(',') !== joined.json.view.hand.join(','), 'hands private');

    // 외부 계정(다시 A로 가장한 미가입은 불가 — friend 계정만 있으므로 풀방 후 재참가 거절은 동일 계정 재접속으로 검증)
    const outsider = await login('friend-a', 'local-a-pass', '침입자', null);
    // friend-a already seated — rejoin ok. Create second room and have A only; B tries full-room with third... we only have 2 accounts.
    // Simulate full room: B joins again after seats filled — should rejoin seat 1, not create third.
    const rejoinB = await request('POST', `/api/invites/${inviteToken}`, {
      cookie: bLogin.cookie,
      body: {},
    });
    assert(rejoinB.status === 200 && rejoinB.json.room.yourSeat === 1, 'same account rejoin');
    log.push('rejoin keeps seat');

    // 손패 비공개: A view must not equal B hand contents exposed via rooms list
    const aHand = aState.json.view.hand;
    const bHand = joined.json.view.hand;
    assert(aHand.every((c) => !bHand.includes(c)), 'disjoint hands at deal');

    // 한 판 진행 (bot-step)
    let phase = aState.json.view.phase;
    let guard = 0;
    while (phase !== 'end' && guard < 500) {
      const step = await request('POST', `/api/test/rooms/${roomId}/bot-step`, {
        cookie: a.cookie,
        body: {},
      });
      assert(step.status === 200, 'bot-step ' + guard);
      phase = step.json.phase;
      guard++;
    }
    assert(phase === 'end', 'game did not end');
    log.push(`one game ended in ${guard} steps`);

    const endA = await request('GET', `/api/rooms/${roomId}`, { cookie: a.cookie });
    const endRound = endA.json.view.round;
    const endRev = endA.json.view.revision;

    // 이전 판(스테일) 명령 거절
    const stale = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a.cookie,
      body: {
        requestId: 'stale-1',
        round: endRound - 1 > 0 ? endRound - 1 : 999,
        revision: 0,
        action: { type: 'next' },
      },
    });
    assert(stale.status === 409 && stale.json.error === 'stale', 'stale rejected');
    log.push('stale act rejected');

    // 재대국: 양쪽 next, 중복 requestId
    const readyA1 = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a.cookie,
      body: {
        requestId: 'ready-a',
        round: endRound,
        revision: endRev,
        action: { type: 'next' },
      },
    });
    assert(readyA1.status === 200 && readyA1.json.ok, 'A ready');
    const readyA2 = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a.cookie,
      body: {
        requestId: 'ready-a',
        round: endRound,
        revision: endRev,
        action: { type: 'next' },
      },
    });
    assert(readyA2.json.duplicate === true, 'duplicate request');
    log.push('duplicate click idempotent');

    const mid = await request('GET', `/api/rooms/${roomId}`, { cookie: bLogin.cookie });
    const readyB = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: bLogin.cookie,
      body: {
        requestId: 'ready-b',
        round: mid.json.view.round,
        revision: mid.json.view.revision,
        action: { type: 'next' },
      },
    });
    assert(readyB.status === 200 && readyB.json.ok, 'B ready');
    const after = await request('GET', `/api/rooms/${roomId}`, { cookie: a.cookie });
    assert(after.json.view.round === endRound + 1, 'rematch new round once');
    assert(after.json.view.phase === 'play', 'new deal');
    log.push('rematch deal once');

    // 방 외부: 새 방이 아닌 미참가 — friend 계정만 있어 다른 방 생성 후 B가 A의 첫 방 state는 멤버라 통과.
    // 대신 미인증 재확인 + invite 없는 room id
    const noAuth = await request('GET', `/api/rooms/${roomId}`);
    assert(noAuth.status === 401, 'board denied without auth');
    log.push('board denied without auth');

    const other = await request('POST', '/api/rooms', { cookie: a.cookie, body: {} });
    assert(other.status === 201, 'second room');
    const outsiderGet = await request('GET', `/api/rooms/${other.json.room.id}`, {
      cookie: bLogin.cookie,
    });
    assert(outsiderGet.status === 403, 'non-member denied board');
    assert(!outsiderGet.json?.view, 'non-member no view');
    log.push('non-member denied board');

    const c = await login('friend-c', 'local-c-pass', '구경', null);
    const full = await request('POST', `/api/invites/${inviteToken}`, { cookie: c.cookie, body: {} });
    assert(full.status === 409 && full.json.error === 'room-full', 'third account room-full');
    log.push('room-full for third account');

    // 정적 lounge + 기존 게임 경로
    const lounge = await request('GET', '/lounge/');
    assert(lounge.status === 200 && /빵빵즈/.test(lounge.text), 'lounge html');
    const game = await request('GET', '/index.html');
    assert(game.status === 200 && /Game BBang/.test(game.text), 'index served');
    const network = await request('GET', '/network.js');
    assert(network.status === 200 && /function startBot/.test(network.text), 'peer/bot path preserved');
    assert(/function startHost/.test(network.text) && /function readInvite/.test(network.text), 'peer invite path preserved');
    const practiceHref = /href="\.\.\/index\.html"/.test(lounge.text);
    assert(practiceHref, 'practice link to existing game');
    log.push('static paths ok');

    console.log('VERIFY OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY FAIL', err.message);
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
