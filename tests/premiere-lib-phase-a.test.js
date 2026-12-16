// Drop AI — Phase A contract tests for plugins/premiere/jsx/premiere-lib.jsx:
// native importMGT placement harness, track discipline, QE transitions.
// Loads the REAL .jsx file in a Node vm with mocked Premiere globals
// (no Premiere on this VM). This is a contract test, not live verification:
// importMGT behaviour, EG param writes, and QE shapes still need
// boss-machine validation on his Premiere build.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JSX_PATH = path.resolve(HERE, '..', 'plugins', 'premiere', 'jsx', 'premiere-lib.jsx');
const JSX_SRC = fs.readFileSync(JSX_PATH, 'utf8');

const MOGRT = '/test/Template.mogrt';
const NOT_MOGRT = '/test/Clip.mp4';
const MISSING = '/test/Nope.mogrt';

function makeClip(name, startTicks, endTicks, extra) {
    const clip = { name, start: { ticks: startTicks }, end: { ticks: endTicks } };
    if (extra) {
        for (const k of Object.keys(extra)) {
            clip[k] = extra[k];
        }
    }
    return clip;
}

function makeTrack(clips, lockOpts) {
    const arr = [...clips];
    arr.numItems = arr.length;
    const track = { clips: arr };
    if (lockOpts && lockOpts.api !== undefined) {
        track.isLocked = () => lockOpts.api;
    } else if (lockOpts && lockOpts.prop !== undefined) {
        track.locked = lockOpts.prop;
    }
    return track;
}

function makeTracksCollection(tracks) {
    const coll = {};
    tracks.forEach((t, i) => {
        coll[i] = t;
    });
    coll.numTracks = tracks.length;
    coll.list = tracks;
    return coll;
}

function makeMgtComponent(params, calls) {
    const store = {};
    for (const name of Object.keys(params)) {
        store[name] = {
            value: params[name],
            getValue() {
                return this.value;
            },
            setValue(v) {
                this.value = v;
                calls.paramWrites.push({ name, value: v });
            },
        };
    }
    return {
        getParamForDisplayName(name) {
            return store[name] || null;
        },
    };
}

