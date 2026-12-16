// Drop AI — MCP handler tests for the Phase B step 5 roughcut tools
// (plugins/premiere/mcp/edit-tools.js): roughcut_preview, roughcut_toggle,
// roughcut_apply, roughcut_discard. The relay is faked (substring dispatch
// on the JSX, mirroring tests/edit-tools.test.js); the real JSX contract
// is covered by tests/premiere-lib-phase-b5.test.js. No Premiere on this VM.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import { registerEditTools, createEditTools } from '../plugins/premiere/mcp/edit-tools.js';

const seenJsx = [];

const PLAN = {
  scope: 'full',
  segments: [
    { id: 'keep-1', startMs: 0, endMs: 5000, action: 'keep' },
    { id: 'cut-1', startMs: 5000, endMs: 8000, action: 'cut' },
    { id: 'keep-2', startMs: 8000, endMs: 20000, action: 'keep' },
  ],
};

const RESPONSES = [
  [
    '__dropai.previewCutPlan(',
    JSON.stringify({
      ok: true,
      runId: 'roughcut-1',
      state: 'preview',
      scope: 'full',
      inPointSec: 0,
      disabledSpans: [{ id: 'cut-1', startMs: 5000, endMs: 8000, state: 'disabled' }],
      protectedSkipped: [],
      lockedTracksSkipped: [],
      heldDiscard: null,
      clipsRazored: 2,
      disableMechanism: 'run-record',
      durationBeforeSec: 20,
      durationAfterSec: 20,
      clipsBefore: 2,
      clipsAfter: 4,
      note: 'Preview is split + run-record on this build.',
    }),
  ],
  [
    '__dropai.toggleSpan(',
    JSON.stringify({
      ok: true, runId: 'roughcut-1', segmentId: 'cut-1', state: 'enabled', disabledRemaining: 0,
    }),
  ],
  [
    '__dropai.applyPreview(',
    JSON.stringify({
      ok: true,
      runId: 'roughcut-1',
      state: 'applied',
      spansApplied: ['cut-1'],
      spansKept: [],
      removedSec: 3,
      removedMs: 3000,
      durationBeforeSec: 20,
      durationAfterSec: 17,
      durationCheck: true,
      gaps: [],
      overlaps: [],
      relinkedPairs: [{ videoClip: 'Take', audioClip: 'Voice', startSec: 0, inSync: true }],
      avPairsRemoved: 0,
      clipsRemoved: 2,
      clipsShifted: 2,
      disabledSpansRemaining: 0,
      crossfades: [],
      note: 'Apply deleted only the still-disabled spans.',
    }),
  ],
  [
    '__dropai.discardPreview(',
    JSON.stringify({
      ok: true,
      runId: 'roughcut-1',
      state: 'discarded',
      restoredSpans: ['cut-1'],
      clipsRemoved: 0,
      durationBeforeSec: 20,
      durationAfterSec: 20,
      timelineUnchanged: true,
      note: 'Discard re-enabled every preview-disabled span.',
    }),
  ],
];

function makeRelay(overrides) {
  return {
    exec: async (jsx) => {
      seenJsx.push(jsx);
      if (overrides) {
        for (const [substr, result] of overrides) {
          if (jsx.includes(substr)) return result;
        }
      }
      for (const [substr, result] of RESPONSES) {
        if (jsx.includes(substr)) return result;
      }
      throw new Error('unexpected JSX: ' + jsx.slice(0, 100));
    },
  };
}

function handlersFor(relay) {
  const map = {};
  registerEditTools(
    { registerTool: (name, def, handler) => { map[name] = handler; } },
    relay,
    {}
  );
  return map;
}

const envelope = async (handler, args) =>
  JSON.parse((await handler(args)).content[0].text);

describe('roughcut tool registration', () => {
  it('registers the 4 roughcut tools alongside the existing 8 (12 total)', () => {
    const defs = createEditTools(makeRelay(), {});
    const names = defs.map((d) => d.name);
    expect(names).toContain('roughcut_preview');
    expect(names).toContain('roughcut_toggle');
    expect(names).toContain('roughcut_apply');
    expect(names).toContain('roughcut_discard');
    expect(names).toHaveLength(12);
    // Existing tools keep their names and order position (roughcut set is appended).
    expect(names.slice(0, 8)).toEqual([
      'silence_detect',
      'silence_ripple_delete',
      'reframe_apply',
      'lut_apply',
      'transcribe_sequence',
      'captions_create',
      'captions_mogrt_create',
      'transitions_apply',
    ]);
  });

  it('roughcut_preview schema rejects a bad action and a missing plan', () => {
    const defs = createEditTools(makeRelay(), {});
    const preview = defs.find((d) => d.name === 'roughcut_preview');
    expect(() => preview.inputSchema.parse({})).toThrow();
    expect(() =>
      preview.inputSchema.parse({
        plan: { segments: [{ id: 'x', startMs: 0, endMs: 1000, action: 'delete' }] },
      })
    ).toThrow();
    expect(() =>
      preview.inputSchema.parse({ plan: { segments: [{ id: 'x', startMs: 0, endMs: 1000, action: 'cut' }] } })
    ).not.toThrow();
  });
});

