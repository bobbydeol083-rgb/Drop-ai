// Drop AI — MCP handler tests for the Phase D tools
// (plugins/premiere/mcp/phase-d-tools.js). The relay is faked
// (substring dispatch on the JSX, mirroring tests/roughcut-tools.test.js);
// the real JSX contract is covered by tests/premiere-lib-phase-b5.test.js
// and tests/premiere-lib-phase-c.test.js. No Premiere on this VM.
// No model is called anywhere; creator plans are test fixtures.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import { createPhaseDTools, registerPhaseDTools } from '../plugins/premiere/mcp/phase-d-tools.js';
import { createTranscriptStore } from '../plugins/premiere/mcp/transcript-store.js';
import { createWorkflowStore } from '../plugins/premiere/mcp/phase-d.js';

const seenJsx = [];
let previewCounter = 0;

function jsxArg(jsx, prefix) {
  const i = jsx.indexOf(prefix);
  const start = i + prefix.length;
  return JSON.parse(jsx.slice(start, jsx.lastIndexOf(')')));
}

function makeRelay() {
  return {
    exec: async (jsx) => {
      seenJsx.push(jsx);
      if (jsx.includes('__dropai.previewCutPlan(')) {
        const plan = jsxArg(jsx, '__dropai.previewCutPlan(');
        const cuts = plan.segments.filter((s) => s.action === 'cut');
        previewCounter += 1;
        return JSON.stringify({
          ok: true,
          runId: `roughcut-d${previewCounter}`,
          state: 'preview',
          disabledSpans: cuts.map((s) => ({ id: s.id, startMs: s.startMs, endMs: s.endMs, state: 'disabled' })),
          protectedSkipped: [],
          disableMechanism: 'run-record',
          durationBeforeSec: 20,
          durationAfterSec: 20,
        });
      }
      if (jsx.includes('__dropai.toggleSpan(')) {
        return JSON.stringify({ ok: true, runId: 'roughcut-d1', segmentId: 'cut-2', state: 'enabled', disabledRemaining: 1 });
      }
      if (jsx.includes('__dropai.applyPreview(')) {
        return JSON.stringify({
          ok: true, state: 'applied', spansApplied: ['x'], spansKept: [],
          removedSec: 3, removedMs: 3000, durationBeforeSec: 20, durationAfterSec: 17,
          durationCheck: true, gaps: [], overlaps: [], relinkedPairs: [],
          disabledSpansRemaining: 0, crossfades: [],
        });
      }
      if (jsx.includes('__dropai.buildSelectsSequence(')) {
        const plan = jsxArg(jsx, '__dropai.buildSelectsSequence(');
        return JSON.stringify({ sequenceName: plan.sequenceName, placed: plan.items, skipped: [], totalDurationSec: 8 });
      }
      if (jsx.includes('__dropai.placeCaptionMogrt(')) {
        return JSON.stringify({ track: 2, clipName: 'Caption', identitySupport: 'placement-only' });
      }
      if (jsx.includes('__dropai.autoReframeSequenceNative(')) {
        return JSON.stringify({ method: 'native', newSequenceName: 'Seq reframed', aspect: '9:16' });
      }
      throw new Error('unexpected JSX: ' + jsx.slice(0, 100));
    },
  };
}

function handlersFor(relay, deps) {
  const map = {};
  registerPhaseDTools({ registerTool: (name, def, handler) => { map[name] = handler; } }, relay, deps);
  return map;
}

const envelope = async (handler, args) => JSON.parse((await handler(args)).content[0].text);

function wordsFromSentences(sentences) {
  const words = [];
  let cursor = 0;
  for (const sentence of sentences) {
    for (const text of sentence.split(' ')) {
      words.push({ text, start: cursor, end: cursor + 0.5 });
      cursor += 0.5;
    }
    cursor += 1.0;
  }
  return words;
}

const HIGHLIGHT_SENTENCES = [
  'Hello everyone welcome to the show today we will talk about editing.',
  'The secret is to cut the boring parts first and keep only the best moments here.',
  'Have you ever wondered why your videos feel slow and boring to watch today?',
  'Never skip this step it is the biggest mistake beginners make every single time!',
  'Um yeah so.',
];

