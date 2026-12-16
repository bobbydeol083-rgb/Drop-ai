// Drop AI — pure-function tests for the timeline-mapping helpers used by the
// one-click Silence Cutter / Transcribe features.
// Copyright by Dork Industry.
import { describe, it, expect } from 'vitest';
import {
  mergeSpans,
  mapSpansToTimeline,
  mapWordsToTimeline,
} from '../packages/reference/index.js';
import { wordsToSrt } from '../packages/common/index.js';

describe('mergeSpans', () => {
  it('merges overlapping spans and sorts by start', () => {
    const out = mergeSpans([
      { start: 5, end: 7 },
      { start: 1, end: 3 },
      { start: 2.5, end: 6 },
    ]);
    expect(out).toEqual([{ start: 1, end: 7 }]);
  });

  it('merges adjacent spans within epsilon', () => {
    const out = mergeSpans([
      { start: 1, end: 2 },
      { start: 2.0005, end: 3 },
    ]);
    expect(out).toEqual([{ start: 1, end: 3 }]);
  });

  it('keeps disjoint spans separate', () => {
    const out = mergeSpans([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ]);
    expect(out).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ]);
  });

  it('drops invalid spans and handles empty input', () => {
    expect(mergeSpans([])).toEqual([]);
    expect(mergeSpans(null)).toEqual([]);
    expect(
      mergeSpans([{ start: 3, end: 3 }, { start: 5, end: 4 }, { start: 1, end: 2 }])
    ).toEqual([{ start: 1, end: 2 }]);
  });
});

describe('mapSpansToTimeline', () => {
  const sources = [
    { mediaPath: '/v/a.mp4', startSec: 10, inPointSec: 2, durationSec: 20, clipName: 'a', trackIndex: 0 },
    { mediaPath: '/v/b.mp4', startSec: 40, inPointSec: 0, durationSec: 10, clipName: 'b', trackIndex: 0 },
  ];

  it('maps source-time spans to timeline time via inPoint offset', () => {
    // source span [3,5] on clip a (inPoint 2, timeline start 10) -> [11,13]
    const out = mapSpansToTimeline({ '/v/a.mp4': [{ start: 3, end: 5 }] }, sources);
    expect(out).toHaveLength(1);
    expect(out[0].start).toBeCloseTo(11, 3);
    expect(out[0].end).toBeCloseTo(13, 3);
  });

  it('clamps spans to the clip bounds', () => {
    // source span extends past the clip end (clip a covers timeline 10..30)
    const out = mapSpansToTimeline({ '/v/a.mp4': [{ start: 0, end: 100 }] }, sources);
    expect(out).toHaveLength(1);
    expect(out[0].start).toBeCloseTo(10, 3);
    expect(out[0].end).toBeCloseTo(30, 3);
  });

  it('drops spans fully outside the clip and merges overlaps across clips', () => {
    const out = mapSpansToTimeline(
      {
        '/v/a.mp4': [{ start: 100, end: 200 }], // outside clip a entirely
        '/v/b.mp4': [
          { start: 1, end: 3 }, // -> timeline 41..43
          { start: 2.5, end: 4 }, // -> timeline 42.5..44, overlaps -> merged
        ],
      },
      sources
    );
    expect(out).toHaveLength(1);
    expect(out[0].start).toBeCloseTo(41, 3);
    expect(out[0].end).toBeCloseTo(44, 3);
  });

  it('returns [] when a file has no spans entry', () => {
    expect(mapSpansToTimeline({}, sources)).toEqual([]);
  });
});

describe('mapWordsToTimeline', () => {
  it('offsets words by (clipStart - inPoint) and clamps to the clip', () => {
    const sources = [
      { mediaPath: '/v/a.mp4', startSec: 10, inPointSec: 2, durationSec: 20 },
    ];
    const out = mapWordsToTimeline(
      { '/v/a.mp4': [{ text: 'hello', start: 2.5, end: 3.0 }] },
      sources
    );
    expect(out).toEqual([{ text: 'hello', start: 10.5, end: 11 }]);
  });

  it('drops words outside the clip and sorts by start', () => {
    const sources = [
      { mediaPath: '/v/a.mp4', startSec: 10, inPointSec: 0, durationSec: 5 },
    ];
    const out = mapWordsToTimeline(
      {
        '/v/a.mp4': [
          { text: 'late', start: 9, end: 10 }, // after clip end
          { text: 'b', start: 2, end: 2.5 },
          { text: 'a', start: 1, end: 1.5 },
        ],
      },
      sources
    );
    expect(out.map((w) => w.text)).toEqual(['a', 'b']);
  });
});

describe('wordsToSrt', () => {
  it('builds numbered cues with SRT timestamps', () => {
    const srt = wordsToSrt([
      { text: 'hello', start: 1.0, end: 1.4 },
      { text: 'world', start: 1.6, end: 2.0 },
    ]);
    expect(srt).toContain('1\n00:00:01,000 --> 00:00:02,000\nhello world');
  });

  it('starts a new cue on gaps > 0.7s', () => {
    const srt = wordsToSrt([
      { text: 'one', start: 1.0, end: 1.4 },
      { text: 'two', start: 5.0, end: 5.4 },
    ]);
    expect(srt).toContain('1\n00:00:01,000 --> 00:00:01,400\none');
    expect(srt).toContain('2\n00:00:05,000 --> 00:00:05,400\ntwo');
  });

  it('returns empty string for empty input', () => {
    expect(wordsToSrt([])).toBe('');
  });
});
