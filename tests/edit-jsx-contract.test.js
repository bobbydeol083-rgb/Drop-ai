// Drop AI — contract tests for the new one-click __dropai ExtendScript helpers:
// getAudioClipSources, silenceRippleDelete, applyAutoReframe, ensureLumetri,
// applyLutToClips, importAndInsertOnTrack, getPlayheadTicks.
// Copyright by Dork Industry.
//
// Loads the real plugins/premiere/jsx/premiere-lib.jsx in Node via `vm` with
// a mocked `app` global (ES3 is valid JS) and asserts the JSON contract:
// never throws, always returns a JSON string, and honest failure modes.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const JSX_PATH = path.resolve('plugins/premiere/jsx/premiere-lib.jsx');
const src = fs.readFileSync(JSX_PATH, 'utf8');

const TPS = 254016000000;
const ticks = (sec) => String(Math.round(sec * TPS));
const secOf = (ticksStr) => Number(ticksStr) / TPS;

function clipsView(arr) {
  if (!arr._dropaiNumItems) {
    Object.defineProperty(arr, 'numItems', {
      get() { return this.length; },
      configurable: true,
    });
    arr._dropaiNumItems = true;
  }
  return arr;
}

function makeLookProperty(calls) {
  return {
    displayName: 'Look',
    setValue(value, update) { calls.push([value, update]); },
  };
}

function makeLumetriComponent(calls) {
  const props = [makeLookProperty(calls)];
  clipsView(props);
  return { displayName: 'Lumetri Color', properties: props };
}

function makeClip(name, startSec, endSec, { components = [], mediaPath = '' } = {}) {
  const compArr = components.slice();
  clipsView(compArr);
  const clip = {
    name,
    start: { ticks: ticks(startSec) },
    end: { ticks: ticks(endSec) },
    inPoint: { ticks: ticks(0) },
    outPoint: { ticks: ticks(endSec - startSec) },
    components: compArr,
    projectItem: { getMediaPath: () => mediaPath },
    _track: null,
    remove() {
      const arr = this._track._clips;
      const i = arr.indexOf(this);
      if (i >= 0) arr.splice(i, 1);
    },
    move(ticksStr) {
      const ns = secOf(ticksStr);
      const dur = secOf(this.end.ticks) - secOf(this.start.ticks);
      this.start = { ticks: ticksStr };
      this.end = { ticks: ticks(ns + dur) };
    },
  };
  return clip;
}

function makeTrack(defs, { withRazor = true } = {}) {
  const clipsArr = defs.map((d) => makeClip(d.name, d.start, d.end, d));
  const track = {
    _clips: clipsArr,
    calls: [],
    get clips() { return clipsView(this._clips); },
    insertClip(item, ticksStr) { this.calls.push(['insertClip', String(ticksStr)]); },
  };
  if (withRazor) {
    track.razorClip = function (clip, time) {
      const t = secOf(time.ticks);
      const idx = this._clips.indexOf(clip);
      if (idx < 0) return;
      const cs = secOf(clip.start.ticks);
      const ce = secOf(clip.end.ticks);
      this.calls.push(['razorClip', t]);
      if (t <= cs || t >= ce) return;
      const left = makeClip(clip.name, cs, t, { mediaPath: clip.projectItem.getMediaPath() });
      const right = makeClip(clip.name, t, ce, { mediaPath: clip.projectItem.getMediaPath() });
      left._track = this;
      right._track = this;
      this._clips.splice(idx, 1, left, right);
    };
  }
  clipsArr.forEach((c) => { c._track = track; });
  return track;
}

function tracksView(arr) {
  if (!arr._dropaiNumTracks) {
    Object.defineProperty(arr, 'numTracks', {
      get() { return this.length; },
      configurable: true,
    });
    arr._dropaiNumTracks = true;
  }
  return arr;
}

/** Load the real JSX with mocked globals; returns the __dropai object. */
function loadDropAi({ app, qe }) {
  const sandbox = {
    app,
    console,
    Time: function () { this.ticks = '0'; },
    File: function (p) { this.exists = true; this.fsName = p; },
  };
  if (qe !== undefined) sandbox.qe = qe;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'premiere-lib.jsx' });
  expect(typeof sandbox.__dropai).toBe('object');
  return sandbox.__dropai;
}

function makeSeq({ video = [], audio = [] } = {}) {
  const videoTracks = tracksView(video.map((d) => makeTrack(Array.isArray(d) ? d : [d])));
  const audioTracks = tracksView(audio.map((d) => makeTrack(Array.isArray(d) ? d : [d])));
  return {
    videoTracks,
    audioTracks,
    getPlayerPosition: () => ({ ticks: ticks(7.5) }),
    getSettings: () => ({ videoFrameWidth: 1920, videoFrameHeight: 1080 }),
  };
}

