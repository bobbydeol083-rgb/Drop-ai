// Tests for packages/mcp-server/cua-tools.js (+ cua-detect.js).
// Plain node:test, fake MCP server + fake driver — no real driver, no
// real app launched, no screenshots ever written to disk. The engine is
// the REAL launcher engine (pure Node imports); only the driver,
// filesystem, and spawn primitives are faked.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCuaRunner } from '../launcher/lib/cua-runner.js';
import { CUA_TASKS } from '../launcher/lib/cua-harness.js';
import { CuaDriverProcess } from '../launcher/lib/cua-driver-process.js';
import { normalizeProbeWindows, parseDriverResult } from '../launcher/lib/cua-executors.js';
import { sanitizeCuaRunRequest } from '../launcher/lib/cua-run-ipc.js';
import { createCuaContext, registerCuaTools } from './cua-tools.js';
import { createMcpCuaBridge } from './cua-bridge.js';
import { detectMcpCuaDriver } from './cua-detect.js';
import { writeCuaTaskEvent } from '@drop-ai/common/cua-task-events.js';

const EXE = 'C:\\Apps\\Premiere Pro.exe';
const DRIVER_PATH = 'C:\\Drivers\\cua-driver.exe';
const FAKE_SHOT = 'iVBORw0KGgo-fake-screenshot';

function makeEngine() {
  return {
    createCuaRunner,
    CUA_TASKS,
    CuaDriverProcess,
    normalizeProbeWindows,
    parseDriverResult,
    sanitizeCuaRunRequest,
    detectHost: (host) => ({ found: true, path: EXE, version: '2026', host }),
  };
}

function makeFakeDriver({ windows = [], state = null, calls = [] } = {}) {
  return {
    calls,
    async start() {},
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'list_windows') return { windows };
      if (name === 'get_window_state') {
        return { content: [{ type: 'text', text: JSON.stringify(state || { elements: [] }) }] };
      }
      return { effect: 'confirmed' };
    },
    async stop() {},
  };
}

function makeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, { config, handler });
    },
  };
}

function textOf(result) {
  const block = result.content.find((c) => c.type === 'text');
  return JSON.parse(block.text);
}

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-tools-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCtx(t, overrides = {}) {
  const dataDir = makeTmp(t);
  const driverCalls = [];
  const ctx = createCuaContext({
    engine: makeEngine(),
    dataDir,
    driverFactory: overrides.driverFactory || (() => makeFakeDriver({ calls: driverCalls })),
    runnerOpts: {
      getHostExePath: () => EXE,
      existsSync: (p) => p === EXE,
      env: { PATH: '' },
      ...(overrides.spawnFn ? { spawnFn: overrides.spawnFn } : {}),
      ...(overrides.isAliveFn ? { isAliveFn: overrides.isAliveFn } : {}),
    },
    detectOpts: {
      existsSync: (p) => p === DRIVER_PATH,
      env: { CUA_DRIVER_PATH: DRIVER_PATH, PATH: '' },
      entryDir: '/nonexistent-xyz',
      platform: 'win32',
    },
    versionProbe: async () => '9.9.9-test',
    ...overrides.contextExtra,
  });
  return { ctx, dataDir, driverCalls };
}

describe('cua tools registration', () => {
  it('registers exactly the five backend CUA tools (cua_observe added 2026-10-24)', async (t) => {
    const { ctx } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    assert.deepEqual(
      [...server.tools.keys()].sort(),
      ['cua_list_tasks', 'cua_observe', 'cua_run_task', 'cua_status', 'cua_stop_task'],
    );
    for (const name of server.tools.keys()) {
      assert.match(server.tools.get(name).config.description, /backend/i);
    }
  });

  it('cua_status reports driver, hosts, and running tasks without starting a driver', async (t) => {
    const { ctx } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    const out = textOf(await server.tools.get('cua_status').handler({}));
    assert.equal(out.engineAvailable, true);
    assert.deepEqual(out.driver, { found: true, path: DRIVER_PATH, source: 'env' });
    assert.equal(out.driverVersion, '9.9.9-test');
    assert.equal(out.hosts.premiere.found, true);
    assert.equal(out.hosts.premiere.version, '2026');
    assert.deepEqual(out.runningTasks, []);
    assert.equal(out.pinnedWindow, null);
  });
});

