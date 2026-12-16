// Drop AI — panel-sync tests: panel-assets.json shape, GIF preview sidecars,
// backend catalog sync, one-click install request flow.
// Copyright by Dork Industry.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createAssetStore } from '../packages/assets/index.js';
import {
  syncPanelAssets,
  syncBackendCatalog,
  watchLibraryRequests,
  isInstalledPresetAsset,
} from '../packages/launcher/panel-sync.js';
import { installPresetFromCatalog } from '../packages/launcher/lib/library-client.js';

let tmpDir;
let store;
const logger = { append: () => {} };
const plugins = [];

// ---- Mock preset-library backend ----
// Serves /api/catalog/version, /api/presets (paginated), /api/presets/:id,
// /api/presets/:id/download?file=..., and /files/* thumbnails.
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

let backendVersion = '2026-10-13T00:00:00.000Z';
let presetHits = 0;

const MOCK_PRESETS = [
  {
    id: 'preset-neon',
    name: 'Neon Pack',
    slug: 'neon-pack',
    type: 'effect',
    description: 'Neon overlays',
    tags: ['neon'],
    filters: [],
    version: '1.0.0',
    plan: 'free',
    previewUrl: '',
    thumbnailUrl: '/files/neon-thumb.png',
    downloadCount: 0,
    updatedAt: backendVersion,
    files: [
      { filename: 'neon.cube', size: 12, mime: 'application/octet-stream', meta: {}, url: '/files/neon.cube' },
      { filename: 'neon.mp4', size: 14, mime: 'video/mp4', meta: {}, url: '/files/neon.mp4' },
    ],
  },
  {
    id: 'preset-warm',
    name: 'Warm Grade',
    slug: 'warm-grade',
    type: 'lut',
    description: 'Warm film grade',
    tags: ['warm'],
    filters: [],
    version: '1.0.0',
    plan: 'free',
    previewUrl: '',
    thumbnailUrl: '',
    downloadCount: 0,
    updatedAt: backendVersion,
    files: [
      { filename: 'warm.cube', size: 11, mime: 'application/octet-stream', meta: {}, url: '/files/warm.cube' },
    ],
  },
];

const FILE_BYTES = {
  'neon.cube': Buffer.from('fake-cube-neon'),
  'neon.mp4': Buffer.from('fake-mp4-neon'),
  'warm.cube': Buffer.from('fake-cube-warm'),
};

let server;
let base;

function startBackend() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (code, body, type = 'application/json') => {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length });
        res.end(buf);
      };
      if (u.pathname === '/api/catalog/version') {
        return send(200, JSON.stringify({ version: backendVersion }));
      }
      if (u.pathname === '/api/presets') {
        presetHits++;
        const page = Number(u.searchParams.get('page')) || 1;
        const limit = Number(u.searchParams.get('limit')) || 100;
        const items = MOCK_PRESETS.slice((page - 1) * limit, page * limit);
        return send(200, JSON.stringify({ items, page, limit, total: MOCK_PRESETS.length }));
      }
      const dl = u.pathname.match(/^\/api\/presets\/([^/]+)\/download$/);
      if (dl) {
        const rel = u.searchParams.get('file') || '';
        const buf = FILE_BYTES[rel];
        if (!buf) return send(404, JSON.stringify({ error: 'file not found' }));
        return send(200, buf, 'application/octet-stream');
      }
      const one = u.pathname.match(/^\/api\/presets\/([^/]+)$/);
      if (one) {
        const p = MOCK_PRESETS.find((x) => x.id === one[1] || x.slug === one[1]);
        if (!p) return send(404, JSON.stringify({ error: 'preset not found' }));
        return send(200, JSON.stringify(p));
      }
      if (u.pathname === '/files/neon-thumb.png') {
        return send(200, PNG_1PX, 'image/png');
      }
      return send(404, JSON.stringify({ error: 'not found' }));
    });
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

const readPanelAssets = () =>
  JSON.parse(fs.readFileSync(path.join(tmpDir, 'panel', 'panel-assets.json'), 'utf8'));
const readPanelLibrary = () =>
  JSON.parse(fs.readFileSync(path.join(tmpDir, 'panel', 'panel-library.json'), 'utf8'));

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-panelsync-'));
  store = createAssetStore({ dataDir: tmpDir });
  await store.ready();
  await startBackend();
});

