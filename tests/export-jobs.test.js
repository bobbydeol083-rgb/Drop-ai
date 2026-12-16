// Drop AI — export job registry tests (plugins/premiere/mcp/export-jobs.js).
// Copyright by Dork Industry.
//
// Uses a fake relay client whose exec() is served by a scriptable fake panel,
// so the registry lifecycle is exercised without Premiere: start -> poll
// progress -> done, cancel, and panel-disconnect-mid-export -> interrupted.

import { describe, it, expect } from 'vitest';
import { createExportJobRegistry } from '../plugins/premiere/mcp/export-jobs.js';

/** Fake CEP panel: answers the __dropai export exec protocol from a job table. */
class FakePanel {
  constructor() {
    this.jobs = new Map();
    this.nextId = 1;
    this.failStart = false;
  }

  handleExec(jsx) {
    if (jsx.startsWith('__dropai.exportSequence(')) {
      if (this.failStart) {
        return JSON.stringify({ error: 'sequence not found: Nope' });
      }
      const id = `ame-job-${this.nextId++}`;
      this.jobs.set(id, { state: 'queued', progress: 0 });
      return JSON.stringify({ jobId: id });
    }
    const status = jsx.match(/^__dropai\.getExportStatus\("([^"]+)"\)$/);
    if (status) {
      const job = this.jobs.get(status[1]);
      if (!job) return JSON.stringify({ error: `unknown job: ${status[1]}` });
      return JSON.stringify({ state: job.state, progress: job.progress });
    }
    if (jsx.startsWith('__dropai.cancelExport(')) {
      return JSON.stringify({
        error: 'cancel not supported by the ExtendScript encoder API',
      });
    }
    throw new Error(`unexpected jsx: ${jsx}`);
  }

  setJob(id, state, progress) {
    this.jobs.set(id, { state, progress });
  }
}

function makeRelayClient(panel, { pingImpl } = {}) {
  return {
    execCalls: [],
    async exec(jsx, opts) {
      this.execCalls.push({ jsx, opts });
      return panel.handleExec(jsx);
    },
    async ping() {
      if (pingImpl) return pingImpl();
      return { premiere: true, busy: false, version: '25.1' };
    },
  };
}

const START_ARGS = {
  sequenceName: 'Seq1',
  presetPath: 'C:/presets/test.epr',
  outputPath: 'C:/out/movie.mp4',
};

