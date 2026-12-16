// Tests for packages/launcher/lib/cua-runner.js — plain node:test, no
// Electron, no real CUA driver. The bridge under test is the real
// createCuaUi (Electron-free); the driver is a fake with the same
// {start, callTool, stop} shape as CuaDriverProcess.
// Copyright by Dork Industry.
//
// What these tests prove (and what they do not): they prove the runner's
// ordering (register before driver start), its cancel/late-report rules,
// and its fail-closed guards (unallowlisted dialog, out-of-scope path,
// out-of-bounds pixels, budget, driver close). They do NOT prove anything
// about real Premiere — tree shapes, menu labels, and drag behaviour on
// his machine remain pending his-machine validation.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCuaUi } from './cua-ui.js';
import { createCuaRunner } from './cua-runner.js';

const EXE = 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe';
const TARGET = { kind: 'window', pid: 4242, window_id: '0xBEEF' };
const FAKE_SHOT = 'iVBORw0KGgoAAA-fake-screenshot-bytes';

function makeEnv() {
  const broadcasts = [];
  const ui = createCuaUi({
    broadcast: (channel, payload) => broadcasts.push({ channel, payload }),
    getPremiereExePath: () => EXE,
  });
  return { ui, broadcasts };
}

// Fake driver: records calls, delegates behaviour to impl hooks.
// stop() is idempotent (like CuaDriverProcess.stop).
function trackingFake(impl = {}) {
  const calls = [];
  const fake = {
    calls,
    started: false,
    stopped: false,
    stopCount: 0,
    factoryCalls: 0,
    async start() {
      fake.started = true;
      if (impl.onStart) impl.onStart(fake);
      if (impl.startFails) throw new Error(impl.startFails);
    },
    async callTool(name, args) {
      calls.push({ name, args });
      if (impl.callTool) return impl.callTool(name, args, fake);
      return { effect: 'confirmed' };
    },
    async stop() {
      fake.stopCount += 1;
      if (!fake.stopped) {
        fake.stopped = true;
        if (impl.stop) await impl.stop(fake);
      }
    },
  };
  return fake;
}

function makeRunner(ui, fake, extra = {}) {
  let factoryCalls = 0;
  const runner = createCuaRunner({
    cuaUi: ui,
    premiereExePath: EXE,
    driverFactory: () => {
      factoryCalls += 1;
      return fake;
    },
    ...extra,
  });
  return { runner, getFactoryCalls: () => factoryCalls };
}

const EMPTY_STATE = { elements: [], screenshot: FAKE_SHOT, width: 800, height: 600 };

function dialogState(title, button) {
  return {
    elements: [
      {
        label: title,
        role: 'dialog',
        element_token: 'dlg',
        children: [{ label: button, role: 'button', element_token: 'btn' }],
      },
    ],
    screenshot: FAKE_SHOT,
    width: 800,
    height: 600,
  };
}

const toolNames = (fake) => fake.calls.map((c) => c.name);

describe('validation (before any driver start)', () => {
  it('rejects an unknown task type and never creates a driver', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake();
    const { runner, getFactoryCalls } = makeRunner(ui, fake);
    const res = await runner.run({ taskId: 'v1', taskType: 'do-anything', target: TARGET, params: {} });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /unknown task type/);
    assert.equal(getFactoryCalls(), 0);
    assert.equal(fake.started, false);
  });

  it('rejects a desktop target and a missing target (no pin) without a driver', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake();
    const { runner, getFactoryCalls } = makeRunner(ui, fake);
    const desktop = await runner.run({ taskId: 'v2', taskType: 'pick-file', target: { kind: 'desktop' }, params: {} });
    assert.equal(desktop.status, 'failed');
    const nopin = await runner.run({ taskId: 'v3', taskType: 'pick-file', params: {} });
    assert.equal(nopin.status, 'failed');
    assert.match(nopin.reason, /pin a Premiere window/);
    assert.equal(getFactoryCalls(), 0);
  });

  it('falls back to the bridge pinned target, and auto-generates a task id', async () => {
    const { ui } = makeEnv();
    assert.equal(ui.pinTarget(TARGET).ok, true);
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({ taskType: 'dismiss-known-dialog', params: { dialogTitle: 'File Import Failure', button: 'OK' } });
    assert.equal(res.status, 'done');
    assert.match(res.taskId, /^cua-/);
    const read = fake.calls.find((c) => c.name === 'get_window_state');
    assert.deepEqual(read.args.target, TARGET);
  });

  it('a duplicate running task id fails registration and starts no driver', async () => {
    const { ui } = makeEnv();
    assert.equal(ui.registerTask({ taskId: 'dup-1', taskType: 'pick-file' }).ok, true);
    const fake = trackingFake();
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({ taskId: 'dup-1', taskType: 'pick-file', target: TARGET, params: {} });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /already running/);
    // The driver instance may be created before registration, but its
    // process must never start when registration fails.
    assert.equal(fake.started, false);
    assert.equal(fake.stopped, false);
  });
});

