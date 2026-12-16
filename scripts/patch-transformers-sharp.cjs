#!/usr/bin/env node
// Drop AI — make sharp optional in @xenova/transformers.
// Copyright by Dork Industry.
//
// @xenova/transformers imports sharp at the top of src/utils/image.js, but
// sharp is only ever CALLED for image models (RawImage.fromBlob). We only use
// text embeddings, so a missing/broken sharp native binary should not crash
// the whole transformers import. This patch wraps it in try/catch.
//
// Usage: node scripts/patch-transformers-sharp.cjs <path-to-image.js>
const fs = require('fs');

const [filePath] = process.argv.slice(2);
if (!filePath) {
  console.error('usage: patch-transformers-sharp.cjs <image.js path>');
  process.exit(2);
}

let content = fs.readFileSync(filePath, 'utf8');
const marker = 'Drop AI patch: sharp is optional';
if (content.includes(marker)) {
  console.log('already patched: ' + filePath);
  process.exit(0);
}

const oldImport = "// Will be empty (or not used) if running in browser or web-worker\nimport sharp from 'sharp';";
const newImport = `// Will be empty (or not used) if running in browser or web-worker
// ${marker} — only needed for image models, not text embeddings.
// The native binary may be missing in packaged builds; fail only when actually used.
import { createRequire } from 'node:module';
const _require = createRequire(import.meta.url);
let sharp;
try {
    sharp = _require('sharp');
} catch {
    sharp = (...args) => { throw new Error('sharp is not available in this build (image processing disabled)'); };
}`;

if (!content.includes(oldImport)) {
  console.error('FATAL: sharp import pattern not found in ' + filePath);
  process.exit(1);
}

content = content.replace(oldImport, newImport);
fs.writeFileSync(filePath, content);
console.log('patched: ' + filePath);
