// Tests for packages/launcher/lib/cua-ui.js — plain node:test, no Electron.
// Copyright by Dork Industry.
//
// The bridge is tested with a fake driver factory so no real CUA driver
// process is ever spawned here.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCuaUi,
  registerCuaIpc,
  isValidWindowTarget,
  screenshotToDataUrl,
} from './cua-ui.js';

function makeUi(overrides = {}) {
  return createCuaUi({
    broadcast: () => {},
    getPremiereExePath: () => 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2024\\Adobe Premiere Pro.exe',
    ...overrides,
  });
}

function fakeDriverFactory(behavior = {}) {
  const calls = [];
  return {
    calls,
    factory: () => ({
      started: false,
      stopped: false,
      async start() {
        if (behavior.startFails) throw new Error('driver start failed');
        this.started = true;
      },
      async callTool(name) {
        calls.push(name);
        if (behavior.listResult !== undefined) return behavior.listResult;
        return { windows: [] };
      },
      async stop() {
        this.stopped = true;
        calls.push('stop');
      },
    }),
  };
}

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

describe('isValidWindowTarget', () => {
  it('accepts window targets with string or numeric window_id', () => {
    assert.equal(isValidWindowTarget({ kind: 'window', pid: 1234, window_id: '0x1A2B' }), true);
    assert.equal(isValidWindowTarget({ kind: 'window', pid: 1234, window_id: 42 }), true);
  });
  it('rejects desktop, missing pid, and bad window_id', () => {
    assert.equal(isValidWindowTarget({ kind: 'desktop' }), false);
    assert.equal(isValidWindowTarget({ kind: 'window', window_id: 'x' }), false);
    assert.equal(isValidWindowTarget({ kind: 'window', pid: 0, window_id: 'x' }), false);
    assert.equal(isValidWindowTarget({ kind: 'window', pid: 1, window_id: '' }), false);
    assert.equal(isValidWindowTarget(null), false);
    assert.equal(isValidWindowTarget('window'), false);
  });
});