// Builds one fresh mocked-Premiere world and loads the real .jsx into it.
// Options: videoTracks/audioTracks (arrays of clip arrays), videoLock/audioLock
// (arrays of lock opts per track), importMGTMode, qe (bool), qeAddTracks (bool),
// audioTransitions (names), videoTransitionNames (names that resolve),
// mgtParams (for the placed clip), activeSequence (bool).
function makeWorld(opts) {
    opts = opts || {};
    const calls = { importMGT: [], paramWrites: [], qeAudioAdd: [], qeVideoAdd: [] };
    const videoTracks = (opts.videoTracks || [[]]).map((clips, i) =>
        makeTrack(clips, (opts.videoLock || [])[i]));
    const audioTracks = (opts.audioTracks || [[]]).map((clips, i) =>
        makeTrack(clips, (opts.audioLock || [])[i]));
    const seq = {
        videoTracks: makeTracksCollection(videoTracks),
        audioTracks: makeTracksCollection(audioTracks),
    };
    seq.growVideo = () => {
        const t = makeTrack([]);
        seq.videoTracks[seq.videoTracks.numTracks] = t;
        seq.videoTracks.numTracks += 1;
        seq.videoTracks.list.push(t);
    };
    seq.growAudio = () => {
        const t = makeTrack([]);
        seq.audioTracks[seq.audioTracks.numTracks] = t;
        seq.audioTracks.numTracks += 1;
        seq.audioTracks.list.push(t);
    };
    const mode = opts.importMGTMode || 'place';
    if (mode !== 'absent') {
        seq.importMGT = (fsName, ticks, vIdx, aIdx) => {
            calls.importMGT.push({ fsName, ticks, ticksType: typeof ticks, vIdx, aIdx });
            if (mode === 'null') {
                return null;
            }
            if (mode === 'throw') {
                throw new Error('boom');
            }
            const extra = {};
            if (opts.mgtParams) {
                extra.getMGTComponent = () => makeMgtComponent(opts.mgtParams, calls);
            }
            const clip = makeClip('Placed.mogrt', Number(ticks), Number(ticks) + 2540160000000, extra);
            if (mode === 'orphan') {
                return clip;
            }
            const track = seq.videoTracks[vIdx];
            track.clips.push(clip);
            track.clips.numItems = track.clips.length;
            return clip;
        };
    }
    const app = {
        project: { activeSequence: opts.activeSequence === false ? null : seq },
        enableQE: () => {},
    };
    function File(p) {
        this.path = p;
        this.fsName = p;
        this.exists = p === MOGRT || p === NOT_MOGRT;
    }
    let qe = null;
    if (opts.qe !== false) {
        const qeAudioItems = (opts.qeAudioItems || []).map((c) => ({
            name: c.name,
            start: { ticks: c.start },
            end: { ticks: c.end },
            transitions: c.noCounter ? undefined : { numItems: 0 },
            addTransition(trans, align, dur) {
                if (this.transitions) {
                    this.transitions.numItems += 1;
                }
                calls.qeAudioAdd.push({ transName: trans.name, align, dur });
            },
        }));
        const qeVideoItems = (opts.qeVideoItems || [{ name: 'Caption', start: 0, end: 1000 }]).map((c) => ({
            name: c.name,
            start: { ticks: c.start },
            end: { ticks: c.end },
            transitions: { numItems: 0 },
        }));
        const qeSeq = {
            getAudioTrackAt(i) {
                return { getItemAt: (j) => qeAudioItems[j] || null };
            },
            getVideoTrackAt(i) {
                return {
                    getItemAt: (j) => qeVideoItems[j] || null,
                    addTransition(trans, align, dur, clipIdx) {
                        if (qeVideoItems[clipIdx]) {
                            qeVideoItems[clipIdx].transitions.numItems += 1;
                        }
                        calls.qeVideoAdd.push({ transName: trans.name, align, dur, clipIdx });
                    },
                };
            },
        };
        if (opts.qeAddTracks !== false) {
            qeSeq.addTracks = (v, a) => {
                if (v) {
                    seq.growVideo();
                }
                if (a) {
                    seq.growAudio();
                }
            };
        }
        const audioNames = opts.audioTransitions || ['Constant Power', 'Constant Gain', 'Exponential Fade'];
        qe = {
            project: {
                getActiveSequence: () => qeSeq,
                getAudioTransitionList: () => audioNames.map((name) => ({ name })),
                getVideoTransitionByName: (name) => {
                    const known = opts.videoTransitionNames || ['Cross Dissolve', 'Dip to Black'];
                    return { name: known.includes(name) ? name : '' };
                },
            },
        };
    }
    const sandbox = { app, File, ProjectItemType: { BIN: 2, CLIP: 1, FILE: 4 } };
    if (qe) {
        sandbox.qe = qe;
    }
    vm.createContext(sandbox);
    vm.runInContext(JSX_SRC, sandbox, { filename: 'premiere-lib.jsx' });
    const dropai = sandbox.__dropai;
    return {
        calls, seq, dropai, sandbox,
        placeMogrt: (p, ticks) => JSON.parse(dropai.placeMogrt(p, ticks)),
        placeMogrtWithParams: (p, ticks, params) =>
            JSON.parse(dropai.placeMogrtWithParams(p, ticks, params)),
        addAudioCrossfade: (...args) => JSON.parse(dropai.addAudioCrossfade(...args)),
        addVideoTransition: (...args) => JSON.parse(dropai.addVideoTransition(...args)),
    };
}

