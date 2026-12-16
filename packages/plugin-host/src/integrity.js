// Drop AI — v1 integrity verification for installed plugins.
// Copyright by Dork Industry.
//
// v1 is first-party tamper-evidence: the manifest's `integrity.sha256` map is
// compared against sha256 digests of the files on disk. This detects
// accidental corruption and casual tampering of the installed plugin tree,
// but it is NOT code signing — an attacker who can rewrite the installed
// files can also rewrite the manifest. Real code-signing (publisher keys,
// signature verification at install time) is a documented v2 item.
//
// Self-hash convention: a manifest cannot contain its own final hash, so the
// `plugin.json` entry of the integrity map — when present — is defined as
// sha256 over `JSON.stringify(JSON.parse(bytes))` with
// `integrity.sha256["plugin.json"]` replaced by `""`. Every other entry is
// sha256 over raw file bytes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Integrity-map key that uses the manifest self-hash convention. */
const SELF_HASH_KEY = 'plugin.json';

/**
 * @param {string} rel Relative path from the integrity map.
 * @returns {boolean} True when the path is safe to resolve under a base dir.
 */
function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (path.isAbsolute(rel)) return false;
  // Reject drive letters and UNC paths too (Windows installs).
  if (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith('\\\\')) return false;
  const segments = rel.split(/[\\/]/);
  // `..` would escape the plugin dir; empty segments are harmless
  // (path.join normalizes them away) so they are allowed.
  return !segments.includes('..');
}

/**
 * Hash the on-disk plugin.json per the self-hash convention: parse the file,
 * blank its own integrity entry, and hash the canonical JSON serialization.
 * Mirrors exactly what plugin package builders compute.
 *
 * @param {string} abs Absolute path of the installed plugin.json.
 * @returns {string} Hex sha256 digest.
 * @throws {Error} When the file cannot be read or is not valid JSON.
 */
function hashManifestSelfEntry(abs) {
  const text = fs.readFileSync(abs, 'utf8');
  const parsed = JSON.parse(text);
  const table = parsed && typeof parsed === 'object' ? parsed.integrity : undefined;
  const digests = table && typeof table === 'object' ? table.sha256 : undefined;
  if (digests && typeof digests === 'object' && !Array.isArray(digests) && SELF_HASH_KEY in digests) {
    digests[SELF_HASH_KEY] = '';
  }
  return crypto.createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
}

/**
 * Verify the integrity of an installed plugin directory against the
 * `integrity.sha256` map in its manifest.
 *
 * @param {string} dir Absolute path of the installed plugin directory.
 * @param {object} manifest The plugin's validated manifest object.
 * @returns {{ ok: boolean, mismatches: object[], unverified?: boolean }}
 *   - `ok` is true when every listed file exists and matches its digest.
 *   - `mismatches` lists `{ path, reason }` entries where reason is
 *     `'missing'`, `'hash-mismatch'`, `'unparseable'`, or `'unsafe-path'`;
 *     hash mismatches also carry `expected` and `actual` digests.
 *   - When the manifest carries no integrity block the result is
 *     `{ ok: true, mismatches: [], unverified: true }`.
 */
export function verifyIntegrity(dir, manifest) {
  const block = manifest && typeof manifest === 'object' ? manifest.integrity : undefined;
  const table = block && typeof block === 'object' ? block.sha256 : undefined;
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    return { ok: true, mismatches: [], unverified: true };
  }

  const mismatches = [];
  for (const [rel, expected] of Object.entries(table)) {
    if (!isSafeRelativePath(rel)) {
      mismatches.push({ path: rel, reason: 'unsafe-path' });
      continue;
    }
    const abs = path.normalize(path.join(dir, rel));
    // Belt-and-braces: the resolved path must stay inside dir.
    const relToDir = path.relative(dir, abs);
    if (relToDir.startsWith('..') || path.isAbsolute(relToDir)) {
      mismatches.push({ path: rel, reason: 'unsafe-path' });
      continue;
    }
    let actual;
    if (rel === SELF_HASH_KEY) {
      // Self-hash convention (see module header): blank the manifest's own
      // entry, then hash the canonical JSON serialization.
      try {
        actual = hashManifestSelfEntry(abs);
      } catch (selfErr) {
        mismatches.push({ path: rel, reason: selfErr.code === 'ENOENT' ? 'missing' : 'unparseable' });
        continue;
      }
    } else {
      let data;
      try {
        data = fs.readFileSync(abs);
      } catch {
        mismatches.push({ path: rel, reason: 'missing' });
        continue;
      }
      actual = crypto.createHash('sha256').update(data).digest('hex');
    }
    if (actual.toLowerCase() !== String(expected).toLowerCase()) {
      mismatches.push({ path: rel, reason: 'hash-mismatch', expected: String(expected), actual });
    }
  }

  return { ok: mismatches.length === 0, mismatches, unverified: false };
}
