'use strict';
/**
 * 내 방 목록: 맞고·오목 이어하기 링크가 320px 대기실에 모두 있고,
 * 각각 원래 판(play.html / omok.html)으로 복귀하는지 검사.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function ensurePlaywright(repo) {
  try {
    return require(require.resolve('playwright', { paths: [repo] }));
  } catch {
    const { execFileSync } = require('node:child_process');
    execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--no-save', '--ignore-scripts', '--package-lock=false', 'playwright@1.65.1'],
      { cwd: repo, stdio: 'ignore' },
    );
    return require(require.resolve('playwright', { paths: [repo] }));
  }
}

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServer(repo, dbPath, port, extraEnv = {}) {
  const server = spawn(process.execPath, [path.join(repo, 'server/local-lounge.cjs')], {
    env: {
      ...process.env,
      LOUNGE_PROFILE: 'local',
      LOUNGE_AUTH: 'test',
      LOUNGE_HOST: '127.0.0.1',
      LOUNGE_PORT: String(port),
      LOUNGE_DB: dbPath,
      LOUNGE_SECURE: '0',
      LOUNGE_OMOK_NEW_ROOMS: '1',
      LOUNGE_ALLOW_TEST_HOOKS: '0',
      LOUNGE_FAIL_PERSIST: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(([code]) => {
      throw new Error('Fixture server exited: ' + code);
    }),
  ]);
  return server;
}

async function stopServer(server) {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(server.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    server.kill();
  }
  await exited;
}

async function main() {
  const repo = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const { chromium } = ensurePlaywright(repo);
  const port = await freePort();
  const root = await fs.realpath(os.tmpdir());
  const temp = await fs.mkdtemp(path.join(root, 'bbang-multi-room-'));
  const base = 'http://127.0.0.1:' + port;
  const log = [];
  let server;
  let browser;

  try {
    server = await startServer(repo, path.join(temp, 'test.sqlite'), port);
    browser = await chromium.launch(
      process.env.BBANG_RESUME_CHROMIUM ? { executablePath: process.env.BBANG_RESUME_CHROMIUM } : {},
    );
    const host = await browser.newContext({ viewport: { width: 320, height: 800 } });
    const guest = await browser.newContext();
    const outsider = await browser.newContext();

    for (const [context, key] of [
      [host, 'a'],
      [guest, 'b'],
      [outsider, 'c'],
    ]) {
      const login = await context.request.post(base + '/api/auth/login', {
        data: {
          accountId: 'friend-' + key,
          password: 'local-' + key + '-pass',
          nickname: 'QA-' + key,
        },
      });
      assert.equal(login.status(), 200);
    }

    // empty my-rooms for host before creating
    {
      const page = await host.newPage();
      await page.goto(base + '/lounge/');
      await page.getByRole('button', { name: /QA-a/ }).waitFor();
      await page.getByRole('heading', { name: '내 방' }).waitFor();
      assert.match(await page.locator('#myRoomsEmpty').innerText(), /이어갈 방이 없어요/);
      await page.close();
      log.push('empty my-rooms');
    }

    const examples = [];
    for (const [type, route] of [
      ['matgo', 'play.html'],
      ['omok', 'omok.html'],
    ]) {
      const opened = await host.request.post(base + '/api/rooms', { data: { gameType: type } });
      assert.equal(opened.status(), 201);
      const { room } = await opened.json();
      const token = new URL(room.invitePath, base).searchParams.get('invite');
      const joined = await guest.request.post(base + '/api/invites/' + token, { data: {} });
      assert.equal(joined.status(), 200);
      examples.push({
        type,
        id: room.id,
        code: room.code,
        href: '/lounge/' + route + '?room=' + room.id,
        route,
      });
    }

    // second matgo room (same game twice)
    {
      const opened = await host.request.post(base + '/api/rooms', { data: { gameType: 'matgo' } });
      assert.equal(opened.status(), 201);
      const { room } = await opened.json();
      examples.push({
        type: 'matgo',
        id: room.id,
        code: room.code,
        href: '/lounge/play.html?room=' + room.id,
        route: 'play.html',
        waiting: true,
      });
      log.push('same-game second matgo');
    }

    const me = await (await host.request.get(base + '/api/auth/me')).json();
    assert.equal(me.rooms.length, 3);
    assert.deepEqual(
      me.rooms.map((room) => room.gameType).sort(),
      ['matgo', 'matgo', 'omok'],
    );

    const outsiderMe = await (await outsider.request.get(base + '/api/auth/me')).json();
    assert.equal(outsiderMe.rooms.length, 0, 'third account has no rooms');
    log.push('third party not listed');

    const page = await host.newPage();
    await page.goto(base + '/lounge/');
    await page.getByRole('button', { name: /QA-a/ }).waitFor();
    const links = await page.getByRole('link').evaluateAll((items) =>
      items.map((item) => new URL(item.href).pathname + new URL(item.href).search),
    );
    const missing = examples
      .filter(({ href }) => !links.includes(href))
      .map(({ type, id }) => type + ':' + id.slice(0, 8));
    console.log(
      'Authenticated API rooms: 2 matgo + omok. Missing lobby return links: ' +
        (missing.join(', ') || 'none'),
    );
    assert.deepEqual(missing, [], 'The lobby must offer a return link for every owned room');

    // human status labels present
    const statuses = await page.locator('.my-room-item').evaluateAll((items) =>
      items.map((item) => item.textContent),
    );
    assert(statuses.some((t) => /대국 중/.test(t)), 'playing label');
    assert(statuses.some((t) => /상대 기다리는 중/.test(t)), 'waiting label');
    log.push('status labels');

    for (const { href, route, type } of examples.filter((e) => !e.waiting)) {
      const resume = page
        .locator('a.my-room-resume')
        .filter({ hasText: /이어하기/ })
        .and(page.locator('a[href$="' + href.split('/').pop() + '"]'));
      await resume.click();
      await page.locator('#game').waitFor({ state: 'visible' });
      assert.equal(page.url(), base + href, type + ' must open ' + route);
      // board identity: matgo hand UI vs omok board
      if (type === 'omok') {
        assert.equal(await page.locator('#board').count(), 1);
        assert.match(await page.locator('h1').first().innerText(), /오목/);
      } else {
        assert.equal(await page.locator('#hand').count(), 1);
      }
      await page.goto(base + '/lounge/');
      await page.getByRole('button', { name: /QA-a/ }).waitFor();
    }
    log.push('matgo+omok resume correct boards');

    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    log.push('no horizontal scroll at 320');

    // logout hides my rooms
    await page.getByRole('button', { name: /QA-a/ }).click();
    await page.getByRole('button', { name: '로그인' }).waitFor();
    assert.equal(await page.locator('#myRoomsBoard').isVisible(), false);
    log.push('logout hides my-rooms');

    // omok gate closed still keeps existing omok resume after re-login
    await stopServer(server);
    server = await startServer(repo, path.join(temp, 'test.sqlite'), port, {
      LOUNGE_OMOK_NEW_ROOMS: '0',
    });
    const host2 = await browser.newContext({ viewport: { width: 320, height: 800 } });
    const login2 = await host2.request.post(base + '/api/auth/login', {
      data: { accountId: 'friend-a', password: 'local-a-pass', nickname: 'QA-a' },
    });
    assert.equal(login2.status(), 200);
    const blocked = await host2.request.post(base + '/api/rooms', { data: { gameType: 'omok' } });
    assert.equal(blocked.status(), 403);
    const page2 = await host2.newPage();
    await page2.goto(base + '/lounge/');
    await page2.getByRole('button', { name: /QA-a/ }).waitFor();
    const omokExample = examples.find((e) => e.type === 'omok');
    const omokLink = page2.locator('a.my-room-resume[href$="' + omokExample.href.split('/').pop() + '"]');
    await omokLink.waitFor();
    await omokLink.click();
    await page2.locator('#game').waitFor({ state: 'visible' });
    assert.equal(page2.url(), base + omokExample.href);
    log.push('omok gate closed keeps resume');

    console.log('PASS both saved boards can be resumed from the 320px lobby');
    for (const line of log) console.log(' -', line);
  } finally {
    if (browser) await browser.close();
    await stopServer(server);
    assert.equal(path.dirname(await fs.realpath(temp)), root);
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