describe('placeMogrt — native importMGT harness', () => {
    it('lands on a new top track via QE addTracks, ticks passed as a string', () => {
        const w = makeWorld({
            videoTracks: [[makeClip('Footage', 0, 999999999999)]],
        });
        const res = w.placeMogrt(MOGRT, '254016000000');
        expect(res.ok).toBe(true);
        expect(res.trackAdded).toBe(true);
        expect(res.track).toBe(1);
        expect(res.requestedTrack).toBe(1);
        expect(res.verification).toBe('returned-item');
        expect(res.clipName).toBe('Placed.mogrt');
        expect(w.calls.importMGT).toHaveLength(1);
        expect(w.calls.importMGT[0].ticks).toBe('254016000000');
        expect(w.calls.importMGT[0].ticksType).toBe('string');
        expect(w.calls.importMGT[0].vIdx).toBe(1);
    });

    it('refuses with no-free-video-track when every track is occupied and no track can grow', () => {
        const w = makeWorld({
            videoTracks: [[makeClip('Footage', 0, 999999999999)]],
            qeAddTracks: false,
        });
        const res = w.placeMogrt(MOGRT, '254016000000');
        expect(res.error).toMatch(/no free video track/);
        expect(res.code).toBe('no-free-video-track');
        expect(w.calls.importMGT).toHaveLength(0);
    });

    it('importMGT null is a typed error, not a throw', () => {
        const w = makeWorld({ importMGTMode: 'null' });
        const res = w.placeMogrt(MOGRT, '0');
        expect(res.code).toBe('importMGT-null');
        expect(res.error).toBeTruthy();
    });

    it('importMGT throwing is a typed error, not a throw', () => {
        const w = makeWorld({ importMGTMode: 'throw' });
        const res = w.placeMogrt(MOGRT, '0');
        expect(res.code).toBe('importMGT-failed');
    });

    it('missing importMGT API is a typed error', () => {
        const w = makeWorld({ importMGTMode: 'absent' });
        const res = w.placeMogrt(MOGRT, '0');
        expect(res.code).toBe('importMGT-unavailable');
    });

    it('missing file and non-.mogrt are typed errors', () => {
        const w = makeWorld({});
        expect(w.placeMogrt(MISSING, '0').code).toBe('file-not-found');
        expect(w.placeMogrt(NOT_MOGRT, '0').code).toBe('not-a-mogrt');
    });

    it('bad ticks strings are refused', () => {
        const w = makeWorld({});
        expect(w.placeMogrt(MOGRT, '12.5').code).toBe('bad-ticks');
        expect(w.placeMogrt(MOGRT, '-100').code).toBe('bad-ticks');
        expect(w.placeMogrt(MOGRT, 'abc').code).toBe('bad-ticks');
        expect(w.calls.importMGT).toHaveLength(0);
    });

    it('no active sequence is a typed error', () => {
        const w = makeWorld({ activeSequence: false });
        expect(w.placeMogrt(MOGRT, '0').code).toBe('no-active-sequence');
    });

    it('locked track (isLocked API) counts as busy', () => {
        const w = makeWorld({
            videoTracks: [
                [makeClip('Footage', 0, 999999999999)],
                [],
            ],
            videoLock: [undefined, { api: true }],
            qeAddTracks: false,
        });
        const res = w.placeMogrt(MOGRT, '254016000000');
        expect(res.code).toBe('no-free-video-track');
        expect(w.calls.importMGT).toHaveLength(0);
    });

    it('locked track (locked property) counts as busy', () => {
        const w = makeWorld({
            videoTracks: [
                [makeClip('Footage', 0, 999999999999)],
                [],
            ],
            videoLock: [undefined, { prop: true }],
            qeAddTracks: false,
        });
        expect(w.placeMogrt(MOGRT, '254016000000').code).toBe('no-free-video-track');
    });

    it('a locked top track is skipped, not fatal, when a lower track is free', () => {
        const w = makeWorld({
            videoTracks: [
                [makeClip('Footage', 0, 1000)],
                [],
            ],
            videoLock: [undefined, { api: true }],
            qeAddTracks: false,
        });
        const res = w.placeMogrt(MOGRT, '5000');
        expect(res.ok).toBe(true);
        expect(res.track).toBe(0);
    });

    it('busy audio tracks fall back to A1 with the fallback flagged, placement still verified', () => {
        const w = makeWorld({
            videoTracks: [[]],
            audioTracks: [[makeClip('Voice', 0, 999999999999)]],
            qeAddTracks: false,
        });
        const res = w.placeMogrt(MOGRT, '254016000000');
        expect(res.ok).toBe(true);
        expect(res.audioTrack).toBe(0);
        expect(res.audioTrackFallback).toBe(true);
        expect(res.audioTrackSource).toBe('fallback-a1');
    });

    it('preferredVideoTrack wins over topmost-free when free, falls back when busy', () => {
        // Both tracks free: the preference (track 0) must win over the
        // topmost-free scan (which would pick track 1). The preference
        // path lives in the core (captions reuse one track across pages),
        // so call it directly — placeMogrt itself takes no preference.
        const w = makeWorld({
            videoTracks: [[], []],
            qeAddTracks: false,
        });
        const pref = w.sandbox.__dropaiPlaceMogrtCore(MOGRT, '5000', { preferredVideoTrack: 0 });
        expect(pref.ok).toBe(true);
        expect(pref.track).toBe(0);
        expect(pref.requestedTrack).toBe(0);
        // Preferred track busy: fall back to the topmost free track.
        const w2 = makeWorld({
            videoTracks: [[], [makeClip('Band', 0, 999999999999)]],
            qeAddTracks: false,
        });
        const fb = w2.sandbox.__dropaiPlaceMogrtCore(MOGRT, '5000', { preferredVideoTrack: 1 });
        expect(fb.ok).toBe(true);
        expect(fb.track).toBe(0);
    });

    it('preferredVideoTrack busy falls back to topmost-free, never an occupied track', () => {
        const w = makeWorld({
            videoTracks: [[], [makeClip('Band', 0, 999999999999)]],
            qeAddTracks: false,
        });
        // Preferred track 1 is occupied at insertion; track 0 is free.
        // placeMogrt has no opts param, so this exercises the scan rule
        // the preference path falls back to (topmost-free).
        const res = w.placeMogrt(MOGRT, '5000');
        expect(res.ok).toBe(true);
        expect(res.track).toBe(0);
    });

    it('orphan importMGT return (not on any track) is placement-not-verified', () => {
        const w = makeWorld({ videoTracks: [[]], importMGTMode: 'orphan', qeAddTracks: false });
        const res = w.placeMogrt(MOGRT, '5000');
        expect(res.code).toBe('placement-not-verified');
    });
});

