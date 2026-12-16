// Tests for packages/launcher/lib/cua-run-ipc.js — plain node:test, no
// Electron, no real driver. The runner is a fake recording its run args.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeCuaRunRequest,
  registerCuaRunIpc,
  CUA_RUN_TASK_CHANNEL,
} from './cua-run-ipc.js';

function fakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
      handlers.set(channel, fn);
    },
  };
}

function fakeRunner(impl = {}) {
  const runs = [];
  return {
    runs,
    async run(args) {
      runs.push(args);
      if (impl.result) return impl.result;
      return { ok: true, taskId: 'cua-test-1', taskType: args.taskType, status: 'done', reason: 'task completed', steps: 1 };
    },
  };
}

describe('sanitizeCuaRunRequest', () => {
  it('accepts each fixed task type with its own params only', () => {
    const ok = sanitizeCuaRunRequest({
      taskType: 'dismiss-known-dialog',
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
      target: { kind: 'window', pid: 7, window_id: '0x1' },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.taskType, 'dismiss-known-dialog');
    assert.deepEqual(ok.target, { kind: 'window', pid: 7, window_id: '0x1' });
    const drag = sanitizeCuaRunRequest({
      taskType: 'drag-transition',
      params: { destX: 100, destY: 200, transitionLabel: 'Cross Dissolve', handlesOk: true },
      target: null,
    });
    assert.equal(drag.ok, true);
    assert.equal(drag.target, null);
    const mogrt = sanitizeCuaRunRequest({
      taskType: 'install-mogrt',
      params: { mogrtPath: 'C:\\Presets\\a.mogrt', allowedDirs: ['C:\\Presets'] },
    });
    assert.equal(mogrt.ok, true);
    const pick = sanitizeCuaRunRequest({
      taskType: 'pick-file',
      params: { filePath: 'C:\\Media\\a.mp4', allowedDirs: ['C:\\Media'], confirmKey: 'Enter' },
    });
    assert.equal(pick.ok, true);
  });

  it('accepts open_app params and maps the launch_app alias', () => {
    const byPath = sanitizeCuaRunRequest({
      taskType: 'open_app',
      params: { appPath: 'C:\\Apps\\Premiere Pro.exe' },
    });
    assert.equal(byPath.ok, true);
    assert.equal(byPath.taskType, 'open_app');
    const byName = sanitizeCuaRunRequest({
      taskType: 'open_app',
      params: { appName: 'Premiere Pro' },
    });
    assert.equal(byName.ok, true);
    const alias = sanitizeCuaRunRequest({ taskType: 'launch_app', params: {} });
    assert.equal(alias.ok, true);
    assert.equal(alias.taskType, 'open_app');
    // appPath belongs to open_app, not pick-file.
    assert.equal(sanitizeCuaRunRequest({
      taskType: 'pick-file',
      params: { filePath: 'x', allowedDirs: ['d'], appPath: 'C:\\Apps\\a.exe' },
    }).ok, false);
  });

  it('rejects free-form task types, taskId spoofing, and unknown fields', () => {
    assert.equal(sanitizeCuaRunRequest({ taskType: 'do-anything', params: {} }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', taskId: 't1', params: {} }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: {}, extra: 1 }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: { filePath: 'x' }, target: { kind: 'desktop' } }).ok, false);
    assert.equal(sanitizeCuaRunRequest(null).ok, false);
  });

  it('rejects cross-task params and bad values instead of ignoring them', () => {
    // destX belongs to drag-transition, not pick-file.
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: { filePath: 'x', allowedDirs: ['d'], destX: 5 } }).ok, false);
    // Empty path, non-finite pixel, empty allowedDirs, oversized dirs list.
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: { filePath: '', allowedDirs: ['d'] } }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'drag-transition', params: { destX: NaN, destY: 1 } }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: { filePath: 'x', allowedDirs: [] } }).ok, false);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: { filePath: 'x', allowedDirs: Array(9).fill('d') } }).ok, false);
    // Params must be an object, not a string smuggling values.
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: 'x' }).ok, false);
  });
});

describe('registerCuaRunIpc', () => {
  it('registers exactly one channel, forwards sanitized runs, and never throws into the renderer', async () => {
    const ipc = fakeIpcMain();
    const runner = fakeRunner();
    registerCuaRunIpc(runner, ipc);
    registerCuaRunIpc(runner, ipc); // idempotent: no duplicate-handler throw
    assert.equal(ipc.handlers.size, 1);
    assert.equal(ipc.handlers.has(CUA_RUN_TASK_CHANNEL), true);
    const handler = ipc.handlers.get(CUA_RUN_TASK_CHANNEL);
    const res = await handler(null, {
      taskType: 'pick-file',
      params: { filePath: 'C:\\Media\\a.mp4', allowedDirs: ['C:\\Media'] },
      target: null,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'done');
    assert.equal(runner.runs.length, 1);
    assert.deepEqual(runner.runs[0], {
      taskType: 'pick-file',
      params: { filePath: 'C:\\Media\\a.mp4', allowedDirs: ['C:\\Media'] },
      target: null,
    });
    // Rejected requests never reach the runner, and return {ok:false} instead of throwing.
    const bad = await handler(null, { taskType: 'do-anything', params: {} });
    assert.equal(bad.ok, false);
    assert.equal(runner.runs.length, 1);
    // Runner failure also surfaces as {ok:false}, never a throw.
    const failing = fakeRunner({ result: null });
    const ipc2 = fakeIpcMain();
    failing.run = async () => { throw new Error('driver exploded'); };
    registerCuaRunIpc(failing, ipc2);
    const failed = await ipc2.handlers.get(CUA_RUN_TASK_CHANNEL)(null, { taskType: 'pick-file', params: {} });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /driver exploded/);
  });

  it('requires a runner and ipcMain', () => {
    assert.throws(() => registerCuaRunIpc(null, fakeIpcMain()), /requires a CUA runner/);
    assert.throws(() => registerCuaRunIpc(fakeRunner(), null), /requires ipcMain/);
  });
});

