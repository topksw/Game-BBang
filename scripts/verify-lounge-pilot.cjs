'use strict';
/**
 * 비공개 시험판 배포 준비 검증.
 */
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { openStore } = require('../server/store.cjs');
const { backupDb, verifyDb } = require('../server/backup.cjs');
const { hashPassword, verifyPassword, needsRehash, SCRYPT } = require('../server/auth.cjs');

const ROOT = path.resolve(__dirname, '..');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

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

function request(base, method, urlPath, { cookie, body, headers } = {}) {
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
          ...(headers || {}),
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
            headers: res.headers,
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

function ensureSelfsigned() {
  try {
    return require('selfsigned');
  } catch {
    spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-save', '--ignore-scripts', '--package-lock=false', 'selfsigned@2.4.1'],
      { cwd: ROOT, encoding: 'utf8', shell: true },
    );
    return require('selfsigned');
  }
}

function makeTls(dir) {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const selfsigned = ensureSelfsigned();
  const pems = selfsigned.generate([{ name: 'commonName', value: '127.0.0.1' }], {
    days: 1,
    keySize: 2048,
    algorithm: 'sha256',
  });
  fs.writeFileSync(keyPath, pems.private);
  fs.writeFileSync(certPath, pems.cert);
  return { keyPath, certPath };
}

function startServer(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: { ...process.env, ...env, LOUNGE_FAIL_PERSIST: '', LOUNGE_ALLOW_TEST_HOOKS: env.LOUNGE_ALLOW_TEST_HOOKS || '' },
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
  return {
    child,
    stop,
    getBoot: () => boot,
    exited: () =>
      new Promise((resolve) => {
        if (child.exitCode != null) return resolve(child.exitCode);
        child.on('exit', (c) => resolve(c));
        setTimeout(() => resolve(child.exitCode), 2500);
      }),
  };
}

async function waitHealth(base, pred) {
  for (let i = 0; i < 80; i++) {
    try {
      const h = await request(base, 'GET', '/api/health');
      if (h.status === 200 && (!pred || pred(h.json))) return h;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('health timeout ' + base);
}

function issueInvite(dbPath) {
  const store = openStore(dbPath, { createIfMissing: true });
  try {
    return store.createRegInvite({ hours: 48 });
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

function month(c) {
  return Math.floor(c / 4) + 1;
}

async function playUntilEnd(base, cookieA, cookieB, roomId, limit = 500) {
  let reqN = 0;
  for (let i = 0; i < limit; i++) {
    const a = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: cookieA });
    const viewA = a.json.view;
    if (viewA.phase === 'end') return a.json;
    const b = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: cookieB });
    const seat = viewA.phase === 'chooseFlip' ? viewA.pending.p : viewA.turn;
    const cookie = seat === 0 ? cookieA : cookieB;
    const view = seat === 0 ? viewA : b.json.view;
    let action;
    if (view.phase === 'chooseFlip') action = { type: 'flip', c: view.pending.opts[0] };
    else if (view.phase === 'goStop') action = { type: 'stop' };
    else if (view.phase === 'play') {
      let done = false;
      for (const c of view.hand) {
        const fl = view.floor.filter((x) => month(x) === month(c));
        const tryAct = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
          cookie,
          body: {
            requestId: `p-${++reqN}`,
            round: view.round,
            revision: view.revision,
            action: { type: 'play', c, f: fl[0] ?? null },
          },
        });
        if (tryAct.status === 200 && tryAct.json.ok) {
          done = true;
          break;
        }
      }
      if (!done) throw new Error('no legal play');
      continue;
    } else throw new Error('phase ' + view.phase);
    const act = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie,
      body: {
        requestId: `p-${++reqN}`,
        round: view.round,
        revision: view.revision,
        action,
      },
    });
    assert(act.status === 200 && act.json.ok, 'act');
  }
  throw new Error('playUntilEnd exhausted');
}