describe('placeMogrtWithParams — wrapper-preserving EG writes', () => {
    it('replaces only textEditValue inside a JSON wrapper, preserving other fields', () => {
        const wrapper = JSON.stringify({ textEditValue: 'OLD', fontSizeEditValue: 120, other: 1 });
        const w = makeWorld({ videoTracks: [[]], qeAddTracks: false, mgtParams: { Text: wrapper } });
        const res = w.placeMogrtWithParams(MOGRT, '0', { Text: 'HELLO' });
        expect(res.ok).toBe(true);
        expect(res.paramsSupport.support).toBe('ok');
        expect(res.paramsSupport.written).toEqual(['Text']);
        const stored = JSON.parse(w.calls.paramWrites[0].value);
        expect(stored.textEditValue).toBe('HELLO');
        expect(stored.fontSizeEditValue).toBe(120);
        expect(stored.other).toBe(1);
    });

    it('escaped quotes inside the old value survive surgery', () => {
        const wrapper = '{"textEditValue":"a\\"b","fontSizeEditValue":120}';
        const w = makeWorld({ videoTracks: [[]], qeAddTracks: false, mgtParams: { Text: wrapper } });
        const res = w.placeMogrtWithParams(MOGRT, '0', { Text: 'c"d' });
        expect(res.paramsSupport.support).toBe('ok');
        const stored = JSON.parse(w.calls.paramWrites[0].value);
        expect(stored.textEditValue).toBe('c"d');
        expect(stored.fontSizeEditValue).toBe(120);
    });

    it('plain-string params are written as plain strings', () => {
        const w = makeWorld({ videoTracks: [[]], qeAddTracks: false, mgtParams: { Text: 'OLD' } });
        const res = w.placeMogrtWithParams(MOGRT, '0', { Text: 'NEW' });
        expect(res.paramsSupport.support).toBe('ok');
        expect(w.calls.paramWrites[0].value).toBe('NEW');
    });

    it('missing MGT component keeps placement, paramsSupport unavailable', () => {
        const w = makeWorld({ videoTracks: [[]], qeAddTracks: false });
        const res = w.placeMogrtWithParams(MOGRT, '0', { Text: 'HI' });
        expect(res.ok).toBe(true);
        expect(res.paramsSupport.support).toBe('unavailable');
    });

    it('one known + one unknown param is partial, not a failure', () => {
        const w = makeWorld({ videoTracks: [[]], qeAddTracks: false, mgtParams: { Text: 'OLD' } });
        const res = w.placeMogrtWithParams(MOGRT, '0', { Text: 'HI', Nope: 'x' });
        expect(res.ok).toBe(true);
        expect(res.paramsSupport.support).toBe('partial');
        expect(res.paramsSupport.written).toEqual(['Text']);
        expect(res.paramsSupport.errors.join(' ')).toMatch(/Nope/);
    });
});

