// Drop AI — CUA task runner: the missing piece between the UI bridge and
// the task executors.
// Copyright by Dork Industry.
//
// This module owns ONE thing: running a CUA task end-to-end in THIS
// launcher process, with the UI bridge (cua-ui.js) as the source of truth
// for task visibility and Stop. It does NOT decide what is allowed
// (cua-harness.js), it does NOT execute steps (cua-executors.js), and it
// does NOT own the driver process lifecycle details (cua-driver-process.js).
//
// Order of operations (register-before-start is the whole point — without
// it, Stop cannot work from the first moment):
//   1. Validate: taskType must be a CUA_TASKS type. Fixed tasks need a
//      window target (request target, else the bridge's pinned target)
//      and a resolved host exe path (for the bounded manifest). The
//      general run_steps task needs neither: it runs the driver in
//      standard mode and resolves a null target to the focused window
//      after start (never a guessed window).
//   2. Create the driver instance (no process started yet).
//   2. Create the driver instance (no process started yet).
//   3. Register the task with the bridge, WITH a real cancel hook that
//      stops the driver. Only then start the driver and run the task.
//   4. Always stop the driver in a finally block (idempotent — the
//      driver's stop() is safe to call twice), then finish the bridge
//      task — unless the user stopped it, in which case the bridge's
//      stopTask owns the final state and the runner must NOT overwrite
//      it (user's stop wins over late runner reports).
//
// Cancel semantics:
//   - User stop (bridge stopTask → cancel hook → driver.stop()): the
//     in-flight driver call rejects, the executor returns 'cancelled',
//     the runner returns 'cancelled' WITHOUT calling finishTask (the
//     bridge is already finalising as 'cancelled').
//   - Driver closed WITHOUT a user stop (crash / unexpected exit): the
//     executor also returns 'cancelled'. The runner keeps that status
//     (driver-closed mid-task = 'cancelled', per the runner contract)
//     but marks it driverClosedUnexpectedly=true and words the reason
//     as unexpected, so no caller mistakes a crash for a user stop —
//     and nothing is blindly retried either way.
//   - Budget expiry and driver refusals (permission_denied,
//     bounded_resource_outside_manifest, ambiguous_window_target,
//     window_target_not_found, session_ended, screenshot_context_missing)
//     come back from the executor as 'failed' and are finished as
//     'failed'. Never retried here.
//
// Needs-user semantics (read this before extending):
//   - When the executor hits a dialog it must not click (unallowlisted),
//     an out-of-scope path, or out-of-bounds pixels, it NEVER performs
//     the action — it returns 'needs-user' (dialog) or 'failed' (path /
//     pixels). The runner forwards a dialog case through the bridge's
//     existing needs-user channel (recordNeedsUser: screenshot travels
//     ONLY on that one user-display event, never in status, progress,
//     or logs) and finishes the bridge task as 'needs-user'.
//   - Resume-on-allow is NOT implemented: a recorded 'allow' decision
//     does not make this runner re-enter and click. The task has
//     stopped; the user handles the dialog in Premiere and re-runs if
//     needed. Adding a one-shot exception resume is a separate, reviewed
//     step (it needs an exception token plumbed through the executor's
//     dialog guard — it must never become a permanent allowlist change).
//
// Single-flight: tasks serialize (the driver contract). One runner
// instance runs at most one task at a time; a second run() while one is
// active fails fast without touching a driver. This is deliberate — two
// bounded drivers clicking the same Premiere window would interleave.
//
// What this module does NOT do (explicitly unimplemented, not faked):
//   - MCP cross-process task reporting is NOT this runner's job: it is
//     lib/cua-task-events.js (launcher watcher) + the @drop-ai/common
//     reporter. Tasks this runner starts are registered with this bridge
//     directly; tasks the MCP process starts are registered by the
//     watcher from <dataDir>/cua-task-events/ files. Since 3.0.43 the
//     MCP tools (cua_run_task etc.) DO start tasks through this runner
//     via the MCP bridge — the channel has a live producer. General
//     run_steps tasks are NOT reported to task-events (that channel is
//     host-scoped: premiere/aftereffects only) — they stay visible via
//     the MCP bridge and cua_list_tasks.
//   - IPC wiring: main.js is NOT modified by this module. To expose
//     runs to the renderer, add a channel in main.js (see the usage note
//     at the bottom of this file) plus a preload entry and a renderer
//     run control that supplies taskType/params/target. Do NOT half-wire
//     a channel with no UI trigger.
//   - Windows validation: there is no Windows machine on this VM. Driver
//     tree richness, list_windows shape, invoke_menu field names, the
//     Enter key name, integrity levels, and CEP window targeting remain
//     pending his-machine validation. Nothing here claims otherwise.
//
// No Electron dependency: fully unit-testable with a fake driver (see
// cua-runner.test.js). Screenshots are never logged, never broadcast in
// status, and never included in progress events or return values.

