// Drop AI — Phase C JSX contract tests for plugins/premiere/jsx/premiere-lib.jsx:
// verifyClipAt / removeClipAt / trimClipToEnd / placeImageAtPlayhead /
// autoReframeSequenceNative / buildSelectsSequence /
// placeSelectsAtMarkers / applyZooms / removeZooms / applyEffectStack.
// Loads the REAL .jsx file in a Node vm with mocked Premiere globals
// (no Premiere on this VM). Contract tests only — live Premiere
// behaviour (QE param APIs, writable clip names, donor import, native
// reframe on the boss's build) still needs boss-machine validation.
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

function numItemsArray(items) {
  const a = [...(items || [])];
  Object.defineProperty(a, 'numItems', { get() { return a.length; } });
  return a;
}

function makeParam(displayName, value, opts = {}) {
  const p = {
    displayName,
    value,
    recordedKeys: [],
    setValue(v) { this.value = v; },
    getValue() { return this.value; },
  };
  if (opts.keyframes !== false) {
    p.setValueAtKey = function (t, v) {
      this.recordedKeys.push({ timeTicks: String(t.ticks), value: v });
      this.value = v;
    };
    p.getValueAtKey = function (t) {
      const k = this.recordedKeys.find((k) => k.timeTicks === String(t.ticks));
      return k ? k.value : this.value;
    };
  }
  return p;
}

function makeComponent(displayName, params) {
  const arr = numItemsArray(params);
  const c = { displayName, properties: arr };
  c.getParamForDisplayName = (n) => params.find((p) => p.displayName === n) || null;
  return c;
}

// Motion component WITHOUT a keyframe API (static writes only) — the
// reframe rescale path must use plain setValue for such properties.
function makeMotionParam(displayName, value) {
  return {
    displayName,
    value,
    setValue(v) { this.value = v; },
    getValue() { return this.value; },
  };
}

function makeClip(name, startSec, durSec, opts = {}) {
  let startTicks = Math.round(startSec * TPS);
  let inTicks = 0;
  let outTicks = Math.round(durSec * TPS);
  const clip = { name, components: numItemsArray(opts.components || []) };
  const startObj = {};
  Object.defineProperty(startObj, 'ticks', {
    get: () => String(startTicks),
    set: (v) => { startTicks = Number(v); },
  });
  const endObj = {};
  Object.defineProperty(endObj, 'ticks', {
    get: () => String(startTicks + (outTicks - inTicks)),
    set: (v) => { outTicks = Number(v) - startTicks + inTicks; },
  });
  const inObj = {};
  Object.defineProperty(inObj, 'ticks', {
    get: () => String(inTicks),
    set: (v) => { inTicks = Number(v); },
  });
  const outObj = {};
  Object.defineProperty(outObj, 'ticks', {
    get: () => String(outTicks),
    set: (v) => { outTicks = Number(v); },
  });
  Object.defineProperty(clip, 'start', { get: () => startObj });
  Object.defineProperty(clip, 'end', { get: () => endObj });
  Object.defineProperty(clip, 'inPoint', {
    get: () => inObj,
    set: (v) => { inTicks = Number(v.ticks); },
  });
  Object.defineProperty(clip, 'outPoint', {
    get: () => outObj,
    set: (v) => { outTicks = Number(v.ticks); },
  });
  clip.remove = function () {
    if (clip._parent) {
      const i = clip._parent.indexOf(clip);
      if (i >= 0) clip._parent.splice(i, 1);
    }
  };
  clip.move = function (newStartTicks) {
    const delta = Number(newStartTicks) - startTicks;
    startTicks = Number(newStartTicks);
    void delta;
  };
  return clip;
}

function makeTrack(specs, opts = {}) {
  const arr = numItemsArray([]);
  for (const s of specs) {
    const c = makeClip(s.name, s.start, s.end - s.start, { components: s.components || [] });
    c._parent = arr;
    arr.push(c);
  }
  const track = {
    clips: arr,
    isLocked: () => !!opts.locked,
    insertClip(item, timeObj) {
      const t = Number(timeObj.ticks);
      const dur = item.durationTicks !== undefined ? item.durationTicks : 10 * TPS;
      const c = makeClip(item.name, 0, 0);
      c._parent = arr;
      c.start.ticks = String(t);
      c.inPoint.ticks = '0';
      c.outPoint.ticks = String(dur);
      arr.push(c);
      arr.sort((a, b) => Number(a.start.ticks) - Number(b.start.ticks));
    },
  };
  return track;
}

