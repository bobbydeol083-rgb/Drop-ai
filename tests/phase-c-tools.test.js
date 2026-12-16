// Drop AI — MCP handler tests for the Phase C tools
// (plugins/premiere/mcp/phase-c-tools.js). The relay is faked
// (substring dispatch on the JSX); the real JSX contract is covered
// by tests/premiere-lib-phase-c.test.js. No Premiere on this VM.
// Copyright by Dork Industry.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPhaseCTools, registerPhaseCTools } from '../plugins/premiere/mcp/phase-c-tools.js';
import { createEditTools } from '../plugins/premiere/mcp/edit-tools.js';
import { createTranscriptStore } from '../plugins/premiere/mcp/transcript-store.js';
import { mapSpansToTimeline } from '../packages/reference/index.js';

const TPS = 254016000000;
const seenJsx = [];
let handlers;
let tmpDir;
let pngPath;

const SOURCES = [
  { trackIndex: 0, clipName: 'VO', mediaPath: '/v/vo.wav', startSec: 10, inPointSec: 2, durationSec: 20 },
];

function jsxArg(jsx, prefix) {
  const i = jsx.indexOf(prefix);
  const start = i + prefix.length;
  return JSON.parse(jsx.slice(start, jsx.lastIndexOf(')')));
}

// Parse the FIRST JSON value after a prefix (for two-argument calls
// like applyZooms(moments, opts)): scan with bracket depth + string
// awareness instead of slicing to the last paren.
function jsxFirstArg(jsx, prefix) {
  const i = jsx.indexOf(prefix);
  let p = i + prefix.length;
  while (jsx[p] === ' ') p += 1;
  const open = jsx[p];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = p; j < jsx.length; j++) {
    const ch = jsx[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return JSON.parse(jsx.slice(p, j + 1));
    }
  }
  throw new Error('could not parse first JSX arg');
}