import fs from 'node:fs';
import { CUA_TASKS } from './cua-harness.js';
import { runCuaTask, resolveOpenAppTarget, runOpenAppTask, runGeneralSteps, resolveFocusedWindow, parseDriverResult } from './cua-executors.js';
import { CuaDriverProcess } from './cua-driver-process.js';
import { isValidWindowTarget } from './cua-ui.js';
import { CUA_HOSTS } from './premiere-detector.js';

const TASK_ID_MAX = 128;

function isTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= TASK_ID_MAX;
}

function defaultDriverFactory({ premiereExePath, sessionLabel, onUnexpectedExit, mode }) {
  // NOTE: premiereExePath here is the TARGET HOST's exe (Premiere or AE).
  // The constructor param keeps its legacy name; the bounded manifest is
  // built from this value, so an AE run is bounded to the AE exe.
  // mode is 'bounded' (fixed tasks, default) or 'standard' (run_steps:
  // no manifest, no host exe needed — see cua-driver-process.js).
  return new CuaDriverProcess({ premiereExePath, sessionLabel, onUnexpectedExit, ...(mode !== undefined ? { mode } : {}) });
}

// Map an executor outcome to a bridge finish status. The executor's
// 'succeeded' becomes the bridge's 'done'; everything else maps 1:1.
function bridgeStatusFor(executorStatus) {
  if (executorStatus === 'succeeded') return 'done';
  if (executorStatus === 'failed') return 'failed';
  if (executorStatus === 'needs-user') return 'needs-user';
  if (executorStatus === 'cancelled') return 'cancelled';
  return 'failed';
}

