'use strict';
/**
 * 시험판 패키징.
 *   개발:  node scripts/package-pilot.cjs --out <dir>
 *   배포:  node scripts/package-pilot.cjs --release --commit <40-hex> --out <dir>
 *
 * 개발 산출물의 candidate 는 항상 "dev-build".
 * 배포는 Git 작업 사본이 --commit 과 일치하고, 예상 포함 목록을 커밋 트리에서
 * 만든 뒤 디스크와 양방향 비교한다. 누락·추가·수정이 있으면 산출물 작성 전에 실패.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FULL_SHA_RE = /^[a-f0-9]{40}$/;
const REQUIRED_INPUTS = Object.freeze(['scripts/package-pilot.cjs', 'server/deploy-files.json']);

function usage(msg) {
  if (msg) console.error(msg);
  console.error(`usage:
  node scripts/package-pilot.cjs --out <dir>
  node scripts/package-pilot.cjs --release --commit <40-hex-sha> --out <dir>`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { release: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out.out = argv[++i];
    else if (a === '--release') out.release = true;
    else if (a === '--commit') out.commit = argv[++i];
    else if (a === '--mode' && argv[i + 1] === 'release') {
      out.release = true;
      i++;
    } else if (a === '--mode' && argv[i + 1] === 'dev') {
      out.release = false;
      i++;
    } else usage('unknown arg: ' + a);
  }
  return out;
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

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanGitEnv(),
    ...opts,
  }).trim();
}

function expandFromDisk(pattern) {
  if (pattern.endsWith('/**')) {
    const base = pattern.slice(0, -3);
    const abs = path.join(ROOT, base);
    const files = [];
    function walk(dir, rel) {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const r = path.join(rel, name).replace(/\\/g, '/');
        if (fs.statSync(p).isDirectory()) walk(p, r);
        else files.push(r);
      }
    }
    walk(abs, base.replace(/\\/g, '/'));
    return files;
  }
  return [pattern.replace(/\\/g, '/')];
}

function pathExistsInCommit(commit, rel) {
  try {
    git(['cat-file', '-e', `${commit}:${rel}`]);
    return true;
  } catch {
    return false;
  }
}

/** Expand include patterns against the commit tree (not the working tree). */
function expandFromCommit(commit, pattern) {
  const norm = pattern.replace(/\\/g, '/');
  if (norm.endsWith('/**')) {
    const base = norm.slice(0, -3);
    let listed = '';
    try {
      listed = git(['ls-tree', '-r', '--name-only', commit, '--', base]);
    } catch {
      return [];
    }
    if (!listed) return [];
    return listed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((f) => f === base || f.startsWith(base + '/'));
  }
  return pathExistsInCommit(commit, norm) ? [norm] : [];
}

function loadManifest() {
  const manifestPath = path.join(ROOT, 'server', 'deploy-files.json');
  if (!fs.existsSync(manifestPath)) throw new Error('deploy-files.json missing');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function collectIncludeFromDisk(manifest) {
  const files = new Set();
  for (const pat of manifest.include) {
    for (const f of expandFromDisk(pat)) files.add(f);
  }
  return [...files].sort();
}

function collectIncludeFromCommit(commit, manifest) {
  const files = new Set();
  for (const pat of manifest.include) {
    for (const f of expandFromCommit(commit, pat)) files.add(f);
  }
  return [...files].sort();
}

function assertEmptyOut(outRoot) {
  if (!fs.existsSync(outRoot)) return;
  const entries = fs.readdirSync(outRoot);
  if (entries.length) {
    throw new Error('out dir not empty (refusing to mix with prior artifacts): ' + outRoot);
  }
}

function pathTrackedDiffers(commit, rel) {
  try {
    execFileSync('git', ['diff', '--quiet', commit, '--', rel], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanGitEnv(),
    });
    return false;
  } catch {
    return true;
  }
}

