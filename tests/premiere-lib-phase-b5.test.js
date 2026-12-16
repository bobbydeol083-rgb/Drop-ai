// Drop AI — Phase B step 5 contract tests for plugins/premiere/jsx/premiere-lib.jsx:
// preview-before-apply core (previewCutPlan / toggleSpan / applyPreview /
// discardPreview) against roadmap §6.1 criteria T1/T2/T3/T5.
// Loads the REAL .jsx file in a Node vm with mocked Premiere globals
// (no Premiere on this VM). Contract tests only — live Premiere behaviour
// (razorClip, remove/move, any native disable flag on the boss's build)
// still needs boss-machine validation. T4 (live export end to end) CANNOT
// be tested here: instead the post-apply model is asserted to have no
// disabled spans remaining and no gaps, and T4 is listed as pending-live.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JSX_PATH = path.resolve(HERE, '..', 'plugins', 'premiere', 'jsx', 'premiere-lib.jsx');
const JSX_SRC = fs.readFileSync(JSX_PATH, 'utf8');

const TPS = 254016000000;
const sec = (s) => String(Math.round(s * TPS));

// A talking-head fixture: one video clip + one audio clip, same 0–20s
// range (so they form one A/V pair), on V0 / A0.
function makeClip(name, startSec, endSec, arr, opts) {
    const clip = {
        name,
        start: { ticks: sec(startSec) },
        end: { ticks: sec(endSec) },
        remove() {
            const i = arr.indexOf(clip);
            if (i >= 0) {
                arr.splice(i, 1);
                arr.numItems = arr.length;
            }
        },
        move(newStartTicks) {
            const delta = Number(newStartTicks) - Number(clip.start.ticks);
            clip.start.ticks = String(newStartTicks);
            clip.end.ticks = String(Number(clip.end.ticks) + delta);
        },
    };
    if (opts && opts.nativeDisable) {
        clip.disabled = false;
    }
    return clip;
}

