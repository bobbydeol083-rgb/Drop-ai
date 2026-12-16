// Drop AI — export tools end-to-end: real relay + fake CEP panel (node ws
// client) implementing the export exec protocol + real tool handlers.
// Copyright by Dork Industry.
//
// Full loop: export_sequence_start -> progress polls -> done; plus the
// cancel path (local cancellation, honest AME note).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import WebSocket from 'ws';
import { createRelayClient } from '../packages/mcp-server/relay-client.js';
import { createExportTools } from '../plugins/premiere/mcp/export-tools.js';

const PORT = 13047;
let relayProc;
const seenJsx = [];

function waitForPort(port, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.on('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error(`port ${port} never opened`));
        else setTimeout(tryOnce, 100);
      });
    };
    tryOnce();
  });
}

// Fake panel: minimal export exec protocol. Each getExportStatus poll
// advances progress so the job visibly moves queued -> encoding -> done.
const panelJobs = new Map();
let nextJob = 1;

function panelExec(jsx) {
  seenJsx.push(jsx);
  if (jsx === '__dropai.getActiveSequenceInfo()') {
    return JSON.stringify({
      name: 'Seq1',
      timebase: '25',
      durationTicks: '6350400000000',
      videoTracks: 2,
      audioTracks: 1,
    });
  }
  if (jsx.startsWith('__dropai.exportSequence(')) {
    const id = `ame-e2e-${nextJob++}`;
    panelJobs.set(id, { progress: 0 });
    return JSON.stringify({ jobId: id });
  }
  const status = jsx.match(/^__dropai\.getExportStatus\("([^"]+)"\)$/);
  if (status) {
    const job = panelJobs.get(status[1]);
    if (!job) return JSON.stringify({ error: `unknown job: ${status[1]}` });
    job.progress += 34;
    const state = job.progress >= 100 ? 'done' : 'encoding';
    return JSON.stringify({ state, progress: Math.min(100, job.progress) });
  }
  if (jsx.startsWith('__dropai.cancelExport(')) {
    return JSON.stringify({ error: 'cancel not supported by the ExtendScript encoder API' });
  }
  return JSON.stringify({ error: `unexpected jsx: ${jsx}` });
}

let client;
let handlers;
let tmpDir;
let presetPath;
let outDir;

beforeAll(async () => {
  // Real files so the tool's filesystem validation passes.
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-export-e2e-'));
  presetPath = path.join(tmpDir, 'test.epr');
  fs.writeFileSync(presetPath, 'fake-preset');
  outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(outDir);

  relayProc = spawn('node', ['packages/relay/index.js'], {
    env: { ...process.env, DORK_PREMIERE_RELAY_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForPort(PORT);
  const panel = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await new Promise((res, rej) => {
    panel.on('open', res);
    panel.on('error', rej);
  });
  panel.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.type === 'ping') {
      panel.send(
        JSON.stringify({ id: m.id, type: 'pong', premiere: true, busy: false, version: '25.1' })
      );
    } else if (m.type === 'exec') {
      panel.send(
        JSON.stringify({ id: m.id, type: 'execResult', status: 'ok', result: panelExec(m.jsx) })
      );
    }
  });
  globalThis.__fakeExportPanel = panel;
  await new Promise((r) => setTimeout(r, 700));
  client = createRelayClient({ port: PORT });
  await client.connect();
  const tools = createExportTools(client);
  handlers = Object.fromEntries(tools.map((t) => [t.name, t.handler]));
}, 30000);

