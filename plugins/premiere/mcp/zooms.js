// Drop AI — Zooms: local rules-based moment picking + keyframe sampling
// (Phase C step 11).
// Copyright by Dork Industry.
//
// Detection is LOCAL and RULES-BASED in version one: no server detect
// call, no LLM, no cloud of any kind — this module never performs a
// network request and contains no remote endpoint reference. Input is
// the shared local transcript store's words; output
// is a moment list that the local adjustment-layer applier
// (__dropai.applyZooms) turns into Transform keyframes.
//
// Picking rules (Drop AI's own): the transcript is split into sentences
// at punctuation or at word gaps of at least sentenceGapSec; each
// sentence scores for emphasis markers (a short Drop AI emphasis list),
// for questions/exclamations, for length near the ideal sentence, and
// for opening the transcript. The target count comes from Drop AI's own
// frequency table (words per zoom: low 120, medium 60, high 25,
// clamped to 1..12 moments). Moments are padded, then merged on
// overlap. A transcript with no words is an error, never an empty
// success — the roadmap's empty-speech gate, kept locally.

export const ZOOM_WORDS_PER_ZOOM = { low: 120, medium: 60, high: 25 };
export const ZOOM_COUNT_MAX = 12;

export const DROP_AI_EMPHASIS_WORDS = [
  'important',
  'remember',
  'never',
  'always',
  'secret',
  'free',
  'now',
  'look',
  'watch',
  'stop',
  'exactly',
  'guaranteed',
];

function normalizeWord(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9']/g, '');
}

function sentenceEndPunctuation(text) {
  return /[.!?…]+$/.test(String(text || '').trim());
}

/** Split timeline words into sentences: { start, end, text, words }. */
export function splitTranscriptSentences(words, opts = {}) {
  const gapSec = opts.sentenceGapSec === undefined || opts.sentenceGapSec === null
    ? 0.8
    : opts.sentenceGapSec;
  const sorted = [...words]
    .filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start);
  const sentences = [];
  let cur = [];
  const flush = () => {
    if (cur.length === 0) return;
    sentences.push({
      start: cur[0].start,
      end: cur[cur.length - 1].end,
      text: cur.map((w) => w.text).join(' '),
      words: cur,
    });
    cur = [];
  };
  for (let i = 0; i < sorted.length; i++) {
    const w = sorted[i];
    if (cur.length > 0 && w.start - cur[cur.length - 1].end >= gapSec) {
      flush();
    }
    cur.push(w);
    if (sentenceEndPunctuation(w.text)) {
      flush();
    }
  }
  flush();
  return sentences;
}

function scoreSentence(sentence, index, emphasis) {
  let score = 0;
  const text = sentence.text;
  const normWords = sentence.words.map((w) => normalizeWord(w.text));
  for (const w of normWords) {
    if (emphasis.has(w)) score += 3;
  }
  if (/[?!]/.test(text)) score += 2;
  if (index === 0) score += 1;
  // Prefer sentences near 8 words: too short is a fragment, too long
  // is a ramble. Score peaks at 8 and falls off either side.
  const len = sentence.words.length;
  score += Math.max(0, 4 - Math.abs(len - 8) / 2);
  return score;
}

/**
 * Pick zoom moments from transcript words.
 * @param {{ text: string, start: number, end: number }[]} words
 * @param {{ frequency?: string, padBeforeSec?: number, padAfterSec?: number }} [opts]
 * @returns {{ moments: { startSec, endSec, text, score }[], targetCount: number, wordCount: number }}
 */
export function pickZoomMoments(words, opts = {}) {
  if (!Array.isArray(words) || words.length === 0) {
    throw new Error('zoom picking needs a transcript with at least one word — no speech found, nothing to zoom on');
  }
  const frequency = opts.frequency || 'medium';
  const perZoom = ZOOM_WORDS_PER_ZOOM[frequency];
  if (!perZoom) {
    throw new Error(`unknown zoom frequency "${String(frequency)}" — want low, medium or high`);
  }
  const padBefore = opts.padBeforeSec === undefined || opts.padBeforeSec === null ? 0.2 : opts.padBeforeSec;
  const padAfter = opts.padAfterSec === undefined || opts.padAfterSec === null ? 0.3 : opts.padAfterSec;
  const targetCount = Math.max(1, Math.min(ZOOM_COUNT_MAX, Math.round(words.length / perZoom)));
  const emphasis = new Set(DROP_AI_EMPHASIS_WORDS);
  const sentences = splitTranscriptSentences(words);
  if (sentences.length === 0) {
    throw new Error('zoom picking needs a transcript with at least one word — no speech found, nothing to zoom on');
  }
  const scored = sentences.map((s, idx) => ({ ...s, score: scoreSentence(s, idx, emphasis) }));
  scored.sort((a, b) => b.score - a.score || a.start - b.start);
  const picked = scored.slice(0, targetCount).sort((a, b) => a.start - b.start);
  const moments = [];
  for (const s of picked) {
    const start = Math.max(0, Math.round((s.start - padBefore) * 1000) / 1000);
    const end = Math.round((s.end + padAfter) * 1000) / 1000;
    const last = moments[moments.length - 1];
    if (last && start <= last.endSec) {
      last.endSec = Math.max(last.endSec, end);
      last.text = `${last.text} ${s.text}`;
      last.score = Math.max(last.score, s.score);
    } else {
      moments.push({ startSec: start, endSec: end, text: s.text, score: Math.round(s.score * 10) / 10 });
    }
  }
  return { moments, targetCount, wordCount: words.length };
}

/**
 * Sample Transform Scale keyframes for one zoom moment.
 * smooth-in-ramp-out (default): hold 100%, ramp to peak, hold, ramp
 * back. linear: same times, straight interpolation. Times are seconds
 * relative to the timeline (absolute, not clip-relative).
 */
export function zoomKeyframes(moment, opts = {}) {
  const scalePercent = opts.scalePercent === undefined || opts.scalePercent === null
    ? 115
    : opts.scalePercent;
  const easing = opts.easing || 'smooth-in-ramp-out';
  if (!(scalePercent > 100) || scalePercent > 300) {
    throw new Error('zoom scalePercent must be > 100 and <= 300');
  }
  if (easing !== 'smooth-in-ramp-out' && easing !== 'linear') {
    throw new Error(`unknown zoom easing "${String(easing)}" — want smooth-in-ramp-out or linear`);
  }
  const { startSec, endSec } = moment;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    throw new Error('zoom moment needs startSec < endSec');
  }
  const dur = endSec - startSec;
  const ramp = Math.min(dur * 0.25, 0.5);
  const keys = [
    { timeSec: Math.round(startSec * 1000) / 1000, scale: 100 },
    { timeSec: Math.round((startSec + ramp) * 1000) / 1000, scale: scalePercent },
    { timeSec: Math.round((endSec - ramp) * 1000) / 1000, scale: scalePercent },
    { timeSec: Math.round(endSec * 1000) / 1000, scale: 100 },
  ];
  return { keys, easing, peakScale: scalePercent };
}

/** Merge overlapping moments (start/end seconds), preserving order. */
export function mergeZoomMoments(moments) {
  const sorted = [...moments]
    .filter((m) => m && Number.isFinite(m.startSec) && Number.isFinite(m.endSec) && m.endSec > m.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  const out = [];
  for (const m of sorted) {
    const last = out[out.length - 1];
    if (last && m.startSec <= last.endSec) {
      last.endSec = Math.max(last.endSec, m.endSec);
    } else {
      out.push({ ...m });
    }
  }
  return out;
}
