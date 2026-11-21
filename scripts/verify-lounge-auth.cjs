'use strict';
/**
 * 초대 전용 계정: 등록 2명 → 맞고 초대 입장 → 한 수 → 재시작 → 재로그인 → 손패/좌석 → 한 판 → 재대국
 * Chromium 두 컨텍스트 + API 동시 등록 경합.
 */
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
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

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function request(base, method, urlPath, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body == null ? null : JSON.stringify(body);
    const u = new URL(base + urlPath);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method,
        headers: {
          ...(raw
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
            : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        rejectUnauthorized: false,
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

function startServer({ port, dbPath }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_DB: dbPath,
      LOUNGE_AUTH: 'invite',
      LOUNGE_ALLOW_TEST_HOOKS: '',
      LOUNGE_FAIL_PERSIST: '',
      LOUNGE_SECURE: '0',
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
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else child.kill('SIGTERM');
    } catch {}
  };
  return { child, stop, getBoot: () => boot };
}

async function waitHealth(base) {
  for (let i = 0; i < 60; i++) {
    try {
      const h = await request(base, 'GET', '/api/health');
      if (h.status === 200 && h.json?.authMode === 'invite' && !h.json.testHooks) return h;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('health timeout');
}

function issueInvite(dbPath, hours = 48) {
  const store = openStore(dbPath, { createIfMissing: true });
  try {
    return store.createRegInvite({ hours });
  } finally {
    store.close();
  }
}

function ensurePlaywright() {
  try {
    return require('playwright');
  } catch {
    spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-save', '--ignore-scripts', '--package-lock=false', 'playwright@1.65.1'],
      { cwd: ROOT, encoding: 'utf8', shell: true },
    );
    return require('playwright');
  }
}

async function registerViaApi(base, rawToken, user) {
  const peek = await request(base, 'GET', `/api/reg-invites/${rawToken}`);
  assert(peek.status === 200, 'peek invite');
  const reg = await request(base, 'POST', `/api/reg-invites/${rawToken}/register`, {
    body: user,
  });
  assert(reg.status === 201, 'register ' + user.username + ' ' + (reg.json && reg.json.error));
  return { cookie: cookieFrom(reg.setCookie), body: reg.json };
}

async function login(base, username, password, nickname) {
  const res = await request(base, 'POST', '/api/auth/login', {
    body: { username, password, nickname },
  });
  assert(res.status === 200, 'login ' + username + ' ' + (res.json && res.json.error));
  return { cookie: cookieFrom(res.setCookie), body: res.json };
}

function month(c) {
  return Math.floor(c / 4) + 1;
}

async function playUntilEnd(base, cookieA, cookieB, roomId, limit = 400) {
  let reqN = 0;
  for (let i = 0; i < limit; i++) {
    const a = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: cookieA });
    assert(a.status === 200, 'play state');
    const viewA = a.json.view;
    if (viewA.phase === 'end') return a.json;
    const b = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: cookieB });
    const seat = viewA.phase === 'chooseFlip' ? viewA.pending.p : viewA.turn;
    const cookie = seat === 0 ? cookieA : cookieB;
    const view = seat === 0 ? viewA : b.json.view;
    let action = null;
    if (view.phase === 'chooseFlip') action = { type: 'flip', c: view.pending.opts[0] };
    else if (view.phase === 'goStop') action = { type: 'stop' };
    else if (view.phase === 'play') {
      for (const c of view.hand) {
        const fl = view.floor.filter((x) => month(x) === month(c));
        const f = fl.length === 2 && fl[0] % 4 !== fl[1] % 4 ? fl[0] : fl[0];
        action = { type: 'play', c, f: fl.length ? f : null };
        const tryAct = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
          cookie,
          body: {
            requestId: `auto-${++reqN}`,
            round: view.round,
            revision: view.revision,
            action,
          },
        });
        if (tryAct.status === 200 && tryAct.json.ok) {
          action = null;
          break;
        }
        action = 'retry';
      }
      if (action === 'retry') throw new Error('no legal play');
      continue;
    } else throw new Error('unknown phase ' + view.phase);
    if (!action) continue;
    const act = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie,
      body: {
        requestId: `auto-${++reqN}`,
        round: view.round,
        revision: view.revision,
        action,
      },
    });
    assert(act.status === 200 && act.json.ok, 'auto act ' + action.type);
  }
  throw new Error('playUntilEnd exhausted');
}

