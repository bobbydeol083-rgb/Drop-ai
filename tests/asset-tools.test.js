// Drop AI — asset tool handler tests (search/add/remove/list) with a fake
// server and a real asset store in a temp dir. No Premiere/relay needed.
// Copyright by Dork Industry.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAssetTools } from '../packages/mcp-server/asset-tools.js';
import { createAssetStore } from '../packages/assets/index.js';

let handlers;
let tmpDir;

const envelope = async (name, args) =>
  JSON.parse((await handlers[name](args)).content[0].text);

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-assettools-'));
  const store = createAssetStore({ dataDir: tmpDir });
  await store.ready();
  const mp4 = path.join(tmpDir, 'ocean.mp4');
  fs.writeFileSync(mp4, 'fake-video');
  store.add({ path: mp4, type: 'broll', tags: ['ocean'], description: 'aerial ocean' });

  const registered = {};
  registerAssetTools(
    { registerTool: (name, def, handler) => { registered[name] = handler; } },
    null, // relayClient unused by these handlers
    { store }
  );
  handlers = registered;
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('asset tool handlers', () => {
  it('registers the seven host-agnostic asset store tools (asset_place moved to the Premiere plugin)', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'asset_add',
      'asset_list',
      'asset_remove',
      'asset_search',
      'library_categories',
      'library_get',
      'library_list',
    ]);
  });

  it('asset_search returns trimmed assets ranked by relevance', async () => {
    const out = await envelope('asset_search', { query: 'ocean' });
    expect(out.assets).toHaveLength(1);
    expect(out.assets[0]).toEqual({
      id: expect.stringMatching(/^a_/),
      code: expect.stringMatching(/^BROLL-/),
      name: 'ocean.mp4',
      type: 'broll',
      category: 'Broll',
      thumbnail: null,
      tags: ['ocean'],
      description: 'aerial ocean',
    });
    expect(out.assets[0].path).toBeUndefined(); // internal fields trimmed
  });

  it('asset_list returns assets newest-first', async () => {
    const cube = path.join(tmpDir, 'g.cube');
    fs.writeFileSync(cube, 'fake-lut');
    await envelope('asset_add', { path: cube, type: 'lut', tags: ['grade'] });
    const out = await envelope('asset_list', {});
    expect(out.assets).toHaveLength(2);
    expect(out.assets[0].name).toBe('g.cube');
  });

  it('asset_add throws a validation error for a missing file', async () => {
    await expect(
      handlers.asset_add({ path: path.join(tmpDir, 'ghost.mp4'), type: 'broll' })
    ).rejects.toThrow(/asset file not found/);
  });

  it('asset_add throws a validation error for a wrong extension', async () => {
    const txt = path.join(tmpDir, 'n.txt');
    fs.writeFileSync(txt, 'x');
    await expect(handlers.asset_add({ path: txt, type: 'lut' })).rejects.toThrow(
      /requires one of: \.cube/
    );
  });

  it('asset_add registers a Drive asset without a local file', async () => {
    const out = await envelope('asset_add', {
      type: 'broll',
      name: 'Drive coastline',
      storage: { backend: 'gdrive', fileId: '1AbC123', fileName: 'coastline.mp4' },
      tags: ['aerial'],
    });
    expect(out.asset.id).toMatch(/^a_/);
    expect(out.asset.storage).toMatchObject({ backend: 'gdrive', fileId: '1AbC123' });
    expect(out.asset.path).toBeUndefined(); // internal field trimmed
    // Surfaces in search results with its storage reference.
    const found = await envelope('asset_search', { query: 'coastline' });
    expect(found.assets[0].storage.backend).toBe('gdrive');
  });

  it('asset_add rejects Drive storage without a fileId', async () => {
    await expect(
      handlers.asset_add({ type: 'broll', storage: { backend: 'gdrive' } })
    ).rejects.toThrow(/fileId/);
  });

  it('asset_remove removes and errors on unknown ids', async () => {
    const listed = await envelope('asset_list', {});
    const id = listed.assets[0].id;
    expect(await envelope('asset_remove', { id })).toEqual({ removed: true });
    const missing = await envelope('asset_remove', { id });
    expect(missing.error).toMatch(/unknown asset id/);
  });
});