describe('addAudioCrossfade — QE clip form', () => {
    it('known name calls addTransition with align true and SS.FF duration, counter proves it', () => {
        const w = makeWorld({
            qeAudioItems: [
                { name: 'A', start: 0, end: 1000 },
                { name: 'B', start: 1000, end: 2000 },
            ],
        });
        const res = w.addAudioCrossfade(0, 0, 'Constant Power', '0.04');
        expect(res.ok).toBe(true);
        expect(res.verified).toBe(true);
        expect(res.transitionsBefore).toBe(0);
        expect(res.transitionsAfter).toBe(1);
        expect(w.calls.qeAudioAdd).toHaveLength(1);
        expect(w.calls.qeAudioAdd[0]).toEqual({ transName: 'Constant Power', align: true, dur: '0.04' });
    });

    it('unknown name is transition-not-found and addTransition never runs', () => {
        const w = makeWorld({
            qeAudioItems: [
                { name: 'A', start: 0, end: 1000 },
                { name: 'B', start: 1000, end: 2000 },
            ],
        });
        const res = w.addAudioCrossfade(0, 0, 'No Such Fade', '0.04');
        expect(res.code).toBe('transition-not-found');
        expect(w.calls.qeAudioAdd).toHaveLength(0);
    });

    it('bad duration format is refused', () => {
        const w = makeWorld({
            qeAudioItems: [
                { name: 'A', start: 0, end: 1000 },
                { name: 'B', start: 1000, end: 2000 },
            ],
        });
        expect(w.addAudioCrossfade(0, 0, 'Constant Power', '4').code).toBe('bad-duration-format');
        expect(w.addAudioCrossfade(0, 0, 'Constant Power', '0.04.1').code).toBe('bad-duration-format');
        expect(w.calls.qeAudioAdd).toHaveLength(0);
    });

    it('non-adjacent clips are refused, never silently shortened', () => {
        const w = makeWorld({
            qeAudioItems: [
                { name: 'A', start: 0, end: 1000 },
                { name: 'B', start: 1500, end: 2500 },
            ],
        });
        const res = w.addAudioCrossfade(0, 0, 'Constant Power', '0.04');
        expect(res.code).toBe('clips-not-adjacent');
        expect(w.calls.qeAudioAdd).toHaveLength(0);
    });

    it('no QE is qe-unavailable, not a faked success', () => {
        const w = makeWorld({ qe: false });
        const res = w.addAudioCrossfade(0, 0, 'Constant Power', '0.04');
        expect(res.code).toBe('qe-unavailable');
        expect(res.qeAvailable).toBe(false);
    });

    it('unreadable counter reports verified:false with a note, not a success', () => {
        const w = makeWorld({
            qeAudioItems: [
                { name: 'A', start: 0, end: 1000, noCounter: true },
                { name: 'B', start: 1000, end: 2000, noCounter: true },
            ],
        });
        const res = w.addAudioCrossfade(0, 0, 'Constant Power', '0.04');
        expect(res.ok).toBe(true);
        expect(res.verified).toBe(false);
        expect(res.note).toMatch(/Effect Controls/);
        expect(w.calls.qeAudioAdd).toHaveLength(1);
    });
});

