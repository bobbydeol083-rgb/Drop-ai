// Drop AI preset library — storage helpers.
// Copyright by Dork Industry.
//
// Local-disk storage behind a tiny abstraction so S3/R2 can replace it later
// without touching routes: only `publicUrl`, `absolutePath` and `removeFile`
// need to change.
import path from 'node:path';
import fs from 'node:fs';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { google } from 'googleapis';
import { config } from '../config.js';
import { getSetting } from '../models/Setting.js';

export function absolutePath(relPath) {
  const p = path.resolve(config.uploadDir, '.' + path.sep + relPath);
  if (!p.startsWith(path.resolve(config.uploadDir) + path.sep)) {
    throw new Error('invalid path');
  }
  return p;
}

export function publicUrl(relPath) {
  const base = config.publicBaseUrl || '';
  return `${base}/files/${encodeURI(relPath)}`;
}

export function removeFile(relPath) {
  try {
    fs.unlinkSync(absolutePath(relPath));
  } catch { /* already gone */ }
}

// ---------- multi-backend storage (Phase B) ----------
// Three backends, selectable per-asset from the admin panel:
//   'local' — server disk (uploads dir), served via /api/files
//   'drive' — Google Drive (OAuth refresh token in Settings)
//   's3'    — AWS S3 / S3-compatible (bucket + keys in Settings)
// Drive/S3 report "not configured" until the boss saves credentials in
// Settings → Storage.

export const STORAGE_BACKENDS = ['local', 'drive', 's3'];

const localBackend = {
  async put(buffer, key, _mime) {
    const dest = absolutePath(key);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, buffer);
    return { storageKey: key };
  },
  async get(storageKey) {
    const full = absolutePath(storageKey);
    const stat = await fs.promises.stat(full);
    return { stream: fs.createReadStream(full), size: stat.size };
  },
  async url(storageKey) {
    return publicUrl(storageKey);
  },
};

async function s3Config() {
  const [bucket, region, accessKeyId, secretAccessKey, endpoint] = await Promise.all([
    getSetting('s3Bucket', null).catch(() => null),
    getSetting('s3Region', null).catch(() => null),
    getSetting('s3AccessKeyId', null).catch(() => null),
    getSetting('s3SecretAccessKey', null).catch(() => null),
    getSetting('s3Endpoint', null).catch(() => null),
  ]);
  return {
    bucket: bucket || process.env.S3_BUCKET || '',
    region: region || process.env.S3_REGION || 'us-east-1',
    accessKeyId: accessKeyId || process.env.S3_ACCESS_KEY_ID || '',
    secretAccessKey: secretAccessKey || process.env.S3_SECRET_ACCESS_KEY || '',
    endpoint: endpoint || process.env.S3_ENDPOINT || '',
  };
}

function s3Client(cfg) {
  return new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint || undefined,
    forcePathStyle: !!cfg.endpoint,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
}

function s3NotConfigured() {
  const err = new Error('S3 is not configured — set the bucket and keys from the admin panel (Settings → Storage)');
  err.status = 503;
  return err;
}

const s3Backend = {
  async put(buffer, key, mime) {
    const cfg = await s3Config();
    if (!cfg.bucket || !cfg.accessKeyId) throw s3NotConfigured();
    await s3Client(cfg).send(new PutObjectCommand({
      Bucket: cfg.bucket, Key: key, Body: buffer, ContentType: mime || 'application/octet-stream',
    }));
    return { storageKey: key };
  },
  async get(storageKey) {
    const cfg = await s3Config();
    if (!cfg.bucket || !cfg.accessKeyId) throw s3NotConfigured();
    const out = await s3Client(cfg).send(new GetObjectCommand({ Bucket: cfg.bucket, Key: storageKey }));
    return { stream: out.Body, size: Number(out.ContentLength) || 0, mime: out.ContentType };
  },
  async url(storageKey) {
    const cfg = await s3Config();
    if (!cfg.bucket || !cfg.accessKeyId) throw s3NotConfigured();
    return getSignedUrl(s3Client(cfg), new GetObjectCommand({ Bucket: cfg.bucket, Key: storageKey }), { expiresIn: 3600 });
  },
};