function makeTracksCollection(tracks) {
  const arr = [...tracks];
  const coll = {};
  arr.forEach((t, i) => { coll[i] = t; });
  Object.defineProperty(coll, 'numTracks', { get() { return arr.length; } });
  coll._arr = arr;
  coll._add = (t) => { coll[arr.length] = t; arr.push(t); };
  return coll;
}

function makeProjectItem(name, mediaPath, durationTicks) {
  const item = {
    name,
    durationTicks: durationTicks === undefined ? 10 * TPS : durationTicks,
    getMediaPath: () => mediaPath || '',
    children: numItemsArray([]),
  };
  return item;
}

function Time() {
  this.ticks = '0';
}

function makeWorld(opts = {}) {
  const videoSpecs = opts.videoSpecs || [[]];
  const audioSpecs = opts.audioSpecs || [[]];
  const videoTracks = videoSpecs.map((specs, i) =>
    makeTrack(specs, { locked: opts.lockedVideo && i === 0 }));
  const audioTracks = audioSpecs.map((specs) => makeTrack(specs));
  const seqSize = opts.seqSize || { width: 1920, height: 1080 };
  const seq = {
    name: 'Seq1',
    videoTracks: makeTracksCollection(videoTracks),
    audioTracks: makeTracksCollection(audioTracks),
    getSettings: () => ({ videoFrameWidth: seqSize.width, videoFrameHeight: seqSize.height }),
  };
  const reframedSeqs = [];
  if (opts.autoReframe !== false) {
    seq.autoReframeSequence = (num, den, motion, newName) => {
      const motionComp = makeComponent('Motion', [
        makeMotionParam('Scale', [100, 100]),
        makeMotionParam('Position', [960, 540]),
      ]);
      const clip = makeClip('Take', 0, 20, { components: [motionComp] });
      const newSeq = {
        name: newName,
        videoTracks: makeTracksCollection([makeTrack([])]),
        audioTracks: makeTracksCollection([]),
        getSettings: () => ({ videoFrameWidth: 608, videoFrameHeight: 1080 }),
        autoReframeAnalysisDone: true,
      };
      newSeq.videoTracks[0].clips.push(clip);
      clip._parent = newSeq.videoTracks[0].clips;
      reframedSeqs.push(newSeq);
      return newSeq;
    };
  }
  const rootChildren = numItemsArray([]);
  if (opts.adjustmentInProject) {
    rootChildren.push(makeProjectItem('Adjustment Layer', '', 10 * TPS));
  }
  const rootItem = { name: 'root', children: rootChildren };
  const sequencesArr = [seq];
  const sequences = {};
  sequencesArr.forEach((s, i) => { sequences[i] = s; });
  Object.defineProperty(sequences, 'numSequences', { get() { return sequencesArr.length; } });
  const files = new Set(opts.files || []);
  const project = {
    activeSequence: seq,
    rootItem,
    sequences,
    importFiles(paths) {
      for (const p of paths) {
        if (!files.has(p)) return false;
        if (p === opts.donorPath) {
          if (!rootChildren.some((c) => c.name === 'Adjustment Layer')) {
            rootChildren.push(makeProjectItem('Adjustment Layer', '', 10 * TPS));
          }
        } else if (!rootChildren.some((c) => {
          try { return c.getMediaPath() === p; } catch { return false; }
        })) {
          const base = p.split('/').pop();
          rootChildren.push(makeProjectItem(base, p, 10 * TPS));
        }
      }
      return true;
    },
  };
  if (opts.createSequence !== false) {
    project.createNewSequence = (name) => {
      const newSeq = {
        name,
        videoTracks: makeTracksCollection([makeTrack([])]),
        audioTracks: makeTracksCollection([]),
        getSettings: () => ({ videoFrameWidth: 1920, videoFrameHeight: 1080 }),
      };
      sequencesArr.push(newSeq);
      sequences[sequencesArr.length - 1] = newSeq;
      return newSeq;
    };
  }
  const app = { project, enableQE: () => {} };
  const sandbox = { app, Time, ProjectItemType: { BIN: 2, CLIP: 1, FILE: 4 } };
  if (opts.qe !== false) {
    const qeSeq = {
      getVideoTrackAt: (i) => ({
        getItemAt: (j) => ({
          addVideoEffect(fx) {
            const track = seq.videoTracks[i];
            if (!track) return;
            const clip = track.clips[j];
            if (!clip) return;
            const params = fx.effectName === 'Transform' ? [makeParam('Scale', 100)] : [];
            clip.components.push(makeComponent(fx.effectName, params));
          },
        }),
      }),
      getAudioTrackAt: () => ({ getItemAt: () => null }),
      addTracks: (v, a) => {
        for (let k = 0; k < v; k++) seq.videoTracks._add(makeTrack([]));
        for (let k = 0; k < a; k++) seq.audioTracks._add(makeTrack([]));
      },
    };
    sandbox.qe = {
      project: {
        getActiveSequence: () => qeSeq,
        getVideoEffectByName: (name) =>
          (name === 'Transform' || name === 'Warp Stabilizer' ? { effectName: name } : null),
      },
    };
  }
  sandbox.File = class File {
    constructor(p) {
      this.path = p;
      this.fsName = p;
      this.exists = files.has(p);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(JSX_SRC, sandbox, { filename: 'premiere-lib.jsx' });
  const dropai = sandbox.__dropai;
  const timeline = (type, index) => {
    const coll = type === 'video' ? seq.videoTracks : seq.audioTracks;
    const arr = coll[index].clips;
    return [...arr].map((c) => ({
      name: c.name,
      startSec: Number(c.start.ticks) / TPS,
      endSec: Number(c.end.ticks) / TPS,
    }));
  };
  return {
    seq,
    dropai,
    timeline,
    reframedSeqs,
    call: (method, ...args) => JSON.parse(dropai[method](...args)),
    videoTrackClips: (i) => seq.videoTracks[i].clips,
  };
}

describe('verifyClipAt / removeClipAt / trimClipToEnd (step 9)', () => {
  it('verifies exact-start, range, and absent placements distinctly', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'A', start: 5, end: 10 }]] });
    expect(w.call('verifyClipAt', 'video', 0, sec(5))).toMatchObject({ landed: true, verification: 'exact-start' });
    expect(w.call('verifyClipAt', 'video', 0, sec(7))).toMatchObject({ landed: true, verification: 'range' });
    expect(w.call('verifyClipAt', 'video', 0, sec(20))).toMatchObject({ landed: false });
  });

  it('removeClipAt lifts one clip without shifting the others', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'A', start: 0, end: 5 }, { name: 'B', start: 5, end: 10 }]] });
    const out = w.call('removeClipAt', 'video', 0, sec(5));
    expect(out).toMatchObject({ ok: true, removed: true, lifted: true, clipName: 'B' });
    expect(w.timeline('video', 0)).toEqual([{ name: 'A', startSec: 0, endSec: 5 }]);
    expect(w.call('removeClipAt', 'video', 0, sec(5)).code).toBe('clip-not-found');
  });

  it('trimClipToEnd lands the clip end exactly on the target', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'A', start: 0, end: 10 }]] });
    const out = w.call('trimClipToEnd', 'video', 0, sec(0), sec(6));
    expect(out.trimmed).toBe(true);
    expect(out.verified).toBe(true);
    expect(w.timeline('video', 0)[0].endSec).toBe(6);
  });
});

