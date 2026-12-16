// Drop AI — __dropai.exportSequence/getExportStatus/cancelExport contract tests.
// Copyright by Dork Industry.
//
// Loads the real cep-panel/jsx/premiere-lib.jsx in Node via `vm` with a
// mocked `app`/`app.encoder` (ES3 is valid JS) and asserts the JSON contract:
// never throws, always returns a JSON string; job ids come from
// encodeSequence; callbacks drive the panel-side job table.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const JSX_PATH = path.resolve('plugins/premiere/jsx/premiere-lib.jsx');
const src = fs.readFileSync(JSX_PATH, 'utf8');

const TICKS_PER_SECOND = 254016000000;

function makeEncoder({ jobId = 'ame-guid-1' } = {}) {
  return {
    bound: {},
    encodeCalls: [],
    launchEncoderCalls: 0,
    startBatchCalls: 0,
    ENCODE_ENTIRE: 0,
    ENCODE_IN_TO_OUT: 1,
    ENCODE_WORK_AREA: 2,
    nextJobId: jobId,
    bind(event, fn) {
      this.bound[event] = fn;
    },
    launchEncoder() {
      this.launchEncoderCalls += 1;
      return 0;
    },
    startBatch() {
      this.startBatchCalls += 1;
      return 0;
    },
    encodeSequence(seq, outputPath, presetPath, workArea, removeUponCompletion) {
      this.encodeCalls.push({ seq, outputPath, presetPath, workArea, removeUponCompletion });
      return this.nextJobId;
    },
  };
}

function makeSequence(name) {
  return {
    name,
    inSec: 0,
    outSec: 10,
    setInCalls: [],
    setOutCalls: [],
    getInPointAsTime() {
      return { seconds: this.inSec };
    },
    getOutPointAsTime() {
      return { seconds: this.outSec };
    },
    setInPoint(s) {
      this.setInCalls.push(s);
      this.inSec = s;
    },
    setOutPoint(s) {
      this.setOutCalls.push(s);
      this.outSec = s;
    },
  };
}

function makeApp({ sequences = ['Seq1'], encoder = makeEncoder() } = {}) {
  const seqObjs = { numSequences: sequences.length };
  sequences.forEach((name, i) => {
    seqObjs[i] = makeSequence(name);
  });
  const app = { project: { sequences: seqObjs } };
  if (encoder !== null) {
    app.encoder = encoder;
  }
  return { app, encoder, sequences: seqObjs };
}

/** Load the real JSX with a mocked app global; returns { __dropai, encoder }. */
function loadDropAi({ sequences, encoder } = {}) {
  const { app, encoder: enc } = makeApp({ sequences, encoder });
  const sandbox = { app, console };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'premiere-lib.jsx' });
  expect(typeof sandbox.__dropai).toBe('object');
  return { dropai: sandbox.__dropai, encoder: enc, app };
}

const parse = (raw) => {
  expect(typeof raw).toBe('string');
  return JSON.parse(raw); // must be a JSON string, never throws
};