async function main() {
  const log = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-pilot-'));
  const dbPath = path.join(dir, 'pilot.sqlite');
  const { keyPath, certPath } = makeTls(dir);
  assert(SCRYPT.p === 5, 'scrypt p=5');

  // 1) 구 p=1 해시 업그레이드
  {
    const store = openStore(dbPath, { createIfMissing: true });
    const oldHash = (() => {
      const salt = crypto.randomBytes(16);
      const hash = crypto.scryptSync('passwordOld1', salt, 64, {
        N: 16384,
        r: 8,
        p: 1,
        maxmem: 64 * 1024 * 1024,
      });
      return `scrypt$N=16384$r=8$p=1$${salt.toString('base64url')}$${hash.toString('base64url')}`;
    })();
    assert(needsRehash(oldHash), 'old needs rehash');
    store.db
      .prepare(
        `INSERT INTO accounts(id, username, password_hash, nickname, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('oldacct000000000000000000000001', 'legacy_user', oldHash, '레거시', Date.now());
    store.close();
  }

  let port = await freePort();
  let base = `https://127.0.0.1:${port}`;
  let srv = startServer({
    LOUNGE_PROFILE: 'pilot',
    LOUNGE_AUTH: 'invite',
    LOUNGE_SECURE: '1',
    LOUNGE_DB: dbPath,
    LOUNGE_PUBLIC_ORIGIN: base,
    LOUNGE_PORT: String(port),
    LOUNGE_HOST: '127.0.0.1',
    LOUNGE_TLS_CERT: certPath,
    LOUNGE_TLS_KEY: keyPath,
    LOUNGE_TRUST_PROXY: '0',
  });

  try {
    await waitHealth(base, (j) => j.profile === 'pilot' && j.scrypt.p === 5 && j.secureCookies);
    log.push('pilot https up');

    const badLogin = await request(base, 'POST', '/api/auth/login', {
      body: { username: 'legacy_user', password: 'wrong-password', nickname: '레거시' },
    });
    assert(badLogin.status === 401, 'wrong password rejected');
    const storeCheck = openStore(dbPath, { createIfMissing: false });
    const stillOld = storeCheck.getPasswordHash('oldacct000000000000000000000001');
    storeCheck.close();
    assert(needsRehash(stillOld), 'wrong password did not rehash');

    const goodLogin = await request(base, 'POST', '/api/auth/login', {
      body: { username: 'legacy_user', password: 'passwordOld1', nickname: '레거시' },
    });
    assert(goodLogin.status === 200 && goodLogin.json.passwordRehashed === true, 'rehash on success');
    const cookieAttrs = (goodLogin.setCookie[0] || '').toLowerCase();
    assert(cookieAttrs.includes('httponly'), 'HttpOnly');
    assert(cookieAttrs.includes('secure'), 'Secure cookie on https');
    assert(cookieAttrs.includes('samesite=lax'), 'SameSite');
    const store2 = openStore(dbPath, { createIfMissing: false });
    const upgraded = store2.getPasswordHash('oldacct000000000000000000000001');
    store2.close();
    assert(!needsRehash(upgraded), 'hash upgraded to p=5');
    assert(verifyPassword('passwordOld1', upgraded), 'upgraded verifies');
    const again = await request(base, 'POST', '/api/auth/login', {
      body: { username: 'legacy_user', password: 'passwordOld1', nickname: '레거시' },
    });
    assert(again.status === 200 && again.json.passwordRehashed === false, 'no rehash twice');
    log.push('legacy hash upgrade + secure cookie');

    // 동시 해시와 대국 API 응답 시간
    const invX = issueInvite(dbPath);
    const t0 = Date.now();
    const parallel = await Promise.all([
      request(base, 'POST', `/api/reg-invites/${invX.rawToken}/register`, {
        body: { username: 'hashuser1', password: 'passwordH1', nickname: '해시1' },
      }),
      request(base, 'GET', '/api/health'),
      request(base, 'GET', '/api/rooms'),
    ]);
    const elapsed = Date.now() - t0;
    assert(parallel[0].status === 201, 'register during hash');
    assert(parallel[1].status === 200 && parallel[2].status === 200, 'game/list not stalled');
    log.push('auth+rooms parallel ms=' + elapsed);

    // 2) pilot 설정 누락은 bind 전 종료
    srv.stop();
    await new Promise((r) => setTimeout(r, 400));
    const bad = startServer({
      LOUNGE_PROFILE: 'pilot',
      LOUNGE_AUTH: 'invite',
      LOUNGE_SECURE: '0',
      LOUNGE_DB: dbPath,
      LOUNGE_PUBLIC_ORIGIN: base,
      LOUNGE_PORT: String(await freePort()),
      LOUNGE_HOST: '127.0.0.1',
    });
    const code = await bad.exited();
    assert(code === 1, 'pilot missing secure exits');
    assert(/pilot profile refused/.test(bad.getBoot()), 'refuse message');
    log.push('pilot misconfig exits before bind');

    // 정상 pilot 재기동 + 두 계정 등록·대국·교체·백업
    port = await freePort();
    base = `https://127.0.0.1:${port}`;
    srv = startServer({
      LOUNGE_PROFILE: 'pilot',
      LOUNGE_AUTH: 'invite',
      LOUNGE_SECURE: '1',
      LOUNGE_DB: dbPath,
      LOUNGE_PUBLIC_ORIGIN: base,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_TLS_CERT: certPath,
      LOUNGE_TLS_KEY: keyPath,
    });
    await waitHealth(base, (j) => j.profile === 'pilot');

    const invA = issueInvite(dbPath);
    const invB = issueInvite(dbPath);
    const regA = await request(base, 'POST', `/api/reg-invites/${invA.rawToken}/register`, {
      body: { username: 'pilot_a', password: 'passwordA1', nickname: '파일럿A' },
    });
    const regB = await request(base, 'POST', `/api/reg-invites/${invB.rawToken}/register`, {
      body: { username: 'pilot_b', password: 'passwordB1', nickname: '파일럿B' },
    });
    assert(regA.status === 201 && regB.status === 201, 'pilot registers');
    const aCookie = cookieFrom(regA.setCookie);
    const bCookie = cookieFrom(regB.setCookie);
    const room = await request(base, 'POST', '/api/rooms', { cookie: aCookie, body: {} });
    assert(room.status === 201, 'create');
    const roomId = room.json.room.id;
    const roomInvite = room.json.room.invitePath.split('invite=')[1];
    const joined = await request(base, 'POST', `/api/invites/${roomInvite}`, {
      cookie: bCookie,
      body: {},
    });
    assert(joined.status === 200, 'join');
    // 한 수 (가능하면). 불법이면 배포 상태 스냅샷만 확보
    let moved = false;
    let reqN = 0;
    for (let attempt = 0; attempt < 8 && !moved; attempt++) {
      for (const cookie of [aCookie, bCookie]) {
        const st = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie });
        const view = st.json.view;
        const seat = st.json.room.yourSeat;
        let action = null;
        if (view.phase === 'chooseFlip' && view.pending?.p === seat) {
          action = { type: 'flip', c: view.pending.opts[0] };
        } else if (view.phase === 'play' && view.turn === seat) {
          for (const c of view.hand) {
            const fl = view.floor.filter((x) => month(x) === month(c));
            const act = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
              cookie,
              body: {
                requestId: `pilot-move-${++reqN}`,
                round: view.round,
                revision: view.revision,
                action: { type: 'play', c, f: fl[0] ?? null },
              },
            });
            if (act.status === 200 && act.json.ok) {
              moved = true;
              break;
            }
          }
          if (moved) break;
          continue;
        } else continue;
        const act = await request(base, 'POST', `/api/rooms/${roomId}/act`, {
          cookie,
          body: {
            requestId: `pilot-move-${++reqN}`,
            round: view.round,
            revision: view.revision,
            action,
          },
        });
        if (act.status === 200 && act.json.ok) {
          moved = true;
          break;
        }
      }
    }
    const afterMove = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: aCookie });
    assert(afterMove.json.view, 'view after join');
    const snap = {
      revision: afterMove.json.view.revision,
      round: afterMove.json.view.round,
      hand: afterMove.json.view.hand.slice(),
    };
    log.push((moved ? 'pilot move' : 'pilot deal snap') + ' rev=' + snap.revision);

    // 프로세스 교체 (같은 DB)
    srv.stop();
    await new Promise((r) => setTimeout(r, 400));
    port = await freePort();
    base = `https://127.0.0.1:${port}`;
    srv = startServer({
      LOUNGE_PROFILE: 'pilot',
      LOUNGE_AUTH: 'invite',
      LOUNGE_SECURE: '1',
      LOUNGE_DB: dbPath,
      LOUNGE_PUBLIC_ORIGIN: base,
      LOUNGE_PORT: String(port),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_TLS_CERT: certPath,
      LOUNGE_TLS_KEY: keyPath,
    });
    await waitHealth(base, (j) => j.profile === 'pilot');
    const a2 = await request(base, 'POST', '/api/auth/login', {
      body: { username: 'pilot_a', password: 'passwordA1', nickname: '파일럿A' },
    });
    const b2 = await request(base, 'POST', '/api/auth/login', {
      body: { username: 'pilot_b', password: 'passwordB1', nickname: '파일럿B' },
    });
    assert(a2.status === 200 && b2.status === 200, 'relogin after replace');
    const ca = cookieFrom(a2.setCookie);
    const cb = cookieFrom(b2.setCookie);
    const ra = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: ca });
    assert(ra.json.view.revision === snap.revision, 'revision after replace');
    assert(ra.json.view.hand.join(',') === snap.hand.join(','), 'hand after replace');
    log.push('process replace restores board');

    // Chromium HTTPS 두 세션
    const { chromium } = ensurePlaywright();
    const browser = await chromium.launch({ headless: true });
    const host = await browser.newContext({
      viewport: { width: 390, height: 844 },
      ignoreHTTPSErrors: true,
    });
    const guest = await browser.newContext({
      viewport: { width: 390, height: 844 },
      ignoreHTTPSErrors: true,
    });
    const hp = await host.newPage();
    const gp = await guest.newPage();
    await hp.goto(base + '/lounge/', { waitUntil: 'networkidle' });
    await hp.locator('#profile').click();
    await hp.locator('#username').fill('pilot_a');
    await hp.locator('#password').fill('passwordA1');
    await hp.locator('#nickname').fill('파일럿A');
    await hp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await hp.waitForFunction(() => !document.querySelector('#entry')?.open);
    await gp.goto(base + `/lounge/?invite=${roomInvite}`, { waitUntil: 'networkidle' });
    if (!(await gp.evaluate(() => !!document.querySelector('#entry')?.open))) {
      await gp.locator('#profile').click();
    }
    await gp.locator('#username').fill('pilot_b');
    await gp.locator('#password').fill('passwordB1');
    await gp.locator('#nickname').fill('파일럿B');
    await gp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await gp.waitForURL(/play\.html\?room=/, { timeout: 20000 });
    await hp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await hp.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    log.push('chromium https two sessions ok');
    await browser.close();

    const ended = await playUntilEnd(base, ca, cb, roomId);
    const endRound = ended.view.round;
    await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: ca,
      body: {
        requestId: 'pilot-ready-a',
        round: endRound,
        revision: ended.view.revision,
        action: { type: 'next' },
      },
    });
    const mid = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: cb });
    await request(base, 'POST', `/api/rooms/${roomId}/act`, {
      cookie: cb,
      body: {
        requestId: 'pilot-ready-b',
        round: mid.json.view.round,
        revision: mid.json.view.revision,
        action: { type: 'next' },
      },
    });
    const rematch = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: ca });
    assert(rematch.json.view.round === endRound + 1, 'rematch');
    log.push('full game + rematch');

    const final = await request(base, 'GET', `/api/rooms/${roomId}`, { cookie: ca });
    const finalSnap = {
      round: final.json.view.round,
      revision: final.json.view.revision,
      phase: final.json.view.phase,
      ready: final.json.view.ready,
    };

    // 백업 → 별도 DB 검증
    const bak = path.join(dir, 'backup.sqlite');
    backupDb(dbPath, bak);
    const verified = verifyDb(bak);
    assert(verified.roomCount >= 1, 'backup rooms');
    const bakRoom = verified.rooms.find((r) => r.round === finalSnap.round);
    assert(bakRoom, 'backup has final round');
    assert(bakRoom.revision === finalSnap.revision, 'backup revision');
    log.push('backup verify matches final state');

    // 패키징
    const pkg = path.join(dir, 'pkg');
    const pack = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'package-pilot.cjs'), '--out', pkg], {
      encoding: 'utf8',
    });
    assert(pack.status === 0, 'package');
    assert(fs.existsSync(path.join(pkg, 'server', 'local-lounge.cjs')), 'pkg server');
    assert(fs.existsSync(path.join(pkg, 'network.js')), 'pkg network.js');
    assert(!fs.existsSync(path.join(pkg, '.data')), 'pkg no .data');
    log.push('package-pilot ok');

    console.log('VERIFY PILOT OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY PILOT FAIL', err.message);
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
