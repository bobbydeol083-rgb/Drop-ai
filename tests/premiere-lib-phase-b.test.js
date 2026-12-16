// Drop AI — Phase B contract tests for plugins/premiere/jsx/premiere-lib.jsx:
// caption MOGRT placement (placeCaptionMogrt) and update in place
// (updateMogrtTextParams), on top of the Phase A harness.
// Loads the REAL .jsx file in a Node vm with mocked Premiere globals.
// Contract tests only — live Premiere behaviour (importMGT, EG params,
// out-point trimming) still needs boss-machine validation.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JSX_PATH = path.resolve(HERE, '..', 'plugins', 'premiere', 'jsx', 'premiere-lib.jsx');
const JSX_SRC = fs.readFileSync(JSX_PATH, 'utf8');

const MOGRT = '/test/Caption.mogrt';

// Mock Time: assignment of outPoint replaces the object, read-back works.
function Time() {
    this.ticks = '0';
}

function makeMgtClip(name, startTicks, params) {
    const store = {};
    for (const k of Object.keys(params)) {
        store[k] = {
            value: params[k],
            getValue() {
                return this.value;
            },
            setValue(v) {
                this.value = v;
            },
        };
    }
    return {
        name,
        start: { ticks: startTicks },
        end: { ticks: String(Number(startTicks) + 2540160000000) },
        outPoint: { ticks: String(Number(startTicks) + 2540160000000) },
        refreshed: 0,
        refreshMedia() {
            this.refreshed += 1;
        },
        getMGTComponent: () => ({
            getParamForDisplayName: (n) => store[n] || null,
        }),
        _params: store,
    };
}

function makeTrack(clips) {
    const arr = [...clips];
    arr.numItems = arr.length;
    return { clips: arr };
}

function makeWorld({ withIdentity = true, preClips = [] } = {}) {
    const calls = { importMGT: [] };
    const videoTracks = [makeTrack([]), makeTrack(preClips)];
    const videoColl = {};
    videoTracks.forEach((t, i) => {
        videoColl[i] = t;
    });
    videoColl.numTracks = videoTracks.length;
    const audioColl = { 0: makeTrack([]), numTracks: 1 };
    const seq = { videoTracks: videoColl, audioTracks: audioColl };
    // QE present but WITHOUT addTracks: placement uses the topmost-free
    // scan (track 1 here), so the tests isolate caption logic, not QE growth.
    const qeSeq = {
        getAudioTrackAt: () => null,
        getVideoTrackAt: () => null,
    };
    seq.importMGT = (fsName, ticks, vIdx, aIdx) => {
        calls.importMGT.push({ fsName, ticks, ticksType: typeof ticks, vIdx, aIdx });
        const params = withIdentity
            ? { Text: '', dropaiCaptionId: '', dropaiCaptionFmt: '' }
            : { Text: '' };
        const clip = makeMgtClip('Caption.mogrt', Number(ticks), params);
        const track = seq.videoTracks[vIdx];
        track.clips.push(clip);
        track.clips.numItems = track.clips.length;
        return clip;
    };
    const app = {
        project: { activeSequence: seq, importFiles: () => true },
        enableQE: () => {},
    };
    function File(p) {
        this.path = p;
        this.fsName = p;
        this.exists = p === MOGRT;
    }
    const sandbox = {
        app,
        File,
        Time,
        ProjectItemType: { BIN: 2, CLIP: 1, FILE: 4 },
        qe: { project: { getActiveSequence: () => qeSeq } },
    };
    vm.createContext(sandbox);
    vm.runInContext(JSX_SRC, sandbox, { filename: 'premiere-lib.jsx' });
    const dropai = sandbox.__dropai;
    return {
        calls, seq, dropai,
        placeCaption: (...args) => JSON.parse(dropai.placeCaptionMogrt(...args)),
        updateText: (...args) => JSON.parse(dropai.updateMogrtTextParams(...args)),
        trackClips: (i) => seq.videoTracks[i].clips,
    };
}

