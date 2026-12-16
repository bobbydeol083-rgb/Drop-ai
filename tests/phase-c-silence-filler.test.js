// Drop AI — Phase C steps 6–7 pure tests: silence tightness table +
// cut-plan builder, filler-word detection. No Premiere, no relay.
// Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import {
  SILENCE_TIGHTNESS,
  silenceTightnessParams,
  silenceSpansToCutPlan,
} from '../plugins/premiere/mcp/silence-cutter.js';
import {
  DROP_AI_FILLER_WORDS,
  findFillerSpans,
  fillerSpansToCutPlan,
} from '../plugins/premiere/mcp/filler-words.js';

// Hand-counted test clip: speech, then pauses of 0.4s (a breath),
// 0.6s, 1.0s and 2.0s, with speech between them.
const PAUSES = [
  { start: 0.5, end: 0.9 }, // 0.4s breath
  { start: 2.0, end: 2.6 }, // 0.6s
  { start: 4.0, end: 5.0 }, // 1.0s
  { start: 7.0, end: 9.0 }, // 2.0s
];

describe('silence tightness table (Drop AI\'s own, re-derived)', () => {
  it('is ordered: tighter means a shorter minimum silence', () => {
    expect(SILENCE_TIGHTNESS.loose.minSilenceSec).toBeGreaterThan(SILENCE_TIGHTNESS.medium.minSilenceSec);
    expect(SILENCE_TIGHTNESS.medium.minSilenceSec).toBeGreaterThan(SILENCE_TIGHTNESS.tight.minSilenceSec);
    expect(SILENCE_TIGHTNESS.tight.minSilenceSec).toBe(0.5);
  });

  it('tighter finds a superset of looser, never fewer, on the same clip', () => {
    const loose = silenceSpansToCutPlan(PAUSES, { tightness: 'loose' });
    const medium = silenceSpansToCutPlan(PAUSES, { tightness: 'medium' });
    const tight = silenceSpansToCutPlan(PAUSES, { tightness: 'tight' });
    // Loose: only the 2.0s pause (breath 0.4 and 0.6/1.0 are below 1.4s).
    expect(loose.plan.segments.map((s) => [s.startMs, s.endMs])).toEqual([[7150, 8850]]);
    // Medium: 1.0s + 2.0s.
    expect(medium.plan.segments.map((s) => [s.startMs, s.endMs])).toEqual([[4150, 4850], [7150, 8850]]);
    // Tight: 0.6s + 1.0s + 2.0s (the 0.4s breath is never cut).
    expect(tight.plan.segments.map((s) => [s.startMs, s.endMs])).toEqual([[2150, 2450], [4150, 4850], [7150, 8850]]);
    expect(loose.plan.segments.length).toBeLessThan(medium.plan.segments.length);
    expect(medium.plan.segments.length).toBeLessThan(tight.plan.segments.length);
    // The 0.4s gap is never cut at any tightness: loose classifies it
    // as a breath, medium/tight as too short — either way it is kept.
    expect(loose.skipped.breaths).toEqual([{ start: 0.5, end: 0.9 }]);
    expect(medium.skipped.tooShort).toEqual([{ start: 0.5, end: 0.9 }, { start: 2.0, end: 2.6 }]);
    expect(tight.skipped.tooShort).toEqual([{ start: 0.5, end: 0.9 }]);
  });

  it('cuts no speech: every cut span lies inside a raw pause', () => {
    for (const tightness of ['loose', 'medium', 'tight']) {
      const built = silenceSpansToCutPlan(PAUSES, { tightness });
      for (const seg of built.plan.segments) {
        const inside = PAUSES.some(
          (p) => seg.startMs >= p.start * 1000 && seg.endMs <= p.end * 1000
        );
        expect(inside).toBe(true);
      }
    }
  });

  it('trimEdges trims a leading/trailing pause fully on the outer edge', () => {
    const edge = [{ start: 0, end: 2.0 }, { start: 10, end: 12.0 }];
    const trimmed = silenceSpansToCutPlan(edge, { tightness: 'medium', trimEdges: true, sequenceEndSec: 12.0 });
    expect(trimmed.plan.segments).toEqual([
      { id: 'silence-1', startMs: 0, endMs: 1850, action: 'cut' },
      { id: 'silence-2', startMs: 10150, endMs: 12000, action: 'cut' },
    ]);
    const kept = silenceSpansToCutPlan(edge, { tightness: 'medium', trimEdges: false });
    expect(kept.plan.segments[0].startMs).toBe(150);
  });

  it('unknown tightness is a typed error', () => {
    expect(() => silenceTightnessParams('extreme')).toThrow(/unknown silence tightness/);
    expect(() => silenceSpansToCutPlan(PAUSES, { tightness: 'extreme' })).toThrow(/unknown silence tightness/);
  });

  it('a clip with no pauses reports empty and changes nothing', () => {
    const built = silenceSpansToCutPlan([], { tightness: 'tight' });
    expect(built.cutCount).toBe(0);
    expect(built.plan.segments).toEqual([]);
  });
});

