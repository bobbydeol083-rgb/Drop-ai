// Drop AI — Phase C steps 11–12 pure tests: rules-based zoom picking,
// keyframe sampling, effect-stack validation/resolution. Local only:
// no server, no LLM, no network anywhere in these modules.
// Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import {
  pickZoomMoments,
  zoomKeyframes,
  mergeZoomMoments,
  splitTranscriptSentences,
} from '../plugins/premiere/mcp/zooms.js';
import {
  EFFECT_STACK_FORMAT,
  DROP_AI_STACKS,
  findBuiltInStack,
  validateEffectStack,
  resolveStackKeyframes,
} from '../plugins/premiere/mcp/effect-stacks.js';

// Build timeline words from sentences: each word 0.4s, sentences
// separated by a 1.2s gap so sentence splitting is unambiguous.
function wordsFromSentences(sentences) {
  const words = [];
  let t = 0;
  for (const sentence of sentences) {
    for (const raw of sentence.split(' ')) {
      words.push({ text: raw, start: Math.round(t * 10) / 10, end: Math.round((t + 0.4) * 10) / 10 });
      t += 0.4;
    }
    t += 1.2;
  }
  return words;
}

const EMPHASIS_SENTENCE = 'This is important remember this secret now watch.';
const PLAIN_SENTENCE = 'We went to the store yesterday morning to buy milk and bread for breakfast.';

describe('pickZoomMoments (local rules, no server)', () => {
  it('splits at sentence boundaries and scores emphasis sentences highest', () => {
    const words = wordsFromSentences([PLAIN_SENTENCE, EMPHASIS_SENTENCE]);
    const sentences = splitTranscriptSentences(words);
    expect(sentences).toHaveLength(2);
    expect(sentences[1].text).toBe(EMPHASIS_SENTENCE);
    // High frequency over ~23 words -> 1 target moment: the emphasis one.
    const picked = pickZoomMoments(words, { frequency: 'high' });
    expect(picked.targetCount).toBe(1);
    expect(picked.moments).toHaveLength(1);
    // Moment window: emphasis sentence start minus pad, end plus pad.
    const emphasisStart = sentences[1].start;
    const emphasisEnd = sentences[1].end;
    expect(picked.moments[0].startSec).toBeCloseTo(Math.max(0, emphasisStart - 0.2), 3);
    expect(picked.moments[0].endSec).toBeCloseTo(emphasisEnd + 0.3, 3);
    expect(picked.moments[0].text).toBe(EMPHASIS_SENTENCE);
  });

  it('picks hand-marked emphasis moments inside their windows at higher counts', () => {
    const sentences = [
      'First we open with a calm hello and a simple welcome to everyone here today.',
      'Now this is important remember the secret that changes everything for you.',
      'Then we walk through the regular steps one by one in order slowly.',
      'Stop look this is exactly the moment you have been waiting for all along.',
      'Finally we close with thanks and a gentle goodbye to all of our friends.',
    ];
    const words = wordsFromSentences(sentences);
    const picked = pickZoomMoments(words, { frequency: 'high' });
    // 68 words at 25/zoom -> 3 moments; the two emphasis sentences must
    // be among them (they out-score every plain sentence).
    expect(picked.targetCount).toBe(3);
    expect(picked.moments).toHaveLength(3);
    const texts = picked.moments.map((m) => m.text);
    expect(texts).toContain(sentences[1]);
    expect(texts).toContain(sentences[3]);
    // Moments are sorted and non-overlapping.
    for (let i = 1; i < picked.moments.length; i++) {
      expect(picked.moments[i - 1].startSec).toBeLessThan(picked.moments[i].startSec);
      expect(picked.moments[i - 1].endSec).toBeLessThanOrEqual(picked.moments[i].startSec);
    }
  });

  it('empty speech is an error, never an empty success', () => {
    expect(() => pickZoomMoments([], { frequency: 'medium' })).toThrow(/no speech found/);
    expect(() => pickZoomMoments(null)).toThrow();
  });

  it('unknown frequency is an error', () => {
    const words = wordsFromSentences(['Hello world today.']);
    expect(() => pickZoomMoments(words, { frequency: 'ultra' })).toThrow(/unknown zoom frequency/);
  });
});

