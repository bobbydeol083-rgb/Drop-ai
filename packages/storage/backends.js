// Drop AI — storage backends: local disk + Google Drive.
// Copyright by Dork Industry.
//
// Backend interface (uniform across backends):
//
//   backend.name: string                        // 'local' | 'gdrive'
//   backend.isAvailable(): boolean              // credentials/config present?
//   backend.metadata(ref): Promise<{           // describe the remote/local file
//     name, size, mimeType, checksum, fileId? }>
//   backend.download(ref, {                    // fetch bytes to destPath
//     destPath, onProgress?, signal? }):
//     Promise<{ path, bytes, checksum }>
//
// `ref` for local is `{ path }`; for Drive it is `{ fileId }`.
// `onProgress` receives `{ downloadedBytes, totalBytes, percent }`
// (totalBytes/percent are null when the size is unknown).
//
// The Google Drive backend talks to the Drive v3 REST API with a plain
// OAuth 2.0 bearer token (minted from a refresh token). No googleapis
// dependency — the HTTP layer is injected (`httpRequest`) so tests can
// mock the entire Drive API without network access.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

export const DRIVE_API_BASE = 'https://www.googleapis.com';
export const DRIVE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
// Least-privilege scope for this backend: read-only access to Drive files.
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

const MAX_REDIRECTS = 3;
const TOKEN_SKEW_MS = 60 * 1000;

/** Drive/file error with a machine-readable code; never carries tokens. */
export class DriveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DriveError';
    this.code = code;
  }
}

/**
 * Default HTTP adapter over node:https.
 * @param {{ method?: string, url: string, headers?: object, body?: string|Buffer|object|null, signal?: AbortSignal }} opts
 * @returns {Promise<{ statusCode: number, headers: object, body: import('node:stream').Readable|null }>}
 */
export function nodeHttpRequest({ method = 'GET', url, headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    let payload = body;
    const outHeaders = { ...headers };
    if (payload !== null && payload !== undefined && typeof payload !== 'string' && !Buffer.isBuffer(payload) && typeof payload.pipe !== 'function') {
      payload = JSON.stringify(payload);
      outHeaders['content-type'] = outHeaders['content-type'] || 'application/json';
    }
    const lib = String(url).startsWith('https:') ? https : http;
    const req = lib.request(url, { method, headers: outHeaders, signal }, (res) => {
      const norm = {};
      for (const [k, v] of Object.entries(res.headers)) {
        norm[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
      }
      resolve({ statusCode: res.statusCode ?? 0, headers: norm, body: res });
    });
    req.on('error', reject);
    if (signal) {
      signal.addEventListener('abort', () => req.destroy(new Error('request aborted')), { once: true });
    }
    if (payload === null || payload === undefined) {
      req.end();
    } else if (typeof payload.pipe === 'function') {
      payload.pipe(req);
    } else {
      req.end(payload);
    }
  });
}