describe('roughcut_preview', () => {
  it('passes the plan to the JSX core and returns the disabled-span list + run record', async () => {
    seenJsx.length = 0;
    const h = handlersFor(makeRelay());
    const out = await envelope(h['roughcut_preview'], { plan: PLAN });
    expect(out.ok).toBe(true);
    expect(out.runId).toBe('roughcut-1');
    expect(out.disabledSpans).toHaveLength(1);
    expect(out.disabledSpans[0].id).toBe('cut-1');
    expect(out.disableMechanism).toBe('run-record');
    expect(out.durationBeforeSec).toBe(out.durationAfterSec);
    const jsx = seenJsx.find((j) => j.includes('__dropai.previewCutPlan('));
    expect(jsx).toContain('"cut-1"');
    expect(jsx).toContain('"action":"cut"');
  });

  it('surfaces a JSX zero-change error as an error envelope, with the code', async () => {
    const zero = [['__dropai.previewCutPlan(', JSON.stringify({ error: 'zero-change: no cut span would be disabled', code: 'zero-change' })]];
    const h = handlersFor(makeRelay(zero));
    const out = await envelope(h['roughcut_preview'], {
      plan: { segments: [{ id: 'k', startMs: 0, endMs: 20000, action: 'keep' }] },
    });
    expect(out.error).toMatch(/zero-change/);
  });
});

describe('roughcut_toggle / roughcut_apply / roughcut_discard', () => {
  it('toggle passes runId + segmentId through and returns the new state', async () => {
    seenJsx.length = 0;
    const h = handlersFor(makeRelay());
    const out = await envelope(h['roughcut_toggle'], { runId: 'roughcut-1', segmentId: 'cut-1' });
    expect(out.state).toBe('enabled');
    expect(out.disabledRemaining).toBe(0);
    expect(seenJsx.some((j) => j.includes('__dropai.toggleSpan("roughcut-1", "cut-1")'))).toBe(true);
  });

  it('apply returns the removed-duration arithmetic and gap/relink audit', async () => {
    seenJsx.length = 0;
    const h = handlersFor(makeRelay());
    const out = await envelope(h['roughcut_apply'], { runId: 'roughcut-1' });
    expect(out.state).toBe('applied');
    expect(out.removedSec).toBe(3);
    expect(out.durationCheck).toBe(true);
    expect(out.gaps).toEqual([]);
    expect(out.disabledSpansRemaining).toBe(0);
    expect(out.relinkedPairs[0].inSync).toBe(true);
    const jsx = seenJsx.find((j) => j.includes('__dropai.applyPreview('));
    expect(jsx).toContain('"crossfades":false');
  });

  it('apply forwards crossfade options to the JSX core', async () => {
    seenJsx.length = 0;
    const h = handlersFor(makeRelay());
    await envelope(h['roughcut_apply'], {
      runId: 'roughcut-1', crossfades: true, crossfadeName: 'Constant Power', crossfadeDuration: '0.04',
    });
    const jsx = seenJsx.find((j) => j.includes('__dropai.applyPreview('));
    expect(jsx).toContain('"crossfades":true');
    expect(jsx).toContain('"crossfadeDuration":"0.04"');
  });

  it('discard returns the restored spans and the unchanged-timeline proof', async () => {
    const h = handlersFor(makeRelay());
    const out = await envelope(h['roughcut_discard'], { runId: 'roughcut-1' });
    expect(out.state).toBe('discarded');
    expect(out.restoredSpans).toEqual(['cut-1']);
    expect(out.clipsRemoved).toBe(0);
    expect(out.timelineUnchanged).toBe(true);
  });

  it('a JSX run-not-found error surfaces as an error envelope', async () => {
    const missing = [['__dropai.applyPreview(', JSON.stringify({ error: 'unknown roughcut run "nope"', code: 'run-not-found' })]];
    const h = handlersFor(makeRelay(missing));
    const out = await envelope(h['roughcut_apply'], { runId: 'nope' });
    expect(out.error).toMatch(/run-not-found/);
  });
});
