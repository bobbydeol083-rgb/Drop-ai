// @drop-ai/common — CUA cross-process task-event protocol.
// Copyright by Dork Industry.
//
// The file channel by which a CUA task running in ANOTHER process (the MCP
// server) reports itself to the launcher UI. Both sides share the launcher
// data dir (getDropAiDataDir()), so no new network port, no new auth
// surface, and no relay protocol change is needed — the same local,
// same-user directory the CEP panel file bridge (panel-sync.js) already
// uses. The relay stays what it is: a panel exec router, not a UI
// registry bus.
//
// Layout (under <dataDir>/cua-task-events/):
//   <taskId>.json       <- reporter overwrites on every status change
//                          (atomic tmp+rename, so the watcher never reads
//                          a torn write). Light status ONLY.
//   <taskId>.stop.json  <- launcher writes when the user presses Stop;
//                          the MCP-side runner polls it and stops its
//                          driver. Written by the bridge cancel hook.
//   Both files are cleared once a terminal event has been consumed.
//
// SECURITY (enforced at BOTH ends, but the watcher is the trust boundary):
//  - Light status only: taskId, taskType, status, step, detail, reason,
//    target, host. Any screenshot/image/base64 key makes the event
//    INVALID — screenshots travel only on the in-process needs-user
//    broadcast, never across processes, never onto disk.
//  - Unknown keys are rejected, not ignored (deny-by-default).
//  - taskId is restricted to a safe filename alphabet, so a crafted id
//    cannot escape the events directory (no '/', no '..').
//  - The watcher additionally requires the taskType to be a fixed CUA
//    task type (injected predicate); this module only checks shape.

import fs from 'node:fs';
import path from 'node:path';

export const CUA_TASK_EVENT_DIR = 'cua-task-events';
export const CUA_TASK_EVENT_STATUSES = ['running', 'done', 'failed', 'cancelled', 'needs-user'];
export const CUA_TASK_HOSTS = ['premiere', 'aftereffects'];

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DETAIL_MAX = 500;
const TASK_TYPE_MAX = 128;

const EVENT_KEYS = new Set(['taskId', 'taskType', 'status', 'step', 'detail', 'reason', 'at', 'source', 'target', 'host']);
const STOP_KEYS = new Set(['taskId', 'at', 'source']);
const SCREENSHOT_KEYS = ['screenshot', 'screenshotdataurl', 'image', 'base64', 'dataurl'];

export function getCuaTaskEventsDir(dataDir) {
  return path.join(dataDir, CUA_TASK_EVENT_DIR);
}

export function isSafeCuaTaskId(taskId) {
  return typeof taskId === 'string' && TASK_ID_RE.test(taskId) && !taskId.includes('..');
}

export function cuaTaskEventPath(dir, taskId) {
  return path.join(dir, `${taskId}.json`);
}

export function cuaTaskStopPath(dir, taskId) {
  return path.join(dir, `${taskId}.stop.json`);
}

function hasScreenshotKey(obj) {
  return Object.keys(obj).some((k) => SCREENSHOT_KEYS.includes(k.toLowerCase()));
}

function validTarget(target) {
  if (target === null || target === undefined) return true;
  if (typeof target !== 'object' || Array.isArray(target)) return false;
  if (target.kind !== 'window') return false;
  if (!Number.isInteger(target.pid) || target.pid <= 0) return false;
  const wid = target.window_id;
  if (typeof wid === 'string') return wid.length > 0 && wid.length <= 256;
  if (typeof wid === 'number') return Number.isFinite(wid);
  return false;
}

function cleanTarget(target) {
  if (target === null || target === undefined) return null;
  return { kind: 'window', pid: target.pid, window_id: target.window_id };
}

/**
 * Validate a task event. Returns { ok:true, event } with clamped strings,
 * or { ok:false, error }. Never throws on hostile input.
 */
