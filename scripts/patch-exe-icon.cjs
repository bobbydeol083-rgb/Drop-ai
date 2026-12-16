#!/usr/bin/env node
// Drop AI — embed a custom .ico into the built Windows exe.
// Copyright by Dork Industry.
//
// Replaces the exe's RT_GROUP_ICON resources with the icons from a .ico file
// using the pure-JS `resedit` package — no wine/rcedit needed, so this runs on
// the Linux build VM. Used as a post-build step in scripts/build-windows-exe.sh
// because electron-builder cannot run rcedit without wine.
//
// Usage: node scripts/patch-exe-icon.cjs <exe-in> <icon.ico> <exe-out>
// (exe-in and exe-out may be the same path for in-place patching.)
const ResEdit = require('resedit');
const fs = require('fs');

const [exeIn, icoPath, exeOut] = process.argv.slice(2);
if (!exeIn || !icoPath || !exeOut) {
  console.error('usage: patch-exe-icon.cjs <exe-in> <icon.ico> <exe-out>');
  process.exit(2);
}

const exe = ResEdit.NtExecutable.from(fs.readFileSync(exeIn));
const res = ResEdit.NtExecutableResource.from(exe);

const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
if (groups.length === 0) {
  console.error('FATAL: no RT_GROUP_ICON found in ' + exeIn);
  process.exit(1);
}

const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const icons = iconFile.icons.map((item) => item.data);
console.log(`patching ${groups.length} icon group(s) with ${icons.length} icons from ${icoPath}`);
for (const g of groups) {
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, icons);
}

res.outputResource(exe);
fs.writeFileSync(exeOut, Buffer.from(exe.generate()));
console.log('wrote ' + exeOut);
