// Drop AI — asset manifest store unit tests.
// Copyright by Dork Industry.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssetStore } from '../packages/assets/index.js';

let tmpDir;
let store;

function makeFile(name, content = 'fake-bytes') {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content);
  return p;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-assets-'));
  process.env.DORK_DROP_AI_DATA_DIR = tmpDir;
  store = createAssetStore();
  await store.ready();
});

afterEach(() => {
  delete process.env.DORK_DROP_AI_DATA_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('asset manifest CRUD', () => {
  it('round-trips add/get/list/remove', async () => {
    const mp4 = makeFile('clip.mp4');
    const cube = makeFile('grade.cube');
    const a = store.add({ path: mp4, type: 'broll', tags: ['broll'], description: 'a clip' });
    const b = store.add({ path: cube, type: 'lut', tags: ['grade'] });

    expect(a.id).toMatch(/^a_[0-9a-f]{12}$/);
    expect(a.name).toBe('clip.mp4');
    expect(a.path).toBe(path.resolve(mp4)); // absolute, normalized
    expect(a.addedAt).toBeTruthy();

    expect(store.get(a.id)).toMatchObject({ id: a.id, type: 'broll' });
    expect(store.get('a_deadbeefcafe')).toBeUndefined();

    const listed = store.list();
    expect(listed.map((x) => x.id)).toEqual([b.id, a.id]); // newest first

    expect(store.remove(a.id)).toBe(true);
    expect(store.get(a.id)).toBeUndefined();
    expect(store.remove(a.id)).toBe(false);

    // Manifest survives a fresh store instance (persistence).
    const store2 = createAssetStore();
    await store2.ready();
    expect(store2.list().map((x) => x.id)).toEqual([b.id]);
  });

  it('stores the manifest at join(<dataDir>/assets, assets-manifest.json)', () => {
    const mp = path.join(tmpDir, 'assets', 'assets-manifest.json');
    expect(store.manifestPath).toBe(mp);
    store.add({ path: makeFile('x.mp4'), type: 'broll' });
    expect(fs.existsSync(mp)).toBe(true);
  });
});

describe('search ranking', () => {
  it('ranks tag matches above name matches above description matches', () => {
    const byTag = store.add({
      path: makeFile('a.mp4'),
      type: 'broll',
      tags: ['sunset'],
      description: 'generic clip',
    });
    const byName = store.add({
      path: makeFile('sunset-wide.mp4'),
      type: 'broll',
      tags: [],
      description: 'generic clip',
    });
    const byDesc = store.add({
      path: makeFile('c.mp4'),
      type: 'broll',
      tags: [],
      description: 'a beautiful sunset over the ocean',
    });
    const hits = store.search('sunset').map((a) => a.id);
    expect(hits).toEqual([byTag.id, byName.id, byDesc.id]);
  });

  it('is case-insensitive and returns [] for an empty query', () => {
    store.add({ path: makeFile('d.mp4'), type: 'broll', tags: ['Drone'] });
    expect(store.search('DRONE')).toHaveLength(1);
    expect(store.search('')).toEqual([]);
    expect(store.search('   ')).toEqual([]);
  });

  it('respects topK', () => {
    for (let i = 0; i < 5; i++) {
      store.add({ path: makeFile(`n${i}.mp4`), type: 'broll', tags: ['night'] });
    }
    expect(store.search('night', { topK: 2 })).toHaveLength(2);
  });
});

describe('resolve', () => {
  it('prefers exact id, then the top search hit, else null', () => {
    const a = store.add({ path: makeFile('hero.mp4'), type: 'broll', tags: ['hero'] });
    expect(store.resolve(a.id).id).toBe(a.id);
    expect(store.resolve('hero').id).toBe(a.id);
    expect(store.resolve('no-such-asset')).toBeNull();
  });
});

describe('validation', () => {
  it('throws for a missing file', () => {
    expect(() =>
      store.add({ path: path.join(tmpDir, 'ghost.mp4'), type: 'broll' })
    ).toThrow(/asset file not found/);
  });

  it('throws when the extension does not match the type', () => {
    const txt = makeFile('notes.txt');
    expect(() => store.add({ path: txt, type: 'lut' })).toThrow(/requires one of: \.cube/);
    expect(() => store.add({ path: txt, type: 'mogrt' })).toThrow(/requires one of: \.mogrt/);
    expect(() => store.add({ path: txt, type: 'broll' })).toThrow(/requires one of:/);
  });

  it('accepts any extension for type "other"', () => {
    const txt = makeFile('notes.txt');
    const a = store.add({ path: txt, type: 'other' });
    expect(a.type).toBe('other');
  });

  it('accepts every broll extension', () => {
    for (const ext of ['.mp4', '.mov', '.m4v', '.avi', '.mkv']) {
      const f = makeFile(`v${ext.replace('.', '')}${ext}`);
      expect(store.add({ path: f, type: 'broll' }).type).toBe('broll');
    }
  });

  it('throws for an unknown type', () => {
    expect(() => store.add({ path: makeFile('x.mp4'), type: 'psd' })).toThrow(
      /unknown asset type/
    );
  });
});

describe('manifest file permissions', () => {
  it('writes the manifest with mode 0600 on POSIX', () => {
    if (process.platform === 'win32') return;
    store.add({ path: makeFile('p.mp4'), type: 'broll' });
    const st = fs.statSync(store.manifestPath);
    expect(st.mode & 0o777).toBe(0o600);
    const dirSt = fs.statSync(path.dirname(store.manifestPath));
    expect(dirSt.mode & 0o777).toBe(0o700);
  });
});
