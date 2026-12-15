// Builds the stealth receive engine the app's hidden web view runs:
// src/engine.js plus @ephmoney/stealth-receive (MIT), its noble crypto and viem's signer, into ONE script,
//   Casberi/Casberi/Resources/stealth-engine.js
// Every dependency is pinned exactly (package.json + package-lock.json); esbuild's output is a function of its
// input, so the same tree builds the same bytes.
//   npm ci && node build.mjs           build, print size and SHA-256
//   node build.mjs --check             rebuild in memory; fail if the committed file differs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../../Casberi/Casberi/Resources/stealth-engine.js');
const check = process.argv.includes('--check');

const result = await build({
  entryPoints: [join(here, 'src/engine.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'safari17',
  minify: true,
  legalComments: 'eof',
  conditions: ['browser'],
  mainFields: ['browser', 'module', 'main'],
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  logLevel: 'warning',
  write: false,
  metafile: true,
});

const bytes = result.outputFiles[0].contents;
const text = Buffer.from(bytes).toString('utf8');
// The web view has no Node: a leftover require or node: import is a wiring bug, not a runtime surprise.
if (/\brequire\(|from\s*["']node:|["']node:[a-z_/]+["']/.test(text)) {
  console.error('stealth-engine.js still references a Node module');
  process.exit(1);
}
const sha = createHash('sha256').update(bytes).digest('hex');
const mb = (n) => (n / 1048576).toFixed(2);

if (check) {
  const committedSha = createHash('sha256').update(readFileSync(out)).digest('hex');
  if (committedSha !== sha) {
    console.error(`stealth-engine.js differs from a fresh build:\n  committed ${committedSha}\n  rebuilt   ${sha}`);
    process.exit(1);
  }
  console.log(`stealth-engine.js reproduces: ${sha}`);
} else {
  writeFileSync(out, bytes);
  console.log(`stealth-engine.js  ${mb(bytes.length)} MB  (gzip ${mb(gzipSync(bytes).length)} MB)  sha256 ${sha}`);
  const inputs = Object.entries(result.metafile.outputs)[0][1].inputs;
  const byPackage = {};
  for (const [path, { bytesInOutput }] of Object.entries(inputs)) {
    const m = path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
    const key = m ? m[1] : 'src';
    byPackage[key] = (byPackage[key] ?? 0) + bytesInOutput;
  }
  for (const [name, size] of Object.entries(byPackage).sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${mb(size).padStart(6)} MB  ${name}`);
}
