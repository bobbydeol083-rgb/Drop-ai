// Drop AI — MCP tools for CUA (on-screen automation), backend-only.
// Copyright by Dork Industry.
//
// CUA is a BACKEND tool, not a user interface: when an LLM connects via
// MCP it discovers CUA here, in tools/list, and drives the PC through
// these four tools. There is no UI card anymore (removed 2026-10-24);
// driver status that used to live on the card now lives in cua_status.
//
// Tools:
//   cua_status     — driver install, host app detection, running tasks.
//   cua_run_task   — run one task (fixed types + general run_steps) to completion.
//   cua_observe    — current screenshot + accessibility tree for a window.
//   cua_stop_task  — stop a running task (user stop wins).
//   cua_list_tasks — tasks known to this process + task-events channel.
//
// The runner engine is the launcher's (resolved by cua-engine.js) — it
// is NOT duplicated here, so the safety rails are the same ones the
// launcher used: step/time budgets, single-flight, audit log, user stop
// wins, driver stopped in finally. Fixed tasks keep their bounded
// manifest, host pinning, and dialog allowlist. General run_steps tasks
// (boss decision 2026-10-24: open CUA up — any task on the whole PC)
// run the driver in its default standard mode with NO host pinning and
// NO dialog allowlist — the calling LLM decides what to do, and the
// result reports what was done. needs-user ends a FIXED task with a
// structured result; resume-on-allow is NOT implemented (the task stops
// — handle the dialog and re-run). There is no needs-user gate for
// run_steps: ambiguous targets fail with the window list instead.
//
// Observations: the driver's observation payloads reach the CALLING LLM
// through tool results — on needs-user, the dialog screenshot travels as
// an image block in that tool result (memory only, consumed on use),
// and run_steps / cua_observe observations travel the same way.
// Screenshots and tree dumps are NEVER written to logs or files: the
// audit path redacts them, task-events rejects them, and this module
// logs only taskId/type/status/steps.
//
// Process model: the HTTP server builds a fresh McpServer per request,
// so the bridge + runner live in a process-wide shared context —
// otherwise cua_stop_task / cua_list_tasks in a later request could not
// see a task started by an earlier one, and single-flight would not
// hold across requests. Tests pass an explicit context instead.

import { execFile } from 'node:child_process';
import { z } from 'zod';
import { getDropAiDataDir } from '@drop-ai/common';
import {
  createCuaTaskReporter,
  readCuaTaskEvents,
  getCuaTaskEventsDir,
} from '@drop-ai/common/cua-task-events.js';
import { textEnvelope, errorEnvelope } from './envelopes.js';
import { resolveCuaEngine } from './cua-engine.js';
import { detectMcpCuaDriver } from './cua-detect.js';
import { createMcpCuaBridge } from './cua-bridge.js';

function log(...args) {
  // stdout is the MCP protocol channel — diagnostics go to stderr only.
  console.error('[cua-tools]', ...args);
}

// Engine resolution runs once at import (dynamic imports are local and
// fast). A failure here must never crash boot: the tools still register
// and report engine-unavailable honestly.
let ENGINE = null;
let ENGINE_ERROR = null;
try {
  const resolved = await resolveCuaEngine();
  if (resolved.ok) ENGINE = resolved.engine;
  else ENGINE_ERROR = resolved.error;
} catch (err) {
  ENGINE_ERROR = err?.message || String(err);
}

const PROBE_SESSION_LABEL = 'dropai-mcp-window-probe';

function mimeForScreenshot(shot) {
  if (typeof shot !== 'string') return { mimeType: 'image/png', data: '' };
  const dataUrl = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(shot);
  if (dataUrl) return { mimeType: dataUrl[1], data: dataUrl[2] };
  if (shot.startsWith('iVBOR')) return { mimeType: 'image/png', data: shot };
  if (shot.startsWith('/9j/')) return { mimeType: 'image/jpeg', data: shot };
  return { mimeType: 'image/png', data: shot };
}