// Stateful canned JSX behaviour (zoom wipe tracking, stack dedupe).
function makeRelay({ verifyLanded = true } = {}) {
  const state = { zoomsApplied: false, stacksApplied: new Set() };
  return {
    state,
    exec: async (jsx) => {
      seenJsx.push(jsx);
      if (jsx.includes('__dropai.getAudioClipSources()')) {
        return JSON.stringify({ sources: SOURCES });
      }
      if (jsx.includes('__dropai.previewCutPlan(')) {
        const plan = jsxArg(jsx, '__dropai.previewCutPlan(');
        const cuts = plan.segments.filter((s) => s.action === 'cut');
        return JSON.stringify({
          ok: true,
          runId: 'roughcut-9',
          state: 'preview',
          disabledSpans: cuts.map((s) => ({ id: s.id, startMs: s.startMs, endMs: s.endMs, state: 'disabled' })),
          protectedSkipped: [],
          disableMechanism: 'run-record',
          durationBeforeSec: 20,
          durationAfterSec: 20,
        });
      }
      if (jsx.includes('__dropai.buildSelectsSequence(')) {
        const plan = jsxArg(jsx, '__dropai.buildSelectsSequence(');
        return JSON.stringify({
          ok: true,
          sequenceName: plan.sequenceName,
          placed: plan.items.map((it, i) => ({ index: i, sourcePath: it.sourcePath })),
          skipped: [],
          totalDurationSec: 5,
        });
      }
      if (jsx.includes('__dropai.placeSelectsAtMarkers(')) {
        return JSON.stringify({ ok: true, track: 1, trackAdded: true, placed: [{ index: 0 }, { index: 1 }], skipped: [] });
      }
      if (jsx.includes('__dropai.getPlayheadTicks()')) {
        return JSON.stringify({ ticks: '0' });
      }
      if (jsx.includes('__dropai.importMedia(')) {
        return JSON.stringify({ imported: 1, errors: [] });
      }
      if (jsx.includes('__dropai.verifyClipAt(')) {
        const m = jsx.match(/verifyClipAt\("(\w+)", (\d+), "(\d+)"\)/);
        return JSON.stringify({
          landed: verifyLanded,
          trackType: m ? m[1] : 'audio',
          track: m ? Number(m[2]) : 0,
          clipName: 'placed.mp3',
          startTicks: m ? m[3] : '0',
          verification: 'exact-start',
        });
      }
      if (jsx.includes('__dropai.insertClip(')) {
        return JSON.stringify({ ok: true, clipName: 'placed.mp3' });
      }
      if (jsx.includes('__dropai.trimClipToEnd(')) {
        const m = jsx.match(/trimClipToEnd\("(\w+)", (\d+), "(\d+)", "(\d+)"\)/);
        return JSON.stringify({ ok: true, trimmed: true, method: 'outPoint', endTicks: m ? m[4] : '0', verified: true });
      }
      if (jsx.includes('__dropai.placeImageAtPlayhead(')) {
        return JSON.stringify({
          ok: true, placed: true, track: 2, trackAdded: true, clipName: 'paste.png',
          startTicks: '0', endTicks: String(3 * TPS), durationSec: 3,
          scaleApplied: false, scaleMethod: 'none', trimmed: true, verification: 'exact-start',
          note: 'Scale-to-frame-size is not exposed on this build.',
        });
      }
      if (jsx.includes('__dropai.applyZooms(')) {
        const moments = jsxFirstArg(jsx, '__dropai.applyZooms(');
        const wiped = state.zoomsApplied ? moments.length : 0;
        state.zoomsApplied = true;
        return JSON.stringify({
          ok: true, track: 2, trackAdded: true, wipedFromStore: wiped, wipedByName: 0,
          coverScale: 100, scalePercent: 115, peakScale: 115,
          applied: moments.map((mm, i) => ({ index: i, startSec: mm.startSec, endSec: mm.endSec, peakScale: 115, keyframesWritten: 4, keyframesExpected: 4 })),
          skipped: [],
        });
      }
      if (jsx.includes('__dropai.removeZooms()')) {
        const removed = state.zoomsApplied ? 1 : 0;
        state.zoomsApplied = false;
        return JSON.stringify({ ok: true, removedFromStore: removed, removedByName: 0, removed });
      }
      if (jsx.includes('__dropai.applyEffectStack(')) {
        const stack = jsxFirstArg(jsx, '__dropai.applyEffectStack(');
        const dup = state.stacksApplied.has(stack.name);
        state.stacksApplied.add(stack.name);
        return JSON.stringify({
          ok: true, stack: stack.name, track: 0, clipIndex: 0, isAdjustment: false,
          clipStartSec: 10, clipEndSec: 12, intro: false, settleSec: 0.5,
          effects: stack.effects.map((fx) => ({ displayName: fx.displayName, added: !dup, updated: dup, values: [], keyframes: [], droppedKeys: 0 })),
          duplicatesSkipped: dup ? stack.effects.length : 0,
          droppedKeys: 0,
        });
      }
      throw new Error('unexpected JSX: ' + jsx.slice(0, 100));
    },
  };
}

const fakeReferenceMod = {
  detectSilence: async () => [{ start: 3, end: 5 }],
  mapSpansToTimeline,
  whisperAvailable: () => true,
};

function makeStore() {
  return {
    resolve: (q) => {
      if (q === 'sfx-boom') return { id: 's1', name: 'boom.mp3', path: '/lib/boom.mp3', type: 'audio' };
      if (q === 'music-bed') return { id: 'm1', name: 'bed.mp3', path: '/lib/bed.mp3', type: 'audio', durationSec: 10 };
      return null;
    },
    search: () => [],
    add: async () => ({ id: 'a_1' }),
  };
}

const FILLER_WORDS = [
  { text: 'Hello', start: 0, end: 0.4 },
  { text: 'um', start: 0.5, end: 0.8 },
  { text: 'world', start: 1.2, end: 1.6 },
];

const envelope = async (name, args) =>
  JSON.parse((await handlers[name](args)).content[0].text);

