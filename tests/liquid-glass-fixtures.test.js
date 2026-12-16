// Drop AI — real-fixture tests for the library work, using the boss's
// "@ELEVENPERCENT Liquid Glass Free Sample" preset pack
// (test-presets/liquid-glass/): 2 valid .mogrt files, 1 .aep.
// Copyright by Dork Industry.
//
// (a) .mogrt ingest -> type detection + Premiere-only hosts tagging;
//     .aep ingest -> tagged non-Premiere, never offered for place.
// (b) GIF preview generation prefers the .mogrt's embedded thumb.mp4.
// (c) One-click place ExtendScript string building handles the real
//     filenames (spaces, @, parentheses) with safe quoting.

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FIXTURE_DIR = path.resolve(
  __dirname,
  '../test-presets/liquid-glass/@ELEVENPERCENT Liquid Glass Free Sample'
);
const MOGRT_1 = path.join(FIXTURE_DIR, '@ELEVENPERCENT - Apple Glass 1.mogrt');
const MOGRT_2 = path.join(FIXTURE_DIR, '@ELEVENPERCENT - Apple Glass 1 (VERTICAL).mogrt');
const AEP = path.join(FIXTURE_DIR, '@ELEVENPERCENT - Apple Glass 1.aep');

let store, placeAsset, detectAssetType, deriveAssetHosts, ensureGifPreviews;
let extractMogrtThumb, builders, VM, premiereManifest;

beforeAll(async () => {
  const assets = await import('../packages/assets/store.js');
  store = assets.createAssetStore;
  detectAssetType = assets.detectAssetType;
  ({ placeAsset } = await import('../packages/assets/place.js'));
  ({ deriveAssetHosts } = await import('../packages/launcher/lib/library-client.js'));
  const previews = await import('../packages/launcher/panel-previews.js');
  ensureGifPreviews = previews.ensureGifPreviews;
  extractMogrtThumb = previews.__test.extractMogrtThumb;
  const jb = await import('../plugins/premiere/cep/js/jsx-builders.js');
  builders = jb.default || jb;
  const vm = await import('../plugins/premiere/cep/js/library-view-model.js');
  VM = vm.default || globalThis.DropAiLibraryViewModel;
  premiereManifest = JSON.parse(
    readFileSync(path.resolve(__dirname, '../plugins/premiere/plugin.json'), 'utf8')
  );
  for (const f of [MOGRT_1, MOGRT_2, AEP]) {
    expect(existsSync(f), `fixture exists: ${f}`).toBe(true);
  }
});

const PLUGINS = [{ manifest: premiereManifest }];

async function makeStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'lg-store-'));
  const s = store({ dataDir: dir });
  await s.ready();
  return s;
}

describe('liquid glass fixtures: type detection + catalog ingest', () => {
  it('detects .mogrt and .aep types from the real filenames', () => {
    expect(detectAssetType(MOGRT_1)).toBe('mogrt');
    expect(detectAssetType(MOGRT_2)).toBe('mogrt');
    expect(detectAssetType(AEP)).toBe('aep');
    expect(detectAssetType('/tmp/nothing.xyz')).toBe(null);
  });

  it('ingests both real .mogrt files into the asset catalog', async () => {
    const s = await makeStore();
    const a1 = s.add({ path: MOGRT_1, type: 'mogrt', name: 'Apple Glass 1' });
    const a2 = s.add({ path: MOGRT_2, type: 'mogrt', name: 'Apple Glass 1 (Vertical)' });
    expect(a1.type).toBe('mogrt');
    expect(a2.type).toBe('mogrt');
    expect(a1.path).toBe(MOGRT_1);
    // compatibleHosts tagging: Premiere-only
    expect(deriveAssetHosts(a1.type, PLUGINS)).toEqual(['premiere']);
    expect(deriveAssetHosts(a2.type, PLUGINS)).toEqual(['premiere']);
  });

  it('ingests the .aep as type aep and tags it non-Premiere (no hosts)', async () => {
    const s = await makeStore();
    const a = s.add({ path: AEP, type: 'aep', name: 'Apple Glass 1 (AE project)' });
    expect(a.type).toBe('aep');
    expect(deriveAssetHosts(a.type, PLUGINS)).toEqual([]);
  });

  it('rejects registering the .aep under the wrong type', async () => {
    const s = await makeStore();
    expect(() => s.add({ path: AEP, type: 'mogrt' })).toThrow(/requires one of/);
  });

  it('placeAsset refuses After Effects project files plainly', async () => {
    const s = await makeStore();
    const a = s.add({ path: AEP, type: 'aep' });
    await expect(
      placeAsset({ store: s, exec: async () => '{}', asset: a })
    ).rejects.toThrow(/After Effects project.*cannot be placed on a Premiere Pro timeline/);
  });

  it('panel card model offers no Place button for the .aep', () => {
    const aepCard = VM.cardModel({ id: 'a_x', name: 'AE project', type: 'aep', hosts: [] });
    expect(aepCard.action).toBe('none');
    expect(aepCard.actionLabel).toBe('Not for Premiere');
    const mogrtCard = VM.cardModel({ id: 'a_y', name: 'Glass', type: 'mogrt', hosts: ['premiere'] });
    expect(mogrtCard.action).toBe('place');
  });
});