function makeTrack(specs, opts) {
    const arr = [];
    for (const s of specs) {
        arr.push(makeClip(s.name, s.start, s.end, arr, opts));
    }
    arr.numItems = arr.length;
    const track = {
        clips: arr,
        razorClip(clip, timeObj) {
            const i = arr.indexOf(clip);
            if (i < 0) return;
            const t = Number(timeObj.ticks);
            const cs = Number(clip.start.ticks);
            const ce = Number(clip.end.ticks);
            if (t <= cs || t >= ce) return;
            const right = makeClip(clip.name, 0, 0, arr, opts);
            right.start.ticks = String(t);
            right.end.ticks = String(ce);
            clip.end.ticks = String(t);
            arr.splice(i + 1, 0, right);
            arr.numItems = arr.length;
        },
    };
    if (opts && opts.locked) {
        track.isLocked = () => true;
    }
    if (opts && opts.noRazor) {
        delete track.razorClip;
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

function Time() {
    this.ticks = '0';
}

// opts: videoSpecs/audioSpecs (default the 0–20s fixture), razor (bool),
// nativeDisable (bool), lockedVideo (bool), qeAudioItems (array or null).
function makeWorld(opts) {
    opts = opts || {};
    const videoSpecs = opts.videoSpecs || [{ name: 'Take', start: 0, end: 20 }];
    const audioSpecs = opts.audioSpecs || [{ name: 'Voice', start: 0, end: 20 }];
    const trackOpts = { nativeDisable: !!opts.nativeDisable, noRazor: opts.razor === false };
    const videoTracks = [makeTrack(videoSpecs, trackOpts)];
    if (opts.lockedVideo) {
        videoTracks[0].isLocked = () => true;
    }
    const audioTracks = [makeTrack(audioSpecs, trackOpts)];
    const seq = {
        videoTracks: makeTracksCollection(videoTracks),
        audioTracks: makeTracksCollection(audioTracks),
    };
    const app = { project: { activeSequence: seq }, enableQE: () => {} };
    const sandbox = { app, Time, ProjectItemType: { BIN: 2, CLIP: 1, FILE: 4 } };
    if (opts.qeAudioItems) {
        const items = opts.qeAudioItems;
        const qeSeq = {
            getAudioTrackAt: () => ({
                getItemAt: (j) => items[j] || null,
            }),
            getVideoTrackAt: () => null,
        };
        sandbox.qe = {
            project: {
                getActiveSequence: () => qeSeq,
                getAudioTransitionList: () => [{ name: 'Constant Power' }, { name: 'Constant Gain' }],
            },
        };
    }
    vm.createContext(sandbox);
    vm.runInContext(JSX_SRC, sandbox, { filename: 'premiere-lib.jsx' });
    const dropai = sandbox.__dropai;
    const timeline = () => {
        const out = [];
        for (const [type, coll] of [['video', seq.videoTracks], ['audio', seq.audioTracks]]) {
            for (let ti = 0; ti < coll.numTracks; ti++) {
                const arr = coll[ti].clips;
                for (let ci = 0; ci < arr.numItems; ci++) {
                    const c = arr[ci];
                    out.push({
                        type, index: ti, name: c.name,
                        startSec: Number(c.start.ticks) / TPS,
                        endSec: Number(c.end.ticks) / TPS,
                        disabled: c.disabled,
                    });
                }
            }
        }
        return out;
    };
    const duration = () => Math.max(0, ...timeline().map((c) => c.endSec));
    return {
        seq, dropai, timeline, duration,
        preview: (plan) => JSON.parse(dropai.previewCutPlan(plan)),
        toggle: (runId, segId) => JSON.parse(dropai.toggleSpan(runId, segId)),
        apply: (runId, o) => JSON.parse(dropai.applyPreview(runId, o === undefined ? null : o)),
        discard: (runId) => JSON.parse(dropai.discardPreview(runId)),
        getRun: (runId) => JSON.parse(dropai.getRoughcutRun(runId)),
    };
}

// Standard plan: cut the 5–8s retake and the 12–13s pause; keep the rest.
function standardPlan(extra) {
    return {
        scope: 'full',
        segments: [
            { id: 'keep-1', startMs: 0, endMs: 5000, action: 'keep' },
            { id: 'cut-1', startMs: 5000, endMs: 8000, action: 'cut' },
            { id: 'keep-2', startMs: 8000, endMs: 12000, action: 'keep' },
            { id: 'cut-2', startMs: 12000, endMs: 13000, action: 'cut' },
            { id: 'keep-3', startMs: 13000, endMs: 20000, action: 'keep' },
        ],
        ...(extra || {}),
    };
}

describe('T1 — preview disables exactly the decided cut spans', () => {
    it('disabled list matches the cut plan exactly; durations/positions unchanged (no shift)', () => {
        const w = makeWorld({});
        const before = w.timeline();
        const beforeDur = w.duration();
        const res = w.preview(standardPlan());
        expect(res.ok).toBe(true);
        expect(res.runId).toMatch(/^roughcut-/);
        expect(res.state).toBe('preview');
        expect(res.disabledSpans.map((s) => s.id)).toEqual(['cut-1', 'cut-2']);
        expect(res.disabledSpans[0]).toMatchObject({ startMs: 5000, endMs: 8000 });
        expect(res.disabledSpans[1]).toMatchObject({ startMs: 12000, endMs: 13000 });
        // Every disabled span covers both the video and the audio track.
        for (const span of res.disabledSpans) {
            expect(span.tracks.map((t) => t.type).sort()).toEqual(['audio', 'video']);
        }
        // No shift: duration identical, timeline still starts at 0 and ends at 20.
        expect(w.duration()).toBe(beforeDur);
        expect(res.durationBeforeSec).toBe(res.durationAfterSec);
        expect(Math.min(...w.timeline().map((c) => c.startSec))).toBe(0);
        expect(Math.max(...w.timeline().map((c) => c.endSec))).toBe(20);
        // Splits happened (clip count grew) but no clip moved: every
        // original coverage point is still covered at the same time.
        expect(w.timeline().length).toBeGreaterThan(before.length);
        const video = w.timeline().filter((c) => c.type === 'video');
        expect(video.map((c) => [c.startSec, c.endSec])).toEqual([
            [0, 5], [5, 8], [8, 12], [12, 13], [13, 20],
        ]);
    });

    it('protected ranges stay enabled: a cut inside one is skipped, not disabled', () => {
        const w = makeWorld({});
        const res = w.preview(standardPlan({
            protectedRanges: [{ startMs: 11000, endMs: 14000 }],
        }));
        expect(res.ok).toBe(true);
        expect(res.disabledSpans.map((s) => s.id)).toEqual(['cut-1']);
        expect(res.protectedSkipped.map((s) => s.id)).toEqual(['cut-2']);
        expect(w.duration()).toBe(20);
        // The protected span is untouched — not even split: it stays
        // inside the uncut 8–20s piece, and no disabled span covers it.
        const video = w.timeline().filter((c) => c.type === 'video');
        expect(video.map((c) => [c.startSec, c.endSec])).toEqual([[0, 5], [5, 8], [8, 20]]);
        expect(res.disabledSpans.every((s) => s.endMs <= 12000 || s.startMs >= 13000)).toBe(true);
    });

    it('in/out scope offsets segment times by the in-point', () => {
        const w = makeWorld({
            videoSpecs: [{ name: 'Take', start: 10, end: 30 }],
            audioSpecs: [{ name: 'Voice', start: 10, end: 30 }],
        });
        const res = w.preview({
            scope: 'in-out',
            inPointSec: 10,
            segments: [
                { id: 'keep-a', startMs: 0, endMs: 5000, action: 'keep' },
                { id: 'cut-a', startMs: 5000, endMs: 8000, action: 'cut' },
                { id: 'keep-b', startMs: 8000, endMs: 20000, action: 'keep' },
            ],
        });
        expect(res.ok).toBe(true);
        expect(res.disabledSpans).toHaveLength(1);
        expect(res.disabledSpans[0]).toMatchObject({ id: 'cut-a', startMs: 15000, endMs: 18000 });
        expect(w.duration()).toBe(30);
    });

    it('a rerun discards the prior preview first, with a held-discard report', () => {
        const w = makeWorld({});
        const first = w.preview(standardPlan());
        expect(first.ok).toBe(true);
        const second = w.preview({
            scope: 'full',
            segments: [
                { id: 'keep-x', startMs: 0, endMs: 12000, action: 'keep' },
                { id: 'cut-x', startMs: 12000, endMs: 13000, action: 'cut' },
                { id: 'keep-y', startMs: 13000, endMs: 20000, action: 'keep' },
            ],
        });
        expect(second.ok).toBe(true);
        expect(second.heldDiscard).toMatchObject({ runId: first.runId });
        expect(w.getRun(first.runId).state).toBe('discarded');
        expect(second.disabledSpans.map((s) => s.id)).toEqual(['cut-x']);
        expect(w.duration()).toBe(20);
    });

    it('razorClip unavailable is a typed error and changes nothing', () => {
        const w = makeWorld({ razor: false });
        const before = JSON.stringify(w.timeline());
        const res = w.preview(standardPlan());
        expect(res.code).toBe('razor-unavailable');
        expect(res.error).toMatch(/razorClip/);
        expect(JSON.stringify(w.timeline())).toBe(before);
    });

    it('clips exposing a native disabled flag get it set (probe path), run-record otherwise', () => {
        const w = makeWorld({ nativeDisable: true });
        const res = w.preview(standardPlan());
        expect(res.ok).toBe(true);
        expect(res.disableMechanism).toBe('native');
        const video = w.timeline().filter((c) => c.type === 'video');
        const cutPiece = video.find((c) => c.startSec === 5 && c.endSec === 8);
        const keepPiece = video.find((c) => c.startSec === 0 && c.endSec === 5);
        expect(cutPiece.disabled).toBe(true);
        expect(keepPiece.disabled).toBe(false);
        // Plain clips (no flag) fall back to run-record, honestly reported.
        const plain = makeWorld({});
        const plainRes = plain.preview(standardPlan());
        expect(plainRes.disableMechanism).toBe('run-record');
        expect(plainRes.note).toMatch(/run-record/);
    });
});

describe('T2 — toggle one span back, then apply, keeps that span', () => {
    it('final timeline contains the toggled span (shifted only by earlier removals)', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        const tog = w.toggle(prev.runId, 'cut-2');
        expect(tog.ok).toBe(true);
        expect(tog.state).toBe('enabled');
        expect(tog.disabledRemaining).toBe(1);
        const app = w.apply(prev.runId);
        expect(app.ok).toBe(true);
        expect(app.spansApplied).toEqual(['cut-1']);
        expect(app.spansKept).toEqual(['cut-2']);
        expect(app.removedSec).toBe(3);
        expect(app.durationBeforeSec).toBe(20);
        expect(app.durationAfterSec).toBe(17);
        // The toggled 12–13s span survives, shifted left by the 3s cut-1 removal.
        const video = w.timeline().filter((c) => c.type === 'video');
        expect(video.map((c) => [c.startSec, c.endSec])).toEqual([[0, 5], [5, 9], [9, 10], [10, 17]]);
        expect(video.some((c) => c.startSec === 9 && c.endSec === 10)).toBe(true);
        const audio = w.timeline().filter((c) => c.type === 'audio');
        expect(audio.some((c) => c.startSec === 9 && c.endSec === 10)).toBe(true);
    });

    it('toggle errors are typed: unknown run, unknown span, non-preview run', () => {
        const w = makeWorld({});
        expect(w.toggle('nope', 'cut-1').code).toBe('run-not-found');
        const prev = w.preview(standardPlan());
        expect(w.toggle(prev.runId, 'nope').code).toBe('span-not-found');
        w.toggle(prev.runId, 'cut-1');
        expect(w.toggle(prev.runId, 'cut-1').code).toBe('span-not-disabled');
        w.apply(prev.runId);
        expect(w.toggle(prev.runId, 'cut-2').code).toBe('run-not-preview');
    });
});

describe('T3 — apply ripples closed with exact duration arithmetic and relink', () => {
    it('removed duration equals the sum of applied cut spans exactly; no gaps, no overlaps, A/V in sync', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        const app = w.apply(prev.runId);
        expect(app.ok).toBe(true);
        expect(app.removedSec).toBe(4); // 3s (5–8) + 1s (12–13)
        expect(app.removedMs).toBe(4000);
        expect(app.durationBeforeSec).toBe(20);
        expect(app.durationAfterSec).toBe(16);
        expect(app.durationCheck).toBe(true);
        expect(app.gaps).toEqual([]);
        expect(app.overlaps).toEqual([]);
        expect(app.disabledSpansRemaining).toBe(0);
        // Surviving A/V piece-pairs only (the two cut pieces were deleted
        // by design): 0–5 stays at 0, 8–12 shifts to 5, 13–20 shifts to 9.
        expect(app.relinkedPairs).toEqual([
            { videoClip: 'Take', audioClip: 'Voice', startSecBefore: 0, startSec: 0, inSync: true },
            { videoClip: 'Take', audioClip: 'Voice', startSecBefore: 8, startSec: 5, inSync: true },
            { videoClip: 'Take', audioClip: 'Voice', startSecBefore: 13, startSec: 9, inSync: true },
        ]);
        expect(app.avPairsRemoved).toBe(2);
        const video = w.timeline().filter((c) => c.type === 'video');
        expect(video.map((c) => [c.startSec, c.endSec])).toEqual([[0, 5], [5, 9], [9, 16]]);
        const audio = w.timeline().filter((c) => c.type === 'audio');
        expect(audio.map((c) => [c.startSec, c.endSec])).toEqual([[0, 5], [5, 9], [9, 16]]);
    });

    it('optional crossfades with no QE are skipped honestly and never fail the apply', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        const app = w.apply(prev.runId, { crossfades: true });
        expect(app.ok).toBe(true);
        expect(app.durationAfterSec).toBe(16);
        expect(app.crossfades).toHaveLength(2); // one join per applied span
        for (const xf of app.crossfades) {
            expect(xf.applied).toBe(false);
            expect(xf.reason).toBe('qe-unavailable');
        }
    });

    it('optional crossfades via the QE clip-form helper apply at the joins it creates', () => {
        const qeItems = [0, 1, 2].map(() => ({
            transitions: { numItems: 0 },
            addTransition() {
                this.transitions.numItems += 1;
            },
        }));
        const w = makeWorld({ qeAudioItems: qeItems });
        const prev = w.preview(standardPlan());
        const app = w.apply(prev.runId, { crossfades: true, crossfadeName: 'Constant Power', crossfadeDuration: '0.04' });
        expect(app.ok).toBe(true);
        expect(app.crossfades).toHaveLength(2);
        for (const xf of app.crossfades) {
            expect(xf.applied).toBe(true);
            expect(xf.verified).toBe(true);
        }
        expect(qeItems[0].transitions.numItems).toBe(1);
        expect(qeItems[1].transitions.numItems).toBe(1);
    });
});

