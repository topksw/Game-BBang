'use strict';
/**
 * 서버 재시작 복구 검증 — 격리 SQLite DB.
 */
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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
    const req = http.request(
      `${base}${urlPath}`,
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
  assert(line, 'session cookie missing');
  return line.split(';')[0];
}

function startServer({ port, dbPath, failPersist = false }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_DB: dbPath,
      LOUNGE_AUTH: 'test',
      LOUNGE_ALLOW_TEST_HOOKS: '1',
      ...(failPersist ? { LOUNGE_FAIL_PERSIST: '1' } : { LOUNGE_FAIL_PERSIST: '' }),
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

async function waitHealth(base, { testHooks = true } = {}) {
  for (let i = 0; i < 60; i++) {
    try {
      const h = await request(base, 'GET', '/api/health');
      if (h.status === 200 && (!testHooks || h.json?.testHooks)) return h;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server health timeout');
}

async function login(base, accountId, password, nickname) {
  const res = await request(base, 'POST', '/api/auth/login', {
    body: { accountId, password, nickname },
  });
  assert(res.status === 200, 'login ' + accountId);
  return { cookie: cookieFrom(res.setCookie), body: res.json };
}

async function botUntil(base, cookie, roomId, pred, limit = 400) {
  for (let i = 0; i < limit; i++) {
    const st = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie });
    assert(st.status === 200, 'state');
    if (pred(st.json.view)) return st.json;
    const step = await request(base, 'POST', `/api/test/rooms/${roomId}/bot-step`, {
      cookie,
      body: {},
    });
    assert(step.status === 200, 'bot-step');
    if (pred(step.json.view)) {
      return (await request(base, 'GET', `/api/rooms/${roomId}`, { cookie })).json;
    }
  }
  throw new Error('botUntil exhausted');
}

async function main() {
  const log = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-lounge-'));
  const dbPath = path.join(dir, 'lounge.sqlite');
  let port = await freePort();
  let base = `http://127.0.0.1:${port}`;
  let srv = startServer({ port, dbPath });

  try {
    await waitHealth(base);
    log.push('server1 up db=' + path.basename(dir));

    const a = await login(base, 'friend-a', 'local-a-pass', '빵아');
    const created = await request(base, 'POST', '/api/rooms', { cookie: a.cookie, body: {} });
    assert(created.status === 201, 'create');
    const roomId = created.json.room.id;
    const inviteToken = created.json.room.invitePath.split('invite=')[1];

    // 방장만 대기 중 재시작
    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath });
    await waitHealth(base);
    const oldCookieDenied = await request(base, 'GET', `/api/rooms/${roomId}`, {
      cookie: a.cookie,
    });
    assert(oldCookieDenied.status === 401, 'old session 401 after restart');
    log.push('host-only restart: old cookie 401');

    const a2 = await login(base, 'friend-a', 'local-a-pass', '빵아');
    const waiting = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a2.cookie });
    assert(waiting.status === 200 && !waiting.json.view, 'waiting room restored');
    const inviteStill = await request(base, 'GET', `/api/invites/${inviteToken}`);
    assert(inviteStill.status === 200, 'waiting invite still valid');
    log.push('host-only waiting + invite restored');

    const b = await login(base, 'friend-b', 'local-b-pass', '친구');
    const joined = await request(base, 'POST', `/api/invites/${inviteToken}`, {
      cookie: b.cookie,
      body: {},
    });
    assert(joined.status === 200 && joined.json.view, 'join after restart');
    const roomAfterJoin = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a2.cookie });
    assert(roomAfterJoin.json.view.revision >= 0, 'deal after join');

    // 수 한 번 확정
    const beforeAct = roomAfterJoin.json.view;
    const turnSeat = beforeAct.turn;
    const actorCookie = turnSeat === 0 ? a2.cookie : b.cookie;
    const actorView = turnSeat === 0 ? beforeAct : joined.json.view;
    // bot-step for one action is easier
    const stepped = await request(base, 'POST', `/api/test/rooms/${roomId}/bot-step`, {
      cookie: a2.cookie,
      body: {},
    });
    assert(stepped.status === 200 && stepped.json.ok, 'one move');
    const afterMoveA = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a2.cookie });
    const afterMoveB = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: b.cookie });
    const snapA = {
      seat: afterMoveA.json.room.yourSeat,
      round: afterMoveA.json.view.round,
      revision: afterMoveA.json.view.revision,
      turn: afterMoveA.json.view.turn,
      phase: afterMoveA.json.view.phase,
      hand: afterMoveA.json.view.hand.slice(),
      pending: afterMoveA.json.view.pending,
      ready: afterMoveA.json.view.ready,
    };
    const snapB = {
      seat: afterMoveB.json.room.yourSeat,
      round: afterMoveB.json.view.round,
      revision: afterMoveB.json.view.revision,
      hand: afterMoveB.json.view.hand.slice(),
    };
    assert(snapA.revision > beforeAct.revision, 'revision advanced');
    const lastRequestId = 'persist-dup-check';
    // capture a processed successful id by doing nothing — use known bot path
    log.push(`move snap round=${snapA.round} rev=${snapA.revision} phase=${snapA.phase}`);

    // 재시작 후 동일 상태
    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath });
    await waitHealth(base);

    let a3 = await login(base, 'friend-a', 'local-a-pass', '빵아');
    let b3 = await login(base, 'friend-b', 'local-b-pass', '친구');
    const ra = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a3.cookie });
    const rb = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: b3.cookie });
    assert(ra.status === 200 && rb.status === 200, 'rooms after restart');
    assert(ra.json.room.yourSeat === snapA.seat, 'A seat');
    assert(rb.json.room.yourSeat === snapB.seat, 'B seat');
    assert(ra.json.view.round === snapA.round, 'round');
    assert(ra.json.view.revision === snapA.revision, 'revision');
    assert(ra.json.view.turn === snapA.turn, 'turn');
    assert(ra.json.view.phase === snapA.phase, 'phase');
    assert(ra.json.view.hand.join(',') === snapA.hand.join(','), 'A hand');
    assert(rb.json.view.hand.join(',') === snapB.hand.join(','), 'B hand');
    assert(ra.json.view.hand.join(',') !== rb.json.view.hand.join(','), 'private hands');
    log.push('restart restore seat/round/rev/turn/hands');

    // chooseFlip까지 진행 후 재시작 (여러 판을 돌며 반드시 한 번 확보)
    let flipSnap = null;
    for (let attempt = 0; attempt < 8 && !flipSnap; attempt++) {
      const flipState = await botUntil(
        base,
        a3.cookie,
        roomId,
        (v) => v.phase === 'chooseFlip' || v.phase === 'end',
        800,
      );
      if (flipState.view.phase === 'chooseFlip') {
        flipSnap = {
          round: flipState.view.round,
          revision: flipState.view.revision,
          opts: flipState.view.pending.opts.slice(),
          F: flipState.view.pending.F,
        };
        break;
      }
      // 판이 먼저 끝나면 재대국 후 다시 탐색
      const endV = flipState.view;
      await request(base, 'POST', `/api/rooms/${roomId}/act`, {
        cookie: a3.cookie,
        body: {
          requestId: `flip-hunt-a-${attempt}`,
          round: endV.round,
          revision: endV.revision,
          action: { type: 'next' },
        },
      });
      const bMid = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: b3.cookie });
      await request(base, 'POST', `/api/rooms/${roomId}/act`, {
        cookie: b3.cookie,
        body: {
          requestId: `flip-hunt-b-${attempt}`,
          round: bMid.json.view.round,
          revision: bMid.json.view.revision,
          action: { type: 'next' },
        },
      });
      a3 = await login(base, 'friend-a', 'local-a-pass', '빵아');
      b3 = await login(base, 'friend-b', 'local-b-pass', '친구');
    }
    assert(flipSnap, 'chooseFlip not reached');
    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath });
    await waitHealth(base);
    const a4 = await login(base, 'friend-a', 'local-a-pass', '빵아');
    const rf = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: a4.cookie });
    assert(rf.json.view.phase === 'chooseFlip', 'chooseFlip restored');
    assert(rf.json.view.revision === flipSnap.revision, 'chooseFlip rev');
    assert(rf.json.view.pending.F === flipSnap.F, 'pending F');
    assert(rf.json.view.pending.opts.join(',') === flipSnap.opts.join(','), 'pending opts');
    log.push('chooseFlip restored');
    // 이후 시나리오용 쿠키 갱신
    a3 = a4;
    b3 = await login(base, 'friend-b', 'local-b-pass', '친구');

    // 판 종료 → 한쪽만 ready → 재시작
    let curA = await login(base, 'friend-a', 'local-a-pass', '빵아');
    let curB = await login(base, 'friend-b', 'local-b-pass', '친구');
    await botUntil(base, curA.cookie, roomId, (v) => v.phase === 'end', 600);
    let endA = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: curA.cookie });
    const endRound = endA.json.view.round;
    const endRev = endA.json.view.revision;
    const readyA = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: curA.cookie,
      body: {
        requestId: 'ready-only-a',
        round: endRound,
        revision: endRev,
        action: { type: 'next' },
      },
    });
    assert(readyA.status === 200 && readyA.json.ok, 'A ready');
    const halfReady = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: curA.cookie });
    assert(halfReady.json.view.phase === 'end', 'still end');
    assert(halfReady.json.view.ready[0] === true, 'A ready flag');
    assert(halfReady.json.view.ready[1] === false, 'B not ready');
    const halfRev = halfReady.json.view.revision;

    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath });
    await waitHealth(base);
    curA = await login(base, 'friend-a', 'local-a-pass', '빵아');
    curB = await login(base, 'friend-b', 'local-b-pass', '친구');
    const half2 = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: curA.cookie });
    assert(half2.json.view.phase === 'end', 'end after restart');
    assert(half2.json.view.ready[0] === true && half2.json.view.ready[1] === false, 'ready flags');
    assert(half2.json.view.revision === halfRev, 'half ready rev');
    log.push('one-side rematch ready restored');

    // 중복 요청: 같은 requestId 재전송
    const dup = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: curA.cookie,
      body: {
        requestId: 'ready-only-a',
        round: endRound,
        revision: endRev,
        action: { type: 'next' },
      },
    });
    assert(dup.status === 200 && dup.json.duplicate === true, 'duplicate after restart');
    assert(dup.json.view.revision === halfRev, 'dup did not advance');
    log.push('duplicate request idempotent after restart');

    // B ready → rematch
    const readyB = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: curB.cookie,
      body: {
        requestId: 'ready-b-final',
        round: half2.json.view.round,
        revision: half2.json.view.revision,
        action: { type: 'next' },
      },
    });
    assert(readyB.status === 200 && readyB.json.ok, 'B ready');
    const rematch = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: curA.cookie });
    assert(rematch.json.view.round === endRound + 1, 'rematch round');
    assert(rematch.json.view.phase === 'play', 'rematch deal');
    log.push('rematch after recover');

    // 저장 실패: 성공 응답·방송 없음, 상태 유지
    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath, failPersist: true });
    await waitHealth(base);
    const af = await login(base, 'friend-a', 'local-a-pass', '빵아');
    const beforeFail = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: af.cookie });
    const failAct = await request(base, 'POST', `/api/test/rooms/${roomId}/bot-step`, {
      cookie: af.cookie,
      body: {},
    });
    assert(failAct.status === 500 && failAct.json.error === 'persist-failed', 'persist fail status');
    const afterFail = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: af.cookie });
    assert(afterFail.json.view.revision === beforeFail.json.view.revision, 'state unchanged on fail');
    log.push('persist failure keeps prior state');

    // 정상 DB로 다시 열면 동일
    srv.stop();
    await new Promise((r) => setTimeout(r, 300));
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    srv = startServer({ port, dbPath, failPersist: false });
    await waitHealth(base);
    const ag = await login(base, 'friend-a', 'local-a-pass', '빵아');
    const recovered = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: ag.cookie });
    assert(recovered.json.view.revision === beforeFail.json.view.revision, 'db still prior state');
    log.push('healthy reopen reuses db');

    // DB 경로가 정적 서비스되지 않음
    const leak = await request(base, 'GET', '/.data/lounge.sqlite');
    assert(leak.status === 404, 'db not served');
    log.push('db outside static serve');

    console.log('VERIFY PERSIST OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY PERSIST FAIL', err.message);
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
