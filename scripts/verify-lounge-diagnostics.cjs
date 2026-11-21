'use strict';
/**
 * 오류 진단: 끊김·복구 사건 기록, 재로그인·전송/저장 실패, 클립보드·민감정보.
 */
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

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
  const line = (setCookie || []).find((c) => c.startsWith('bbang_lounge_session='));
  assert(line, 'session cookie');
  return line.split(';')[0];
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

function startServer({ port, dbPath, failPersist = false, testHooks = false }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PROFILE: 'local',
      LOUNGE_AUTH: 'test',
      LOUNGE_SECURE: '0',
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_PORT: String(port),
      LOUNGE_DB: dbPath,
      LOUNGE_TLS_CERT: '',
      LOUNGE_TLS_KEY: '',
      LOUNGE_ALLOW_TEST_HOOKS: testHooks ? '1' : '0',
      LOUNGE_FAIL_PERSIST: failPersist ? '1' : '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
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
  return { child, stop };
}

async function waitHealth(base) {
  for (let i = 0; i < 80; i++) {
    try {
      const h = await request(base, 'GET', '/api/health');
      if (h.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('health timeout');
}

function assertSafeDiag(diag, text) {
  const bannedKeys = [
    'roomId',
    'hand',
    'deck',
    'cookie',
    'nickname',
    'username',
    'password',
    'invitePath',
    'inviteToken',
    'accountId',
    'token',
  ];
  for (const k of bannedKeys) {
    assert(!(k in diag), 'leaked key ' + k);
  }
  assert(!/"roomId"\s*:/.test(text), 'roomId in text');
  assert(!/"hand"\s*:/.test(text), 'hand in text');
  assert(!/bbang_lounge_session=/.test(text), 'cookie in text');
  assert(!/invite=[a-f0-9]{36}/.test(text), 'invite token in text');
  // full room id (32 hex) should not appear as a JSON string value
  assert(!/"[a-f0-9]{32}"/.test(text), 'full room id value in text');
}

async function openDiag(page) {
  await page.evaluate(async () => {
    if (typeof copyDiagnostics === 'function') await copyDiagnostics();
  });
  await page.waitForSelector('#diagnosticDialog[open]');
  return page.evaluate(() => ({
    status: document.getElementById('diagnosticStatus')?.textContent || '',
    hint: document.getElementById('diagnosticHint')?.textContent || '',
    text: document.getElementById('diagnosticText')?.value || '',
    selected: (() => {
      const ta = document.getElementById('diagnosticText');
      return (
        !!ta &&
        ta.selectionStart === 0 &&
        ta.selectionEnd === ta.value.length &&
        ta.value.length > 0
      );
    })(),
    diag: typeof diagnostics === 'function' ? diagnostics() : null,
  }));
}

async function main() {
  const log = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-diag-'));
  const dbPath = path.join(dir, 'lounge.sqlite');
  // Local tree without a release PILOT-BUILD → diagnostics must show dev-build
  const buildPath = path.join(ROOT, 'PILOT-BUILD.json');
  const hadBuild = fs.existsSync(buildPath);
  const prevBuild = hadBuild ? fs.readFileSync(buildPath) : null;
  try {
    if (hadBuild) fs.unlinkSync(buildPath);
  } catch {}

  let port = await freePort();
  let base = `http://127.0.0.1:${port}`;
  let srv = startServer({ port, dbPath });
  let browser;

  try {
    await waitHealth(base);
    const loginA = await request(base, 'POST', '/api/auth/login', {
      body: { accountId: 'friend-a', password: 'local-a-pass', nickname: '방장' },
    });
    const loginB = await request(base, 'POST', '/api/auth/login', {
      body: { accountId: 'friend-b', password: 'local-b-pass', nickname: '손님' },
    });
    const cookieA = cookieFrom(loginA.setCookie);
    const cookieB = cookieFrom(loginB.setCookie);
    const created = await request(base, 'POST', '/api/rooms', { cookie: cookieA, body: {} });
    assert(created.status === 201, 'create');
    const roomId = created.json.room.id;
    const invite = created.json.room.invitePath.split('invite=')[1];
    const joined = await request(base, 'POST', `/api/invites/${invite}`, {
      cookie: cookieB,
      body: {},
    });
    assert(joined.status === 200 && joined.json.view, 'join');
    const snapRound = joined.json.view.round;
    const snapRev = joined.json.view.revision;

    const { chromium } = ensurePlaywright();
    browser = await chromium.launch({ headless: true });
    const host = await browser.newContext({
      viewport: { width: 390, height: 844 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hp = await host.newPage();
    const gp = await guest.newPage();

    await hp.goto(base + '/lounge/', { waitUntil: 'networkidle' });
    await hp.locator('#profile').click();
    await hp.locator('#accountId').selectOption('friend-a');
    await hp.locator('#password').fill('local-a-pass');
    await hp.locator('#nickname').fill('방장');
    await hp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await hp.waitForFunction(() => !document.querySelector('#entry')?.open);
    await hp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await hp.waitForSelector('#game', { state: 'visible', timeout: 15000 });

    await gp.goto(base + '/lounge/', { waitUntil: 'networkidle' });
    await gp.locator('#profile').click();
    await gp.locator('#accountId').selectOption('friend-b');
    await gp.locator('#password').fill('local-b-pass');
    await gp.locator('#nickname').fill('손님');
    await gp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await gp.waitForFunction(() => !document.querySelector('#entry')?.open);
    await gp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await gp.waitForSelector('#game', { state: 'visible', timeout: 20000 });
    log.push('two browsers in room');

    // 1) 같은 화면에서 SSE만 끊기 → 끊김 진단 → 복구 후에도 순서 유지
    await hp.evaluate(() => window.loungeNet.dropConnectionForDiag());
    await hp.waitForFunction(() => window.loungeNet?.connected === false, null, { timeout: 5000 });
    let info = await openDiag(hp);
    assert(info.diag, 'diag object');
    assert(info.diag.connected === false, 'connected false while down');
    assert(info.diag.candidate === 'dev-build', 'local candidate is dev-build');
    assert(info.diag.round === snapRound, 'round kept');
    assert(info.diag.revision === snapRev, 'revision kept');
    const codes1 = (info.diag.recentConnectionEvents || []).map((e) => e.code);
    assert(codes1.includes('sse-disconnected'), 'disconnect recorded: ' + codes1.join(','));
    assert(info.diag.lastConnectionEvent?.at, 'disconnect has timestamp');
    assert(/버튼을 눌렀는지/.test(info.status + info.hint), 'button hint');
    assertSafeDiag(info.diag, info.text);
    await hp.locator('#diagnosticDialog >> text=닫기').click();
    log.push('disconnect diagnostics ok');

    await hp.evaluate(() => window.loungeNet.reconnectNow());
    await hp.waitForFunction(() => window.loungeNet?.connected === true, null, { timeout: 15000 });
    info = await openDiag(hp);
    const codes2 = (info.diag.recentConnectionEvents || []).map((e) => e.code);
    const iDisc = codes2.indexOf('sse-disconnected');
    const iRec = codes2.lastIndexOf('reconnected');
    assert(iDisc >= 0 && iRec > iDisc, 'disconnect then reconnect order: ' + codes2.join(','));
    assert(info.diag.connected === true, 'connected after recover');
    assertSafeDiag(info.diag, info.text);
    await hp.locator('#diagnosticDialog >> text=닫기').click();
    log.push('reconnect keeps disconnect+recover order');

    // 2) 서버 재시작 → 재로그인 기록 (세션 메모리 소멸)
    const oldPort = new URL(hp.url()).port;
    srv.stop();
    await new Promise((r) => setTimeout(r, 500));
    srv = startServer({ port: Number(oldPort), dbPath });
    await waitHealth(base);
    await hp.evaluate(() => {
      if (typeof reconnectNow === 'function') reconnectNow();
    });
    await hp.waitForURL(/\/lounge\/(\?|$)/, { timeout: 15000 });
    // After redirect, events should include auth-required (sessionStorage/localStorage)
    const stored = await hp.evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('bbang-lounge-diag-events') || 'null');
      } catch {
        return null;
      }
    });
    assert(stored?.events?.some((e) => e.code === 'auth-required'), 'auth-required recorded');
    log.push('auth-required after server restart');

    // re-login and return to room — seats/hands intact (entry may already be open)
    await hp.waitForSelector('#entryForm #accountId', { state: 'visible', timeout: 10000 });
    await hp.locator('#accountId').selectOption('friend-a');
    await hp.locator('#password').fill('local-a-pass');
    await hp.locator('#nickname').fill('방장');
    await hp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await hp.waitForURL(new RegExp(`play\\.html\\?room=${roomId}`), { timeout: 15000 }).catch(async () => {
      await hp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'domcontentloaded' });
    });
    await hp.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    const handCount = await hp.locator('#hand .card').count();
    assert(handCount > 0, 'hand restored after relogin');
    info = await openDiag(hp);
    const codes3 = (info.diag.recentConnectionEvents || []).map((e) => e.code);
    assert(codes3.includes('auth-required'), 'auth event survives room return');
    assertSafeDiag(info.diag, info.text);
    await hp.locator('#diagnosticDialog >> text=닫기').click();
    log.push('relogin restores board; auth event retained');

    // 3) act-failed / persist-failed via fetch stub + direct act()
    await hp.evaluate(async () => {
      const orig = window.fetch.bind(window);
      window.__diagFetch = orig;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/act') && init.method === 'POST') {
          return new Response(JSON.stringify({ error: 'persist-failed' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return orig(input, init);
      };
      const c = view?.hand?.[0];
      if (c == null) throw new Error('no hand for persist stub');
      await act({ type: 'play', c, f: null });
    });
    await hp.waitForFunction(
      () =>
        (window.loungeNet?.diagnostics()?.recentConnectionEvents || []).some(
          (e) => e.code === 'persist-failed',
        ),
      null,
      { timeout: 8000 },
    );
    info = await openDiag(hp);
    assert(
      info.diag.recentConnectionEvents.some((e) => e.code === 'persist-failed'),
      'persist-failed recorded',
    );
    await hp.locator('#diagnosticDialog >> text=닫기').click();
    await hp.evaluate(() => {
      if (window.__diagFetch) window.fetch = window.__diagFetch;
    });

    await hp.evaluate(async () => {
      const orig = window.fetch.bind(window);
      window.__diagFetch2 = orig;
      window.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.includes('/act') && init.method === 'POST') {
          return new Response(JSON.stringify({ error: 'act-failed' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return orig(input, init);
      };
      const c = view?.hand?.[0];
      if (c == null) throw new Error('no hand for act stub');
      await act({ type: 'play', c, f: null });
    });
    await hp.waitForFunction(
      () =>
        (window.loungeNet?.diagnostics()?.recentConnectionEvents || []).some(
          (e) => e.code === 'act-failed',
        ),
      null,
      { timeout: 8000 },
    );
    info = await openDiag(hp);
    assert(info.diag.recentConnectionEvents.some((e) => e.code === 'act-failed'), 'act-failed');
    await hp.locator('#diagnosticDialog >> text=닫기').click();
    await hp.evaluate(() => {
      if (window.__diagFetch2) window.fetch = window.__diagFetch2;
    });
    log.push('persist-failed and act-failed recorded');

    // 4) clipboard success already exercised; denial path
    const blocked = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    await blocked.grantPermissions([], { origin: base });
    const bp = await blocked.newPage();
    await bp.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('denied');
          },
          readText: async () => {
            throw new Error('denied');
          },
        },
      });
    });
    await bp.goto(base + '/lounge/', { waitUntil: 'networkidle' });
    if (!(await bp.evaluate(() => !!document.querySelector('#entry')?.open))) {
      await bp.evaluate(() => document.getElementById('entry')?.showModal?.());
    }
    await bp.waitForSelector('#entryForm #accountId', { state: 'visible', timeout: 10000 });
    await bp.locator('#accountId').selectOption('friend-a');
    await bp.locator('#password').fill('local-a-pass');
    await bp.locator('#nickname').fill('방장');
    await bp.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await bp.waitForFunction(() => !document.querySelector('#entry')?.open);
    await bp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await bp.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    info = await openDiag(bp);
    assert(/직접 복사/.test(info.status), 'clipboard deny message: ' + info.status);
    assert(info.selected, 'textarea selected for manual copy');
    assert(/버튼을 눌렀는지/.test(info.status + info.hint), 'hint on deny');
    assertSafeDiag(info.diag, info.text);
    await blocked.close();
    log.push('clipboard deny manual copy path ok');

    console.log('VERIFY DIAGNOSTICS OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY DIAGNOSTICS FAIL', err.message);
    console.error(err.stack);
    console.error(log.join('\n'));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.stop();
    try {
      if (hadBuild) fs.writeFileSync(buildPath, prevBuild);
      else fs.unlinkSync(buildPath);
    } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

main();
