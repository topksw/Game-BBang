'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(process.argv[2] || '.');
const tempRoot = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(tempRoot, 'bbang-release-assets-'));
const fixture = path.join(temp, 'source');
const packagerPath = 'scripts/package-pilot.cjs';
const buildInfo = 'PILOT-BUILD.json';

function run(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

function successful(result, operation) {
  assert.equal(result.status, 0, operation + ': ' + result.stderr);
  return result.stdout.trim();
}

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

try {
  successful(run(process.execPath, [path.join(repo, packagerPath), '--out', fixture]), 'Seed fixture');
  const expected = files(fixture).filter((file) => file !== buildInfo);
  fs.mkdirSync(path.join(fixture, 'scripts'));
  fs.copyFileSync(path.join(repo, packagerPath), path.join(fixture, packagerPath));
  fs.unlinkSync(path.join(fixture, buildInfo));
  const git = (...args) => run('git', ['-C', fixture, '-c', 'core.autocrlf=false', ...args]);
  successful(git('init', '-q'), 'Init fixture');
  successful(git('add', '--', '.'), 'Stage fixture');
  successful(git('-c', 'user.name=Package QA', '-c', 'user.email=qa@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(temp, 'no-hooks'),
    'commit', '-qm', 'Seed package inputs'), 'Commit fixture');
  const sha = successful(git('rev-parse', 'HEAD'), 'Read fixture SHA');
  const release = (out) => run(process.execPath, [
    path.join(fixture, packagerPath), '--release', '--commit', sha, '--out', out,
  ]);

  const clean = path.join(temp, 'clean-release');
  successful(release(clean), 'Clean release');
  assert.deepEqual(files(clean).filter((file) => file !== buildInfo), expected);
  assert.equal(JSON.parse(fs.readFileSync(path.join(clean, buildInfo), 'utf8')).candidate, sha);
  console.log('PASS clean release: ' + expected.length + ' payload files and matching SHA');

  const missingInputs = ['lounge/assets/characters/keung.png', 'lounge/assets/characters'];
  const failedChecks = [];
  for (const [index, rel] of missingInputs.entries()) {
    const target = path.join(fixture, rel);
    assert.equal(fs.realpathSync(target), target, 'Fixture input moved outside the test tree');
    const moved = path.join(temp, 'removed-' + index);
    const out = path.join(temp, 'release-missing-' + index);
    fs.renameSync(target, moved);
    try {
      const result = release(out);
      const created = files(out);
      const rejected = result.status !== 0 && created.length === 0 &&
        (result.stderr + result.stdout).includes(rel);
      if (!rejected) failedChecks.push(rel);
      console.log(
        (rejected ? 'PASS' : 'FAIL') + ' missing ' + rel +
        ' (exit=' + result.status + ', files=' + created.length + ', build ID=' + created.includes(buildInfo) + ')',
      );
    } finally {
      fs.renameSync(moved, target);
    }
  }
  assert.deepEqual(failedChecks, [], 'Release must refuse missing committed assets before writing files');
} finally {
  assert.equal(path.dirname(fs.realpathSync(temp)), tempRoot, 'Temporary directory moved');
  fs.rmSync(temp, { recursive: true, force: true });
}