async function driveAccounts() {
  // Multiple Drive accounts: Setting 'driveAccounts' is an array of
  // { name, clientId, clientSecret, refreshToken, folderId }.
  // Falls back to the single-account legacy settings for back-compat.
  const arr = await getSetting('driveAccounts', null).catch(() => null);
  if (Array.isArray(arr) && arr.length) return arr;
  const [clientId, clientSecret, refreshToken, folderId] = await Promise.all([
    getSetting('driveClientId', null).catch(() => null),
    getSetting('driveClientSecret', null).catch(() => null),
    getSetting('driveRefreshToken', null).catch(() => null),
    getSetting('driveFolderId', null).catch(() => null),
  ]);
  const cid = clientId || process.env.GOOGLE_DRIVE_CLIENT_ID || '';
  if (!cid) return [];
  return [{
    name: 'Drive 1',
    clientId: cid,
    clientSecret: clientSecret || process.env.GOOGLE_DRIVE_CLIENT_SECRET || '',
    refreshToken: refreshToken || process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '',
    folderId: folderId || process.env.GOOGLE_DRIVE_FOLDER_ID || '',
  }];
}

async function driveClient(accountIdx = 0) {
  const accounts = await driveAccounts();
  const acct = accounts[Number(accountIdx) || 0];
  if (!acct?.clientId || !acct?.clientSecret || !acct?.refreshToken) {
    const err = new Error('Google Drive is not configured — add an account from the admin panel (Settings → Storage)');
    err.status = 503;
    throw err;
  }
  const auth = new google.auth.OAuth2(acct.clientId, acct.clientSecret);
  auth.setCredentials({ refresh_token: acct.refreshToken });
  return { drive: google.drive({ version: 'v3', auth }), folderId: acct.folderId || '', accountName: acct.name || `Drive ${(Number(accountIdx) || 0) + 1}` };
}

/** Quota info for each account (for the admin panel + auto-pick). Never returns secrets. */
export async function driveAccountsStatus() {
  const accounts = await driveAccounts();
  return Promise.all(accounts.map(async (a, i) => {
    const info = {
      index: i, name: a.name || `Drive ${i + 1}`,
      configured: !!(a.clientId && a.refreshToken),
      clientId: a.clientId ? `${String(a.clientId).slice(0, 8)}…` : '',
      clientSecret: a.clientSecret ? '••••' : '',
      refreshToken: a.refreshToken ? '••••' : '',
      folderId: a.folderId || '',
      quotaBytes: null, usedBytes: null,
    };
    if (!info.configured) return info;
    try {
      const { drive } = await driveClient(i);
      const { data } = await drive.about.get({ fields: 'storageQuota' });
      info.quotaBytes = Number(data.storageQuota?.limit) || null;
      info.usedBytes = Number(data.storageQuota?.usage) || 0;
    } catch { /* token may be invalid — still list it */ }
    return info;
  }));
}

const driveBackend = {
  async put(buffer, key, mime, opts = {}) {
    const { drive, folderId } = await driveClient(opts.account);
    const { Readable } = await import('node:stream');
    const res = await drive.files.create({
      requestBody: { name: path.basename(key), parents: folderId ? [folderId] : undefined },
      media: { mimeType: mime || 'application/octet-stream', body: Readable.from(buffer) },
      fields: 'id',
    });
    return { storageKey: res.data.id, account: Number(opts.account) || 0 };
  },
  async get(storageKey, opts = {}) {
    const { drive } = await driveClient(opts.account);
    const meta = await drive.files.get({ fileId: storageKey, fields: 'size,mimeType' });
    const dl = await drive.files.get({ fileId: storageKey, alt: 'media' }, { responseType: 'stream' });
    return { stream: dl.data, size: Number(meta.data.size) || 0, mime: meta.data.mimeType };
  },
  async url(storageKey) {
    return `https://drive.google.com/uc?export=download&id=${storageKey}`;
  },
};

