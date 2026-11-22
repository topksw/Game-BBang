'use strict';
/** 빵코인 지급·중복·구매·재시작 잔액 */
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const omok = require('../server/omok-engine.cjs');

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
    const base = globalThis.__BASE;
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
      LOUNGE_ALLOW_TEST_HOOKS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stop = () => {
    try {
      if (process.platform === 'win32')
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      else child.kill();
    } catch {}
  };
  for (let i = 0; i < 60; i++) {
    try {
      const h = await request('GET', '/api/health');
      if (h.status === 200) return { stop };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  stop();
  throw new Error('no boot');
}

async function finishOmokQuick(aCookie, bCookie, roomId) {
  let view = (await request('GET', `/api/rooms/${roomId}`, { cookie: aCookie })).json.view;
  const black = [0, 1, 2, 3, 4];
  const white = [15, 16, 17, 18];
  for (let i = 0; i < 4; i++) {
    let r = await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: aCookie,
      body: {
        requestId: `w-a-${i}`,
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
        requestId: `w-b-${i}`,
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
      requestId: 'w-a-4',
      round: view.round,
      revision: view.revision,
      action: { type: 'place', i: black[4] },
    },
  });
  assert(win.status === 200 && win.json.ok && win.json.view.phase === 'end', 'end');
  return win.json;
}

async function main() {
  const log = [];
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-wallet-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  let stop = () => {};
  try {
    let PORT = await freePort();
    globalThis.__BASE = `http://127.0.0.1:${PORT}`;
    ({ stop } = await start(dbPath, PORT));
    const a = await login('friend-a', 'local-a-pass', '빵아');
    const b = await login('friend-b', 'local-b-pass', '친구');
    let wa = await request('GET', '/api/wallet', { cookie: a });
    assert(wa.status === 200 && wa.json.balance === 0, 'start 0');
    log.push('wallet start 0');

    const room = await request('POST', '/api/rooms', {
      cookie: a,
      body: { gameType: 'omok' },
    });
    const roomId = room.json.room.id;
    const invite = room.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${invite}`, { cookie: b, body: {} });
    const ended = await finishOmokQuick(a, b, roomId);
    assert(ended.coinAward?.awarded === true, 'awarded');
    assert(ended.coinAward.amount === 10, 'amount 10');
    wa = await request('GET', '/api/wallet', { cookie: a });
    const wb = await request('GET', '/api/wallet', { cookie: b });
    assert(wa.json.balance === 10 && wb.json.balance === 10, 'both +10');
    log.push('round award +10 each');

    // duplicate end path: rematch then shouldn't re-award same round
    // force act next both, then try to re-read ledger via second complete
    let view = ended.view;
    await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: a,
      body: {
        requestId: 'n1',
        round: view.round,
        revision: view.revision,
        action: { type: 'next' },
      },
    });
    view = (await request('GET', `/api/rooms/${roomId}`, { cookie: b })).json.view;
    await request('POST', `/api/rooms/${roomId}/act`, {
      cookie: b,
      body: {
        requestId: 'n2',
        round: view.round,
        revision: view.revision,
        action: { type: 'next' },
      },
    });
    // incomplete abandon: no award mid-game
    wa = await request('GET', '/api/wallet', { cookie: a });
    assert(wa.json.balance === 10, 'no mid award');
    log.push('no award mid-round');

    async function openAndFinish() {
      const r = await request('POST', '/api/rooms', {
        cookie: a,
        body: { gameType: 'omok' },
      });
      assert(r.status === 201, 'room');
      const inv = r.json.room.invitePath.split('invite=')[1];
      await request('POST', `/api/invites/${inv}`, { cookie: b, body: {} });
      return finishOmokQuick(a, b, r.json.room.id);
    }
    const buy1 = await request('POST', '/api/wallet/buy', {
      cookie: a,
      body: { itemId: 'hat-ribbon' },
    });
    assert(buy1.status === 400 && buy1.json.error === 'insufficient-funds', 'need 30');
    await openAndFinish();
    await openAndFinish();
    wa = await request('GET', '/api/wallet', { cookie: a });
    assert(wa.json.balance === 30, 'balance 30 got ' + wa.json.balance);
    const bought = await request('POST', '/api/wallet/buy', {
      cookie: a,
      body: { itemId: 'hat-ribbon' },
    });
    assert(
      bought.status === 200,
      'bought status ' + bought.status + ' ' + JSON.stringify(bought.json),
    );
    assert(bought.json.balance === 0, 'balance 0 after buy got ' + bought.json.balance);
    const dup = await request('POST', '/api/wallet/buy', {
      cookie: a,
      body: { itemId: 'hat-ribbon' },
    });
    assert(dup.status === 400 && dup.json.error === 'already-owned', 'dup buy');
    log.push('buy + duplicate rejected');

    const eq = await request('POST', '/api/wallet/equip', {
      cookie: a,
      body: { itemId: 'hat-ribbon' },
    });
    assert(eq.status === 200, 'equip');
    log.push('equip ok');

    stop();
    await new Promise((r) => setTimeout(r, 300));
    PORT = await freePort();
    globalThis.__BASE = `http://127.0.0.1:${PORT}`;
    ({ stop } = await start(dbPath, PORT));
    const a2 = await login('friend-a', 'local-a-pass', '빵아');
    const wr = await request('GET', '/api/wallet', { cookie: a2 });
    assert(wr.json.balance === 0, 'balance after restart');
    assert(wr.json.catalog.some((c) => c.id === 'hat-ribbon' && c.owned && c.equipped), 'owned kept');
    log.push('restart keeps ownership');

    console.log('VERIFY WALLET OK');
    for (const line of log) console.log(' -', line);
  } catch (e) {
    console.error('VERIFY WALLET FAIL', e.message);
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