afterAll(() => {
  server?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('syncPanelAssets', () => {
  it('writes panel-assets.json with the panel-facing shape and hosts', async () => {
    const cube = path.join(tmpDir, 'grade.cube');
    fs.writeFileSync(cube, 'fake-lut');
    store.add({ path: cube, type: 'lut', tags: ['grade'] });
    await syncPanelAssets(tmpDir, store, logger, plugins);
    const data = readPanelAssets();
    expect(data.assets).toHaveLength(1);
    const a = data.assets[0];
    expect(a).toMatchObject({
      name: 'grade.cube',
      type: 'lut',
      category: 'Lut',
      tags: ['grade'],
      description: '',
      hosts: ['premiere'],
    });
    expect(a.id).toMatch(/^a_/);
    expect(a.code).toMatch(/^LUT-/);
    expect(a.path).toBe(cube);
    expect(typeof data.syncedAt).toBe('number');
    // panel-library.json is written alongside: no presets yet.
    const lib = readPanelLibrary();
    expect(lib.assets).toHaveLength(0);
    expect(typeof lib.syncedAt).toBe('number');
  });

  it('splits reference assets (panel-assets.json) from library presets (panel-library.json)', async () => {
    const catalogAssets = [
      {
        id: 'catalog:neon-pack', code: '', name: 'Neon Pack', path: '', type: 'other',
        category: 'Effect', thumbnail: null, tags: ['catalog'], description: '',
        hosts: ['premiere'],
        catalog: { slug: 'neon-pack', presetId: 'preset-neon', version: '1.0.0', backendBase: base, installed: false },
      },
    ];
    await syncPanelAssets(tmpDir, store, logger, plugins, { catalogAssets });
    // Assets file: local reference assets ONLY.
    const data = readPanelAssets();
    expect(data.assets).toHaveLength(1);
    expect(data.assets[0].id).toMatch(/^a_/); // the local grade.cube
    expect(data.assets.some((a) => a.id === 'catalog:neon-pack')).toBe(false);
    // Library file: catalog presets (Install cards).
    const lib = readPanelLibrary();
    expect(lib.assets).toHaveLength(1);
    expect(lib.assets[0].id).toBe('catalog:neon-pack');
    expect(typeof lib.syncedAt).toBe('number');
  });

  it('puts installed presets in panel-library.json, not panel-assets.json', async () => {
    const presetDir = path.join(tmpDir, 'presets', 'neon-pack');
    fs.mkdirSync(presetDir, { recursive: true });
    fs.writeFileSync(path.join(presetDir, 'neon.cube'), 'fake-cube');
    const added = store.add({
      path: path.join(presetDir, 'neon.cube'),
      type: 'lut',
      tags: ['preset', 'preset:neon-pack', 'effect'],
      description: 'Preset "Neon Pack" from the library',
    });
    try {
      await syncPanelAssets(tmpDir, store, logger, plugins);
      const lib = readPanelLibrary();
      expect(lib.assets.some((a) => a.id === added.id)).toBe(true);
      const data = readPanelAssets();
      expect(data.assets.some((a) => a.id === added.id)).toBe(false);
    } finally {
      store.remove(added.id);
      fs.rmSync(path.join(tmpDir, 'presets', 'neon-pack'), { recursive: true, force: true });
    }
  });

  it('isInstalledPresetAsset detects preset tags', () => {
    expect(isInstalledPresetAsset({ tags: ['preset', 'preset:x'] })).toBe(true);
    expect(isInstalledPresetAsset({ tags: ['preset:warm-grade'] })).toBe(true);
    expect(isInstalledPresetAsset({ tags: ['grade'] })).toBe(false);
    expect(isInstalledPresetAsset({ tags: [] })).toBe(false);
    expect(isInstalledPresetAsset(null)).toBe(false);
  });

  it('keeps an explicit thumbnail and never writes one back to the store', async () => {
    const cube = path.join(tmpDir, 'explicit.cube');
    fs.writeFileSync(cube, 'fake');
    const added = store.add({ path: cube, type: 'lut', thumbnail: '/custom/thumb.gif' });
    await syncPanelAssets(tmpDir, store, logger, plugins);
    const data = readPanelAssets();
    const entry = data.assets.find((a) => a.id === added.id);
    expect(entry.thumbnail).toBe('/custom/thumb.gif');
    // Asset store schema untouched: manifest has no generated thumbnail.
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'assets-manifest.json'), 'utf8'));
    expect(manifest.find((a) => a.id === added.id).thumbnail).toBe('/custom/thumb.gif');
  });
});