afterAll(async () => {
  await client?.close().catch(() => {});
  globalThis.__fakeExportPanel?.close();
  relayProc?.kill('SIGTERM');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const envelope = async (name, args) => JSON.parse((await handlers[name](args)).content[0].text);

const startArgs = (extra = {}) => ({
  sequenceName: 'Seq1',
  presetPath,
  outputPath: path.join(outDir, 'movie.mp4'),
  ...extra,
});

describe('export tools end-to-end', () => {
  it('export_sequence_start queues a job and returns its id', async () => {
    const out = await envelope('export_sequence_start', startArgs());
    expect(out.jobId).toBe('ame-e2e-1');
    const sent = seenJsx.find((j) => j.startsWith('__dropai.exportSequence('));
    expect(sent).toContain('"Seq1"');
    expect(sent).toContain('test.epr');
    expect(sent).toContain('movie.mp4');
  });

  it('export_sequence_start converts in/out timecodes to ticks for the range', async () => {
    seenJsx.length = 0;
    const out = await envelope(
      'export_sequence_start',
      startArgs({ inTimecode: '00:00:02:00', outTimecode: '00:00:05:00' })
    );
    expect(out.jobId).toBe('ame-e2e-2');
    const sent = seenJsx.find((j) => j.startsWith('__dropai.exportSequence('));
    // 2s and 5s @25fps in Premiere ticks (254016000000 ticks/s)
    expect(sent).toContain('"508032000000"');
    expect(sent).toContain('"1270080000000"');
  });

  it('export_sequence_start validates its inputs', async () => {
    // preset must be .epr
    await expect(
      handlers.export_sequence_start(startArgs({ presetPath: path.join(tmpDir, 'x.mp4') }))
    ).rejects.toThrow(/\.epr/);
    // preset must exist
    await expect(
      handlers.export_sequence_start(startArgs({ presetPath: path.join(tmpDir, 'missing.epr') }))
    ).rejects.toThrow(/not found/);
    // output parent dir must exist
    await expect(
      handlers.export_sequence_start(
        startArgs({ outputPath: path.join(tmpDir, 'nope', 'movie.mp4') })
      )
    ).rejects.toThrow(/does not exist/);
    // in/out timecodes must come as a pair
    await expect(
      handlers.export_sequence_start(startArgs({ inTimecode: '00:00:01:00' }))
    ).rejects.toThrow(/together/);
    // malformed timecode is rejected by timecodeToTicks (the HH:MM:SS:FF
    // regex also lives in the Zod schema, which the MCP SDK enforces first)
    await expect(
      handlers.export_sequence_start(
        startArgs({ inTimecode: 'bogus', outTimecode: '00:00:05:00' })
      )
    ).rejects.toThrow(/invalid inTimecode/);
  });

  it('export_job_status polls the panel until the job is done', async () => {
    const { jobId } = await envelope('export_sequence_start', startArgs());
    let status;
    for (let i = 0; i < 10; i++) {
      // eslint-disable-next-line no-await-in-loop
      status = await envelope('export_job_status', { jobId });
      if (status.state === 'done') break;
    }
    expect(status.state).toBe('done');
    expect(status.progress).toBe(100);
    expect(status.outputPath).toContain('movie.mp4');
  });

  it('export_job_status reports unknown jobs as an error envelope', async () => {
    const out = await envelope('export_job_status', { jobId: 'nope' });
    expect(out.error).toMatch(/unknown export job/);
  });

  it('export_job_cancel cancels locally with the honest AME note', async () => {
    const { jobId } = await envelope('export_sequence_start', startArgs());
    const cancelled = await envelope('export_job_cancel', { jobId });
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.note).toMatch(/no cancel method/);
    // Terminal afterwards: status stays cancelled without panel contact.
    const status = await envelope('export_job_status', { jobId });
    expect(status.state).toBe('cancelled');
  });

  it('export_job_list returns recent jobs newest-first', async () => {
    const out = await envelope('export_job_list', {});
    expect(Array.isArray(out.jobs)).toBe(true);
    expect(out.jobs.length).toBeGreaterThanOrEqual(4);
    const ids = out.jobs.map((j) => j.id);
    expect(ids[0]).toBe('ame-e2e-4'); // last started is first
    expect(out.jobs[0]).toMatchObject({ sequenceName: 'Seq1', state: 'cancelled' });
  });
});