export function createCuaRunner({
  cuaUi = null,
  premiereExePath = null,
  getPremiereExePath = null,
  getHostExePath = null,
  driverFactory = null,
  taskIdFactory = null,
  // open_app injections (tests): fs/env for app resolution, spawn/alive
  // for the launch itself. Defaults are the real process primitives.
  existsSync = fs.existsSync,
  env = process.env,
  spawnFn = null,
  isAliveFn = null,
} = {}) {
  if (!cuaUi || typeof cuaUi.registerTask !== 'function' || typeof cuaUi.finishTask !== 'function') {
    throw new Error('createCuaRunner requires a CUA UI bridge (createCuaUi())');
  }
  const makeDriver = driverFactory || defaultDriverFactory;
  let taskCounter = 0;
  const makeTaskId =
    taskIdFactory ||
    (() => {
      taskCounter += 1;
      return `cua-${Date.now()}-${taskCounter}`;
    });
  let activeTaskId = null;

  function resolveExePath(host) {
    // Premiere keeps its legacy precedence (explicit path, then fn, then
    // host fn). After Effects has no legacy explicit path — a Premiere
    // exe must never silently become an AE run's manifest exe.
    if (host === 'premiere') {
      if (typeof premiereExePath === 'string' && premiereExePath.length > 0) return premiereExePath;
      try {
        const fromFn = typeof getPremiereExePath === 'function' ? getPremiereExePath() : null;
        if (typeof fromFn === 'string' && fromFn.length > 0) return fromFn;
      } catch {}
    }
    try {
      const fromHost = typeof getHostExePath === 'function' ? getHostExePath(host) : null;
      if (typeof fromHost === 'string' && fromHost.length > 0) return fromHost;
    } catch {}
    return null;
  }

  async function stop(taskId) {
    // The bridge owns Stop: it invokes the registered cancel hook (which
    // stops the driver) and marks the task cancelled. If there is no
    // bridge task, this fails honestly instead of pretending.
    return cuaUi.stopTask(taskId);
  }

  async function run({
    taskId = null,
    taskType,
    target = null,
    host = null,
    params = {},
    planner = null,
    verify = null,
    maxSteps = null,
    maxMs = null,
    windowSize = null,
    sessionLabel = null,
    onProgress = null,
  } = {}) {
    const id = taskId === null || taskId === undefined ? makeTaskId() : taskId;
    const fail = (error) => ({ ok: false, taskId: id, taskType: taskType ?? null, status: 'failed', reason: error, steps: 0 });
    if (!isTaskId(id)) return fail('taskId must be a non-empty string (max 128 chars)');
    if (!taskType || !CUA_TASKS[taskType]) {
      return fail(`unknown task type ${String(taskType)} (expected a CUA_TASKS type)`);
    }
    if (activeTaskId !== null) {
      return fail(`another CUA task is already running (${activeTaskId}) — tasks serialize, stop it first`);
    }
    // open_app resolves its app BEFORE any target/host logic: there is no
    // window yet, so the pinned-target requirement is skipped for this
    // task only, and the driver manifest is built for the launched app.
    let resolvedTarget = null;
    let resolvedHost = null;
    let exePath = null;
    let driverMode = undefined; // undefined = driver default (bounded)
    let openAppResolved = null;
    if (taskType === 'run_steps') {
      // General task: no host, no exe, no pinning. A null target is
      // resolved to the focused window AFTER the driver starts (see
      // runGeneralWithProbe below); an explicit target must already be
      // a valid window target. The driver runs in standard mode.
      if (target !== null && target !== undefined && !isValidWindowTarget(target)) {
        return fail('run_steps target, when supplied, must be a window target {kind:"window", pid, window_id}');
      }
      resolvedTarget = target ?? null;
      resolvedHost = null;
      exePath = null;
      driverMode = 'standard';
    } else if (taskType === 'open_app') {
      if (target !== null && target !== undefined && !isValidWindowTarget(target)) {
        return fail('open_app target, when supplied, must be a window target {kind:"window", pid, window_id}');
      }
      resolvedTarget = target ?? null;
      // The runner's host option counts as the app selector when params
      // carry no appPath/host/appName (the MCP tool passes host as a
      // request field, not a param — the sanitizer forbids it in params).
      const appParams = host && !params.host ? { ...params, host } : params;
      openAppResolved = resolveOpenAppTarget(appParams, {
        hostExe: (h) => {
          const p = resolveExePath(h);
          return p ? { found: true, path: p } : { found: false, path: null };
        },
        existsSync,
        pathEnv: env?.PATH || '',
      });
      if (!openAppResolved.ok) return fail(openAppResolved.error);
      const pinnedHost = typeof cuaUi.getPinnedHost === 'function' ? cuaUi.getPinnedHost() : null;
      resolvedHost = openAppResolved.host ?? host ?? pinnedHost ?? 'premiere';
      if (!CUA_HOSTS.includes(resolvedHost)) {
        return fail(`unknown CUA host ${String(resolvedHost)} (expected one of ${CUA_HOSTS.join(', ')})`);
      }
      exePath = openAppResolved.exePath;
    } else {
      resolvedTarget = target ?? cuaUi.getPinnedTarget();
      if (!isValidWindowTarget(resolvedTarget)) {
        return fail('task target must be a pinned window target {kind:"window", pid, window_id} (pin a Premiere window first)');
      }
      // Host precedence: explicit run host > pinned host > premiere default.
      // An unknown host fails here, before any driver is created.
      const pinnedHost = typeof cuaUi.getPinnedHost === 'function' ? cuaUi.getPinnedHost() : null;
      resolvedHost = host ?? pinnedHost ?? 'premiere';
      if (!CUA_HOSTS.includes(resolvedHost)) {
        return fail(`unknown CUA host ${String(resolvedHost)} (expected one of ${CUA_HOSTS.join(', ')})`);
      }
      exePath = resolveExePath(resolvedHost);
      if (!exePath) {
        const label = resolvedHost === 'aftereffects' ? 'After Effects' : 'Premiere Pro';
        return fail(`${label} executable not detected; cannot start a CUA task.`);
      }
    }

    // Cancel state lives before driver creation: the cancel hook closes
    // over it, and a driver exit callback must never hit a TDZ.
    // (A cancelled outcome with stoppedByUser false IS an unexpected
    // close by definition — no separate flag is needed to tell them apart.)
    let stoppedByUser = false;
    let driver;
    try {
      driver = makeDriver({
        premiereExePath: exePath,
        host: resolvedHost,
        sessionLabel: sessionLabel || `dropai-cua-${id}`,
        ...(driverMode !== undefined ? { mode: driverMode } : {}),
      });
    } catch (err) {
      return fail(`could not create the CUA driver: ${err?.message || String(err)}`);
    }
    if (!driver || typeof driver.start !== 'function' || typeof driver.callTool !== 'function' || typeof driver.stop !== 'function') {
      return fail('driver factory must return {start, callTool, stop}');
    }

    // Cancel hook, registered BEFORE the driver starts. It only stops
    // the driver; the bridge's stopTask owns the final 'cancelled' state.
    const cancel = async () => {
      stoppedByUser = true;
      await driver.stop();
    };
    const registered = cuaUi.registerTask({
      taskId: id,
      taskType,
      target: resolvedTarget,
      host: resolvedHost,
      cancel,
    });
    if (!registered || registered.ok !== true) {
      return fail(registered?.error || `could not register task ${id}`);
    }

    activeTaskId = id;
    const taskDef = CUA_TASKS[taskType];
    const limitSteps = maxSteps ?? taskDef.maxSteps;
    const limitMs = maxMs ?? taskDef.maxMs;
    const emitProgress = (phase, extra = {}) => {
      // Progress events carry step/tool/budget state ONLY — never a
      // screenshot (those travel only on the needs-user event).
      if (typeof onProgress === 'function') {
        try {
          onProgress({ taskId: id, taskType, phase, maxSteps: limitSteps, maxMs: limitMs, ...extra });
        } catch {}
      }
    };
    const bridgeProgress = (info) => {
      emitProgress('act', { step: info.step, tool: info.tool, rung: info.rung });
      try {
        cuaUi.updateTask(id, { step: info.step, detail: `${info.tool} (${info.rung})` });
      } catch {}
    };

    // General-task probe: a null run_steps target resolves to the
    // focused window AFTER the driver starts (the driver must be up to
    // list windows). Ambiguity fails WITH the window list — never a
    // guessed window. Defined here so it closes over the live driver.
    async function runGeneralWithProbe() {
      let generalTarget = resolvedTarget;
      let generalWindow = null;
      if (!generalTarget) {
        let probed;
        try {
          probed = parseDriverResult(await driver.callTool('list_windows', {}));
        } catch (err) {
          return { status: 'failed', reason: `focused-window probe failed: ${err?.message || String(err)}`, steps: 0 };
        }
        const resolved = resolveFocusedWindow(probed);
        if (!resolved.ok) {
          return { status: 'failed', reason: resolved.error, steps: 0, windows: resolved.windows };
        }
        generalTarget = resolved.target;
        generalWindow = resolved.window;
      }
      return runGeneralSteps({
        driver,
        steps: params.steps,
        target: generalTarget,
        window: generalWindow,
        maxSteps: limitSteps,
        maxMs: limitMs,
        windowSize,
        onProgress: bridgeProgress,
      });
    }

    let outcome;
    try {
      emitProgress('start', { step: 0 });
      await driver.start();
      if (stoppedByUser) {
        outcome = { status: 'cancelled', reason: 'stopped by user', steps: 0 };
      } else if (taskType === 'run_steps') {
        outcome = await runGeneralWithProbe();
      } else if (taskType === 'open_app') {
        outcome = await runOpenAppTask({
          driver,
          exePath,
          displayName: openAppResolved.displayName,
          spawnFn,
          isAliveFn,
          maxMs: limitMs,
          onProgress: bridgeProgress,
        });
      } else {
        outcome = await runCuaTask({
          driver,
          taskType,
          target: resolvedTarget,
          params,
          planner,
          verify,
          maxSteps: limitSteps,
          maxMs: limitMs,
          windowSize,
          onProgress: bridgeProgress,
        });
      }
    } catch (err) {
      outcome = stoppedByUser
        ? { status: 'cancelled', reason: 'stopped by user', steps: 0 }
        : { status: 'failed', reason: String(err?.message || err), steps: 0 };
    } finally {
      try {
        await driver.stop();
      } catch {}
      activeTaskId = null;
    }

    // The user's stop owns the final bridge state: never overwrite it
    // with a late runner report.
    if (stoppedByUser) {
      emitProgress('finish', { status: 'cancelled', reason: 'stopped by user' });
      return { ok: false, taskId: id, taskType, status: 'cancelled', reason: 'stopped by user', steps: outcome?.steps ?? 0 };
    }

    if (outcome.status === 'needs-user') {
      // Forward through the bridge's needs-user channel. The screenshot
      // goes ONLY to recordNeedsUser (one user-display event); it is
      // never stored on the task, never in status, never returned here.
      const dialog = outcome.dialog || {};
      const question =
        `Automation stopped: dialog "${dialog.title ?? 'unknown'}" (button "${dialog.button ?? 'unknown'}") ` +
        `is not in the automation allowlist, so it was NOT clicked. ` +
        `Handle it in Premiere yourself, then re-run the task if needed.`;
      try {
        cuaUi.recordNeedsUser({
          taskId: id,
          kind: 'dialog',
          question,
          screenshot: outcome.screenshot ?? '',
        });
      } catch {}
      try {
        cuaUi.finishTask(id, { status: 'needs-user', reason: outcome.reason || 'dialog requires user decision' });
      } catch {}
      emitProgress('finish', { status: 'needs-user', reason: outcome.reason || 'dialog requires user decision', steps: outcome.steps ?? 0 });
      return {
        ok: false,
        taskId: id,
        taskType,
        status: 'needs-user',
        reason: outcome.reason || 'dialog requires user decision',
        steps: outcome.steps ?? 0,
        dialog: { title: dialog.title ?? null, button: dialog.button ?? null },
      };
    }

    if (outcome.status === 'cancelled') {
      // Driver closed without a user stop: keep 'cancelled' per contract,
      // but say so plainly and flag it — a crash is not a user stop, and
      // nothing here retries it.
      const reason = 'driver closed unexpectedly mid-task (treated as cancelled — check Premiere state before retrying)';
      try {
        cuaUi.finishTask(id, { status: 'cancelled', reason });
      } catch {}
      emitProgress('finish', { status: 'cancelled', reason, steps: outcome.steps ?? 0 });
      return {
        ok: false,
        taskId: id,
        taskType,
        status: 'cancelled',
        reason,
        steps: outcome.steps ?? 0,
        driverClosedUnexpectedly: true,
      };
    }

    const status = bridgeStatusFor(outcome.status);
    const reason = outcome.reason || (status === 'done' ? 'task completed' : 'task failed');
    try {
      cuaUi.finishTask(id, { status, reason });
    } catch {}
    emitProgress('finish', { status, reason, steps: outcome.steps ?? 0 });
    // open_app extras (launched/pid/windowVerified/...) pass through so
    // callers can tell "app running, window seen" from "app running,
    // window not observed" — the runner never invents a window.
    const openAppExtras = taskType === 'open_app' && outcome && typeof outcome === 'object'
      ? {
          ...(outcome.launched !== undefined ? { launched: outcome.launched } : {}),
          ...(outcome.pid !== undefined ? { pid: outcome.pid } : {}),
          ...(outcome.windowVerified !== undefined ? { windowVerified: outcome.windowVerified } : {}),
          ...(outcome.window !== undefined ? { window: outcome.window } : {}),
          ...(outcome.exePath !== undefined ? { exePath: outcome.exePath } : {}),
          ...(outcome.displayName !== undefined ? { displayName: outcome.displayName } : {}),
          ...(outcome.note !== undefined ? { note: outcome.note } : {}),
        }
      : {};
    // General-task extras pass through so callers can render step
    // effects + observations. Observations carry screenshot strings in
    // memory — the MCP tool layer converts them to image blocks and
    // the IPC layer strips them; they never reach logs or task-events.
    const generalExtras = taskType === 'run_steps' && outcome && typeof outcome === 'object'
      ? {
          ...(outcome.stepResults !== undefined ? { stepResults: outcome.stepResults } : {}),
          ...(outcome.observations !== undefined ? { observations: outcome.observations } : {}),
          ...(outcome.lastObservation !== undefined ? { lastObservation: outcome.lastObservation } : {}),
          ...(outcome.windows !== undefined ? { windows: outcome.windows } : {}),
        }
      : {};
    return {
      ok: status === 'done',
      taskId: id,
      taskType,
      status,
      reason,
      steps: outcome.steps ?? 0,
      ...openAppExtras,
      ...generalExtras,
    };
  }

  return { run, stop };
}

// ---- main.js wiring (LANDED — Track 1a) -------------------------------------
// main.js now creates the runner exactly as sketched above, plus ONE new
// IPC channel ('dropai:cuaRunTask', see lib/cua-run-ipc.js) + a preload
// entry + a renderer run control that supplies taskType, params
// (taught cut pixels / approved dirs — never guessed), and the pinned
// target. The runner is still callable from main-process code directly.
