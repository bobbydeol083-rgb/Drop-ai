// Drop AI — remote-backed assets: store.add(storage) + placeAsset(storage).
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssetStore, isAssetValidationError } from '../packages/assets/index.js';
import { placeAsset } from '../packages/assets/place.js';

let tmpDir;
let store;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-storage-sp-'));
  store = createAssetStore({ dataDir: tmpDir });
  await store.ready();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const DRIVE = { backend: 'gdrive', fileId: '1AbC123', fileName: 'coastline.mp4', size: 42, mimeType: 'video/mp4' };

describe('store.add with remote storage', () => {
  it('registers a Drive asset without a local file', async () => {
    const a = store.add({ type: 'broll', name: 'Coastline', storage: DRIVE, tags: ['aerial'] });
    expect(a.id).toMatch(/^a_[0-9a-f]{12}$/);
    expect(a.path).toBeNull();
    expect(a.storage).toMatchObject({ backend: 'gdrive', fileId: '1AbC123' });
    expect(a.name).toBe('Coastline');
    expect(store.get(a.id).storage.backend).toBe('gdrive');

    // Persists across store instances.
    const store2 = createAssetStore({ dataDir: tmpDir });
    await store2.ready();
    expect(store2.get(a.id)).toMatchObject({ path: null, storage: { backend: 'gdrive', fileId: '1AbC123' } });
  });

  it('defaults the name to the Drive fileName', () => {
    const a = store.add({ type: 'broll', storage: DRIVE });
    expect(a.name).toBe('coastline.mp4');
  });

  it('validates the extension against the Drive fileName', () => {
    expect(() =>
      store.add({ type: 'broll', storage: { ...DRIVE, fileName: 'notes.txt' } })
    ).toThrowError(/requires one of/);
  });

  it('rejects storage without fileId and unknown backends', () => {
    expect(() => store.add({ type: 'broll', storage: { backend: 'gdrive' } })).toThrowError(/fileId/);
    expect(() =>
      store.add({ type: 'broll', storage: { backend: 's3', fileId: 'x' } })
    ).toThrowError(/unknown asset storage backend/);
    try {
      store.add({ type: 'broll', storage: { backend: 'gdrive' } });
    } catch (e) {
      expect(isAssetValidationError(e)).toBe(true);
    }
  });

  it('keeps local add behavior identical (file must exist)', () => {
    const p = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(p, 'bytes');
    const a = store.add({ path: p, type: 'broll' });
    expect(a.path).toBe(path.resolve(p));
    expect(a.storage).toBeNull();
    expect(() => store.add({ path: path.join(tmpDir, 'nope.mp4'), type: 'broll' })).toThrowError(
      /not found/
    );
  });

  it('search/resolve still find remote assets', () => {
    const a = store.add({ type: 'broll', name: 'Coastline aerial', storage: DRIVE, tags: ['drone'] });
    expect(store.search('drone')[0].id).toBe(a.id);
    expect(store.resolve(a.id).storage.backend).toBe('gdrive');
  });
});

describe('placeAsset with a storage manager', () => {
  it('downloads a Drive asset then places the cached file', async () => {
    const a = store.add({ type: 'broll', name: 'Coastline', storage: DRIVE });
    const seenProgress = [];
    const fakeStorage = {
      ensureLocal: async (asset, { onProgress } = {}) => {
        expect(asset.id).toBe(a.id);
        onProgress?.({ downloadedBytes: 42, totalBytes: 42, percent: 100 });
        return '/cache/gdrive/1AbC123.coastline.mp4';
      },
    };
    const jsxCalls = [];
    const result = await placeAsset({
      store,
      exec: async (jsx) => {
        jsxCalls.push(jsx);
        return { ok: true };
      },
      asset: a.id,
      storage: fakeStorage,
      onProgress: (p) => seenProgress.push(p),
      positionTicks: '12345',
    });
    expect(result.ok).toBe(true);
    expect(result.assetId).toBe(a.id);
    expect(seenProgress[seenProgress.length - 1].percent).toBe(100);
    // The cached path (not a null manifest path) reaches ExtendScript.
    expect(jsxCalls[0]).toContain('1AbC123.coastline.mp4');
    expect(jsxCalls[0]).toContain('importMedia');
  });

  it('fails clearly when a Drive asset has no storage manager', async () => {
    const a = store.add({ type: 'broll', name: 'Coastline', storage: DRIVE });
    await expect(
      placeAsset({
        store,
        exec: async () => ({}),
        asset: a.id,
        positionTicks: '1',
      })
    ).rejects.toThrow(/stored on "gdrive"/);
  });

  it('places local assets exactly as before (no storage manager)', async () => {
    const p = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(p, 'bytes');
    const a = store.add({ path: p, type: 'broll', name: 'Clip' });
    const jsxCalls = [];
    const result = await placeAsset({
      store,
      exec: async (jsx) => {
        jsxCalls.push(jsx);
        return { ok: true };
      },
      asset: a.id,
      positionTicks: '999',
    });
    expect(result).toMatchObject({ ok: true, assetId: a.id, imported: true, inserted: true });
    expect(jsxCalls[0]).toContain('clip.mp4');
  });
});
