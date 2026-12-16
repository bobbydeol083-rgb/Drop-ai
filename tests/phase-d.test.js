// Drop AI — Phase D pure-logic tests (plugins/premiere/mcp/phase-d.js):
// Step 14 Creator prompt + plan validation, Step 15 Chat Edit,
// Step 16 Highlights local selection + sequence model, Step 17 Workflow
// definition validation, orchestration, persistence and resume.
// No Premiere on this VM; drivers are fakes. No model is called anywhere.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CREATOR_TEMPLATES,
  CREATOR_TONES,
  buildCreatorPrompt,
  validateCutPlan,
  applyChatEdit,
  selectHighlights,
  buildHighlightSequencesModel,
  validateWorkflowDefinition,
  createWorkflowStore,
  runWorkflow,
  resumeWorkflow,
} from '../plugins/premiere/mcp/phase-d.js';

// Build timeline words from sentences: each word 0.5 s, 1.0 s gap between sentences.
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

// Hand-picked highlight fixture. Expected selection (by the stated rules):
// S2 (secret + best) and S4 (never + mistake + exclamation) ONLY.
// S1 is a plain statement (score 1), S3 a bare question (score 2),
// S5 is short filler (score -2).
const HIGHLIGHT_SENTENCES = [
  'Hello everyone welcome to the show today we will talk about editing.',
  'The secret is to cut the boring parts first and keep only the best moments here.',
  'Have you ever wondered why your videos feel slow and boring to watch today?',
  'Never skip this step it is the biggest mistake beginners make every single time!',
  'Um yeah so.',
];
const HIGHLIGHT_WORDS = wordsFromSentences(HIGHLIGHT_SENTENCES);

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

describe('step 14 — creator prompt builder', () => {
  it('builds prompt inputs from transcript + brief + template + tone, and calls no model', () => {
    const built = buildCreatorPrompt({
      words: HIGHLIGHT_WORDS,
      brief: 'Tighten this intro, keep the hook.',
      templateId: 'dropai-talking-head',
      toneId: 'dropai-fast-paced',
      reviewMode: 'pause',
    });
    expect(built.prompt).toContain('Tighten this intro, keep the hook.');
    expect(built.prompt).toContain('Keep only the strongest take of each repeated point');
    expect(built.prompt).toContain('Cut aggressively');
    expect(built.prompt).toContain('secret is to cut the boring parts');
    expect(built.prompt).toContain('"scope":"full"');
    expect(built.reviewMode).toBe('pause');
    expect(built.decidedBy).toMatch(/not Drop AI/);
    expect(built.context.wordCount).toBe(HIGHLIGHT_WORDS.length);
    expect(built.context.durationMs).toBeGreaterThan(0);
  });

  it('rejects unknown template/tone ids instead of inventing server ids', () => {
    expect(() => buildCreatorPrompt({ words: [], templateId: 'server-xyz' })).toThrow(/unknown creator template/);
    expect(() => buildCreatorPrompt({ words: [], toneId: 'server-abc' })).toThrow(/unknown creator tone/);
    expect(CREATOR_TEMPLATES.every((t) => t.id.startsWith('dropai-'))).toBe(true);
    expect(CREATOR_TONES.every((t) => t.id.startsWith('dropai-'))).toBe(true);
  });
});

describe('step 14 — cut-plan intake validation (§6.1 T1/T5 contract, pure half)', () => {
  it('accepts a valid plan and reports cut/keep arithmetic', () => {
    const checked = validateCutPlan(CREATOR_PLAN);
    expect(checked.ok).toBe(true);
    expect(checked.cutCount).toBe(2);
    expect(checked.cutMs).toBe(6000);
    expect(checked.keepCount).toBe(3);
  });

  it('zero cuts is an error (T5), as are overlaps, duplicates, and protected cuts', () => {
    expect(validateCutPlan({ segments: [{ id: 'k', startMs: 0, endMs: 5000, action: 'keep' }] }).ok).toBe(false);
    expect(validateCutPlan({ segments: [{ id: 'k', startMs: 0, endMs: 5000, action: 'keep' }] }).errors.join(' ')).toMatch(/zero-change/);
    const overlap = validateCutPlan({ segments: [
      { id: 'a', startMs: 0, endMs: 5000, action: 'keep' },
      { id: 'b', startMs: 4000, endMs: 9000, action: 'cut' },
    ] });
    expect(overlap.ok).toBe(false);
    expect(overlap.errors.join(' ')).toMatch(/overlaps/);
    const dup = validateCutPlan({ segments: [
      { id: 'a', startMs: 0, endMs: 5000, action: 'keep' },
      { id: 'a', startMs: 5000, endMs: 9000, action: 'cut' },
    ] });
    expect(dup.ok).toBe(false);
    const prot = validateCutPlan(CREATOR_PLAN, { protectedRanges: [{ startMs: 6000, endMs: 7000 }] });
    expect(prot.ok).toBe(false);
    expect(prot.errors.join(' ')).toMatch(/protected/);
  });

  it('uncovered ranges are warnings, not silent deletions', () => {
    const checked = validateCutPlan({ segments: [
      { id: 'a', startMs: 0, endMs: 5000, action: 'keep' },
      { id: 'b', startMs: 8000, endMs: 11000, action: 'cut' },
    ] });
    expect(checked.ok).toBe(true);
    expect(checked.warnings.length).toBe(1);
    expect(checked.warnings[0]).toMatch(/gap/);
  });
});