describe('register-before-start and happy path', () => {
  it('registers with the bridge BEFORE the driver starts (Stop works from the first moment)', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      onStart() {
        const task = ui.getStatus().tasks.find((t) => t.taskId === 'reg-1');
        assert.ok(task, 'bridge task must exist when the driver starts');
        assert.equal(task.status, 'running');
      },
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'reg-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    });
    assert.equal(res.status, 'done');
    assert.equal(fake.stopped, true, 'driver must be stopped after the task');
    assert.equal(ui.getStatus().tasks[0].status, 'done');
  });

  it('clicks an allowlisted dialog and reports progress with no screenshot anywhere', async () => {
    const { ui, broadcasts } = makeEnv();
    let reads = 0;
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') {
          reads += 1;
          return reads === 1 ? dialogState('File Import Failure', 'OK') : EMPTY_STATE;
        }
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const progress = [];
    const res = await runner.run({
      taskId: 'ok-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
      onProgress: (e) => progress.push(e),
    });
    assert.equal(res.status, 'done');
    assert.ok(toolNames(fake).includes('click'), 'allowlisted dialog must be clicked');
    assert.ok(progress.some((e) => e.phase === 'act' && e.tool === 'click'));
    assert.ok(progress.some((e) => e.phase === 'start' && e.maxSteps === 10 && e.maxMs === 60000));
    assert.ok(progress.some((e) => e.phase === 'finish' && e.status === 'done'));
    assert.equal(JSON.stringify(progress).includes(FAKE_SHOT), false, 'progress must never carry a screenshot');
    assert.equal(JSON.stringify(ui.getStatus()).includes(FAKE_SHOT), false, 'status must never carry a screenshot');
    assert.equal(broadcasts.some((b) => b.channel === 'dropai:cuaNeedsUser'), false);
  });

  it('forwards a caller verify callback (false means the task fails)', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'vf-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
      verify: () => false,
    });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /verification failed/);
    assert.equal(ui.getStatus().tasks[0].status, 'failed');
  });
});