function isFileOnDisk(rel) {
  const abs = path.join(ROOT, rel);
  return fs.existsSync(abs) && fs.statSync(abs).isFile();
}

/**
 * Bidirectional compare: commit-expected include set ↔ disk include set.
 * Returns the verified commit include list to ship.
 */
function verifyReleaseInputs(commit, manifest) {
  let head;
  try {
    head = git(['rev-parse', 'HEAD']);
  } catch {
    throw new Error('git source unavailable (not a git work tree)');
  }
  if (!FULL_SHA_RE.test(commit)) {
    throw new Error('release --commit must be full 40-char lowercase hex SHA');
  }
  let resolved;
  try {
    resolved = git(['rev-parse', '--verify', commit]);
  } catch {
    throw new Error('commit is not available in this git repository');
  }
  if (resolved !== commit) {
    throw new Error('commit does not resolve to itself (use full SHA)');
  }
  if (head !== commit) {
    throw new Error(`HEAD ${head} != --commit ${commit} (use a worktree checked out at the commit)`);
  }

  const expectedPayload = collectIncludeFromCommit(commit, manifest);
  const diskPayload = collectIncludeFromDisk(manifest).filter(isFileOnDisk);

  const expected = new Set([...REQUIRED_INPUTS, ...expectedPayload]);
  const onDisk = new Set([
    ...REQUIRED_INPUTS.filter(isFileOnDisk),
    ...diskPayload,
  ]);

  const mismatches = [];
  for (const rel of [...expected].sort()) {
    if (!isFileOnDisk(rel)) {
      mismatches.push(`missing on disk: ${rel}`);
      continue;
    }
    if (!pathExistsInCommit(commit, rel)) {
      mismatches.push(`not in commit but required: ${rel}`);
      continue;
    }
    if (pathTrackedDiffers(commit, rel)) {
      mismatches.push(`modified vs commit: ${rel}`);
    }
  }
  for (const rel of [...onDisk].sort()) {
    if (!expected.has(rel)) {
      mismatches.push(`extra vs commit: ${rel}`);
    }
  }

  if (mismatches.length) {
    throw new Error('release input differs from commit:\n - ' + mismatches.join('\n - '));
  }
  return expectedPayload;
}

function writePackage(outRoot, includeRels, candidate, mode) {
  assertEmptyOut(outRoot);
  fs.mkdirSync(outRoot, { recursive: true });
  let copied = 0;
  for (const rel of includeRels) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
    const dest = path.join(outRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied++;
  }
  const meta = {
    built: new Date().toISOString(),
    candidate,
    mode,
    runtime: loadManifest().runtime,
    files: copied,
    note: 'Attach LOUNGE_DB volume and TLS outside this tree.',
  };
  fs.writeFileSync(path.join(outRoot, 'PILOT-BUILD.json'), JSON.stringify(meta, null, 2));
  return { copied, meta };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) usage('missing --out');
  const outRoot = path.resolve(args.out);
  const manifest = loadManifest();

  if (!args.release) {
    const includeRels = collectIncludeFromDisk(manifest).filter(isFileOnDisk);
    const { copied, meta } = writePackage(outRoot, includeRels, 'dev-build', 'dev');
    console.log('package-pilot ok mode=dev files=' + copied + ' candidate=' + meta.candidate + ' out=' + outRoot);
    return;
  }

  if (!args.commit) usage('release mode requires --commit <40-hex-sha>');
  const commit = String(args.commit).trim().toLowerCase();

  let releaseIncludes;
  try {
    releaseIncludes = verifyReleaseInputs(commit, manifest);
  } catch (err) {
    console.error('package-pilot release refused:', err.message);
    process.exit(1);
  }

  const { copied, meta } = writePackage(outRoot, releaseIncludes, commit, 'release');
  console.log(
    'package-pilot ok mode=release files=' + copied + ' candidate=' + meta.candidate + ' out=' + outRoot,
  );
}

main();
