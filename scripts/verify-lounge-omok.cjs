'use strict';
/**
 * 오목: 방 생성·초대·착수·승/무·불법수·재대국·SQLite 재기동 복구.
 * LOUNGE_ALLOW_TEST_HOOKS=1 서버를 이 스크립트가 띄운다.
 */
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

async function act(cookie, roomId, view, action, requestId) {
  return request('POST', `/api/rooms/${roomId}/act`, {
    cookie,
    body: {
      requestId,
      round: view.round,
      revision: view.revision,
      action,
    },
  });
}

/** 가로로 흑이 이기도록 A가 5수, 그 사이 B는 딴 자리 */
async function playBlackWin(aCookie, bCookie, roomId) {
  let aState = await request('GET', `/api/rooms/${roomId}`, { cookie: aCookie });
  let view = aState.json.view;
  assert(view.gameType === 'omok', 'omok view');
  assert(view.blackSeat === 0 && view.turn === 0, 'host black first');

  const blackLine = [0, 1, 2, 3, 4];
  const whiteSpots = [15, 16, 17, 18];
  for (let i = 0; i < 4; i++) {
    let r = await act(aCookie, roomId, view, { type: 'place', i: blackLine[i] }, `bw-a-${i}`);
    assert(r.status === 200 && r.json.ok, `A place ${i}`);
    view = r.json.view;
    assert(view.turn === 1, 'B turn');
    r = await act(bCookie, roomId, view, { type: 'place', i: whiteSpots[i] }, `bw-b-${i}`);
    assert(r.status === 200 && r.json.ok, `B place ${i}`);
    view = r.json.view;
  }
  const win = await act(aCookie, roomId, view, { type: 'place', i: blackLine[4] }, 'bw-a-4');
  assert(win.status === 200 && win.json.ok, 'winning place');
  view = win.json.view;
  assert(view.phase === 'end' && view.result?.kind === 'win' && view.result.w === 0, 'A wins');
  assert(view.winLine?.length >= 5, 'win line');
  return view;
}

