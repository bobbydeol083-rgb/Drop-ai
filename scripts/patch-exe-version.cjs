#!/usr/bin/env node
// Drop AI — patch the Windows exe's version-info strings.
// Copyright by Dork Industry.
//
// Replaces FileDescription/ProductName/CompanyName/etc. in the exe's
// RT_VERSION resource using the pure-JS `resedit` package — no wine/rcedit
// needed, so this runs on the Linux build VM. Without this, the exe ships
// with Electron's default metadata ("Electron" by "GitHub, Inc."), which is
// what Windows shows in the taskbar tooltip and Task Manager.
//
// Usage: node scripts/patch-exe-version.cjs <exe-path>
// Patches in place. Reads the app version from ./package.json (the build
// stage's copy of the repo root package.json) — electron-builder stamps the
// ELECTRON version (e.g. 33.4.0) into FileVersion/ProductVersion on Linux
// builds, which is what Windows shows in the exe's Properties → Details.
const ResEdit = require('resedit');
const fs = require('fs');
const path = require('path');

const [exePath] = process.argv.slice(2);
if (!exePath) {
  console.error('usage: patch-exe-version.cjs <exe-path>');
  process.exit(2);
}

let appVersion = '0.0.0';
try {
  appVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version || appVersion;
} catch (e) {
  console.error('WARN: could not read package.json version, using ' + appVersion);
}
// resedit wants x.x.x.x; pad a 3-part semver with .0
const ver4 = appVersion.split('.').concat(['0', '0', '0', '0']).slice(0, 4).join('.');

const STRINGS = {
  FileDescription: 'Drop AI',
  ProductName: 'Drop AI',
  CompanyName: 'Dork Industry',
  LegalCopyright: 'Copyright by Dork Industry',
  OriginalFilename: 'Drop AI.exe',
  InternalName: 'Drop AI',
};

const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath));
const res = ResEdit.NtExecutableResource.from(exe);
const vers = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
if (vers.length === 0) {
  console.error('FATAL: no RT_VERSION found in ' + exePath);
  process.exit(1);
}

for (const v of vers) {
  for (const [key, value] of Object.entries(STRINGS)) {
    v.setStringValue({ lang: 1033, codepage: 1200 }, key, value, true);
  }
  // Stamp the APP version (not Electron's) into the binary + string fields.
  v.setFileVersion(ver4, 1033);
  v.setProductVersion(ver4, 1033);
  // Write back through the VersionInfo object — NtExecutableResource.outputResource
  // alone does not persist VersionInfo mutations.
  v.outputToResourceEntries(res.entries);
}

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log('patched version info in ' + exePath + ' (version ' + ver4 + ')');