describe('T4 substitute — post-apply model (live export itself is pending)', () => {
    it('no disabled spans remain and no gaps after apply (export itself needs Premiere)', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        const app = w.apply(prev.runId);
        expect(app.disabledSpansRemaining).toBe(0);
        expect(app.gaps).toEqual([]);
        expect(app.overlaps).toEqual([]);
        expect(w.getRun(prev.runId).state).toBe('applied');
        // NOTE: T4 proper (the applied sequence exports end to end with no
        // frame-0 failure) cannot run without Premiere and is pending
        // boss-machine validation — this test asserts only the model the
        // export would run against.
    });
});

describe('T5 — zero-change is an error and changes nothing', () => {
    it('keep-only plan errors and leaves the timeline byte-identical', () => {
        const w = makeWorld({});
        const before = JSON.stringify(w.timeline());
        const res = w.preview({
            scope: 'full',
            segments: [{ id: 'k', startMs: 0, endMs: 20000, action: 'keep' }],
        });
        expect(res.code).toBe('zero-change');
        expect(JSON.stringify(w.timeline())).toBe(before);
    });

    it('empty segments and all-cuts-protected both error as zero-change', () => {
        const w = makeWorld({});
        const before = JSON.stringify(w.timeline());
        expect(w.preview({ scope: 'full', segments: [] }).code).toBe('zero-change');
        expect(JSON.stringify(w.timeline())).toBe(before);
        const res = w.preview(standardPlan({
            protectedRanges: [{ startMs: 0, endMs: 20000 }],
        }));
        expect(res.code).toBe('zero-change');
        expect(res.protectedSkipped.map((s) => s.id).sort()).toEqual(['cut-1', 'cut-2']);
        expect(JSON.stringify(w.timeline())).toBe(before);
    });

    it('apply after toggling every span back errors as zero-change and changes nothing', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        w.toggle(prev.runId, 'cut-1');
        w.toggle(prev.runId, 'cut-2');
        const before = JSON.stringify(w.timeline());
        const app = w.apply(prev.runId);
        expect(app.code).toBe('zero-change');
        expect(JSON.stringify(w.timeline())).toBe(before);
        expect(w.getRun(prev.runId).state).toBe('preview');
    });
});