describe('liquid glass fixtures: GIF preview from embedded .mogrt thumb', () => {
  it('extracts the embedded thumb.mp4 from the real 65MB .mogrt', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lg-thumb-'));
    const thumb = extractMogrtThumb(MOGRT_1, dir);
    expect(thumb).toBeTruthy();
    expect(thumb.endsWith('.mp4')).toBe(true);
    expect(existsSync(thumb)).toBe(true);
    // Valid MP4: starts with an ftyp box.
    const head = readFileSync(thumb).subarray(4, 8).toString('latin1');
    expect(head).toBe('ftyp');
  });

  it('renders a GIF preview from the embedded thumb via the real pipeline', async () => {
    let ffmpegOut;
    try {
      ffmpegOut = execFileSync('ffmpeg', ['-version'], { stdio: 'pipe' }).toString();
    } catch {
      return; // skip when ffmpeg is unavailable (same convention as other suites)
    }
    expect(ffmpegOut).toContain('ffmpeg version');
    const panelDir = mkdtempSync(path.join(tmpdir(), 'lg-panel-'));
    const out = await ensureGifPreviews({
      panelDir,
      assets: [{ id: 'lg1', path: MOGRT_1, type: 'mogrt' }],
      logger: null,
    });
    expect(out.has('lg1')).toBe(true);
    const gifPath = out.get('lg1');
    expect(gifPath.endsWith('.gif')).toBe(true);
    expect(existsSync(gifPath)).toBe(true);
    const magic = readFileSync(gifPath).subarray(0, 6).toString('latin1');
    expect(magic).toBe('GIF89a');
  }, 120000);
});

describe('liquid glass fixtures: ExtendScript quoting for real filenames', () => {
  // Windows-style path the panel would actually place.
  const WIN_PATH = 'D:\\DropAI\\assets\\@ELEVENPERCENT - Apple Glass 1.mogrt';

  it('builds a place JSX whose File() argument round-trips the real filename', () => {
    const jsx = builders.buildPlaceJsx(WIN_PATH);
    const m = jsx.match(/new File\((.*?)\);/);
    expect(m).toBeTruthy();
    expect(JSON.parse(m[1])).toBe(WIN_PATH); // spaces, @, parentheses survive
    expect(jsx).toContain('track.insertClip(items[0], t);');
  });

  it('escapes hostile paths (quotes, backslashes) in the error message literal', () => {
    const nasty = 'C:\\test\\"quoted"\\file\'s (2).mogrt';
    const jsx = builders.buildPlaceJsx(nasty);
    const m = jsx.match(/new File\((.*?)\);/);
    expect(JSON.parse(m[1])).toBe(nasty);
    // The double-quoted error literal must not contain a bare quote or a
    // lone backslash: every " and \ in the escaped output is escaped.
    const esc = builders.escapeJsDoubleQuoted(nasty);
    expect(/(?<!\\)"/.test(esc)).toBe(false);
    expect(esc).toContain('\\"quoted\\"');
  });
});
