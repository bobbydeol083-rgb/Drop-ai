// Drop AI — B-roll selects (Phase C step 8).
// Copyright by Dork Industry.
//
// LOCAL steady-section analysis + selects-sequence builder, in Drop AI's
// own terms. Analysis input is a per-frame difference series (the same
// Node-side RGB frame-diff discipline Drop AI already uses elsewhere:
// each sample is { t, diff } in seconds / arbitrary difference units).
// A steady run is a maximal run of samples at or below shakeThreshold
// lasting at least minSteadySec; paddingSec is shaved from each end so
// a select never starts on a shake boundary. Quick select keeps a
// fraction window of a clip (default the middle half), bounded by
// minSec / idealSec / maxSec. Neither function touches Premiere: the
// selects plan they return is what the JSX builder
// (__dropai.buildSelectsSequence / placeSelectsAtMarkers) executes,
// and per-clip skips are reported, never hidden.

export function findSteadyRanges(samples, opts = {}) {
  if (!Array.isArray(samples)) {
    throw new Error('frame-diff samples must be an array of { t, diff }');
  }
  const threshold = opts.shakeThreshold === undefined || opts.shakeThreshold === null
    ? 12
    : opts.shakeThreshold;
  const minSteadySec = opts.minSteadySec === undefined || opts.minSteadySec === null
    ? 1.0
    : opts.minSteadySec;
  const paddingSec = opts.paddingSec === undefined || opts.paddingSec === null
    ? 0.25
    : opts.paddingSec;
  if (!(threshold >= 0) || !(minSteadySec > 0) || !(paddingSec >= 0)) {
    throw new Error('shakeThreshold >= 0, minSteadySec > 0 and paddingSec >= 0 are required');
  }
  const clean = samples
    .filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.diff))
    .sort((a, b) => a.t - b.t);
  const ranges = [];
  let runStart = null;
  let runEnd = null;
  const flush = () => {
    if (runStart === null) return;
    const rawStart = runStart;
    const rawEnd = runEnd;
    const start = rawStart + paddingSec;
    const end = rawEnd - paddingSec;
    if (end - start >= minSteadySec) {
      ranges.push({
        start: Math.round(start * 1000) / 1000,
        end: Math.round(end * 1000) / 1000,
        rawStart: Math.round(rawStart * 1000) / 1000,
        rawEnd: Math.round(rawEnd * 1000) / 1000,
      });
    }
    runStart = null;
    runEnd = null;
  };
  for (const s of clean) {
    if (s.diff <= threshold) {
      if (runStart === null) runStart = s.t;
      runEnd = s.t;
    } else {
      flush();
    }
  }
  flush();
  return ranges;
}

/**
 * Quick-select window for one clip: keep the middle fraction, bounded
 * by min/ideal/max seconds. Returns { startSec, endSec } or
 * { skipped, reason } when the clip cannot yield a usable select.
 */
export function quickSelectRange(durationSec, opts = {}) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { skipped: true, reason: 'clip duration is not a positive number' };
  }
  const minSec = opts.minSec === undefined || opts.minSec === null ? 1 : opts.minSec;
  const idealSec = opts.idealSec === undefined || opts.idealSec === null ? 3 : opts.idealSec;
  const maxSec = opts.maxSec === undefined || opts.maxSec === null ? 5 : opts.maxSec;
  const keepStart = opts.keepStart === undefined || opts.keepStart === null ? 0.25 : opts.keepStart;
  const keepEnd = opts.keepEnd === undefined || opts.keepEnd === null ? 0.75 : opts.keepEnd;
  if (!(minSec > 0) || !(idealSec >= minSec) || !(maxSec >= idealSec) || !(keepEnd > keepStart)) {
    throw new Error('quick-select bounds must satisfy 0 < minSec <= idealSec <= maxSec and keepStart < keepEnd');
  }
  let start = durationSec * keepStart;
  let end = durationSec * keepEnd;
  if (end - start > maxSec) {
    const mid = (start + end) / 2;
    start = mid - maxSec / 2;
    end = mid + maxSec / 2;
  } else if (end - start > idealSec) {
    const mid = (start + end) / 2;
    start = mid - idealSec / 2;
    end = mid + idealSec / 2;
  }
  if (end - start < minSec) {
    return { skipped: true, reason: `clip is too short for a ${minSec}s select (${durationSec}s)` };
  }
  start = Math.max(0, start);
  end = Math.min(durationSec, end);
  if (end - start < minSec) {
    return { skipped: true, reason: `clip is too short for a ${minSec}s select (${durationSec}s)` };
  }
  return { startSec: Math.round(start * 1000) / 1000, endSec: Math.round(end * 1000) / 1000 };
}

/**
 * Build a selects plan from analysed clips. Each clip supplies either
 * steadyRanges (analysis mode) or durationSec (quick-select mode).
 * Returns { items, skipped, sequenceName } — items are
 * { sourcePath, startSec, endSec, mode } in timeline order; skipped
 * entries name the clip and the reason, and an all-skipped build is a
 * typed error (the caller must not build an empty selects sequence).
 */
export function buildSelectsPlan(clips, opts = {}) {
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error('b-roll selects need at least one clip');
  }
  const sequenceName = opts.sequenceName || 'DropAI Selects';
  const stabilize = opts.stabilize === true;
  const items = [];
  const skipped = [];
  for (const clip of clips) {
    const sourcePath = clip && clip.sourcePath;
    if (!sourcePath) {
      skipped.push({ clip: null, reason: 'clip has no sourcePath' });
      continue;
    }
    if (Array.isArray(clip.steadyRanges)) {
      if (clip.steadyRanges.length === 0) {
        skipped.push({ sourcePath, reason: 'no steady footage in this clip' });
        continue;
      }
      for (const r of clip.steadyRanges) {
        if (r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start) {
          items.push({ sourcePath, startSec: r.start, endSec: r.end, mode: 'steady' });
        }
      }
      continue;
    }
    if (Number.isFinite(clip.durationSec)) {
      const sel = quickSelectRange(clip.durationSec, opts);
      if (sel.skipped) {
        skipped.push({ sourcePath, reason: sel.reason });
        continue;
      }
      items.push({ sourcePath, startSec: sel.startSec, endSec: sel.endSec, mode: 'quick' });
      continue;
    }
    skipped.push({ sourcePath, reason: 'clip supplies neither steadyRanges nor durationSec' });
  }
  if (items.length === 0) {
    const err = new Error(
      `no selects could be built — every clip was skipped: ${skipped.map((s) => s.reason).join('; ')}`
    );
    err.code = 'no-selects';
    err.skipped = skipped;
    throw err;
  }
  return { items, skipped, sequenceName, stabilize };
}
