// Tests for general CUA (boss decision 2026-10-24: open CUA up — any
// task on the whole PC): run_steps execution, focused-window
// resolution, budgets, and runner integration. Plain node:test, fake
// driver only — no real driver, no real app, no screenshots on disk.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CUA_TASKS,
  isTaskTool,
} from './cua-harness.js';
import {
  validateGeneralSteps,
  resolveFocusedWindow,
  runGeneralSteps,
} from './cua-executors.js';
import { createCuaRunner } from './cua-runner.js';

const FAKE_SHOT = 'iVBORw0KGgo-fake-screenshot';

function baseState(overrides = {}) {
  return {
    elements: [],
    screenshot: FAKE_SHOT,
    width: 800,
    height: 600,
    ...overrides,
  };
}

function makeFakeDriver({ state = null, calls = [], behavior = {} } = {}) {
  let closed = false;
  return {
    calls,
    started: false,
    async start() { this.started = true; },
    async callTool(name, args) {
      calls.push({ name, args });
      if (closed) throw new Error('driver closed');
      if (behavior[name]) return behavior[name]({ name, args, calls });
      if (name === 'get_window_state') {
        return { content: [{ type: 'text', text: JSON.stringify(state || baseState()) }] };
      }
      return { effect: 'confirmed' };
    },
    async stop() { closed = true; },
  };
}

function makeFakeBridge() {
  const tasks = new Map();
  return {
    tasks,
    registerTask({ taskId, taskType, target, host, cancel }) {
      tasks.set(taskId, { taskId, taskType, target, host, status: 'running', cancel, stopped: false });
      return { ok: true };
    },
    updateTask() { return true; },
    finishTask(taskId, { status, reason }) {
      const t = tasks.get(taskId);
      if (t) { t.status = status; t.reason = reason; }
      return { ok: true };
    },
    async stopTask(taskId) {
      const t = tasks.get(taskId);
      if (!t) return { ok: false, error: 'unknown task' };
      if (t.cancel) await t.cancel();
      t.stopped = true;
      t.status = 'cancelled';
      return { ok: true };
    },
    getPinnedTarget: () => null,
    getPinnedHost: () => null,
    recordNeedsUser: () => ({ ok: true }),
  };
}

const TARGET = { kind: 'window', pid: 7, window_id: 'w7' };

describe('run_steps task definition', () => {
  it('is a CUA_TASKS entry with general tools and a 50 step / 300s budget', () => {
    const task = CUA_TASKS['run_steps'];
    assert.ok(task);
    assert.equal(task.maxSteps, 50);
    assert.equal(task.maxMs, 300000);
    for (const tool of ['click', 'drag', 'type_text', 'press_key', 'hotkey', 'invoke_menu', 'get_window_state', 'list_windows']) {
      assert.equal(isTaskTool('run_steps', tool), true, `${tool} must be allowed for run_steps`);
    }
    // The general task has no dialog allowlist gate by design.
    assert.deepEqual(task.dialogAllowlist, []);
  });

  it('fixed tasks keep their own budgets and gates', () => {
    assert.equal(CUA_TASKS['dismiss-known-dialog'].maxSteps, 10);
    assert.deepEqual(CUA_TASKS['dismiss-known-dialog'].dialogAllowlist, [['File Import Failure', 'OK']]);
    assert.equal(isTaskTool('dismiss-known-dialog', 'drag'), false);
  });
});

