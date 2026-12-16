// Drop AI — storage backend unit tests (Drive API fully mocked, no network).
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  LocalBackend,
  GoogleDriveBackend,
  DriveError,
} from '../packages/storage/index.js';

const FILE_ID = '1AbCdefGhI0123456789';
const BYTES = Buffer.from('fake-video-bytes-0123456789');
const MD5 = crypto.createHash('md5').update(BYTES).digest('hex');

function jsonRes(statusCode, obj, headers = {}) {
  return { statusCode, headers, body: Readable.from([Buffer.from(JSON.stringify(obj))]) };
}
function streamRes(chunks, headers = {}) {
  return { statusCode: 200, headers, body: Readable.from(chunks.map((c) => Buffer.from(c))) };
}

/** Fake HTTP adapter: route by predicate, record every call. */
function makeFakeHttp(routes) {
  const calls = [];
  const http = async ({ method = 'GET', url, headers = {}, body = null, signal } = {}) => {
    calls.push({ method, url, headers, body, signal });
    for (const [match, respond] of routes) {
      if (match({ method, url, headers, body })) return respond({ method, url, headers, body });
    }
    throw new Error(`unexpected Drive request: ${method} ${url}`);
  };
  return { http, calls };
}

function driveRoutes({ meta = {}, downloadStatus = 200, tokenFail = false, mediaChunks = [BYTES] } = {}) {
  const metadata = {
    id: FILE_ID,
    name: 'coastline.mp4',
    mimeType: 'video/mp4',
    size: String(BYTES.length),
    md5Checksum: MD5,
    trashed: false,
    ...meta,
  };
  return [
    [
      ({ url }) => url === 'https://oauth2.googleapis.com/token',
      () =>
        tokenFail
          ? jsonRes(400, { error: 'invalid_grant' })
          : jsonRes(200, { access_token: 'tok-1', expires_in: 3600 }),
    ],
    [
      ({ method, url }) => method === 'GET' && url.includes(`/drive/v3/files/${FILE_ID}`) && url.includes('alt=media'),
      () =>
        downloadStatus === 200
          ? streamRes(mediaChunks, { 'content-length': String(BYTES.length) })
          : jsonRes(downloadStatus, { error: { message: 'boom' } }),
    ],
    [
      ({ method, url }) => method === 'GET' && url.includes(`/drive/v3/files/${FILE_ID}`),
      () => jsonRes(200, metadata),
    ],
  ];
}

