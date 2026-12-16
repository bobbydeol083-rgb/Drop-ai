// Drop AI — reference video deconstruction tests. Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  analyzeLook,
  writeCubeFile,
  applyLook,
  ffmpegAvailable,
  resolveFfmpegPaths,
  deconstructReference,
} from '@drop-ai/reference';
import { createAssetStore } from '@drop-ai/assets';

function solidFrame(w, h, r, g, b) {
  const data = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    data[i * 3] = r;
    data[i * 3 + 1] = g;
    data[i * 3 + 2] = b;
  }
  return { width: w, height: h, data };
}

function gradientFrame(w, h) {
  // Horizontal black->white gradient, neutral gray.
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = Math.round((x / (w - 1)) * 255);
      const i = (y * w + x) * 3;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }
  }
  return { width: w, height: h, data };
}

describe('analyzeLook', () => {
  it('estimates a near-identity look from a neutral gradient', () => {
    const look = analyzeLook([gradientFrame(64, 16)]);
    // Black point near 0, white point near 1 on every channel.
    for (const c of ['r', 'g', 'b']) {
      expect(look.curves[c](0)).toBeLessThan(0.08);
      expect(look.curves[c](1)).toBeGreaterThan(0.92);
      expect(Math.abs(look.curves[c](0.5) - 0.5)).toBeLessThan(0.12);
    }
    // Neutral gray has ~zero saturation: factor clamps to the floor.
    expect(look.saturation).toBeLessThan(0.6);
    // No tint on neutral content.
    for (const t of look.tint) expect(Math.abs(t - 1)).toBeLessThan(0.1);
  });

  it('detects a warm tint', () => {
    // Warm gray: red boosted, blue pulled.
    const data = Buffer.alloc(32 * 8 * 3);
    for (let i = 0; i < 32 * 8; i++) {
      data[i * 3] = 200;
      data[i * 3 + 1] = 150;
      data[i * 3 + 2] = 100;
    }
    const look = analyzeLook([{ width: 32, height: 8, data }]);
    expect(look.tint[0]).toBeGreaterThan(1); // red pushed up
    expect(look.tint[2]).toBeLessThan(1); // blue pulled down
  });

  it('throws on empty input', () => {
    expect(() => analyzeLook([])).toThrow(/no pixels/);
  });
});

describe('applyLook + writeCubeFile', () => {
  it('identity-ish look leaves mid gray almost unchanged', () => {
    const look = analyzeLook([gradientFrame(64, 16)]);
    const [r, g, b] = applyLook(look, 0.5, 0.5, 0.5);
    expect(Math.abs(r - 0.5)).toBeLessThan(0.15);
    expect(Math.abs(g - 0.5)).toBeLessThan(0.15);
    expect(Math.abs(b - 0.5)).toBeLessThan(0.15);
  });

  it('writes a valid .cube file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-cube-'));
    const look = analyzeLook([gradientFrame(64, 16)]);
    const file = path.join(dir, 'look.cube');
    writeCubeFile(look, file, { size: 9, title: 'test look' });
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n').filter((l) => l.trim().length > 0 && !l.startsWith('TITLE'));
    expect(lines[0]).toBe('LUT_3D_SIZE 9');
    const dataLines = lines.slice(1);
    expect(dataLines).toHaveLength(9 ** 3);
    for (const ln of dataLines.slice(0, 50)) {
      const parts = ln.split(' ').map(Number);
      expect(parts).toHaveLength(3);
      for (const v of parts) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
    // First entry (black corner) maps near black for a neutral gradient.
    const first = dataLines[0].split(' ').map(Number);
    expect(first[0]).toBeLessThan(0.15);
    // Last entry (white corner) maps near white.
    const last = dataLines[dataLines.length - 1].split(' ').map(Number);
    expect(last[0]).toBeGreaterThan(0.85);
  });

  it('rejects invalid cube sizes', () => {
    const look = analyzeLook([solidFrame(8, 8, 128, 128, 128)]);
    expect(() => writeCubeFile(look, '/tmp/x.cube', { size: 1 })).toThrow(/2\.\.64/);
  });
});

describe('ffmpeg binary resolution', () => {
  it('resolves to env override when set', async () => {
    const mod = await import('@drop-ai/reference/ffmpeg.js');
    process.env.DORK_DROP_AI_FFMPEG = '/custom/ffmpeg';
    process.env.DORK_DROP_AI_FFPROBE = '/custom/ffprobe';
    try {
      const p = mod.resolveFfmpegPaths();
      expect(p.ffmpeg).toBe('/custom/ffmpeg');
      expect(p.ffprobe).toBe('/custom/ffprobe');
    } finally {
      delete process.env.DORK_DROP_AI_FFMPEG;
      delete process.env.DORK_DROP_AI_FFPROBE;
    }
  });
});

