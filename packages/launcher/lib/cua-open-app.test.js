// Tests for open_app resolution + launch/verify (cua-executors.js).
// Plain node:test, fake driver + fake spawn — no real app is ever
// launched, no real driver runs. Proves the fail-closed guards (absolute
// paths only, .exe only on Windows, no guessing) and the honest
// windowVerified reporting.
// Copyright by Dork Industry.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveOpenAppTarget,
  runOpenAppTask,
} from './cua-executors.js';

const exists = (present) => (p) => present.has(p);
const PREMIERE_EXE = 'C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe';

function fakeDriver(windows, calls = []) {
  return {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === 'list_windows') return { windows };
      return { effect: 'confirmed' };
    },
  };
}

describe('resolveOpenAppTarget', () => {
  it('accepts an absolute existing path; rejects relative and non-exe (win32)', () => {
    const ok = resolveOpenAppTarget(
      { appPath: PREMIERE_EXE },
      { existsSync: exists(new Set([PREMIERE_EXE])), platform: 'win32' },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.exePath, PREMIERE_EXE);
    assert.equal(resolveOpenAppTarget(
      { appPath: 'relative\\app.exe' },
      { existsSync: () => true, platform: 'win32' },
    ).ok, false);
    assert.equal(resolveOpenAppTarget(
      { appPath: 'C:\\Apps\\run.bat' },
      { existsSync: () => true, platform: 'win32' },
    ).ok, false);
    assert.equal(resolveOpenAppTarget(
      { appPath: 'C:\\Apps\\missing.exe' },
      { existsSync: () => false, platform: 'win32' },
    ).ok, false);
  });

  it('resolves hosts via the detector and aliases case-insensitively', () => {
    const hostExe = (h) => (h === 'premiere' ? { found: true, path: PREMIERE_EXE } : { found: false, path: null });
    const byHost = resolveOpenAppTarget({ host: 'premiere' }, { hostExe, platform: 'win32' });
    assert.deepEqual(
      { ok: byHost.ok, exePath: byHost.exePath, host: byHost.host },
      { ok: true, exePath: PREMIERE_EXE, host: 'premiere' },
    );
    const byAlias = resolveOpenAppTarget({ appName: 'Premiere Pro' }, { hostExe, platform: 'win32' });
    assert.equal(byAlias.host, 'premiere');
    const missing = resolveOpenAppTarget({ host: 'aftereffects' }, { hostExe, platform: 'win32' });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /After Effects.*not detected/);
  });

  it('resolves bare names via PATH and refuses separators', () => {
    const found = resolveOpenAppTarget(
      { appName: 'notepad' },
      { existsSync: exists(new Set(['C:\\Windows\\notepad.exe'])), pathEnv: 'C:\\Windows', platform: 'win32' },
    );
    assert.equal(found.ok, true);
    assert.equal(found.exePath, 'C:\\Windows\\notepad.exe');
    assert.equal(resolveOpenAppTarget(
      { appName: 'a/b' },
      { existsSync: () => true, platform: 'win32' },
    ).ok, false);
    assert.equal(resolveOpenAppTarget(
      { appName: 'nope' },
      { existsSync: () => false, pathEnv: 'C:\\Windows', platform: 'win32' },
    ).ok, false);
    assert.equal(resolveOpenAppTarget({}, { platform: 'win32' }).ok, false);
  });
});

describe('runOpenAppTask', () => {
  it('succeeds with a pid-matched window', async () => {
    const driver = fakeDriver([{ title: 'Adobe Premiere Pro 2026', pid: 4242, window_id: 'w1' }]);
    const out = await runOpenAppTask({
      driver,
      exePath: PREMIERE_EXE,
      spawnFn: () => ({ pid: 4242 }),
      isAliveFn: () => true,
      pollMs: 1,
      maxMs: 1000,
    });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.launched, true);
    assert.equal(out.windowVerified, true);
    assert.equal(out.pid, 4242);
  });

  it('reports alive-but-unmatched honestly (no invented window)', async () => {
    // Before-snapshot is empty; a different window appears after launch.
    let calls = 0;
    const driver = {
      async callTool(name) {
        calls += 1;
        if (name === 'list_windows') {
          return calls === 1 ? { windows: [] } : { windows: [{ title: 'Something Else', pid: 9999, window_id: 'w9' }] };
        }
        return { effect: 'confirmed' };
      },
    };
    const out = await runOpenAppTask({
      driver,
      exePath: PREMIERE_EXE,
      spawnFn: () => ({ pid: 4242 }),
      isAliveFn: () => true,
      pollMs: 1,
      maxMs: 20,
    });
    assert.equal(out.status, 'succeeded');
    assert.equal(out.launched, true);
    assert.equal(out.windowVerified, false);
    assert.equal(out.window.title, 'Something Else');
    assert.match(out.note, /could not be matched/);
  });

  it('fails on spawn throw and on early process death', async () => {
    const driver = fakeDriver([]);
    const spawnFail = await runOpenAppTask({
      driver,
      exePath: PREMIERE_EXE,
      spawnFn: () => { throw new Error('access denied'); },
      pollMs: 1,
      maxMs: 1000,
    });
    assert.equal(spawnFail.status, 'failed');
    assert.equal(spawnFail.launched, false);
    const died = await runOpenAppTask({
      driver,
      exePath: PREMIERE_EXE,
      spawnFn: () => ({ pid: 4242 }),
      isAliveFn: () => false,
      pollMs: 1,
      maxMs: 1000,
    });
    assert.equal(died.status, 'failed');
    assert.equal(died.launched, false);
  });
});
