// Drop AI — reference MCP tool handler tests with a fake server.
// The heavy lifting is tested in reference.test.js; here we verify tool
// registration, arg plumbing and asset-store wiring via injected deps.
// Copyright by Dork Industry.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerReferenceTools } from '../packages/mcp-server/reference-tools.js';
import { createAssetStore } from '../packages/assets/index.js';

let handlers;
let tmpDir;
let assetStore;

const fakeDna = {
  name: 'fake ref',
  slug: 'fake-ref',
  duration: 10,
  fps: 30,
  shots: [{ index: 0, start: 0, end: 10, duration: 10 }],
  pacing: { shotCount: 1, avgShotSec: 10, cutsPerMinute: 0 },
  transitions: [],
  look: { stats: {}, cubeFile: '/tmp/fake.cube' },
  audio: null,
  assets: {},
  applyGuide: ['step 1'],
};

const fakeReferenceMod = {
  deconstructReference: async (videoPath, { assetStore: store } = {}) => {
    const assets = {};
    if (store) {
      const cube = path.join(tmpDir, 'fake.cube');
      fs.writeFileSync(cube, 'fake');
      const a = store.add({ path: cube, type: 'lut', tags: ['reference', 'reference:fake-ref'], description: 'x' });
      assets.lut = a.id;
    }
    return { dna: { ...fakeDna, assets }, assets };
  },
  listReferences: () => [{ slug: 'fake-ref', name: 'fake ref', duration: 10, shots: 1 }],
  getReferenceDna: (dataDir, slug) => {
    if (slug !== 'fake-ref') throw new Error('no reference found for: ' + slug);
    return fakeDna;
  },
};

const envelope = async (name, args) =>
  JSON.parse((await handlers[name](args)).content[0].text);

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-reftools-'));
  assetStore = createAssetStore({ dataDir: path.join(tmpDir, 'assets') });
  await assetStore.ready();

  const registered = {};
  registerReferenceTools(
    { registerTool: (name, def, handler) => { registered[name] = handler; } },
    null,
    { referenceMod: fakeReferenceMod, assetStore, dataDir: path.join(tmpDir, 'data') }
  );
  handlers = registered;
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('reference tool handlers', () => {
  it('registers all eight reference tools', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'hyperframes_render_captions',
      'reference_analyze',
      'reference_get_dna',
      'reference_get_thumbnails',
      'reference_list',
      'reference_materialize_lut',
      'reference_transcribe',
      'reference_update_vision_labels',
    ]);
  });

  it('reference_analyze deconstructs and registers the LUT asset', async () => {
    const out = await envelope('reference_analyze', { videoPath: '/tmp/fake.mp4', name: 'fake ref' });
    expect(out.summary.slug).toBe('fake-ref');
    expect(out.summary.shots).toBe(1);
    expect(out.applyGuide).toEqual(['step 1']);
    expect(out.summary.assets.lut).toMatch(/^a_/);
    const asset = assetStore.get(out.summary.assets.lut);
    expect(asset.tags).toContain('reference:fake-ref');
  });

  it('reference_analyze surfaces errors as envelopes', async () => {
    const bad = {
      ...fakeReferenceMod,
      deconstructReference: async () => { throw new Error('boom'); },
    };
    const registered = {};
    registerReferenceTools(
      { registerTool: (name, def, handler) => { registered[name] = handler; } },
      null,
      { referenceMod: bad, assetStore, dataDir: tmpDir }
    );
    const out = JSON.parse((await registered['reference_analyze']({ videoPath: '/x.mp4' })).content[0].text);
    expect(out.error).toMatch(/boom/);
  });

  it('reference_list returns references', async () => {
    const out = await envelope('reference_list', {});
    expect(out.references).toHaveLength(1);
    expect(out.references[0].slug).toBe('fake-ref');
  });

  it('reference_get_dna returns the DNA and errors on unknown slugs', async () => {
    const out = await envelope('reference_get_dna', { slug: 'fake-ref' });
    expect(out.dna.slug).toBe('fake-ref');
    const bad = await envelope('reference_get_dna', { slug: 'nope' });
    expect(bad.error).toMatch(/no reference found/);
  });
});
