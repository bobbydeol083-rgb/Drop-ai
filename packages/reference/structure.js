// Drop AI — video structure analysis: hook, pacing curve, build/payoff.
// Copyright by Dork Industry.
//
// Derives the structural template from shot + rhythm data already in the DNA:
//   - Hook: first 3 seconds — shot count, pacing, motion (what grabs attention)
//   - Pacing curve: shot duration over time (accelerating? steady?)
//   - Build/payoff: where energy peaks (beat density + short shots cluster)
//
// No new tools needed — pure computation on DNA layers 1 + 11.

/**
 * Analyze the structural template of a reference video.
 * @param {Array<{index,start,end,duration}>} shots
 * @param {object} rhythm - rhythm profile from analyzeRhythm
 * @param {number} duration - total video duration (sec)
 * @returns {object} structure profile
 */
export function analyzeStructure(shots, rhythm, duration) {
  if (!shots.length || !duration) {
    return { error: 'insufficient data for structure analysis' };
  }

  // HOOK: first 3 seconds
  const hookShots = shots.filter((s) => s.start < 3);
  const hook = {
    durationSec: 3,
    shotCount: hookShots.length,
    avgShotSec: hookShots.length
      ? Number((hookShots.reduce((a, s) => a + s.duration, 0) / hookShots.length).toFixed(2))
      : 0,
    pattern: hookShots.length >= 3 ? 'rapid-fire' : hookShots.length === 2 ? 'two-beat' : 'single-take',
    note: hookShots.length >= 3
      ? 'Hook uses rapid cuts — replicate the energy, not the content.'
      : 'Hook holds on one shot — the grab comes from performance, not editing.',
  };

  // PACING CURVE: split into 5 equal segments, avg shot duration per segment
  const SEGMENTS = 5;
  const segLen = duration / SEGMENTS;
  const pacingCurve = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const segStart = i * segLen, segEnd = (i + 1) * segLen;
    const segShots = shots.filter((s) => s.start >= segStart && s.start < segEnd);
    pacingCurve.push({
      segment: i + 1,
      fromSec: Number(segStart.toFixed(1)),
      toSec: Number(segEnd.toFixed(1)),
      shotCount: segShots.length,
      avgShotSec: segShots.length
        ? Number((segShots.reduce((a, s) => a + s.duration, 0) / segShots.length).toFixed(2))
        : 0,
    });
  }
  // Trend: accelerating (shots getting shorter) / decelerating / steady
  const firstHalf = pacingCurve.slice(0, 2).reduce((a, s) => a + s.avgShotSec, 0) / 2;
  const secondHalf = pacingCurve.slice(-2).reduce((a, s) => a + s.avgShotSec, 0) / 2;
  const trend = secondHalf < firstHalf * 0.7 ? 'accelerating'
    : secondHalf > firstHalf * 1.4 ? 'decelerating' : 'steady';

  // BUILD/PAYOFF: find the highest-energy window (shortest avg shots + most beats)
  let peakSegment = 1, peakScore = 0;
  const beats = rhythm?.beats || [];
  for (let i = 0; i < SEGMENTS; i++) {
    const seg = pacingCurve[i];
    const segBeats = beats.filter((b) => b.time >= seg.fromSec && b.time < seg.toSec).length;
    // Energy = beat density / avg shot duration (shorter shots + more beats = higher)
    const score = seg.avgShotSec > 0 ? (segBeats / seg.avgShotSec) : 0;
    if (score > peakScore) { peakScore = score; peakSegment = i + 1; }
  }

  return {
    hook,
    pacingCurve,
    pacingTrend: trend,
    peakEnergy: {
      segment: peakSegment,
      fromSec: pacingCurve[peakSegment - 1].fromSec,
      toSec: pacingCurve[peakSegment - 1].toSec,
      note: 'Highest cut-density + beat-density window — the payoff/climax zone.',
    },
    applyNote: `Structure template: ${hook.pattern} hook (${hook.shotCount} shots in 3s), ` +
      `${trend} pacing across ${SEGMENTS} segments, energy peaks in segment ${peakSegment}. ` +
      `Map YOUR content onto this skeleton — same rhythm, your footage.`,
  };
}