describe('addVideoTransition — QE track form', () => {
    it('known name calls track addTransition with ticks-string duration and clip index', () => {
        const w = makeWorld({});
        const res = w.addVideoTransition(0, 0, 'Cross Dissolve', '8467200000');
        expect(res.ok).toBe(true);
        expect(res.verified).toBe(true);
        expect(res.transitionsBefore).toBe(0);
        expect(res.transitionsAfter).toBe(1);
        expect(w.calls.qeVideoAdd).toHaveLength(1);
        expect(w.calls.qeVideoAdd[0]).toEqual({
            transName: 'Cross Dissolve', align: true, dur: '8467200000', clipIdx: 0,
        });
    });

    it('unknown name is transition-not-found and track addTransition never runs', () => {
        const w = makeWorld({});
        const res = w.addVideoTransition(0, 0, 'No Such Wipe', '8467200000');
        expect(res.code).toBe('transition-not-found');
        expect(w.calls.qeVideoAdd).toHaveLength(0);
    });

    it('SS.FF duration is refused for the track form (forms are not interchangeable)', () => {
        const w = makeWorld({});
        expect(w.addVideoTransition(0, 0, 'Cross Dissolve', '0.04').code).toBe('bad-duration-format');
        expect(w.calls.qeVideoAdd).toHaveLength(0);
    });
});

describe('Phase A internal helpers', () => {
    it('secToTicks converts seconds to decimal ticks strings', () => {
        const w = makeWorld({});
        expect(w.sandbox.__dropaiSecToTicksString(5.42)).toBe('1376766720000');
        expect(w.sandbox.__dropaiSecToTicksString(-1)).toBe(null);
        expect(w.sandbox.__dropaiSecToTicksString('abc')).toBe(null);
    });

    it('snapTicksToFrame snaps to the frame grid and skips bad fps', () => {
        const w = makeWorld({});
        const snap = w.sandbox.__dropaiSnapTicksToFrame(1379306880000, 30);
        expect(snap.snapped).toBe(true);
        expect(snap.ticks).toBe('1380153600000');
        const nosnap = w.sandbox.__dropaiSnapTicksToFrame(12345, 0);
        expect(nosnap.snapped).toBe(false);
        expect(nosnap.ticks).toBe('12345');
    });

    it('replaceJsonStringField replaces one field and returns null for a missing field', () => {
        const w = makeWorld({});
        const fn = w.sandbox.__dropaiReplaceJsonStringField;
        const out = fn('{"textEditValue":"old","fontSizeEditValue":120}', 'textEditValue', 'new');
        const parsed = JSON.parse(out);
        expect(parsed.textEditValue).toBe('new');
        expect(parsed.fontSizeEditValue).toBe(120);
        expect(fn('{"a":1}', 'textEditValue', 'x')).toBe(null);
    });
});

