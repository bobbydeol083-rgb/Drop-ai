// Drop AI — Phase B unit tests: local transcript store + caption paging.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTranscriptStore,
  chunkWordsToPages,
  pageKeyFor,
} from '../plugins/premiere/mcp/transcript-store.js';

function wordsAt(count, gap, len) {
    const out = [];
    for (let i = 0; i < count; i++) {
        out.push({ text: `w${i}`, start: i * gap, end: i * gap + len });
    }
    return out;
}

describe('chunkWordsToPages', () => {
    it('greedy-fills to the word cap with single-space text', () => {
        const pages = chunkWordsToPages(wordsAt(20, 0.5, 0.4), { wordsPerPage: 8, minPageSec: 1.0 });
        expect(pages).toHaveLength(3);
        expect(pages[0].wordCount).toBe(8);
        expect(pages[0].start).toBe(0);
        expect(pages[0].end).toBe(3.9);
        expect(pages[0].text).toBe('w0 w1 w2 w3 w4 w5 w6 w7');
        expect(pages[1].start).toBe(4);
        expect(pages[1].end).toBe(7.9);
        expect(pages[2].wordCount).toBe(4);
        expect(pages[2].start).toBe(8);
        expect(pages[2].end).toBe(9.9);
        expect(pages.every((p) => p.short === false)).toBe(true);
        expect(pages.every((p) => p.merged === false)).toBe(true);
    });

    it('merges a trailing short page into its neighbour', () => {
        const words = [...wordsAt(8, 1.0, 0.9), { text: 'fast', start: 8.0, end: 8.2 }, { text: 'tail', start: 8.2, end: 8.4 }];
        const pages = chunkWordsToPages(words, { wordsPerPage: 8, minPageSec: 1.0 });
        expect(pages).toHaveLength(1);
        expect(pages[0].wordCount).toBe(10);
        expect(pages[0].merged).toBe(true);
        expect(pages[0].text).toContain('fast tail');
        expect(pages[0].end).toBe(8.4);
        expect(pages[0].short).toBe(false);
    });

    it('flags a lone short transcript instead of dropping it', () => {
        const pages = chunkWordsToPages(
            [{ text: 'hi', start: 0, end: 0.2 }, { text: 'there', start: 0.2, end: 0.4 }],
            { wordsPerPage: 8, minPageSec: 1.0 }
        );
        expect(pages).toHaveLength(1);
        expect(pages[0].short).toBe(true);
        expect(pages[0].merged).toBe(false);
    });

    it('sorts words by start before chunking', () => {
        const pages = chunkWordsToPages(
            [{ text: 'b', start: 1, end: 1.5 }, { text: 'a', start: 0, end: 0.5 }],
            { wordsPerPage: 8, minPageSec: 1.0 }
        );
        expect(pages[0].text).toBe('a b');
    });

    it('rejects malformed words', () => {
        expect(() => chunkWordsToPages([{ text: 'x', start: 2, end: 1 }])).toThrow(/end >= start/);
        expect(() => chunkWordsToPages([{ text: 'x', start: 'a', end: 1 }])).toThrow();
        expect(() => chunkWordsToPages('nope')).toThrow(/array/);
    });
});

describe('pageKeyFor', () => {
    it('is stable for the same inputs and distinct across pages', () => {
        expect(pageKeyFor('tx1', 0, 5.42)).toBe(pageKeyFor('tx1', 0, 5.42));
        expect(pageKeyFor('tx1', 0, 5.42)).not.toBe(pageKeyFor('tx1', 1, 5.42));
        expect(pageKeyFor('tx1', 0, 5.42)).not.toBe(pageKeyFor('tx2', 0, 5.42));
    });
});

describe('createTranscriptStore', () => {
    it('saves, gets, and lists transcripts in memory', () => {
        const store = createTranscriptStore();
        expect(store.get('missing')).toBe(null);
        store.save('tx1', wordsAt(3, 0.5, 0.4));
        const got = store.get('tx1');
        expect(got.wordCount).toBe(3);
        expect(got.words[0]).toEqual({ text: 'w0', start: 0, end: 0.4 });
        expect(store.list()).toEqual(['tx1']);
    });

    it('rejects bad ids and bad words on save', () => {
        const store = createTranscriptStore();
        expect(() => store.save('../evil', wordsAt(1, 0.5, 0.4))).toThrow(/invalid transcriptId/);
        expect(() => store.save('ok', [{ text: 'x', start: 1, end: 0 }])).toThrow();
    });

    it('placement registry is per-page and clearable per transcript', () => {
        const store = createTranscriptStore();
        store.setPage('tx1:0:0', { track: 2, startTicks: '0', clipName: 'A' });
        store.setPage('tx1:1:100', { track: 2, startTicks: '100', clipName: 'B' });
        store.setPage('tx2:0:0', { track: 2, startTicks: '0', clipName: 'C' });
        expect(store.getPage('tx1:0:0').clipName).toBe('A');
        store.clearPagesFor('tx1');
        expect(store.getPage('tx1:0:0')).toBe(null);
        expect(store.getPage('tx1:1:100')).toBe(null);
        expect(store.getPage('tx2:0:0').clipName).toBe('C');
    });

    it('persists transcripts to disk so a new store instance can re-render', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-tx-'));
        const s1 = createTranscriptStore({ dir });
        s1.save('tx-disk', wordsAt(2, 0.5, 0.4));
        expect(fs.existsSync(path.join(dir, 'tx-disk.json'))).toBe(true);
        const s2 = createTranscriptStore({ dir });
        expect(s2.get('tx-disk').wordCount).toBe(2);
        expect(s2.list()).toContain('tx-disk');
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
