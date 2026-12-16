// Drop AI — MCP handler tests for the one-click edit tools
// (plugins/premiere/mcp/edit-tools.js): silence_detect, silence_ripple_delete,
// reframe_apply, lut_apply, transcribe_sequence, captions_create,
// transitions_apply.
// Copyright by Dork Industry.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerEditTools,
  createEditTools,
} from '../plugins/premiere/mcp/edit-tools.js';
import {
  mapSpansToTimeline,
  mapWordsToTimeline,
} from '../packages/reference/index.js';

let tmpDir;
let lutDir;
let handlers;
let defs;
const seenJsx = [];
const rendered = [];
const materialized = [];

const SOURCES = [
  {
    trackIndex: 0,
    clipName: 'VO',
    mediaPath: '/v/vo.wav',
    startSec: 10,
    inPointSec: 2,
    durationSec: 20,
  },
];

const RESPONSES = [
  ['__dropai.getAudioClipSources()', JSON.stringify({ sources: SOURCES })],
  [
    '__dropai.silenceRippleDelete(',
    JSON.stringify({
      ok: true,
      spansProcessed: 1,
      clipsRazored: 2,
      clipsRemoved: 1,
      clipsShifted: 1,
      note: 'done',
    }),
  ],
  [
    '__dropai.applyAutoReframe(',
    JSON.stringify({
      results: [{ clip: 'c1', track: 0, applied: true }],
      sequenceFrameSize: { width: 1920, height: 1080 },
      sequenceSettingsWritable: false,
      honestNote: 'Changing the sequence itself to vertical is NOT scriptable via ExtendScript.',
    }),
  ],
  [
    '__dropai.applyLutToClips(',
    JSON.stringify({
      lookName: 'TestLook',
      results: [{ clip: 'c1', track: 0, lookApplied: true }],
      note: 'restart Premiere if missing',
    }),
  ],
  ['__dropai.importAndInsertOnTrack(', JSON.stringify({ ok: true })],
  [
    '__dropai.listTimelineClips()',
    JSON.stringify({
      tracks: [
        {
          type: 'video',
          index: 0,
          clips: [
            { name: 'a', endTicks: '100' },
            { name: 'b', endTicks: '200' },
          ],
        },
      ],
    }),
  ],
  ['__dropai.getPlayheadTicks()', JSON.stringify({ ticks: '500' })],
  [
    '__dropai.addVideoTransition(',
    JSON.stringify({
      ok: true,
      transition: 'Dip to Black',
      durationTicks: '101606400000',
      track: 1,
      clip: 0,
      transitionsBefore: 0,
      transitionsAfter: 1,
      verified: true,
    }),
  ],
  [
    '__dropai.addAudioCrossfade(',
    JSON.stringify({
      ok: true,
      transition: 'Constant Power',
      duration: '0.04',
      track: 0,
      clip: 0,
      transitionsBefore: 0,
      transitionsAfter: 1,
      verified: true,
    }),
  ],
  [
    '__dropai.autoReframeSequenceNative(',
    JSON.stringify({
      ok: true,
      method: 'autoReframeSequence',
      originalSequenceName: 'Seq1',
      newSequenceName: 'Seq1 reframed',
      aspect: { numerator: 9, denominator: 16 },
      motionPreset: 'default',
      requestedFrameSize: { width: 608, height: 1080 },
      actualFrameSize: { width: 608, height: 1080 },
      frameSizeChanged: true,
      rescaledClips: [],
      analysisState: 'done',
      analysisFlag: 'autoReframeAnalysisDone',
      note: '',
    }),
  ],
];

function makeRelay() {
  return {
    exec: async (jsx) => {
      seenJsx.push(jsx);
      for (const [substr, result] of RESPONSES) {
        if (jsx.includes(substr)) return result;
      }
      throw new Error('unexpected JSX: ' + jsx.slice(0, 100));
    },
  };
}