function makeBackend(routeOpts, creds = { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' }) {
  const { http, calls } = makeFakeHttp(driveRoutes(routeOpts));
  const backend = new GoogleDriveBackend({ ...creds, httpRequest: http });
  return { backend, calls };
}

let tmpDir;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-storage-be-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('LocalBackend', () => {
  it('metadata + download pass through the local file', async () => {
    const p = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(p, BYTES);
    const b = new LocalBackend();
    expect(b.isAvailable()).toBe(true);
    const meta = await b.metadata({ path: p });
    expect(meta.size).toBe(BYTES.length);
    const seen = [];
    const res = await b.download({ path: p }, { onProgress: (pr) => seen.push(pr) });
    expect(res.path).toBe(p);
    expect(seen).toHaveLength(1);
    expect(seen[0].percent).toBe(100);
  });

  it('throws on missing file', async () => {
    const b = new LocalBackend();
    await expect(b.metadata({ path: path.join(tmpDir, 'nope.mp4') })).rejects.toThrow(/not found/);
  });
});

describe('GoogleDriveBackend', () => {
  it('isAvailable reflects credential presence', () => {
    expect(new GoogleDriveBackend({}).isAvailable()).toBe(false);
    expect(
      new GoogleDriveBackend({ clientId: 'a', clientSecret: 'b', refreshToken: 'c' }).isAvailable()
    ).toBe(true);
  });

  it('throws a clear config error when credentials are missing', async () => {
    const b = new GoogleDriveBackend({});
    await expect(b.metadata({ fileId: FILE_ID })).rejects.toThrow(/not configured/);
  });

  it('reads metadata (name/size/mime/checksum)', async () => {
    const { backend } = makeBackend();
    const meta = await backend.metadata({ fileId: FILE_ID });
    expect(meta).toMatchObject({
      fileId: FILE_ID,
      name: 'coastline.mp4',
      mimeType: 'video/mp4',
      size: BYTES.length,
      checksum: MD5,
    });
  });

  it('downloads with streaming progress and verifies the md5', async () => {
    const { backend, calls } = makeBackend();
    const dest = path.join(tmpDir, 'out.mp4');
    const progress = [];
    const res = await backend.download(
      { fileId: FILE_ID },
      { destPath: dest, onProgress: (p) => progress.push({ ...p }) }
    );
    expect(res.path).toBe(dest);
    expect(fs.readFileSync(dest).equals(BYTES)).toBe(true);
    expect(progress.length).toBeGreaterThan(0);
    const last = progress[progress.length - 1];
    expect(last.percent).toBe(100);
    expect(last.downloadedBytes).toBe(BYTES.length);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i].downloadedBytes).toBeGreaterThanOrEqual(progress[i - 1].downloadedBytes);
    }
    // One token mint, one metadata, one media download.
    expect(calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token')).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes('alt=media'))).toHaveLength(1);
  });

  it('rejects on checksum mismatch and deletes the partial file', async () => {
    const { backend } = makeBackend({ meta: { md5Checksum: '0'.repeat(32) } });
    const dest = path.join(tmpDir, 'out.mp4');
    await expect(backend.download({ fileId: FILE_ID }, { destPath: dest })).rejects.toThrow(
      /checksum mismatch/
    );
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(dest + '.part')).toBe(false);
  });

  it('refreshes the token once on 401 then retries', async () => {
    const { http, calls } = makeFakeHttp([
      [({ url }) => url === 'https://oauth2.googleapis.com/token',
        () => jsonRes(200, { access_token: 'tok-2', expires_in: 3600 })],
      [({ method, url, headers }) =>
        method === 'GET' && url.includes(`/drive/v3/files/${FILE_ID}`) && url.includes('alt=media'),
        ({ headers }) =>
          headers.authorization === 'Bearer tok-1'
            ? jsonRes(401, { error: { message: 'expired' } })
            : streamRes([BYTES], { 'content-length': String(BYTES.length) })],
      [({ method, url }) => method === 'GET' && url.includes(`/drive/v3/files/${FILE_ID}`),
        () => jsonRes(200, { id: FILE_ID, name: 'c.mp4', mimeType: 'video/mp4', size: String(BYTES.length), md5Checksum: MD5 })],
    ]);
    const backend = new GoogleDriveBackend({
      clientId: 'cid',
      clientSecret: 'cs',
      refreshToken: 'rt',
      httpRequest: http,
    });
    // Seed a stale cached token.
    backend._accessToken = 'tok-1';
    backend._accessTokenExpiresAt = Date.now() + 3600 * 1000;
    const dest = path.join(tmpDir, 'out.mp4');
    const res = await backend.download({ fileId: FILE_ID }, { destPath: dest });
    expect(res.path).toBe(dest);
    expect(calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token')).toHaveLength(1);
  });

  it('surfaces a clear error when token refresh fails', async () => {
    const { backend } = makeBackend({ tokenFail: true });
    const err = await backend
      .download({ fileId: FILE_ID }, { destPath: path.join(tmpDir, 'x.mp4') })
      .catch((e) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err.code).toBe('drive_auth');
    expect(err.message).toMatch(/re-run scripts\/gdrive-auth\.js/);
    expect(err.message).not.toContain('rt'); // no credential leak
  });

  it('maps 404/403 to clear messages', async () => {
    const notFound = makeFakeHttp([
      [({ url }) => url === 'https://oauth2.googleapis.com/token',
        () => jsonRes(200, { access_token: 't', expires_in: 3600 })],
      [() => true, () => jsonRes(404, { error: { message: 'not found' } })],
    ]);
    const b1 = new GoogleDriveBackend({ clientId: 'c', clientSecret: 's', refreshToken: 'r', httpRequest: notFound.http });
    await expect(b1.metadata({ fileId: 'missing' })).rejects.toThrow(/not found/);

    const forbidden = makeFakeHttp([
      [({ url }) => url === 'https://oauth2.googleapis.com/token',
        () => jsonRes(200, { access_token: 't', expires_in: 3600 })],
      [() => true, () => jsonRes(403, { error: { message: 'denied' } })],
    ]);
    const b2 = new GoogleDriveBackend({ clientId: 'c', clientSecret: 's', refreshToken: 'r', httpRequest: forbidden.http });
    await expect(b2.metadata({ fileId: FILE_ID })).rejects.toThrow(/access denied/);
  });

  it('refuses Google Workspace native files with a clear message', async () => {
    const { backend } = makeBackend({ meta: { name: 'Doc', mimeType: 'application/vnd.google-apps.document' } });
    await expect(
      backend.download({ fileId: FILE_ID }, { destPath: path.join(tmpDir, 'x') })
    ).rejects.toThrow(/Google Workspace file.*Export it/);
  });

  it('follows redirects on media download', async () => {
    const { http } = makeFakeHttp([
      [({ url }) => url === 'https://oauth2.googleapis.com/token',
        () => jsonRes(200, { access_token: 't', expires_in: 3600 })],
      [({ url }) => url.includes('alt=media'),
        () => ({ statusCode: 302, headers: { location: 'https://dl.example/r1' }, body: null })],
      [({ url }) => url === 'https://dl.example/r1',
        () => streamRes([BYTES], { 'content-length': String(BYTES.length) })],
      [({ url }) => url.includes('/drive/v3/files/') && !url.includes('alt=media'),
        () => jsonRes(200, { id: FILE_ID, name: 'c.mp4', mimeType: 'video/mp4', size: String(BYTES.length), md5Checksum: MD5 })],
    ]);
    const backend = new GoogleDriveBackend({ clientId: 'c', clientSecret: 's', refreshToken: 'r', httpRequest: http });
    const dest = path.join(tmpDir, 'out.mp4');
    await backend.download({ fileId: FILE_ID }, { destPath: dest });
    expect(fs.readFileSync(dest).equals(BYTES)).toBe(true);
  });
});