describe('step 15 — chat edit (§6.2 contract, pure half)', () => {
  it('flipping exactly one named span changes exactly that span', () => {
    const { plan, changed } = applyChatEdit(CREATOR_PLAN, 'flip cut-2');
    expect(changed).toEqual([{ id: 'cut-2', from: 'cut', to: 'keep' }]);
    expect(plan.segments.find((s) => s.id === 'cut-2').action).toBe('keep');
    expect(plan.segments.filter((s) => s.id !== 'cut-2')).toEqual(
      CREATOR_PLAN.segments.filter((s) => s.id !== 'cut-2')
    );
    // Original plan untouched.
    expect(CREATOR_PLAN.segments.find((s) => s.id === 'cut-2').action).toBe('cut');
  });

  it('a distinctive phrase from the transcript text resolves the span', () => {
    const { changed } = applyChatEdit(CREATOR_PLAN, 'keep the span about pricing');
    expect(changed).toEqual([{ id: 'cut-1', from: 'cut', to: 'keep' }]);
  });

  it('no-effect, ambiguous, and unsupported instructions throw and change nothing', () => {
    expect(() => applyChatEdit(CREATOR_PLAN, 'keep keep-1')).toThrow(/no effect/);
    expect(() => applyChatEdit(CREATOR_PLAN, 'cut the missing span')).toThrow(/no effect/);
    expect(() => applyChatEdit(CREATOR_PLAN, 'make it punchier')).toThrow(/unsupported/);
    const ambiguous = {
      segments: [
        { id: 'a', startMs: 0, endMs: 5000, action: 'cut', text: 'rambling about pricing today' },
        { id: 'b', startMs: 5000, endMs: 9000, action: 'cut', text: 'more about pricing later' },
        { id: 'c', startMs: 9000, endMs: 12000, action: 'keep', text: 'final point' },
      ],
    };
    expect(() => applyChatEdit(ambiguous, 'cut pricing')).toThrow(/ambiguous/);
  });

  it('an edit that would leave zero cuts errors as zero-change', () => {
    const singleCut = { segments: [
      { id: 'a', startMs: 0, endMs: 5000, action: 'keep' },
      { id: 'b', startMs: 5000, endMs: 8000, action: 'cut' },
    ] };
    expect(() => applyChatEdit(singleCut, 'keep b')).toThrow(/zero/);
  });
});

describe('step 16 — highlights (§6.3 contract, pure half)', () => {
  it('local selection matches the hand-picked expectation exactly', () => {
    const picked = selectHighlights(HIGHLIGHT_WORDS, { maxHighlights: 5 });
    expect(picked.highlightCount).toBe(2);
    expect(picked.highlights.map((h) => h.text)).toEqual([
      HIGHLIGHT_SENTENCES[1],
      HIGHLIGHT_SENTENCES[3],
    ]);
    expect(picked.highlights[0].reasons).toContain('emphasis:secret');
    expect(picked.highlights[1].reasons).toContain('exclamation');
    // Timeline order, non-overlapping.
    expect(picked.highlights[0].startMs).toBeLessThan(picked.highlights[1].startMs);
  });

  it('highlight sequences keep exactly the sum of highlight spans; source untouched', () => {
    const picked = selectHighlights(HIGHLIGHT_WORDS, { maxHighlights: 5 });
    const before = JSON.stringify(picked.highlights);
    const model = buildHighlightSequencesModel(picked.highlights);
    const sum = picked.highlights.reduce((a, s) => a + (s.endMs - s.startMs), 0);
    expect(model.totalKeptMs).toBe(sum);
    expect(model.sequences[0].totalKeptMs).toBe(sum);
    expect(model.sequences[0].items[0].newStartMs).toBe(0);
    expect(model.sequences[0].items[1].newStartMs).toBe(model.sequences[0].items[0].newEndMs);
    expect(model.sourceUntouched).toBe(true);
    expect(JSON.stringify(picked.highlights)).toBe(before);
    expect(model.exportReady).toEqual({ sorted: true, noOverlaps: true, noGapsInNewSequence: true });
  });

  it('empty highlights are an error, not an empty sequence', () => {
    expect(() => buildHighlightSequencesModel([])).toThrow(/empty highlight/);
    expect(() => selectHighlights([])).toThrow(/need transcript words/);
  });
});

const CANONICAL = {
  name: 'Canonical chain',
  steps: [
    { type: 'silence', config: {} },
    { type: 'creator', config: { reviewMode: 'pause' } },
    { type: 'captions', config: {} },
    { type: 'reframe', config: {} },
  ],
};