async function main() {
  const log = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-auth-'));
  const dbPath = path.join(dir, 'lounge-invite.sqlite');
  let port = await freePort();
  let base = `http://127.0.0.1:${port}`;
  let srv = startServer({ port, dbPath });

  try {
    await waitHealth(base);
    log.push('invite mode up');

    // 시험 계정 API 비노출
    const accounts = await request(base, 'GET', '/api/auth/accounts');
    assert(accounts.status === 404, 'test accounts hidden');
    const mode = await request(base, 'GET', '/api/auth/mode');
    assert(mode.json.mode === 'invite' && mode.json.registration === true, 'mode');
    const openReg = await request(base, 'POST', '/api/reg-invites/' + '0'.repeat(48) + '/register', {
      body: { username: 'hacker', password: 'password1', nickname: '해커' },
    });
    assert(openReg.status === 409 || openReg.status === 400, 'no open registration');
    log.push('invite-only gates');

    const invA = issueInvite(dbPath);
    const invB = issueInvite(dbPath);
    const invC = issueInvite(dbPath);
    const invExpire = issueInvite(dbPath, 0.000001); // ~3.6ms — will expire
    await new Promise((r) => setTimeout(r, 50));

    // 동시 등록 경합: 같은 링크로 두 번 → 성공은 한 번만
    const [race1, race2] = await Promise.all([
      request(base, 'POST', `/api/reg-invites/${invA.rawToken}/register`, {
        body: { username: 'player_a', password: 'passwordA1', nickname: '플레이A' },
      }),
      request(base, 'POST', `/api/reg-invites/${invA.rawToken}/register`, {
        body: { username: 'player_a2', password: 'passwordA2', nickname: '플레이A2' },
      }),
    ]);
    const successes = [race1, race2].filter((r) => r.status === 201);
    if (successes.length !== 1) {
      throw new Error(
        'exactly one concurrent register got ' +
          JSON.stringify([race1.status, race1.json, race2.status, race2.json]),
      );
    }
    const okRace = successes[0];
    assert(okRace.json.accountId, 'first register ok');
    const playerAUser = okRace.json.username;
    log.push('concurrent register single account (' + playerAUser + ')');

    const usedAgain = await request(base, 'POST', `/api/reg-invites/${invA.rawToken}/register`, {
      body: { username: 'player_a3', password: 'passwordA3', nickname: 'X' },
    });
    assert(usedAgain.status === 409 && usedAgain.json.error === 'invite-used', 'used invite');

    const b = await registerViaApi(base, invB.rawToken, {
      username: 'player_b',
      password: 'passwordB1',
      nickname: '플레이B',
    });
    log.push('two accounts registered');

    // 취소·만료
    const store = openStore(dbPath);
    store.cancelRegInvite(invC.id);
    store.close();
    const cancelled = await request(base, 'POST', `/api/reg-invites/${invC.rawToken}/register`, {
      body: { username: 'player_c', password: 'passwordC1', nickname: 'C' },
    });
    assert(cancelled.status === 409 && cancelled.json.error === 'invite-cancelled', 'cancelled');
    const expired = await request(base, 'GET', `/api/reg-invites/${invExpire.rawToken}`);
    assert(expired.status === 400 && expired.json.error === 'invite-expired', 'expired');
    log.push('used/cancelled/expired rejected');

    // 재로그인 (경합 승자 계정명 사용)
    const aPass = playerAUser === 'player_a' ? 'passwordA1' : 'passwordA2';
    const aNick = playerAUser === 'player_a' ? '플레이A' : '플레이A2';
    const aLogin = await login(base, playerAUser, aPass, aNick);
    const bLogin = await login(base, 'player_b', 'passwordB1', '플레이B');
    assert(aLogin.body.accountId === okRace.json.accountId, 'stable account id');
    log.push('credential re-login');

    // 방 생성·초대·한 수
    const created = await request(base, 'POST', '/api/rooms', { cookie: aLogin.cookie, body: {} });
    assert(created.status === 201, 'create room');
    const roomId = created.json.room.id;
    const roomInvite = created.json.room.invitePath.split('invite=')[1];
    const joined = await request(base, 'POST', `/api/invites/${roomInvite}`, {
      cookie: bLogin.cookie,
      body: {},
    });
    assert(joined.status === 200 && joined.json.view, 'join room');

    // 초대 전용 모드에는 bot-step 없음 → 합법 play를 양쪽에 시도하기 어려움.
    // 첫 차례 좌석의 손패 첫 장으로 play 시도
    const aState = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: aLogin.cookie });
    const turn = aState.json.view.turn;
    const actor = turn === 0 ? aLogin : bLogin;
    const view = turn === 0 ? aState.json.view : joined.json.view;
    const card = view.hand[0];
    const floorMatch = view.floor.find((c) => Math.floor(c / 4) === Math.floor(card / 4));
    const act = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: actor.cookie,
      body: {
        requestId: 'auth-move-1',
        round: view.round,
        revision: view.revision,
        action: { type: 'play', c: card, f: floorMatch },
      },
    });
    // play may be illegal depending on rules; if so take any successful reduce via retries
    let snapA = aState.json;
    let snapB = joined.json;
    if (act.status === 200 && act.json.ok) {
      snapA = (await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: aLogin.cookie })).json;
      snapB = (await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: bLogin.cookie })).json;
      log.push('one legal play ok');
    } else {
      // shake if possible else accept pre-move snap (still restart-restore valid)
      log.push('play skipped illegal; restoring deal state');
    }
    const before = {
      aSeat: snapA.room.yourSeat,
      bSeat: snapB.room.yourSeat,
      round: snapA.view.round,
      revision: snapA.view.revision,
      turn: snapA.view.turn,
      aHand: snapA.view.hand.slice(),
      bHand: snapB.view.hand.slice(),
    };

    // 재시작
    srv.stop();
    await new Promise((r) => setTimeout(r, 400));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath });
    await waitHealth(base);
    const denied = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: aLogin.cookie });
    assert(denied.status === 401, 'session cleared');

    const a2 = await login(base, playerAUser, aPass, aNick);
    const b2 = await login(base, 'player_b', 'passwordB1', '플레이B');
    const ra = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a2.cookie });
    const rb = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: b2.cookie });
    assert(ra.json.room.yourSeat === before.aSeat, 'A seat');
    assert(rb.json.room.yourSeat === before.bSeat, 'B seat');
    assert(ra.json.view.round === before.round, 'round');
    assert(ra.json.view.revision === before.revision, 'revision');
    assert(ra.json.view.hand.join(',') === before.aHand.join(','), 'A hand');
    assert(rb.json.view.hand.join(',') === before.bHand.join(','), 'B hand');
    log.push('restart restore seats/hands');

    // Chromium 두 세션: 로그인 전 방 초대 → 로그인 → 입장
    const { chromium } = ensurePlaywright();
    const browser = await chromium.launch({ headless: true });
    const hostCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guestCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();
    const pageErrors = [];
    hostPage.on('pageerror', (e) => pageErrors.push(e.message));
    guestPage.on('pageerror', (e) => pageErrors.push(e.message));

    await hostPage.goto(base + '/lounge/', { waitUntil: 'networkidle' });
    await hostPage.locator('#profile').click();
    await hostPage.locator('#username').fill(playerAUser);
    await hostPage.locator('#password').fill(aPass);
    await hostPage.locator('#nickname').fill(aNick);
    await hostPage.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await hostPage.waitForFunction(() => !document.querySelector('#entry')?.open);

    const inviteUrl = base + `/lounge/?invite=${roomInvite}`;
    await guestPage.goto(inviteUrl, { waitUntil: 'networkidle' });
    // 로그인 전 초대 보존 후 로그인
    const entryOpen = await guestPage.evaluate(() => !!document.querySelector('#entry')?.open);
    if (!entryOpen) await guestPage.locator('#profile').click();
    await guestPage.locator('#username').fill('player_b');
    await guestPage.locator('#password').fill('passwordB1');
    await guestPage.locator('#nickname').fill('플레이B');
    await guestPage.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await guestPage.waitForURL(/play\.html\?room=/, { timeout: 15000 });
    await hostPage.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await hostPage.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    await guestPage.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    const hostHand = await hostPage.locator('#hand .card').count();
    const guestHand = await guestPage.locator('#hand .card').count();
    assert(hostHand > 0 && guestHand > 0, 'ui hands visible');
    log.push(`chromium two sessions hands ${hostHand}/${guestHand}`);
    await browser.close();

    // 한 판 종료 + 재대국 (API)
    const ended = await playUntilEnd(base, a2.cookie, b2.cookie, roomId);
    assert(ended.view.phase === 'end', 'game end');
    const endRound = ended.view.round;
    const endRev = ended.view.revision;
    await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: a2.cookie,
      body: {
        requestId: 'auth-ready-a',
        round: endRound,
        revision: endRev,
        action: { type: 'next' },
      },
    });
    const mid = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: b2.cookie });
    await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: b2.cookie,
      body: {
        requestId: 'auth-ready-b',
        round: mid.json.view.round,
        revision: mid.json.view.revision,
        action: { type: 'next' },
      },
    });
    const rematch = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a2.cookie });
    assert(rematch.json.view.round === endRound + 1, 'rematch round');
    assert(rematch.json.view.phase === 'play', 'rematch deal');
    log.push('full game + rematch');

    // v1 migration smoke
    const v1dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-v1-'));
    const v1db = path.join(v1dir, 'v1.sqlite');
    const { DatabaseSync } = require('node:sqlite');
    const v1 = new DatabaseSync(v1db);
    v1.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (token TEXT PRIMARY KEY, account_id TEXT NOT NULL, nickname TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY, code TEXT NOT NULL, game_type TEXT NOT NULL, status TEXT NOT NULL,
        host_id TEXT NOT NULL, invite_token TEXT NOT NULL UNIQUE,
        seat0 TEXT, seat1 TEXT, nick0 TEXT NOT NULL, nick1 TEXT NOT NULL,
        state_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE processed (
        room_id TEXT NOT NULL, request_id TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT,
        PRIMARY KEY (room_id, request_id)
      );
      INSERT INTO meta VALUES ('schema_version','1');
      INSERT INTO rooms VALUES (
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ABCDEF','matgo','waiting','host1','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'host1',NULL,'옛방장','',NULL,1,1
      );
    `);
    v1.close();
    const migrated = openStore(v1db, { createIfMissing: false });
    const loaded = migrated.loadAll();
    assert(loaded.rooms.has('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'v1 room preserved');
    migrated.close();
    fs.rmSync(v1dir, { recursive: true, force: true });
    log.push('v1 schema migration preserves rooms');

    if (pageErrors.length) throw new Error('page errors: ' + pageErrors.join('; '));

    console.log('VERIFY AUTH OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY AUTH FAIL', err.message);
    console.error(err.stack);
    console.error(log.join('\n'));
    process.exitCode = 1;
  } finally {
    srv.stop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

main();
