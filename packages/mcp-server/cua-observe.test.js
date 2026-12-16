// Tests for general CUA MCP tools: cua_observe + run_steps via
// cua_run_task, plus the MCP bridge's general-task reporting rules.
// Plain node:test, fake MCP server + fake driver — no real driver, no
// real app, no screenshots on disk. The engine is the REAL launcher
// engine (pure Node imports); only the driver is faked.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCuaRunner } from '../launcher/lib/cua-runner.js';
import { CUA_TASKS } from '../launcher/lib/cua-harness.js';
import { CuaDriverProcess } from '../launcher/lib/cua-driver-process.js';
import {
  normalizeProbeWindows,
  parseDriverResult,
  resolveFocusedWindow,
} from '../launcher/lib/cua-executors.js';
import { sanitizeCuaRunRequest } from '../launcher/lib/cua-run-ipc.js';
import { createCuaContext, registerCuaTools } from './cua-tools.js';
import { createMcpCuaBridge } from './cua-bridge.js';

const FAKE_SHOT = 'iVBORw0KGgo-fake-screenshot';
const EXE = 'C:\\Apps\\Premiere Pro.exe';

function makeEngine() {
  return {
    createCuaRunner,
    CUA_TASKS,
    CuaDriverProcess,
    normalizeProbeWindows,
    parseDriverResult,
    resolveFocusedWindow,
    sanitizeCuaRunRequest,
    detectHost: (host) => ({ found: true, path: EXE, version: '2026', host }),
  };
}

function makeFakeDriver({ windows = [], state = null, calls = [] } = {}) {
  let closed = false;
  const driver = {
    calls,
    stopped: false,
    async start() {},
    async callTool(name, args) {
      calls.push({ name, args });
      if (closed) throw new Error('driver closed');
      if (name === 'list_windows') return { windows };
      if (name === 'get_window_state') {
        return { content: [{ type: 'text', text: JSON.stringify(state || { elements: [], screenshot: FAKE_SHOT, width: 800, height: 600 }) }] };
      }
      return { effect: 'confirmed' };
    },
    async stop() { closed = true; driver.stopped = true; },
  };
  return driver;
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

function imagesOf(result) {
  return result.content.filter((c) => c.type === 'image');
}

function makeCtx(overrides = {}) {
  const driverCalls = [];
  const ctx = createCuaContext({
    engine: makeEngine(),
    driverFactory: overrides.driverFactory || (() => makeFakeDriver({ calls: driverCalls })),
    runnerOpts: {
      getHostExePath: () => EXE,
      env: { PATH: '' },
    },
    versionProbe: async () => '9.9.9-test',
  });
  return { ctx, driverCalls };
}

function registerAll(ctx) {
  const server = makeServer();
  registerCuaTools(server, null, { context: ctx });
  return server;
}

describe('cua_observe', () => {
  it('observes an explicit target: tree in text, screenshot as image block, driver stopped', async () => {
    let driverRef = null;
    const state = {
      elements: [{ role: 'button', label: 'OK', element_token: 'tok-ok' }],
      screenshot: FAKE_SHOT,
      window_title: 'Settings',
      width: 800,
      height: 600,
    };
    const { ctx } = makeCtx({
      driverFactory: () => (driverRef = makeFakeDriver({ state })),
    });
    const server = registerAll(ctx);
    const result = await server.tools.get('cua_observe').handler({
      target: { kind: 'window', pid: 9, window_id: 'w9' },
    });
    const out = textOf(result);
    assert.equal(out.ok, true);
    assert.deepEqual(out.observation.target, { kind: 'window', pid: 9, window_id: 'w9' });
    assert.equal(out.observation.window.title, 'Settings');
    assert.equal(out.observation.elements.length, 1);
    assert.ok(!JSON.stringify(out).includes('iVBOR'), 'text payload must not carry screenshot bytes');
    const images = imagesOf(result);
    assert.equal(images.length, 1);
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(images[0].data, FAKE_SHOT);
    assert.equal(driverRef.stopped, true, 'observe driver must always be stopped');
  });

  it('observes the focused window when target is omitted and names it', async () => {
    const { ctx } = makeCtx({
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'Notepad', pid: 11, window_id: 'n1' },
          { title: 'Settings', pid: 22, window_id: 's1', focused: true },
        ],
      }),
    });
    const server = registerAll(ctx);
    const out = textOf(await server.tools.get('cua_observe').handler({}));
    assert.equal(out.ok, true);
    assert.equal(out.observation.window.title, 'Settings');
    assert.deepEqual(out.observation.target, { kind: 'window', pid: 22, window_id: 's1' });
  });

  it('fails WITH the window list when focus is absent or ambiguous', async () => {
    const none = makeCtx({
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'A', pid: 1, window_id: 'a' },
          { title: 'B', pid: 2, window_id: 'b' },
        ],
      }),
    });
    const server1 = registerAll(none.ctx);
    const failNone = textOf(await server1.tools.get('cua_observe').handler({}));
    assert.equal(failNone.ok, false);
    assert.match(failNone.reason, /no focused window/);
    assert.equal(failNone.windows.length, 2);

    const multi = makeCtx({
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'A', pid: 1, window_id: 'a', focused: true },
          { title: 'B', pid: 2, window_id: 'b', focused: true },
        ],
      }),
    });
    const server2 = registerAll(multi.ctx);
    const failMulti = textOf(await server2.tools.get('cua_observe').handler({}));
    assert.equal(failMulti.ok, false);
    assert.match(failMulti.reason, /multiple windows report focused/);
    assert.equal(failMulti.windows.length, 2);
  });

  it('rejects a malformed target', async () => {
    const { ctx } = makeCtx();
    const server = registerAll(ctx);
    const out = textOf(await server.tools.get('cua_observe').handler({
      target: { kind: 'window', pid: -3, window_id: 'x' },
    }));
    assert.match(out.error, /window target/);
  });
});