const backends = { local: localBackend, drive: driveBackend, s3: s3Backend };

export function getBackend(name) {
  const b = backends[name || 'local'];
  if (!b) throw new Error(`unknown storage backend: ${name}`);
  return b;
}

/** Which backends are configured (for the admin panel). Never returns secrets. */
export async function storageStatus() {
  const s3cfg = await s3Config().catch(() => ({}));
  const drives = await driveAccountsStatus().catch(() => []);
  return {
    local: { configured: true },
    s3: { configured: !!(s3cfg.bucket && s3cfg.accessKeyId), bucket: s3cfg.bucket || '' },
    drive: { configured: drives.some((d) => d.configured), accounts: drives },
  };
}

// ---------- helper: store a multer-uploaded temp file to a backend ----------
/**
 * Move a multer temp file to the selected storage backend.
 * Returns the file record { filename, relPath, size, mime, storage }.
 * On backend failure the temp file is cleaned up and the error propagates.
 */
/**
 * Inspect a .mogrt file (zip) and extract version compatibility info.
 * Returns { authorApp, aelibVersion, minPremiere } or null if not a valid mogrt.
 */
export async function inspectMogrt(filePath) {
  try {
    const { default: AdmZip } = await import('adm-zip');
    const zip = new AdmZip(filePath);
    const entry = zip.getEntry('definition.json');
    if (!entry) return null;
    const def = JSON.parse(zip.readAsText(entry));
    const aelib = def.aelibCompliantVersion || '';
    const authorApp = def.authorApp || '';
    // Map aelibCompliantVersion to minimum Premiere Pro version.
    // Format is YYYYMM (e.g. "201710" = Oct 2017).
    let minPremiere = 'Unknown';
    if (aelib) {
      const year = parseInt(aelib.slice(0, 4), 10);
      if (year >= 2024) minPremiere = 'Premiere Pro 2024+';
      else if (year >= 2023) minPremiere = 'Premiere Pro 2023+';
      else if (year >= 2022) minPremiere = 'Premiere Pro 2022+';
      else if (year >= 2020) minPremiere = 'Premiere Pro 2020+';
      else minPremiere = 'Premiere Pro 2018+';
    }
    // If authored in a newer After Effects, bump the requirement.
    // AE 2024 -> PR 2024, AE 2025 -> PR 2025.
    return {
      authorApp: authorApp === 'aefx' ? 'After Effects' : authorApp || 'Unknown',
      aelibVersion: aelib,
      minPremiere,
      capsuleName: def.capsuleName || '',
    };
  } catch {
    return null;
  }
}

export async function storeUploadedFile(multerFile, backendName = 'local', opts = {}) {
  const backend = getBackend(backendName);
  const filename = multerFile.originalname;
  const mime = multerFile.mimetype;
  const size = multerFile.size;
  // Inspect .mogrt files for version compatibility.
  let meta = {};
  if (filename.toLowerCase().endsWith('.mogrt')) {
    const info = await inspectMogrt(multerFile.path);
    if (info) meta.mogrt = info;
  }
  if (backendName === 'local') {
    return {
      filename,
      relPath: path.basename(multerFile.path),
      size, mime, meta,
      storage: { backend: 'local', storageKey: path.basename(multerFile.path) },
    };
  }
  // Remote backend: read the temp file, push it, delete the temp.
  const buffer = await fs.promises.readFile(multerFile.path);
  try {
    const key = `${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const result = await backend.put(buffer, key, mime, opts);
    await fs.promises.unlink(multerFile.path).catch(() => {});
    return {
      filename,
      relPath: '',
      size, mime, meta,
      storage: { backend: backendName, storageKey: result.storageKey, driveAccount: result.account ?? null },
    };
  } catch (err) {
    await fs.promises.unlink(multerFile.path).catch(() => {});
    throw err;
  }
}
