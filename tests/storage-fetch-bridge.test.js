// Drop AI — asset fetch bridge tests (panel<->launcher file protocol).
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { watchAssetFetchRequests } from '../packages/storage/index.js';

let tmpDir;
let panelDir;
let reqPath;
let progressPath;
let resPath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-fetch-bridge-'));
  panelDir = path.join(tmpDir, 'panel');
  reqPath = path.join(panelDir, 'asset-fetch-request.json');
  progressPath = path.join(panelDir, 'asset-fetch-progress.json');
  resPath = path.join(panelDir, 'asset-fetch-result.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const ASSET = { id: 'a_1', name: 'Coastline', path: null, storage: { backend: 'gdrive', fileId: 'F1' } };

function fakeDeps({ asset = ASSET, ensureLocalImpl = null } = {}) {
  const store = { get: (id) => (id === asset?.id ? asset : undefined) };
  const manager = {
    ensureLocal: ensureLocalImpl ||
      (async (a, { onProgress } = {}) => {
        onProgress?.({ downloadedBytes: 50, totalBytes: 100, percent: 50 });
        onProgress?.({ downloadedBytes: 100, totalBytes: 100, percent: 100 });
        return '/cache/coastline.mp4';
      }),
  };
  return { manager, store };
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

describe('watchAssetFetchRequests', () => {
  it('fulfills a request: progress then result with the local path', async () => {
    vi.useFakeTimers();
    try {
      const stop = watchAssetFetchRequests(tmpDir, async () => fakeDeps(), null);
      fs.mkdirSync(panelDir, { recursive: true });
      fs.writeFileSync(reqPath, JSON.stringify({ assetId: 'a_1', requestedAt: Date.now() }));
      await vi.advanceTimersByTimeAsync(2500);

      expect(fs.existsSync(reqPath)).toBe(false); // consumed
      const progress = readJson(progressPath);
      expect(progress.assetId).toBe('a_1');
      expect(progress.percent).toBe(100);
      const result = readJson(resPath);
      expect(result).toMatchObject({ assetId: 'a_1', ok: true, localPath: '/cache/coastline.mp4' });
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes an error result for an unknown asset id', async () => {
    vi.useFakeTimers();
    try {
      const stop = watchAssetFetchRequests(tmpDir, async () => fakeDeps({ asset: null }), null);
      fs.mkdirSync(panelDir, { recursive: true });
      fs.writeFileSync(reqPath, JSON.stringify({ assetId: 'a_nope', requestedAt: Date.now() }));
      await vi.advanceTimersByTimeAsync(2500);
      const result = readJson(resPath);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/unknown asset id/);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes an error result when the download fails', async () => {
    vi.useFakeTimers();
    try {
      const logged = [];
      const logger = { append: (s, m) => logged.push([s, m]) };
      const stop = watchAssetFetchRequests(
        tmpDir,
        async () =>
          fakeDeps({
            ensureLocalImpl: async () => {
              throw new Error('drive_auth: token refresh failed');
            },
          }),
        logger
      );
      fs.mkdirSync(panelDir, { recursive: true });
      fs.writeFileSync(reqPath, JSON.stringify({ assetId: 'a_1', requestedAt: Date.now() }));
      await vi.advanceTimersByTimeAsync(2500);
      const result = readJson(resPath);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/drive_auth/);
      expect(logged.some(([s, m]) => s === 'asset-fetch' && m.includes('failed'))).toBe(true);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores malformed requests without an assetId', async () => {
    vi.useFakeTimers();
    try {
      const stop = watchAssetFetchRequests(tmpDir, async () => fakeDeps(), null);
      fs.mkdirSync(panelDir, { recursive: true });
      fs.writeFileSync(reqPath, JSON.stringify({ requestedAt: Date.now() }));
      await vi.advanceTimersByTimeAsync(2500);
      expect(fs.existsSync(resPath)).toBe(false);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
