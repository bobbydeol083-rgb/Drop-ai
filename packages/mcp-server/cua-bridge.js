// Drop AI — headless CUA bridge for the MCP process.
// Copyright by Dork Industry.
//
// Implements the runner's cuaUi contract (registerTask / updateTask /
// finishTask / stopTask / getPinnedTarget / getPinnedHost /
// recordNeedsUser) WITHOUT any UI: the MCP process has no renderer, so
// there is no status broadcast and no screenshot display. It exists so
// the launcher's runner engine (createCuaRunner) can run unchanged in
// the MCP process, with the same user-stop-wins and single-flight
// semantics.
//
// Differences from the launcher bridge (deliberate, read before changing):
// - Pinned targets do NOT exist here: pinning lives in launcher-process
//   memory and is never persisted, so the MCP process cannot see it.
//   getPinnedTarget() always returns null; MCP callers pass a target
//   explicitly or let cua_run_task auto-resolve one.
// - needs-user screenshots are held in MEMORY ONLY, keyed by taskId, and
//   consumed (deleted) by the tool layer when it builds the tool result.
//   They are never written to disk, never logged, and never published to
//   the task-events channel (whose validator rejects screenshot keys).
// - Task-events reporting (light status only, via @drop-ai/common) is
//   best-effort: it lets the launcher registry show MCP tasks, but a
//   missing dataDir never fails a task. General run_steps tasks are NOT
//   published there (that channel is host-scoped: premiere/aftereffects
//   only, and a general task has no host app) — they stay visible via
//   cua_list_tasks in this same process.
// - Stops go through stopTask → the registered cancel hook (driver.stop).
//   The launcher's stop-file channel is NOT polled here: with the UI
//   card removed there is no UI Stop button; stops arrive via the
//   cua_stop_task MCP tool in this same process.

const TASK_ID_MAX = 128;
const DETAIL_MAX = 500;

function clampTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= TASK_ID_MAX ? value : null;
}

function isValidTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  if (target.kind !== 'window') return false;
  if (!Number.isInteger(target.pid) || target.pid <= 0) return false;
  const wid = target.window_id;
  if (typeof wid === 'string') return wid.length > 0 && wid.length <= 256;
  if (typeof wid === 'number') return Number.isFinite(wid);
  return false;
}

export function createMcpCuaBridge({ reporter = null } = {}) {
  const tasks = new Map();
  const needsUserShots = new Map();

  function lightTask(task) {
    return {
      taskId: task.taskId,
      taskType: task.taskType,
      // Null host stays null (general tasks have no host app); fixed
      // tasks already carry their host from registerTask's default.
      host: task.host ?? null,
      status: task.status,
      step: task.step,
      detail: task.detail,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      reason: task.reason,
    };
  }

  function report(event) {
    // General tasks skip the host-scoped task-events channel (see header).
    if (event && event.taskType === 'run_steps') return;
    if (!reporter || typeof reporter.report !== 'function') return;
    try {
      reporter.report(event);
    } catch { /* reporting must never break a task */ }
  }

  function registerTask({ taskId, taskType, target = null, host = null, cancel = null } = {}) {
    const id = clampTaskId(taskId);
    if (!id) return { ok: false, error: 'taskId must be a non-empty string' };
    if (typeof taskType !== 'string' || taskType.length === 0) {
      return { ok: false, error: 'taskType must be a non-empty string' };
    }
    if (target !== null && !isValidTarget(target)) {
      return { ok: false, error: 'task target must be a window target or null' };
    }
    // Host default: omitted (undefined) keeps the legacy 'premiere'
    // default for fixed tasks. Explicit null means "no host app"
    // (general run_steps tasks) and stays null in the record.
    const taskHost = host === undefined ? 'premiere' : host;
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
    report({
      taskId: id, taskType, status: 'running', step: 0, detail: '',
      target: target ? { ...target } : null, host: taskHost, source: 'mcp',
    });
    return { ok: true, task: lightTask(tasks.get(id)) };
  }

  function updateTask(taskId, { step, detail } = {}) {
    const task = tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    if (Number.isInteger(step) && step >= 0) task.step = step;
    if (typeof detail === 'string') task.detail = detail.slice(0, DETAIL_MAX);
    report({
      taskId, taskType: task.taskType, status: 'running', step: task.step,
      detail: task.detail, target: task.target, host: task.host, source: 'mcp',
    });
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
      task.status = 'cancelled';
      task.reason = `stopped by user (runner reported ${status}${reason ? `: ${reason}` : ''})`;
    } else {
      task.status = status;
      task.reason = typeof reason === 'string' ? reason.slice(0, DETAIL_MAX) : '';
    }
    task.finishedAt = Date.now();
    report({
      taskId, taskType: task.taskType, status: task.status, step: task.step,
      detail: task.detail, reason: task.reason, target: task.target, host: task.host, source: 'mcp',
    });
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
      return { ok: false, error: `task ${id} has no cancel hook, so it cannot be stopped` };
    }
    task.status = 'cancelling';
    try {
      await task.cancel();
    } catch (err) {
      task.status = 'running';
      return { ok: false, error: `stop failed: ${err?.message || String(err)}` };
    }
    task.stopped = true;
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    task.reason = 'stopped by user';
    return { ok: true, task: lightTask(task) };
  }

  // Screenshot memory: stored ONLY until the tool layer consumes it for
  // the needs-user tool result. Never persisted, never logged, never
  // published to task-events.
  function recordNeedsUser({ taskId, kind = 'dialog', question, screenshot = '' } = {}) {
    const id = clampTaskId(taskId);
    if (!id) return { ok: false, error: 'taskId must be a non-empty string' };
    if (typeof screenshot === 'string' && screenshot.length > 0) {
      needsUserShots.set(id, screenshot);
    }
    return { ok: true, taskId: id, kind, question: typeof question === 'string' ? question : '' };
  }

  function takeNeedsUserScreenshot(taskId) {
    const shot = needsUserShots.get(taskId) ?? null;
    needsUserShots.delete(taskId);
    return shot;
  }

  function getStatus() {
    return {
      tasks: [...tasks.values()].map(lightTask),
      pinnedTarget: null,
      pinnedHost: null,
    };
  }

  return {
    registerTask,
    updateTask,
    finishTask,
    stopTask,
    recordNeedsUser,
    takeNeedsUserScreenshot,
    getStatus,
    listTasks: () => [...tasks.values()].map(lightTask),
    // Runner contract: pinning is launcher-process memory, not visible here.
    getPinnedTarget: () => null,
    getPinnedHost: () => null,
  };
}