describe('GIF previews', () => {
  const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0;

  it.skipIf(!ffmpegOk)('generates a GIF sidecar for video assets at sync time', async () => {
    const mp4 = path.join(tmpDir, 'ocean.mp4');
    const gen = spawnSync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=10',
      '-pix_fmt', 'yuv420p', mp4,
    ]);
    expect(gen.status).toBe(0);
    const added = store.add({ path: mp4, type: 'broll', tags: ['ocean'] });
    await syncPanelAssets(tmpDir, store, logger, plugins);
    const gifPath = path.join(tmpDir, 'panel', 'previews', `${added.id}.gif`);
    expect(fs.existsSync(gifPath)).toBe(true);
    expect(fs.statSync(gifPath).size).toBeGreaterThan(0);
    const data = readPanelAssets();
    const entry = data.assets.find((a) => a.id === added.id);
    expect(entry.thumbnail).toBe(gifPath);
    // Store schema untouched: the manifest keeps thumbnail null.
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'assets-manifest.json'), 'utf8'));
    expect(manifest.find((a) => a.id === added.id).thumbnail).toBeNull();
  });

  it.skipIf(!ffmpegOk)('skips regeneration when the sidecar is newer than the source', async () => {
    const mp4 = path.join(tmpDir, 'ocean.mp4');
    const added = store.list().find((a) => a.path === mp4);
    const gifPath = path.join(tmpDir, 'panel', 'previews', `${added.id}.gif`);
    const mtime1 = fs.statSync(gifPath).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await syncPanelAssets(tmpDir, store, logger, plugins);
    expect(fs.statSync(gifPath).mtimeMs).toBe(mtime1);
  });
});

describe('syncBackendCatalog', () => {
  it('fetches new catalog entries on version change, with thumbnail sidecars', async () => {
    presetHits = 0;
    const res = await syncBackendCatalog(tmpDir, logger, plugins, { libraryBase: base });
    expect(res.changed).toBe(true);
    expect(res.version).toBe(backendVersion);
    expect(presetHits).toBeGreaterThan(0);
    expect(res.catalogAssets).toHaveLength(2);
    const neon = res.catalogAssets.find((a) => a.id === 'catalog:neon-pack');
    expect(neon).toMatchObject({ name: 'Neon Pack', type: 'other', category: 'Effect' });
    expect(neon.tags).toContain('catalog');
    expect(neon.catalog).toMatchObject({ slug: 'neon-pack', installed: false });
    // Thumbnail downloaded as a local sidecar.
    expect(neon.thumbnail).toMatch(/catalog-neon-pack\.png$/);
    expect(fs.existsSync(neon.thumbnail)).toBe(true);
    const warm = res.catalogAssets.find((a) => a.id === 'catalog:warm-grade');
    expect(warm.thumbnail).toBeNull(); // no thumbnailUrl on the backend
    // Cache persisted.
    expect(fs.existsSync(path.join(tmpDir, 'panel', 'catalog-assets.json'))).toBe(true);
  });

  it('skips the fetch when the version is unchanged', async () => {
    presetHits = 0;
    const res = await syncBackendCatalog(tmpDir, logger, plugins, { libraryBase: base });
    expect(res.changed).toBe(false);
    expect(presetHits).toBe(0);
    expect(res.catalogAssets).toHaveLength(2); // cached entries returned
  });

  it('re-syncs when the backend version changes', async () => {
    const old = backendVersion;
    backendVersion = '2026-10-14T00:00:00.000Z';
    try {
      const res = await syncBackendCatalog(tmpDir, logger, plugins, { libraryBase: base });
      expect(res.changed).toBe(true);
      expect(res.version).toBe(backendVersion);
    } finally {
      backendVersion = old;
    }
  });

  it('keeps installed entries visible with their local file path resolved', async () => {
    // 3.0.34: installed entries stay visible ("Place") instead of vanishing;
    // 3.0.37: single-file installs also carry their real local path so the
    // panel's placeAsset() doesn't fail with "asset has no local file".
    const warmDir = path.join(tmpDir, 'presets', 'warm-grade');
    fs.mkdirSync(warmDir, { recursive: true });
    fs.writeFileSync(path.join(warmDir, 'warm.cube'), 'cube-data');
    try {
      const res = await syncBackendCatalog(tmpDir, logger, plugins, { libraryBase: base, force: true });
      expect(res.catalogAssets.map((a) => a.id)).toEqual(['catalog:neon-pack', 'catalog:warm-grade']);
      const warm = res.catalogAssets.find((a) => a.id === 'catalog:warm-grade');
      expect(warm.catalog.installed).toBe(true);
      expect(warm.path).toBe(path.join(warmDir, 'warm.cube'));
      expect(warm.previewVideo).toBeNull(); // .cube is not a video
      const neon = res.catalogAssets.find((a) => a.id === 'catalog:neon-pack');
      expect(neon.catalog.installed).toBe(false);
      expect(neon.path).toBe('');
    } finally {
      fs.rmSync(warmDir, { recursive: true, force: true });
    }
  });

  it('is graceful when the backend is unreachable', async () => {
    const res = await syncBackendCatalog(tmpDir, logger, plugins, { libraryBase: 'http://127.0.0.1:1' });
    expect(res.changed).toBe(false);
    expect(Array.isArray(res.catalogAssets)).toBe(true);
  });
});

