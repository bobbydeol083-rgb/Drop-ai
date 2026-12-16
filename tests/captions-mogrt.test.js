// Drop AI — Phase B handler tests: captions_mogrt_create
// (plugins/premiere/mcp/edit-tools.js) with a fake relay + real local
// transcript store. Proves: fresh render places one clip per page on a
// shared track; re-render updates the same clips (count unchanged);
// stale records fall back to fresh place; placement-only identity is
// reported with the template change still needed. Live Premiere proof
// is still pending on the boss's machine and is NOT claimed here.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEditTools } from '../plugins/premiere/mcp/edit-tools.js';
import { createTranscriptStore } from '../plugins/premiere/mcp/transcript-store.js';

const TEMPLATE = 'C:/templates/Caption.mogrt';

function words20() {
    const out = [];
    for (let i = 0; i < 20; i++) {
        out.push({ text: `w${i}`, start: i * 0.5, end: i * 0.5 + 0.4 });
    }
    return out;
}

// Fake relay with a mutable video-clip count so before/after counts move
// exactly like a real timeline: places add one, updates add none.
function makeRelay({ updateBehavior = 'ok', identitySupport = 'template' } = {}) {
    let videoClipCount = 3;
    let updateCalls = 0;
    const seen = [];
    const relay = {
        seen,
        exec: async (jsx) => {
            seen.push(jsx);
            if (jsx.includes('__dropai.listTimelineClips()')) {
                const clips = Array.from({ length: videoClipCount }, (_, i) => ({ name: `c${i}` }));
                return JSON.stringify({ tracks: [{ type: 'video', index: 0, clips }] });
            }
            if (jsx.includes('__dropai.updateMogrtTextParams(')) {
                updateCalls += 1;
                if (updateBehavior === 'stale-first' && updateCalls === 1) {
                    return JSON.stringify({ error: 'caption clip not found', code: 'clip-not-found' });
                }
                return JSON.stringify({
                    ok: true,
                    updated: true,
                    track: 2,
                    clipName: 'Caption.mogrt',
                    identitySupport,
                    paramsSupport: { support: 'ok', written: ['Text'], errors: [] },
                    outPointSnapped: true,
                });
            }
            if (jsx.includes('__dropai.placeCaptionMogrt(')) {
                videoClipCount += 1;
                return JSON.stringify({
                    ok: true,
                    placed: true,
                    assetKind: 'mogrt',
                    track: 2,
                    clipName: 'Caption.mogrt',
                    startTicks: '0',
                    endTicks: '1000',
                    identitySupport,
                    paramsSupport: { support: 'ok', written: ['Text'], errors: [] },
                    outPointSnapped: true,
                });
            }
            if (jsx.includes('__dropai.getAudioClipSources()')) {
                return JSON.stringify({
                    sources: [{ trackIndex: 0, clipName: 'VO', mediaPath: '/v/vo.wav', startSec: 0, inPointSec: 0, durationSec: 20 }],
                });
            }
            throw new Error('unexpected JSX: ' + jsx.slice(0, 120));
        },
    };
    return relay;
}

function handlersFor(relay, deps) {
    const map = {};
    for (const t of createEditTools(relay, deps)) {
        map[t.name] = t.handler;
    }
    return map;
}

const envelope = async (handler, args) =>
    JSON.parse((await handler(args)).content[0].text);

