// Tests for the runner's open_app branch (cua-runner.js) — the branch
// that skips the pinned-target requirement and builds the driver
// manifest for the launched app. Plain node:test, fake driver + fake
// spawn — no real app is ever launched.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCuaUi } from './cua-ui.js';
import { createCuaRunner } from './cua-runner.js';

const PREMIERE_EXE = 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe';
const exists = (present) => (p) => present.has(p);

function makeRunner({ windows = [], spawnPid = 4242 } = {}) {
  const ui = createCuaUi({ broadcast: () => {}, getPremiereExePath: () => PREMIERE_EXE });
  const seen = { manifestExe: null, started: false };
  const factory = ({ premiereExePath, sessionLabel }) => {
    seen.manifestExe = premiereExePath;
    return {
      async start() { seen.started = true; },
      async callTool(name) {
        if (name === 'list_windows') return { windows };
        return { effect: 'confirmed' };
      },
      async stop() {},
    };
  };
  const runner = createCuaRunner({
    cuaUi: ui,
    getPremiereExePath: () => PREMIERE_EXE,
    getHostExePath: () => PREMIERE_EXE,
    driverFactory: factory,
    existsSync: exists(new Set([PREMIERE_EXE])),
    env: { PATH: '' },
    spawnFn: () => ({ pid: spawnPid }),
    isAliveFn: () => true,
  });
  return { ui, runner, seen };
}

describe('runner open_app branch', () => {
  it('launches by appPath without a pinned target and reports the window', async () => {
    const { ui, runner, seen } = makeRunner({
      windows: [{ title: 'Adobe Premiere Pro 2026', pid: 4242, window_id: 'w1' }],
    });
    const out = await runner.run({ taskType: 'open_app', params: { appPath: PREMIERE_EXE } });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'done');
    assert.equal(out.launched, true);
    assert.equal(out.windowVerified, true);
    assert.equal(seen.manifestExe, PREMIERE_EXE);
    assert.equal(seen.started, true);
    const status = ui.getStatus();
    assert.equal(status.tasks[0].status, 'done');
  });

  it('fails before starting any driver when the app cannot be resolved', async () => {
    const { runner, seen } = makeRunner();
    const noInfo = await runner.run({ taskType: 'open_app', params: {} });
    assert.equal(noInfo.ok, false);
    assert.match(noInfo.reason, /requires params/);
    assert.equal(seen.started, false);
    const missing = await runner.run({ taskType: 'open_app', params: { appPath: 'C:\\Nope\\app.exe' } });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /does not exist/);
    assert.equal(seen.started, false);
  });

  it('resolves a host app through the runner host options', async () => {
    const { runner } = makeRunner({
      windows: [{ title: 'Adobe Premiere Pro 2026', pid: 4242, window_id: 'w1' }],
    });
    const out = await runner.run({ taskType: 'open_app', host: 'premiere', params: {} });
    assert.equal(out.ok, true);
    assert.equal(out.launched, true);
  });
});