function defaultVersionProbe(driverPath) {
  return new Promise((resolve) => {
    execFile(driverPath, ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const text = String(stdout || '').trim();
      resolve(text.length > 0 ? text.slice(0, 200) : null);
    });
  });
}

/**
 * Build a CUA context: bridge + runner + reporting. deps override every
 * seam for tests (engine, dataDir, driverFactory, runnerOpts, detectOpts,
 * versionProbe). The runner's host exe resolution defaults to the
 * launcher's detector; runnerOpts.getHostExePath overrides it.
 */
export function createCuaContext(deps = {}) {
  const engine = deps.engine || ENGINE;
  const engineError = deps.engine ? null : ENGINE_ERROR;
  const dataDir = deps.dataDir || null;
  const reporter = dataDir && engine
    ? createCuaTaskReporter({ dataDir })
    : null;
  const bridge = deps.bridge || createMcpCuaBridge({ reporter });
  const runnerOpts = deps.runnerOpts || {};
  const driverFactory = deps.driverFactory || (engine
    ? ({ premiereExePath, sessionLabel, mode }) => new engine.CuaDriverProcess({ premiereExePath, sessionLabel, ...(mode !== undefined ? { mode } : {}) })
    : null);
  const getHostExePath = runnerOpts.getHostExePath || (engine
    ? (host) => {
      try {
        return engine.detectHost(host).path;
      } catch {
        return null;
      }
    }
    : null);
  const runner = engine && driverFactory
    ? engine.createCuaRunner({
      cuaUi: bridge,
      getPremiereExePath: () => getHostExePath('premiere'),
      getHostExePath,
      driverFactory,
      ...(runnerOpts.spawnFn ? { spawnFn: runnerOpts.spawnFn } : {}),
      ...(runnerOpts.isAliveFn ? { isAliveFn: runnerOpts.isAliveFn } : {}),
      ...(runnerOpts.existsSync ? { existsSync: runnerOpts.existsSync } : {}),
      ...(runnerOpts.env ? { env: runnerOpts.env } : {}),
    })
    : null;
  return {
    engine,
    engineError,
    bridge,
    runner,
    driverFactory,
    getHostExePath,
    dataDir,
    detectOpts: deps.detectOpts || {},
    versionProbe: deps.versionProbe === undefined ? defaultVersionProbe : deps.versionProbe,
  };
}

let SHARED_CONTEXT = null;

/** Shared process-wide context (HTTP per-request servers share it). */
export function getSharedCuaContext(deps = {}) {
  if (deps.context) return deps.context;
  if (!SHARED_CONTEXT) SHARED_CONTEXT = createCuaContext(deps);
  return SHARED_CONTEXT;
}

function hostDetection(engine) {
  const out = {};
  for (const host of ['premiere', 'aftereffects']) {
    try {
      const found = engine.detectHost(host);
      out[host] = { found: found.found, path: found.path, version: found.version };
    } catch {
      out[host] = { found: false, path: null, version: null };
    }
  }
  return out;
}

/** Short-lived driver probe: list top-level windows, always stop after. */
async function probeWindows(ctx, host) {
  const exePath = ctx.getHostExePath ? ctx.getHostExePath(host) : null;
  if (!exePath) {
    return { ok: false, error: `${host === 'aftereffects' ? 'After Effects' : 'Premiere Pro'} executable not detected; cannot list windows.` };
  }
  if (!ctx.driverFactory) return { ok: false, error: 'CUA driver factory unavailable' };
  let driver = null;
  try {
    driver = ctx.driverFactory({ premiereExePath: exePath, sessionLabel: PROBE_SESSION_LABEL });
    await driver.start();
    const raw = await driver.callTool('list_windows', {});
    const parsed = ctx.engine.parseDriverResult(raw);
    if (parsed && (parsed.isError === true || typeof parsed.error === 'string')) {
      return { ok: false, error: parsed.error || 'window probe refused by the driver' };
    }
    return { ok: true, windows: ctx.engine.normalizeProbeWindows(parsed) };
  } catch (err) {
    return { ok: false, error: err?.message || 'window probe failed' };
  } finally {
    if (driver) {
      try {
        await driver.stop();
      } catch { /* probe cleanup is best-effort */ }
    }
  }
}