describe('placeImageAtPlayhead (step 9, §6.10)', () => {
  it('places one still on a new top track, framed and trimmed to duration', () => {
    const w = makeWorld({ videoSpecs: [[]], files: new Set(['/tmp/paste.png']) });
    const out = w.call('placeImageAtPlayhead', '/tmp/paste.png', sec(5), 3);
    expect(out.placed).toBe(true);
    expect(out.trackAdded).toBe(true);
    expect(out.startTicks).toBe(sec(5));
    expect(out.endTicks).toBe(sec(8));
    expect(out.trimmed).toBe(true);
    // Scale-to-frame-size is not exposed by the mock clip: honest report.
    expect(out.scaleApplied).toBe(false);
    expect(out.note).toMatch(/manually/);
    expect(w.timeline('video', 1)).toHaveLength(1);
    expect(w.timeline('video', 0)).toHaveLength(0);
  });

  it('clipboard-empty and missing-file are typed errors, never blank clips', () => {
    const w = makeWorld({ videoSpecs: [[]] });
    expect(w.call('placeImageAtPlayhead', '', sec(0), 3).code).toBe('clipboard-empty');
    expect(w.call('placeImageAtPlayhead', '/tmp/nope.png', sec(0), 3).code).toBe('file-not-found');
  });
});