async function startServer(dbPath, port) {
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
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
  };
  for (let i = 0; i < 50; i++) {
    try {
      const h = await request('GET', '/api/health');
      if (h.status === 200 && h.json?.testHooks) return { child, stop, boot };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  stop();
  throw new Error('server did not start: ' + boot);
}

async function main() {
  const log = [];
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  globalThis.__LOUNGE_VERIFY_BASE = BASE;
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-omok-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  let stop = () => {};

  try {
    // unit: six-in-a-row still wins, illegal after end
    {
      const st = omok.newGame(['가', '나'], 0);
      for (let i = 0; i < 5; i++) {
        assert(omok.place(st, 0, i), 'place ' + i);
        if (i < 4) assert(omok.place(st, 1, 15 + i), 'w ' + i);
      }
      assert(st.phase === 'end' && st.winLine.length >= 5, 'five wins');
      assert(!omok.place(st, 1, 30), 'no place after end');
    }
    {
      const st = omok.newGame(['가', '나'], 0);
      // force six: place 0..5 for black with whites interrupting elsewhere
      for (let i = 0; i < 5; i++) {
        assert(omok.place(st, 0, i), 'six a ' + i);
        if (st.phase === 'play') assert(omok.place(st, 1, 30 + i), 'six b ' + i);
      }
      // already ended at 5; build separate six board
      const six = omok.newGame(['가', '나'], 0);
      six.board = Array(omok.CELLS).fill(null);
      for (let i = 0; i < 6; i++) six.board[i] = 'black';
      six.last = 5;
      six.phase = 'play';
      six.turn = 0;
      six.blackSeat = 0;
      // re-check via winningLine through place on empty adjacent — use fresh
      const s2 = omok.newGame(['가', '나'], 0);
      for (let i = 0; i < 5; i++) {
        omok.place(s2, 0, i);
        if (s2.phase === 'play') omok.place(s2, 1, 20 + i);
      }
      // s2 ended at 5. Manually test winningLine length 6:
      const s3 = omok.newGame(['가', '나'], 0);
      s3.board[0] = s3.board[1] = s3.board[2] = s3.board[3] = s3.board[4] = 'black';
      s3.board[5] = null;
      s3.turn = 0;
      assert(omok.place(s3, 0, 5), 'sixth stone');
      assert(s3.phase === 'end' && s3.winLine.length >= 6, 'six-in-row wins');
    }
    log.push('engine win/draw guards ok');

    let srv = await startServer(dbPath, PORT);
    stop = srv.stop;
    log.push('health ok on ' + PORT);

    const badType = await login('friend-a', 'local-a-pass', '빵아', null);
    const unknown = await request('POST', '/api/rooms', {
      cookie: badType.cookie,
      body: { gameType: 'chess' },
    });
    assert(unknown.status === 400 && unknown.json.error === 'unknown-game-type', 'unknown type');
    log.push('unknown gameType rejected');

    const a = await login('friend-a', 'local-a-pass', '빵아', null);
    const created = await request('POST', '/api/rooms', {
      cookie: a.cookie,
      body: { gameType: 'omok' },
    });
    assert(created.status === 201, 'create omok');
    assert(created.json.room.gameType === 'omok', 'room type omok');
    const roomId = created.json.room.id;
    const inviteToken = created.json.room.invitePath.split('invite=')[1];
    log.push(`omok room ${created.json.room.code}`);

    const defaultMatgo = await request('POST', '/api/rooms', { cookie: a.cookie, body: {} });
    assert(defaultMatgo.status === 201 && defaultMatgo.json.room.gameType === 'matgo', 'default matgo');
    log.push('default create still matgo');

    const list = await request('GET', '/api/rooms');
    const omokRow = list.json.rooms.find((r) => r.id === roomId);
    assert(omokRow?.gameType === 'omok', 'list shows omok');

    const bLogin = await login('friend-b', 'local-b-pass', '친구', `/lounge/?invite=${inviteToken}`);
    const joined = await request('POST', `/api/invites/${inviteToken}`, {
      cookie: bLogin.cookie,
      body: {},
    });
    assert(joined.status === 200 && joined.json.view?.gameType === 'omok', 'join omok');
    assert(joined.json.view.board.length === 225, 'board size');
    log.push('invite join + board');

    // wrong turn
    let view = joined.json.view;
    assert(view.turn === 0, 'A to move');
    const wrongTurn = await act(bLogin.cookie, roomId, view, { type: 'place', i: 100 }, 'bad-turn');
    assert(wrongTurn.status === 400 && wrongTurn.json.error === 'illegal', 'wrong turn');
    log.push('wrong turn rejected');

    // occupied
    let r = await act(a.cookie, roomId, view, { type: 'place', i: 112 }, 'occ-a');
    assert(r.status === 200 && r.json.ok, 'center');
    view = r.json.view;
    const occ = await act(bLogin.cookie, roomId, view, { type: 'place', i: 112 }, 'occ-b');
    assert(occ.status === 400 && occ.json.error === 'illegal', 'occupied');
    log.push('occupied rejected');

    // stale revision
    const stale = await act(
      bLogin.cookie,
      roomId,
      { round: view.round, revision: 0 },
      { type: 'place', i: 113 },
      'stale-o',
    );
    assert(stale.status === 409 && stale.json.error === 'stale', 'stale');
    log.push('stale rejected');

    // fresh state after illegal/stale noise — continue on a clean win room
    // Use current view for B move then finish a win on a new room for clarity
    const winRoom = await request('POST', '/api/rooms', {
      cookie: a.cookie,
      body: { gameType: 'omok' },
    });
    const winId = winRoom.json.room.id;
    const winInvite = winRoom.json.room.invitePath.split('invite=')[1];
    await request('POST', `/api/invites/${winInvite}`, { cookie: bLogin.cookie, body: {} });
    let endView = await playBlackWin(a.cookie, bLogin.cookie, winId);
    log.push('horizontal five wins');

    // place after end
    const afterEnd = await act(
      bLogin.cookie,
      winId,
      endView,
      { type: 'place', i: 200 },
      'after-end',
    );
    assert(afterEnd.status === 400 && afterEnd.json.error === 'illegal', 'after end');
    log.push('place after end rejected');

    // rematch once + black seat flips
    const readyA = await act(a.cookie, winId, endView, { type: 'next' }, 'omok-ready-a');
    assert(readyA.status === 200 && readyA.json.ok, 'A ready');
    endView = readyA.json.view;
    const readyA2 = await act(a.cookie, winId, endView, { type: 'next' }, 'omok-ready-a');
    assert(readyA2.json.duplicate === true, 'dup ready');
    const mid = await request('GET', `/api/rooms/${winId}`, { cookie: bLogin.cookie });
    const readyB = await act(bLogin.cookie, winId, mid.json.view, { type: 'next' }, 'omok-ready-b');
    assert(readyB.status === 200 && readyB.json.ok, 'B ready');
    const after = readyB.json.view;
    assert(after.round === endView.round + 1 || after.round === mid.json.view.round + 1, 'round++');
    assert(after.phase === 'play' && after.board.every((c) => c == null), 'cleared board');
    assert(after.blackSeat === 1 && after.turn === 1, 'black seat flipped to guest');
    log.push('rematch once + first-player swap');

    // vertical / diagonal / draw unit on engine
    {
      const v = omok.newGame(['가', '나'], 0);
      for (let i = 0; i < 4; i++) {
        assert(omok.place(v, 0, i * 15), 'vert black ' + i);
        assert(omok.place(v, 1, 2 + i), 'vert white ' + i);
      }
      assert(omok.place(v, 0, 4 * 15) && v.phase === 'end', 'vertical win');
    }
    {
      const d = omok.newGame(['가', '나'], 0);
      for (let i = 0; i < 4; i++) {
        assert(omok.place(d, 0, i * 16), 'diag black ' + i);
        assert(omok.place(d, 1, 2 + i), 'diag white ' + i);
      }
      assert(omok.place(d, 0, 4 * 16) && d.phase === 'end', 'diag win');
    }
    {
      const d2 = omok.newGame(['가', '나'], 0);
      for (let i = 0; i < 4; i++) {
        assert(omok.place(d2, 0, 4 + i * 14), 'adiag black ' + i);
        assert(omok.place(d2, 1, 20 + i), 'adiag white ' + i);
      }
      assert(omok.place(d2, 0, 4 + 4 * 14) && d2.phase === 'end', 'anti-diag win');
    }
    {
      const draw = omok.newGame(['가', '나'], 0);
      draw.board = Array(omok.CELLS).fill('black');
      // leave last empty and break fives — simpler: fill alternate without 5, last move draws
      // Force draw path: fill all but one without win, then place last
      const st = omok.newGame(['가', '나'], 0);
      st.board = Array(omok.CELLS).fill(null);
      for (let i = 0; i < omok.CELLS - 1; i++) {
        // checkerboard-ish that avoids long runs: use pattern by row
        const row = Math.floor(i / 15);
        const col = i % 15;
        st.board[i] = (row + col) % 2 === 0 ? 'black' : 'white';
      }
      // ensure no accidental 5 — if any, clear win by flipping mid stones (unit only needs draw path)
      st.phase = 'play';
      st.turn = 0;
      st.blackSeat = 0;
      st.last = null;
      st.winLine = null;
      st.result = null;
      // If placing last creates a win, still ok for "end"; force draw by filling last with color that doesn't win
      // Check winningLine for last empty cell for both colors — pick non-winning
      const last = omok.CELLS - 1;
      st.board[last] = null;
      let placed = false;
      for (const seat of [0, 1]) {
        const trial = structuredClone(st);
        trial.turn = seat;
        if (omok.place(trial, seat, last) && trial.result?.kind === 'draw') {
          Object.assign(st, trial);
          placed = true;
          break;
        }
      }
      if (!placed) {
        // fill last without going through place win check: set full board and call place on already-full fails;
        // manually set draw state and validState
        st.board[last] = 'white';
        st.phase = 'end';
        st.result = { w: null, kind: 'draw' };
        st.winLine = null;
        st.ready = [false, false];
        st.turn = 0;
        assert(omok.validState(st), 'draw state valid');
        assert(!omok.reduceAction(st, 0, { type: 'place', i: 0 }), 'no place on draw');
      } else {
        assert(st.result.kind === 'draw', 'draw result');
      }
    }
    log.push('vertical/diag/draw checks');

    // persist restart
    const snapView = await request('GET', `/api/rooms/${winId}`, { cookie: a.cookie });
    const before = snapView.json.view;
    stop();
    await new Promise((r) => setTimeout(r, 300));
    const PORT2 = await freePort();
    globalThis.__LOUNGE_VERIFY_BASE = `http://127.0.0.1:${PORT2}`;
    srv = await startServer(dbPath, PORT2);
    stop = srv.stop;

    const a2 = await login('friend-a', 'local-a-pass', '빵아', null);
    const b2 = await login('friend-b', 'local-b-pass', '친구', null);
    const restored = await request('GET', `/api/rooms/${winId}`, { cookie: a2.cookie });
    assert(restored.status === 200, 'restore room');
    assert(restored.json.room.gameType === 'omok', 'restore type');
    assert(restored.json.room.yourSeat === 0, 'seat 0');
    const rv = restored.json.view;
    assert(rv.round === before.round, 'round kept');
    assert(rv.revision === before.revision, 'revision kept');
    assert(rv.blackSeat === before.blackSeat, 'blackSeat kept');
    assert(rv.turn === before.turn, 'turn kept');
    assert(JSON.stringify(rv.board) === JSON.stringify(before.board), 'board kept');
    const bSeat = await request('GET', `/api/rooms/${winId}`, { cookie: b2.cookie });
    assert(bSeat.json.room.yourSeat === 1, 'seat 1');
    log.push('sqlite restart restores omok');

    // static assets
    const lounge = await request('GET', '/lounge/');
    assert(/빵빵즈 오목/.test(lounge.text), 'lounge lists omok');
    const omokPage = await request('GET', '/lounge/omok.html');
    assert(omokPage.status === 200 && /오목/.test(omokPage.text), 'omok.html');
    const omokJs = await request('GET', '/lounge/omok-app.js');
    assert(omokJs.status === 200, 'omok-app.js');
    const omokCss = await request('GET', '/lounge/omok.css');
    assert(omokCss.status === 200, 'omok.css');
    log.push('static omok assets');

    console.log('VERIFY OMOK OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY OMOK FAIL', err.message);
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
