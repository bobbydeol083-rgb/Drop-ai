// Drop AI — Phase C step 8 pure tests: steady-section analysis,
// quick-select fractions, selects-plan builder. No Premiere.
// Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import {
  findSteadyRanges,
  quickSelectRange,
  buildSelectsPlan,
} from '../plugins/premiere/mcp/broll-selects.js';

// Known shaky/steady sections: shaky 0–2s and 8–10s (diff 50),
// steady 2–8s (diff 5), sampled every 0.5s.
function steadyClipSamples() {
  const out = [];
  for (let t = 0; t <= 10; t += 0.5) {
    const steady = t >= 2 && t <= 8;
    out.push({ t: Math.round(t * 10) / 10, diff: steady ? 5 : 50 });
  }
  return out;
}

describe('findSteadyRanges', () => {
  it('returns steady ranges inside the steady sections only', () => {
    const ranges = findSteadyRanges(steadyClipSamples(), {
      shakeThreshold: 12,
      minSteadySec: 1.0,
      paddingSec: 0.25,
    });
    expect(ranges).toHaveLength(1);
    expect(ranges[0].start).toBe(2.25);
    expect(ranges[0].end).toBe(7.75);
    expect(ranges[0].rawStart).toBe(2);
    expect(ranges[0].rawEnd).toBe(8);
  });

  it('a clip with no steady footage returns no ranges (explicit, not a silent skip)', () => {
    const shaky = [
      { t: 0, diff: 60 },
      { t: 0.5, diff: 70 },
      { t: 1, diff: 55 },
    ];
    expect(findSteadyRanges(shaky)).toEqual([]);
  });

  it('a steady run shorter than minSteadySec after padding is dropped', () => {
    const brief = [
      { t: 0, diff: 50 },
      { t: 1, diff: 5 },
      { t: 1.5, diff: 5 },
      { t: 2, diff: 50 },
    ];
    expect(findSteadyRanges(brief, { minSteadySec: 1.0, paddingSec: 0.25 })).toEqual([]);
  });
});

describe('quickSelectRange', () => {
  it('keeps the middle fraction, bounded by ideal/max seconds', () => {
    // 10s clip: middle half is 2.5–7.5 (5s) -> centred to ideal 3s.
    expect(quickSelectRange(10, {})).toEqual({ startSec: 3.5, endSec: 6.5 });
    // 4s clip: middle half is 1–3 (2s) -> kept as-is (>= min, <= ideal).
    expect(quickSelectRange(4, {})).toEqual({ startSec: 1, endSec: 3 });
  });

  it('a clip too short for the minimum select is skipped with a reason', () => {
    const sel = quickSelectRange(0.5, {});
    expect(sel.skipped).toBe(true);
    expect(sel.reason).toMatch(/too short/);
  });
});

describe('buildSelectsPlan', () => {
  it('builds exactly the steady ranges plus quick fractions, and reports skips', () => {
    const plan = buildSelectsPlan(
      [
        { sourcePath: '/v/steady.mp4', steadyRanges: findSteadyRanges(steadyClipSamples()) },
        { sourcePath: '/v/shaky.mp4', steadyRanges: [] },
        { sourcePath: '/v/talking.mp4', durationSec: 10 },
      ],
      { sequenceName: 'Test Selects' }
    );
    expect(plan.sequenceName).toBe('Test Selects');
    expect(plan.items).toEqual([
      { sourcePath: '/v/steady.mp4', startSec: 2.25, endSec: 7.75, mode: 'steady' },
      { sourcePath: '/v/talking.mp4', startSec: 3.5, endSec: 6.5, mode: 'quick' },
    ]);
    expect(plan.skipped).toEqual([
      { sourcePath: '/v/shaky.mp4', reason: 'no steady footage in this clip' },
    ]);
  });

  it('an all-skipped build is a typed error, never an empty sequence', () => {
    expect(() =>
      buildSelectsPlan([{ sourcePath: '/v/shaky.mp4', steadyRanges: [] }])
    ).toThrow(/no selects could be built/);
    try {
      buildSelectsPlan([{ sourcePath: '/v/shaky.mp4', steadyRanges: [] }]);
    } catch (err) {
      expect(err.code).toBe('no-selects');
    }
  });
});
