// Drop AI — unit tests for @drop-ai/common timecode utilities.
import { describe, it, expect } from 'vitest';
import {
  TICKS_PER_SECOND,
  fpsFromTimebase,
  ticksToTimecode,
  timecodeToTicks,
} from '../packages/common/timecode.js';

describe('TICKS_PER_SECOND', () => {
  it('matches the Premiere Pro ExtendScript constant', () => {
    expect(TICKS_PER_SECOND).toBe(254016000000);
  });
});

describe('fpsFromTimebase', () => {
  it('accepts numbers', () => {
    expect(fpsFromTimebase(25)).toBe(25);
    expect(fpsFromTimebase(29.97)).toBeCloseTo(29.97, 5);
  });
  it('accepts numeric strings', () => {
    expect(fpsFromTimebase('30')).toBe(30);
  });
  it('accepts rational strings', () => {
    expect(fpsFromTimebase('30000/1001')).toBeCloseTo(29.97002997, 5);
  });
  it('rejects garbage', () => {
    expect(fpsFromTimebase('abc')).toBeNaN();
    expect(fpsFromTimebase(0)).toBeNaN();
    expect(fpsFromTimebase(-25)).toBeNaN();
    expect(fpsFromTimebase('10/0')).toBeNaN();
    expect(fpsFromTimebase(null)).toBeNaN();
  });
});

describe('ticksToTimecode', () => {
  it('converts zero', () => {
    expect(ticksToTimecode('0', 25)).toBe('00:00:00:00');
  });
  it('converts one second at 25fps', () => {
    expect(ticksToTimecode('254016000000', 25)).toBe('00:00:01:00');
  });
  it('converts one minute at 25fps', () => {
    expect(ticksToTimecode('15240960000000', 25)).toBe('00:01:00:00');
  });
  it('handles 29.97 via nominal 30fps frame digits', () => {
    // 30 frames at 30000/1001 ≈ 1.001s of ticks must read as 00:00:01:00
    const oneSecTicks = timecodeToTicks('00:00:01:00', '30000/1001');
    expect(ticksToTimecode(oneSecTicks, '30000/1001')).toBe('00:00:01:00');
  });
  it('accepts number and bigint ticks', () => {
    expect(ticksToTimecode(0, 25)).toBe('00:00:00:00');
    expect(ticksToTimecode(254016000000n, 25)).toBe('00:00:01:00');
  });
  it('throws on invalid input', () => {
    expect(() => ticksToTimecode('0', 0)).toThrow(/invalid timebase/);
    expect(() => ticksToTimecode('-5', 25)).toThrow(/non-negative/);
    expect(() => ticksToTimecode('nope', 25)).toThrow(/invalid ticks/);
  });
});

describe('timecodeToTicks', () => {
  it('converts one second at 25fps', () => {
    expect(timecodeToTicks('00:00:01:00', 25)).toBe('254016000000');
  });
  it('converts one minute at 25fps', () => {
    expect(timecodeToTicks('00:01:00:00', 25)).toBe('15240960000000');
  });
  it('accepts a drop-frame separator (treated as non-drop)', () => {
    expect(timecodeToTicks('00:00:01;00', 25)).toBe('254016000000');
  });
  it('round-trips', () => {
    for (const tc of ['00:00:00:00', '01:23:45:12', '10:00:00:00']) {
      expect(ticksToTimecode(timecodeToTicks(tc, 25), 25)).toBe(tc);
    }
  });
  it('throws on invalid input', () => {
    expect(() => timecodeToTicks('nope', 25)).toThrow(/invalid timecode/);
    expect(() => timecodeToTicks('00:00:00:30', 25)).toThrow(/out of range/);
    expect(() => timecodeToTicks('00:99:00:00', 25)).toThrow(/invalid timecode components/);
    expect(() => timecodeToTicks('00:00:01:00', 'bogus')).toThrow(/invalid timebase/);
  });
});