describe('MOGRT file-insert guards — no insert path may take a .mogrt', () => {
    function makeGuardWorld(items) {
        const calls = { trackInsert: [], importFiles: [] };
        const children = [...items];
        children.numItems = children.length;
        const track = {
            clips: [],
            insertClip(item, ticks) {
                calls.trackInsert.push({ item: item.name, ticks });
            },
        };
        const tracks = {};
        tracks[0] = track;
        tracks.numTracks = 1;
        const seq = { videoTracks: tracks, audioTracks: tracks };
        const app = {
            project: {
                rootItem: { children },
                activeSequence: seq,
                importFiles: (paths) => {
                    calls.importFiles.push(paths);
                    return true;
                },
            },
            enableQE: () => {},
        };
        function File(p) {
            this.path = p;
            this.fsName = p;
            this.exists = true;
        }
        const sandbox = { app, File, ProjectItemType: { BIN: 2, CLIP: 1, FILE: 4 } };
        vm.createContext(sandbox);
        vm.runInContext(JSX_SRC, sandbox, { filename: 'premiere-lib.jsx' });
        return {
            calls,
            insertClip: (...args) => JSON.parse(sandbox.__dropai.insertClip(...args)),
            importAndInsert: (...args) => JSON.parse(sandbox.__dropai.importAndInsertOnTrack(...args)),
        };
    }

    it('insertClip refuses a project item whose media path is a .mogrt', () => {
        const w = makeGuardWorld([
            { name: 'Template.mogrt', type: 1, getMediaPath: () => 'C:/x/Template.mogrt' },
        ]);
        const res = w.insertClip('Template.mogrt', 'video', 0, '0');
        expect(res.error).toMatch(/refusing to file-insert a MOGRT/);
        expect(res.error).toMatch(/placeMogrt/);
        expect(w.calls.trackInsert).toHaveLength(0);
    });

    it('insertClip still inserts ordinary media', () => {
        const w = makeGuardWorld([
            { name: 'Clip.mp4', type: 1, getMediaPath: () => 'C:/x/Clip.mp4' },
        ]);
        const res = w.insertClip('Clip.mp4', 'video', 0, '5000');
        expect(res.ok).toBe(true);
        expect(w.calls.trackInsert).toHaveLength(1);
    });

    it('insertClip with an unreadable media path cannot prove .mogrt, so it proceeds', () => {
        const w = makeGuardWorld([
            {
                name: 'Sequence 02',
                type: 1,
                getMediaPath: () => {
                    throw new Error('no media path');
                },
            },
        ]);
        const res = w.insertClip('Sequence 02', 'video', 0, '0');
        expect(res.ok).toBe(true);
        expect(w.calls.trackInsert).toHaveLength(1);
    });

    it('importAndInsertOnTrack refuses a .mogrt path before importing', () => {
        const w = makeGuardWorld([]);
        const res = w.importAndInsert('C:/x/Template.mogrt', 0, '0');
        expect(res.error).toMatch(/refusing to file-insert a MOGRT/);
        expect(w.calls.importFiles).toHaveLength(0);
        expect(w.calls.trackInsert).toHaveLength(0);
    });

    it('importAndInsertOnTrack still inserts ordinary media', () => {
        const w = makeGuardWorld([
            { name: 'clip.mp4', type: 1, getMediaPath: () => 'C:/x/clip.mp4' },
        ]);
        const res = w.importAndInsert('C:/x/clip.mp4', 0, '5000');
        expect(res.ok).toBe(true);
        expect(w.calls.trackInsert).toHaveLength(1);
    });

    it('buildBrollInsertJsx throws for a .mogrt source before any script is built', async () => {
        const b = (await import('../plugins/premiere/cep/js/jsx-builders.js')).default;
        expect(() => b.buildBrollInsertJsx({ sourcePath: 'C:/x/T.mogrt', start: 0, end: 5 }))
            .toThrow(/place templates via __dropai.placeMogrt/);
        expect(() => b.buildBrollInsertJsx({ sourcePath: 'C:/x/clip.mp4', start: 0, end: 5 }))
            .not.toThrow();
    });
});