describe('cua_run_task run_steps', () => {
  it('executes steps in order and returns step effects + observations as image blocks', async () => {
    const calls = [];
    const { ctx } = makeCtx({
      driverFactory: () => makeFakeDriver({ calls }),
    });
    const server = registerAll(ctx);
    const result = await server.tools.get('cua_run_task').handler({
      taskType: 'run_steps',
      target: { kind: 'window', pid: 7, window_id: 'w7' },
      params: {
        steps: [
          { kind: 'click', x: 100, y: 200 },
          { kind: 'observe' },
        ],
      },
    });
    const out = textOf(result);
    assert.equal(out.ok, true);
    assert.equal(out.status, 'done');
    assert.deepEqual(out.stepResults.map((s) => s.kind), ['click', 'observe']);
    assert.equal(out.observations.length, 2, 'explicit observe + final observation');
    assert.ok(!JSON.stringify(out).includes('iVBOR'), 'text payload must not carry screenshot bytes');
    const images = imagesOf(result);
    assert.equal(images.length, 1, 'both observations share one screenshot, deduped to one image block');
    assert.equal(images[0].data, FAKE_SHOT);
    const actionNames = calls.filter((c) => c.name !== 'get_window_state').map((c) => c.name);
    assert.deepEqual(actionNames, ['click']);
  });

  it('resolves a null target to the focused window', async () => {
    const { ctx } = makeCtx({
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'Notepad', pid: 11, window_id: 'n1' },
          { title: 'Settings', pid: 22, window_id: 's1', focused: true },
        ],
      }),
    });
    const server = registerAll(ctx);
    const out = textOf(await server.tools.get('cua_run_task').handler({
      taskType: 'run_steps',
      params: { steps: [{ kind: 'observe' }] },
    }));
    assert.equal(out.ok, true);
    assert.equal(out.lastObservation.window.title, 'Settings');
  });

  it('fails WITH the window list when focus cannot be resolved', async () => {
    const { ctx } = makeCtx({
      driverFactory: () => makeFakeDriver({
        windows: [
          { title: 'A', pid: 1, window_id: 'a' },
          { title: 'B', pid: 2, window_id: 'b' },
        ],
      }),
    });
    const server = registerAll(ctx);
    const out = textOf(await server.tools.get('cua_run_task').handler({
      taskType: 'run_steps',
      params: { steps: [{ kind: 'observe' }] },
    }));
    assert.equal(out.ok, false);
    assert.match(out.reason, /no focused window/);
    assert.equal(out.windows.length, 2);
  });

  it('rejects host for run_steps and rejects malformed steps', async () => {
    const { ctx } = makeCtx();
    const server = registerAll(ctx);
    const run = server.tools.get('cua_run_task').handler;
    const withHost = textOf(await run({
      taskType: 'run_steps',
      host: 'premiere',
      params: { steps: [{ kind: 'observe' }] },
    }));
    assert.match(withHost.error, /host is not used by run_steps/);
    const badStep = textOf(await run({
      taskType: 'run_steps',
      params: { steps: [{ kind: 'teleport' }] },
    }));
    assert.match(badStep.error, /unknown step kind/);
    const badKey = textOf(await run({
      taskType: 'run_steps',
      params: { steps: [{ kind: 'click', x: 1, y: 2, dropTable: true }] },
    }));
    assert.match(badKey.error, /not allowed for kind/);
  });

  it('describes general capability plainly, without softening', async () => {
    const { ctx } = makeCtx();
    const server = registerAll(ctx);
    const desc = server.tools.get('cua_run_task').config.description;
    assert.match(desc, /anywhere on the desktop/);
    assert.match(desc, /responsible for what it does/);
    assert.match(desc, /system dialogs/);
    assert.match(desc, /50 steps \/ 300s/);
  });
});

describe('mcp bridge general-task reporting', () => {
  it('does not publish run_steps events to task-events; fixed tasks still publish', () => {
    const reported = [];
    const bridge = createMcpCuaBridge({ reporter: { report: (e) => reported.push(e) } });
    bridge.registerTask({ taskId: 'g1', taskType: 'run_steps', target: null, host: null, cancel: async () => {} });
    bridge.finishTask('g1', { status: 'done', reason: 'ok' });
    assert.equal(reported.length, 0, 'general tasks stay out of the host-scoped channel');
    bridge.registerTask({ taskId: 'f1', taskType: 'pick-file', target: null, host: 'premiere', cancel: async () => {} });
    bridge.finishTask('f1', { status: 'done', reason: 'ok' });
    assert.equal(reported.length, 2, 'register + finish for the fixed task');
    assert.ok(reported.every((e) => e.taskType === 'pick-file'));
  });

  it('keeps host null for general tasks in listings', () => {
    const bridge = createMcpCuaBridge();
    bridge.registerTask({ taskId: 'g2', taskType: 'run_steps', target: null, host: null, cancel: async () => {} });
    const listed = bridge.listTasks().find((t) => t.taskId === 'g2');
    assert.equal(listed.host, null);
  });
});