describe('autoReframeSequenceNative (step 10, §6.11)', () => {
  it('creates a new sequence, resizes the report, rescales motion, reports analysis', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 0, end: 20 }]] });
    const out = w.call('autoReframeSequenceNative', {
      numerator: 9, denominator: 16, motionPreset: 'default', newName: 'Seq1 reframed',
    });
    expect(out.ok).toBe(true);
    expect(out.method).toBe('autoReframeSequence');
    expect(out.newSequenceName).toBe('Seq1 reframed');
    expect(out.requestedFrameSize).toEqual({ width: 608, height: 1080 });
    expect(out.actualFrameSize).toEqual({ width: 608, height: 1080 });
    expect(out.frameSizeChanged).toBe(true);
    expect(out.analysisState).toBe('done');
    expect(out.analysisFlag).toBe('autoReframeAnalysisDone');
    const rescaled = out.rescaledClips[0];
    expect(rescaled.rescaled).toEqual(expect.arrayContaining(['Scale', 'Position']));
  });

  it('rescaled values follow the size ratio on the new-sequence clip', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 0, end: 20 }]] });
    const out = w.call('autoReframeSequenceNative', { numerator: 9, denominator: 16, motionPreset: 'default', newName: 'Seq1 reframed' });
    expect(out.rescaledClips[0].skipped).toEqual([]);
    // 1920x1080 -> 608x1080: ratioX = 608/1920, ratioY = 1.
    const clip = w.reframedSeqs[0].videoTracks[0].clips[0];
    const scale = clip.components[0].properties.find((p) => p.displayName === 'Scale');
    const position = clip.components[0].properties.find((p) => p.displayName === 'Position');
    expect(scale.value[0]).toBeCloseTo(100 * 608 / 1920, 5);
    expect(scale.value[1]).toBeCloseTo(100, 5);
    expect(position.value[0]).toBeCloseTo(960 * 608 / 1920, 5);
    expect(position.value[1]).toBeCloseTo(540, 5);
  });

  it('no native entry point is an honest error, not a fake reframe', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 0, end: 20 }]], autoReframe: false });
    const out = w.call('autoReframeSequenceNative', { numerator: 9, denominator: 16 });
    expect(out.code).toBe('native-reframe-unavailable');
  });
});

describe('buildSelectsSequence / placeSelectsAtMarkers (step 8, §6.5)', () => {
  it('builds a selects sequence with exactly the given ranges', () => {
    const w = makeWorld({ videoSpecs: [[]], files: new Set(['/v/a.mp4', '/v/b.mp4']) });
    const out = w.call('buildSelectsSequence', {
      sequenceName: 'Test Selects',
      items: [
        { sourcePath: '/v/a.mp4', startSec: 2, endSec: 5 },
        { sourcePath: '/v/b.mp4', startSec: 0, endSec: 3 },
        { sourcePath: '/v/missing.mp4', startSec: 0, endSec: 1 },
      ],
      stabilize: false,
    });
    expect(out.ok).toBe(true);
    expect(out.sequenceName).toBe('Test Selects');
    expect(out.placed).toHaveLength(2);
    expect(out.placed[0]).toMatchObject({ startSec: 0, endSec: 3 });
    expect(out.placed[1]).toMatchObject({ startSec: 3, endSec: 6 });
    expect(out.totalDurationSec).toBe(6);
    expect(out.skipped).toHaveLength(1);
  });

  it('no sequence-creation entry point is a typed error', () => {
    const w = makeWorld({ videoSpecs: [[]], createSequence: false });
    const out = w.call('buildSelectsSequence', {
      sequenceName: 'X',
      items: [{ sourcePath: '/v/a.mp4', startSec: 0, endSec: 1 }],
    });
    expect(out.code).toBe('sequence-create-unavailable');
  });

  it('place at markers lands on an empty/top track, never an occupied one', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Footage', start: 0, end: 30 }]], files: new Set(['/v/a.mp4', '/v/b.mp4']) });
    const out = w.call('placeSelectsAtMarkers', [{ timeSec: 5 }, { timeSec: 12 }], [
      { sourcePath: '/v/a.mp4', startSec: 2, endSec: 5 },
      { sourcePath: '/v/b.mp4', startSec: 0, endSec: 3 },
    ]);
    expect(out.ok).toBe(true);
    expect(out.trackAdded).toBe(true);
    expect(out.placed).toHaveLength(2);
    // The occupied V0 footage is untouched.
    expect(w.timeline('video', 0)).toEqual([{ name: 'Footage', startSec: 0, endSec: 30 }]);
  });

  it('no free track and no addable track refuses with no write', () => {
    const w = makeWorld({
      videoSpecs: [[{ name: 'Footage', start: 0, end: 30 }]],
      files: new Set(['/v/a.mp4']),
      qe: false,
      lockedVideo: false,
    });
    // Occupy the only track from the marker onward by locking it via a
    // second world shape: locked track counts as busy.
    const locked = makeWorld({
      videoSpecs: [[{ name: 'Footage', start: 0, end: 30 }]],
      files: new Set(['/v/a.mp4']),
      qe: false,
      lockedVideo: true,
    });
    void w;
    const out = locked.call('placeSelectsAtMarkers', [{ timeSec: 5 }], [
      { sourcePath: '/v/a.mp4', startSec: 0, endSec: 3 },
    ]);
    expect(out.code).toBe('no-free-video-track');
  });
});