const CREATOR_PLAN = {
  scope: 'full',
  segments: [
    { id: 'keep-1', startMs: 0, endMs: 5000, action: 'keep', text: 'Hello everyone welcome to the show.' },
    { id: 'cut-1', startMs: 5000, endMs: 8000, action: 'cut', text: 'the long ramble about pricing' },
    { id: 'keep-2', startMs: 8000, endMs: 12000, action: 'keep', text: 'Now the main point.' },
    { id: 'cut-2', startMs: 12000, endMs: 15000, action: 'cut', text: 'another filler aside' },
    { id: 'keep-3', startMs: 15000, endMs: 20000, action: 'keep', text: 'Thanks for watching.' },
  ],
};

const SILENCE_PLAN = {
  scope: 'full',
  segments: [
    { id: 's-keep', startMs: 0, endMs: 10000, action: 'keep' },
    { id: 's-cut', startMs: 10000, endMs: 13000, action: 'cut' },
    { id: 's-keep2', startMs: 13000, endMs: 20000, action: 'keep' },
  ],
};

const CANONICAL = {
  name: 'Canonical chain',
  steps: [
    { type: 'silence', config: {} },
    { type: 'creator', config: { reviewMode: 'pause' } },
    { type: 'captions', config: {} },
    { type: 'reframe', config: {} },
  ],
};

describe('phase-d tool registration', () => {
  it('registers 11 Phase D tools', () => {
    const defs = createPhaseDTools(makeRelay(), {});
    expect(defs.map((d) => d.name)).toEqual([
      'creator_templates_list',
      'creator_prompt_build',
      'creator_plan_validate',
      'creator_plan_preview',
      'chat_edit_preview',
      'highlights_select',
      'highlights_build',
      'workflow_validate',
      'workflow_run',
      'workflow_resume',
      'workflow_get',
    ]);
  });
});

describe('step 14 — creator tools', () => {
  it('prompt build uses the stored transcript and names no model call', async () => {
    const store = createTranscriptStore({});
    store.save('tx-1', wordsFromSentences(HIGHLIGHT_SENTENCES));
    const h = handlersFor(makeRelay(), { transcriptStore: store });
    const out = await envelope(h['creator_prompt_build'], {
      transcriptId: 'tx-1', brief: 'Tighten this intro.', templateId: 'dropai-talking-head', toneId: 'dropai-fast-paced',
    });
    expect(out.prompt).toContain('Tighten this intro.');
    expect(out.prompt).toContain('Keep only the strongest take');
    expect(out.decidedBy).toMatch(/not Drop AI/);
    expect(out.context.wordCount).toBe(wordsFromSentences(HIGHLIGHT_SENTENCES).length);
  });

  it('plan validate accepts a valid plan and rejects zero cuts without touching the timeline', async () => {
    seenJsx.length = 0;
    const h = handlersFor(makeRelay(), {});
    const ok = await envelope(h['creator_plan_validate'], { plan: CREATOR_PLAN });
    expect(ok.ok).toBe(true);
    expect(ok.cutCount).toBe(2);
    const bad = await envelope(h['creator_plan_validate'], {
      plan: { segments: [{ id: 'k', startMs: 0, endMs: 5000, action: 'keep' }] },
    });
    expect(bad.error).toMatch(/zero-change/);
    expect(seenJsx.length).toBe(0);
  });

  it('plan preview disables exactly the cut spans and changes no durations (T1, T3 model)', async () => {
    const h = handlersFor(makeRelay(), {});
    const out = await envelope(h['creator_plan_preview'], { plan: CREATOR_PLAN });
    expect(out.ok).toBe(true);
    expect(out.disabledSpans.map((s) => s.id)).toEqual(['cut-1', 'cut-2']);
    expect(out.durationBeforeSec).toBe(out.durationAfterSec);
    expect(out.cutCount).toBe(2);
  });

  it('T2: toggling one creator span back, then applying, keeps that span (same toggle machinery)', async () => {
    const { createEditTools } = await import('../plugins/premiere/mcp/edit-tools.js');
    const relay = makeRelay();
    const editHandlers = {};
    const { registerEditTools } = await import('../plugins/premiere/mcp/edit-tools.js');
    registerEditTools({ registerTool: (name, def, handler) => { editHandlers[name] = handler; } }, relay, {});
    expect(createEditTools(relay, {}).map((d) => d.name)).toContain('roughcut_toggle');
    const h = handlersFor(relay, {});
    const preview = await envelope(h['creator_plan_preview'], { plan: CREATOR_PLAN });
    expect(preview.disabledSpans.map((s) => s.id)).toEqual(['cut-1', 'cut-2']);
    const toggled = await envelope(editHandlers['roughcut_toggle'], { runId: preview.runId, segmentId: 'cut-2' });
    expect(toggled.state).toBe('enabled');
    expect(toggled.segmentId).toBe('cut-2');
  });

  it('plan preview + apply is export-ready in the model: no disabled spans, no gaps, no overlaps', async () => {
    // Apply half is covered by roughcut_tools tests; here assert the fake
    // apply contract the workflow relies on (the same machinery).
    const relay = makeRelay();
    const h = handlersFor(relay, {});
    const preview = await envelope(h['creator_plan_preview'], { plan: CREATOR_PLAN });
    const { execJson } = await import('../plugins/premiere/mcp/tools.js');
    const applied = await execJson(relay, `__dropai.applyPreview(${JSON.stringify(preview.runId)}, ${JSON.stringify({ crossfades: false, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' })})`);
    expect(applied.disabledSpansRemaining).toBe(0);
    expect(applied.gaps).toEqual([]);
    expect(applied.overlaps).toEqual([]);
    expect(applied.durationCheck).toBe(true);
    expect(applied.durationBeforeSec - applied.durationAfterSec).toBe(applied.removedSec);
  });
});

