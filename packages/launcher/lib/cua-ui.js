// Drop AI — CUA launcher UI bridge.
// Copyright by Dork Industry.
//
// Launcher-side state + IPC for on-screen automation (CUA) visibility and
// control. This module is the UI side only: it does NOT run CUA tasks by
// itself, it does NOT talk to the MCP server process, and it does NOT
// decide whether an automation step is allowed (that is cua-harness.js).
//
// What it owns:
//  - the pinned Premiere window target (IN-MEMORY ONLY — pids and window
//    ids are per-session, so a pinned target is never persisted to disk;
//    after a Premiere restart the user re-pins with Detect windows),
//  - the registry of CUA tasks running in THIS process. Task runners call
//    registerTask / updateTask / finishTask. A task the user stopped stays
//    cancelled even if its runner later reports completion — the user's
//    stop wins over a late runner report.
//  - needs-user requests. A task that hits a case it must not decide alone
//    (an unallowlisted dialog, an ambiguous window) records a request with
//    its screenshot; the launcher UI shows the screenshot + question and
//    the user's decision is stored on the request for the runner (and the
//    agent) to act on. A decision is a PER-REQUEST exception, NOT a
//    permanent change to the task allowlists in cua-harness.js — those
//    change only through code review.
//  - a read-only window probe (listWindows): start a short-lived bounded
//    driver, list top-level windows, always stop the driver again. No
//    orphan, no task state, no desktop capture.
//
// Boundaries (do not widen without a design review):
//  - Targets are WINDOW ONLY (never desktop, never get_desktop_state).
//    pinTarget rejects anything else.
//  - Screenshots are for USER display only. This module never logs them,
//    never sends them anywhere, and never includes them in the light
//    status broadcast — they travel only on the needs-user event, once.
//  - Tasks running in another process (e.g. the MCP server) become visible
//    here through the file channel in lib/cua-task-events.js: the MCP
//    reporter writes <dataDir>/cua-task-events/<taskId>.json, the launcher
//    watcher registers it here WITH a cancel hook (UI Stop writes the
//    stop file the MCP runner polls). The Stop button cancels any
//    bridge-registered task; it still cannot stop a task this process
//    never registered — that case is reported honestly, never faked.
//  - A task is stoppable from the UI only if its runner registered a
//    cancel hook (e.g. () => driver.stop()). Without one, stopTask says
//    so honestly instead of marking a still-running task cancelled.

import { CuaDriverProcess } from './cua-driver-process.js';
import { parseDriverResult } from './cua-executors.js';
import { CUA_HOSTS } from './premiere-detector.js';

export const CUA_STATUS_CHANNEL = 'dropai:cuaStatus';
export const CUA_NEEDS_USER_CHANNEL = 'dropai:cuaNeedsUser';

const PROBE_SESSION_LABEL = 'dropai-window-probe';
const TASK_ID_MAX = 128;
const QUESTION_MAX = 1000;
const DETAIL_MAX = 500;

// Screenshot bytes arrive as base64 (see parseImageSize in cua-executors.js).
// Detect the container from its magic so the renderer can use the data URL
// directly without guessing. An already-formed data URL passes through.
export function screenshotToDataUrl(screenshot) {
  if (typeof screenshot !== 'string' || screenshot.length === 0) return null;
  if (screenshot.startsWith('data:image/')) return screenshot;
  if (screenshot.startsWith('iVBOR')) return `data:image/png;base64,${screenshot}`;
  if (screenshot.startsWith('/9j/')) return `data:image/jpeg;base64,${screenshot}`;
  return `data:image/png;base64,${screenshot}`;
}

export function isValidWindowTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  if (target.kind !== 'window') return false;
  if (!Number.isInteger(target.pid) || target.pid <= 0) return false;
  const wid = target.window_id;
  if (typeof wid === 'string') return wid.length > 0 && wid.length <= 256;
  if (typeof wid === 'number') return Number.isFinite(wid);
  return false;
}

function isPlainTargetObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function clampTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= TASK_ID_MAX
    ? value
    : null;
}

// Defensive read of a list_windows result. The exact list_windows shape is
// unconfirmed until it is observed on a real machine, so entries are read
// through several field names and only entries with at least a pid or a
// window_id survive (an entry with neither cannot be pinned or acted on).
function normalizeWindows(parsed) {
  const list = Array.isArray(parsed) ? parsed : parsed?.windows;
  if (!Array.isArray(list)) return { windows: [], shapeUnknown: true, hadData: parsed != null };
  const windows = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const title =
      typeof entry.title === 'string' ? entry.title :
      typeof entry.name === 'string' ? entry.name :
      typeof entry.label === 'string' ? entry.label : '';
    const pid = Number.isInteger(entry.pid) && entry.pid > 0 ? entry.pid : null;
    const windowId =
      (typeof entry.window_id === 'string' && entry.window_id.length > 0) ? entry.window_id :
      (typeof entry.window_id === 'number' && Number.isFinite(entry.window_id)) ? entry.window_id :
      (typeof entry.id === 'string' && entry.id.length > 0) ? entry.id : null;
    if (pid === null && windowId === null) continue;
    windows.push({ title, pid, window_id: windowId });
  }
  return { windows, shapeUnknown: false, hadData: true };
}