describe('applyZooms / removeZooms (step 11, §6.12)', () => {
  it('places adjustment clips with Transform keyframes that punch in', () => {
    const w = makeWorld({ videoSpecs: [[]], adjustmentInProject: true });
    const out = w.call('applyZooms', [{ startSec: 10, endSec: 12 }, { startSec: 14, endSec: 15 }], {
      adjustmentClipName: 'Adjustment Layer',
      scalePercent: 115,
    });
    expect(out.ok).toBe(true);
    expect(out.applied).toHaveLength(2);
    expect(out.peakScale).toBe(115);
    expect(out.applied[0].keyframesWritten).toBe(4);
    expect(out.applied[0].keyframesExpected).toBe(4);
    expect(out.applied[0].effectAdded).toBe(true);
    // Keyframe values on the mock Scale param: 100 -> 115 -> 115 -> 100.
    const clips = w.videoTrackClips(out.track);
    const scaleParam = clips[0].components[0].properties[0];
    expect(scaleParam.recordedKeys.map((k) => k.value)).toEqual([100, 115, 115, 100]);
  });

  it('re-applying wipes first: same peak scale, same clip count (no compounding)', () => {
    const w = makeWorld({ videoSpecs: [[]], adjustmentInProject: true });
    const moments = [{ startSec: 10, endSec: 12 }];
    const first = w.call('applyZooms', moments, { adjustmentClipName: 'Adjustment Layer', scalePercent: 115 });
    expect(first.wipedFromStore).toBe(0);
    const countAfterFirst = w.videoTrackClips(first.track).length;
    const second = w.call('applyZooms', moments, { adjustmentClipName: 'Adjustment Layer', scalePercent: 115 });
    expect(second.wipedFromStore).toBe(1);
    expect(second.peakScale).toBe(115);
    expect(second.applied[0].peakScale).toBe(115);
    expect(w.videoTrackClips(second.track).length).toBe(countAfterFirst);
    // The second apply's keyframes are identical, not squared.
    const scaleParam = w.videoTrackClips(second.track)[0].components[0].properties[0];
    expect(scaleParam.recordedKeys.map((k) => k.value)).toEqual([100, 115, 115, 100]);
  });

  it('cover scale grows the peak when the sequence exceeds the donor frame', () => {
    const w = makeWorld({
      videoSpecs: [[]],
      adjustmentInProject: true,
      seqSize: { width: 3840, height: 2160 },
    });
    const out = w.call('applyZooms', [{ startSec: 10, endSec: 12 }], {
      adjustmentClipName: 'Adjustment Layer',
      scalePercent: 115,
    });
    expect(out.coverScale).toBe(200);
    expect(out.peakScale).toBe(230);
  });

  it('removeZooms deletes only Drop AI zoom clips', () => {
    const w = makeWorld({
      videoSpecs: [[{ name: 'Footage', start: 0, end: 30 }]],
      adjustmentInProject: true,
    });
    w.call('applyZooms', [{ startSec: 10, endSec: 12 }], { adjustmentClipName: 'Adjustment Layer' });
    const removed = w.call('removeZooms');
    expect(removed.removed).toBe(1);
    expect(w.timeline('video', 0)).toEqual([{ name: 'Footage', startSec: 0, endSec: 30 }]);
    expect(w.call('removeZooms').removed).toBe(0);
  });

  it('no adjustment source is a typed error', () => {
    const w = makeWorld({ videoSpecs: [[]] });
    const out = w.call('applyZooms', [{ startSec: 10, endSec: 12 }], {});
    expect(out.code).toBe('no-adjustment-source');
  });
});

