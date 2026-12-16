// Drop AI — launcher-side watcher for MCP cross-process CUA task events.
// Copyright by Dork Industry.
//
// Why a file channel, not the relay: the launcher and the MCP server
// already share the launcher data dir, and the CEP panel bridge
// (panel-sync.js) already proves the pattern — JSON files, polled, with
// request/result pairs. The relay is a panel exec router with its own
// pending-map semantics; bending it into a UI-registry bus would be a new
// network surface with new auth questions for no benefit, since both
// processes are same-user, same-machine, and already share this dir.
// Polling at 1s is fast enough for a Stop button and keeps the watcher
// trivially testable without sockets.
//
// Bridge semantics (the user's stop always wins):
//  - A 'running' event for an unknown taskId registers it in the UI
//    registry WITH a cancel hook. The hook writes <taskId>.stop.json —
//    that file IS the stop propagation to the MCP process, which polls it
//    via createCuaTaskReporter().stopRequested() and stops its driver.
//    The bridge marks the task 'cancelled' immediately (its stopTask
//    owns the final state), exactly like a local task's Stop.
//  - Progress events update a running bridge task (step/detail only).
//  - A terminal event finishes a running bridge task — unless the user
//    already stopped it, in which case the bridge task is no longer
//    'running' and the late report is ignored (never overwrites).
//  - A terminal event with no bridge task is stale (watcher restarted
//    after the task ended): ignored, files cleared, never re-registered.
//  - Events with a non-fixed taskType, malformed JSON, or screenshot keys
//    are ignored and logged, never registered. The validator in
//    @drop-ai/common is the trust boundary; this watcher adds the fixed
//    task-type gate on top.
//  - Files for a task are cleared once its terminal event has been
//    consumed, so a watcher restart cannot resurrect a finished task.

import {
  getCuaTaskEventsDir,
  readCuaTaskEvents,
  writeCuaTaskStop,
  clearCuaTaskFiles,
} from '@drop-ai/common/cua-task-events.js';

export function watchCuaTaskEvents({
  cuaUi,
  dataDir,
  logger = null,
  pollMs = 1000,
  isFixedTaskType = null,
} = {}) {
  if (!cuaUi || typeof cuaUi.registerTask !== 'function' || typeof cuaUi.getStatus !== 'function') {
    throw new Error('watchCuaTaskEvents requires a CUA UI bridge (createCuaUi())');
  }
  if (!dataDir) throw new Error('watchCuaTaskEvents requires dataDir');
  const dir = getCuaTaskEventsDir(dataDir);
  const isFixed = typeof isFixedTaskType === 'function'
    ? isFixedTaskType
    : (t) => typeof t === 'string' && t.length > 0;
  const seen = new Map(); // taskId -> last serialized event (dedupe)
  const log = (msg) => {
    try {
      logger?.append('cua-task-events', msg);
    } catch { /* logging must never break watching */ }
  };

  function pollNow() {
    const { events, ignored } = readCuaTaskEvents(dir);
    if (ignored.length > 0) log(`ignored ${ignored.length} invalid task event file(s)`);
    const status = cuaUi.getStatus();
    const byId = new Map((status.tasks || []).map((t) => [t.taskId, t]));
    for (const event of events) {
      const serialized = JSON.stringify(event);
      if (seen.get(event.taskId) === serialized) continue;
      seen.set(event.taskId, serialized);
      const bridgeTask = byId.get(event.taskId);
      if (bridgeTask && bridgeTask.status !== 'running' && bridgeTask.status !== 'cancelling') {
        // Finished already (incl. user-stopped): a late report never
        // overwrites it. Clear terminal files so they are not re-read.
        if (event.status !== 'running') clearCuaTaskFiles(dir, event.taskId);
        continue;
      }
      if (!bridgeTask) {
        if (event.status !== 'running') {
          // Stale terminal event, no bridge task: never resurrect it.
          clearCuaTaskFiles(dir, event.taskId);
          continue;
        }
        if (!isFixed(event.taskType)) {
          log(`ignored MCP task ${event.taskId}: task type "${event.taskType}" is not a fixed CUA task type`);
          continue;
        }
        const registered = cuaUi.registerTask({
          taskId: event.taskId,
          taskType: event.taskType,
          target: event.target,
          host: event.host || 'premiere',
          // The stop propagation: pressing Stop in the UI invokes this
          // hook, which writes the stop file the MCP runner polls.
          cancel: async () => {
            writeCuaTaskStop(dir, event.taskId);
          },
        });
        if (!registered || registered.ok !== true) {
          log(`could not register MCP task ${event.taskId}: ${registered?.error || 'unknown error'}`);
          continue;
        }
        byId.set(event.taskId, { taskId: event.taskId, status: 'running' });
        if (event.step > 0 || event.detail) {
          try {
            cuaUi.updateTask(event.taskId, { step: event.step, detail: event.detail });
          } catch { /* best-effort */ }
        }
        continue;
      }
      // Bridge task is running: progress or terminal.
      if (event.status === 'running') {
        try {
          cuaUi.updateTask(event.taskId, { step: event.step, detail: event.detail });
        } catch { /* best-effort */ }
      } else {
        try {
          cuaUi.finishTask(event.taskId, { status: event.status, reason: event.reason });
        } catch { /* best-effort */ }
        clearCuaTaskFiles(dir, event.taskId);
      }
    }
    return { events: events.length, ignored: ignored.length };
  }

  pollNow();
  const timer = setInterval(pollNow, pollMs);
  if (timer.unref) timer.unref();
  return {
    pollNow,
    stop: () => clearInterval(timer),
    eventsDir: dir,
  };
}