function register(relay, extraDeps = {}) {
  const captured = {};
  registerPhaseCTools(
    { registerTool: (name, def, handler) => { captured[name] = handler; } },
    relay,
    {
      referenceMod: fakeReferenceMod,
      assetStore: makeStore(),
      transcriptStore: createTranscriptStore(),
      dataDir: tmpDir,
      ...extraDeps,
    }
  );
  return captured;
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-phasec-'));
  pngPath = path.join(tmpDir, 'paste.png');
  fs.writeFileSync(pngPath, 'fake-png');
  const store = createTranscriptStore();
  store.save('tx-fillers', FILLER_WORDS);
  handlers = register(makeRelay(), { transcriptStore: store });
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('phase-c registration', () => {
  it('registers the 13 Phase C tools', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'broll_place_at_markers',
      'broll_selects',
      'effect_stack_apply',
      'filler_detect',
      'filler_preview',
      'intro_apply',
      'music_fill',
      'paste_image_place',
      'sfx_place',
      'silence_preview',
      'zooms_apply',
      'zooms_detect',
      'zooms_remove',
    ]);
    expect(createPhaseCTools(makeRelay(), {}).map((t) => t.name)).toHaveLength(13);
  });
});

describe('silence_preview (step 6)', () => {
  it('feeds tightness-classified spans to preview exactly', async () => {
    seenJsx.length = 0;
    const out = await envelope('silence_preview', { tightness: 'medium' });
    expect(out.ok).toBe(true);
    expect(out.runId).toBe('roughcut-9');
    expect(out.tightness).toBe('medium');
    expect(out.cutCount).toBe(1);
    // Raw [11,13] with 0.15s keep-pause -> [11.15, 12.85].
    const previewJsx = seenJsx.find((j) => j.includes('__dropai.previewCutPlan('));
    expect(previewJsx).toContain('"startMs":11150');
    expect(previewJsx).toContain('"endMs":12850');
    expect(out.disabledSpans).toEqual([
      { id: 'silence-1', startMs: 11150, endMs: 12850, state: 'disabled' },
    ]);
  });

  it('zero cuttable silence errors without calling preview', async () => {
    const quiet = { ...fakeReferenceMod, detectSilence: async () => [] };
    const h = register(makeRelay(), { referenceMod: quiet, transcriptStore: createTranscriptStore() });
    seenJsx.length = 0;
    const out = JSON.parse((await h['silence_preview']({ tightness: 'tight' })).content[0].text);
    expect(out.error).toMatch(/no cuttable silence/);
    expect(seenJsx.some((j) => j.includes('previewCutPlan'))).toBe(false);
  });
});

describe('filler tools (step 7)', () => {
  it('filler_detect reports spans and a cut plan without touching the timeline', async () => {
    seenJsx.length = 0;
    const out = await envelope('filler_detect', { transcriptId: 'tx-fillers' });
    expect(out.spans).toEqual([{ start: 0.5, end: 0.8, text: 'um', words: ['um'] }]);
    expect(out.cutPlan.segments).toEqual([{ id: 'filler-1', startMs: 500, endMs: 800, action: 'cut' }]);
    expect(seenJsx).toHaveLength(0);
  });

  it('filler_preview disables exactly the filler spans', async () => {
    const out = await envelope('filler_preview', { transcriptId: 'tx-fillers' });
    expect(out.ok).toBe(true);
    expect(out.disabledSpans.map((s) => s.id)).toEqual(['filler-1']);
    expect(out.disabledSpans[0]).toMatchObject({ startMs: 500, endMs: 800 });
  });

  it('a transcript with no fillers errors as zero-change', async () => {
    const store = createTranscriptStore();
    store.save('tx-clean', [{ text: 'Hello', start: 0, end: 0.4 }]);
    const h = register(makeRelay(), { transcriptStore: store });
    const out = JSON.parse((await h['filler_preview']({ transcriptId: 'tx-clean' })).content[0].text);
    expect(out.error).toMatch(/no filler words found/);
  });
});

