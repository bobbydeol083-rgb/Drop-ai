// Tests for the MCP cross-process CUA channel: @drop-ai/common protocol +
// packages/launcher/lib/cua-task-events.js watcher. Plain node:test, no
// Electron, no sockets, no real driver. The "MCP process" is simulated by
// the reporter API writing into a temp data dir; the watcher is the real
// launcher-side code driving the real UI bridge.
// Copyright by Dork Industry.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCuaUi } from './cua-ui.js';
import { watchCuaTaskEvents } from './cua-task-events.js';
import {
  createCuaTaskReporter,
  getCuaTaskEventsDir,
  validateCuaTaskEvent,
} from '@drop-ai/common/cua-task-events.js';

const FIXED = new Set(['dismiss-known-dialog', 'drag-transition', 'install-mogrt', 'pick-file']);

function makeEnv() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-cua-events-'));
  const ui = createCuaUi({ broadcast: () => {}, getPremiereExePath: () => 'C:\\Premiere.exe' });
  const reporter = createCuaTaskReporter({ dataDir });
  const watcher = watchCuaTaskEvents({
    cuaUi: ui,
    dataDir,
    logger: null,
    pollMs: 60000, // tests drive pollNow() explicitly; no background ticks
    isFixedTaskType: (t) => FIXED.has(t),
  });
  return { dataDir, ui, reporter, watcher };
}

const TARGET = { kind: 'window', pid: 999, window_id: '0xAE' };

after(() => {
  // Temp dirs are small (a few JSON files); the OS tmp cleaner owns them.
});