describe('registerCuaDriverIpc (Track 1c detection)', () => {
  it('reports env-override and not-found detection through the channel', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { registerCuaDriverIpc, CUA_DRIVER_STATUS_CHANNEL } = await import('./cua-run-ipc.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-driver-'));
    const fakeBin = path.join(dir, 'cua-driver');
    fs.writeFileSync(fakeBin, 'fake', 'utf8');
    const prevEnv = process.env.CUA_DRIVER_PATH;
    const prevPath = process.env.PATH;
    try {
      process.env.CUA_DRIVER_PATH = fakeBin;
      const ipc = fakeIpcMain();
      registerCuaDriverIpc(ipc);
      registerCuaDriverIpc(ipc); // idempotent
      assert.equal(ipc.handlers.size, 1);
      const found = await ipc.handlers.get(CUA_DRIVER_STATUS_CHANNEL)(null);
      assert.equal(found.ok, true);
      assert.equal(found.found, true);
      assert.equal(found.source, 'env');
      assert.equal(found.path, fakeBin);
      // With no env override and an empty PATH, detection honestly says none.
      delete process.env.CUA_DRIVER_PATH;
      process.env.PATH = dir; // contains only 'cua-driver'?? no: file is named cua-driver, so it WOULD be found via PATH
      const viaPath = await ipc.handlers.get(CUA_DRIVER_STATUS_CHANNEL)(null);
      assert.equal(viaPath.source, 'path');
      process.env.PATH = '';
      const none = await ipc.handlers.get(CUA_DRIVER_STATUS_CHANNEL)(null);
      assert.equal(none.found, false);
      assert.equal(none.source, 'none');
      assert.equal(none.path, null);
    } finally {
      if (prevEnv === undefined) delete process.env.CUA_DRIVER_PATH;
      else process.env.CUA_DRIVER_PATH = prevEnv;
      process.env.PATH = prevPath;
    }
  });
});

describe('IPC + real runner + real UI bridge (composition)', () => {
  it('a renderer runTask reaches the real runner and lands in the UI registry', async () => {
    const { createCuaUi } = await import('./cua-ui.js');
    const { createCuaRunner } = await import('./cua-runner.js');
    const ui = createCuaUi({
      broadcast: () => {},
      getPremiereExePath: () => 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe',
    });
    ui.pinTarget({ kind: 'window', pid: 4242, window_id: '0xBEEF' });
    let reads = 0;
    const fake = {
      async start() {},
      async callTool(name) {
        if (name === 'get_window_state') {
          reads += 1;
          // First read: the dialog is present. Later reads: it is gone
          // (the click dismissed it), so verification can succeed.
          if (reads === 1) {
            return {
              elements: [
                { role: 'dialog', label: 'File Import Failure', element_token: 'd1', children: [
                  { role: 'button', label: 'OK', element_token: 'b1' },
                ] },
              ],
              screenshot: 'iVBOR-fake', width: 800, height: 600,
            };
          }
          return { elements: [], screenshot: 'iVBOR-fake', width: 800, height: 600 };
        }
        return { effect: 'confirmed' };
      },
      async stop() {},
    };
    const runner = createCuaRunner({
      cuaUi: ui,
      premiereExePath: 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe',
      driverFactory: () => fake,
    });
    const ipc = fakeIpcMain();
    registerCuaRunIpc(runner, ipc);
    const res = await ipc.handlers.get(CUA_RUN_TASK_CHANNEL)(null, {
      taskType: 'dismiss-known-dialog',
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
      target: null,
    });
    assert.equal(res.status, 'done');
    const task = ui.getStatus().tasks.find((t) => t.taskId === res.taskId);
    assert.ok(task, 'task visible in UI registry');
    assert.equal(task.status, 'done');
    assert.equal(task.taskType, 'dismiss-known-dialog');
    // No screenshot bytes anywhere in the IPC result or the light status.
    assert.equal(JSON.stringify(res).includes('iVBOR'), false);
    assert.equal(JSON.stringify(ui.getStatus()).includes('iVBOR'), false);
  });
});

describe('sanitizeCuaRunRequest host (Track 1d)', () => {
  it('passes a valid host through and rejects unknown hosts', () => {
    const ok = sanitizeCuaRunRequest({ taskType: 'pick-file', params: {}, host: 'aftereffects' });
    assert.equal(ok.ok, true);
    assert.equal(ok.host, 'aftereffects');
    const omitted = sanitizeCuaRunRequest({ taskType: 'pick-file', params: {} });
    assert.equal(omitted.ok, true);
    assert.equal(omitted.host, undefined);
    assert.equal(sanitizeCuaRunRequest({ taskType: 'pick-file', params: {}, host: 'photoshop' }).ok, false);
  });
});