function titleMatchesHost(title, host) {
  if (host === 'aftereffects') return /after effects/i.test(title || '');
  return /premiere/i.test(title || '');
}

/** Short-lived standard-mode driver probe: list windows, always stop after. No host exe needed (general tasks). */
async function probeWindowsGeneral(ctx) {
  if (!ctx.driverFactory) return { ok: false, error: 'CUA driver factory unavailable' };
  let driver = null;
  try {
    driver = ctx.driverFactory({ premiereExePath: null, sessionLabel: PROBE_SESSION_LABEL, mode: 'standard' });
    await driver.start();
    const raw = await driver.callTool('list_windows', {});
    const parsed = ctx.engine.parseDriverResult(raw);
    if (parsed && (parsed.isError === true || typeof parsed.error === 'string')) {
      return { ok: false, error: parsed.error || 'window probe refused by the driver' };
    }
    return { ok: true, windows: ctx.engine.normalizeProbeWindows(parsed), raw: parsed };
  } catch (err) {
    return { ok: false, error: err?.message || 'window probe failed' };
  } finally {
    if (driver) {
      try {
        await driver.stop();
      } catch { /* probe cleanup is best-effort */ }
    }
  }
}

function stripObservationForText(obs) {
  if (!obs || typeof obs !== 'object') return obs;
  if (typeof obs.screenshot !== 'string' || obs.screenshot.length === 0) return obs;
  const { screenshot, ...rest } = obs;
  return { ...rest, screenshot: '[screenshot attached as image block]' };
}

// Build a run_steps tool result: JSON text WITHOUT screenshot bytes,
// plus one image block per distinct observation screenshot (explicit
// observe steps + the final observation; a failed run's last observation
// is included too when it carries a screenshot).
function generalResultEnvelope(result) {
  const { observations, lastObservation, ...rest } = result;
  const shots = [];
  const pushShot = (shot) => {
    if (typeof shot === 'string' && shot.length > 0 && !shots.includes(shot)) shots.push(shot);
  };
  if (Array.isArray(observations)) {
    for (const obs of observations) pushShot(obs?.screenshot);
  }
  pushShot(lastObservation?.screenshot);
  const content = [{
    type: 'text',
    text: JSON.stringify({
      ...rest,
      observations: Array.isArray(observations) ? observations.map(stripObservationForText) : observations,
      lastObservation: lastObservation ? stripObservationForText(lastObservation) : lastObservation,
    }),
  }];
  for (const shot of shots) {
    const { mimeType, data } = mimeForScreenshot(shot);
    content.push({ type: 'image', data, mimeType });
  }
  return { content };
}

function isValidWindowTargetShape(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  if (target.kind !== undefined && target.kind !== 'window') return false;
  if (!Number.isInteger(target.pid) || target.pid <= 0) return false;
  const wid = target.window_id;
  if (typeof wid === 'string') return wid.length > 0;
  if (typeof wid === 'number') return Number.isFinite(wid);
  return false;
}

/**
 * Auto-resolve a window target for non-open_app tasks: probe, then use
 * the single window whose title matches the host. Anything else fails
 * WITH the window list, so the LLM can pick explicitly — never guessed.
 */
async function autoResolveTarget(ctx, host) {
  const probed = await probeWindows(ctx, host);
  if (!probed.ok) return probed;
  const matches = probed.windows.filter((w) => titleMatchesHost(w.title, host));
  if (matches.length === 1) {
    const w = matches[0];
    if (!w.pid || w.window_id === null) {
      return { ok: false, error: 'matched window has no usable pid/window_id', windows: probed.windows };
    }
    return { ok: true, target: { kind: 'window', pid: w.pid, window_id: w.window_id }, windows: probed.windows };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `multiple ${host} windows found — pass an explicit target {pid, window_id} from this list`,
      windows: probed.windows,
    };
  }
  return {
    ok: false,
    error: `no ${host} window found — open the app first (open_app) or pass an explicit target`,
    windows: probed.windows,
  };
}