const fakeReferenceMod = {
  detectSilence: async () => [{ start: 3, end: 5 }],
  mapSpansToTimeline,
  mapWordsToTimeline,
  transcribeVideo: async () => ({ words: [{ text: 'hello', start: 2.5, end: 3.0 }] }),
  whisperAvailable: () => true,
  materializeLut: (dataDir, slug) => {
    materialized.push(slug);
    const fp = path.join(tmpDir, `${slug}.cube`);
    fs.writeFileSync(fp, 'fake cube');
    return fp;
  },
};

const fakeHyperframes = {
  renderCaptions: async (words, style, outPath, opts) => {
    rendered.push({ wordCount: words.length, outPath, opts });
  },
};

function makeStore({ withTransition = true } = {}) {
  return {
    resolve: (q) =>
      withTransition && q === 'whip-pan'
        ? { name: 'Whip Pan', path: '/t/whip.mp4', type: 'video', tags: ['transition'] }
        : null,
    search: () => [],
    add: async () => ({ id: 'a_1' }),
  };
}

const envelope = async (name, args) =>
  JSON.parse((await handlers[name](args)).content[0].text);

function register(deps) {
  const captured = {};
  registerEditTools(
    { registerTool: (name, def, handler) => { captured[name] = handler; } },
    makeRelay(),
    deps
  );
  return captured;
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-edittools-'));
  lutDir = path.join(tmpDir, 'luts');
  fs.mkdirSync(lutDir, { recursive: true });
  process.env.DORK_DROP_AI_LUT_DIR = lutDir;
  defs = createEditTools(makeRelay(), {});
  handlers = register({
    referenceMod: fakeReferenceMod,
    hyperframes: fakeHyperframes,
    assetStore: makeStore(),
    dataDir: path.join(tmpDir, 'data'),
  });
});

afterAll(() => {
  delete process.env.DORK_DROP_AI_LUT_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('edit tool registration', () => {
  it('registers the 12 one-click tools with {feature}_{action} names', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'captions_create',
      'captions_mogrt_create',
      'lut_apply',
      'reframe_apply',
      'roughcut_apply',
      'roughcut_discard',
      'roughcut_preview',
      'roughcut_toggle',
      'silence_detect',
      'silence_ripple_delete',
      'transcribe_sequence',
      'transitions_apply',
    ]);
  });

  it('lut_apply requires exactly one of cubePath / referenceSlug', () => {
    const lutDef = defs.find((d) => d.name === 'lut_apply');
    expect(() => lutDef.inputSchema.parse({})).toThrow(/exactly one/);
    expect(() => lutDef.inputSchema.parse({ cubePath: '/a.cube', referenceSlug: 'x' })).toThrow(
      /exactly one/
    );
    expect(() => lutDef.inputSchema.parse({ cubePath: '/a.cube' })).not.toThrow();
  });
});

describe('silence_detect', () => {
  it('maps ffmpeg spans to timeline seconds', async () => {
    const out = await envelope('silence_detect', {});
    // source span [3,5], inPoint 2, timeline start 10 -> [11,13]
    expect(out.spans).toHaveLength(1);
    expect(out.spans[0].start).toBeCloseTo(11, 3);
    expect(out.spans[0].end).toBeCloseTo(13, 3);
    expect(out.totalSilenceSec).toBeCloseTo(2, 3);
    expect(out.clipsAnalyzed).toBe(1);
  });

  it('surfaces per-file detection errors without failing the tool', async () => {
    const bad = {
      ...fakeReferenceMod,
      detectSilence: async () => { throw new Error('ffmpeg boom'); },
    };
    const h = register({ referenceMod: bad, dataDir: tmpDir });
    const out = JSON.parse((await h['silence_detect']({})).content[0].text);
    expect(out.spans).toEqual([]);
    expect(out.perFile['/v/vo.wav'].error).toMatch(/ffmpeg boom/);
  });
});