describe('cua_run_task', () => {
  it('runs open_app through the launch_app alias and reports the window', async (t) => {
    const windows = [{ title: 'Adobe Premiere Pro 2026', pid: 4242, window_id: 'w1' }];
    const { ctx } = makeCtx(t, {
      driverFactory: () => makeFakeDriver({ windows }),
      spawnFn: () => ({ pid: 4242 }),
      isAliveFn: () => true,
    });
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    const out = textOf(await server.tools.get('cua_run_task').handler({
      taskType: 'launch_app',
      params: { appPath: EXE },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.taskType, 'open_app');
    assert.equal(out.launched, true);
    assert.equal(out.windowVerified, true);
    assert.equal(out.pid, 4242);
  });

  it('runs dismiss-known-dialog with an explicit target and never clicks an unallowlisted dialog', async (t) => {
    const calls = [];
    const state = {
      elements: [{
        role: 'dialog', label: 'Random Dialog',
        children: [{ role: 'button', label: 'Close', element_token: 'tok-1' }],
      }],
      screenshot: FAKE_SHOT,
    };
    const { ctx } = makeCtx(t, {
      driverFactory: () => makeFakeDriver({ state, calls }),
    });
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    const result = await server.tools.get('cua_run_task').handler({
      taskType: 'dismiss-known-dialog',
      target: { kind: 'window', pid: 7, window_id: 'w7' },
      params: { dialogTitle: 'Random Dialog', button: 'Close' },
    });
    const out = textOf(result);
    assert.equal(out.status, 'needs-user');
    assert.equal(out.dialog.title, 'Random Dialog');
    assert.equal(calls.some((c) => c.name === 'click'), false);
    // The dialog screenshot reaches the CALLING LLM as an image block —
    // and only there (never in the text payload).
    const image = result.content.find((c) => c.type === 'image');
    assert.ok(image, 'needs-user result must carry the screenshot image block');
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.data, FAKE_SHOT);
    assert.ok(!JSON.stringify(out).includes('iVBOR'), 'text payload must not carry screenshot bytes');
  });

  it('runs dismiss-known-dialog to success when no dialog is present', async (t) => {
    const { ctx } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    const out = textOf(await server.tools.get('cua_run_task').handler({
      taskType: 'dismiss-known-dialog',
      target: { kind: 'window', pid: 7, window_id: 'w7' },
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.status, 'done');
  });

  it('rejects unknown task types and unknown params with error envelopes', async (t) => {
    const { ctx } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    const run = server.tools.get('cua_run_task').handler;
    const badType = textOf(await run({ taskType: 'do-anything', params: {} }));
    assert.match(badType.error, /unknown task type/);
    const badParam = textOf(await run({
      taskType: 'pick-file',
      target: { kind: 'window', pid: 7, window_id: 'w7' },
      params: { filePath: 'x', allowedDirs: ['d'], destX: 5 },
    }));
    assert.match(badParam.error, /not allowed for task/);
  });

  it('auto-resolves a single matching window; fails with the list when ambiguous', async (t) => {
    const single = makeCtx(t, {
      driverFactory: () => makeFakeDriver({
        windows: [{ title: 'Adobe Premiere Pro 2026', pid: 777, window_id: 'w777' }],
      }),
    });
    const server1 = makeServer();
    registerCuaTools(server1, null, { context: single.ctx });
    const ok = textOf(await server1.tools.get('cua_run_task').handler({
      taskType: 'dismiss-known-dialog',
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    }));
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 'done');

    const ambiguous = makeCtx(t, {
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'Adobe Premiere Pro 2026', pid: 1, window_id: 'a' },
          { title: 'Adobe Premiere Pro 2025', pid: 2, window_id: 'b' },
        ],
      }),
    });
    const server2 = makeServer();
    registerCuaTools(server2, null, { context: ambiguous.ctx });
    const fail = textOf(await server2.tools.get('cua_run_task').handler({
      taskType: 'dismiss-known-dialog',
      params: { dialogTitle: 'File Import Failure', button: 'OK' },
    }));
    assert.equal(fail.ok, false);
    assert.equal(fail.windows.length, 2);
  });
});