describe('broll tools (step 8)', () => {
  it('builds selects from steady ranges + quick fractions, reporting skips', async () => {
    const samples = [];
    for (let t = 0; t <= 10; t += 0.5) {
      samples.push({ t, diff: t >= 2 && t <= 8 ? 5 : 50 });
    }
    const out = await envelope('broll_selects', {
      clips: [
        { sourcePath: '/v/steady.mp4', steadySamples: samples },
        { sourcePath: '/v/shaky.mp4', steadySamples: [{ t: 0, diff: 60 }] },
        { sourcePath: '/v/talking.mp4', durationSec: 10 },
      ],
      sequenceName: 'Test Selects',
    });
    expect(out.ok).toBe(true);
    expect(out.sequenceName).toBe('Test Selects');
    expect(out.placed).toHaveLength(2);
    expect(out.skipped.map((s) => s.sourcePath)).toContain('/v/shaky.mp4');
  });

  it('an all-skipped build errors before any JSX runs', async () => {
    seenJsx.length = 0;
    const out = await envelope('broll_selects', {
      clips: [{ sourcePath: '/v/shaky.mp4', steadySamples: [{ t: 0, diff: 60 }] }],
    });
    expect(out.error).toMatch(/no selects could be built/);
    expect(seenJsx.some((j) => j.includes('buildSelectsSequence'))).toBe(false);
  });

  it('place at markers lands on an empty/top track', async () => {
    const out = await envelope('broll_place_at_markers', {
      markers: [{ timeSec: 5 }, { timeSec: 12 }],
      items: [
        { sourcePath: '/v/a.mp4', startSec: 2, endSec: 5 },
        { sourcePath: '/v/b.mp4', startSec: 0, endSec: 3 },
      ],
    });
    expect(out.ok).toBe(true);
    expect(out.track).toBe(1);
    expect(out.placed).toHaveLength(2);
  });
});

describe('sfx / music / paste image hardening (step 9)', () => {
  it('sfx_place verifies the landing and records undo', async () => {
    const out = await envelope('sfx_place', { asset: 'sfx-boom', positionTicks: '500' });
    expect(out.ok).toBe(true);
    expect(out.placements).toHaveLength(1);
    expect(out.placements[0].verified).toBe(true);
    expect(out.placements[0].undo.jsx).toContain('__dropai.removeClipAt("audio", 0, "500")');
  });

  it('sfx_place multi-time variant places at every time', async () => {
    const out = await envelope('sfx_place', { asset: 'sfx-boom', timesTicks: ['100', '200', '300'] });
    expect(out.placements).toHaveLength(3);
  });

  it('an unverified landing fails instead of being hidden', async () => {
    const h = register(makeRelay({ verifyLanded: false }), { transcriptStore: createTranscriptStore() });
    const out = JSON.parse((await h['sfx_place']({ asset: 'sfx-boom', positionTicks: '500' })).content[0].text);
    expect(out.error).toMatch(/could not be verified/);
  });

  it('music_fill loops and trims to the target end exactly', async () => {
    seenJsx.length = 0;
    const out = await envelope('music_fill', { asset: 'music-bed', targetDurationSec: 25, startSec: 0 });
    expect(out.ok).toBe(true);
    expect(out.loops).toBe(3);
    expect(out.placements).toHaveLength(3);
    expect(out.overrunSec).toBe(5);
    expect(out.endSec).toBe(25);
    expect(out.endTicks).toBe(String(25 * TPS));
    expect(out.trimmed.trimmed).toBe(true);
    expect(seenJsx.some((j) => j.includes('__dropai.trimClipToEnd('))).toBe(true);
  });

  it('music_fill with an exact multiple needs no trim', async () => {
    seenJsx.length = 0;
    const out = await envelope('music_fill', { asset: 'music-bed', targetDurationSec: 20, startSec: 0 });
    expect(out.ok).toBe(true);
    expect(out.loops).toBe(2);
    expect(out.overrunSec).toBe(0);
    expect(seenJsx.some((j) => j.includes('__dropai.trimClipToEnd('))).toBe(false);
  });

  it('paste_image_place lands a still with an undo record', async () => {
    const out = await envelope('paste_image_place', { imagePath: pngPath, positionTicks: '0', durationSec: 3 });
    expect(out.ok).toBe(true);
    expect(out.placed).toBe(true);
    expect(out.trimmed).toBe(true);
    expect(out.undo).toMatchObject({ trackType: 'video', positionTicks: '0' });
  });

  it('paste_image_place refuses a missing image (clipboard-empty)', async () => {
    const out = await envelope('paste_image_place', { imagePath: path.join(tmpDir, 'missing.png') });
    expect(out.error).toMatch(/not found/);
  });
});