describe('__dropai.exportSequence contract', () => {
  it('queues an export and returns the Adobe job id', () => {
    const { dropai, encoder } = loadDropAi();
    const out = parse(dropai.exportSequence('Seq1', 'C:/p/test.epr', 'C:/out/movie.mp4', null, null));
    expect(out).toEqual({ jobId: 'ame-guid-1' });
    expect(encoder.launchEncoderCalls).toBe(1);
    expect(encoder.startBatchCalls).toBe(1);
    const call = encoder.encodeCalls[0];
    expect(call.outputPath).toBe('C:/out/movie.mp4');
    expect(call.presetPath).toBe('C:/p/test.epr');
    expect(call.workArea).toBe(0); // ENCODE_ENTIRE without a range
    expect(call.removeUponCompletion).toBe(1);
  });

  it('seeds the panel-side table as queued/0 and callbacks drive it', () => {
    const { dropai, encoder } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    expect(parse(dropai.getExportStatus('ame-guid-1'))).toEqual({ state: 'queued', progress: 0 });

    encoder.bound.onEncoderJobQueued('ame-guid-1');
    expect(parse(dropai.getExportStatus('ame-guid-1')).state).toBe('queued');

    encoder.bound.onEncoderJobProgress('ame-guid-1', 42);
    expect(parse(dropai.getExportStatus('ame-guid-1'))).toEqual({
      state: 'encoding',
      progress: 42,
    });

    encoder.bound.onEncoderJobProgress('ame-guid-1', 140);
    expect(parse(dropai.getExportStatus('ame-guid-1')).progress).toBe(100); // clamped

    encoder.bound.onEncoderJobComplete('ame-guid-1');
    expect(parse(dropai.getExportStatus('ame-guid-1'))).toEqual({
      state: 'done',
      progress: 100,
    });
  });

  it('maps the error callback to failed', () => {
    const { dropai, encoder } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    encoder.bound.onEncoderJobError('ame-guid-1', 'codec blew up');
    expect(parse(dropai.getExportStatus('ame-guid-1')).state).toBe('failed');
  });

  it('maps the canceled callback to cancelled', () => {
    const { dropai, encoder } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    encoder.bound.onEncoderJobCanceled('ame-guid-1');
    expect(parse(dropai.getExportStatus('ame-guid-1')).state).toBe('cancelled');
  });

  it('registers the encoder callbacks exactly once', () => {
    const { dropai, encoder } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o2.mp4', null, null));
    expect(Object.keys(encoder.bound).sort()).toEqual([
      'onEncoderJobCanceled',
      'onEncoderJobComplete',
      'onEncoderJobError',
      'onEncoderJobProgress',
      'onEncoderJobQueued',
    ]);
  });

  it('returns an error JSON when the sequence is missing', () => {
    const { dropai } = loadDropAi();
    const out = parse(dropai.exportSequence('Nope', 'p.epr', 'o.mp4', null, null));
    expect(out.error).toBe('sequence not found: Nope');
  });

  it('returns an error JSON when encodeSequence yields no job id', () => {
    const { dropai } = loadDropAi({ encoder: makeEncoder({ jobId: 0 }) });
    const out = parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    expect(out.error).toMatch(/no job id/);
  });

  it('returns an error JSON when app.encoder is missing', () => {
    const { dropai } = loadDropAi({ encoder: null });
    const out = parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    expect(out.error).toMatch(/app\.encoder is not available/);
  });

  it('still queues when app.encoder.bind is missing (no callbacks)', () => {
    const enc = makeEncoder();
    delete enc.bind;
    const { dropai } = loadDropAi({ encoder: enc });
    const out = parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    expect(out.jobId).toBe('ame-guid-1');
    expect(parse(dropai.getExportStatus('ame-guid-1')).state).toBe('queued');
  });

  it('uses ENCODE_IN_TO_OUT with seconds and restores in/out when a range is given', () => {
    const { dropai, encoder, app } = loadDropAi();
    const seq = app.project.sequences[0];
    const out = parse(
      dropai.exportSequence(
        'Seq1',
        'p.epr',
        'o.mp4',
        String(2 * TICKS_PER_SECOND), // 2s
        String(5 * TICKS_PER_SECOND) // 5s
      )
    );
    expect(out.jobId).toBe('ame-guid-1');
    const call = encoder.encodeCalls[0];
    expect(call.workArea).toBe(1); // ENCODE_IN_TO_OUT
    // In/out points are set in SECONDS (Adobe's PProPanel sample convention),
    // then restored to the original values immediately after the call.
    expect(seq.setInCalls).toEqual([2, 0]);
    expect(seq.setOutCalls).toEqual([5, 10]);
    expect(seq.inSec).toBe(0);
    expect(seq.outSec).toBe(10);
  });

  it('ignores an invalid range and falls back to ENCODE_ENTIRE', () => {
    const { dropai, encoder } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', 'not-a-number', 'alsono'));
    expect(encoder.encodeCalls[0].workArea).toBe(0);
  });
});

describe('__dropai.getExportStatus contract', () => {
  it('returns an error JSON for an unknown job', () => {
    const { dropai } = loadDropAi();
    const out = parse(dropai.getExportStatus('nope'));
    expect(out.error).toBe('unknown job: nope');
  });
});

describe('__dropai.cancelExport contract', () => {
  it('honestly reports that cancel is not supported', () => {
    const { dropai } = loadDropAi();
    parse(dropai.exportSequence('Seq1', 'p.epr', 'o.mp4', null, null));
    const out = parse(dropai.cancelExport('ame-guid-1'));
    expect(out.error).toMatch(/cancel not supported by the ExtendScript encoder API/);
  });
});