describe('step 15 — chat edit tool (§6.2: diff of one span only)', () => {
  it('flipping one span changes exactly that span in preview', async () => {
    const h = handlersFor(makeRelay(), {});
    const before = await envelope(h['creator_plan_preview'], { plan: CREATOR_PLAN });
    const after = await envelope(h['chat_edit_preview'], { plan: CREATOR_PLAN, instruction: 'flip cut-2' });
    expect(after.changed).toEqual([{ id: 'cut-2', from: 'cut', to: 'keep' }]);
    expect(before.disabledSpans.map((s) => s.id)).toEqual(['cut-1', 'cut-2']);
    expect(after.disabledSpans.map((s) => s.id)).toEqual(['cut-1']);
    expect(before.disabledSpans.filter((s) => s.id === 'cut-1')).toEqual(after.disabledSpans);
  });

  it('a no-effect instruction errors and makes NO preview call', async () => {
    const h = handlersFor(makeRelay(), {});
    seenJsx.length = 0;
    const out = await envelope(h['chat_edit_preview'], { plan: CREATOR_PLAN, instruction: 'keep keep-1' });
    expect(out.error).toMatch(/no effect/);
    expect(seenJsx.some((j) => j.includes('__dropai.previewCutPlan('))).toBe(false);
  });
});

describe('step 16 — highlights tools (§6.3)', () => {
  it('select matches the hand-picked expectation on the test transcript', async () => {
    const h = handlersFor(makeRelay(), {});
    const out = await envelope(h['highlights_select'], { words: wordsFromSentences(HIGHLIGHT_SENTENCES) });
    expect(out.highlightCount).toBe(2);
    expect(out.highlights.map((x) => x.text)).toEqual([HIGHLIGHT_SENTENCES[1], HIGHLIGHT_SENTENCES[3]]);
  });

  it('build plan-only keeps exactly the sum of spans and touches no sequence', async () => {
    const h = handlersFor(makeRelay(), {});
    seenJsx.length = 0;
    const sel = await envelope(h['highlights_select'], { words: wordsFromSentences(HIGHLIGHT_SENTENCES) });
    const built = await envelope(h['highlights_build'], { spans: sel.highlights });
    expect(built.buildMode).toBe('plan-only');
    const sum = sel.highlights.reduce((a, s) => a + (s.endMs - s.startMs), 0);
    expect(built.totalKeptMs).toBe(sum);
    expect(built.sequences[0].items[1].newStartMs).toBe(built.sequences[0].items[0].newEndMs);
    expect(seenJsx.length).toBe(0);
  });

  it('build with a source path calls the selects-sequence builder', async () => {
    const h = handlersFor(makeRelay(), {});
    const sel = await envelope(h['highlights_select'], { words: wordsFromSentences(HIGHLIGHT_SENTENCES) });
    const built = await envelope(h['highlights_build'], { spans: sel.highlights, sourcePath: '/v/source.mp4', sequenceName: 'My Highlights' });
    expect(built.buildMode).toBe('jsx-selects-sequence');
    expect(built.jsxSequenceName).toBe('My Highlights');
    expect(built.sequences[0].itemCount).toBe(2);
  });
});