describe('zooms tools (step 11)', () => {
  const zoomWords = (() => {
    const words = [];
    let t = 0;
    const push = (text) => {
      words.push({ text, start: t, end: t + 0.4 });
      t += 0.4;
    };
    'This is important remember this secret now watch.'.split(' ').forEach(push);
    t += 1.2;
    'We went to the store yesterday morning to buy milk.'.split(' ').forEach(push);
    return words;
  })();

  it('zooms_detect picks moments locally (no endpoint involved)', async () => {
    const out = await envelope('zooms_detect', { words: zoomWords, frequency: 'high' });
    expect(out.momentCount).toBe(1);
    expect(out.moments[0].text).toContain('important');
    expect(out.moments[0].keyframes.keys.map((k) => k.scale)).toEqual([100, 115, 115, 100]);
  });

  it('zooms_apply wipes then re-adds: peak scale never compounds', async () => {
    const moments = [{ startSec: 10, endSec: 12 }];
    const first = await envelope('zooms_apply', { moments, adjustmentClipName: 'Adjustment Layer' });
    expect(first.applied[0].peakScale).toBe(115);
    expect(first.wipedFromStore).toBe(0);
    const second = await envelope('zooms_apply', { moments, adjustmentClipName: 'Adjustment Layer' });
    expect(second.wipedFromStore).toBe(1);
    expect(second.applied[0].peakScale).toBe(115);
  });

  it('zooms_remove deletes only Drop AI zoom clips', async () => {
    const out = await envelope('zooms_remove', {});
    expect(out.ok).toBe(true);
    expect(out.removed).toBe(1);
    const again = await envelope('zooms_remove', {});
    expect(again.error).toMatch(/no Drop AI zoom clips found/);
  });
});

