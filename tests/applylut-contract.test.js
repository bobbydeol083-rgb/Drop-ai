// Drop AI — __dropai.applyLut contract tests.
// Copyright by Dork Industry.
//
// Loads the real cep-panel/jsx/premiere-lib.jsx in Node via `vm` with a
// mocked `app` global (ES3 is valid JS) and asserts the JSON contract of the
// new applyLut helper: never throws, always returns a JSON string.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const JSX_PATH = path.resolve('plugins/premiere/jsx/premiere-lib.jsx');
const src = fs.readFileSync(JSX_PATH, 'utf8');

function makeLookProperty() {
  return {
    displayName: 'Look',
    calls: [],
    setValue(value, update) {
      this.calls.push([value, update]);
    },
  };
}

function makeComponents({ lumetri = true, look = true } = {}) {
  const components = { numItems: 0 };
  if (lumetri) {
    const props = { numItems: 0 };
    if (look) {
      props[0] = makeLookProperty();
      props.numItems = 1;
    }
    components[0] = { displayName: 'Lumetri Color', properties: props };
    components.numItems = 1;
  }
  return components;
}

function makeApp(clipDefs, { activeSequence = true } = {}) {
  const clips = { numItems: clipDefs.length };
  clipDefs.forEach((def, i) => {
    clips[i] = { name: def.name, components: makeComponents(def) };
  });
  const seq = activeSequence ? { videoTracks: { 0: { clips }, numTracks: 1 } } : null;
  return { project: { activeSequence: seq } };
}

/** Load the real JSX with a mocked app global; returns the __dropai object. */
function loadDropAi(app) {
  const sandbox = { app, console };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'premiere-lib.jsx' });
  expect(typeof sandbox.__dropai).toBe('object');
  return sandbox.__dropai;
}

describe('__dropai.applyLut contract', () => {
  it('sets the Look property when the clip and Lumetri exist', () => {
    const app = makeApp([{ name: 'Interview A', lumetri: true, look: true }]);
    const dropai = loadDropAi(app);
    const raw = dropai.applyLut('Interview A', 'TealOrange');
    const out = JSON.parse(raw); // must be a JSON string, never throws
    expect(out).toMatchObject({
      clipFound: true,
      lumetriFound: true,
      lookApplied: true,
      lookName: 'TealOrange',
    });
    expect(typeof out.note).toBe('string');
    const lookProp = app.project.activeSequence.videoTracks[0].clips[0].components[0]
      .properties[0];
    expect(lookProp.calls).toEqual([['TealOrange', true]]);
  });

  it('returns an error JSON when the clip is missing', () => {
    const dropai = loadDropAi(makeApp([{ name: 'Interview A' }]));
    const out = JSON.parse(dropai.applyLut('No Such Clip', 'TealOrange'));
    expect(out.error).toBe('clip not found: No Such Clip');
  });

  it('returns the honest no-Lumetri error when the clip has no Lumetri Color', () => {
    const dropai = loadDropAi(makeApp([{ name: 'Interview A', lumetri: false }]));
    const out = JSON.parse(dropai.applyLut('Interview A', 'TealOrange'));
    expect(out.error).toMatch(/has no Lumetri Color effect/);
    expect(out.error).toMatch(/apply it once in Premiere, then retry/);
  });

  it('reports lookApplied false with an honest note when Lumetri has no Look property', () => {
    const dropai = loadDropAi(makeApp([{ name: 'Interview A', lumetri: true, look: false }]));
    const out = JSON.parse(dropai.applyLut('Interview A', 'TealOrange'));
    expect(out).toMatchObject({
      clipFound: true,
      lumetriFound: true,
      lookApplied: false,
      lookName: 'TealOrange',
    });
    expect(out.note).toMatch(/no Look property/i);
  });

  it('returns an error JSON when there is no active sequence', () => {
    const dropai = loadDropAi(makeApp([], { activeSequence: false }));
    const out = JSON.parse(dropai.applyLut('Interview A', 'TealOrange'));
    expect(out.error).toBe('no active sequence');
  });
});