describe('placeCaptionMogrt', () => {
    it('full caption place: seconds->ticks, snapped out, template identity, audio 0', () => {
        const w = makeWorld({});
        const res = w.placeCaption(MOGRT, 0, 5.43, 'tx1:0:0', { Text: 'hello world' }, '1', 30, null);
        expect(res.ok).toBe(true);
        expect(res.placed).toBe(true);
        expect(res.track).toBe(1);
        expect(res.outSnapped).toBe(true);
        expect(res.outTicks).toBe('1380153600000');
        expect(res.captionId).toBe('tx1:0:0');
        expect(res.identitySupport).toBe('template');
        expect(res.paramsSupport.support).toBe('ok');
        expect(res.paramsSupport.written).toEqual(
            expect.arrayContaining(['Text', 'dropaiCaptionId', 'dropaiCaptionFmt'])
        );
        expect(res.refreshed).toBe(true);
        expect(res.outPointSnapped).toBe(true);
        expect(res.outPointMethod).toBe('outPoint');
        expect(w.calls.importMGT).toHaveLength(1);
        expect(w.calls.importMGT[0].ticks).toBe('0');
        expect(w.calls.importMGT[0].ticksType).toBe('string');
        expect(w.calls.importMGT[0].aIdx).toBe(0);
        const clip = w.trackClips(1)[0];
        expect(clip._params.Text.value).toBe('hello world');
        expect(clip._params.dropaiCaptionId.value).toBe('tx1:0:0');
        expect(clip._params.dropaiCaptionFmt.value).toBe('1');
    });

    it('fps null skips frame-snapping (raw out-point used)', () => {
        const w = makeWorld({});
        const res = w.placeCaption(MOGRT, 0, 5.43, 'tx1:0:0', { Text: 'hi' }, '1', null, null);
        expect(res.ok).toBe(true);
        expect(res.outSnapped).toBe(false);
        expect(res.outTicks).toBe('1379306880000');
    });

    it('template without identity params still places, identity reported placement-only', () => {
        const w = makeWorld({ withIdentity: false });
        const res = w.placeCaption(MOGRT, 0, 2, 'tx1:0:0', { Text: 'hi' }, '1', 30, null);
        expect(res.ok).toBe(true);
        expect(res.identitySupport).toBe('placement-only');
        expect(res.paramsSupport.written).toEqual(['Text']);
        const clip = w.trackClips(1)[0];
        expect(clip._params.Text.value).toBe('hi');
    });

    it('preferred track reuses one track across pages', () => {
        const w = makeWorld({});
        const p1 = w.placeCaption(MOGRT, 0, 5, 'tx1:0:0', { Text: 'page one' }, '1', 30, null);
        expect(p1.track).toBe(1);
        // Page 2 starts after page 1's 10s default clip ends... use a
        // later window so the preferred track is free from insertion.
        const p2 = w.placeCaption(MOGRT, 12, 15, 'tx1:1:3048192000000', { Text: 'page two' }, '1', 30, 1);
        expect(p2.ok).toBe(true);
        expect(p2.track).toBe(1);
        expect(p2.requestedTrack).toBe(1);
        expect(w.trackClips(1)).toHaveLength(2);
    });

    it('missing captionId and bad times are typed errors', () => {
        const w = makeWorld({});
        expect(w.placeCaption(MOGRT, 0, 2, '', { Text: 'x' }, '1', 30, null).code).toBe('bad-caption-id');
        expect(w.placeCaption(MOGRT, 'abc', 2, 'tx1:0:0', { Text: 'x' }, '1', 30, null).code).toBe('bad-caption-time');
        expect(w.calls.importMGT).toHaveLength(0);
    });
});

describe('updateMogrtTextParams', () => {
    it('rewrites text + identity on the clip at (track, startTicks)', () => {
        const clip = makeMgtClip('Caption.mogrt', 0, { Text: 'old', dropaiCaptionId: 'old', dropaiCaptionFmt: '1' });
        const w = makeWorld({ preClips: [clip] });
        const res = w.updateText(1, '0', { Text: 'EDITED' }, 'tx1:0:0', '1', 5, 30);
        expect(res.ok).toBe(true);
        expect(res.updated).toBe(true);
        expect(res.track).toBe(1);
        expect(res.identitySupport).toBe('template');
        expect(clip._params.Text.value).toBe('EDITED');
        expect(clip._params.dropaiCaptionId.value).toBe('tx1:0:0');
        expect(clip.refreshed).toBe(1);
    });

    it('missing clip is a typed clip-not-found (caller falls back to fresh place)', () => {
        const w = makeWorld({ preClips: [] });
        const res = w.updateText(1, '999', { Text: 'x' }, 'tx1:0:0', '1', 5, 30);
        expect(res.code).toBe('clip-not-found');
    });
});
