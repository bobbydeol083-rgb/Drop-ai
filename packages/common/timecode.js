// Drop AI — Premiere Pro timecode / ticks utilities.
// Copyright by Dork Industry.
//
// Premiere Pro's ExtendScript timebase: 1 second = 254016000000 ticks.
// Ticks are 64-bit; this module keeps them as decimal strings to avoid
// float precision loss on long timelines (values exceed 2^53 past ~9.8h).

export const TICKS_PER_SECOND = 254016000000;

// Accept a number (e.g. 25, 29.97, 30), a numeric string ("25"),
// or a rational string ("30000/1001"). Returns fps as a number, or NaN.
export function fpsFromTimebase(timebase) {
  if (typeof timebase === 'number') {
    return timebase > 0 && Number.isFinite(timebase) ? timebase : NaN;
  }
  if (typeof timebase === 'string') {
    const s = timebase.trim();
    const rat = s.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (rat) {
      const den = Number.parseFloat(rat[2]);
      if (den === 0) return NaN;
      const v = Number.parseFloat(rat[1]) / den;
      return v > 0 && Number.isFinite(v) ? v : NaN;
    }
    const f = Number.parseFloat(s);
    return Number.isFinite(f) && f > 0 ? f : NaN;
  }
  return NaN;
}

function nominalFps(fps) {
  // Frame digits count against the nominal (integer) rate: 29.97 -> 30.
  return Math.max(1, Math.round(fps));
}

const pad2 = (n) => String(n).padStart(2, '0');

function toBigIntTicks(ticks) {
  if (typeof ticks === 'bigint') return ticks;
  const s = String(ticks).trim().split('.')[0];
  if (!/^-?\d+$/.test(s)) throw new Error(`invalid ticks value: ${JSON.stringify(ticks)}`);
  return BigInt(s);
}

// ticks (string|number|bigint) + timebase -> "HH:MM:SS:FF" (non-drop-frame).
// Throws on invalid timebase or negative ticks.
export function ticksToTimecode(ticks, timebase) {
  const fps = fpsFromTimebase(timebase);
  if (!Number.isFinite(fps)) throw new Error(`invalid timebase: ${JSON.stringify(timebase)}`);
  const t = toBigIntTicks(ticks);
  if (t < 0n) throw new Error('ticks must be non-negative');
  const ticksPerFrame = TICKS_PER_SECOND / fps;
  const totalFrames = Math.round(Number(t) / ticksPerFrame);
  const fr = nominalFps(fps);
  const ff = ((totalFrames % fr) + fr) % fr;
  const totalSeconds = Math.floor(totalFrames / fr);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}:${pad2(ff)}`;
}

// "HH:MM:SS:FF" (a ";" separator is accepted and treated as non-drop-frame)
// + timebase -> ticks as a decimal string. Throws on invalid input.
export function timecodeToTicks(tc, timebase) {
  const fps = fpsFromTimebase(timebase);
  if (!Number.isFinite(fps)) throw new Error(`invalid timebase: ${JSON.stringify(timebase)}`);
  const m = String(tc).trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[:;](\d{1,2})$/);
  if (!m) throw new Error(`invalid timecode (expected HH:MM:SS:FF): ${JSON.stringify(tc)}`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const ff = Number(m[4]);
  if (mm > 59 || ss > 59) throw new Error(`invalid timecode components: ${JSON.stringify(tc)}`);
  const fr = nominalFps(fps);
  if (ff >= fr) throw new Error(`frame ${ff} out of range for ${fr} fps: ${JSON.stringify(tc)}`);
  const totalFrames = (hh * 3600 + mm * 60 + ss) * fr + ff;
  return String(Math.round(totalFrames * (TICKS_PER_SECOND / fps)));
}