describe('__dropai.getAudioClipSources', () => {
  it('returns sources with media paths and timeline mapping', () => {
    const app = {
      project: {
        activeSequence: makeSeq({
          audio: [{ name: 'VO', start: 10, end: 30, mediaPath: 'C:/v/vo.wav' }],
        }),
      },
    };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.getAudioClipSources());
    expect(out.sources).toHaveLength(1);
    expect(out.sources[0]).toMatchObject({
      trackIndex: 0,
      clipName: 'VO',
      mediaPath: 'C:/v/vo.wav',
      startSec: 10,
      durationSec: 20,
    });
  });

  it('errors honestly with no active sequence', () => {
    const dropai = loadDropAi({ app: { project: { activeSequence: null } } });
    expect(JSON.parse(dropai.getAudioClipSources()).error).toMatch(/no active sequence/);
  });
});

describe('__dropai.silenceRippleDelete', () => {
  it('razors, removes and ripple-shifts a span across all tracks', () => {
    const app = {
      project: {
        activeSequence: makeSeq({
          video: [{ name: 'v1', start: 0, end: 10 }],
          audio: [{ name: 'a1', start: 0, end: 10 }],
        }),
      },
    };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.silenceRippleDelete([{ start: 3, end: 5 }]));
    expect(out.ok).toBe(true);
    expect(out.spansProcessed).toBe(1);
    expect(out.clipsRazored).toBe(4); // 2 razors x 2 tracks
    expect(out.clipsRemoved).toBe(2); // the silence segment on each track
    expect(out.clipsShifted).toBe(2);
    // Timeline state: [0..3] and [3..8] on each track (gap closed)
    const seq = app.project.activeSequence;
    for (const tracks of [seq.videoTracks, seq.audioTracks]) {
      const clips = tracks[0].clips;
      expect(clips.numItems).toBe(2);
      expect(secOf(clips[0].start.ticks)).toBeCloseTo(0, 3);
      expect(secOf(clips[0].end.ticks)).toBeCloseTo(3, 3);
      expect(secOf(clips[1].start.ticks)).toBeCloseTo(3, 3);
      expect(secOf(clips[1].end.ticks)).toBeCloseTo(8, 3);
    }
  });

  it('processes spans last-to-first and merges overlaps', () => {
    const app = {
      project: { activeSequence: makeSeq({ audio: [{ name: 'a1', start: 0, end: 20 }] }) },
    };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(
      dropai.silenceRippleDelete([
        { start: 12, end: 14 },
        { start: 2, end: 4 },
        { start: 3, end: 5 }, // overlaps the previous -> merged to [2,5]
      ])
    );
    expect(out.ok).toBe(true);
    expect(out.spansProcessed).toBe(2);
    const clips = app.project.activeSequence.audioTracks[0].clips;
    // Removed [12,14] (2s) and [2,5] (3s): 20 - 5 = 15s of timeline remain
    const total = [...Array(clips.numItems)].reduce(
      (a, _, i) => a + (secOf(clips[i].end.ticks) - secOf(clips[i].start.ticks)),
      0
    );
    expect(total).toBeCloseTo(15, 3);
  });

  it('fails honestly when razorClip is unavailable', () => {
    const app = {
      project: {
        activeSequence: makeSeq({ audio: [{ name: 'a1', start: 0, end: 10 }] }),
      },
    };
    // Strip razorClip to simulate an old host
    delete app.project.activeSequence.audioTracks[0].razorClip;
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.silenceRippleDelete([{ start: 1, end: 2 }]));
    expect(out.error).toMatch(/razorClip/);
    // Timeline untouched
    expect(app.project.activeSequence.audioTracks[0].clips.numItems).toBe(1);
  });

  it('reports no-op for empty spans', () => {
    const app = { project: { activeSequence: makeSeq({ audio: [] }) } };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.silenceRippleDelete([]));
    expect(out.ok).toBe(true);
    expect(out.spansProcessed).toBe(0);
  });
});