describe('validateGeneralSteps', () => {
  it('accepts every step kind with valid fields', () => {
    const checked = validateGeneralSteps([
      { kind: 'click', element_token: 'tok-1' },
      { kind: 'click', x: 10, y: 20 },
      { kind: 'drag', from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
      { kind: 'drag', element_token: 'tok-2', to_x: 3, to_y: 4 },
      { kind: 'type', text: 'hello' },
      { kind: 'type', element_token: 'tok-3', text: 'hi' },
      { kind: 'key', key: 'Enter' },
      { kind: 'key', keys: ['Control', 'c'] },
      { kind: 'menu', menu_path: ['File', 'Save'] },
      { kind: 'wait', ms: 500 },
      { kind: 'observe' },
    ]);
    assert.equal(checked.ok, true);
    assert.equal(checked.steps.length, 11);
    assert.deepEqual(checked.steps.map((s) => s.kind), ['click', 'click', 'drag', 'drag', 'type', 'type', 'key', 'key', 'menu', 'wait', 'observe']);
  });

  it('rejects unknown kinds, unknown keys, and malformed steps', () => {
    assert.match(validateGeneralSteps([{ kind: 'teleport' }]).error, /unknown step kind/);
    assert.match(validateGeneralSteps([{ kind: 'click', element_token: 't', bogus: 1 }]).error, /not allowed for kind/);
    assert.match(validateGeneralSteps([{ kind: 'click' }]).error, /click requires/);
    assert.match(validateGeneralSteps([{ kind: 'drag', to_x: 1 }]).error, /drag requires/);
    assert.match(validateGeneralSteps([{ kind: 'type', text: '' }]).error, /type requires/);
    assert.match(validateGeneralSteps([{ kind: 'key', key: 'a', keys: ['b'] }]).error, /exactly one of/);
    assert.match(validateGeneralSteps([{ kind: 'key' }]).error, /exactly one of/);
    assert.match(validateGeneralSteps([{ kind: 'menu', menu_path: [] }]).error, /menu requires/);
    assert.match(validateGeneralSteps([{ kind: 'wait', ms: 0 }]).error, /wait requires/);
    assert.match(validateGeneralSteps([{ kind: 'wait', ms: 60001 }]).error, /wait requires/);
    assert.match(validateGeneralSteps([]).error, /non-empty steps array/);
    assert.match(validateGeneralSteps('nope').error, /non-empty steps array/);
    const many = Array.from({ length: 201 }, () => ({ kind: 'observe' }));
    assert.match(validateGeneralSteps(many).error, /exceeds 200/);
  });
});

describe('resolveFocusedWindow', () => {
  const windows = (list) => ({ windows: list });
  it('resolves exactly one focused window and names it', () => {
    const out = resolveFocusedWindow(windows([
      { title: 'Notepad', pid: 11, window_id: 'n1' },
      { title: 'Settings', pid: 22, window_id: 's1', focused: true },
    ]));
    assert.equal(out.ok, true);
    assert.deepEqual(out.target, { kind: 'window', pid: 22, window_id: 's1' });
    assert.equal(out.window.title, 'Settings');
  });

  it('accepts foreground/active flag spellings', () => {
    for (const flag of ['is_focused', 'foreground', 'is_foreground', 'active', 'has_focus']) {
      const out = resolveFocusedWindow(windows([{ title: 'App', pid: 5, window_id: 'a', [flag]: true }]));
      assert.equal(out.ok, true, flag);
    }
  });

  it('fails WITH the window list when focus is absent or ambiguous', () => {
    const none = resolveFocusedWindow(windows([
      { title: 'A', pid: 1, window_id: 'a' },
      { title: 'B', pid: 2, window_id: 'b' },
    ]));
    assert.equal(none.ok, false);
    assert.match(none.error, /no focused window/);
    assert.equal(none.windows.length, 2);

    const multi = resolveFocusedWindow(windows([
      { title: 'A', pid: 1, window_id: 'a', focused: true },
      { title: 'B', pid: 2, window_id: 'b', focused: true },
    ]));
    assert.equal(multi.ok, false);
    assert.match(multi.error, /multiple windows report focused/);
    assert.equal(multi.windows.length, 2);

    const noList = resolveFocusedWindow({ nope: true });
    assert.equal(noList.ok, false);
    assert.deepEqual(noList.windows, []);
  });

  it('skips entries with neither pid nor window_id', () => {
    const out = resolveFocusedWindow(windows([
      { title: 'Ghost' },
      { title: 'Real', pid: 9, window_id: 'r', focused: true },
    ]));
    assert.equal(out.ok, true);
    assert.equal(out.target.pid, 9);
  });
});

describe('runGeneralSteps execution', () => {
  it('executes steps in order with observe-first and a fresh read after each step', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [
        { kind: 'click', x: 100, y: 200 },
        { kind: 'type', text: 'hello' },
        { kind: 'key', key: 'Enter' },
        { kind: 'menu', menu_path: ['File', 'Save'] },
        { kind: 'wait', ms: 1 },
        { kind: 'observe' },
      ],
    });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.steps, 6);
    const names = calls.map((c) => c.name);
    assert.equal(names[0], 'get_window_state');
    assert.deepEqual(
      names.filter((n) => n !== 'get_window_state'),
      ['click', 'type_text', 'press_key', 'invoke_menu'],
    );
    // One read after every step (5 actions + wait + observe = 6 more reads + initial).
    assert.equal(names.filter((n) => n === 'get_window_state').length, 7);
    assert.deepEqual(out.stepResults.map((s) => s.kind), ['click', 'type', 'key', 'menu', 'wait', 'observe']);
    // Observations: one explicit observe step + the final observation.
    assert.equal(out.observations.length, 2);
    assert.equal(out.lastObservation.screenshot, FAKE_SHOT);
    // Step results carry no screenshot bytes and no typed text content.
    assert.ok(!JSON.stringify(out.stepResults).includes('iVBOR'));
    assert.ok(!JSON.stringify(out.stepResults).includes('hello'));
  });

  it('prefers element_token for clicks and resolves drag sources from the tree', async () => {
    const calls = [];
    const state = baseState({
      elements: [{ role: 'button', label: 'Save', element_token: 'tok-save', bounds: { x: 10, y: 20, width: 100, height: 40 } }],
    });
    const driver = makeFakeDriver({ calls, state });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [
        { kind: 'click', element_token: 'tok-save' },
        { kind: 'drag', element_token: 'tok-save', to_x: 400, to_y: 300 },
      ],
    });
    assert.equal(out.status, 'succeeded');
    const click = calls.find((c) => c.name === 'click');
    assert.equal(click.args.element_token, 'tok-save');
    const drag = calls.find((c) => c.name === 'drag');
    assert.deepEqual(
      { from_x: drag.args.from_x, from_y: drag.args.from_y, to_x: drag.args.to_x, to_y: drag.args.to_y },
      { from_x: 60, from_y: 40, to_x: 400, to_y: 300 },
    );
  });

  it('climbs element → pixel on driver recommendation', async () => {
    const calls = [];
    let clickCount = 0;
    const driver = makeFakeDriver({
      calls,
      state: baseState({
        elements: [{ role: 'button', label: 'OK', element_token: 'tok-ok', bounds: { x: 0, y: 0, width: 20, height: 20 } }],
      }),
      behavior: {
        click: () => {
          clickCount += 1;
          if (clickCount === 1) return { effect: 'unverifiable', escalation: { recommended: 'px' } };
          return { effect: 'confirmed' };
        },
      },
    });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [{ kind: 'click', element_token: 'tok-ok' }],
    });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.stepResults[0].rung, 'pixel');
    const second = calls.filter((c) => c.name === 'click')[1];
    assert.deepEqual({ x: second.args.x, y: second.args.y }, { x: 10, y: 10 });
  });

  it('refuses out-of-bounds pixels without calling the driver action', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [{ kind: 'click', x: 900, y: 10 }],
    });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /outside observed window/);
    assert.equal(calls.some((c) => c.name === 'click'), false);
  });

  it('fails fast on driver refusal and skips later steps', async () => {
    const calls = [];
    const driver = makeFakeDriver({
      calls,
      state: baseState(),
      behavior: {
        click: () => ({ effect: 'refused', code: 'permission_denied' }),
      },
    });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [
        { kind: 'click', x: 10, y: 10 },
        { kind: 'type', text: 'never typed' },
      ],
    });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /permission_denied/);
    assert.equal(calls.some((c) => c.name === 'type_text'), false);
  });

  it('fails fast when steps exceed the budget, before any driver action', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      maxSteps: 2,
      steps: [{ kind: 'observe' }, { kind: 'observe' }, { kind: 'observe' }],
    });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /exceed step budget/);
    assert.equal(calls.length, 0);
  });

  it('fails when a wait exceeds the remaining time budget', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      maxMs: 100,
      steps: [{ kind: 'wait', ms: 60000 }],
    });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /exceeds remaining time budget/);
  });

  it('reports driver close as cancelled, not failed', async () => {
    const calls = [];
    let readCount = 0;
    const driver = makeFakeDriver({
      calls,
      state: baseState(),
      behavior: {
        get_window_state: () => {
          readCount += 1;
          if (readCount > 1) throw new Error('driver closed');
          return { content: [{ type: 'text', text: JSON.stringify(baseState()) }] };
        },
      },
    });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [{ kind: 'click', x: 10, y: 10 }],
    });
    assert.equal(out.status, 'cancelled');
  });

  it('fails honestly on invalid steps without touching the driver', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const out = await runGeneralSteps({
      driver,
      target: TARGET,
      steps: [{ kind: 'click' }],
    });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /click requires/);
    assert.equal(calls.length, 0);
  });
});