describe('screenshotToDataUrl', () => {
  it('detects PNG and JPEG magic, passes data URLs through, null on empty', () => {
    assert.equal(screenshotToDataUrl('iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
    assert.equal(screenshotToDataUrl('/9j/4AAQ'), 'data:image/jpeg;base64,/9j/4AAQ');
    assert.equal(screenshotToDataUrl('data:image/png;base64,abc'), 'data:image/png;base64,abc');
    assert.equal(screenshotToDataUrl(''), null);
    assert.equal(screenshotToDataUrl(null), null);
  });
});

describe('pin / clear target', () => {
  it('pins a valid window target and clears it; rejects anything else', () => {
    const ui = makeUi();
    assert.deepEqual(ui.pinTarget({ kind: 'desktop' }), {
      ok: false,
      error: 'pin target must be a window target {kind:"window", pid, window_id}',
    });
    const pinned = ui.pinTarget({ kind: 'window', pid: 4242, window_id: '0xBEEF' });
    assert.equal(pinned.ok, true);
    assert.deepEqual(ui.getPinnedTarget(), { kind: 'window', pid: 4242, window_id: '0xBEEF' });
    assert.equal(ui.clearTarget().ok, true);
    assert.equal(ui.getPinnedTarget(), null);
  });
  it('pinning is in-memory: a fresh bridge has no target', () => {
    const ui = makeUi();
    ui.pinTarget({ kind: 'window', pid: 1, window_id: 'w' });
    assert.equal(makeUi().getPinnedTarget(), null);
  });
});

describe('task registry and Stop', () => {
  it('registers, updates, and finishes a task; status carries no screenshot', () => {
    const ui = makeUi();
    assert.equal(ui.registerTask({ taskId: 't1', taskType: 'drag-transition' }).ok, true);
    assert.equal(ui.registerTask({ taskId: 't1', taskType: 'drag-transition' }).ok, false);
    assert.equal(ui.updateTask('t1', { step: 3, detail: 'dragging' }), true);
    assert.equal(ui.finishTask('t1', { status: 'done' }).ok, true);
    assert.equal(ui.updateTask('t1', { step: 4 }), false);
    const status = ui.getStatus();
    assert.equal(status.tasks[0].status, 'done');
    assert.equal('screenshot' in status.tasks[0], false);
    assert.equal('screenshotDataUrl' in status.tasks[0], false);
  });
  it('a user stop wins over a later runner completion, and calls cancel', () => {
    const ui = makeUi();
    let cancelled = false;
    ui.registerTask({ taskId: 't2', taskType: 'install-mogrt', cancel: async () => { cancelled = true; } });
    return ui.stopTask('t2').then((stopped) => {
      assert.equal(stopped.ok, true);
      assert.equal(cancelled, true);
      const finished = ui.finishTask('t2', { status: 'done' });
      assert.equal(finished.ok, false);
      assert.equal(ui.getStatus().tasks[0].status, 'cancelled');
      assert.match(ui.getStatus().tasks[0].reason, /stopped by user/);
    });
  });
  it('stop without a cancel hook fails honestly; unknown task fails honestly', async () => {
    const ui = makeUi();
    ui.registerTask({ taskId: 't3', taskType: 'pick-file' });
    const noHook = await ui.stopTask('t3');
    assert.equal(noHook.ok, false);
    assert.match(noHook.error, /no cancel hook/);
    assert.equal(ui.getStatus().tasks[0].status, 'running');
    assert.equal((await ui.stopTask('nope')).ok, false);
  });
  it('finishTask rejects unknown statuses instead of recording them', () => {
    const ui = makeUi();
    ui.registerTask({ taskId: 't4', taskType: 'pick-file' });
    assert.throws(() => ui.finishTask('t4', { status: 'exploded' }), /unknown status/);
  });
});

describe('needs-user requests', () => {
  it('dialog decisions accept allow/deny only, and decide-once', () => {
    const ui = makeUi();
    const rec = ui.recordNeedsUser({ taskId: 't5', kind: 'dialog', question: 'Unknown dialog "X" — click OK?' });
    assert.equal(rec.ok, true);
    assert.equal(ui.resolveNeedsUser(rec.requestId, 'maybe').ok, false);
    assert.equal(ui.resolveNeedsUser(rec.requestId, 'allow').ok, true);
    assert.equal(ui.resolveNeedsUser(rec.requestId, 'deny').ok, false);
    assert.equal(ui.getNeedsUserDecision(rec.requestId), 'allow');
    assert.equal(ui.getStatus().pendingNeedsUser.length, 0);
  });
  it('window decisions must match an offered window (or deny)', () => {
    const ui = makeUi();
    const offered = [
      { title: 'Premiere Pro', pid: 111, window_id: 'w1' },
      { title: 'Panel', pid: 222, window_id: 'w2' },
    ];
    const rec = ui.recordNeedsUser({
      taskId: 't6', kind: 'window', question: 'Which window is Premiere?', windows: offered,
    });
    assert.equal(rec.ok, true);
    assert.equal(ui.resolveNeedsUser(rec.requestId, { kind: 'window', pid: 999, window_id: 'w9' }).ok, false);
    const picked = ui.resolveNeedsUser(rec.requestId, { kind: 'window', pid: 111, window_id: 'w1' });
    assert.equal(picked.ok, true);
    assert.deepEqual(picked.decision, { kind: 'window', pid: 111, window_id: 'w1' });
  });
  it('window needs-user requires offered windows; dialog needs a question', () => {
    const ui = makeUi();
    assert.equal(ui.recordNeedsUser({ taskId: 't7', kind: 'window', question: 'Which?' }).ok, false);
    assert.equal(ui.recordNeedsUser({ taskId: 't7', kind: 'dialog', question: '' }).ok, false);
  });
});

describe('listWindows probe', () => {
  it('returns normalized windows and always stops the driver', async () => {
    const fake = fakeDriverFactory({
      listResult: {
        content: [{ type: 'text', text: JSON.stringify({ windows: [
          { title: 'Adobe Premiere Pro', pid: 777, window_id: '0xABC' },
          { title: 'Untitled', pid: null, window_id: null },
        ] }) }],
      },
    });
    const ui = makeUi({ driverFactory: fake.factory });
    const res = await ui.listWindows();
    assert.equal(res.ok, true);
    assert.deepEqual(res.windows, [{ title: 'Adobe Premiere Pro', pid: 777, window_id: '0xABC' }]);
    assert.ok(fake.calls.includes('list_windows'));
    assert.ok(fake.calls.includes('stop'));
  });
  it('Premiere not detected means a clear error and no driver start', async () => {
    const fake = fakeDriverFactory();
    const ui = makeUi({ getPremiereExePath: () => null, driverFactory: fake.factory });
    const res = await ui.listWindows();
    assert.equal(res.ok, false);
    assert.match(res.error, /not detected/);
    assert.equal(fake.calls.length, 0);
  });
  it('a driver start failure surfaces as an error, not a throw', async () => {
    const fake = fakeDriverFactory({ startFails: true });
    const ui = makeUi({ driverFactory: fake.factory });
    const res = await ui.listWindows();
    assert.equal(res.ok, false);
    assert.match(res.error, /driver start failed/);
  });
});

describe('registerCuaIpc', () => {
  it('registers six channels once; a second call is a no-op', async () => {
    const ui = makeUi();
    const ipc = fakeIpcMain();
    registerCuaIpc(ui, ipc);
    assert.equal(ipc.handlers.size, 6);
    registerCuaIpc(ui, ipc);
    assert.equal(ipc.handlers.size, 6);
    const status = await ipc.handlers.get('dropai:cuaStatus')();
    assert.equal(status.ok, true);
    assert.deepEqual(status.tasks, []);
    const pinned = await ipc.handlers.get('dropai:cuaPinTarget')({ kind: 'desktop' });
    assert.equal(pinned.ok, false);
  });
});

describe('AE host targeting (Track 1d)', () => {
  it('pins an After Effects window with its host tracked separately from the target shape', () => {
    const ui = makeUi();
    const pinned = ui.pinTarget({ kind: 'window', pid: 777, window_id: '0xAE', host: 'aftereffects' });
    assert.equal(pinned.ok, true);
    assert.equal(pinned.pinnedHost, 'aftereffects');
    // The target shape itself is unchanged (existing deep-equals still hold).
    assert.deepEqual(ui.getPinnedTarget(), { kind: 'window', pid: 777, window_id: '0xAE' });
    assert.equal(ui.getPinnedHost(), 'aftereffects');
    assert.equal(ui.getStatus().pinnedHost, 'aftereffects');
    assert.equal(ui.clearTarget().ok, true);
    assert.equal(ui.getPinnedHost(), null);
    // A pin without a host defaults to premiere.
    ui.pinTarget({ kind: 'window', pid: 1, window_id: 'w' });
    assert.equal(ui.getPinnedHost(), 'premiere');
    // An unknown host is rejected, not stored.
    assert.equal(ui.pinTarget({ kind: 'window', pid: 2, window_id: 'w2', host: 'photoshop' }).ok, false);
    assert.equal(ui.getPinnedHost(), 'premiere');
  });

  it('listWindows resolves the AE exe via getHostExePath and rejects unknown hosts', async () => {
    const seen = [];
    const ui = createCuaUi({
      broadcast: () => {},
      getPremiereExePath: () => 'C:\\Premiere.exe',
      getHostExePath: (host) => (host === 'aftereffects' ? 'C:\\AE\\AfterFX.exe' : 'C:\\Premiere.exe'),
      driverFactory: ({ premiereExePath }) => {
        seen.push(premiereExePath);
        return {
          async start() {},
          async callTool() { return { windows: [{ title: 'AE', pid: 5, window_id: 'w5' }] }; },
          async stop() {},
        };
      },
    });
    const ae = await ui.listWindows('aftereffects');
    assert.equal(ae.ok, true);
    assert.equal(ae.windows[0].pid, 5);
    assert.equal(seen[0], 'C:\\AE\\AfterFX.exe');
    assert.equal((await ui.listWindows('photoshop')).ok, false);
    assert.equal((await ui.listWindows()).ok, true); // default stays premiere
  });

  it('registerTask records the host on the light task', () => {
    const ui = makeUi();
    assert.equal(ui.registerTask({ taskId: 'ae-1', taskType: 'pick-file', host: 'aftereffects' }).ok, true);
    assert.equal(ui.getStatus().tasks[0].host, 'aftereffects');
    assert.equal(ui.registerTask({ taskId: 'bad-1', taskType: 'pick-file', host: 'photoshop' }).ok, false);
  });
});