function fakeDrivers(calls, failAt = null) {
  return {
    silence: async () => { calls.push('silence'); return { applied: true }; },
    creatorPreview: async () => { calls.push('creatorPreview'); return { runId: 'roughcut-x' }; },
    creatorApply: async () => { calls.push('creatorApply'); return { applied: true }; },
    captions: async () => {
      calls.push('captions');
      if (failAt === 'captions') throw new Error('caption template missing');
      return { placed: 2 };
    },
    reframe: async () => { calls.push('reframe'); return { newSequence: 'reframed' }; },
  };
}

describe('step 17 — workflows (§6.15 contract)', () => {
  it('validates definitions and reorders reframe to last with a warning', () => {
    const checked = validateWorkflowDefinition({
      name: 'Reframe early',
      steps: [{ type: 'reframe' }, { type: 'silence' }, { type: 'creator' }, { type: 'captions' }],
    });
    expect(checked.ok).toBe(true);
    expect(checked.definition.steps.map((s) => s.type)).toEqual(['silence', 'creator', 'captions', 'reframe']);
    expect(checked.warnings.join(' ')).toMatch(/reframe moved to last/);
    expect(validateWorkflowDefinition({ name: '', steps: [{ type: 'silence' }] }).ok).toBe(false);
    expect(validateWorkflowDefinition({ name: 'x'.repeat(41), steps: [{ type: 'silence' }] }).ok).toBe(false);
    expect(validateWorkflowDefinition({ name: 'ok', steps: [{ type: 'nope' }] }).ok).toBe(false);
    expect(validateWorkflowDefinition({ name: 'ok', steps: [{ type: 'silence', enabled: false }] }).ok).toBe(false);
  });

  it('canonical chain pauses at creator: nothing after it runs before approval', async () => {
    const calls = [];
    const run = await runWorkflow(CANONICAL, fakeDrivers(calls), {});
    expect(run.state).toBe('paused-for-review');
    expect(run.steps.map((s) => `${s.type}:${s.status}`)).toEqual([
      'silence:done', 'creator:paused', 'captions:pending', 'reframe:pending',
    ]);
    expect(calls).toEqual(['silence', 'creatorPreview']);
  });

  it('resume with approval continues from persisted state without redoing finished steps', async () => {
    const calls = [];
    const store = createWorkflowStore({});
    const run = await runWorkflow(CANONICAL, fakeDrivers(calls), { store });
    calls.length = 0;
    const resumed = await resumeWorkflow(run.id, fakeDrivers(calls), { store, approveCreator: true });
    expect(resumed.state).toBe('completed');
    expect(resumed.steps.every((s) => s.status === 'done')).toBe(true);
    expect(calls).toEqual(['creatorApply', 'captions', 'reframe']);
  });

  it('resume without approval stays paused and runs nothing further', async () => {
    const calls = [];
    const store = createWorkflowStore({});
    const run = await runWorkflow(CANONICAL, fakeDrivers(calls), { store });
    calls.length = 0;
    const resumed = await resumeWorkflow(run.id, fakeDrivers(calls), { store, approveCreator: false });
    expect(resumed.state).toBe('paused-for-review');
    expect(calls).toEqual([]);
  });

  it('a step failure stops the run per-step and resume continues from it after a fix', async () => {
    const calls = [];
    const store = createWorkflowStore({});
    const auto = { ...CANONICAL, steps: CANONICAL.steps.map((s) => (s.type === 'creator' ? { ...s, config: { reviewMode: 'auto' } } : s)) };
    const run = await runWorkflow(auto, fakeDrivers(calls, 'captions'), { store });
    expect(run.state).toBe('failed');
    expect(run.failedStep).toBe('captions');
    expect(run.steps.find((s) => s.type === 'reframe').status).toBe('pending');
    expect(calls).toEqual(['silence', 'creatorPreview', 'creatorApply', 'captions']);
    calls.length = 0;
    const resumed = await resumeWorkflow(run.id, fakeDrivers(calls), { store, approveCreator: true });
    expect(resumed.state).toBe('completed');
    expect(calls).toEqual(['captions', 'reframe']); // silence/creator NOT redone
  });

  it('runs persist to disk and expired runs refuse resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-wf-'));
    try {
      const storeA = createWorkflowStore({ dir: tmp });
      const run = await runWorkflow(CANONICAL, fakeDrivers([]), { store: storeA });
      expect(fs.existsSync(path.join(tmp, `${run.id}.json`))).toBe(true);
      const storeB = createWorkflowStore({ dir: tmp });
      expect(storeB.getRun(run.id).state).toBe('paused-for-review');
      const expired = storeB.getRun(run.id);
      expired.expiresAt = new Date(Date.now() - 1000).toISOString();
      storeB.saveRun(expired);
      await expect(resumeWorkflow(run.id, fakeDrivers([]), { store: storeB })).rejects.toThrow(/expired/);
      await expect(resumeWorkflow('wf-nope', fakeDrivers([]), { store: storeB })).rejects.toThrow(/unknown workflow run/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