export function createCuaUi({
  broadcast = () => {},
  getPremiereExePath = () => null,
  getHostExePath = null,
  driverFactory = null,
} = {}) {
  const makeDriver =
    driverFactory ||
    (({ premiereExePath, sessionLabel }) =>
      new CuaDriverProcess({ premiereExePath, sessionLabel }));

  const tasks = new Map();
  const needsUser = new Map();
  let pinnedTarget = null;
  // The pinned target's host is tracked SEPARATELY from the target shape,
  // so {kind, pid, window_id} stays byte-identical to before (existing
  // callers and tests deep-compare it). 'premiere' is the default; an AE
  // pin sets 'aftereffects', and the runner resolves that host's exe.
  let pinnedHost = null;
  let needsCounter = 0;
  let ipcRegistered = false;

  function lightTask(task) {
    return {
      taskId: task.taskId,
      taskType: task.taskType,
      host: task.host || 'premiere',
      status: task.status,
      step: task.step,
      detail: task.detail,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      reason: task.reason,
    };
  }

  function emitStatus() {
    try {
      broadcast(CUA_STATUS_CHANNEL, getStatus());
    } catch {
      // A dead renderer must never break task bookkeeping.
    }
  }

  function getStatus() {
    return {
      tasks: [...tasks.values()].map(lightTask),
      pinnedTarget: pinnedTarget ? { ...pinnedTarget } : null,
      pinnedHost,
      pendingNeedsUser: [...needsUser.values()]
        .filter((r) => r.decision === null)
        .map((r) => ({ requestId: r.requestId, taskId: r.taskId, kind: r.kind, question: r.question })),
    };
  }

  function getPinnedTarget() {
    return pinnedTarget ? { ...pinnedTarget } : null;
  }

  function getPinnedHost() {
    return pinnedHost;
  }

  function pinTarget(target) {
    if (!isValidWindowTarget(target)) {
      return { ok: false, error: 'pin target must be a window target {kind:"window", pid, window_id}' };
    }
    const host = target.host === undefined || target.host === null ? 'premiere' : target.host;
    if (!CUA_HOSTS.includes(host)) {
      return { ok: false, error: `pin target host must be one of ${CUA_HOSTS.join(', ')}` };
    }
    pinnedTarget = { kind: 'window', pid: target.pid, window_id: target.window_id };
    pinnedHost = host;
    emitStatus();
    return { ok: true, pinnedTarget: { ...pinnedTarget }, pinnedHost };
  }

  function clearTarget() {
    pinnedTarget = null;
    pinnedHost = null;
    emitStatus();
    return { ok: true };
  }

  // cancel (optional but required for UI stoppability): () => Promise|void,
  // e.g. () => driver.stop(). Runners that omit it produce tasks the Stop
  // button honestly cannot stop (see stopTask).
  function registerTask({ taskId, taskType, target = null, host = null, cancel = null } = {}) {
    const id = clampTaskId(taskId);
    if (!id) return { ok: false, error: 'taskId must be a non-empty string' };
    if (typeof taskType !== 'string' || taskType.length === 0) {
      return { ok: false, error: 'taskType must be a non-empty string' };
    }
    if (target !== null && !isValidWindowTarget(target)) {
      return { ok: false, error: 'task target must be a window target or null' };
    }
    const taskHost = host === undefined || host === null ? 'premiere' : host;
    if (!CUA_HOSTS.includes(taskHost)) {
      return { ok: false, error: `task host must be one of ${CUA_HOSTS.join(', ')}` };
    }
    const existing = tasks.get(id);
    if (existing && (existing.status === 'running' || existing.status === 'cancelling')) {
      return { ok: false, error: `task ${id} is already running` };
    }
    tasks.set(id, {
      taskId: id,
      taskType,
      host: taskHost,
      target: target ? { ...target } : null,
      status: 'running',
      step: 0,
      detail: '',
      startedAt: Date.now(),
      finishedAt: null,
      reason: null,
      cancel: typeof cancel === 'function' ? cancel : null,
      stopped: false,
    });
    emitStatus();
    return { ok: true, task: lightTask(tasks.get(id)) };
  }

  function updateTask(taskId, { step, detail } = {}) {
    const task = tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    if (Number.isInteger(step) && step >= 0) task.step = step;
    if (typeof detail === 'string') task.detail = detail.slice(0, DETAIL_MAX);
    emitStatus();
    return true;
  }

  function finishTask(taskId, { status, reason = '' } = {}) {
    const valid = ['done', 'failed', 'cancelled', 'needs-user'];
    if (!valid.includes(status)) throw new Error(`finishTask: unknown status ${String(status)}`);
    const task = tasks.get(taskId);
    if (!task) return { ok: false, error: `unknown task ${String(taskId)}` };
    if (task.status !== 'running' && task.status !== 'cancelling') {
      return { ok: false, error: `task ${taskId} already finished as ${task.status}` };
    }
    if (task.stopped) {
      // The user's stop wins: keep 'cancelled' and note what the runner
      // reported, so the log shows both halves of the story.
      task.status = 'cancelled';
      task.reason = `stopped by user (runner reported ${status}${reason ? `: ${reason}` : ''})`;
    } else {
      task.status = status;
      task.reason = typeof reason === 'string' ? reason.slice(0, DETAIL_MAX) : '';
    }
    task.finishedAt = Date.now();
    emitStatus();
    return { ok: true, task: lightTask(task) };
  }

  async function stopTask(taskId) {
    const id = clampTaskId(taskId);
    if (!id) return { ok: false, error: 'taskId must be a non-empty string' };
    const task = tasks.get(id);
    if (!task) return { ok: false, error: `unknown task ${id}` };
    if (task.status !== 'running' && task.status !== 'cancelling') {
      return { ok: true, alreadyFinished: true, status: task.status };
    }
    if (typeof task.cancel !== 'function') {
      return {
        ok: false,
        error: `task ${id} has no cancel hook, so the UI cannot stop it (its runner did not register one)`,
      };
    }
    task.status = 'cancelling';
    try {
      await task.cancel();
    } catch (err) {
      task.status = 'running';
      emitStatus();
      return { ok: false, error: `stop failed: ${err?.message || String(err)}` };
    }
    task.stopped = true;
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    task.reason = 'stopped by user';
    emitStatus();
    return { ok: true, task: lightTask(task) };
  }

  // kind: 'dialog' (decision 'allow' | 'deny') or 'window' (decision 'deny'
  // or one of the offered windows, as a window target). The screenshot is
  // broadcast once on the needs-user event and never again (not in status).
  function recordNeedsUser({ taskId, kind = 'dialog', question, screenshot = '', windows = [] } = {}) {
    const id = clampTaskId(taskId);
    if (!id) return { ok: false, error: 'taskId must be a non-empty string' };
    if (kind !== 'dialog' && kind !== 'window') {
      return { ok: false, error: 'needs-user kind must be "dialog" or "window"' };
    }
    if (typeof question !== 'string' || question.length === 0) {
      return { ok: false, error: 'needs-user question must be a non-empty string' };
    }
    const offered = [];
    if (kind === 'window') {
      if (!Array.isArray(windows) || windows.length === 0) {
        return { ok: false, error: 'window needs-user requires at least one offered window' };
      }
      for (const w of windows) {
        if (!isPlainTargetObject(w) || !isValidWindowTarget({ kind: 'window', pid: w.pid, window_id: w.window_id })) {
          return { ok: false, error: 'offered windows must be window targets' };
        }
        offered.push({
          title: typeof w.title === 'string' ? w.title.slice(0, 256) : '',
          pid: w.pid,
          window_id: w.window_id,
        });
      }
    }
    const requestId = `nu-${Date.now()}-${++needsCounter}`;
    const dataUrl = screenshotToDataUrl(screenshot);
    needsUser.set(requestId, {
      requestId,
      taskId: id,
      kind,
      question: question.slice(0, QUESTION_MAX),
      windows: offered,
      decision: null,
      decidedAt: null,
    });
    try {
      broadcast(CUA_NEEDS_USER_CHANNEL, {
        requestId,
        taskId: id,
        kind,
        question: question.slice(0, QUESTION_MAX),
        screenshotDataUrl: dataUrl,
        windows: offered,
      });
    } catch {
      // The request is still recorded; the UI picks it up on next status.
    }
    emitStatus();
    return { ok: true, requestId };
  }

  function resolveNeedsUser(requestId, decision) {
    if (typeof requestId !== 'string' || requestId.length === 0) {
      return { ok: false, error: 'requestId must be a non-empty string' };
    }
    const req = needsUser.get(requestId);
    if (!req) return { ok: false, error: `unknown needs-user request ${requestId}` };
    if (req.decision !== null) return { ok: false, error: `request ${requestId} already decided` };
    if (req.kind === 'dialog') {
      if (decision !== 'allow' && decision !== 'deny') {
        return { ok: false, error: 'dialog decision must be "allow" or "deny"' };
      }
      req.decision = decision;
    } else {
      if (decision === 'deny') {
        req.decision = 'deny';
      } else if (
        isPlainTargetObject(decision) &&
        isValidWindowTarget({ kind: 'window', pid: decision.pid, window_id: decision.window_id }) &&
        req.windows.some((w) => w.pid === decision.pid && String(w.window_id) === String(decision.window_id))
      ) {
        req.decision = { kind: 'window', pid: decision.pid, window_id: decision.window_id };
      } else {
        return { ok: false, error: 'window decision must be "deny" or one of the offered windows' };
      }
    }
    req.decidedAt = Date.now();
    emitStatus();
    return { ok: true, requestId, taskId: req.taskId, kind: req.kind, decision: req.decision };
  }

  function getNeedsUserDecision(requestId) {
    const req = needsUser.get(requestId);
    return req ? req.decision : null;
  }

  // Window probe for one host. The driver still receives the host exe
  // under the legacy `premiereExePath` constructor param (that param is
  // really "the target app's exe for the bounded manifest"); the value,
  // not the name, is what the manifest carries.
  async function listWindows(host = 'premiere') {
    if (!CUA_HOSTS.includes(host)) {
      return { ok: false, error: `unknown CUA host ${String(host)}` };
    }
    let exePath = null;
    try {
      exePath = typeof getHostExePath === 'function' ? getHostExePath(host) : null;
      if (!exePath && host === 'premiere') exePath = getPremiereExePath();
    } catch {
      exePath = null;
    }
    if (!exePath) {
      const label = host === 'aftereffects' ? 'After Effects' : 'Premiere Pro';
      return { ok: false, error: `${label} executable not detected; cannot list windows.` };
    }
    let driver = null;
    try {
      driver = makeDriver({ premiereExePath: exePath, sessionLabel: PROBE_SESSION_LABEL });
      await driver.start();
      const raw = await driver.callTool('list_windows', {});
      const parsed = parseDriverResult(raw);
      if (parsed && (parsed.isError === true || typeof parsed.error === 'string')) {
        return { ok: false, error: parsed.error || 'window probe refused by the driver' };
      }
      const { windows, shapeUnknown, hadData } = normalizeWindows(parsed);
      if (shapeUnknown && hadData) {
        return {
          ok: true,
          windows: [],
          note: 'The driver returned window data in an unexpected shape, so no entries could be read.',
        };
      }
      return { ok: true, windows };
    } catch (err) {
      return { ok: false, error: err?.message || 'window probe failed' };
    } finally {
      if (driver) {
        try {
          await driver.stop();
        } catch {
          // Probe cleanup is best-effort; a failed stop must not mask the result.
        }
      }
    }
  }

  return {
    getStatus,
    getPinnedTarget,
    getPinnedHost,
    pinTarget,
    clearTarget,
    registerTask,
    updateTask,
    finishTask,
    stopTask,
    recordNeedsUser,
    resolveNeedsUser,
    getNeedsUserDecision,
    listWindows,
    isIpcRegistered: () => ipcRegistered,
    markIpcRegistered: () => {
      ipcRegistered = true;
    },
  };
}

