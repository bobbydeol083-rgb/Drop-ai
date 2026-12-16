// Regenerate integrity.sha256 digests for a Drop AI plugin manifest.
// Usage: node scripts/regen-plugin-integrity.mjs <plugin-dir> [extra-rel-path...]
//  - Recomputes digests for every key already in the manifest's map.
//  - Adds any extra relative paths passed on the command line.
//  - Recomputes the plugin.json self-entry LAST, per the convention in
//    packages/plugin-host/src/integrity.js (blank own entry, JSON.stringify
//    the parsed manifest, sha256).
//  - Runs verifyIntegrity afterwards and exits non-zero unless ok.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyIntegrity } from '../packages/plugin-host/src/integrity.js';

const dir = path.resolve(process.argv[2]);
const extras = process.argv.slice(3);
const manifestPath = path.join(dir, 'plugin.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (!manifest.integrity || typeof manifest.integrity.sha256 !== 'object') {
  console.error('No integrity.sha256 map in manifest');
  process.exit(1);
}
const table = manifest.integrity.sha256;
for (const rel of Object.keys(table)) {
  if (rel === 'plugin.json') continue;
  const abs = path.join(dir, rel);
  if (!fs.existsSync(abs)) {
    console.error(`Listed file missing on disk, leaving stale entry: ${rel}`);
    continue;
  }
  table[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}
for (const rel of extras) {
  const abs = path.join(dir, rel);
  if (!fs.existsSync(abs)) {
    console.error(`Extra file missing on disk: ${rel}`);
    process.exit(1);
  }
  table[rel] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  console.log(`Added ${rel}`);
}
if ('plugin.json' in table) {
  const clone = JSON.parse(JSON.stringify(manifest));
  clone.integrity.sha256['plugin.json'] = '';
  table['plugin.json'] = crypto.createHash('sha256').update(JSON.stringify(clone)).digest('hex');
}
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
const check = verifyIntegrity(dir, JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
console.log('verify:', check.ok ? 'OK' : JSON.stringify(check.mismatches, null, 2));
if (!check.ok) process.exit(1);