describe('fail-closed guards', () => {
  it('never clicks an unallowlisted dialog: needs-user is recorded, click never sent', async () => {
    const { ui, broadcasts } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return dialogState('Weird Dialog', 'OK');
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'nu-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'Weird Dialog', button: 'OK' },
    });
    assert.equal(res.status, 'needs-user');
    assert.equal(toolNames(fake).includes('click'), false, 'unallowlisted dialog click must NEVER be sent');
    assert.equal(ui.getStatus().tasks[0].status, 'needs-user');
    assert.equal(ui.getStatus().pendingNeedsUser.length, 1);
    assert.equal(ui.getStatus().pendingNeedsUser[0].kind, 'dialog');
    const event = broadcasts.find((b) => b.channel === 'dropai:cuaNeedsUser');
    assert.ok(event, 'needs-user must flow through the bridge channel');
    assert.match(event.payload.question, /Weird Dialog/);
    assert.match(event.payload.question, /NOT clicked/);
    assert.equal(JSON.stringify(ui.getStatus()).includes(FAKE_SHOT), false);
  });

  it('never types an out-of-scope path', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'scope-1',
      taskType: 'pick-file',
      target: TARGET,
      params: { filePath: 'C:\\Windows\\evil.txt', allowedDirs: ['C:\\Presets'] },
    });
    assert.equal(res.status, 'failed');
    assert.equal(toolNames(fake).includes('type_text'), false);
    assert.equal(ui.getStatus().tasks[0].status, 'failed');
  });

  it('refuses an out-of-bounds pixel drag', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') {
          return {
            elements: [{ label: 'Dissolve', bounds: { x: 10, y: 10, width: 20, height: 10 } }],
            width: 100,
            height: 100,
            screenshot: FAKE_SHOT,
          };
        }
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'oob-1',
      taskType: 'drag-transition',
      target: TARGET,
      params: { transitionLabel: 'Dissolve', destX: 500, destY: 500, handlesOk: true },
    });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /outside Premiere window/);
    assert.equal(toolNames(fake).includes('drag'), false, 'out-of-bounds drag must NEVER be sent');
  });

  it('budget expiry fails closed (no blind retry loop)', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') {
          return {
            elements: [{ role: 'edit', label: 'File name', element_token: 'f1', value: '' }],
            screenshot: FAKE_SHOT,
            width: 800,
            height: 600,
          };
        }
        return { effect: 'unverifiable' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const progress = [];
    const res = await runner.run({
      taskId: 'bud-1',
      taskType: 'pick-file',
      target: TARGET,
      params: { filePath: 'C:\\Presets\\a.txt', allowedDirs: ['C:\\Presets'] },
      maxSteps: 3,
      onProgress: (e) => progress.push(e),
    });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /budget exceeded/);
    assert.ok(progress.some((e) => e.maxSteps === 3));
    assert.equal(ui.getStatus().tasks[0].status, 'failed');
  });
});

describe('stop, driver close, and start failure', () => {
  it('stop cancels the run and a late runner completion never overwrites it', { timeout: 10000 }, async () => {
    const { ui } = makeEnv();
    let resolveRead;
    const readStarted = new Promise((r) => { resolveRead = r; });
    let rejectRead;
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') {
          resolveRead();
          return new Promise((_ok, rej) => { rejectRead = rej; });
        }
        return { effect: 'confirmed' };
      },
      stop() {
        if (rejectRead) rejectRead(new Error('MCP client closed (server exited)'));
      },
    });
    const { runner } = makeRunner(ui, fake);
    const runPromise = runner.run({
      taskId: 'stop-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    });
    await readStarted;
    const stopped = await runner.stop('stop-1');
    assert.equal(stopped.ok, true);
    const result = await runPromise;
    assert.equal(result.status, 'cancelled');
    assert.match(result.reason, /stopped by user/);
    assert.equal(ui.getStatus().tasks[0].status, 'cancelled');
    const late = ui.finishTask('stop-1', { status: 'done' });
    assert.equal(late.ok, false, 'late runner report must be ignored after a user stop');
    assert.equal(ui.getStatus().tasks[0].status, 'cancelled');
    assert.ok(fake.stopCount >= 1);
  });

  it('a second run while one is active fails fast (tasks serialize)', { timeout: 10000 }, async () => {
    const { ui } = makeEnv();
    let resolveRead;
    const readStarted = new Promise((r) => { resolveRead = r; });
    let rejectRead;
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') {
          resolveRead();
          return new Promise((_ok, rej) => { rejectRead = rej; });
        }
        return { effect: 'confirmed' };
      },
      stop() {
        if (rejectRead) rejectRead(new Error('MCP client closed (server exited)'));
      },
    });
    const { runner, getFactoryCalls } = makeRunner(ui, fake);
    const first = runner.run({
      taskId: 'sf-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    });
    await readStarted;
    assert.equal(getFactoryCalls(), 1);
    const second = await runner.run({
      taskId: 'sf-2',
      taskType: 'pick-file',
      target: TARGET,
      params: { filePath: 'C:\\Presets\\a.txt', allowedDirs: ['C:\\Presets'] },
    });
    assert.equal(second.status, 'failed');
    assert.match(second.reason, /already running/);
    assert.equal(getFactoryCalls(), 1, 'the blocked run must not create a driver');
    await runner.stop('sf-1');
    await first;
  });

  it('driver-closed without a user stop is cancelled, flagged unexpected, never retried', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') throw new Error('MCP client closed (server exited)');
        return { effect: 'confirmed' };
      },
    });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'dc-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.driverClosedUnexpectedly, true);
    assert.match(res.reason, /unexpected/);
    assert.equal(ui.getStatus().tasks[0].status, 'cancelled');
    assert.equal(fake.stopCount, 1, 'driver cleanup still runs');
  });

  it('a driver start failure finishes the task as failed and stops the driver', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake({ startFails: 'boom' });
    const { runner } = makeRunner(ui, fake);
    const res = await runner.run({
      taskId: 'sfail-1',
      taskType: 'dismiss-known-dialog',
      target: TARGET,
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /boom/);
    assert.equal(ui.getStatus().tasks[0].status, 'failed');
    assert.equal(fake.stopCount, 1);
  });

  it('runner.stop on an unknown task fails honestly', async () => {
    const { ui } = makeEnv();
    const fake = trackingFake();
    const { runner } = makeRunner(ui, fake);
    const res = await runner.stop('no-such-task');
    assert.equal(res.ok, false);
    assert.equal(fake.stopCount, 0);
  });
});

