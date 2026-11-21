'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

async function freePort() {
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function main() {
  const repo = path.resolve(process.argv[2] || '.');
  const { chromium } = require(require.resolve('playwright', { paths: [repo] }));
  const tempRoot = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(tempRoot, 'bbang-packaged-practice-'));
  const packaged = path.join(dir, 'release');
  let server;
  let browser;
  try {
    execFileSync(process.execPath, [
      path.join(repo, 'scripts/package-pilot.cjs'), '--out', packaged,
    ]);
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    server = spawn(process.execPath, [path.join(packaged, 'server/local-lounge.cjs')], {
      cwd: packaged,
      env: {
        ...process.env,
        LOUNGE_PROFILE: 'local',
        LOUNGE_AUTH: 'test',
        LOUNGE_SECURE: '0',
        LOUNGE_HOST: '127.0.0.1',
        LOUNGE_PORT: String(port),
        LOUNGE_DB: path.join(dir, 'practice.sqlite'),
        LOUNGE_TLS_CERT: '',
        LOUNGE_TLS_KEY: '',
        LOUNGE_ALLOW_TEST_HOOKS: '0',
        LOUNGE_FAIL_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await Promise.race([
      once(server.stdout, 'data'),
      once(server, 'exit').then(([code]) => { throw new Error('Packaged server exited: ' + code); }),
    ]);
    browser = await chromium.launch({
      ...(process.env.LOUNGE_CHROMIUM ? { executablePath: process.env.LOUNGE_CHROMIUM } : {}),
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base + '/lounge/');
    const [network] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === '/network.js'),
      page.locator('#practice').click(),
    ]);
    assert.equal(network.status(), 200, 'Packaged practice requires /network.js (HTTP 200)');
    await page.locator('button[onclick="startBot()"]').click();
    await page.locator('#game').waitFor();
    const initial = await page.evaluate(() => ({ revision: view.revision, length: view.hand.length }));
    await page.locator('#hand button.card').first().click();
    if (await page.locator('#table button.card').count()) {
      await page.locator('#table button.card').first().click();
    }
    await page.waitForFunction(({ revision, length }) => (
      view.revision > revision && view.hand.length === length - 1
    ), initial);
    assert.deepEqual(errors, [], 'Packaged practice should run without browser errors');
    console.log('PASS packaged lobby → bot practice → first move');
  } finally {
    if (browser) await browser.close();
    if (server && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
    }
    assert.equal(path.dirname(await fs.realpath(dir)), tempRoot, 'Temporary directory moved');
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
