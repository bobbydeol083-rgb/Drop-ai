// Drop AI — CUA run IPC: the ONE renderer path to start a CUA task.
// Copyright by Dork Industry.
//
// This module is the trust boundary between the renderer run control and
// createCuaRunner. The renderer supplies taskType, params, and (optionally)
// a window target; this layer re-validates everything the preload clamped
// and rejects anything outside the task contract before the runner
// ever sees it:
//
//  - taskType must be a CUA_TASKS type. The five fixed tasks keep their
//    narrow contracts; the general run_steps task takes a steps array
//    (validated step by step, same source of truth as the executor).
//  - params keys are whitelisted PER task type. A key the task does not
//    use is rejected, not ignored — a stray key is either a renderer bug
//    or an attempt to smuggle an executor input past review.
//  - params values are caller-supplied only. Nothing here invents a pixel,
//    a path, or an approved directory: a missing required param makes the
//    runner fail honestly inside the executor ("requires params..."),
//    exactly as a direct runner call would.
//  - target, when supplied, must be a window target; null means "use the
//    pinned target" for fixed tasks (the runner resolves it) or "use the
//    focused window" for run_steps. No desktop targets, ever.
//  - host is meaningless for run_steps (it acts on the target window or
//    the focused window, not a host app) and is rejected for that task.
//  - taskId is NEVER accepted from the renderer: the runner generates it,
//    so a renderer call cannot overwrite or collide with a registry entry.
//  - No screenshot ever passes through this channel: fixed-task results
//    carry status/reason/steps only (dialog title/button on needs-user,
//    never image bytes), and run_steps observation screenshots are
//    stripped to a marker before the result returns (observations belong
//    to the MCP tool results, not IPC).
//
// Long-running note: the handler awaits runner.run() to completion, so the
// invoke promise resolves when the task ends. Stop works concurrently
// through the existing dropai:cuaStopTask channel — it does not wait for
// this invoke — and status broadcasts keep the UI live in the meantime.

import { CUA_TASKS } from './cua-harness.js';
import { isValidWindowTarget } from './cua-ui.js';
import { detectCuaDriver } from './cua-driver-process.js';
import { CUA_HOSTS } from './premiere-detector.js';
import { validateGeneralSteps } from './cua-executors.js';

export const CUA_RUN_TASK_CHANNEL = 'dropai:cuaRunTask';
export const CUA_DRIVER_STATUS_CHANNEL = 'dropai:cuaDriverStatus';

const STRING_MAX = 4096;
const LABEL_MAX = 256;
const BUTTON_MAX = 128;
const KEY_MAX = 32;
const DIRS_MAX = 8;
const MENU_MAX = 8;

// Per-task param whitelist: key -> validator kind. 'string' values must be
// non-empty; 'optString' may be omitted but not empty when present.
const PARAM_SCHEMAS = {
  'dismiss-known-dialog': {
    dialogTitle: 'label',
    button: 'button',
  },
  'drag-transition': {
    destX: 'number',
    destY: 'number',
    transitionLabel: 'label',
    handlesOk: 'boolean',
  },
  'install-mogrt': {
    mogrtPath: 'path',
    allowedDirs: 'dirs',
    confirmKey: 'key',
    menuPath: 'menu',
  },
  'pick-file': {
    filePath: 'path',
    allowedDirs: 'dirs',
    confirmKey: 'key',
  },
  'open_app': {
    appPath: 'path',
    appName: 'label',
  },
  'run_steps': {
    steps: 'steps',
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampString(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function sanitizeParams(taskType, params) {
  if (!isPlainObject(params)) return { ok: false, error: 'params must be an object' };
  const schema = PARAM_SCHEMAS[taskType];
  const out = {};
  for (const [key, value] of Object.entries(params)) {
    const kind = schema[key];
    if (!kind) return { ok: false, error: `param "${key}" is not allowed for task "${taskType}"` };
    if (kind === 'steps') {
      // Single source of truth with the executor: same shape checks,
      // same per-kind rules, same unknown-key rejection. The executor
      // re-validates at run time (defense in depth for direct calls).
      const checked = validateGeneralSteps(value);
      if (!checked.ok) return { ok: false, error: `param "steps": ${checked.error}` };
      out.steps = checked.steps;
    } else if (kind === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, error: `param "${key}" must be a finite number` };
      }
      out[key] = value;
    } else if (kind === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: `param "${key}" must be a boolean` };
      out[key] = value;
    } else if (kind === 'dirs') {
      if (!Array.isArray(value) || value.length === 0 || value.length > DIRS_MAX) {
        return { ok: false, error: `param "allowedDirs" must be 1-${DIRS_MAX} directories` };
      }
      const dirs = [];
      for (const d of value) {
        const clean = clampString(d, STRING_MAX);
        if (clean === null) return { ok: false, error: 'param "allowedDirs" entries must be non-empty strings' };
        dirs.push(clean);
      }
      out.allowedDirs = dirs;
    } else if (kind === 'menu') {
      if (!Array.isArray(value) || value.length === 0 || value.length > MENU_MAX) {
        return { ok: false, error: 'param "menuPath" must be 1-8 menu labels' };
      }
      const labels = [];
      for (const label of value) {
        const clean = clampString(label, LABEL_MAX);
        if (clean === null) return { ok: false, error: 'param "menuPath" entries must be non-empty strings' };
        labels.push(clean);
      }
      out.menuPath = labels;
    } else {
      const max = kind === 'label' ? LABEL_MAX : kind === 'button' ? BUTTON_MAX : kind === 'key' ? KEY_MAX : STRING_MAX;
      const clean = clampString(value, max);
      if (clean === null) return { ok: false, error: `param "${key}" must be a non-empty string (max ${max} chars)` };
      out[key] = clean;
    }
  }
  return { ok: true, params: out };
}