// IPC wiring for main.js: registerCuaIpc(cuaUi, ipcMain). Idempotent — a
// second call is a no-op (Electron throws on duplicate channel handlers).
// Every handler returns {ok, ...} or {ok:false, error} and never throws
// into the renderer; main re-validates everything the preload clamped.
export function registerCuaIpc(cuaUi, ipcMain) {
  if (!cuaUi || typeof ipcMain?.handle !== 'function') {
    throw new Error('registerCuaIpc requires a CUA UI bridge and ipcMain');
  }
  if (cuaUi.isIpcRegistered()) return;
  cuaUi.markIpcRegistered();

  const safe = (fn) => async (_event, ...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  ipcMain.handle('dropai:cuaStatus', safe(() => ({ ok: true, ...cuaUi.getStatus() })));
  ipcMain.handle('dropai:cuaListWindows', safe((host) => cuaUi.listWindows(host === undefined ? 'premiere' : host)));
  ipcMain.handle(
    'dropai:cuaPinTarget',
    safe((target) => cuaUi.pinTarget(target)),
  );
  ipcMain.handle('dropai:cuaClearTarget', safe(() => cuaUi.clearTarget()));
  ipcMain.handle(
    'dropai:cuaStopTask',
    safe((taskId) => cuaUi.stopTask(taskId)),
  );
  ipcMain.handle(
    'dropai:cuaNeedsUserDecide',
    safe((requestId, decision) => cuaUi.resolveNeedsUser(requestId, decision)),
  );
}
