// Drop AI — headers-aware Markdown chunker for the knowledge RAG store.
// Copyright by Dork Industry.
//
// chunkMarkdown(text, { source, title }) splits Markdown on `#` headers so
// every chunk carries its header path (e.g. "Sequence > Tracks"), then packs
// sections into ~2000-char windows (~500 tokens) with ~200 chars of overlap.
// Words are never split: window boundaries backtrack to whitespace.

const TARGET_CHARS = 2000;
const OVERLAP_CHARS = 200;
const HEADER_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/**
 * Split Markdown into header-aware chunks.
 * @param {string} text Markdown source.
 * @param {{ source?: string, title?: string }} [opts] Source id / title carried for context (unused in output shape).
 * @returns {{ text: string, section: string, index: number }[]} Chunks in document order.
 */
export function chunkMarkdown(text, { source, title } = {}) {
  if (typeof text !== 'string') {
    throw new Error('text must be a string');
  }
  const chunks = [];
  for (const { section, body } of splitByHeaders(text, title)) {
    const trimmed = body.trim();
    if (trimmed.length === 0) continue;
    for (const window of slidingWindows(trimmed)) {
      if (window.length === 0) continue;
      chunks.push({ text: window, section, index: chunks.length });
    }
  }
  if (chunks.length === 0 && text.trim().length > 0) {
    chunks.push({ text: text.trim(), section: '', index: 0 });
  }
  return chunks;
}

/**
 * Split Markdown into sections at `#` headers. Each section records its
 * full header path, e.g. "Sequence > Tracks". Content before the first
 * header gets the document title (or '' when there is none).
 */
function splitByHeaders(text, title) {
  const sections = [];
  const stack = []; // [{ level, title }]
  let bodyLines = [];

  const flush = () => {
    sections.push({
      section: stack.length > 0 ? stack.map((h) => h.title).join(' > ') : title || '',
      body: bodyLines.join('\n'),
    });
    bodyLines = [];
  };

  for (const line of text.split('\n')) {
    const m = HEADER_RE.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      const headerTitle = m[2].trim();
      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      stack.push({ level, title: headerTitle });
    } else {
      bodyLines.push(line);
    }
  }
  flush();
  return sections;
}

/** Sliding windows over a section body: ~2000 chars, ~200 overlap, word-safe. */
function slidingWindows(body) {
  const windows = [];
  const len = body.length;
  let start = 0;
  while (start < len) {
    let end = Math.min(start + TARGET_CHARS, len);
    if (end < len) {
      end = wordSafeCut(body, start, end);
    }
    windows.push(body.slice(start, end).trim());
    if (end >= len) break;
    const next = end - OVERLAP_CHARS;
    // Overlap must never move us backwards (tiny bodies) or stall.
    start = next > start ? next : start + 1;
  }
  return windows;
}

/** Backtrack from `end` to the nearest whitespace so we never split mid-word. */
function wordSafeCut(body, start, end) {
  if (end >= body.length) return end;
  if (/\s/.test(body[end])) return end;
  let cut = end;
  while (cut > start && !/\s/.test(body[cut])) cut--;
  // If no word boundary in the back half, the "word" is pathological
  // (a 1000+ char token): cut hard rather than emit a sliver.
  return cut > start + TARGET_CHARS / 2 ? cut : end;
}
