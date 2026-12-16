// Drop AI — filler-word detection (Phase C step 7).
// Copyright by Dork Industry.
//
// LOCAL match on the shared transcript store: transcript words in,
// filler spans out. No server, no model, no cloud of any kind. The word
// list below is Drop AI's own, written for this tool (common spoken
// hesitations and hedges); it is not copied from any other product's
// list. Multi-word fillers ("you know", "i mean", "sort of", "kind of")
// match consecutive transcript words. Spans merge when they overlap or
// sit closer than mergeGapSec, so "um, uh" becomes one cut, not two
// slivers. The result converts to a Drop AI cut plan for the existing
// preview/apply core — filler detection never deletes anything itself.

export const DROP_AI_FILLER_WORDS = [
  'um',
  'uh',
  'uhm',
  'umm',
  'erm',
  'ah',
  'hmm',
  'mm',
  'you know',
  'i mean',
  'sort of',
  'kind of',
  'basically',
  'actually',
  'literally',
];

function normalizeWord(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9']/g, '');
}

function phraseWordCount(phrase) {
  return phrase.trim().split(/\s+/).length;
}

/**
 * Find filler spans in timeline words.
 * @param {{ text: string, start: number, end: number }[]} words
 * @param {{ wordList?: string[], mergeGapSec?: number }} [opts]
 * @returns {{ spans: { start: number, end: number, text: string, words: string[] }[],
 *   matchedWordCount: number }}
 */
export function findFillerSpans(words, opts = {}) {
  if (!Array.isArray(words)) {
    throw new Error('transcript words must be an array of { text, start, end }');
  }
  const wordList = Array.isArray(opts.wordList) && opts.wordList.length > 0
    ? opts.wordList
    : DROP_AI_FILLER_WORDS;
  const mergeGapSec = opts.mergeGapSec === undefined || opts.mergeGapSec === null
    ? 0.25
    : opts.mergeGapSec;
  const singles = new Set();
  const phrases = [];
  for (const entry of wordList) {
    const norm = String(entry).toLowerCase().trim().replace(/\s+/g, ' ');
    if (!norm) continue;
    if (phraseWordCount(norm) === 1) singles.add(normalizeWord(norm));
    else phrases.push(norm.split(' '));
  }
  const sorted = [...words]
    .filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start);
  const normWords = sorted.map((w) => normalizeWord(w.text));
  const hits = [];
  let i = 0;
  while (i < sorted.length) {
    let matched = null;
    // Longest phrase first so "you know" wins over a lone "you".
    for (const phrase of phrases) {
      if (i + phrase.length > sorted.length) continue;
      let ok = true;
      for (let k = 0; k < phrase.length; k++) {
        if (normWords[i + k] !== phrase[k]) { ok = false; break; }
      }
      if (ok) { matched = phrase.length; break; }
    }
    if (matched === null && singles.has(normWords[i]) && normWords[i].length > 0) {
      matched = 1;
    }
    if (matched === null) {
      i += 1;
      continue;
    }
    const chunk = sorted.slice(i, i + matched);
    hits.push({
      start: chunk[0].start,
      end: chunk[chunk.length - 1].end,
      text: chunk.map((w) => w.text).join(' '),
      words: chunk.map((w) => w.text),
    });
    i += matched;
  }
  // Merge overlapping / near-adjacent hits.
  const spans = [];
  for (const hit of hits) {
    const last = spans[spans.length - 1];
    if (last && hit.start <= last.end + mergeGapSec) {
      last.end = Math.max(last.end, hit.end);
      last.text = `${last.text} ${hit.text}`;
      last.words = [...last.words, ...hit.words];
    } else {
      spans.push({ ...hit, words: [...hit.words] });
    }
  }
  const matchedWordCount = hits.reduce((n, h) => n + h.words.length, 0);
  return { spans, matchedWordCount };
}

/**
 * Convert filler spans to a Drop AI cut plan for roughcut_preview.
 * @param {{ start: number, end: number }[]} spans timeline seconds
 * @param {{ protectedRanges?: { startMs: number, endMs: number }[] }} [opts]
 */
export function fillerSpansToCutPlan(spans, opts = {}) {
  if (!Array.isArray(spans)) {
    throw new Error('filler spans must be an array');
  }
  const segments = spans
    .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start)
    .map((s, idx) => ({
      id: `filler-${idx + 1}`,
      startMs: Math.round(s.start * 1000),
      endMs: Math.round(s.end * 1000),
      action: 'cut',
    }));
  return {
    scope: 'full',
    segments,
    protectedRanges: Array.isArray(opts.protectedRanges) ? opts.protectedRanges : [],
  };
}
