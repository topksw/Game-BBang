'use strict';
/**
 * 시험판 배포 트리 생성. DB·키·node_modules 제외.
 *   node scripts/package-pilot.cjs --out <dir>
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'deploy-files.json'), 'utf8'));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = argv[++i];
  }
  return out;
}

function expand(pattern) {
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

const args = parseArgs(process.argv.slice(2));
if (!args.out) {
  console.error('usage: node scripts/package-pilot.cjs --out <dir>');
  process.exit(1);
}
const outRoot = path.resolve(args.out);
fs.mkdirSync(outRoot, { recursive: true });

const files = new Set();
for (const pat of manifest.include) {
  for (const f of expand(pat)) files.add(f);
}

let copied = 0;
for (const rel of [...files].sort()) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
  const dest = path.join(outRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  copied++;
}
fs.writeFileSync(
  path.join(outRoot, 'PILOT-BUILD.json'),
  JSON.stringify(
    {
      built: new Date().toISOString(),
      runtime: manifest.runtime,
      files: copied,
      note: 'Attach LOUNGE_DB volume and TLS outside this tree.',
    },
    null,
    2,
  ),
);
console.log('package-pilot ok files=' + copied + ' out=' + outRoot);