describe('zoomKeyframes', () => {
  it('ramps in and out around the peak scale', () => {
    const { keys, peakScale } = zoomKeyframes({ startSec: 10, endSec: 12 }, { scalePercent: 115 });
    expect(peakScale).toBe(115);
    expect(keys).toEqual([
      { timeSec: 10, scale: 100 },
      { timeSec: 10.5, scale: 115 },
      { timeSec: 11.5, scale: 115 },
      { timeSec: 12, scale: 100 },
    ]);
  });

  it('rejects non-punch scales', () => {
    expect(() => zoomKeyframes({ startSec: 0, endSec: 1 }, { scalePercent: 100 })).toThrow(/scalePercent/);
  });
});

describe('mergeZoomMoments', () => {
  it('merges overlaps and keeps order', () => {
    const merged = mergeZoomMoments([
      { startSec: 5, endSec: 7 },
      { startSec: 6, endSec: 9 },
      { startSec: 12, endSec: 13 },
    ]);
    expect(merged).toEqual([
      { startSec: 5, endSec: 9 },
      { startSec: 12, endSec: 13 },
    ]);
  });
});

describe('effect stacks (Drop AI\'s own format)', () => {
  it('built-in stacks validate and carry the Drop AI format', () => {
    expect(DROP_AI_STACKS.map((s) => s.name)).toEqual(['dropai-zoom-out-intro', 'dropai-punch-in']);
    for (const stack of DROP_AI_STACKS) {
      expect(stack.format).toBe(EFFECT_STACK_FORMAT);
      expect(validateEffectStack(stack).name).toBe(stack.name);
    }
    expect(findBuiltInStack('dropai-zoom-out-intro').effects[0].displayName).toBe('Transform');
    expect(findBuiltInStack('nope')).toBeNull();
  });

  it('parallel-array violations are typed errors', () => {
    const bad = {
      format: EFFECT_STACK_FORMAT,
      name: 'bad',
      effects: [{
        displayName: 'Transform',
        values: [],
        keyframes: [{ property: 'Scale', times: [0, 1], values: [100], interpolations: ['smooth', 'smooth'] }],
      }],
    };
    expect(() => validateEffectStack(bad)).toThrow(/parallel/);
    expect(() => validateEffectStack({ format: 'other/1', name: 'x', effects: [] })).toThrow(/unsupported effect-stack format/);
    expect(() => validateEffectStack({ format: EFFECT_STACK_FORMAT, name: 'x', effects: [] })).toThrow(/at least one effect/);
  });

  it('intro resolution shifts earlier by settleSec and drops keys past the out-point', () => {
    const stack = findBuiltInStack('dropai-zoom-out-intro');
    // Clip 10–11.5, intro settle 0.5: keys at 10 (clamped) and 11.
    const settled = resolveStackKeyframes(stack, { clipStartSec: 10, clipEndSec: 11.5, intro: true, settleSec: 0.5 });
    expect(settled.keys.map((k) => [k.timeSec, k.value])).toEqual([[10, 130], [11, 100]]);
    expect(settled.droppedKeys).toBe(0);
    // Same clip ending at 10.8: the 11s key is past the out-point.
    const dropped = resolveStackKeyframes(stack, { clipStartSec: 10, clipEndSec: 10.8, intro: true, settleSec: 0.5 });
    expect(dropped.keys.map((k) => [k.timeSec, k.value])).toEqual([[10, 130]]);
    expect(dropped.droppedKeys).toBe(1);
    // Non-intro: no shift.
    const plain = resolveStackKeyframes(stack, { clipStartSec: 10, clipEndSec: 12, intro: false });
    expect(plain.keys.map((k) => k.timeSec)).toEqual([10, 11.5]);
  });
});
