// Drop AI — build a delta patch between two versions.
// Copyright by Dork Industry.
//
// Usage: node scripts/build-patch.cjs <old-win-unpacked-dir> <new-win-unpacked-dir> <from-version> <to-version> <out-patch-zip>
//
// Compares the two trees by SHA256, collects changed/added files and deleted
// paths, and writes a patch zip:
//   patch-manifest.json — {version, fromVersion, files:[{path,sha256,size}], deleted:[paths]}
//   files/<relative-path> — the changed/added files
//
// The desktop's applyPatch() overlays these onto a copy of the old install.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

function walk(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, rel));
    else if (e.isFile()) out.push({ rel, full, size: fs.statSync(full).size });
    // skip symlinks — the packaged tree has none after the build's surgery
  }
  return out;
}

async function main() {
  const [oldDir, newDir, fromVersion, toVersion, outZip] = process.argv.slice(2);
  if (!oldDir || !newDir || !fromVersion || !toVersion || !outZip) {
    console.error('usage: build-patch.cjs <old-dir> <new-dir> <from-version> <to-version> <out-zip>');
    process.exit(1);
  }

  console.log(`diffing ${fromVersion} -> ${toVersion} …`);
  const oldFiles = new Map(walk(oldDir).map((f) => [f.rel, f]));
  const newFiles = walk(newDir);

  const changed = [];
  const deleted = [];
  let unchangedBytes = 0;

  for (const nf of newFiles) {
    const of = oldFiles.get(nf.rel);
    if (!of) {
      changed.push(nf); // added
      continue;
    }
    oldFiles.delete(nf.rel);
    if (of.size !== nf.size) {
      changed.push(nf);
      continue;
    }
    // Same size — compare hashes (fast path for the common case).
    const oh = sha256File(of.full);
    const nh = sha256File(nf.full);
    if (oh === nh) unchangedBytes += nf.size;
    else changed.push(nf);
  }
  // Anything left in oldFiles was deleted.
  for (const rel of oldFiles.keys()) deleted.push(rel);

  console.log(`changed/added: ${changed.length}, deleted: ${deleted.length}, unchanged: ${(unchangedBytes / 1e6).toFixed(0)}MB`);

  // Stage the patch contents (use output dir's filesystem — /tmp is too small).
  const tmpBase = path.join(path.dirname(outZip), '.patch-tmp');
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(tmpBase, 'dropai-patch-'));
  const filesDir = path.join(tmp, 'files');
  const manifest = {
    version: toVersion,
    fromVersion,
    createdAt: new Date().toISOString(),
    files: [],
    deleted,
  };
  for (const f of changed) {
    const dest = path.join(filesDir, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.full, dest);
    manifest.files.push({ path: f.rel, sha256: sha256File(f.full), size: f.size });
  }
  fs.writeFileSync(path.join(tmp, 'patch-manifest.json'), JSON.stringify(manifest, null, 2));

  // Zip it.
  fs.mkdirSync(path.dirname(outZip), { recursive: true });
  try { fs.unlinkSync(outZip); } catch {}
  execFileSync('zip', ['-qr', outZip, 'patch-manifest.json', 'files'], { cwd: tmp });
  const patchSize = fs.statSync(outZip).size;
  const patchSha = sha256File(outZip);
  console.log(`patch written: ${outZip} (${(patchSize / 1e6).toFixed(1)}MB, sha256 ${patchSha.slice(0, 16)}…)`);

  // Cleanup.
  fs.rmSync(tmp, { recursive: true, force: true });

  // Print machine-readable summary for the build script.
  console.log(`PATCH_SIZE=${patchSize}`);
  console.log(`PATCH_SHA256=${patchSha}`);
}

main().catch((e) => { console.error('patch build failed:', e.message); process.exit(1); });
