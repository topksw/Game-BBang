'use strict';
/**
 * 방 생성 직후 #hostWait(초대 복사)가 실제로 보이는지 Chromium으로 확인.
 * HTML 응답만으로는 부모 #lobby 숨김을 못 잡는다.
 */
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const fs = require('node:fs');
const os = require('node:os');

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

function ensurePlaywright() {
  try {
    return require('playwright');
  } catch {
    console.log('installing playwright@1.65.1 (no save)…');
    const r = spawnSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-save', '--ignore-scripts', '--package-lock=false', 'playwright@1.65.1'],
      { cwd: ROOT, encoding: 'utf8', shell: true },
    );
    if (r.status !== 0) {
      console.error(r.stdout, r.stderr);
      throw new Error('playwright install failed');
    }
    const pw = require('playwright');
    const br = spawnSync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['playwright', 'install', 'chromium'],
      { cwd: ROOT, encoding: 'utf8', shell: true },
    );
    if (br.status !== 0) console.warn(br.stdout, br.stderr);
    return pw;
  }
}

function visibleBox(box) {
  return !!(box && box.width > 0 && box.height > 0);
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-wait-'));
  const dbPath = path.join(dbDir, 'lounge.sqlite');
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'local-lounge.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOUNGE_PORT: String(PORT),
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_DB: dbPath,
      LOUNGE_AUTH: 'test',
      LOUNGE_FAIL_PERSIST: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const stop = () => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else child.kill('SIGTERM');
    } catch {}
  };

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const h = await request(BASE, 'GET', '/api/health');
        if (h.status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
      if (i === 49) throw new Error('server start failed');
    }

    const { chromium } = ensurePlaywright();
    const browser = await chromium.launch({ headless: true });
    const host = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hostPage = await host.newPage();
    const guestPage = await guest.newPage();
    const errors = [];
    hostPage.on('pageerror', (e) => errors.push('host:' + e.message));
    guestPage.on('pageerror', (e) => errors.push('guest:' + e.message));

    await hostPage.goto(BASE + '/lounge/', { waitUntil: 'networkidle' });
    await hostPage.locator('#profile').click();
    await hostPage.locator('#accountId').selectOption('friend-a');
    await hostPage.locator('#password').fill('local-a-pass');
    await hostPage.locator('#nickname').fill('방장');
    await hostPage.locator('#entryForm button[type="submit"], #entryForm button:not([type])').first().click();
    await hostPage.waitForFunction(() => !document.querySelector('#entry')?.open);
    await hostPage.locator('#play').click();
    await hostPage.waitForURL(/play\.html\?room=/);

    await hostPage.waitForSelector('#hostWait', { state: 'visible', timeout: 10000 });
    const waitState = await hostPage.evaluate(() => {
      const lobby = document.getElementById('lobby');
      const game = document.getElementById('game');
      const wait = document.getElementById('hostWait');
      const copy = [...document.querySelectorAll('#hostWait button')].find((b) =>
        /초대 링크 복사/.test(b.textContent || ''),
      );
      const style = (el) => (el ? getComputedStyle(el).display : null);
      return {
        lobbyDisplay: style(lobby),
        gameDisplay: style(game),
        waitDisplay: style(wait),
        lobbyBox: lobby?.getBoundingClientRect().toJSON(),
        waitBox: wait?.getBoundingClientRect().toJSON(),
        copyBox: copy?.getBoundingClientRect().toJSON(),
        code: document.getElementById('hostCode')?.textContent || '',
      };
    });

    if (waitState.lobbyDisplay === 'none') throw new Error('lobby hidden while waiting');
    if (waitState.gameDisplay !== 'none') throw new Error('game shown before deal');
    if (waitState.waitDisplay === 'none') throw new Error('hostWait display none');
    if (!visibleBox(waitState.waitBox)) throw new Error('hostWait zero-size box');
    if (!visibleBox(waitState.copyBox)) throw new Error('copy button not visible');
    if (!/^[A-Z2-9]{6}$/.test(waitState.code)) throw new Error('room code missing');
    console.log('wait panel visible:', waitState.code);

    await hostPage.getByRole('button', { name: '초대 링크 복사' }).click();
    const inviteUrl = await hostPage.evaluate(async () => {
      try {
        return await navigator.clipboard.readText();
      } catch {
        const input = document.getElementById('inviteLink');
        return input && !input.hidden ? input.value : '';
      }
    });
    // clipboard may be blocked headless — fall back to room invite path from API
    let joinUrl = inviteUrl;
    if (!joinUrl || !joinUrl.includes('invite=')) {
      const cookies = await host.cookies();
      const session = cookies.find((c) => c.name === 'bbang_lounge_session');
      const me = await request(BASE, 'GET', '/api/auth/me', {
        cookie: session ? `bbang_lounge_session=${session.value}` : '',
      });
      const roomId = new URL(hostPage.url()).searchParams.get('room');
      const st = await request(BASE, 'GET', `/api/rooms/${roomId}`, {
        cookie: session ? `bbang_lounge_session=${session.value}` : '',
      });
      joinUrl = BASE + st.json.room.invitePath;
    }
    console.log('invite url ready');

    await guestPage.goto(joinUrl, { waitUntil: 'networkidle' });
    // invite may auto-open login; otherwise open it
    const entryOpen = await guestPage.evaluate(() => !!document.querySelector('#entry')?.open);
    if (!entryOpen) {
      const inviteBtn = guestPage.locator('#invitePlay');
      if (await inviteBtn.isVisible()) await inviteBtn.click();
      else await guestPage.locator('#profile').click();
    }
    await guestPage.locator('#accountId').selectOption('friend-b');
    await guestPage.locator('#password').fill('local-b-pass');
    await guestPage.locator('#nickname').fill('손님');
    await guestPage.locator('#entryForm').evaluate((f) => f.requestSubmit());
    await guestPage.waitForURL(/play\.html\?room=/, { timeout: 15000 });

    await hostPage.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    await guestPage.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    const after = await hostPage.evaluate(() => ({
      lobby: getComputedStyle(document.getElementById('lobby')).display,
      game: getComputedStyle(document.getElementById('game')).display,
      wait: getComputedStyle(document.getElementById('hostWait')).display,
      hand: document.querySelectorAll('#hand .card').length,
    }));
    if (after.lobby !== 'none' || after.game === 'none' || after.wait !== 'none') {
      throw new Error('did not switch to game after join: ' + JSON.stringify(after));
    }
    if (after.hand < 1) throw new Error('host hand empty after deal');
    console.log('both browsers on game board, host hand', after.hand);

    if (errors.length) throw new Error('page errors: ' + errors.join('; '));
    console.log('VERIFY WAIT UI OK');
    await browser.close();
    process.exitCode = 0;
  } catch (err) {
    console.error('VERIFY WAIT UI FAIL', err.message);
    process.exitCode = 1;
  } finally {
    stop();
    try {
      fs.rmSync(dbDir, { recursive: true, force: true });
    } catch {}
  }
}

main();