describe('discardPreview — restore without deleting', () => {
    it('re-enables all disabled spans, deletes nothing, timeline identical across discard', () => {
        const w = makeWorld({});
        const prev = w.preview(standardPlan());
        const beforeDiscard = JSON.stringify(w.timeline());
        const dis = w.discard(prev.runId);
        expect(dis.ok).toBe(true);
        expect(dis.state).toBe('discarded');
        expect(dis.restoredSpans.sort()).toEqual(['cut-1', 'cut-2']);
        expect(dis.clipsRemoved).toBe(0);
        expect(dis.timelineUnchanged).toBe(true);
        expect(JSON.stringify(w.timeline())).toBe(beforeDiscard);
        expect(w.apply(prev.runId).code).toBe('run-not-preview');
        expect(w.discard(prev.runId).code).toBe('run-not-preview');
    });

    it('discard of an unknown run is a typed error', () => {
        const w = makeWorld({});
        expect(w.discard('nope').code).toBe('run-not-found');
    });
});

describe('plan validation — fail closed before touching the timeline', () => {
    it('overlapping cuts, cut/keep conflicts, and bad plans are typed errors with no change', () => {
        const w = makeWorld({});
        const before = JSON.stringify(w.timeline());
        const overlap = w.preview({
            scope: 'full',
            segments: [
                { id: 'a', startMs: 5000, endMs: 9000, action: 'cut' },
                { id: 'b', startMs: 8000, endMs: 12000, action: 'cut' },
            ],
        });
        expect(overlap.code).toBe('overlapping-cut-segments');
        const conflict = w.preview({
            scope: 'full',
            segments: [
                { id: 'a', startMs: 5000, endMs: 8000, action: 'cut' },
                { id: 'b', startMs: 7000, endMs: 9000, action: 'keep' },
            ],
        });
        expect(conflict.code).toBe('conflicting-segments');
        expect(w.preview({ scope: 'sideways', segments: [] }).code).toBe('bad-plan');
        expect(w.preview({ scope: 'full', segments: [{ id: 'a', startMs: 8000, endMs: 5000, action: 'cut' }] }).code).toBe('bad-plan');
        expect(w.preview(null).code).toBe('bad-plan');
        expect(JSON.stringify(w.timeline())).toBe(before);
    });
});