describe('export job registry', () => {
  it('starts a job and uses a 60s exec timeout for the start call', async () => {
    const panel = new FakePanel();
    const client = makeRelayClient(panel);
    const registry = createExportJobRegistry(client);

    const job = await registry.start(START_ARGS);
    expect(job.id).toBe('ame-job-1');
    expect(job.state).toBe('queued'); // start() polls immediately; panel says queued
    expect(job.sequenceName).toBe('Seq1');
    expect(job.outputPath).toBe('C:/out/movie.mp4');
    expect(typeof job.startedAt).toBe('string');

    const startCall = client.execCalls.find((c) => c.jsx.startsWith('__dropai.exportSequence('));
    expect(startCall.opts.timeoutMs).toBe(60000);
  });

  it('runs the full lifecycle: queued -> encoding -> done', async () => {
    const panel = new FakePanel();
    const registry = createExportJobRegistry(makeRelayClient(panel));
    const { id } = await registry.start(START_ARGS);

    panel.setJob(id, 'encoding', 37);
    let job = await registry.poll(id);
    expect(job).toMatchObject({ state: 'encoding', progress: 37 });

    panel.setJob(id, 'done', 100);
    job = await registry.poll(id);
    expect(job).toMatchObject({ state: 'done', progress: 100 });

    // Terminal: further polls are no-ops and never reach the panel.
    panel.setJob(id, 'encoding', 5);
    const callsBefore = panel.jobs.size; // sanity
    expect(callsBefore).toBeGreaterThan(0);
    const execBefore = panel.jobs.get(id);
    job = await registry.poll(id);
    expect(job).toMatchObject({ state: 'done', progress: 100 });
    expect(panel.jobs.get(id)).toBe(execBefore); // panel job untouched
  });

  it('clamps out-of-range panel progress into 0-100', async () => {
    const panel = new FakePanel();
    const registry = createExportJobRegistry(makeRelayClient(panel));
    const { id } = await registry.start(START_ARGS);
    panel.setJob(id, 'encoding', 140);
    expect((await registry.poll(id)).progress).toBe(100);
    panel.setJob(id, 'encoding', -5);
    expect((await registry.poll(id)).progress).toBe(0);
  });

  it('marks encoding jobs interrupted when the panel goes unreachable', async () => {
    const panel = new FakePanel();
    let panelUp = true;
    const client = makeRelayClient(panel, {
      pingImpl: () => {
        if (!panelUp) throw new Error('relay connection lost');
        return { premiere: true, busy: false, version: '25.1' };
      },
    });
    const registry = createExportJobRegistry(client);
    const { id } = await registry.start(START_ARGS);
    panel.setJob(id, 'encoding', 50);
    expect((await registry.poll(id)).state).toBe('encoding'); // entry now encoding

    panelUp = false; // panel disconnects mid-export
    const job = await registry.poll(id);
    expect(job).toMatchObject({ state: 'interrupted', progress: 50 });
    expect(job.note).toMatch(/unreachable/);
  });

  it('marks encoding jobs interrupted when ping reports premiere:false', async () => {
    const panel = new FakePanel();
    let premiereUp = true;
    const client = makeRelayClient(panel, {
      pingImpl: () =>
        premiereUp
          ? { premiere: true, busy: false, version: '25.1' }
          : { premiere: false, busy: false, version: null },
    });
    const registry = createExportJobRegistry(client);
    const { id } = await registry.start(START_ARGS);
    panel.setJob(id, 'encoding', 12);
    expect((await registry.poll(id)).state).toBe('encoding'); // entry now encoding

    premiereUp = false; // panel drops while the encode runs
    const job = await registry.poll(id);
    expect(job.state).toBe('interrupted');
  });

  it('leaves queued jobs alone when the panel goes unreachable', async () => {
    const panel = new FakePanel();
    const client = makeRelayClient(panel, {
      pingImpl: () => {
        throw new Error('relay connection lost');
      },
    });
    const registry = createExportJobRegistry(client);
    const { id } = await registry.start(START_ARGS); // start's internal poll swallows this
    const job = await registry.get(id);
    expect(job.state).toBe('queued'); // only encoding -> interrupted
  });

  it('cancels locally with an honest note and no-ops when terminal', async () => {
    const panel = new FakePanel();
    const client = makeRelayClient(panel);
    const registry = createExportJobRegistry(client);
    const { id } = await registry.start(START_ARGS);
    panel.setJob(id, 'encoding', 60);

    const job = await registry.cancel(id);
    expect(job.state).toBe('cancelled');
    expect(job.note).toMatch(/no cancel method/);
    expect(client.execCalls.some((c) => c.jsx.startsWith('__dropai.cancelExport('))).toBe(true);

    // Second cancel is a no-op: no further panel contact.
    const execCount = client.execCalls.length;
    const again = await registry.cancel(id);
    expect(again.state).toBe('cancelled');
    expect(client.execCalls.length).toBe(execCount);
  });

  it('fails start when the panel reports an error', async () => {
    const panel = new FakePanel();
    panel.failStart = true;
    const registry = createExportJobRegistry(makeRelayClient(panel));
    await expect(registry.start(START_ARGS)).rejects.toThrow(/sequence not found/);
    expect(registry.list()).toHaveLength(0);
  });

  it('throws for unknown job ids on poll/cancel, returns null on get', async () => {
    const registry = createExportJobRegistry(makeRelayClient(new FakePanel()));
    await expect(registry.poll('nope')).rejects.toThrow(/unknown export job/);
    await expect(registry.cancel('nope')).rejects.toThrow(/unknown export job/);
    expect(registry.get('nope')).toBeNull();
  });

  it('lists recent jobs newest-first, capped at 50', async () => {
    const registry = createExportJobRegistry(makeRelayClient(new FakePanel()));
    for (let i = 0; i < 55; i++) {
      // eslint-disable-next-line no-await-in-loop
      await registry.start({ ...START_ARGS, outputPath: `C:/out/m${i}.mp4` });
    }
    const jobs = registry.list();
    expect(jobs).toHaveLength(50);
    expect(jobs[0].id).toBe('ame-job-55'); // newest first
    expect(jobs[49].id).toBe('ame-job-6'); // oldest five dropped
    expect(jobs.every((j) => j.sequenceName === 'Seq1')).toBe(true);
  });
});
