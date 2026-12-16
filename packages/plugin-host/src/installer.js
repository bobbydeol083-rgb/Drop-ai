// Drop AI — plugin install/uninstall for `.dropai-plugin` distributables.
// Copyright by Dork Industry.
//
// A distributable plugin file is a zip named `<id>-<version>.dropai-plugin`
// containing `plugin.json` at its root.
//
// Zip handling uses only node built-ins (Buffer parsing + node:zlib); no
// third-party zip dependency exists in this repo. Supported subset:
//   - compression methods: 0 (stored) and 8 (deflated)
//   - single-disk archives; no encryption; no zip64
//   - UTF-8 entry names (flag bit 11) with latin1 fallback
// Entries using anything else (zip64, multi-disk, encrypted, other
// compression methods) are rejected with a descriptive error.
// Zip-slip is blocked: absolute paths and `..` segments are refused.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { validateManifest } from './manifest.js';
import { verifyIntegrity } from './integrity.js';

const EOCD_SIG = 0x06050b50; // end of central directory
const CDH_SIG = 0x02014b50; // central directory file header
const LFH_SIG = 0x04034b50; // local file header

const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;

const FLAG_UTF8 = 0x800;
const FLAG_DATA_DESCRIPTOR = 0x08;

/** Plugin ids double as directory names; keep them filesystem-safe. */
const ID_RE = /^[a-z0-9-]{2,32}$/;

// ---------------------------------------------------------------------------
// CRC32 (ISO 3309), table-driven. Used to validate entry data while reading.
// ---------------------------------------------------------------------------

/** @type {Uint32Array|null} */
let crcTable = null;

/** @returns {Uint32Array} */
function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

/**
 * @param {Buffer} buf
 * @returns {number} Unsigned CRC32 of buf.
 */
function crc32(buf) {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Minimal zip reader
// ---------------------------------------------------------------------------

/**
 * @param {Buffer} buf Whole zip file.
 * @returns {number} Offset of the end-of-central-directory record.
 * @throws {Error} When the buffer is not a zip file.
 */
function findEocd(buf) {
  if (buf.length < 22) throw new Error('not a zip file (too small)');
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('not a zip file (missing PK magic)');
  const searchStart = Math.max(0, buf.length - (0xffff + 22));
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error('not a zip file (end-of-central-directory not found)');
}

/**
 * @param {string} name Decoded entry name.
 * @returns {boolean} True for directory entries (trailing slash).
 */
function isDirEntry(name) {
  return name.endsWith('/');
}

/**
 * Sanitize a zip entry name. Rejects absolute paths, drive-letter paths,
 * and `..` segments (zip-slip). Returns null for macOS metadata noise.
 *
 * @param {string} raw Decoded entry name.
 * @returns {{ name: string, dir: boolean } | null} null skips the entry.
 * @throws {Error} On unsafe paths.
 */
function sanitizeEntryName(raw) {
  const name = raw.replace(/\\/g, '/');
  if (name.length === 0) throw new Error('zip entry with empty name');
  if (name.startsWith('__MACOSX/')) return null; // macOS Finder metadata
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.startsWith('\\\\')) {
    throw new Error(`unsafe zip entry path: ${raw}`);
  }
  const segments = name.split('/');
  if (segments.includes('..')) throw new Error(`unsafe zip entry path: ${raw}`);
  if (segments.some((s) => s === '' && s !== segments[segments.length - 1])) {
    // Empty interior segments ("a//b") are suspicious; refuse.
    throw new Error(`unsafe zip entry path: ${raw}`);
  }
  const clean = segments.filter((s) => s.length > 0).join('/');
  if (clean.length === 0) throw new Error(`unsafe zip entry path: ${raw}`);
  return { name: clean, dir: isDirEntry(name) };
}

/**
 * Decode an entry name according to the UTF-8 flag.
 *
 * @param {Buffer} nameBuf
 * @param {number} flags General purpose bit flag.
 * @returns {string}
 */
function decodeName(nameBuf, flags) {
  return flags & FLAG_UTF8 ? nameBuf.toString('utf8') : nameBuf.toString('latin1');
}

/**
 * Read and decompress every file entry of a zip archive.
 *
 * @param {string} zipPath Path to the zip file.
 * @returns {{ name: string, data: Buffer }[]} File entries in archive order.
 * @throws {Error} On malformed zips or unsupported features.
 */
function readZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const eocd = findEocd(buf);
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const cdEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0) throw new Error('multi-disk zips are not supported');
  if (cdOffset + cdSize > buf.length) throw new Error('central directory extends past end of file');

  const entries = [];
  let off = cdOffset;
  for (let n = 0; n < cdEntries; n++) {
    if (buf.readUInt32LE(off) !== CDH_SIG) throw new Error(`bad central directory entry #${n}`);
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const nameBuf = buf.subarray(off + 46, off + 46 + nameLen);
    const rawName = decodeName(nameBuf, flags);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || lho === 0xffffffff) {
      throw new Error('zip64 archives are not supported');
    }
    if (flags & 0x01) throw new Error(`encrypted zip entry not supported: ${rawName}`);
    const sanitized = sanitizeEntryName(rawName);
    off += 46 + nameLen + extraLen + commentLen;
    if (sanitized === null || sanitized.dir) continue;

    // Local file header: data starts after the header + name + extra.
    if (buf.readUInt32LE(lho) !== LFH_SIG) throw new Error(`bad local header for entry: ${rawName}`);
    const lfhNameLen = buf.readUInt16LE(lho + 26);
    const lfhExtraLen = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`truncated data for entry: ${rawName}`);
    const rawData = buf.subarray(dataStart, dataEnd);

    let data;
    if (method === METHOD_STORED) {
      data = Buffer.from(rawData);
    } else if (method === METHOD_DEFLATED) {
      try {
        data = zlib.inflateRawSync(rawData);
      } catch (inflateErr) {
        throw new Error(`cannot decompress entry ${rawName}: ${inflateErr.message}`);
      }
    } else {
      throw new Error(`unsupported compression method ${method} for entry: ${rawName}`);
    }
    if (!(flags & FLAG_DATA_DESCRIPTOR) && data.length !== uncompSize) {
      throw new Error(`size mismatch for entry: ${rawName}`);
    }
    if (crc32(data) !== crc) throw new Error(`CRC mismatch for entry: ${rawName}`);
    entries.push({ name: sanitized.name, data });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Install / uninstall
// ---------------------------------------------------------------------------

/**
 * Install a `.dropai-plugin` distributable into the user plugin directory.
 *
 * Steps: verify the file is a zip, require `plugin.json` at the zip root,
 * validate the manifest, extract to a staging directory, verify integrity
 * against the manifest, then atomically rename staging to
 * `<userDir>/<manifest.id>`. The install is refused when a plugin with the
 * same id is already installed. Any failure cleans up the staging directory
 * and returns `{ ok: false, error }` — this function never throws for
 * expected failure modes.
 *
 * @param {string} zipPath Path to the `.dropai-plugin` file.
 * @param {string} userDir User plugin directory (`<dataDir>/plugins`).
 * @returns {{ ok: boolean, manifest?: object, error?: string }}
 */
export function installPluginFile(zipPath, userDir) {
  let stat;
  try {
    stat = fs.statSync(zipPath);
  } catch {
    return { ok: false, error: `plugin file not found: ${zipPath}` };
  }
  if (!stat.isFile()) return { ok: false, error: `not a file: ${zipPath}` };

  let entries;
  try {
    entries = readZipEntries(zipPath);
  } catch (zipErr) {
    return { ok: false, error: `invalid plugin file: ${zipErr.message}` };
  }

  const manifestEntry = entries.find((e) => e.name === 'plugin.json');
  if (!manifestEntry) {
    return { ok: false, error: 'invalid plugin file: plugin.json not found at zip root' };
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid plugin file: plugin.json is not valid JSON' };
  }
  const { ok: valid, errors } = validateManifest(manifest);
  if (!valid) {
    return { ok: false, error: `invalid manifest: ${errors.join('; ')}` };
  }

  const id = manifest.id;
  const target = path.join(userDir, id);
  if (fs.existsSync(target)) {
    return { ok: false, error: `plugin "${id}" is already installed` };
  }

  // Stage first, verify, then rename: the target appears atomically.
  fs.mkdirSync(userDir, { recursive: true });
  const staging = path.join(userDir, `.staging-${id}-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(staging, { recursive: true });
    for (const entry of entries) {
      const dest = path.normalize(path.join(staging, entry.name));
      const relToStaging = path.relative(staging, dest);
      if (relToStaging.startsWith('..') || path.isAbsolute(relToStaging)) {
        throw new Error(`unsafe entry path: ${entry.name}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.data);
    }

    const integrity = verifyIntegrity(staging, manifest);
    if (!integrity.ok) {
      const detail = integrity.mismatches
        .map((m) => `${m.path} (${m.reason})`)
        .join('; ');
      throw new Error(`integrity check failed: ${detail}`);
    }

    fs.renameSync(staging, target);
  } catch (installErr) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: installErr.message };
  }

  return { ok: true, manifest };
}

/**
 * Uninstall a user-installed plugin. Built-in plugins are always refused —
 * callers pass `{ isBuiltin: true }` for plugins discovered in the built-in
 * root (see `discoverPlugins`).
 *
 * @param {string} id Plugin id (also the directory name under userDir).
 * @param {string} userDir User plugin directory (`<dataDir>/plugins`).
 * @param {object} [opts]
 * @param {boolean} [opts.isBuiltin=false] Refuse when true.
 * @returns {{ ok: boolean, error?: string }}
 */
export function uninstallPlugin(id, userDir, { isBuiltin = false } = {}) {
  if (isBuiltin) {
    return { ok: false, error: `refusing to uninstall built-in plugin "${id}"` };
  }
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return { ok: false, error: `invalid plugin id: ${id}` };
  }
  const target = path.join(userDir, id);
  const relToUser = path.relative(userDir, target);
  if (relToUser.startsWith('..') || path.isAbsolute(relToUser)) {
    return { ok: false, error: `invalid plugin id: ${id}` };
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return { ok: false, error: `plugin "${id}" is not installed` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: `plugin "${id}" is not installed` };
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (rmErr) {
    return { ok: false, error: `failed to remove plugin "${id}": ${rmErr.message}` };
  }
  return { ok: true };
}
