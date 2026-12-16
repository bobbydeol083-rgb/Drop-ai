// Drop AI — local transcript store + caption paging (Phase B).
// Copyright by Dork Industry.
//
// LOCAL ONLY: transcripts never leave the machine. One stored transcript
// feeds captions (captions_mogrt_create) and, later, zooms/filler — one
// transcript, many tools. No cloud transcription, no external API.
//
// Layout: in-memory Map always; when constructed with a dir, transcripts
// also persist as JSON files (<dir>/<id>.json) so a re-render survives
// an MCP restart. The placement registry (pageKey -> timeline location)
// is deliberately process-lifetime: timeline state changes across
// restarts, and the update path re-verifies (clip-not-found falls back
// to a fresh place) instead of trusting a stale record.

import fs from 'node:fs';
import path from 'node:path';

export const TRANSCRIPT_TICKS_PER_SECOND = 254016000000;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/** Stable page identity: transcript + page index + rounded start ticks. */
export function pageKeyFor(transcriptId, pageIndex, pageStartSec) {
  return `${transcriptId}:${pageIndex}:${Math.round(pageStartSec * TRANSCRIPT_TICKS_PER_SECOND)}`;
}

function validateWords(words) {
  if (!Array.isArray(words)) {
    throw new Error('transcript words must be an array of { text, start, end }');
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (
      !w ||
      typeof w.text !== 'string' ||
      !Number.isFinite(w.start) ||
      !Number.isFinite(w.end) ||
      w.end < w.start
    ) {
      throw new Error(
        `invalid transcript word at index ${i}: want { text: string, start: number, end: number } with end >= start`
      );
    }
  }
}

/**
 * Chunk timeline words into caption pages.
 *
 * Rules (Drop AI's own, from the project-32 evidence — not another tool's
 * numbers): greedy fill up to wordsPerPage words per page; a trailing
 * page shorter than minPageSec merges into its neighbour instead of
 * standing alone, because sub-second MOGRT clips break project saves.
 * A page that still cannot reach minPageSec (the whole transcript is
 * fast, or a middle page of rapid speech) is flagged `short: true` and
 * reported — never silently dropped, never silently stretched.
 *
 * @param {{ text: string, start: number, end: number }[]} words timeline words
 * @param {{ wordsPerPage?: number, minPageSec?: number }} [opts]
 * @returns {{ index: number, text: string, start: number, end: number,
 *   duration: number, wordCount: number, short: boolean, merged: boolean }[]}
 */
export function chunkWordsToPages(words, { wordsPerPage = 8, minPageSec = 1.0 } = {}) {
  validateWords(words);
  const cap = Math.max(1, Math.floor(wordsPerPage) || 8);
  const minSec = minPageSec > 0 ? minPageSec : 1.0;
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const pages = [];
  let cur = [];
  const flush = () => {
    if (cur.length === 0) {
      return;
    }
    const start = cur[0].start;
    const end = cur[cur.length - 1].end;
    pages.push({
      index: pages.length,
      text: cur.map((w) => w.text).join(' '),
      start: round3(start),
      end: round3(end),
      duration: round3(end - start),
      wordCount: cur.length,
      short: false,
      merged: false,
    });
    cur = [];
  };
  for (const w of sorted) {
    cur.push(w);
    if (cur.length >= cap) {
      flush();
    }
  }
  flush();
  // Trailing-short-page merge. Loop so a fast tail collapses fully; the
  // absorbing page may exceed the word cap (accepted: a slightly long
  // phrase is safe, a sub-second clip is not).
  while (pages.length > 1) {
    const last = pages[pages.length - 1];
    if (last.duration >= minSec) {
      break;
    }
    const prev = pages[pages.length - 2];
    prev.text = `${prev.text} ${last.text}`;
    prev.end = last.end;
    prev.duration = round3(prev.end - prev.start);
    prev.wordCount += last.wordCount;
    prev.merged = true;
    pages.pop();
  }
  for (const p of pages) {
    p.short = p.duration < minSec;
  }
  pages.forEach((p, i) => {
    p.index = i;
  });
  return pages;
}

/**
 * Create a transcript store.
 * @param {{ dir?: string }} [opts] dir enables JSON file persistence.
 */
export function createTranscriptStore({ dir } = {}) {
  const memory = new Map();
  const registry = new Map();

  function fileFor(id) {
    return path.join(dir, `${id}.json`);
  }

  function save(id, words, meta = {}) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw new Error(
        `invalid transcriptId "${String(id)}" — use letters, digits, '-' or '_' only`
      );
    }
    validateWords(words);
    const transcript = {
      id,
      words: words.map((w) => ({ text: w.text, start: round3(w.start), end: round3(w.end) })),
      wordCount: words.length,
      createdAt: new Date().toISOString(),
      ...meta,
    };
    memory.set(id, transcript);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fileFor(id), JSON.stringify(transcript, null, 2), 'utf8');
    }
    return transcript;
  }

  function get(id) {
    if (memory.has(id)) {
      return memory.get(id);
    }
    if (dir) {
      try {
        const raw = fs.readFileSync(fileFor(id), 'utf8');
        const parsed = JSON.parse(raw);
        validateWords(parsed.words);
        const transcript = {
          id: parsed.id || id,
          words: parsed.words,
          wordCount: parsed.words.length,
          createdAt: parsed.createdAt || null,
        };
        memory.set(id, transcript);
        return transcript;
      } catch {
        return null;
      }
    }
    return null;
  }

  function list() {
    const ids = new Set(memory.keys());
    if (dir) {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith('.json')) {
            const id = f.slice(0, -'.json'.length);
            if (ID_PATTERN.test(id)) {
              ids.add(id);
            }
          }
        }
      } catch {
        // Missing/unreadable dir — memory ids only.
      }
    }
    return [...ids].sort();
  }

  return {
    save,
    get,
    list,
    getPage: (pageKey) => registry.get(pageKey) || null,
    setPage: (pageKey, rec) => {
      registry.set(pageKey, rec);
    },
    clearPagesFor: (transcriptId) => {
      const prefix = `${transcriptId}:`;
      for (const key of [...registry.keys()]) {
        if (key.startsWith(prefix)) {
          registry.delete(key);
        }
      }
    },
  };
}