const FILLER_WORDS = [
  { text: 'Hello', start: 0, end: 0.4 },
  { text: 'um', start: 0.5, end: 0.8 },
  { text: 'uh', start: 0.9, end: 1.1 },
  { text: 'world', start: 1.2, end: 1.6 },
  { text: 'you', start: 1.7, end: 1.9 },
  { text: 'know', start: 1.9, end: 2.2 },
  { text: 'this', start: 2.3, end: 2.6 },
  { text: 'is', start: 2.7, end: 2.9 },
  { text: 'basically', start: 3.0, end: 3.4 },
  { text: 'great', start: 3.5, end: 4.0 },
];

describe('filler-word detection (local, Drop AI\'s own list)', () => {
  it('detects exactly the known fillers, merging adjacent hesitations', () => {
    const found = findFillerSpans(FILLER_WORDS);
    expect(found.spans.map((s) => [s.start, s.end])).toEqual([[0.5, 1.1], [1.7, 2.2], [3.0, 3.4]]);
    expect(found.spans[0].text).toBe('um uh');
    expect(found.spans[1].text).toBe('you know');
    expect(found.matchedWordCount).toBe(5);
  });

  it('normalises case and punctuation, and does not match plain words', () => {
    const words = [
      { text: 'Um,', start: 0, end: 0.3 },
      { text: 'well', start: 0.4, end: 0.7 },
      { text: 'LIKE', start: 0.8, end: 1.0 },
    ];
    const found = findFillerSpans(words);
    // 'like' is deliberately NOT in Drop AI's list (it is usually a verb).
    expect(found.spans.map((s) => s.text)).toEqual(['Um,']);
  });

  it('converts to a cut plan whose segments match the spans exactly', () => {
    const found = findFillerSpans(FILLER_WORDS);
    const plan = fillerSpansToCutPlan(found.spans);
    expect(plan.scope).toBe('full');
    expect(plan.segments).toEqual([
      { id: 'filler-1', startMs: 500, endMs: 1100, action: 'cut' },
      { id: 'filler-2', startMs: 1700, endMs: 2200, action: 'cut' },
      { id: 'filler-3', startMs: 3000, endMs: 3400, action: 'cut' },
    ]);
  });

  it('a transcript with no fillers yields no spans', () => {
    const found = findFillerSpans([
      { text: 'Hello', start: 0, end: 0.4 },
      { text: 'world', start: 0.5, end: 0.9 },
    ]);
    expect(found.spans).toEqual([]);
    expect(fillerSpansToCutPlan(found.spans).segments).toEqual([]);
  });

  it('the list is Drop AI\'s own shape: singles plus multi-word phrases', () => {
    expect(DROP_AI_FILLER_WORDS).toContain('um');
    expect(DROP_AI_FILLER_WORDS).toContain('you know');
  });
});