describe('cua_stop_task and cua_list_tasks', () => {
  it('stops a registered running task and reports unknown ids honestly', async (t) => {
    const { ctx } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    let cancelled = false;
    ctx.bridge.registerTask({
      taskId: 't-stop', taskType: 'dismiss-known-dialog', target: null,
      cancel: async () => { cancelled = true; },
    });
    const out = textOf(await server.tools.get('cua_stop_task').handler({ taskId: 't-stop' }));
    assert.equal(out.ok, true);
    assert.equal(cancelled, true);
    const unknown = textOf(await server.tools.get('cua_stop_task').handler({ taskId: 'nope' }));
    assert.match(unknown.error, /unknown task/);
  });

  it('lists bridge tasks plus task-events channel tasks (bridge wins)', async (t) => {
    const { ctx, dataDir } = makeCtx(t);
    const server = makeServer();
    registerCuaTools(server, null, { context: ctx });
    ctx.bridge.registerTask({ taskId: 't-bridge', taskType: 'pick-file', target: null });
    writeCuaTaskEvent(`${dataDir}/cua-task-events`, {
      taskId: 't-foreign', taskType: 'drag-transition', status: 'running', step: 2, detail: 'drag',
      target: null, host: 'premiere', source: 'mcp',
    });
    const out = textOf(await server.tools.get('cua_list_tasks').handler({}));
    const ids = out.tasks.map((x) => x.taskId).sort();
    assert.ok(ids.includes('t-bridge'));
    assert.ok(ids.includes('t-foreign'));
    assert.ok(!JSON.stringify(out.tasks).includes('screenshot'), 'listings are light status only');
  });
});

describe('engine-unavailable degradation', () => {
  it('registers tools that fail honestly instead of crashing boot', async (t) => {
    const bridge = createMcpCuaBridge();
    const context = {
      engine: null, engineError: 'test engine missing', bridge, runner: null,
      driverFactory: null, getHostExePath: null, dataDir: null, detectOpts: {}, versionProbe: null,
    };
    const server = makeServer();
    registerCuaTools(server, null, { context });
    const status = textOf(await server.tools.get('cua_status').handler({}));
    assert.match(status.error, /engine unavailable/);
    const run = textOf(await server.tools.get('cua_run_task').handler({ taskType: 'open_app', params: {} }));
    assert.match(run.error, /engine unavailable/);
  });
});

describe('detectMcpCuaDriver', () => {
  const exists = (present) => (p) => present.has(p);
  it('orders bundled → env → PATH → localappdata', () => {
    // path.join normalizes '..' away: the packages-layout bundled candidate
    // for entryDir '/fake-entry' is '/launcher/resources/cua-driver/cua-driver'.
    const bundled = '/launcher/resources/cua-driver/cua-driver';
    const envPath = '/custom/driver';
    const pathHit = '/bin/cua-driver';
    const localHit = 'C:\\Users\\dorkt\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe';
    const base = { entryDir: '/fake-entry', resourcesPath: null };
    assert.deepEqual(
      detectMcpCuaDriver({ ...base, platform: 'linux', existsSync: exists(new Set([bundled, envPath, pathHit])), env: { CUA_DRIVER_PATH: envPath, PATH: '/bin' } }),
      { found: true, path: bundled, source: 'bundled' },
    );
    assert.deepEqual(
      detectMcpCuaDriver({ ...base, platform: 'linux', existsSync: exists(new Set([envPath, pathHit])), env: { CUA_DRIVER_PATH: envPath, PATH: '/bin' } }),
      { found: true, path: envPath, source: 'env' },
    );
    assert.deepEqual(
      detectMcpCuaDriver({ ...base, platform: 'linux', existsSync: exists(new Set([pathHit])), env: { PATH: '/bin' } }),
      { found: true, path: pathHit, source: 'path' },
    );
    assert.deepEqual(
      detectMcpCuaDriver({ ...base, platform: 'win32', existsSync: exists(new Set([localHit])), env: { LOCALAPPDATA: 'C:\\Users\\dorkt\\AppData\\Local', PATH: '' } }),
      { found: true, path: localHit, source: 'localappdata' },
    );
    assert.deepEqual(
      detectMcpCuaDriver({ ...base, platform: 'win32', existsSync: exists(new Set()), env: { PATH: '' } }),
      { found: false, path: null, source: 'none' },
    );
  });
});