describe('__dropai.applyAutoReframe', () => {
  const seqWithClips = () =>
    makeSeq({ video: [[{ name: 'clipA', start: 0, end: 5 }, { name: 'clipB', start: 5, end: 10 }]] });

  it('fails honestly per clip when the QE DOM is unavailable', () => {
    const app = { project: { activeSequence: seqWithClips() } };
    const dropai = loadDropAi({ app }); // no qe in sandbox
    const out = JSON.parse(dropai.applyAutoReframe('all'));
    expect(out.results).toHaveLength(2);
    expect(out.results[0].error).toMatch(/QE DOM unavailable/);
    expect(out.sequenceSettingsWritable).toBe(false);
    expect(out.honestNote).toMatch(/NOT scriptable via ExtendScript/);
  });

  it('applies the effect via QE and skips clips that already have it', () => {
    const added = [];
    const seq = seqWithClips();
    // clipB already has Auto Reframe
    seq.videoTracks[0].clips[1].components.push({ displayName: 'Auto Reframe', properties: clipsView([]) });
    const qe = {
      project: {
        getActiveSequence: () => ({
          getVideoTrackAt: () => ({
            getItemAt: () => ({ addVideoEffect: (fx) => added.push(fx) }),
          }),
        }),
        getVideoEffectByName: (name) => (name === 'Auto Reframe' ? { effectName: name } : null),
      },
    };
    const app = { project: { activeSequence: seq }, enableQE: () => {} };
    const dropai = loadDropAi({ app, qe });
    const out = JSON.parse(dropai.applyAutoReframe('all'));
    expect(added).toHaveLength(1); // only clipA
    expect(out.results.find((r) => r.clip === 'clipA').applied).toBe(true);
    expect(out.results.find((r) => r.clip === 'clipB').skipped).toMatch(/already has/);
    expect(out.sequenceFrameSize).toEqual({ width: 1920, height: 1080 });
  });

  it('errors honestly when the effect name is not found', () => {
    const qe = {
      project: {
        getActiveSequence: () => ({
          getVideoTrackAt: () => ({ getItemAt: () => ({ addVideoEffect: () => {} }) }),
        }),
        getVideoEffectByName: () => null,
      },
    };
    const app = { project: { activeSequence: seqWithClips() }, enableQE: () => {} };
    const dropai = loadDropAi({ app, qe });
    const out = JSON.parse(dropai.applyAutoReframe('all'));
    expect(out.results[0].error).toMatch(/effect not found/);
  });
});

describe('__dropai.applyLutToClips', () => {
  it('sets the Look on clips that already have Lumetri', () => {
    const calls = [];
    const app = {
      project: {
        activeSequence: makeSeq({
          video: [{ name: 'v1', start: 0, end: 5, components: [makeLumetriComponent(calls)] }],
        }),
      },
    };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.applyLutToClips('all', 'MyLook'));
    expect(out.results[0].lookApplied).toBe(true);
    expect(calls).toEqual([['MyLook', true]]);
  });

  it('adds Lumetri via QE when missing, then applies the Look', () => {
    const calls = [];
    const seq = makeSeq({ video: [{ name: 'v1', start: 0, end: 5 }] });
    const clip = seq.videoTracks[0].clips[0];
    const qe = {
      project: {
        getActiveSequence: () => ({
          getVideoTrackAt: () => ({
            getItemAt: () => ({
              addVideoEffect: () => {
                clip.components.push(makeLumetriComponent(calls));
              },
            }),
          }),
        }),
        getVideoEffectByName: (name) => ({ effectName: name }),
      },
    };
    const app = { project: { activeSequence: seq }, enableQE: () => {} };
    const dropai = loadDropAi({ app, qe });
    const out = JSON.parse(dropai.applyLutToClips('all', 'MyLook'));
    expect(out.results[0].lumetriAdded).toBe(true);
    expect(out.results[0].lookApplied).toBe(true);
    expect(calls).toEqual([['MyLook', true]]);
  });

  it('reports honestly when Lumetri cannot be added (no QE)', () => {
    const app = {
      project: { activeSequence: makeSeq({ video: [{ name: 'v1', start: 0, end: 5 }] }) },
    };
    const dropai = loadDropAi({ app }); // no qe
    const out = JSON.parse(dropai.applyLutToClips('all', 'MyLook'));
    expect(out.results[0].error).toMatch(/no Lumetri Color effect/);
  });
});

describe('__dropai.importAndInsertOnTrack / getPlayheadTicks', () => {
  it('imports and inserts at the exact ticks', () => {
    const imported = [];
    const seq = makeSeq({ video: [[{ name: 'v1', start: 0, end: 5 }], []] });
    const app = {
      project: {
        activeSequence: seq,
        importFiles: (paths) => {
          imported.push(paths[0]);
          return [{ name: 'overlay.webm' }];
        },
      },
    };
    const dropai = loadDropAi({ app });
    const out = JSON.parse(dropai.importAndInsertOnTrack('C:/t/overlay.webm', 1, '12345'));
    expect(out.ok).toBe(true);
    expect(imported).toHaveLength(1);
    expect(seq.videoTracks[1].calls).toEqual([['insertClip', '12345']]);
  });

  it('getPlayheadTicks returns the player position', () => {
    const app = { project: { activeSequence: makeSeq({}) } };
    const dropai = loadDropAi({ app });
    expect(JSON.parse(dropai.getPlayheadTicks()).ticks).toBe(ticks(7.5));
  });
});