describe('run_steps through the runner', () => {
  it('resolves a null target to the focused window and names it', async () => {
    const calls = [];
    const driver = makeFakeDriver({
      calls,
      state: baseState(),
      behavior: {
        list_windows: () => ({
          windows: [
            { title: 'Notepad', pid: 11, window_id: 'n1' },
            { title: 'Settings', pid: 22, window_id: 's1', focused: true },
          ],
        }),
      },
    });
    const bridge = makeFakeBridge();
    const runner = createCuaRunner({ cuaUi: bridge, driverFactory: () => driver });
    const out = await runner.run({
      taskType: 'run_steps',
      target: null,
      params: { steps: [{ kind: 'observe' }] },
    });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'done');
    assert.equal(out.lastObservation.window.title, 'Settings');
    assert.deepEqual(out.lastObservation.target, { kind: 'window', pid: 22, window_id: 's1' });
  });

  it('fails WITH the window list when focus is ambiguous or absent', async () => {
    const mk = (windows) => {
      const driver = makeFakeDriver({
        state: baseState(),
        behavior: { list_windows: () => ({ windows }) },
      });
      return createCuaRunner({ cuaUi: makeFakeBridge(), driverFactory: () => driver });
    };
    const none = await mk([
      { title: 'A', pid: 1, window_id: 'a' },
      { title: 'B', pid: 2, window_id: 'b' },
    ]).run({ taskType: 'run_steps', target: null, params: { steps: [{ kind: 'observe' }] } });
    assert.equal(none.ok, false);
    assert.match(none.reason, /no focused window/);
    assert.equal(none.windows.length, 2);

    const multi = await mk([
      { title: 'A', pid: 1, window_id: 'a', focused: true },
      { title: 'B', pid: 2, window_id: 'b', focused: true },
    ]).run({ taskType: 'run_steps', target: null, params: { steps: [{ kind: 'observe' }] } });
    assert.equal(multi.ok, false);
    assert.match(multi.reason, /multiple windows report focused/);
    assert.equal(multi.windows.length, 2);
  });

  it('uses an explicit target without probing', async () => {
    const calls = [];
    const driver = makeFakeDriver({ calls, state: baseState() });
    const runner = createCuaRunner({ cuaUi: makeFakeBridge(), driverFactory: () => driver });
    const out = await runner.run({
      taskType: 'run_steps',
      target: TARGET,
      params: { steps: [{ kind: 'observe' }] },
    });
    assert.equal(out.ok, true);
    assert.equal(calls.some((c) => c.name === 'list_windows'), false);
  });

  it('keeps single-flight: a second concurrent run fails fast', async () => {
    const driver = makeFakeDriver({ state: baseState() });
    const runner = createCuaRunner({ cuaUi: makeFakeBridge(), driverFactory: () => driver });
    const first = runner.run({
      taskType: 'run_steps',
      target: TARGET,
      params: { steps: [{ kind: 'wait', ms: 200 }] },
    });
    const second = await runner.run({
      taskType: 'run_steps',
      target: TARGET,
      params: { steps: [{ kind: 'observe' }] },
    });
    assert.equal(second.ok, false);
    assert.match(second.reason, /already running/);
    const done = await first;
    assert.equal(done.ok, true);
  });

  it('user stop wins over a late runner report', async () => {
    const driver = makeFakeDriver({ state: baseState() });
    const bridge = makeFakeBridge();
    const runner = createCuaRunner({ cuaUi: bridge, driverFactory: () => driver });
    const pending = runner.run({
      taskId: 't-stop-general',
      taskType: 'run_steps',
      target: TARGET,
      params: { steps: [{ kind: 'wait', ms: 1500 }] },
    });
    const stopped = await runner.stop('t-stop-general');
    assert.equal(stopped.ok, true);
    const out = await pending;
    assert.equal(out.status, 'cancelled');
  });

  it('does not require a host exe for run_steps', async () => {
    const driver = makeFakeDriver({ state: baseState() });
    const runner = createCuaRunner({ cuaUi: makeFakeBridge(), driverFactory: () => driver });
    const out = await runner.run({
      taskType: 'run_steps',
      target: TARGET,
      params: { steps: [{ kind: 'observe' }] },
    });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'done');
  });
});
