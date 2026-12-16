// Drop AI — b-roll insert ExtendScript builder tests.
// Copyright by Dork Industry.
//
// Regression test for the boss-reported bug: "Insert at Playhead" pasted the
// WHOLE source video as an overlay instead of the detected segment. Root
// causes fixed in buildBrollInsertJsx: (1) the inserted clip was located via
// track.clips[numItems-1], but insertClip() ripples, so the new clip is not
// necessarily last when the track already has clips after the playhead;
// (2) the trim is now read back (inPoint/outPoint vs expected) so the panel
// reports honestly instead of claiming success.

import { describe, it, expect, beforeAll } from 'vitest';

let B;
beforeAll(async () => {
  const mod = await import('../plugins/premiere/cep/js/jsx-builders.js');
  B = mod.default || globalThis.DropAiJsxBuilders;
});

const SEG = {
  sourcePath: 'D:\\code sell directory\\@ELEVENPERCENT - Apple Glass 1 (VERTICAL).mogrt',
  start: 2.1,
  end: 5.1,
};

describe('buildBrollInsertJsx', () => {
  it('is exported', () => {
    expect(typeof B.buildBrollInsertJsx).toBe('function');
  });

  it('computes ticks from seconds with the Premiere constant', () => {
    const jsx = B.buildBrollInsertJsx(SEG);
    // 2.1 * 254016000000 = 533433600000 ; 5.1 * 254016000000 = 1295481600000
    expect(jsx).toContain('"533433600000"');
    expect(jsx).toContain('"1295481600000"');
  });

  it('finds the inserted clip by timeline start ticks, not numItems-1', () => {
    const jsx = B.buildBrollInsertJsx(SEG);
    expect(jsx).toContain('track.clips[ci].start.ticks');
    expect(jsx).not.toContain('track.clips[n - 1]');
    expect(jsx).toContain('inserted clip not found at playhead');
  });

  it('reads the trim back for honest reporting', () => {
    const jsx = B.buildBrollInsertJsx(SEG);
    expect(jsx).toContain('expectIn:');
    expect(jsx).toContain('expectOut:');
    expect(jsx).toContain('clip.inPoint = inT; clip.outPoint = outT;');
  });

  it('quotes tricky Windows paths safely (spaces, @, parentheses)', () => {
    const jsx = B.buildBrollInsertJsx(SEG);
    // JSON.stringify keeps the path intact inside the generated script.
    expect(jsx).toContain(JSON.stringify(SEG.sourcePath));
    // The generated script must remain syntactically balanced.
    const opens = (jsx.match(/\{/g) || []).length;
    const closes = (jsx.match(/\}/g) || []).length;
    expect(closes).toBeGreaterThanOrEqual(opens);
  });

  it('throws on invalid segments instead of generating garbage', () => {
    expect(() => B.buildBrollInsertJsx({ sourcePath: 'x.mp4', start: 5, end: 5 })).toThrow(/end > start/);
    expect(() => B.buildBrollInsertJsx({ sourcePath: '', start: 0, end: 1 })).toThrow(/sourcePath/);
  });
});