describe('silence_ripple_delete', () => {
  it('dryRun reports spans without touching the timeline', async () => {
    seenJsx.length = 0;
    const out = await envelope('silence_ripple_delete', { dryRun: true });
    expect(out.dryRun).toBe(true);
    expect(out.spans).toHaveLength(1);
    expect(seenJsx.some((j) => j.includes('silenceRippleDelete('))).toBe(false);
  });

  it('applies the ripple delete and returns honest counts', async () => {
    seenJsx.length = 0;
    const out = await envelope('silence_ripple_delete', {});
    expect(out.ok).toBe(true);
    expect(out.spansProcessed).toBe(1);
    expect(out.clipsRemoved).toBe(1);
    expect(out.clipsShifted).toBe(1);
    const jsx = seenJsx.find((j) => j.includes('silenceRippleDelete('));
    expect(jsx).toContain('"start":11');
  });

  it('reports no-op when nothing is silent', async () => {
    const quiet = { ...fakeReferenceMod, detectSilence: async () => [] };
    const h = register({ referenceMod: quiet, dataDir: tmpDir });
    const out = JSON.parse((await h['silence_ripple_delete']({})).content[0].text);
    expect(out.ok).toBe(true);
    expect(out.spansRemoved).toBe(0);
  });
});

describe('reframe_apply', () => {
  it('applies the effect and always returns the honest sequence note', async () => {
    const out = await envelope('reframe_apply', {});
    expect(out.clipsApplied).toBe(1);
    expect(out.sequenceSettingsWritable).toBe(false);
    expect(out.honestNote).toMatch(/NOT scriptable via ExtendScript/);
    expect(seenJsx.some((j) => j.includes('__dropai.applyAutoReframe("all")'))).toBe(true);
  });

  it('passes clip names through when provided', async () => {
    seenJsx.length = 0;
    await envelope('reframe_apply', { clipNames: ['Intro'] });
    expect(
      seenJsx.some((j) => j.includes('__dropai.applyAutoReframe(["Intro"])'))
    ).toBe(true);
  });
});

describe('reframe_apply sequence mode (Phase C step 10)', () => {
  it('calls the native sequence reframe and reports size + analysis state', async () => {
    const out = await envelope('reframe_apply', { mode: 'sequence', numerator: 9, denominator: 16 });
    expect(out.mode).toBe('sequence');
    expect(out.newSequenceName).toBe('Seq1 reframed');
    expect(out.requestedFrameSize).toEqual({ width: 608, height: 1080 });
    expect(out.actualFrameSize).toEqual({ width: 608, height: 1080 });
    expect(out.frameSizeChanged).toBe(true);
    expect(out.analysisState).toBe('done');
    expect(seenJsx.some((j) => j.includes('__dropai.autoReframeSequenceNative('))).toBe(true);
  });

  it('effect mode is unchanged by default', async () => {
    const out = await envelope('reframe_apply', {});
    expect(out.clipsApplied).toBe(1);
    expect(out.sequenceSettingsWritable).toBe(false);
  });
});

describe('silence tightness (Phase C step 6)', () => {
  it('tightness overrides detection params with Drop AI\'s table', async () => {
    seenJsx.length = 0;
    const out = await envelope('silence_detect', { tightness: 'tight' });
    expect(out.tightness).toBe('tight');
    expect(out.tightnessTable).toEqual({ minSilenceSec: 0.5, noiseDb: -28, breathMaxSec: 0.25 });
    expect(out.spans).toHaveLength(1);
  });

  it('ripple delete with tightness classifies spans before deleting', async () => {
    const out = await envelope('silence_ripple_delete', { tightness: 'medium', dryRun: true });
    expect(out.tightness).toBe('medium');
    expect(out.cutPlan.cutCount).toBe(1);
    expect(out.spans).toHaveLength(1);
  });
});

describe('lut_apply', () => {
  it('installs the .cube and applies the Look to all clips', async () => {
    const cube = path.join(tmpDir, 'look.cube');
    fs.writeFileSync(cube, 'fake cube');
    const out = await envelope('lut_apply', { cubePath: cube });
    expect(out.lookName).toBe('TestLook');
    expect(out.clipsApplied).toEqual(['c1']);
    expect(out.lutInstalled).toBe(path.join(lutDir, 'look.cube'));
    expect(fs.existsSync(path.join(lutDir, 'look.cube'))).toBe(true);
  });

  it('materializes the LUT from a reference slug', async () => {
    materialized.length = 0;
    const out = await envelope('lut_apply', { referenceSlug: 'neon-night' });
    expect(materialized).toEqual(['neon-night']);
    expect(out.lookName).toBe('TestLook');
  });
});