/** Drain a response body stream to a string. */
export async function readBodyText(body) {
  if (!body) return '';
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Drain a response body stream and parse it as JSON. */
export async function readBodyJson(body) {
  const text = await readBodyText(body);
  try {
    return JSON.parse(text);
  } catch {
    throw new DriveError('drive_protocol', `Drive API returned non-JSON response: ${text.slice(0, 200)}`);
  }
}

/** Google Workspace native types cannot be downloaded as bytes — they must be exported first. */
function isWorkspaceNativeMime(mimeType) {
  return typeof mimeType === 'string' && mimeType.startsWith('application/vnd.google-apps.');
}

/**
 * Local-disk backend. The default: validates the file exists and reports
 * progress once (already local — no copy). Behavior for existing assets is
 * unchanged.
 */
export class LocalBackend {
  constructor() {
    this.name = 'local';
  }

  isAvailable() {
    return true;
  }

  async metadata(ref) {
    const p = ref && ref.path;
    if (typeof p !== 'string' || p.length === 0) {
      throw new DriveError('local_missing_path', 'local asset has no path');
    }
    let st;
    try {
      st = await fs.promises.stat(p);
    } catch (err) {
      throw new DriveError('local_not_found', `local asset file not found: ${p}`);
    }
    if (!st.isFile()) {
      throw new DriveError('local_not_found', `local asset path is not a file: ${p}`);
    }
    return { name: path.basename(p), size: st.size, mimeType: null, checksum: null, path: p };
  }

  async download(ref, { destPath, onProgress, signal } = {}) {
    if (signal && signal.aborted) throw new DriveError('aborted', 'download aborted');
    const meta = await this.metadata(ref);
    // Already local: nothing to fetch. destPath is accepted for interface
    // uniformity but the original file is returned (no copy).
    void destPath;
    if (typeof onProgress === 'function') {
      onProgress({ downloadedBytes: meta.size, totalBytes: meta.size, percent: 100 });
    }
    return { path: meta.path, bytes: meta.size, checksum: null };
  }
}

/**
 * Google Drive backend (OAuth 2.0, refresh-token flow).
 *
 * Config: `{ clientId, clientSecret, refreshToken, httpRequest? }`.
 * Access tokens are minted on demand from the refresh token and cached
 * until shortly before expiry. A 401 triggers exactly one forced refresh
 * + retry; anything else surfaces as a DriveError with a clear message.
 */
export class GoogleDriveBackend {
  constructor({ clientId, clientSecret, refreshToken, httpRequest = nodeHttpRequest } = {}) {
    this.name = 'gdrive';
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    this.refreshToken = refreshToken || '';
    this.http = httpRequest;
    this._accessToken = null;
    this._accessTokenExpiresAt = 0;
  }

  /** True when OAuth credentials are configured (no network call). */
  isAvailable() {
    return Boolean(this.clientId && this.clientSecret && this.refreshToken);
  }

  /** Mint (or reuse a cached) OAuth access token. Never logs the token. */
  async getAccessToken({ forceRefresh = false } = {}) {
    if (!this.isAvailable()) {
      throw new DriveError(
        'drive_not_configured',
        'Google Drive storage is not configured — set DROP_AI_GDRIVE_CLIENT_ID / ' +
          'DROP_AI_GDRIVE_CLIENT_SECRET / DROP_AI_GDRIVE_REFRESH_TOKEN or run ' +
          'scripts/gdrive-auth.js. See docs/STORAGE.md.'
      );
    }
    if (!forceRefresh && this._accessToken && Date.now() < this._accessTokenExpiresAt - TOKEN_SKEW_MS) {
      return this._accessToken;
    }
    const params = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token',
    });
    let res;
    try {
      res = await this.http({
        method: 'POST',
        url: DRIVE_TOKEN_URL,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
    } catch (err) {
      throw new DriveError('drive_network', `token refresh failed (network): ${err.message}`);
    }
    if (res.statusCode !== 200) {
      const detail = (await readBodyText(res.body)).slice(0, 300);
      this._accessToken = null;
      this._accessTokenExpiresAt = 0;
      throw new DriveError(
        'drive_auth',
        `token refresh failed (HTTP ${res.statusCode}): ${detail || 'no detail'} — ` +
          'the refresh token may be revoked or expired; re-run scripts/gdrive-auth.js'
      );
    }
    const data = await readBodyJson(res.body);
    if (!data || typeof data.access_token !== 'string' || data.access_token.length === 0) {
      throw new DriveError('drive_auth', 'token refresh returned no access_token');
    }
    this._accessToken = data.access_token;
    const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
    this._accessTokenExpiresAt = Date.now() + expiresIn * 1000;
    return this._accessToken;
  }

  /** Authorized GET with redirect-following and one 401 → refresh → retry. */
  async _authorizedGet(url, { signal, _retriedAuth = false, _redirects = 0 } = {}) {
    const token = await this.getAccessToken();
    let res;
    try {
      res = await this.http({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
    } catch (err) {
      throw new DriveError('drive_network', `Drive request failed (network): ${err.message}`);
    }
    const { statusCode, headers } = res;
    if (statusCode === 401 && !_retriedAuth) {
      await this.getAccessToken({ forceRefresh: true });
      return this._authorizedGet(url, { signal, _retriedAuth: true, _redirects });
    }
    if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
      if (_redirects >= MAX_REDIRECTS) {
        throw new DriveError('drive_protocol', 'too many redirects downloading from Drive');
      }
      const next = new URL(headers.location, url).toString();
      return this._authorizedGet(next, { signal, _retriedAuth, _redirects: _redirects + 1 });
    }
    return res;
  }

  /** Read Drive metadata for a file id: name, size, mimeType, md5 checksum. */
  async metadata(ref) {
    const fileId = ref && ref.fileId;
    if (typeof fileId !== 'string' || fileId.length === 0) {
      throw new DriveError('drive_bad_ref', 'Drive asset reference is missing fileId');
    }
    const url =
      `${DRIVE_API_BASE}/drive/v3/files/${encodeURIComponent(fileId)}` +
      '?fields=id,name,mimeType,size,md5Checksum,trashed,modifiedTime&supportsAllDrives=true';
    const res = await this._authorizedGet(url);
    if (res.statusCode === 404) {
      throw new DriveError(
        'drive_not_found',
        `Drive file not found (id ${fileId}) — it may have been deleted or is not shared with this account`
      );
    }
    if (res.statusCode === 403) {
      const detail = (await readBodyText(res.body)).slice(0, 300);
      throw new DriveError(
        'drive_forbidden',
        `Drive access denied for file id ${fileId} (HTTP 403): ${detail || 'no detail'} — ` +
          'make sure the file is owned by or shared with the Google account used for OAuth'
      );
    }
    if (res.statusCode !== 200) {
      const detail = (await readBodyText(res.body)).slice(0, 300);
      throw new DriveError('drive_protocol', `Drive metadata failed (HTTP ${res.statusCode}): ${detail}`);
    }
    const data = await readBodyJson(res.body);
    if (data && data.trashed) {
      throw new DriveError('drive_not_found', `Drive file "${data.name || fileId}" is in the trash`);
    }
    return {
      fileId: data.id,
      name: data.name || fileId,
      mimeType: data.mimeType || null,
      size: data.size !== undefined && data.size !== null ? Number(data.size) : null,
      checksum: typeof data.md5Checksum === 'string' ? data.md5Checksum : null,
    };
  }

  /**
   * Download a Drive file to destPath with streaming progress and
   * checksum verification (when Drive reports an md5).
   */
  async download(ref, { destPath, onProgress, signal } = {}) {
    if (typeof destPath !== 'string' || destPath.length === 0) {
      throw new DriveError('drive_bad_ref', 'download requires a destPath');
    }
    if (signal && signal.aborted) throw new DriveError('aborted', 'download aborted');
    const meta = await this.metadata(ref);
    if (isWorkspaceNativeMime(meta.mimeType)) {
      throw new DriveError(
        'drive_unsupported_type',
        `cannot place "${meta.name}" — it is a Google Workspace file (${meta.mimeType}), ` +
          'not a media file. Export it from Drive to a media format first, then add the exported file as the asset.'
      );
    }
    const url =
      `${DRIVE_API_BASE}/drive/v3/files/${encodeURIComponent(meta.fileId)}` +
      '?alt=media&supportsAllDrives=true';
    const res = await this._authorizedGet(url, { signal });
    if (res.statusCode !== 200) {
      const detail = (await readBodyText(res.body)).slice(0, 300);
      throw new DriveError('drive_protocol', `Drive download failed (HTTP ${res.statusCode}): ${detail}`);
    }
    const totalHeader = res.headers['content-length'];
    const totalBytes = totalHeader !== undefined && totalHeader !== null && totalHeader !== ''
      ? Number(totalHeader)
      : meta.size;
    const total = Number.isFinite(totalBytes) && totalBytes >= 0 ? totalBytes : null;

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${destPath}.part`;
    let downloadedBytes = 0;
    const report = () => {
      if (typeof onProgress === 'function') {
        onProgress({
          downloadedBytes,
          totalBytes: total,
          percent: total && total > 0 ? Math.min(100, (downloadedBytes / total) * 100) : null,
        });
      }
    };
    const hash = crypto.createHash('md5');
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        downloadedBytes += chunk.length;
        hash.update(chunk);
        report();
        cb(null, chunk);
      },
    });
    try {
      const out = fs.createWriteStream(tmpPath, { mode: 0o600 });
      await pipeline(res.body, counter, out);
      report();
    } catch (err) {
      try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
      if (err && err.code === 'aborted') throw err;
      throw new DriveError('drive_network', `Drive download interrupted: ${err.message}`);
    }

    const digest = hash.digest('hex');
    if (meta.checksum && digest !== meta.checksum.toLowerCase()) {
      try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
      throw new DriveError(
        'drive_checksum',
        `checksum mismatch downloading "${meta.name}" — the file may be corrupted; retry the download`
      );
    }
    if (total !== null) {
      const st = await fs.promises.stat(tmpPath);
      if (st.size !== total) {
        try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
        throw new DriveError(
          'drive_checksum',
          `size mismatch downloading "${meta.name}" (got ${st.size}, expected ${total}) — retry the download`
        );
      }
    }
    await fs.promises.rename(tmpPath, destPath);
    if (process.platform !== 'win32') {
      try { await fs.promises.chmod(destPath, 0o600); } catch { /* ignore */ }
    }
    return { path: destPath, bytes: downloadedBytes, checksum: meta.checksum };
  }
}
