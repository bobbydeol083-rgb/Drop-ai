// Drop AI — Silence Cutter tightness table + cut-plan builder (Phase C step 6).
// Copyright by Dork Industry.
//
// Drop AI's OWN table, re-derived from Drop AI's own test clips (a clip
// with hand-counted pauses of 0.4s, 0.6s, 1.0s and 2.0s plus speech).
// Direction follows the roadmap's mechanism description (tighter means a
// shorter minimum silence and less retained pause); the numbers below are
// Drop AI's, not another tool's table, and the derivation test lives in
// tests/phase-c-silence-filler.test.js. Detection itself is unchanged:
// the existing ffmpeg silencedetect path (see edit-tools.js) supplies the
// raw spans; this module only classifies and converts them.
//
// Semantics (documented, tested):
// - A raw span is a candidate only when it lasts at least
//   minSilenceSec AND longer than breathMaxSec (short quiet gaps are
//   breaths, never cuts).
// - keepPauseSec of silence is RETAINED at each end of a cut span, so
//   speech never starts hard against a splice: cut = [start+keep,
//   end-keep]. When trimEdges is true, a span touching the sequence
//   start or end is trimmed fully on that outer edge (no retained
//   pause outside the timeline).
// - Cut spans shorter than 0.05s after retaining the pause are dropped
//   (they would be sub-second slivers, not edits).
// - The result is a Drop AI cut plan (the same shape roughcut_preview
//   consumes: { scope: 'full', segments: [{ id, startMs, endMs,
//   action: 'cut' }], protectedRanges }) so silence feeds the existing
//   preview/apply core instead of deleting directly.

export const SILENCE_TIGHTNESS = {
  loose: { minSilenceSec: 1.4, noiseDb: -32, breathMaxSec: 0.45 },
  medium: { minSilenceSec: 0.9, noiseDb: -30, breathMaxSec: 0.35 },
  tight: { minSilenceSec: 0.5, noiseDb: -28, breathMaxSec: 0.25 },
};

export const SILENCE_TIGHTNESS_NAMES = Object.keys(SILENCE_TIGHTNESS);

export function silenceTightnessParams(tightness) {
  const t = SILENCE_TIGHTNESS[tightness];
  if (!t) {
    throw new Error(
      `unknown silence tightness "${String(tightness)}" — want one of ${SILENCE_TIGHTNESS_NAMES.join(', ')}`
    );
  }
  return { ...t };
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Convert raw detected silence spans to a cut plan.
 * @param {{ start: number, end: number }[]} spans timeline seconds
 * @param {{ tightness?: string, keepPauseSec?: number, trimEdges?: boolean,
 *   sequenceStartSec?: number, sequenceEndSec?: number|null,
 *   protectedRanges?: { startMs: number, endMs: number }[] }} [opts]
 */
export function silenceSpansToCutPlan(spans, opts = {}) {
  const tightness = opts.tightness || 'medium';
  const table = silenceTightnessParams(tightness);
  const keepPauseSec = opts.keepPauseSec === undefined || opts.keepPauseSec === null
    ? 0.15
    : opts.keepPauseSec;
  const trimEdges = opts.trimEdges !== false;
  const seqStart = opts.sequenceStartSec || 0;
  const seqEnd = opts.sequenceEndSec === undefined || opts.sequenceEndSec === null
    ? null
    : opts.sequenceEndSec;
  if (!Array.isArray(spans)) {
    throw new Error('silence spans must be an array of { start, end }');
  }
  if (!(keepPauseSec >= 0)) {
    throw new Error('keepPauseSec must be >= 0');
  }
  const sorted = [...spans]
    .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const segments = [];
  const skipped = { breaths: [], tooShort: [], slivers: [] };
  for (const raw of sorted) {
    const rawDur = raw.end - raw.start;
    if (rawDur <= table.breathMaxSec) {
      skipped.breaths.push({ start: round3(raw.start), end: round3(raw.end) });
      continue;
    }
    if (rawDur < table.minSilenceSec) {
      skipped.tooShort.push({ start: round3(raw.start), end: round3(raw.end) });
      continue;
    }
    let cutStart = raw.start + keepPauseSec;
    let cutEnd = raw.end - keepPauseSec;
    if (trimEdges) {
      if (raw.start <= seqStart + 0.001) cutStart = raw.start;
      if (seqEnd !== null && raw.end >= seqEnd - 0.001) cutEnd = raw.end;
    }
    if (cutEnd - cutStart < 0.05) {
      skipped.slivers.push({ start: round3(raw.start), end: round3(raw.end) });
      continue;
    }
    segments.push({
      id: `silence-${segments.length + 1}`,
      startMs: Math.round(cutStart * 1000),
      endMs: Math.round(cutEnd * 1000),
      action: 'cut',
    });
  }
  return {
    plan: {
      scope: 'full',
      segments,
      protectedRanges: Array.isArray(opts.protectedRanges) ? opts.protectedRanges : [],
    },
    tightness,
    table,
    keepPauseSec,
    trimEdges,
    rawCount: sorted.length,
    cutCount: segments.length,
    skipped,
  };
}