describe('transcribe_sequence', () => {
  it('returns timeline-mapped words', async () => {
    const out = await envelope('transcribe_sequence', {});
    // word at source 2.5..3.0, inPoint 2, timeline start 10 -> 10.5..11
    expect(out.wordCount).toBe(1);
    expect(out.words[0]).toMatchObject({ text: 'hello', start: 10.5, end: 11 });
  });

  it('fails honestly when Whisper is unavailable', async () => {
    const noWhisper = { ...fakeReferenceMod, whisperAvailable: () => false };
    const h = register({ referenceMod: noWhisper, dataDir: tmpDir });
    const out = JSON.parse((await h['transcribe_sequence']({})).content[0].text);
    expect(out.error).toMatch(/Whisper model not bundled/);
  });
});

describe('captions_create', () => {
  it('renders, writes the SRT, and places the overlay on V2', async () => {
    rendered.length = 0;
    seenJsx.length = 0;
    const out = await envelope('captions_create', {});
    expect(out.placed).toBe(true);
    expect(out.wordCount).toBe(1);
    expect(out.webmPath.endsWith('.webm')).toBe(true);
    expect(fs.existsSync(out.srtPath)).toBe(true);
    expect(rendered).toHaveLength(1);
    expect(rendered[0].wordCount).toBe(1);
    const jsx = seenJsx.find((j) => j.includes('__dropai.importAndInsertOnTrack('));
    expect(jsx).toContain(', 1, "0")');
  });
});

describe('transitions_apply', () => {
  it('applies native NLE video transitions via the QE track form (Phase C step 13)', async () => {
    seenJsx.length = 0;
    for (const style of ['dip-to-black', 'dip-to-white', 'cross-dissolve']) {
      const out = await envelope('transitions_apply', { style });
      expect(out.verified).toBe(true);
      expect(out.mode).toBe('nle-video-track-form');
    }
    expect(seenJsx.some((j) => j.includes('__dropai.addVideoTransition(1, 0, "Dip to Black"'))).toBe(true);
  });

  it('applies audio crossfades via the QE clip form', async () => {
    const out = await envelope('transitions_apply', { style: 'audio-crossfade' });
    expect(out.verified).toBe(true);
    expect(out.mode).toBe('audio-clip-form');
    expect(out.transition).toBe('Constant Power');
  });

  it('surfaces an unknown QE transition name as a typed error, never a silent no-op', async () => {
    // Relay whose QE lookup refuses the name.
    const badRelay = {
      exec: async (jsx) => {
        if (jsx.includes('__dropai.addVideoTransition(')) {
          return JSON.stringify({ error: 'transition not found: Dip to Black', code: 'transition-not-found' });
        }
        throw new Error('unexpected JSX: ' + jsx.slice(0, 60));
      },
    };
    const map = {};
    for (const t of createEditTools(badRelay, { referenceMod: fakeReferenceMod, assetStore: makeStore(), dataDir: tmpDir })) {
      map[t.name] = t.handler;
    }
    const out = JSON.parse((await map['transitions_apply']({ style: 'dip-to-black' })).content[0].text);
    expect(out.error).toMatch(/transition-not-found/);
  });

  it('places overlay transitions at each V1 cut', async () => {
    seenJsx.length = 0;
    const out = await envelope('transitions_apply', { style: 'whip-pan' });
    expect(out.placed).toBe(1); // 2 clips -> 1 edit point
    expect(out.asset).toBe('Whip Pan');
    expect(seenJsx.filter((j) => j.includes('__dropai.importAndInsertOnTrack('))).toHaveLength(1);
  });

  it('fails honestly when no matching overlay asset exists', async () => {
    const h = register({
      referenceMod: fakeReferenceMod,
      assetStore: makeStore({ withTransition: false }),
      dataDir: tmpDir,
    });
    const out = JSON.parse(
      (await h['transitions_apply']({ style: 'whip-pan' })).content[0].text
    );
    expect(out.error).toMatch(/no transition overlay asset/);
  });
});
