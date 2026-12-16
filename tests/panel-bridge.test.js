// Drop AI — launcher CEP panel bridge tests (watchPanelRequests).
// Verifies the file-based request/response protocol the panel's Quick Actions
// use: <kind>-request.json -> launcher computes -> <kind>-result.json.
// Copyright by Dork Industry.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { watchPanelRequests, getPanelDir } from '../packages/launcher/panel-sync.js';

let tmpDir;
let panelDir;
let stop;
const logs = [];

function writeRequest(kind, payload) {
  // Remove any stale result first so waitForResult never reads a previous run.
  try { fs.unlinkSync(path.join(panelDir, `${kind}-result.json`)); } catch { /* ignore */ }
  fs.writeFileSync(
    path.join(panelDir, `${kind}-request.json`),
    JSON.stringify(payload),
    'utf8'
  );
}

async function waitForResult(kind, timeoutMs = 25000) {
  const resPath = path.join(panelDir, `${kind}-result.json`);
  const start = Date.now();
  for (;;) {
    if (fs.existsSync(resPath)) {
      return JSON.parse(fs.readFileSync(resPath, 'utf8'));
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${kind}-result.json`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-panelbridge-'));
  panelDir = getPanelDir(tmpDir);
  // 4s audio: 2s of 440Hz tone, then 2s of digital silence.
  const wav = path.join(tmpDir, 'tone.wav');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=2',
    '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1',
    wav,
  ]);
  stop = watchPanelRequests(tmpDir, { append: (ns, msg) => logs.push(`${ns}: ${msg}`) });
}, 60000);

afterAll(() => {
  if (stop) stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('watchPanelRequests', () => {
  it('detects real silence spans from generated audio', async () => {
    writeRequest('silence', {
      sources: [
        {
          mediaPath: path.join(tmpDir, 'tone.wav'),
          startSec: 0,
          inPointSec: 0,
          durationSec: 4,
          clipName: 'tone',
          trackIndex: 0,
        },
      ],
      noiseDb: -30,
      minDur: 0.5,
      requestedAt: Date.now(),
    });
    const res = await waitForResult('silence');
    expect(res.error).toBeUndefined();
    expect(res.spans.length).toBeGreaterThanOrEqual(1);
    // The silence is the second half: expect a span starting near 2s.
    const span = res.spans[res.spans.length - 1];
    expect(span.start).toBeGreaterThanOrEqual(1.5);
    expect(span.start).toBeLessThan(2.6);
    expect(span.end).toBeGreaterThan(3.5);
    // The request file is consumed so it is not reprocessed.
    expect(fs.existsSync(path.join(panelDir, 'silence-request.json'))).toBe(false);
  });

  it('answers references requests (empty library)', async () => {
    writeRequest('references', { requestedAt: Date.now() });
    const res = await waitForResult('references');
    expect(res.error).toBeUndefined();
    expect(Array.isArray(res.references)).toBe(true);
  });

  it('reports invalid audio files honestly', async () => {
    writeRequest('silence', {
      sources: [{ mediaPath: path.join(tmpDir, 'missing.wav'), startSec: 0, inPointSec: 0, durationSec: 1 }],
      requestedAt: Date.now(),
    });
    const res = await waitForResult('silence');
    expect(res.error).toMatch(/No valid audio files/);
  });

  it('transcribes end to end with the bundled Whisper model', async () => {
    writeRequest('transcribe', {
      sources: [
        {
          mediaPath: path.join(tmpDir, 'tone.wav'),
          startSec: 0,
          inPointSec: 0,
          durationSec: 4,
        },
      ],
      requestedAt: Date.now(),
    });
    const res = await waitForResult('transcribe', 110000);
    // The bundled Whisper model is present, so transcription really runs.
    // A pure sine tone contains no speech: the honest result is 0 words
    // (not an error), plus a written SRT sidecar.
    expect(res.error).toBeUndefined();
    expect(res.wordCount).toBe(0);
    expect(res.srtPath).toBeTruthy();
    expect(fs.existsSync(res.srtPath)).toBe(true);
  }, 120000);

  it('captions requires a transcript first', async () => {
    // Ensure no stale full transcript from the transcribe test above.
    try { fs.unlinkSync(path.join(panelDir, 'transcribe-full.json')); } catch { /* ignore */ }
    writeRequest('captions', { style: {}, requestedAt: Date.now() });
    const res = await waitForResult('captions');
    expect(res.error).toMatch(/click Transcribe first/);
  });
});