describe('protocol validation (trust boundary)', () => {
  it('accepts a well-formed event and rejects screenshots, unknown keys, and path escapes', () => {
    const ok = validateCuaTaskEvent({
      taskId: 'mcp-1', taskType: 'pick-file', status: 'running', step: 2,
      detail: 'typing', source: 'mcp', target: TARGET, host: 'premiere',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.event.target.pid, 999);
    assert.equal(validateCuaTaskEvent({
      taskId: 'mcp-1', taskType: 'pick-file', status: 'running', step: 0, screenshot: 'iVBOR-x',
    }).ok, false);
    assert.equal(validateCuaTaskEvent({
      taskId: 'mcp-1', taskType: 'pick-file', status: 'running', step: 0, surprise: 1,
    }).ok, false);
    assert.equal(validateCuaTaskEvent({
      taskId: '../escape', taskType: 'pick-file', status: 'running', step: 0,
    }).ok, false);
    assert.equal(validateCuaTaskEvent({
      taskId: 'mcp-1', taskType: 'pick-file', status: 'exploded', step: 0,
    }).ok, false);
  });

  it('the reporter refuses to write an invalid event (nothing hits disk)', () => {
    const { dataDir, reporter } = makeEnv();
    const res = reporter.report({ taskId: 'mcp-bad', taskType: 'pick-file', status: 'running', step: 0, screenshot: 'x' });
    assert.equal(res.ok, false);
    assert.equal(fs.existsSync(path.join(getCuaTaskEventsDir(dataDir), 'mcp-bad.json')), false);
  });
});

describe('watcher: MCP task visibility', () => {
  it('an MCP-started task appears in the UI registry and tracks progress to done', () => {
    const { ui, reporter, watcher } = makeEnv();
    assert.equal(reporter.report({ taskId: 'mcp-1', taskType: 'pick-file', status: 'running', step: 0, detail: '', target: TARGET }).ok, true);
    watcher.pollNow();
    let task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-1');
    assert.ok(task, 'MCP task visible in UI registry');
    assert.equal(task.status, 'running');
    assert.equal(task.taskType, 'pick-file');
    reporter.report({ taskId: 'mcp-1', taskType: 'pick-file', status: 'running', step: 3, detail: 'typing path', target: TARGET });
    watcher.pollNow();
    task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-1');
    assert.equal(task.step, 3);
    assert.equal(task.detail, 'typing path');
    reporter.report({ taskId: 'mcp-1', taskType: 'pick-file', status: 'done', step: 4, detail: '', reason: 'task completed', target: TARGET });
    watcher.pollNow();
    task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-1');
    assert.equal(task.status, 'done');
    watcher.stop();
  });

  it('UI Stop propagates via the stop file, and a late done never overwrites the user stop', async () => {
    const { ui, reporter, watcher } = makeEnv();
    reporter.report({ taskId: 'mcp-2', taskType: 'drag-transition', status: 'running', step: 1, detail: 'dragging', target: TARGET });
    watcher.pollNow();
    assert.equal(ui.getStatus().tasks.find((t) => t.taskId === 'mcp-2').status, 'running');
    // The user presses Stop in the UI.
    const stopped = await ui.stopTask('mcp-2');
    assert.equal(stopped.ok, true);
    // Stop propagation: the cancel hook wrote the stop file the MCP
    // runner polls. Simulate the MCP runner observing it and stopping.
    assert.equal(reporter.stopRequested('mcp-2'), true);
    reporter.report({ taskId: 'mcp-2', taskType: 'drag-transition', status: 'cancelled', step: 1, reason: 'stopped by user', target: TARGET });
    watcher.pollNow();
    let task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-2');
    assert.equal(task.status, 'cancelled');
    assert.match(task.reason, /stopped by user/);
    // A late 'done' from the MCP side must NOT overwrite the user stop.
    reporter.report({ taskId: 'mcp-2', taskType: 'drag-transition', status: 'done', step: 5, reason: 'task completed', target: TARGET });
    watcher.pollNow();
    task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-2');
    assert.equal(task.status, 'cancelled');
    watcher.stop();
  });

  it('a needs-user terminal event finishes the bridge task as needs-user', () => {
    const { ui, reporter, watcher } = makeEnv();
    reporter.report({ taskId: 'mcp-3', taskType: 'dismiss-known-dialog', status: 'running', step: 0, target: TARGET });
    watcher.pollNow();
    reporter.report({ taskId: 'mcp-3', taskType: 'dismiss-known-dialog', status: 'needs-user', step: 1, reason: 'dialog requires user decision', target: TARGET });
    watcher.pollNow();
    assert.equal(ui.getStatus().tasks.find((t) => t.taskId === 'mcp-3').status, 'needs-user');
    watcher.stop();
  });
});

describe('watcher: deny-by-default', () => {
  it('ignores non-fixed task types, malformed files, and screenshot events; never resurrects stale terminal events', () => {
    const { ui, reporter, watcher, dataDir } = makeEnv();
    const dir = getCuaTaskEventsDir(dataDir);
    reporter.report({ taskId: 'mcp-x', taskType: 'do-anything', status: 'running', step: 0 });
    watcher.pollNow();
    assert.equal(ui.getStatus().tasks.find((t) => t.taskId === 'mcp-x'), undefined);
    // Malformed JSON + a hand-written screenshot event: ignored, not registered.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json', 'utf8');
    fs.writeFileSync(path.join(dir, 'shot.json'), JSON.stringify({
      taskId: 'mcp-shot', taskType: 'pick-file', status: 'running', step: 0, screenshot: 'iVBOR-x',
    }), 'utf8');
    watcher.pollNow();
    assert.equal(ui.getStatus().tasks.some((t) => t.taskId === 'mcp-shot'), false);
    // Stale terminal event with no bridge task: ignored and its file cleared.
    reporter.report({ taskId: 'mcp-old', taskType: 'pick-file', status: 'done', step: 2, reason: 'task completed' });
    watcher.pollNow();
    assert.equal(ui.getStatus().tasks.find((t) => t.taskId === 'mcp-old'), undefined);
    assert.equal(fs.existsSync(path.join(dir, 'mcp-old.json')), false);
    watcher.stop();
  });
});

describe('watcher: AE host passthrough (Track 1d)', () => {
  it('an MCP After Effects task registers with host aftereffects visible in status', () => {
    const { ui, reporter, watcher } = makeEnv();
    reporter.report({ taskId: 'mcp-ae', taskType: 'pick-file', status: 'running', step: 0, target: TARGET, host: 'aftereffects' });
    watcher.pollNow();
    const task = ui.getStatus().tasks.find((t) => t.taskId === 'mcp-ae');
    assert.ok(task);
    assert.equal(task.host, 'aftereffects');
    watcher.stop();
  });
});