describe('preview -> apply chain (steps 6–7 through the Phase B core)', () => {
  it('silence_preview then roughcut_apply ripples exactly the cut duration', async () => {
    const runs = {};
    const relay = {
      exec: async (jsx) => {
        if (jsx.includes('__dropai.getAudioClipSources()')) {
          return JSON.stringify({ sources: SOURCES });
        }
        if (jsx.includes('__dropai.previewCutPlan(')) {
          const plan = jsxArg(jsx, '__dropai.previewCutPlan(');
          runs['roughcut-1'] = plan;
          return JSON.stringify({
            ok: true, runId: 'roughcut-1', state: 'preview',
            disabledSpans: plan.segments.filter((s) => s.action === 'cut'),
            durationBeforeSec: 20, durationAfterSec: 20,
          });
        }
        if (jsx.includes('__dropai.applyPreview(')) {
          const plan = runs['roughcut-1'];
          const removed = plan.segments
            .filter((s) => s.action === 'cut')
            .reduce((n, s) => n + (s.endMs - s.startMs) / 1000, 0);
          return JSON.stringify({
            ok: true, runId: 'roughcut-1', state: 'applied',
            spansApplied: plan.segments.filter((s) => s.action === 'cut').map((s) => s.id),
            spansKept: [], removedSec: removed, removedMs: Math.round(removed * 1000),
            durationBeforeSec: 20, durationAfterSec: 20 - removed, durationCheck: true,
            gaps: [], overlaps: [], disabledSpansRemaining: 0, crossfades: [],
          });
        }
        throw new Error('unexpected JSX: ' + jsx.slice(0, 60));
      },
    };
    const phaseC = {};
    registerPhaseCTools(
      { registerTool: (name, def, handler) => { phaseC[name] = handler; } },
      relay,
      { referenceMod: fakeReferenceMod, transcriptStore: createTranscriptStore() }
    );
    const edit = {};
    for (const t of createEditTools(relay, { referenceMod: fakeReferenceMod })) {
      edit[t.name] = t.handler;
    }
    const env = async (h, args) => JSON.parse((await h(args)).content[0].text);
    const prev = await env(phaseC['silence_preview'], { tightness: 'medium' });
    expect(prev.runId).toBe('roughcut-1');
    const app = await env(edit['roughcut_apply'], { runId: 'roughcut-1' });
    // [11.15, 12.85] = 1.7s removed, no gaps, duration arithmetic exact.
    expect(app.removedSec).toBeCloseTo(1.7, 5);
    expect(app.durationAfterSec).toBeCloseTo(18.3, 5);
    expect(app.durationCheck).toBe(true);
    expect(app.gaps).toEqual([]);
    expect(app.overlaps).toEqual([]);
  });

  it('filler_preview then roughcut_apply removes exactly the filler span', async () => {
    const runs = {};
    const relay = {
      exec: async (jsx) => {
        if (jsx.includes('__dropai.previewCutPlan(')) {
          const plan = jsxArg(jsx, '__dropai.previewCutPlan(');
          runs['roughcut-1'] = plan;
          return JSON.stringify({
            ok: true, runId: 'roughcut-1', state: 'preview',
            disabledSpans: plan.segments.filter((s) => s.action === 'cut'),
            durationBeforeSec: 20, durationAfterSec: 20,
          });
        }
        if (jsx.includes('__dropai.applyPreview(')) {
          const plan = runs['roughcut-1'];
          const removed = plan.segments
            .filter((s) => s.action === 'cut')
            .reduce((n, s) => n + (s.endMs - s.startMs) / 1000, 0);
          return JSON.stringify({
            ok: true, runId: 'roughcut-1', state: 'applied',
            spansApplied: plan.segments.filter((s) => s.action === 'cut').map((s) => s.id),
            spansKept: [], removedSec: removed, durationBeforeSec: 20,
            durationAfterSec: 20 - removed, durationCheck: true, gaps: [], overlaps: [],
            disabledSpansRemaining: 0, crossfades: [],
          });
        }
        throw new Error('unexpected JSX: ' + jsx.slice(0, 60));
      },
    };
    const store = createTranscriptStore();
    store.save('tx-fillers', FILLER_WORDS);
    const phaseC = {};
    registerPhaseCTools(
      { registerTool: (name, def, handler) => { phaseC[name] = handler; } },
      relay,
      { transcriptStore: store }
    );
    const edit = {};
    for (const t of createEditTools(relay, {})) {
      edit[t.name] = t.handler;
    }
    const env = async (h, args) => JSON.parse((await h(args)).content[0].text);
    const prev = await env(phaseC['filler_preview'], { transcriptId: 'tx-fillers' });
    expect(prev.disabledSpans).toHaveLength(1);
    const app = await env(edit['roughcut_apply'], { runId: 'roughcut-1' });
    expect(app.removedSec).toBeCloseTo(0.3, 5);
    expect(app.durationAfterSec).toBeCloseTo(19.7, 5);
    expect(app.gaps).toEqual([]);
  });
});

describe('effect stacks + intros (step 12)', () => {
  it('effect_stack_apply applies a built-in stack, then dedupes on re-apply', async () => {
    const first = await envelope('effect_stack_apply', {
      stackName: 'dropai-punch-in',
      trackIndex: 0,
      clipIndex: 0,
    });
    expect(first.ok).toBe(true);
    expect(first.effects[0].added).toBe(true);
    expect(first.duplicatesSkipped).toBe(0);
    const second = await envelope('effect_stack_apply', {
      stackName: 'dropai-punch-in',
      trackIndex: 0,
      clipIndex: 0,
    });
    expect(second.effects[0].updated).toBe(true);
    expect(second.duplicatesSkipped).toBe(1);
  });

  it('intro_apply shifts with settleSec and unknown stacks error', async () => {
    seenJsx.length = 0;
    const out = await envelope('intro_apply', {
      stackName: 'dropai-zoom-out-intro',
      trackIndex: 0,
      clipIndex: 0,
      settleSec: 0.5,
    });
    expect(out.ok).toBe(true);
    expect(out.stack).toBe('dropai-zoom-out-intro');
    expect(seenJsx.some((j) => j.includes('"intro":true'))).toBe(true);
    const bad = await envelope('intro_apply', { stackName: 'nope' });
    expect(bad.error).toMatch(/unknown built-in intro stack/);
  });
});