// ---- End-to-end deconstruction on a synthetic video (needs ffmpeg) ----

const HAVE_FFMPEG = await ffmpegAvailable();

function makeSyntheticVideo(dir) {
  // red 0-1s, hard cut, green 1-1.5s, 0.5s dissolve, blue 1.5-2.5s + audio tone.
  const out = path.join(dir, 'synth.mp4');
  execFileSync(resolveFfmpegPaths().ffmpeg, [
    '-hide_banner', '-nostats', '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=30:d=1',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=30:d=1',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=30:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0,settb=AVTB,fps=30,format=yuv420p[c];' +
      '[2:v]settb=AVTB,fps=30,format=yuv420p[b];' +
      '[c][b]xfade=transition=fade:duration=0.5:offset=1.5,format=yuv420p[v]',
    '-map', '[v]', '-map', '3:a',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac',
    '-shortest', out,
  ], { timeout: 120000 });
  return out;
}

describe('deconstructReference (e2e)', () => {
  it.runIf(HAVE_FFMPEG)('deconstructs shots, transitions, look, audio and registers assets', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-ref-e2e-'));
    const video = makeSyntheticVideo(dir);
    const dataDir = path.join(dir, 'data');
    const store = createAssetStore({ dataDir: path.join(dir, 'assets') });
    await store.ready();

    const { dna, assets } = await deconstructReference(video, {
      name: 'synth test',
      dataDir,
      assetStore: store,
    });

    // Shots: red | green | blue (dissolve sits between green and blue).
    expect(dna.shots.length).toBeGreaterThanOrEqual(3);
    expect(dna.duration).toBeCloseTo(2.5, 0);
    // Transitions: a hard cut and a dissolve.
    const types = dna.transitions.map((t) => t.type);
    expect(types).toContain('cut');
    expect(types).toContain('dissolve');
    const dissolve = dna.transitions.find((t) => t.type === 'dissolve');
    expect(dissolve.premiereEquivalent).toBe('Cross Dissolve');
    expect(dissolve.durationFrames).toBeGreaterThan(2);
    // Pacing stats are sane.
    expect(dna.pacing.shotCount).toBe(dna.shots.length);
    expect(dna.pacing.cutsPerMinute).toBeGreaterThan(0);
    // Look LUT embedded in the .drop bundle; materializes to .cube on demand.
    expect(dna.format).toBe('drop');
    expect(dna.look.lutSize).toBe(33);
    expect(typeof dna.look.lutData).toBe('string');
    expect(dna.look.lutData.length).toBeGreaterThan(1000);
    const { materializeLut } = await import('@drop-ai/reference');
    const cubePath = materializeLut(dataDir, dna.slug);
    expect(existsSync(cubePath)).toBe(true);
    const cube = readFileSync(cubePath, 'utf8');
    expect(cube).toContain('LUT_3D_SIZE 33');
    expect(cube.split('\n').filter((l) => /^\d/.test(l.trim()))).toHaveLength(33 ** 3);
    // Audio analyzed (segments kept, no MP3 stored).
    expect(dna.audio).not.toBeNull();
    expect(dna.audio.hasAudio).toBe(true);
    expect(Array.isArray(dna.audio.segments)).toBe(true);
    expect(dna.audio.file).toBeUndefined();
    // Single bundle asset registered with reference tags.
    expect(assets.bundle).toBeTruthy();
    const bundleAsset = store.get(assets.bundle);
    expect(bundleAsset.tags).toContain('reference:synth-test');
    expect(bundleAsset.tags).toContain('drop');
    const found = store.search('synth-test bundle', { topK: 5 });
    expect(found.length).toBeGreaterThan(0);
    // Apply guide exists for the agent.
    expect(dna.applyGuide.length).toBeGreaterThan(3);
  }, 180000);

  it.runIf(HAVE_FFMPEG)('rejects a missing video', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-ref-e2e-'));
    await expect(
      deconstructReference(path.join(dir, 'nope.mp4'), { dataDir: dir })
    ).rejects.toThrow(/not found/);
  });
});

