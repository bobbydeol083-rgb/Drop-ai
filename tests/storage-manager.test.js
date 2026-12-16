// Drop AI — storage manager unit tests (Drive API mocked, no network).
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  createStorageManager,
  isRemoteAsset,
  STORAGE_CACHE_ROOT,
} from '../packages/storage/index.js';

const FILE_ID = '1AbCdefGhI0123456789';
const BYTES = Buffer.from('fake-video-bytes-0123456789');
const MD5 = crypto.createHash('md5').update(BYTES).digest('hex');
const MD5_B = crypto.createHash('md5').update(Buffer.from('v2-bytes')).digest('hex');

function jsonRes(statusCode, obj) {
  return { statusCode, headers: {}, body: Readable.from([Buffer.from(JSON.stringify(obj))]) };
}

function makeHttp(metaOverrides = {}) {
  const calls = [];
  const meta = {
    id: FILE_ID,
    name: 'coastline.mp4',
    mimeType: 'video/mp4',
    size: String(BYTES.length),
    md5Checksum: MD5,
    trashed: false,
    ...metaOverrides,
  };
  const http = async ({ method = 'GET', url, headers = {} } = {}) => {
    calls.push({ method, url, headers });
    if (url === 'https://oauth2.googleapis.com/token') {
      return jsonRes(200, { access_token: 'tok', expires_in: 3600 });
    }
    if (url.includes(`/drive/v3/files/${FILE_ID}`) && url.includes('alt=media')) {
      const body = metaOverrides.v2bytes ? Buffer.from('v2-bytes') : BYTES;
      return {
        statusCode: 200,
        headers: { 'content-length': String(body.length) },
        body: Readable.from([body]),
      };
    }
    if (url.includes(`/drive/v3/files/${FILE_ID}`)) {
      return jsonRes(200, meta);
    }
    throw new Error(`unexpected: ${method} ${url}`);
  };
  return { http, calls, meta };
}

let tmpDir;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-storage-mgr-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeManager(http, backend = 'gdrive') {
  return createStorageManager({
    config: {
      backend,
      gdrive: { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' },
      configPath: path.join(tmpDir, 'storage.json'),
      source: 'test',
    },
    dataDir: tmpDir,
    httpRequest: http,
  });
}

const driveAsset = (overrides = {}) => ({
  id: 'a_drive1',
  name: 'Coastline',
  type: 'broll',
  path: null,
  storage: { backend: 'gdrive', fileId: FILE_ID, fileName: 'coastline.mp4', ...(overrides.storage || {}) },
  ...overrides,
});

describe('isRemoteAsset', () => {
  it('detects remote vs local assets', () => {
    expect(isRemoteAsset(driveAsset())).toBe(true);
    expect(isRemoteAsset({ path: '/x.mp4' })).toBe(false);
    expect(isRemoteAsset({ path: '/x.mp4', storage: { backend: 'local' } })).toBe(false);
    expect(isRemoteAsset(null)).toBe(false);
  });
});

describe('createStorageManager', () => {
  it('rejects unknown backends', () => {
    expect(() =>
      createStorageManager({ config: { backend: 's3', gdrive: {} }, dataDir: tmpDir })
    ).toThrow(/unknown storage backend/);
  });

  it('ensureLocal passes local assets through unchanged', async () => {
    const p = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(p, BYTES);
    const { http } = makeHttp();
    const m = makeManager(http, 'local');
    const seen = [];
    const out = await m.ensureLocal(
      { id: 'a_1', name: 'clip', path: p },
      { onProgress: (pr) => seen.push(pr) }
    );
    expect(out).toBe(p);
    expect(m.backendFor({ path: p })).toBe('local');
  });

  it('ensureLocal throws for a missing local file', async () => {
    const { http } = makeHttp();
    const m = makeManager(http, 'local');
    await expect(
      m.ensureLocal({ id: 'a_1', name: 'clip', path: path.join(tmpDir, 'nope.mp4') })
    ).rejects.toThrow(/not found/);
  });

  it('ensureLocal downloads a Drive asset into the cache with progress', async () => {
    const { http, calls } = makeHttp();
    const m = makeManager(http);
    expect(m.backendFor(driveAsset())).toBe('gdrive');
    const progress = [];
    const out = await m.ensureLocal(driveAsset(), { onProgress: (p) => progress.push({ ...p }) });
    expect(out.startsWith(path.join(tmpDir, STORAGE_CACHE_ROOT, 'gdrive'))).toBe(true);
    expect(fs.readFileSync(out).equals(BYTES)).toBe(true);
    expect(path.basename(out)).toContain(FILE_ID);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1].percent).toBe(100);
    expect(calls.filter((c) => c.url.includes('alt=media'))).toHaveLength(1);
  });

  it('second ensureLocal is a cache hit (no re-download)', async () => {
    const { http, calls } = makeHttp();
    const m = makeManager(http);
    const first = await m.ensureLocal(driveAsset());
    const second = await m.ensureLocal(driveAsset());
    expect(second).toBe(first);
    expect(calls.filter((c) => c.url.includes('alt=media'))).toHaveLength(1);
  });

  it('a changed remote checksum invalidates the cache and prunes the stale file', async () => {
    const { http, calls } = makeHttp();
    const m = makeManager(http);
    const first = await m.ensureLocal(driveAsset());
    expect(fs.existsSync(first)).toBe(true);

    // Remote file changed: new md5, new bytes.
    const { http: http2, calls: calls2 } = makeHttp({ md5Checksum: MD5_B, v2bytes: true });
    const m2 = makeManager(http2);
    const second = await m2.ensureLocal(driveAsset());
    expect(second).not.toBe(first);
    expect(fs.readFileSync(second).equals(Buffer.from('v2-bytes'))).toBe(true);
    expect(fs.existsSync(first)).toBe(false); // stale variant pruned
    expect(calls2.filter((c) => c.url.includes('alt=media'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes('alt=media'))).toHaveLength(1);
  });

  it('throws a clear error when Drive is not configured', async () => {
    const { http } = makeHttp();
    const m = createStorageManager({
      config: { backend: 'gdrive', gdrive: {}, configPath: 'x', source: 'test' },
      dataDir: tmpDir,
      httpRequest: http,
    });
    const err = await m.ensureLocal(driveAsset()).catch((e) => e);
    expect(err.message).toMatch(/not configured/);
    expect(err.message).toMatch(/STORAGE\.md/);
  });

  it('throws on unknown asset backend', async () => {
    const { http } = makeHttp();
    const m = makeManager(http);
    await expect(
      m.ensureLocal({ id: 'a_1', storage: { backend: 's3', fileId: 'x' } })
    ).rejects.toThrow(/unknown storage backend/);
  });

  it('aborts on an aborted signal', async () => {
    const { http } = makeHttp();
    const m = makeManager(http, 'local');
    const p = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(p, BYTES);
    const c = new AbortController();
    c.abort();
    await expect(
      m.ensureLocal({ id: 'a_1', path: p }, { signal: c.signal })
    ).rejects.toThrow(/aborted/);
  });
});
