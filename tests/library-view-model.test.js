// Drop AI — CEP panel Library view-model tests (pure logic, no DOM).
// Copyright by Dork Industry.

import { describe, it, expect, beforeAll } from 'vitest';

let VM;
beforeAll(async () => {
  // The view-model is a classic CEP script: in a browser it sets
  // window.DropAiLibraryViewModel; under vitest's CJS transform it lands on
  // module.exports (visible as the default export).
  const mod = await import('../plugins/premiere/cep/js/library-view-model.js');
  VM = mod.default || globalThis.DropAiLibraryViewModel;
  expect(VM).toBeTruthy();
});

const LOCAL = {
  id: 'a_123',
  code: 'TRANS-001',
  name: 'Glitch Pop',
  path: '/assets/glitch.mp4',
  type: 'broll',
  category: 'Transitions',
  thumbnail: null,
  tags: ['glitch', 'transition'],
  description: 'A punchy glitch transition',
  hosts: ['premiere'],
};

const CATALOG = {
  id: 'catalog:neon-pack',
  code: '',
  name: 'Neon Pack',
  path: '',
  type: 'other',
  category: 'Effect',
  thumbnail: '/data/panel/previews/catalog-neon-pack.jpg',
  tags: ['catalog', 'effect', 'neon'],
  description: 'Neon overlays',
  hosts: ['premiere'],
  catalog: { slug: 'neon-pack', presetId: 'abc', version: '1.0.0', backendBase: 'http://x', installed: false },
};

describe('library view-model', () => {
  it('distinguishes catalog entries from local assets', () => {
    expect(VM.isCatalogEntry(LOCAL)).toBe(false);
    expect(VM.isCatalogEntry(CATALOG)).toBe(true);
    expect(VM.isCatalogEntry(null)).toBe(false);
    expect(VM.isCatalogEntry({ catalog: {} })).toBe(false);
  });

  it('assetCategory prefers explicit category, then infers from tags/type', () => {
    expect(VM.assetCategory(LOCAL)).toBe('Transitions');
    expect(VM.assetCategory({ type: 'lut', tags: [] })).toBe('LUTs');
    expect(VM.assetCategory({ type: 'other', tags: ['Caption Style'] })).toBe('Captions');
    expect(VM.assetCategory({ type: 'audio' })).toBe('Audio');
    expect(VM.assetCategory({})).toBe('Other');
  });

  it('categoriesOf counts and sorts categories', () => {
    const cats = VM.categoriesOf([LOCAL, CATALOG, { ...LOCAL, id: 'a_2', category: 'Transitions' }]);
    expect(cats).toEqual([
      { id: 'Effect', label: 'Effect', count: 1 },
      { id: 'Transitions', label: 'Transitions', count: 2 },
    ]);
  });

  it('filterAssets filters by category and free-text query', () => {
    const all = [LOCAL, CATALOG];
    expect(VM.filterAssets(all, 'all', '')).toHaveLength(2);
    expect(VM.filterAssets(all, 'Transitions', '')).toHaveLength(1);
    expect(VM.filterAssets(all, 'all', 'neon')).toHaveLength(1);
    expect(VM.filterAssets(all, 'all', 'glitch')).toHaveLength(1);
    expect(VM.filterAssets(all, 'all', 'zzz')).toHaveLength(0);
    expect(VM.filterAssets(all, 'Effect', 'glitch')).toHaveLength(0);
  });

  it('cardModel maps local assets to Place and catalog entries to Install', () => {
    const local = VM.cardModel(LOCAL);
    expect(local).toMatchObject({
      id: 'a_123', kind: 'local', name: 'Glitch Pop', code: 'TRANS-001',
      action: 'place', actionLabel: 'Place', slug: null,
    });
    expect(local.tags).toEqual(['glitch', 'transition']);
    const catalog = VM.cardModel(CATALOG);
    expect(catalog).toMatchObject({
      id: 'catalog:neon-pack', kind: 'catalog', name: 'Neon Pack',
      action: 'install', actionLabel: 'Install', slug: 'neon-pack',
    });
    expect(catalog.tags).toContain('catalog');
  });

  it('cardModel marks Drive-backed assets as remote with a Download & Place label', () => {
    const remote = {
      ...LOCAL,
      path: null,
      storage: { backend: 'gdrive', fileId: '1AbC', fileName: 'glitch.mp4' },
    };
    expect(VM.isRemoteAsset(remote)).toBe(true);
    expect(VM.isRemoteAsset(LOCAL)).toBe(false);
    expect(VM.isRemoteAsset({ storage: { backend: 'local' } })).toBe(false);
    const model = VM.cardModel(remote);
    expect(model).toMatchObject({
      action: 'place',
      actionLabel: 'Download & Place',
      remote: true,
    });
    expect(model.storage).toMatchObject({ backend: 'gdrive', fileId: '1AbC' });
    // Working/done labels adapt to the download flow.
    expect(VM.buttonState('working', 'Download & Place').label).toBe('Downloading…');
    expect(VM.buttonState('done', 'Download & Place').label).toBe('Placed ✓');
    // Local assets are unaffected.
    expect(VM.cardModel(LOCAL).actionLabel).toBe('Place');
  });

  it('buttonState walks idle -> working -> done/error', () => {
    expect(VM.buttonState('idle', 'Place')).toMatchObject({ label: 'Place', disabled: false, spinner: false });
    expect(VM.buttonState('working', 'Place')).toMatchObject({ label: 'Placing…', disabled: true, spinner: true, cls: 'is-working' });
    expect(VM.buttonState('working', 'Install')).toMatchObject({ label: 'Installing…' });
    expect(VM.buttonState('done', 'Place')).toMatchObject({ label: 'Placed ✓', cls: 'is-done' });
    expect(VM.buttonState('done', 'Install')).toMatchObject({ label: 'Installed ✓' });
    expect(VM.buttonState('error', 'Place')).toMatchObject({ label: 'Retry', disabled: false, cls: 'is-error' });
  });

  it('installRequestPayload carries the slug', () => {
    const p = VM.installRequestPayload('neon-pack');
    expect(p.slug).toBe('neon-pack');
    expect(typeof p.requestedAt).toBe('number');
  });

  it('interpretInstallResult classifies terminal and progress states', () => {
    expect(VM.interpretInstallResult(null, 'x').terminal).toBe(false);
    expect(VM.interpretInstallResult({ slug: 'other', status: 'done' }, 'x').terminal).toBe(false);
    expect(VM.interpretInstallResult({ slug: 'x', status: 'done' }, 'x')).toMatchObject({ terminal: true, ok: true });
    expect(VM.interpretInstallResult({ slug: 'x', status: 'error', error: 'boom' }, 'x')).toMatchObject({ terminal: true, ok: false, message: 'boom' });
    const prog = VM.interpretInstallResult({ slug: 'x', status: 'downloading', progress: { phase: 'downloading' } }, 'x');
    expect(prog.terminal).toBe(false);
    expect(prog.progress.phase).toBe('downloading');
  });
});