describe('reference DNA listing', () => {
  it('listReferences and getReferenceDna round-trip a .drop bundle (and legacy dir)', async () => {
    const { listReferences, getReferenceDna } = await import('@drop-ai/reference');
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-ref-list-'));
    mkdirSync(path.join(dir, 'references'), { recursive: true });
    // New .drop format
    const slug = 'my-test';
    const drop = { format: 'drop', formatVersion: 1, slug, name: 'My Test', duration: 12.5, shots: [{}, {}], createdAt: '2026-01-01' };
    writeFileSync(path.join(dir, 'references', `${slug}.drop`), JSON.stringify(drop));
    // Legacy directory format
    const legSlug = 'legacy-test';
    const legDir = path.join(dir, 'references', legSlug);
    mkdirSync(legDir, { recursive: true });
    writeFileSync(path.join(legDir, `${legSlug}-dna.json`), JSON.stringify({ slug: legSlug, name: 'Legacy', duration: 5, shots: [{}] }));

    const list = listReferences(dir);
    expect(list).toHaveLength(2);
    const bySlug = Object.fromEntries(list.map((r) => [r.slug, r]));
    expect(bySlug[slug].format).toBe('drop');
    expect(bySlug[slug].shots).toBe(2);
    expect(bySlug[legSlug].format).toBe('legacy');

    const loaded = getReferenceDna(dir, slug);
    expect(loaded.name).toBe('My Test');
    expect(loaded.format).toBe('drop');
    const loadedLegacy = getReferenceDna(dir, legSlug);
    expect(loadedLegacy.name).toBe('Legacy');
  });

  it('listReferences returns [] for a missing dir; getReferenceDna throws for unknown slug', async () => {
    const { listReferences, getReferenceDna } = await import('@drop-ai/reference');
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-ref-empty-'));
    expect(listReferences(dir)).toEqual([]);
    expect(() => getReferenceDna(dir, 'nope')).toThrow(/no reference found/);
  });

  it('deleteReference removes .drop and legacy dirs; throws for unknown slug', async () => {
    const { deleteReference, listReferences } = await import('@drop-ai/reference');
    const dir = mkdtempSync(path.join(tmpdir(), 'dropai-ref-del-'));
    mkdirSync(path.join(dir, 'references'), { recursive: true });
    // .drop bundle
    const slug = 'to-delete';
    writeFileSync(
      path.join(dir, 'references', `${slug}.drop`),
      JSON.stringify({ format: 'drop', slug, name: 'X', shots: [], duration: 1 })
    );
    // legacy dir
    const legSlug = 'to-delete-legacy';
    const legDir = path.join(dir, 'references', legSlug);
    mkdirSync(legDir, { recursive: true });
    writeFileSync(path.join(legDir, `${legSlug}-dna.json`), JSON.stringify({ slug: legSlug, name: 'Y', shots: [], duration: 1 }));
    expect(listReferences(dir)).toHaveLength(2);
    const res = deleteReference(dir, slug);
    expect(res.deleted).toBe(true);
    expect(res.format).toBe('drop');
    const resLeg = deleteReference(dir, legSlug);
    expect(resLeg.format).toBe('legacy');
    expect(listReferences(dir)).toEqual([]);
    expect(() => deleteReference(dir, slug)).toThrow(/no reference found/);
  });
});

describe('drop bundle LUT', () => {
  it('bakeLutLattice round-trips through base64 and materializes a .cube', async () => {
    const mod = await import('@drop-ai/reference');
    const { bakeLutLattice, latticeToBase64, latticeFromBase64, writeCubeFromLattice } = mod;
    // Minimal fake look: identity curves, no tint, saturation 1
    const ident = (x) => x;
    const look = { curves: { r: ident, g: ident, b: ident }, tint: [1, 1, 1], saturation: 1 };
    const lattice = bakeLutLattice(look, 5);
    expect(lattice.length).toBe(5 * 5 * 5 * 3);
    const b64 = latticeToBase64(lattice);
    const back = latticeFromBase64(b64, 5);
    expect(back.length).toBe(lattice.length);
    expect(back[0]).toBeCloseTo(lattice[0], 5);
    const dir = (await import('node:os')).tmpdir();
    const { join } = await import('node:path');
    const out = join(dir, `test-lut-${Date.now()}.cube`);
    writeCubeFromLattice(back, 5, out, { title: 'test' });
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('LUT_3D_SIZE 5');
    expect(text.split('\n').length).toBeGreaterThan(125);
  });

  it('materializeLut writes a .cube from a .drop bundle', async () => {
    const mod = await import('@drop-ai/reference');
    const { materializeLut, bakeLutLattice, latticeToBase64 } = mod;
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
    const ident = (x) => x;
    const lattice = bakeLutLattice({ curves: { r: ident, g: ident, b: ident }, tint: [1, 1, 1], saturation: 1 }, 4);
    const dir = mkdtempSync(join(tmpdir(), 'dropai-mat-'));
    mkdirSync(join(dir, 'references'), { recursive: true });
    writeFileSync(
      join(dir, 'references', 'mat-test.drop'),
      JSON.stringify({ format: 'drop', slug: 'mat-test', name: 'M', shots: [], look: { lutSize: 4, lutData: latticeToBase64(lattice) } })
    );
    const cubePath = materializeLut(dir, 'mat-test');
    expect(existsSync(cubePath)).toBe(true);
    expect(cubePath.endsWith('.cube')).toBe(true);
  });
});