const windowTargetSchema = z.object({
  kind: z.literal('window').optional(),
  pid: z.number().int().positive(),
  window_id: z.union([z.string().min(1), z.number()]),
});

/**
 * Register the four CUA tools on an McpServer instance. Follows the
 * existing register*Tools(server, relayClient, deps) pattern; relayClient
 * is unused (CUA does not go through the panel relay).
 */
export function registerCuaTools(server, relayClient, deps = {}) {
  void relayClient;
  const ctx = getSharedCuaContext(deps);

  server.registerTool(
    'cua_status',
    {
      description:
        'Check CUA (on-screen automation) availability on this machine: whether the CUA driver binary is installed and where, whether Premiere Pro / After Effects are detected, and which CUA tasks are currently running. CUA is a backend tool — an LLM drives the PC through the cua_* tools, not through a user interface. This tool starts no driver and takes no action.',
      inputSchema: {},
    },
    async () => {
      try {
        if (!ctx.engine) return errorEnvelope(`CUA engine unavailable: ${ctx.engineError || 'unknown error'}`);
        const driver = detectMcpCuaDriver(ctx.detectOpts);
        let driverVersion = null;
        if (driver.found && typeof ctx.versionProbe === 'function') {
          try {
            driverVersion = await ctx.versionProbe(driver.path);
          } catch {
            driverVersion = null;
          }
        }
        const running = ctx.bridge.getStatus().tasks.filter((t) => t.status === 'running');
        return textEnvelope({
          engineAvailable: true,
          driver,
          driverVersion,
          hosts: hostDetection(ctx.engine),
          runningTasks: running,
          pinnedWindow: null,
          pinnedNote: 'Window pinning lives in launcher-process memory and is not shared with MCP; pass target explicitly to cua_run_task, or omit it for auto-resolution.',
        });
      } catch (err) {
        return errorEnvelope(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'cua_run_task',
    {
      description:
        'Run one CUA automation task on this PC to completion (backend tool — no UI). GENERAL (open): run_steps — execute an ordered steps array on ANY window on the whole PC. Step kinds: click (element_token preferred, x/y fallback), drag, type, key, menu, wait, observe. General CUA can click and type anywhere on the desktop, including system dialogs, other apps, and settings — the calling LLM is responsible for what it does. For run_steps, target is a window {pid, window_id}, or omit it to act on the currently focused window (exactly one focused window must be identifiable, otherwise the window list is returned and you must pick one); do NOT pass host for run_steps. The result reports every step (tool, target, effect) plus observations (tree + screenshot as image blocks) so you can loop observe → decide → act. There is no needs-user gate for run_steps: ambiguous targets fail with the window list instead. FIXED tasks (unchanged, keep their gates): dismiss-known-dialog (clicks ONLY an allowlisted dialog title/button — anything else ends needs-user), drag-transition (requires a taught cut pixel destX/destY + handlesOk=true), install-mogrt (menu → file picker for a .mogrt under allowedDirs), pick-file (type a path under allowedDirs into a picker), open_app (alias: launch_app — launch an app by absolute appPath, host premiere/aftereffects, or appName, then verify its window). For fixed tasks, omit target to auto-resolve (exactly one matching host window must exist, otherwise the window list is returned and you must pick one). Rails that REMAIN for all tasks: step/time budgets (run_steps default 50 steps / 300s, overridable), single-flight, audit log, user stop wins, driver stopped in finally. A fixed task that hits a dialog it must not click ends with status needs-user plus the dialog screenshot — resume-on-allow is NOT implemented: handle the dialog yourself and re-run. Never invent pixels, paths, window ids, or approved directories.',
      inputSchema: {
        taskType: z.string().min(1).describe('Task type: run_steps for general work, or a fixed type (launch_app is accepted as an alias for open_app).'),
        target: windowTargetSchema.optional().describe('Window target. Omit for auto-resolution (fixed tasks) or focused-window resolution (run_steps); omit for open_app (no window exists yet).'),
        host: z.enum(['premiere', 'aftereffects']).optional().describe('Host app for fixed tasks. Defaults to premiere. Do NOT pass for run_steps.'),
        params: z.record(z.string(), z.unknown()).optional().describe('Task params (whitelisted per task type; unknown keys are rejected, never ignored). For run_steps, params.steps is the steps array.'),
        maxSteps: z.number().int().positive().optional().describe('Override the task step budget.'),
        maxMs: z.number().int().positive().optional().describe('Override the task time budget in ms.'),
      },
    },
    async (args) => {
      try {
        if (!ctx.engine) return errorEnvelope(`CUA engine unavailable: ${ctx.engineError || 'unknown error'}`);
        if (!ctx.runner) return errorEnvelope('CUA runner unavailable (no driver factory)');
        const clean = ctx.engine.sanitizeCuaRunRequest({
          taskType: args.taskType,
          params: args.params ?? {},
          target: args.target ?? null,
          ...(args.host !== undefined ? { host: args.host } : {}),
        });
        if (!clean.ok) return errorEnvelope(clean.error);
        const isGeneral = clean.taskType === 'run_steps';
        // General tasks have no host app: the runner ignores host for
        // them, and the sanitizer already rejected a supplied host.
        const host = isGeneral ? undefined : (clean.host ?? 'premiere');
        let target = clean.target;
        if (target === null && !isGeneral && clean.taskType !== 'open_app') {
          const resolved = await autoResolveTarget(ctx, host);
          if (!resolved.ok) {
            return textEnvelope({
              ok: false, taskType: clean.taskType, status: 'failed',
              reason: resolved.error, windows: resolved.windows || [],
            });
          }
          target = resolved.target;
        }
        const result = await ctx.runner.run({
          taskType: clean.taskType,
          params: clean.params,
          target,
          ...(host !== undefined ? { host } : {}),
          ...(args.maxSteps !== undefined ? { maxSteps: args.maxSteps } : {}),
          ...(args.maxMs !== undefined ? { maxMs: args.maxMs } : {}),
        });
        log(`run ${clean.taskType} -> ${result.status} (task ${result.taskId}, ${result.steps ?? 0} steps)`);
        if (result.status === 'needs-user') {
          // Screenshot travels ONLY here, in this tool result, to the
          // calling LLM — memory only, consumed on use, never logged.
          const shot = ctx.bridge.takeNeedsUserScreenshot(result.taskId);
          const content = [{ type: 'text', text: JSON.stringify({
            ...result,
            note: 'Task ended in needs-user state; resume-on-allow is NOT implemented. Handle the dialog yourself, then re-run the task if needed.',
          }) }];
          if (shot) {
            const { mimeType, data } = mimeForScreenshot(shot);
            content.push({ type: 'image', data, mimeType });
          }
          return { content };
        }
        if (isGeneral) return generalResultEnvelope(result);
        return textEnvelope(result);
      } catch (err) {
        return errorEnvelope(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'cua_observe',
    {
      description:
        'Observe the current screen state for CUA looping (backend tool): returns the accessibility tree + screenshot for a window, so the calling LLM can decide the next action. Pass target {pid, window_id}, or omit it to observe the currently focused window — the result names that window (title/pid/window_id), and if focus cannot be identified unambiguously it fails WITH the full window list so you can pick explicitly. General observation: any window on the desktop can be observed, including system dialogs, other apps, and settings — the calling LLM is responsible for what it does with it. Screenshots travel as image blocks in this result (memory only, never logged or stored). This tool starts a short-lived driver and stops it afterwards; it takes no action on the screen.',
      inputSchema: {
        target: windowTargetSchema.optional().describe('Window target. Omit to observe the currently focused window.'),
      },
    },
    async (args) => {
      try {
        if (!ctx.engine) return errorEnvelope(`CUA engine unavailable: ${ctx.engineError || 'unknown error'}`);
        if (!ctx.driverFactory) return errorEnvelope('CUA driver factory unavailable');
        let target = null;
        if (args.target !== undefined && args.target !== null) {
          if (!isValidWindowTargetShape(args.target)) {
            return errorEnvelope('target must be a window target {pid, window_id}');
          }
          target = { kind: 'window', pid: args.target.pid, window_id: args.target.window_id };
        }
        let windowName = null;
        let driver = null;
        try {
          driver = ctx.driverFactory({ premiereExePath: null, sessionLabel: 'dropai-mcp-observe', mode: 'standard' });
          await driver.start();
          if (!target) {
            const rawList = await driver.callTool('list_windows', {});
            const parsedList = ctx.engine.parseDriverResult(rawList);
            if (parsedList && (parsedList.isError === true || typeof parsedList.error === 'string')) {
              return errorEnvelope(parsedList.error || 'window probe refused by the driver');
            }
            const resolved = ctx.engine.resolveFocusedWindow(parsedList);
            if (!resolved.ok) {
              return textEnvelope({ ok: false, reason: resolved.error, windows: resolved.windows || [] });
            }
            target = resolved.target;
            windowName = resolved.window;
          }
          const rawState = await driver.callTool('get_window_state', { target, include_screenshot: true });
          const state = ctx.engine.parseDriverResult(rawState);
          if (state && (state.isError === true || typeof state.error === 'string')) {
            return errorEnvelope(state.error || 'window observation refused by the driver');
          }
          const shot = typeof state?.screenshot === 'string' ? state.screenshot : null;
          const observation = {
            target,
            window: windowName || {
              title: (state && (state.window_title || state.title)) ? String(state.window_title || state.title) : null,
              pid: target.pid,
              window_id: target.window_id,
            },
            elements: Array.isArray(state?.elements) ? state.elements : [],
            degraded: state?.degraded === true,
            screenshot: shot ? '[screenshot attached as image block]' : null,
          };
          const content = [{ type: 'text', text: JSON.stringify({ ok: true, observation }) }];
          if (shot) {
            const { mimeType, data } = mimeForScreenshot(shot);
            content.push({ type: 'image', data, mimeType });
          }
          return { content };
        } finally {
          if (driver) {
            try {
              await driver.stop();
            } catch { /* observe cleanup is best-effort */ }
          }
        }
      } catch (err) {
        return errorEnvelope(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'cua_stop_task',
    {
      description:
        'Stop a running CUA task by taskId (backend tool). The user stop wins over late runner reports: a stopped task stays cancelled even if its runner later reports completion.',
      inputSchema: {
        taskId: z.string().min(1).describe('Task id from cua_run_task or cua_list_tasks.'),
      },
    },
    async (args) => {
      try {
        if (!ctx.engine) return errorEnvelope(`CUA engine unavailable: ${ctx.engineError || 'unknown error'}`);
        if (!ctx.runner) return errorEnvelope('CUA runner unavailable');
        const result = await ctx.runner.stop(args.taskId);
        log(`stop ${args.taskId} -> ${result.ok ? 'ok' : 'error'}`);
        return textEnvelope(result);
      } catch (err) {
        return errorEnvelope(err?.message || String(err));
      }
    },
  );

  server.registerTool(
    'cua_list_tasks',
    {
      description:
        'List CUA tasks known to this MCP process (running + finished) plus tasks reported through the task-events channel (backend tool). Light status only — never screenshots.',
      inputSchema: {},
    },
    async () => {
      try {
        if (!ctx.engine) return errorEnvelope(`CUA engine unavailable: ${ctx.engineError || 'unknown error'}`);
        const bridgeTasks = ctx.bridge.listTasks();
        const byId = new Map(bridgeTasks.map((t) => [t.taskId, t]));
        if (ctx.dataDir) {
          try {
            const { events } = readCuaTaskEvents(getCuaTaskEventsDir(ctx.dataDir));
            for (const event of events) {
              if (!byId.has(event.taskId)) {
                byId.set(event.taskId, {
                  taskId: event.taskId, taskType: event.taskType, host: event.host,
                  status: event.status, step: event.step, detail: event.detail,
                  reason: event.reason, source: 'task-events',
                });
              }
            }
          } catch { /* events dir is best-effort */ }
        }
        return textEnvelope({ tasks: [...byId.values()] });
      } catch (err) {
        return errorEnvelope(err?.message || String(err));
      }
    },
  );

  return ctx;
}