describe('applyEffectStack (step 12, §6.13)', () => {
  it('applies a stack to an existing clip with recorded values and keyframes', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 10, end: 12 }]] });
    const stack = {
      format: 'dropai-effect-stack/1',
      name: 'dropai-punch-in',
      effects: [{
        displayName: 'Transform',
        matchName: 'Transform',
        values: [],
        keyframes: [{ property: 'Scale', times: [0, 0.25, 0.75, 1.0], values: [100, 115, 115, 100], interpolations: ['smooth', 'smooth', 'smooth', 'smooth'] }],
      }],
    };
    const out = w.call('applyEffectStack', stack, { trackIndex: 0, clipIndex: 0 });
    expect(out.ok).toBe(true);
    expect(out.effects[0].added).toBe(true);
    expect(out.effects[0].keyframes[0].written).toBe(4);
    const scaleParam = w.videoTrackClips(0)[0].components[0].properties[0];
    expect(scaleParam.recordedKeys.map((k) => k.value)).toEqual([100, 115, 115, 100]);
    expect(scaleParam.recordedKeys.map((k) => Number(k.timeTicks) / TPS)).toEqual([10, 10.25, 10.75, 11]);
  });

  it('re-applying updates instead of duplicating the effect', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 10, end: 12 }]] });
    const stack = {
      format: 'dropai-effect-stack/1',
      name: 'dropai-punch-in',
      effects: [{
        displayName: 'Transform',
        matchName: 'Transform',
        values: [],
        keyframes: [{ property: 'Scale', times: [0, 1.0], values: [100, 100], interpolations: ['smooth', 'smooth'] }],
      }],
    };
    const first = w.call('applyEffectStack', stack, { trackIndex: 0, clipIndex: 0 });
    expect(first.duplicatesSkipped).toBe(0);
    const second = w.call('applyEffectStack', stack, { trackIndex: 0, clipIndex: 0 });
    expect(second.duplicatesSkipped).toBe(1);
    expect(second.effects[0].updated).toBe(true);
    expect(w.videoTrackClips(0)[0].components.length).toBe(1);
  });

  it('intro shift settles keyframes earlier and drops keys past the out-point', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 10, end: 10.8 }]] });
    const stack = {
      format: 'dropai-effect-stack/1',
      name: 'dropai-zoom-out-intro',
      effects: [{
        displayName: 'Transform',
        matchName: 'Transform',
        values: [],
        keyframes: [{ property: 'Scale', times: [0, 1.5], values: [130, 100], interpolations: ['smooth', 'smooth'] }],
      }],
    };
    const out = w.call('applyEffectStack', stack, { trackIndex: 0, clipIndex: 0, intro: true, settleSec: 0.5 });
    expect(out.intro).toBe(true);
    expect(out.droppedKeys).toBe(1);
    const scaleParam = w.videoTrackClips(0)[0].components[0].properties[0];
    // 10 + 0 - 0.5 clamped to 10; the 11s key is past the 10.8s out-point.
    expect(scaleParam.recordedKeys.map((k) => Number(k.timeTicks) / TPS)).toEqual([10]);
  });

  it('a non-Drop-AI stack format is refused', () => {
    const w = makeWorld({ videoSpecs: [[{ name: 'Take', start: 10, end: 12 }]] });
    const out = w.call('applyEffectStack', { format: 'other/1', name: 'x', effects: [] }, { trackIndex: 0, clipIndex: 0 });
    expect(out.code).toBe('bad-stack');
  });
});