describe('installPresetFromCatalog', () => {
  it('downloads files into the preset folder without touching the asset store', async () => {
    // 3.0.34+: library presets are NOT registered in the asset store — the
    // Assets tab is for user reference uploads. Files land on disk under
    // presets/<slug>/ and the Library tab shows the catalog entry as
    // installed (Place).
    const result = await installPresetFromCatalog({
      base,
      dataDir: tmpDir,
      presetId: 'neon-pack',
      createStore: () => store,
    });
    expect(result.slug).toBe('neon-pack');
    expect(result.files).toHaveLength(2);
    expect(result.files.every((f) => f.startsWith(path.join(tmpDir, 'presets', 'neon-pack')))).toBe(true);
    expect(result.assetsRegistered).toBe(0);
    expect(result.registered).toEqual([]);
    const tagged = store.list().filter((a) => a.tags.includes('preset:neon-pack'));
    expect(tagged).toHaveLength(0);
  });

  it('reports progress with the preset slug', async () => {
    const phases = [];
    await installPresetFromCatalog({
      base,
      dataDir: tmpDir,
      presetId: 'warm-grade',
      createStore: () => store,
      onProgress: (p) => phases.push(p),
    });
    expect(phases.length).toBeGreaterThan(0);
    expect(phases.every((p) => p.slug === 'warm-grade')).toBe(true);
    expect(phases.map((p) => p.phase)).toContain('downloading');
  });

  it('throws for unknown presets', async () => {
    await expect(
      installPresetFromCatalog({ base, dataDir: tmpDir, presetId: 'nope', createStore: () => store })
    ).rejects.toThrow();
  });
});

describe('watchLibraryRequests', () => {
  it('installs a panel-requested preset and writes a done result', async () => {
    const stop = watchLibraryRequests(tmpDir, {
      logger,
      getAssetStore: async () => store,
      getPlugins: () => [],
      libraryBase: base,
    });
    try {
      const dir = path.join(tmpDir, 'panel');
      fs.writeFileSync(
        path.join(dir, 'library-request.json'),
        JSON.stringify({ slug: 'warm-grade', requestedAt: Date.now() })
      );
      // Wait for the watcher (3s poll) to finish the install.
      let result = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(dir, 'library-result.json'), 'utf8'));
          if (raw.slug === 'warm-grade' && (raw.status === 'done' || raw.status === 'error')) {
            result = raw;
            break;
          }
        } catch { /* not written yet */ }
      }
      expect(result).not.toBeNull();
      expect(result.status).toBe('done');
      // The request file was consumed.
      expect(fs.existsSync(path.join(dir, 'library-request.json'))).toBe(false);
      // Installed presets are no longer registered in the shared store
      // (3.0.34+) — they land in panel-library.json (Library tab) as
      // installed catalog entries with their local file resolved (3.0.37).
      expect(store.list().some((a) => a.tags.includes('preset:warm-grade'))).toBe(false);
      const lib = readPanelLibrary();
      const warm = lib.assets.find((a) => a.id === 'catalog:warm-grade');
      expect(warm).toBeTruthy();
      expect(warm.catalog.installed).toBe(true);
      expect(warm.path).toBe(path.join(tmpDir, 'presets', 'warm-grade', 'warm.cube'));
      // …and they stay out of panel-assets.json (Assets tab).
      const data = readPanelAssets();
      expect(data.assets.some((a) => (a.tags || []).includes('preset:warm-grade'))).toBe(false);
    } finally {
      stop();
    }
  }, 30000);
});
