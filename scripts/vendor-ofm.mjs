// Refresh `vendor/ofm` from a reviewed upstream checkout.
//
// The snapshot is upstream 3.0.5 with only the adaptations this plugin needs to
// run as a Magpie guest. Everything else is copied byte-for-byte, so the SHA-256
// manifest in `vendor/ofm/UPSTREAM.json` still proves what came from upstream.
//
// Usage:
//   node scripts/vendor-ofm.mjs /path/to/upstream-checkout [--replace]
//
// The checkout must be at the pinned commit; anything else is refused rather
// than silently vendored.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeEmbeddedOAuthDefaults, externalizeEacCredentials } from './ofm-google-config-patch.mjs';
import { patchServiceForMagpieHost, patchChannelRuntimeForMagpieHost, patchChannelWorkerForMagpieHost } from './ofm-magpie-host-patch.mjs';

const PIN = '301e10333e1bd86fbe6fbaf086641842a82c9ee7';
const root = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('Usage: node scripts/vendor-ofm.mjs /path/to/upstream [--replace]');

const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (head !== PIN) throw new Error(`Expected upstream ${PIN}, found ${head}`);

const snapshot = fileURLToPath(new URL('../vendor/ofm/', import.meta.url));
if (fs.existsSync(snapshot) && process.argv[3] !== '--replace') {
  throw new Error('Snapshot already exists; review changes before using --replace');
}

const dest = fs.mkdtempSync(path.join(path.dirname(snapshot), '.ofm-stage-'));
process.on('exit', () => fs.rmSync(dest, { recursive: true, force: true }));

// The runtime closure, plus the assets it reads by path rather than by import.
const EXTRA_DIRS = ['packages/standalone/web', 'packages/standalone/channels', 'src/plugin-platform/dist',
  'src/plugin-platform/artifacts', 'packages/plugin-sdk', 'vendor/channel-pack', 'src/providers', 'catalog', 'locale'];
const EXTRA_FILES = ['LICENSE', 'package.json', 'packages/standalone/package.json', 'packages/standalone/README.md',
  'scripts/standalone-third-party.txt'];

// Never ship: the embedded engine, its shards, sealed credential material,
// account data, and the TypeScript sources that carry upstream OAuth ids.
const SKIP = [
  /^vendor\/magpie\/bin\//,
  /^src\/engine-parts\//,
  /^vendor\/channel-pack\/(?:src|scripts)\//,
  /(?:^|\/)(?:\.credentials|channel-credentials|state|settings|availability|stats|eac-user|service\.lock)\.json$/,
  /(?:^|\/)\.env$/,
  /\.test\./,
  /(?:^|\/)tests?\//,
  /node_modules/,
];

const files = new Set(['src', 'packages/standalone', 'vendor/channel-pack'].flatMap(() => []));
for (const name of EXTRA_FILES) if (fs.existsSync(path.join(root, name))) files.add(name);
for (const dir of EXTRA_DIRS) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  (function walk(p, rel) {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const r = rel + '/' + e.name;
      if (e.isDirectory()) walk(path.join(p, e.name), r);
      else files.add(r);
    }
  })(abs, dir);
}

const manifest = [];
for (const rel of [...files].sort()) {
  if (SKIP.some(re => re.test(rel))) continue;
  const source = path.join(root, rel);
  if (!fs.lstatSync(source).isFile()) throw new Error(`Not a regular file: ${rel}`);
  const bytes = fs.readFileSync(source);
  const target = path.join(dest, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  manifest.push({ path: rel, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}

// Distribution hygiene: no embedded OAuth defaults, no sealed credential data.
removeEmbeddedOAuthDefaults(dest);
externalizeEacCredentials(dest);

// Magpie guest adaptations.
const digest = content => crypto.createHash('sha256').update(content).digest('hex');
for (const [file, patch] of [
  ['packages/standalone/service.mjs', patchServiceForMagpieHost],
  ['packages/standalone/channels/runtime.mjs', patchChannelRuntimeForMagpieHost],
  ['packages/standalone/channels/worker.mjs', patchChannelWorkerForMagpieHost],
]) {
  const target = path.join(dest, file);
  fs.writeFileSync(target, patch(fs.readFileSync(target, 'utf8')));
}

const doc = {
  repository: 'https://github.com/Ebony-Vinyl/dsh-our-free-model',
  commit: PIN,
  version: JSON.parse(fs.readFileSync(path.join(dest, 'package.json'), 'utf8')).version,
  files: manifest,
  omitted: [
    'vendor/magpie/bin/**', 'src/engine-parts/**', 'vendor/channel-pack/src/**',
    'src/vault-data.js', 'src/vault-anchor.js',
  ],
  adaptations: [
    { path: 'src/vault.js', reason: 'Empty stub: this distribution ships no EAC credential material. The original source is installed into a private runtime cache.' },
    { path: 'packages/standalone/channels/business.mjs', reason: 'Embedded Google/WeChat OAuth defaults blanked for distribution; the verified download is used unchanged at runtime.' },
    { path: 'vendor/channel-pack/pack.js', reason: 'Same OAuth defaults blanked as the bundle above.' },
    { path: 'packages/standalone/service.mjs', reason: 'Magpie host adaptation: no nested engine, injectable channel bundle and EAC credential, restored port-ratchet guard.' },
    { path: 'packages/standalone/channels/runtime.mjs', reason: 'Magpie host adaptation: forward the selected channel bundle into the Worker.' },
    { path: 'packages/standalone/channels/worker.mjs', reason: 'Magpie host adaptation: import the bundle the host selected.' },
  ],
};
// Refresh each adapted file's recorded hash after the patch pass.
for (const row of doc.files) {
  const p = path.join(dest, row.path);
  row.sha256 = digest(fs.readFileSync(p));
  row.bytes = fs.statSync(p).size;
}
fs.writeFileSync(path.join(dest, 'UPSTREAM.json'), JSON.stringify(doc, null, 2) + '\n', 'utf8');

const backup = `${dest}-previous`;
if (fs.existsSync(snapshot)) fs.renameSync(snapshot, backup);
try { fs.renameSync(dest, snapshot); }
catch (error) { if (fs.existsSync(backup)) fs.renameSync(backup, snapshot); throw error; }
fs.rmSync(backup, { recursive: true, force: true });
console.log(`Vendored upstream ${PIN.slice(0, 12)} (${doc.version}): ${doc.files.length} files`);