describe('AE host targeting (Track 1d)', () => {
  it('an AE-pinned run resolves the AE exe and registers with host aftereffects', async () => {
    const { ui } = makeEnv();
    ui.pinTarget({ kind: 'window', pid: 777, window_id: '0xAE', host: 'aftereffects' });
    let driverExe = null;
    let driverHost = null;
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const runner = createCuaRunner({
      cuaUi: ui,
      premiereExePath: EXE,
      getHostExePath: (host) => (host === 'aftereffects' ? 'C:\\AE\\AfterFX.exe' : EXE),
      driverFactory: (args) => { driverExe = args.premiereExePath; driverHost = args.host; return fake; },
    });
    const res = await runner.run({ taskType: 'dismiss-known-dialog', params: { dialogTitle: 'File Import Failure', button: 'OK' } });
    assert.equal(res.status, 'done');
    assert.equal(driverExe, 'C:\\AE\\AfterFX.exe');
    assert.equal(driverHost, 'aftereffects');
    assert.equal(ui.getStatus().tasks[0].host, 'aftereffects');
  });

  it('an explicit run host overrides the pinned host; an unknown host fails without a driver', async () => {
    const { ui } = makeEnv();
    ui.pinTarget({ kind: 'window', pid: 1, window_id: 'w', host: 'premiere' });
    let factoryCalls = 0;
    const fake = trackingFake({
      callTool(name) {
        if (name === 'get_window_state') return EMPTY_STATE;
        return { effect: 'confirmed' };
      },
    });
    const runner = createCuaRunner({
      cuaUi: ui,
      getHostExePath: (host) => (host === 'aftereffects' ? 'C:\\AE\\AfterFX.exe' : null),
      driverFactory: () => { factoryCalls += 1; return fake; },
    });
    const ae = await runner.run({ taskType: 'dismiss-known-dialog', host: 'aftereffects', params: { dialogTitle: 'x', button: 'OK' } });
    assert.equal(ae.status, 'done');
    const bad = await runner.run({ taskType: 'pick-file', host: 'photoshop', target: TARGET, params: {} });
    assert.equal(bad.status, 'failed');
    assert.match(bad.reason, /unknown CUA host/);
    assert.equal(factoryCalls, 1, 'unknown host must not create a driver');
  });

  it('a missing AE exe fails honestly (no Premiere exe fallback for AE runs)', async () => {
    const { ui } = makeEnv();
    ui.pinTarget({ kind: 'window', pid: 2, window_id: 'w2', host: 'aftereffects' });
    let factoryCalls = 0;
    const runner = createCuaRunner({
      cuaUi: ui,
      premiereExePath: EXE,
      getHostExePath: () => null,
      driverFactory: () => { factoryCalls += 1; return trackingFake(); },
    });
    const res = await runner.run({ taskType: 'pick-file', params: {} });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /After Effects executable not detected/);
    assert.equal(factoryCalls, 0);
  });
});