export function validateCuaTaskEvent(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'task event must be an object' };
  }
  if (hasScreenshotKey(obj)) {
    return { ok: false, error: 'task events must never carry screenshots' };
  }
  for (const key of Object.keys(obj)) {
    if (!EVENT_KEYS.has(key)) return { ok: false, error: `unknown task event field "${key}"` };
  }
  if (!isSafeCuaTaskId(obj.taskId)) return { ok: false, error: 'taskId must be a safe filename (alphanumerics, ., _, -)' };
  if (typeof obj.taskType !== 'string' || obj.taskType.length === 0 || obj.taskType.length > TASK_TYPE_MAX) {
    return { ok: false, error: 'taskType must be a non-empty string' };
  }
  if (!CUA_TASK_EVENT_STATUSES.includes(obj.status)) {
    return { ok: false, error: `unknown task status ${String(obj.status)}` };
  }
  if (!Number.isInteger(obj.step) || obj.step < 0) return { ok: false, error: 'step must be a non-negative integer' };
  if (obj.detail !== undefined && typeof obj.detail !== 'string') return { ok: false, error: 'detail must be a string' };
  if (obj.reason !== undefined && typeof obj.reason !== 'string') return { ok: false, error: 'reason must be a string' };
  if (obj.at !== undefined && (!Number.isInteger(obj.at) || obj.at < 0)) return { ok: false, error: 'at must be a non-negative integer' };
  if (obj.source !== undefined && obj.source !== 'mcp') return { ok: false, error: 'source must be "mcp"' };
  if (!validTarget(obj.target)) return { ok: false, error: 'target must be a window target or absent' };
  if (obj.host !== undefined && !CUA_TASK_HOSTS.includes(obj.host)) {
    return { ok: false, error: `host must be one of ${CUA_TASK_HOSTS.join(', ')}` };
  }
  return {
    ok: true,
    event: {
      taskId: obj.taskId,
      taskType: obj.taskType,
      status: obj.status,
      step: obj.step,
      detail: typeof obj.detail === 'string' ? obj.detail.slice(0, DETAIL_MAX) : '',
      reason: typeof obj.reason === 'string' ? obj.reason.slice(0, DETAIL_MAX) : '',
      at: obj.at ?? Date.now(),
      source: 'mcp',
      target: cleanTarget(obj.target),
      host: obj.host ?? 'premiere',
    },
  };
}

export function validateCuaStopRequest(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'stop request must be an object' };
  }
  for (const key of Object.keys(obj)) {
    if (!STOP_KEYS.has(key)) return { ok: false, error: `unknown stop request field "${key}"` };
  }
  if (!isSafeCuaTaskId(obj.taskId)) return { ok: false, error: 'taskId must be a safe filename' };
  if (obj.source !== undefined && obj.source !== 'launcher') return { ok: false, error: 'source must be "launcher"' };
  return { ok: true, stop: { taskId: obj.taskId, at: obj.at ?? Date.now(), source: 'launcher' } };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(filePath, text) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Reporter side (MCP process): publish a task event. Returns {ok} / {ok:false, error}. */
export function writeCuaTaskEvent(dir, event) {
  const clean = validateCuaTaskEvent(event);
  if (!clean.ok) return clean;
  try {
    ensureDir(dir);
    atomicWrite(cuaTaskEventPath(dir, clean.event.taskId), JSON.stringify(clean.event));
    return { ok: true, event: clean.event };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/** Watcher side (launcher process): read all current events, skipping bad files. */
export function readCuaTaskEvents(dir) {
  const events = [];
  const ignored = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { events, ignored };
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.stop.json')) continue;
    const filePath = path.join(dir, entry.name);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const clean = validateCuaTaskEvent(parsed);
      if (clean.ok) events.push(clean.event);
      else ignored.push({ file: entry.name, error: clean.error });
    } catch (err) {
      ignored.push({ file: entry.name, error: err?.message || String(err) });
    }
  }
  events.sort((a, b) => a.at - b.at);
  return { events, ignored };
}

/** Launcher side: record a user stop for an MCP task. */
export function writeCuaTaskStop(dir, taskId) {
  const clean = validateCuaStopRequest({ taskId, source: 'launcher' });
  if (!clean.ok) return clean;
  try {
    ensureDir(dir);
    atomicWrite(cuaTaskStopPath(dir, taskId), JSON.stringify(clean.stop));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/** Reporter side: has the launcher asked this task to stop? */
export function hasCuaTaskStop(dir, taskId) {
  if (!isSafeCuaTaskId(taskId)) return false;
  try {
    return fs.existsSync(cuaTaskStopPath(dir, taskId));
  } catch {
    return false;
  }
}

/** Best-effort cleanup of a task's files (event + stop). Never throws. */
export function clearCuaTaskFiles(dir, taskId) {
  if (!isSafeCuaTaskId(taskId)) return;
  for (const filePath of [cuaTaskEventPath(dir, taskId), cuaTaskStopPath(dir, taskId)]) {
    try {
      fs.unlinkSync(filePath);
    } catch { /* already gone */ }
  }
}

/**
 * Reporter handle for an MCP-side task runner: report() publishes status,
 * stopRequested() is the poll the runner checks between steps (when true
 * it must stop its driver — the launcher's UI already shows 'cancelled',
 * and a late 'done' from the runner must never overwrite it, because the
 * watcher ignores terminal events for non-running bridge tasks).
 */
export function createCuaTaskReporter({ dataDir, dir = null } = {}) {
  const eventsDir = dir || getCuaTaskEventsDir(dataDir || '');
  return {
    eventsDir,
    report: (event) => writeCuaTaskEvent(eventsDir, event),
    stopRequested: (taskId) => hasCuaTaskStop(eventsDir, taskId),
    clear: (taskId) => clearCuaTaskFiles(eventsDir, taskId),
  };
}
