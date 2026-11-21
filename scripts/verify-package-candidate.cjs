'use strict';
/**
 * 배포 후보 ID: 개발=dev-build, 배포=검증된 커밋 SHA.
 * 실제 배포 패키지에서 오류 진단 candidate 대조.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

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
          resolve({ status: res.statusCode, json, text, setCookie: res.headers['set-cookie'] || [] });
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
  assert.ok(line, 'session cookie');
  return line.split(';')[0];
}

function runNode(args, cwd, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
}

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv() }).trim();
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

function copyTree(srcRoot, destRoot, rels) {
  for (const rel of rels) {
    const src = path.join(srcRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(destRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.statSync(src).isDirectory()) {
      for (const name of fs.readdirSync(src)) {
        copyTree(srcRoot, destRoot, [path.join(rel, name).replace(/\\/g, '/')]);
      }
    } else {
      fs.copyFileSync(src, dest);
    }
  }
}

function listPackagedFiles(pkg) {
  const out = [];
  function walk(dir, base) {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const rel = path.posix.join(base, name);
      if (fs.statSync(p).isDirectory()) walk(p, rel);
      else out.push(rel);
    }
  }
  walk(pkg, '');
  return out;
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

function startPackagedServer(pkg, port, dbPath) {
  const child = spawn(process.execPath, [path.join(pkg, 'server', 'local-lounge.cjs')], {
    cwd: pkg,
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
      LOUNGE_ALLOW_TEST_HOOKS: '0',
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
  return { child, stop };
}

async function main() {
  const log = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bbang-cand-'));
  const iso = path.join(tmp, 'iso-repo');
  const noGit = path.join(tmp, 'nogit');
  const dirty = path.join(tmp, 'dirty-wt');
  const cleanWt = path.join(tmp, 'clean-wt');
  const outDev = path.join(tmp, 'out-dev');
  const outFailDirty = path.join(tmp, 'out-fail-dirty');
  const outFailNogit = path.join(tmp, 'out-fail-nogit');
  const outRel = path.join(tmp, 'out-release');

  // Seed isolated repo with current review files needed for packaging + lounge runtime
  const seed = [
    '.gitignore',
    'engine.js',
    'network.js',
    'artwork.js',
    'ui.js',
    'style.css',
    'icon.svg',
    'icon-192.png',
    'index.html',
    'peerjs.min.js',
    'PEERJS-LICENSE.txt',
    'server',
    'scripts/package-pilot.cjs',
    'lounge/index.html',
    'lounge/play.html',
    'lounge/omok.html',
    'lounge/omok.css',
    'lounge/omok-app.js',
    'lounge/register.html',
    'lounge/lounge.css',
    'lounge/lounge-app.js',
    'lounge/server-net.js',
    'lounge/RUN.md',
    'lounge/PILOT.md',
    'lounge/assets',
  ];
  fs.mkdirSync(iso, { recursive: true });
  copyTree(ROOT, iso, seed);
  git(iso, ['init']);
  git(iso, ['config', 'user.email', 'cand@example.com']);
  git(iso, ['config', 'user.name', 'cand']);
  git(iso, ['add', '-A']);
  git(iso, ['commit', '-m', 'isolated candidate seed']);
  const sha = git(iso, ['rev-parse', 'HEAD']);
  assert.match(sha, /^[a-f0-9]{40}$/);
  log.push('isolated commit ' + sha);

  // 1) 개발 빌드 → dev-build
  fs.mkdirSync(outDev, { recursive: true });
  let r = runNode([path.join(iso, 'scripts', 'package-pilot.cjs'), '--out', outDev], iso);
  assert.equal(r.status, 0, 'dev package: ' + r.stderr);
  const devMeta = JSON.parse(fs.readFileSync(path.join(outDev, 'PILOT-BUILD.json'), 'utf8'));
  assert.equal(devMeta.candidate, 'dev-build');
  assert.equal(devMeta.mode, 'dev');
  log.push('dev package candidate=dev-build');

  // 2) 격리 사본에서 배포 입력 수정 → release 실패, 메타 없음
  fs.cpSync(iso, dirty, { recursive: true });
  fs.appendFileSync(path.join(dirty, 'lounge', 'server-net.js'), '\n/* dirty */\n');
  fs.mkdirSync(outFailDirty, { recursive: true });
  r = runNode(
    [path.join(dirty, 'scripts', 'package-pilot.cjs'), '--release', '--commit', sha, '--out', outFailDirty],
    dirty,
  );
  assert.notEqual(r.status, 0, 'dirty release should fail');
  assert.match(r.stderr || r.stdout, /release refused|differs from commit|HEAD/);
  assert.equal(fs.existsSync(path.join(outFailDirty, 'PILOT-BUILD.json')), false, 'no meta on dirty fail');
  // out dir may exist empty — ok
  const dirtyFiles = listPackagedFiles(outFailDirty).filter((f) => f !== '');
  assert.equal(dirtyFiles.length, 0, 'no packaged files on dirty fail');
  log.push('dirty release refused without metadata');

  // HEAD mismatch: dirty wt still on same commit but file differs — already covered.
  // Also force HEAD != commit by packaging with wrong sha while clean
  fs.mkdirSync(path.join(tmp, 'out-wrong'), { recursive: true });
  r = runNode(
    [
      path.join(iso, 'scripts', 'package-pilot.cjs'),
      '--release',
      '--commit',
      '0123456789abcdef0123456789abcdef01234567',
      '--out',
      path.join(tmp, 'out-wrong'),
    ],
    iso,
  );
  assert.notEqual(r.status, 0, 'wrong commit refused');
  assert.equal(fs.existsSync(path.join(tmp, 'out-wrong', 'PILOT-BUILD.json')), false);
  log.push('wrong commit refused');

  // 3) Git 없는 사본
  fs.cpSync(iso, noGit, { recursive: true });
  fs.rmSync(path.join(noGit, '.git'), { recursive: true, force: true });
  fs.mkdirSync(outFailNogit, { recursive: true });
  r = runNode(
    [path.join(noGit, 'scripts', 'package-pilot.cjs'), '--release', '--commit', sha, '--out', outFailNogit],
    noGit,
  );
  assert.notEqual(r.status, 0, 'nogit release should fail');
  assert.match(r.stderr || r.stdout, /git source unavailable|release refused/);
  assert.equal(fs.existsSync(path.join(outFailNogit, 'PILOT-BUILD.json')), false);
  log.push('git-less release refused');

  // 4) 깨끗한 고정 커밋 작업 사본 → 전체 SHA 일치
  // use git worktree from iso
  git(iso, ['worktree', 'add', cleanWt, sha]);
  fs.mkdirSync(outRel, { recursive: true });
  r = runNode(
    [path.join(cleanWt, 'scripts', 'package-pilot.cjs'), '--release', '--commit', sha, '--out', outRel],
    cleanWt,
  );
  assert.equal(r.status, 0, 'clean release: ' + r.stderr + r.stdout);
  const relMeta = JSON.parse(fs.readFileSync(path.join(outRel, 'PILOT-BUILD.json'), 'utf8'));
  assert.equal(relMeta.candidate, sha, 'release candidate is full sha');
  assert.equal(relMeta.mode, 'release');
  assert.ok(fs.existsSync(path.join(outRel, 'network.js')), 'network.js shipped');
  assert.ok(fs.existsSync(path.join(outRel, 'lounge', 'server-net.js')), 'server-net shipped');
  log.push('clean release candidate=' + sha);

  // 5) 실제 배포 패키지에서 두 세션 진단 candidate 대조 (고정 주입 아님)
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dbPath = path.join(tmp, 'rel.sqlite');
  const srv = startPackagedServer(outRel, port, dbPath);
  let browser;
  try {
    await waitHealth(base);
    const buildHttp = await request(base, 'GET', '/PILOT-BUILD.json');
    assert.equal(buildHttp.status, 200, 'PILOT-BUILD served');
    assert.equal(buildHttp.json.candidate, sha);

    const a = await request(base, 'POST', '/api/auth/login', {
      body: { accountId: 'friend-a', password: 'local-a-pass', nickname: '방장' },
    });
    const b = await request(base, 'POST', '/api/auth/login', {
      body: { accountId: 'friend-b', password: 'local-b-pass', nickname: '손님' },
    });
    const ca = cookieFrom(a.setCookie);
    const cb = cookieFrom(b.setCookie);
    const room = await request(base, 'POST', '/api/rooms', { cookie: ca, body: {} });
    const roomId = room.json.room.id;
    const invite = room.json.room.invitePath.split('invite=')[1];
    await request(base, 'POST', `/api/invites/${invite}`, { cookie: cb, body: {} });

    const { chromium } = ensurePlaywright();
    browser = await chromium.launch({ headless: true });
    const host = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const hp = await host.newPage();
    const gp = await guest.newPage();

    async function login(page, account, pass, nick) {
      await page.goto(base + '/lounge/', { waitUntil: 'networkidle' });
      if (!(await page.evaluate(() => !!document.querySelector('#entry')?.open))) {
        await page.evaluate(() => document.getElementById('entry')?.showModal?.());
      }
      await page.locator('#accountId').selectOption(account);
      await page.locator('#password').fill(pass);
      await page.locator('#nickname').fill(nick);
      await page.locator('#entryForm').evaluate((f) => f.requestSubmit());
      await page.waitForFunction(() => !document.querySelector('#entry')?.open);
    }

    await login(hp, 'friend-a', 'local-a-pass', '방장');
    await login(gp, 'friend-b', 'local-b-pass', '손님');
    await hp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await gp.goto(base + `/lounge/play.html?room=${roomId}`, { waitUntil: 'networkidle' });
    await hp.waitForSelector('#game', { state: 'visible', timeout: 15000 });
    await gp.waitForSelector('#game', { state: 'visible', timeout: 15000 });

    const diag = await hp.evaluate(async () => {
      await copyDiagnostics();
      return {
        text: document.getElementById('diagnosticText')?.value || '',
        candidate: diagnostics().candidate,
      };
    });
    assert.equal(diag.candidate, sha, 'diagnostics candidate matches package');
    assert.equal(JSON.parse(diag.text).candidate, sha);
    assert.equal(diag.candidate, relMeta.candidate);
    assert.notEqual(diag.candidate, 'dev-build');
    assert.doesNotMatch(diag.text, /diag-verify-candidate/);
    log.push('packaged diagnostics candidate matches PILOT-BUILD');

    console.log('VERIFY PACKAGE CANDIDATE OK');
    for (const line of log) console.log(' -', line);
    process.exitCode = 0;
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.stop();
  }

  try {
    git(iso, ['worktree', 'remove', '--force', cleanWt]);
  } catch {}
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
}

main().catch((err) => {
  console.error('VERIFY PACKAGE CANDIDATE FAIL', err.message);
  console.error(err.stack);
  process.exitCode = 1;
});