describe('captions_mogrt_create', () => {
    it('fresh render places one clip per page on a shared track', async () => {
        const relay = makeRelay({});
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
        });
        const res = await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            templatePath: TEMPLATE,
        });
        expect(res.error).toBeUndefined();
        expect(res.placed).toBe(3);
        expect(res.updated).toBe(0);
        expect(res.failed).toEqual([]);
        expect(res.pages).toHaveLength(3);
        expect(res.pages[0].start).toBe(0);
        expect(res.pages[0].end).toBe(3.9);
        expect(res.pages[1].start).toBe(4);
        expect(res.pages[1].end).toBe(7.9);
        expect(res.pages[2].start).toBe(8);
        expect(res.pages[2].end).toBe(9.9);
        expect(res.beforeClips).toBe(3);
        expect(res.afterClips).toBe(6);
        expect(res.clipCountUnchanged).toBe(false);
        expect(res.identitySupport).toBe('template');
        const places = relay.seen.filter((j) => j.includes('__dropai.placeCaptionMogrt('));
        expect(places).toHaveLength(3);
        expect(places[0]).toContain(', 0, 3.9,');
        expect(places[0]).toContain('"Text":"w0 w1 w2 w3 w4 w5 w6 w7"');
        expect(places[0]).toMatch(/, null\)$/);
        // Pages 2+ reuse the first page's track (shared track).
        expect(places[1]).toMatch(/, 2\)$/);
        expect(places[2]).toMatch(/, 2\)$/);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('re-render with the same transcriptId updates in place, count unchanged', async () => {
        const relay = makeRelay({});
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const store = createTranscriptStore();
        const handlers = handlersFor(relay, { transcriptStore: store, dataDir: tmpDir });
        const first = await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
        });
        expect(first.placed).toBe(3);
        const second = await envelope(handlers.captions_mogrt_create, {
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
        });
        expect(second.error).toBeUndefined();
        expect(second.placed).toBe(0);
        expect(second.updated).toBe(3);
        expect(second.failed).toEqual([]);
        expect(second.beforeClips).toBe(second.afterClips);
        expect(second.clipCountUnchanged).toBe(true);
        expect(second.note).toMatch(/in place/);
        const places = relay.seen.filter((j) => j.includes('__dropai.placeCaptionMogrt('));
        const updates = relay.seen.filter((j) => j.includes('__dropai.updateMogrtTextParams('));
        expect(places).toHaveLength(3);
        expect(updates).toHaveLength(3);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('a stale record (clip-not-found) falls back to a fresh place for that page only', async () => {
        const relay = makeRelay({ updateBehavior: 'stale-first' });
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
        });
        await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
        });
        const second = await envelope(handlers.captions_mogrt_create, {
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
        });
        expect(second.placed).toBe(1);
        expect(second.updated).toBe(2);
        expect(second.failed).toEqual([]);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('forceFresh places again instead of updating', async () => {
        const relay = makeRelay({});
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
        });
        await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
        });
        const second = await envelope(handlers.captions_mogrt_create, {
            transcriptId: 'tx1',
            templatePath: TEMPLATE,
            forceFresh: true,
        });
        expect(second.placed).toBe(3);
        expect(second.updated).toBe(0);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('placement-only identity is reported with the template change still needed', async () => {
        const relay = makeRelay({ identitySupport: 'placement-only' });
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
        });
        const res = await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            templatePath: TEMPLATE,
        });
        expect(res.identitySupport).toBe('placement-only');
        expect(res.note).toMatch(/dropaiCaptionId\/dropaiCaptionFmt/);
        expect(res.note).toMatch(/future Drop AI caption template revision/);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('non-.mogrt template and unknown transcriptId are errors with no placement', async () => {
        const relay = makeRelay({});
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
        });
        const bad = await envelope(handlers.captions_mogrt_create, {
            words: words20(),
            templatePath: 'C:/x/not-a-template.mp4',
        });
        expect(bad.error).toMatch(/\.mogrt/);
        const unknown = await envelope(handlers.captions_mogrt_create, {
            transcriptId: 'nope',
            templatePath: TEMPLATE,
        });
        expect(unknown.error).toMatch(/unknown transcriptId/);
        expect(relay.seen.filter((j) => j.includes('placeCaptionMogrt'))).toHaveLength(0);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('empty transcription is an error, not an empty render', async () => {
        const relay = makeRelay({});
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cap-'));
        const fakeReferenceMod = {
            whisperAvailable: () => true,
            transcribeVideo: async () => ({ words: [] }),
            mapWordsToTimeline: () => [],
        };
        const handlers = handlersFor(relay, {
            transcriptStore: createTranscriptStore(),
            dataDir: tmpDir,
            referenceMod: fakeReferenceMod,
        });
        const res = await envelope(handlers.captions_mogrt_create, {
            templatePath: TEMPLATE,
        });
        expect(res.error).toMatch(/no words/);
        expect(relay.seen.filter((j) => j.includes('placeCaptionMogrt'))).toHaveLength(0);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('captions_create (HyperFrames WebM) is untouched by the new tool', async () => {
        const relay = makeRelay({});
        const handlers = handlersFor(relay, { transcriptStore: createTranscriptStore(), dataDir: os.tmpdir() });
        expect(typeof handlers.captions_create).toBe('function');
        expect(typeof handlers.captions_mogrt_create).toBe('function');
    });
});