/**
 * Validate a renderer run request. Returns { ok, taskType, params, target }
 * or { ok:false, error }. Pure function — unit-testable without Electron.
 */
export function sanitizeCuaRunRequest(request) {
  if (!isPlainObject(request)) return { ok: false, error: 'run request must be an object' };
  for (const key of Object.keys(request)) {
    if (key !== 'taskType' && key !== 'params' && key !== 'target' && key !== 'host') {
      return { ok: false, error: `unknown run request field "${key}"` };
    }
  }
  // 'launch_app' is accepted as an alias for 'open_app' (the driver's own
  // launch_app tool stays denied — see cua-harness.js; the task launches
  // from the trusted process and verifies through the driver).
  const taskType = request.taskType === 'launch_app' ? 'open_app' : request.taskType;
  if (typeof taskType !== 'string' || !CUA_TASKS[taskType]) {
    return { ok: false, error: `unknown task type ${String(request.taskType)} (expected a CUA_TASKS type)` };
  }
  // Host is optional for fixed tasks: when omitted the runner derives it
  // from the pinned target's host (premiere default). When supplied it
  // must be a known CUA host — never a free-form string. For run_steps
  // host is meaningless (target window or focused window, not a host
  // app) and is rejected outright rather than silently ignored.
  let host;
  if (request.host !== undefined && request.host !== null) {
    if (taskType === 'run_steps') {
      return { ok: false, error: 'host is not used by run_steps (it acts on the target window or the focused window) — omit it' };
    }
    if (!CUA_HOSTS.includes(request.host)) {
      return { ok: false, error: `unknown CUA host ${String(request.host)}` };
    }
    host = request.host;
  }
  const paramsResult = sanitizeParams(taskType, request.params ?? {});
  if (!paramsResult.ok) return paramsResult;
  let target = null;
  if (request.target !== undefined && request.target !== null) {
    if (!isValidWindowTarget(request.target)) {
      return { ok: false, error: 'task target must be a window target {kind:"window", pid, window_id} or null (pinned)' };
    }
    target = { kind: 'window', pid: request.target.pid, window_id: request.target.window_id };
  }
  return { ok: true, taskType, params: paramsResult.params, target, ...(host !== undefined ? { host } : {}) };
}

// Driver install detection (Track 1c): a read-only status channel so the
// UI can show bundled / PATH / env / not-found honestly. It reports the
// local install path — the user's own machine — and nothing else.
let driverIpcRegistered = false;

export function registerCuaDriverIpc(ipcMain) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerCuaDriverIpc requires ipcMain');
  }
  if (driverIpcRegistered) return;
  driverIpcRegistered = true;
  ipcMain.handle(CUA_DRIVER_STATUS_CHANNEL, async () => {
    try {
      return { ok: true, ...detectCuaDriver() };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

// Replace observation screenshot bytes with a marker (IPC never carries
// screenshots; the MCP tool layer converts them to image blocks instead).
function stripObservationScreenshots(result) {
  if (!result || typeof result !== 'object') return result;
  const stripOne = (obs) => {
    if (!obs || typeof obs !== 'object') return obs;
    if (typeof obs.screenshot !== 'string' || obs.screenshot.length === 0) return obs;
    const { screenshot, ...rest } = obs;
    return { ...rest, screenshot: '[screenshot omitted on IPC channel — use the MCP tools for observations]' };
  };
  const out = { ...result };
  if (Array.isArray(out.observations)) out.observations = out.observations.map(stripOne);
  if (out.lastObservation) out.lastObservation = stripOne(out.lastObservation);
  return out;
}

// Register the run channel. Idempotent per runner (a WeakSet, so a second
// register call for the same runner is a no-op instead of an Electron
// duplicate-handler throw). The runner is the only object that can start
// tasks; this module never touches the driver directly.
const registeredRunners = new WeakSet();

export function registerCuaRunIpc(cuaRunner, ipcMain) {
  if (!cuaRunner || typeof cuaRunner.run !== 'function') {
    throw new Error('registerCuaRunIpc requires a CUA runner (createCuaRunner())');
  }
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerCuaRunIpc requires ipcMain');
  }
  if (registeredRunners.has(cuaRunner)) return;
  registeredRunners.add(cuaRunner);

  ipcMain.handle(CUA_RUN_TASK_CHANNEL, async (_event, request) => {
    try {
      const clean = sanitizeCuaRunRequest(request);
      if (!clean.ok) return { ok: false, error: clean.error };
      const result = await cuaRunner.run({
        taskType: clean.taskType,
        params: clean.params,
        target: clean.target,
        ...(clean.host !== undefined ? { host: clean.host } : {}),
      });
      // Fixed-task results carry no screenshots by construction; pass
      // through status/reason/steps (and dialog title/button on
      // needs-user). run_steps observations DO carry screenshots, so
      // strip them to a marker here — observations belong to the MCP
      // tool results, never to IPC.
      if (clean.taskType === 'run_steps') return stripObservationScreenshots(result);
      return result;
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
}
