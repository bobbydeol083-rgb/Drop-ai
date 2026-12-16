// Drop AI — robust OTA update hosting (replaces fragile direct links).
// Copyright by Dork Industry.
//
// How it works:
// 1. Admin uploads a version's update package (.zip) via /api/admin/updates/upload
//    (or we copy it to the updates dir manually). SHA256 is computed on upload.
// 2. Desktop checks GET /api/ota/latest.yml — a manifest with version, sha256,
//    size, and download URL. All hosted on OUR backend, no Drive links.
// 3. Desktop downloads with progress, verifies SHA256, extracts to a staging
//    dir, then swaps atomically on restart.
//
// Storage: /opt/dropai/server/updates/<version>.zip
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

export const updatesDir = () =>
  process.env.UPDATES_DIR || path.join(process.cwd(), 'updates');

export function ensureUpdatesDir() {
  const d = updatesDir();
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Compute SHA256 of a file. */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** Find the update package for a version, if present. */
export function findUpdatePackage(version) {
  const safe = String(version).replace(/[^0-9a-zA-Z.\-]/g, '');
  if (!safe) return null;
  const p = path.join(updatesDir(), `${safe}.zip`);
  if (!fs.existsSync(p)) return null;
  const stat = fs.statSync(p);
  return { path: p, size: stat.size, version: safe };
}

/**
 * Find a delta patch from one version to another, if present.
 * Patch files are named `<to>-patch-from-<from>.zip` in the updates dir.
 */
export function findPatchPackage(fromVersion, toVersion) {
  const safeFrom = String(fromVersion).replace(/[^0-9a-zA-Z.\-]/g, '');
  const safeTo = String(toVersion).replace(/[^0-9a-zA-Z.\-]/g, '');
  if (!safeFrom || !safeTo) return null;
  const file = `${safeTo}-patch-from-${safeFrom}.zip`;
  const p = path.join(updatesDir(), file);
  if (!fs.existsSync(p)) return null;
  const stat = fs.statSync(p);
  return { path: p, size: stat.size, file, fromVersion: safeFrom, toVersion: safeTo };
}