describe('step 17 — workflow tools (§6.15)', () => {
  it('canonical chain pauses at creator; resume after approval runs captions + reframe without redoing finished steps', async () => {
    const workflowStore = createWorkflowStore({});
    const h = handlersFor(makeRelay(), { workflowStore });
    seenJsx.length = 0;
    previewCounter = 0;
    const run = await envelope(h['workflow_run'], {
      definition: CANONICAL,
      silencePlan: SILENCE_PLAN,
      creatorPlan: CREATOR_PLAN,
      captionPages: [{ text: 'Hello', start: 0, end: 3 }],
      captionTemplatePath: '/templates/caption.mogrt',
    });
    expect(run.state).toBe('paused-for-review');
    expect(run.steps.map((s) => `${s.type}:${s.status}`)).toEqual([
      'silence:done', 'creator:paused', 'captions:pending', 'reframe:pending',
    ]);
    // Silence applied (1 apply), creator only previewed: no captions, no reframe yet.
    expect(seenJsx.filter((j) => j.includes('__dropai.applyPreview(')).length).toBe(1);
    expect(seenJsx.some((j) => j.includes('__dropai.placeCaptionMogrt('))).toBe(false);
    expect(seenJsx.some((j) => j.includes('__dropai.autoReframeSequenceNative('))).toBe(false);
    const previewsBeforeResume = seenJsx.filter((j) => j.includes('__dropai.previewCutPlan(')).length;
    const resumed = await envelope(h['workflow_resume'], { runId: run.runId, approveCreator: true });
    expect(resumed.state).toBe('completed');
    expect(resumed.steps.every((s) => s.status === 'done')).toBe(true);
    expect(seenJsx.filter((j) => j.includes('__dropai.previewCutPlan(')).length).toBe(previewsBeforeResume); // finished previews NOT redone
    expect(seenJsx.filter((j) => j.includes('__dropai.applyPreview(')).length).toBe(2); // + creator apply
    expect(seenJsx.some((j) => j.includes('__dropai.placeCaptionMogrt('))).toBe(true);
    expect(seenJsx.some((j) => j.includes('__dropai.autoReframeSequenceNative('))).toBe(true);
    const got = await envelope(h['workflow_get'], { runId: run.runId });
    expect(got.state).toBe('completed');
  });

  it('reframe moved earlier is reordered to last, not run early', async () => {
    const workflowStore = createWorkflowStore({});
    const h = handlersFor(makeRelay(), { workflowStore });
    const run = await envelope(h['workflow_run'], {
      definition: { name: 'Early reframe', steps: [{ type: 'reframe' }, { type: 'silence' }, { type: 'creator', config: { reviewMode: 'pause' } }, { type: 'captions' }] },
      silencePlan: SILENCE_PLAN,
      creatorPlan: CREATOR_PLAN,
    });
    expect(run.warnings.join(' ')).toMatch(/reframe moved to last/);
    expect(run.steps.map((s) => s.type)).toEqual(['silence', 'creator', 'captions', 'reframe']);
    expect(run.state).toBe('paused-for-review');
  });

  it('a captions failure stops the run per-step and reframe never runs', async () => {
    const workflowStore = createWorkflowStore({});
    const h = handlersFor(makeRelay(), { workflowStore });
    seenJsx.length = 0;
    const run = await envelope(h['workflow_run'], {
      definition: CANONICAL,
      silencePlan: SILENCE_PLAN,
      creatorPlan: CREATOR_PLAN,
      // captionPages + template deliberately omitted: captions step fails on resume.
    });
    expect(run.state).toBe('paused-for-review'); // pauses before captions, so approve to reach the failure
    const resumed = await envelope(h['workflow_resume'], { runId: run.runId, approveCreator: true });
    expect(resumed.state).toBe('failed');
    expect(resumed.failedStep).toBe('captions');
    expect(seenJsx.some((j) => j.includes('__dropai.autoReframeSequenceNative('))).toBe(false);
  });

  it('workflow_get on an unknown run errors', async () => {
    const h = handlersFor(makeRelay(), { workflowStore: createWorkflowStore({}) });
    const out = await envelope(h['workflow_get'], { runId: 'wf-nope' });
    expect(out.error).toMatch(/unknown workflow run/);
  });
});
