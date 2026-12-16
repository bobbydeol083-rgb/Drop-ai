// Drop AI — CUA task executors: the fixed task types as observe →
// decide → act → verify loops.
// Copyright by Dork Industry.
//
// Built on cua-harness.js (policy: what may be called, what each result
// means) and cua-driver-process.js (transport: one bounded sidecar per
// task). This file owns the LOOP: observe-first, guard, act, escalate,
// re-read, verify, budget, cancel. It does NOT own the driver lifecycle
// (the caller starts/stops the driver) and it does NOT resolve targets
// (the caller pins {pid, window_id} via list_windows before starting).
//
// Loop rules (from the verified driver contract):
// - Observe-first: no action without a get_window_state read (with
//   screenshot) in this session first — otherwise the driver refuses
//   with screenshot_context_missing. Every iteration re-reads after an
//   action, so the planner always sees fresh tokens (a token from a
//   replaced snapshot is refused with stale_element_token — the loop
//   re-reads and re-plans instead of failing).
// - Guards, enforced BEFORE any driver call: task + global allowlist
//   (isTaskTool), dialog allowlist (annotated dialog clicks only — an
//   unallowlisted dialog returns needs-user with its screenshot, the
//   click is NEVER sent), coordinate clamping (pixel actions must lie
//   inside the Premiere window — see resolveSize; if the size cannot be
//   determined, pixel actions are refused rather than sent unclamped).
// - Escalation: element → pixel (bounds-center from the state tree,
//   delivery_mode background) → foreground (delivery_mode foreground),
//   one retry per rung, then fail. A 'page' recommendation fails (the
//   browser rung is not applicable to Premiere desktop).
// - Reread: after anything short of confirmed with no escalation, the
//   loop re-reads and re-plans — the change may have landed despite the
//   driver not confirming it (Electron/Chromium echoes report
//   unverifiable). The planner's verify at the end is the final word.
// - Budget: step count + wall-clock from CUA_TASKS (overridable for
//   tests). A confirmed effect wins even at the budget edge; every other
//   outcome past budget fails (never keep clicking).
// - Cancel: if the driver closes mid-task (the user pressed Stop, which
//   ends the session + closes stdin), the in-flight call rejects and the
//   task returns 'cancelled' — not 'failed'. (If the driver died
//   UNEXPECTEDLY, the caller reclassifies via onUnexpectedExit.)
// - Screenshots in results are for USER display only (the needs-user
//   case shows the user their own dialog). They are never logged — the
//   driver's audit log redacts them (see cua-driver-process.js).
//
// Implemented planners: dismiss-known-dialog (MVP #1, the wedge-killer),
// pick-file (the picker half install-mogrt needs), drag-transition (the
// cut pixel is a REQUIRED taught param — never guessed; handles must be
// verified by the caller first; the Effects item is found by exact label,
// scrolled into view at most 3 times, and dragged from its bounds center;
// driver-level verify only — the caller confirms via ExtendScript), and
// install-mogrt (Graphics menu via invoke_menu, then the pick-file
// planner for the picker; driver-level verify is picker-gone — the caller
// confirms via the Motion Graphics Templates dir). All four fail safely
// when their required params or tree shapes are missing, rather than
// guessing clicks. His-machine validation (exact tree shapes, menu
// labels, background drags, integrity levels) is still required before
// any of this runs against real Premiere.
//
// General execution (boss decision 2026-10-24: open CUA up — any task
// on the whole PC) lives at the bottom of this file: runGeneralSteps
// executes a caller-composed steps array on any window, with NO dialog
// allowlist, NO host pinning, and NO fixed plan. The LLM composes the
// steps and decides; this loop only executes them in order, enforces
// budgets + coordinate clamps, climbs the same element → pixel →
// foreground ladder, and returns per-step effects plus observations
// (tree + screenshot) so the LLM can loop observe → decide → act.

import {
  CUA_TASKS,
  decideNextAction,
  isTaskTool,
  isWithinWindow,
  isDialogAllowed,
} from './cua-harness.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// ---- Driver result parsing -------------------------------------------------
// The MCP tools/call result wraps the driver result as JSON text in
// content[0].text; a direct object (tests, or a client that unwraps) is
// used as-is. Both shapes are accepted so the loop never chokes on framing.
export function parseDriverResult(result) {
  if (result && Array.isArray(result.content)) {
    const textItem = result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    if (textItem) {
      try {
        return JSON.parse(textItem.text);
      } catch {
        return result;
      }
    }
  }
  return result;
}

// ---- Tree helpers (defensive field names — the exact tree shape varies) ---
function elRole(el) {
  return String(el?.role || el?.type || '');
}
function elLabel(el) {
  return String(el?.label || el?.name || el?.title || '');
}
function elToken(el) {
  return el?.element_token || el?.token || null;
}
function elBounds(el) {
  const b = el?.bounds || el?.rect || el?.frame || null;
  if (!b) return null;
  if (typeof b.x === 'number' && typeof b.y === 'number' && typeof b.width === 'number' && typeof b.height === 'number') {
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }
  if (typeof b.x1 === 'number' && typeof b.y1 === 'number' && typeof b.x2 === 'number' && typeof b.y2 === 'number') {
    return { x: b.x1, y: b.y1, width: b.x2 - b.x1, height: b.y2 - b.y1 };
  }
  return null;
}
function findElements(stateOrList, predicate) {
  const out = [];
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const el of list) {
      if (predicate(el)) out.push(el);
      walk(el.children || el.elements || []);
    }
  };
  // Accept a state object ({elements}) or a bare element list (e.g. one dialog's subtree).
  walk(Array.isArray(stateOrList) ? stateOrList : stateOrList?.elements || []);
  return out;
}

// ---- Screenshot size (for coordinate clamping) ------------------------------
// Window-local pixels are screenshot pixels, NOT desktop points — so the
// clamp needs the screenshot size, not the window frame. Resolution order:
// explicit width/height (or screenshot_size) in the state -> PNG/JPEG
// header parse from the screenshot bytes -> caller-provided windowSize
// (list_windows frame; under-clamps on HiDPI but never out-of-bounds) ->
// null (pixel actions refused — fail closed, never act unclamped).
export function parseImageSize(b64) {
  try {
    const clean = String(b64).replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(clean, 'base64');
    if (buf.length < 24) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      for (let i = 0; i < 100; i++) {
        if (off + 4 > buf.length) return null;
        if (buf[off] !== 0xff) return null;
        const marker = buf[off + 1];
        if (marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2;
          continue;
        }
        const len = buf.readUInt16BE(off + 2);
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
        }
        off += 2 + len;
      }
    }
  } catch {}
  return null;
}

export function resolveSize(state, windowSize) {
  if (state?.width && state?.height) return { width: state.width, height: state.height };
  if (state?.screenshot_size?.width && state?.screenshot_size?.height) return state.screenshot_size;
  if (state?.screenshot && typeof state.screenshot === 'string') {
    const parsed = parseImageSize(state.screenshot);
    if (parsed) return parsed;
  }
  if (windowSize?.width && windowSize?.height) return windowSize;
  return null;
}

function extractXY(args) {
  if (!args || typeof args !== 'object') return null;
  if (typeof args.x === 'number' && typeof args.y === 'number') return [[args.x, args.y]];
  if (
    typeof args.from_x === 'number' &&
    typeof args.from_y === 'number' &&
    typeof args.to_x === 'number' &&
    typeof args.to_y === 'number'
  ) {
    return [
      [args.from_x, args.from_y],
      [args.to_x, args.to_y],
    ];
  }
  return null;
}

function tokenCenter(planned, state) {
  const token = planned?.args?.element_token;
  if (!token) return null;
  const el = findElements(state, (e) => elToken(e) === token)[0];
  if (!el) return null;
  const b = elBounds(el);
  if (!b) return null;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

function cancelledOrFailed(err, step) {
  if (/closed|exited|aborted|ECONNRESET|EPIPE/i.test(String(err?.message || err))) {
    return { status: 'cancelled', reason: 'stopped by user (driver closed)', steps: step };
  }
  return { status: 'failed', reason: String(err?.message || err), steps: step };
}

// ---- Planners ----------------------------------------------------------------
// A planner returns: {tool, args, dialogTitle?, dialogButton?} (next step),
// null (done — the runner verifies), {error} (fail), or {needsUser}.
// Planners are stateless except ctx.plannerState (mutable across iterations).

function dismissPlanner(state, params) {
  if (state?.degraded) {
    return { error: 'tree degraded — cannot identify dialog safely (pixel-guessing a dialog button is unsafe)' };
  }
  if (!params.dialogTitle) return { error: 'dismiss requires params.dialogTitle (never guess which dialog to dismiss)' };
  if (!params.button) return { error: 'dismiss requires params.button (never guess a dialog button)' };
  const dialogs = findElements(state, (el) => elLabel(el) === params.dialogTitle && (elRole(el) === 'dialog' || elRole(el) === 'window'));
  if (dialogs.length === 0) return null; // No such dialog — nothing to dismiss (idempotent).
  if (dialogs.length > 1) return { error: `multiple dialogs titled "${params.dialogTitle}" — refusing to guess` };
  const buttons = findElements([dialogs[0]], (el) => elRole(el) === 'button' && elLabel(el) === params.button);
  if (buttons.length === 0) return { error: `button "${params.button}" not found in dialog "${params.dialogTitle}"` };
  const token = elToken(buttons[0]);
  if (!token) return { error: 'dialog button has no element_token — cannot click it safely' };
  return { tool: 'click', args: { element_token: token }, dialogTitle: params.dialogTitle, dialogButton: params.button };
}

function dismissVerifier(state, params) {
  const dialogs = findElements(state, (el) => elLabel(el) === params.dialogTitle && (elRole(el) === 'dialog' || elRole(el) === 'window'));
  return dialogs.length === 0;
}

function pickField(edits) {
  const focused = edits.find((el) => el.focused === true);
  if (focused) return focused;
  if (edits.length === 1) return edits[0];
  return null;
}

function pickFilePlanner(state, params, ctx) {
  // Path prefix check FIRST, before any UI action — never type a path
  // outside approved dirs.
  if (!params.filePath) return { error: 'pick-file requires params.filePath' };
  if (!Array.isArray(params.allowedDirs) || params.allowedDirs.length === 0) {
    return { error: 'pick-file requires params.allowedDirs (never type an unapproved path)' };
  }
  const inScope = params.allowedDirs.some((dir) => String(params.filePath).toLowerCase().startsWith(String(dir).toLowerCase()));
  if (!inScope) return { error: `path outside approved dirs: ${params.filePath}` };
  if (state?.degraded) {
    return { error: 'tree degraded — cannot identify the filename field safely (typing into the wrong field is unsafe)' };
  }
  const edits = findElements(state, (el) => ['edit', 'text', 'textbox', 'textfield'].includes(elRole(el).toLowerCase()));
  if (edits.length === 0) {
    if (ctx.plannerState.confirmed) return null; // Confirmed + picker gone = done.
    if (ctx.plannerState.typed) return { error: 'picker closed before confirming' };
    return { error: 'filename field not found — picker may not be open' };
  }
  const field = pickField(edits);
  if (!field) return { error: 'filename field ambiguous — multiple editable fields, none focused' };
  const value = field.value ?? field.text ?? null;
  const needsTyping =
    !ctx.plannerState.typed || (value !== null && value !== undefined && String(value) !== params.filePath);
  if (needsTyping) {
    ctx.plannerState.typed = true;
    const token = elToken(field);
    return { tool: 'type_text', args: token ? { element_token: token, text: params.filePath } : { text: params.filePath } };
  }
  // Typed (value matches, or typed flag set with no value to check) → confirm.
  // If Enter was already pressed and the picker is STILL open, this
  // re-presses Enter (retry, bounded by the task budget).
  ctx.plannerState.confirmed = true;
  return { tool: 'press_key', args: { key: params.confirmKey || 'Enter' } };
}

function pickFileVerifier(state) {
  const edits = findElements(state, (el) => ['edit', 'text', 'textbox', 'textfield'].includes(elRole(el).toLowerCase()));
  return edits.length === 0;
}

function dragPlanner(state, params, ctx) {
  // Fail-fast checks FIRST, before any UI action (like pick-file's path check).
  if (typeof params.destX !== 'number' || typeof params.destY !== 'number') {
    return { error: 'drag-transition requires params.destX/destY (a taught cut pixel — never guess where the cut is)' };
  }
  if (params.handlesOk !== true) {
    return { error: 'handles missing — trim ~1s off each side of the cut first (or verify handles) before dragging a transition' };
  }
  if (!params.transitionLabel) return { error: 'drag-transition requires params.transitionLabel' };
  if (state?.degraded) {
    return { error: 'tree degraded — cannot identify the Effects panel item safely (panel items are small and dense; guessing drags the wrong effect)' };
  }
  if (ctx.plannerState.dragged) return null; // Drag already happened — done (see dragVerifier).
  const matches = findElements(state, (el) => elLabel(el) === params.transitionLabel);
  if (matches.length === 0) {
    // The item may be below the fold — scroll the Effects panel (view-only,
    // reversible) up to 3 times, then fail honestly.
    const scrolls = ctx.plannerState.scrollCount || 0;
    if (scrolls >= 3) return { error: `transition "${params.transitionLabel}" not found in Effects panel after scrolling` };
    ctx.plannerState.scrollCount = scrolls + 1;
    const panel = findElements(state, (el) => elLabel(el) === 'Effects')[0];
    const center = panel ? elBounds(panel) : null;
    const args = { direction: 'down' };
    if (center) {
      args.x = center.x + center.width / 2;
      args.y = center.y + center.height / 2;
    }
    return { tool: 'scroll', args };
  }
  if (matches.length > 1) {
    return { error: `multiple elements match "${params.transitionLabel}" — refusing to guess` };
  }
  const bounds = elBounds(matches[0]);
  if (!bounds) return { error: 'transition element has no bounds — cannot determine drag source pixel' };
  ctx.plannerState.dragged = true;
  return {
    tool: 'drag',
    args: {
      from_x: bounds.x + bounds.width / 2,
      from_y: bounds.y + bounds.height / 2,
      to_x: params.destX,
      to_y: params.destY,
    },
  };
}

// Driver-level only: the drag step proceeds only on a confirmed effect, but
// the timeline is a canvas — the tree cannot show whether the transition
// landed on the cut. The CALLER must confirm via ExtendScript (does the
// cut now have a transition?) after the task returns. This verifier never
// claims Premiere-level success on its own.
function dragVerifier() {
  return true;
}

function installPlanner(state, params, ctx) {
  // Path check FIRST (same rule as pick-file — never type an unapproved path).
  if (!params.mogrtPath) return { error: 'install-mogrt requires params.mogrtPath' };
  if (!Array.isArray(params.allowedDirs) || params.allowedDirs.length === 0) {
    return { error: 'install-mogrt requires params.allowedDirs (never type an unapproved path)' };
  }
  const inScope = params.allowedDirs.some((dir) => String(params.mogrtPath).toLowerCase().startsWith(String(dir).toLowerCase()));
  if (!inScope) return { error: `path outside approved dirs: ${params.mogrtPath}` };
  if (!ctx.plannerState.menuInvoked) {
    ctx.plannerState.menuInvoked = true;
    // menu_path field name needs validation against the driver's invoke_menu
    // schema on his machine — a wrong field errors honestly (no mis-click).
    // Default label is the documented Graphics-menu entry; the caller may
    // override via params.menuPath (e.g. with an ellipsis) if it fails to resolve.
    return {
      tool: 'invoke_menu',
      args: { menu_path: params.menuPath || ['Graphics', 'Install Motion Graphics Template'] },
    };
  }
  // Picker should be open — delegate to the pick-file planner (shared ctx:
  // menuInvoked + pick-file's typed/confirmed use different keys).
  return pickFilePlanner(state, { filePath: params.mogrtPath, allowedDirs: params.allowedDirs, confirmKey: params.confirmKey }, ctx);
}

// Picker gone = driver-level done. The CALLER must confirm the install via
// the filesystem (the .mogrt file present in the user's Motion Graphics
// Templates dir) after the task returns — the Essential Graphics panel is
// a CEP surface and its contents are not tree-visible.
const installVerifier = pickFileVerifier;

const BUILTIN_PLANNERS = {
  'dismiss-known-dialog': dismissPlanner,
  'pick-file': pickFilePlanner,
  'drag-transition': dragPlanner,
  'install-mogrt': installPlanner,
};

const BUILTIN_VERIFIERS = {
  'dismiss-known-dialog': dismissVerifier,
  'pick-file': pickFileVerifier,
  'drag-transition': dragVerifier,
  'install-mogrt': installVerifier,
};

// ---- Runner ------------------------------------------------------------------
export async function runCuaTask({
  driver,
  taskType,
  target,
  params = {},
  planner = null,
  verify = null,
  maxSteps = null,
  maxMs = null,
  windowSize = null,
  onProgress = null,
} = {}) {
  const task = CUA_TASKS[taskType];
  if (!task) return { status: 'failed', reason: `unknown task type ${taskType}` };
  const usePlanner = planner || BUILTIN_PLANNERS[taskType];
  if (!usePlanner) return { status: 'failed', reason: `no planner for ${taskType} yet (needs his-machine tree/menu data)` };
  const useVerify = verify || BUILTIN_VERIFIERS[taskType];
  const limitSteps = maxSteps ?? task.maxSteps;
  const limitMs = maxMs ?? task.maxMs;
  const startTime = Date.now();
  const ctx = { plannerState: {} };
  const progress = (info) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(info);
      } catch {}
    }
  };

  async function readState() {
    const raw = await driver.callTool('get_window_state', { target, include_screenshot: true });
    return parseDriverResult(raw);
  }

  let state;
  try {
    state = await readState();
  } catch (err) {
    return cancelledOrFailed(err, 0);
  }

  let step = 0;
  while (true) {
    step++;
    const elapsedMs = Date.now() - startTime;
    if (step > limitSteps || elapsedMs >= limitMs) {
      return { status: 'failed', reason: `budget exceeded (step ${step}/${limitSteps}, ${elapsedMs}ms/${limitMs}ms)`, steps: step };
    }

    let planned;
    try {
      planned = usePlanner(state, params, ctx);
    } catch (err) {
      return { status: 'failed', reason: `planner error: ${err.message}`, steps: step };
    }
    if (!planned) {
      try {
        state = await readState();
      } catch (err) {
        return cancelledOrFailed(err, step);
      }
      const ok = useVerify ? useVerify(state, params) : true;
      return ok
        ? { status: 'succeeded', steps: step }
        : { status: 'failed', reason: 'verification failed — expected change not observed', steps: step };
    }
    if (planned.error) return { status: 'failed', reason: planned.error, steps: step };
    if (planned.needsUser) {
      return {
        status: 'needs-user',
        dialog: planned.needsUser,
        screenshot: state?.screenshot ?? null,
        reason: planned.needsUser.reason || 'dialog requires user decision',
        steps: step,
      };
    }

    const { tool, args } = planned;
    if (!isTaskTool(taskType, tool)) {
      return { status: 'failed', reason: `tool ${tool} not allowed for task ${taskType}`, steps: step };
    }
    if (tool === 'click' && planned.dialogTitle !== undefined) {
      if (!isDialogAllowed(planned.dialogTitle, planned.dialogButton)) {
        return {
          status: 'needs-user',
          dialog: { title: planned.dialogTitle, button: planned.dialogButton },
          screenshot: state?.screenshot ?? null,
          reason: `dialog not in allowlist: "${planned.dialogTitle}" / "${planned.dialogButton}"`,
          steps: step,
        };
      }
    }
    const size = resolveSize(state, windowSize);
    const xy = extractXY(args);
    if (xy && !size) {
      return { status: 'failed', reason: 'cannot determine window size for coordinate clamping — refusing pixel action', steps: step };
    }
    if (xy && !xy.every(([x, y]) => isWithinWindow(x, y, size))) {
      return { status: 'failed', reason: 'pixel coordinates outside Premiere window — refusing', steps: step };
    }

    let rung = 'element';
    while (true) {
      let callArgs = { ...args, target };
      if (rung === 'pixel') {
        const center = tokenCenter(planned, state);
        if (!center) {
          return { status: 'failed', reason: 'pixel escalation impossible — element bounds unknown', steps: step };
        }
        callArgs = { ...callArgs, x: center.x, y: center.y };
        delete callArgs.element_token;
        callArgs.delivery_mode = 'background';
      } else if (rung === 'foreground') {
        callArgs.delivery_mode = 'foreground';
      }
      let result;
      try {
        progress({ step, tool, rung });
        result = parseDriverResult(await driver.callTool(tool, callArgs));
      } catch (err) {
        return cancelledOrFailed(err, step);
      }
      const decision = decideNextAction(result, {
        step,
        maxSteps: limitSteps,
        maxMs: limitMs,
        elapsedMs: Date.now() - startTime,
      });
      if (decision.action === 'proceed') break;
      if (decision.action === 'escalate') {
        if (decision.mode === 'pixel' && rung === 'element') {
          rung = 'pixel';
          continue;
        }
        if (decision.mode === 'foreground' && (rung === 'element' || rung === 'pixel')) {
          rung = 'foreground';
          continue;
        }
        return { status: 'failed', reason: `escalation ${decision.mode} unavailable from rung ${rung} (driver: ${decision.reason})`, steps: step };
      }
      if (decision.action === 'reread') break;
      return { status: 'failed', reason: decision.reason, steps: step, lastResult: result };
    }

    try {
      state = await readState();
    } catch (err) {
      return cancelledOrFailed(err, step);
    }
  }
}

// ---- open_app (launch + verify, no observe-first loop) ----------------------
// open_app is NOT an observe → act loop: there is no window to read before
// the app exists. It resolves the app, spawns it from the trusted process
// (never via the driver's launch_app tool — that tool stays denied at
// every layer), then verifies through the driver: the spawned pid owns a
// window, or at least the process is still alive when the poll budget
// ends. Every outcome is reported honestly; a launch whose window was
// never observed is 'succeeded' ONLY when the process is alive, and it
// says windowVerified:false — never a claimed window that was not seen.
//
// Resolution order: explicit absolute appPath → host id (detector) →
// display-name alias (premiere / aftereffects) → bare name via PATH
// (no separators; Windows also tries name.exe). Anything else fails
// before any spawn. Windows refuses non-.exe paths (no shell, no .bat).

const OPEN_APP_ALIASES = {
  premiere: 'premiere',
  'premiere pro': 'premiere',
  'adobe premiere pro': 'premiere',
  aftereffects: 'aftereffects',
  'after effects': 'aftereffects',
  'adobe after effects': 'aftereffects',
};

/** Defensive window-list normalizer (mirrors cua-ui.js normalizeWindows). */
export function normalizeProbeWindows(parsed) {
  const list = Array.isArray(parsed) ? parsed : parsed?.windows;
  if (!Array.isArray(list)) return [];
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
  return windows;
}

function isAbsoluteAny(p) {
  return path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
}

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve what open_app should launch. Returns
 * { ok:true, exePath, host, displayName } or { ok:false, error }.
 * hostExe: (host) => { found, path } — the runner wires it to its host
 * exe resolution; tests inject it. Pure except for the injected fs/env.
 */
export function resolveOpenAppTarget(params = {}, {
  hostExe = null,
  existsSync = fs.existsSync,
  pathEnv = process.env.PATH || '',
  platform = process.platform,
} = {}) {
  // Platform-appropriate joining: the injected platform may differ from
  // the host (tests run win32 logic on Linux).
  const join = platform === 'win32' ? path.win32.join : path.join;
  const basename = platform === 'win32' ? path.win32.basename : path.basename;
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const fail = (error) => ({ ok: false, error });
  const appPath = typeof params.appPath === 'string' ? params.appPath.trim() : '';
  if (appPath) {
    if (!isAbsoluteAny(appPath)) return fail('open_app appPath must be an absolute path');
    if (platform === 'win32' && !appPath.toLowerCase().endsWith('.exe')) {
      return fail('open_app refuses non-.exe paths on Windows (no shell launches)');
    }
    try {
      if (!existsSync(appPath)) return fail(`open_app path does not exist: ${appPath}`);
    } catch {
      return fail(`open_app path does not exist: ${appPath}`);
    }
    return { ok: true, exePath: appPath, host: null, displayName: basename(appPath) };
  }
  const hostParam = typeof params.host === 'string' ? params.host.trim().toLowerCase() : '';
  const nameParam = typeof params.appName === 'string' ? params.appName.trim().toLowerCase() : '';
  const host = hostParam || OPEN_APP_ALIASES[nameParam] || null;
  if (host) {
    if (typeof hostExe !== 'function') return fail(`open_app host "${host}" cannot be resolved (no host resolver)`);
    let found = null;
    try {
      found = hostExe(host);
    } catch {
      found = null;
    }
    if (!found || !found.found || !found.path) {
      const label = host === 'aftereffects' ? 'After Effects' : 'Premiere Pro';
      return fail(`${label} executable not detected; cannot open it.`);
    }
    return { ok: true, exePath: found.path, host, displayName: labelForHost(host) };
  }
  if (nameParam) {
    if (nameParam.includes('/') || nameParam.includes('\\')) {
      return fail('open_app appName must be a bare name or a known app (use appPath for absolute paths)');
    }
    const candidates = platform === 'win32' ? [`${nameParam}.exe`, nameParam] : [nameParam];
    for (const dir of String(pathEnv).split(delimiter)) {
      if (!dir) continue;
      for (const name of candidates) {
        const full = join(dir, name);
        try {
          if (existsSync(full)) return { ok: true, exePath: full, host: null, displayName: name };
        } catch { /* keep scanning */ }
      }
    }
    return fail(`open_app could not resolve "${params.appName}" on PATH`);
  }
  return fail('open_app requires params.appPath, params.host, or params.appName (nothing guessed)');
}

function labelForHost(host) {
  return host === 'aftereffects' ? 'After Effects' : 'Premiere Pro';
}

function defaultSpawn(exePath) {
  const child = spawn(exePath, [], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return child;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Spawn + verify an app. driver must already be started (its manifest is
 * built for exePath by the runner). Returns an executor-style outcome
 * plus open_app extras: { launched, pid, windowVerified, window }.
 */
export async function runOpenAppTask({
  driver,
  exePath,
  displayName = '',
  spawnFn = null,
  isAliveFn = null,
  pollMs = 1000,
  maxMs = 120000,
  onProgress = null,
} = {}) {
  if (!driver || typeof driver.callTool !== 'function') {
    return { status: 'failed', reason: 'open_app requires a started driver', steps: 0, launched: false };
  }
  if (!exePath) {
    return { status: 'failed', reason: 'open_app requires a resolved exePath', steps: 0, launched: false };
  }
  const spawnIt = spawnFn || defaultSpawn;
  const isAlive = isAliveFn || defaultIsAlive;
  const progress = (info) => {
    if (typeof onProgress === 'function') {
      try { onProgress(info); } catch {}
    }
  };

  // Best-effort before-snapshot (a failed probe must not block the launch).
  let beforeIds = new Set();
  try {
    const raw = await driver.callTool('list_windows', {});
    for (const w of normalizeProbeWindows(parseDriverResult(raw))) {
      if (w.window_id !== null) beforeIds.add(String(w.window_id));
    }
  } catch { /* probe failed; pid matching still works below */ }

  let child;
  try {
    child = spawnIt(exePath);
  } catch (err) {
    return { status: 'failed', reason: `open_app spawn failed: ${err?.message || String(err)}`, steps: 0, launched: false };
  }
  const pid = child?.pid ?? null;
  if (!pid) {
    return { status: 'failed', reason: 'open_app spawn returned no pid', steps: 0, launched: false };
  }
  progress({ step: 1, tool: 'spawn', rung: 'spawn' });

  const startedAt = Date.now();
  let step = 1;
  while (Date.now() - startedAt < maxMs) {
    step += 1;
    let windows = [];
    try {
      const raw = await driver.callTool('list_windows', {});
      windows = normalizeProbeWindows(parseDriverResult(raw));
    } catch {
      windows = [];
    }
    const byPid = windows.find((w) => w.pid === pid);
    if (byPid) {
      return {
        status: 'succeeded', steps: step, launched: true, pid,
        windowVerified: true, window: byPid, exePath, displayName,
      };
    }
    const fresh = windows.find((w) => w.window_id !== null && !beforeIds.has(String(w.window_id)));
    if (fresh && !isAlive(pid)) {
      // Spawned process is gone but a new window appeared — do not claim it.
      return {
        status: 'failed', reason: 'open_app process exited before its window could be matched', steps: step,
        launched: false, pid, windowVerified: false, exePath, displayName,
      };
    }
    if (!isAlive(pid)) {
      return {
        status: 'failed', reason: 'open_app process exited without showing a window', steps: step,
        launched: false, pid, windowVerified: false, exePath, displayName,
      };
    }
    if (fresh) {
      // Process alive and a new window appeared, but it is not provably
      // ours (pid mismatch) — report it as a candidate, honestly.
      return {
        status: 'succeeded', steps: step, launched: true, pid,
        windowVerified: false, window: fresh, exePath, displayName,
        note: 'process is alive and a new window appeared, but it could not be matched to the spawned pid',
      };
    }
    await sleep(pollMs);
  }
  // Budget spent: alive process = launched (window probe may lag or the
  // probe shape may differ); dead process = failed. Never claim a window.
  if (isAlive(pid)) {
    return {
      status: 'succeeded', steps: step, launched: true, pid,
      windowVerified: false, window: null, exePath, displayName,
      note: 'process is alive but no window was observed within the poll budget',
    };
  }
  return {
    status: 'failed', reason: 'open_app process exited without showing a window', steps: step,
    launched: false, pid, windowVerified: false, exePath, displayName,
  };
}

// ---- General tasks: run_steps + focused-window resolution ----------------
// Boss decision 2026-10-24: open CUA up — any task on the whole PC.
// The general executor deliberately has NO dialog guard, NO host
// pinning, and NO fixed planner: the calling LLM composes the steps and
// decides what to click. What it DOES enforce: step shape validation,
// window-local coordinate clamps, the element → pixel → foreground
// ladder, step/time budgets, fail-fast on driver refusals, and cancel
// propagation. Observations (tree + screenshot) are returned to the
// CALLER in memory only — never logged, never written to disk (the
// audit path redacts them; task-events never sees them).

export const GENERAL_STEP_KINDS = ['click', 'drag', 'type', 'key', 'menu', 'wait', 'observe'];

const GENERAL_STEP_KEYS = {
  click: ['kind', 'element_token', 'x', 'y'],
  drag: ['kind', 'element_token', 'from_x', 'from_y', 'to_x', 'to_y'],
  type: ['kind', 'element_token', 'text'],
  key: ['kind', 'key', 'keys'],
  menu: ['kind', 'menu_path'],
  wait: ['kind', 'ms'],
  observe: ['kind'],
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isCappedString(v, max) {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}

/** Validate one general step. Returns { ok:true, step } or { ok:false, error }. */
export function validateGeneralStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { ok: false, error: 'each step must be an object' };
  }
  const kind = step.kind;
  if (!GENERAL_STEP_KINDS.includes(kind)) {
    return { ok: false, error: `unknown step kind ${String(kind)} (expected one of ${GENERAL_STEP_KINDS.join(', ')})` };
  }
  for (const key of Object.keys(step)) {
    if (!GENERAL_STEP_KEYS[kind].includes(key)) {
      return { ok: false, error: `step key "${key}" is not allowed for kind "${kind}"` };
    }
  }
  switch (kind) {
    case 'click': {
      const hasToken = isCappedString(step.element_token, 1024);
      const hasXY = isFiniteNumber(step.x) && isFiniteNumber(step.y);
      if (!hasToken && !hasXY) return { ok: false, error: 'click requires element_token or x/y' };
      return { ok: true, step: { kind, ...(hasToken ? { element_token: step.element_token } : {}), ...(hasXY ? { x: step.x, y: step.y } : {}) } };
    }
    case 'drag': {
      if (!isFiniteNumber(step.to_x) || !isFiniteNumber(step.to_y)) {
        return { ok: false, error: 'drag requires to_x/to_y' };
      }
      const hasFrom = isFiniteNumber(step.from_x) && isFiniteNumber(step.from_y);
      const hasToken = isCappedString(step.element_token, 1024);
      if (!hasFrom && !hasToken) return { ok: false, error: 'drag requires from_x/from_y or element_token' };
      return { ok: true, step: { kind, ...(hasToken ? { element_token: step.element_token } : {}), ...(hasFrom ? { from_x: step.from_x, from_y: step.from_y } : {}), to_x: step.to_x, to_y: step.to_y } };
    }
    case 'type': {
      if (!isCappedString(step.text, 4096)) return { ok: false, error: 'type requires non-empty text (max 4096 chars)' };
      const hasToken = isCappedString(step.element_token, 1024);
      return { ok: true, step: { kind, ...(hasToken ? { element_token: step.element_token } : {}), text: step.text } };
    }
    case 'key': {
      const hasKey = isCappedString(step.key, 32);
      const hasKeys = Array.isArray(step.keys) && step.keys.length > 0 && step.keys.length <= 8 && step.keys.every((k) => isCappedString(k, 32));
      if (hasKey === hasKeys) return { ok: false, error: 'key requires exactly one of key (single) or keys (array of 1-8)' };
      return { ok: true, step: hasKey ? { kind, key: step.key } : { kind, keys: [...step.keys] } };
    }
    case 'menu': {
      if (!Array.isArray(step.menu_path) || step.menu_path.length === 0 || step.menu_path.length > 8 || !step.menu_path.every((l) => isCappedString(l, 256))) {
        return { ok: false, error: 'menu requires menu_path of 1-8 labels' };
      }
      return { ok: true, step: { kind, menu_path: [...step.menu_path] } };
    }
    case 'wait': {
      if (!isFiniteNumber(step.ms) || step.ms <= 0 || step.ms > 60000) {
        return { ok: false, error: 'wait requires ms between 1 and 60000' };
      }
      return { ok: true, step: { kind, ms: step.ms } };
    }
    case 'observe':
      return { ok: true, step: { kind } };
    default:
      return { ok: false, error: `unhandled step kind ${kind}` };
  }
}

/** Validate a whole steps array. Returns { ok:true, steps } or { ok:false, error }. */
export function validateGeneralSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, error: 'run_steps requires a non-empty steps array' };
  }
  if (steps.length > 200) {
    return { ok: false, error: 'steps array exceeds 200 (absurd-input guard; the runtime step budget still applies)' };
  }
  const out = [];
  for (let i = 0; i < steps.length; i++) {
    const checked = validateGeneralStep(steps[i]);
    if (!checked.ok) return { ok: false, error: `step ${i + 1}: ${checked.error}` };
    out.push(checked.step);
  }
  return { ok: true, steps: out };
}

// Defensive read of one raw list_windows entry, keeping the focus flags
// that normalizeProbeWindows drops (focus is how a null target resolves).
function focusFlag(entry) {
  for (const key of ['focused', 'is_focused', 'foreground', 'is_foreground', 'active', 'is_active', 'has_focus']) {
    if (entry[key] === true) return true;
  }
  return false;
}

/**
 * Resolve the currently focused window from a raw list_windows result
 * (array or {windows}). Returns { ok:true, target, window } or
 * { ok:false, error, windows } — the failure ALWAYS carries the full
 * normalized window list so the caller can pick explicitly. Never
 * guesses: zero or multiple focused entries both fail.
 */
export function resolveFocusedWindow(parsed) {
  const list = Array.isArray(parsed) ? parsed : parsed?.windows;
  const windows = normalizeProbeWindows(parsed);
  if (!Array.isArray(list)) {
    return { ok: false, error: 'window probe returned no window list — pass an explicit target {pid, window_id}', windows };
  }
  const entries = [];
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
    entries.push({ title, pid, window_id: windowId, focused: focusFlag(entry) });
  }
  const focused = entries.filter((e) => e.focused);
  if (focused.length === 1) {
    const w = focused[0];
    if (w.pid === null || w.window_id === null) {
      return { ok: false, error: 'focused window has no usable pid/window_id — pass an explicit target', windows };
    }
    return {
      ok: true,
      target: { kind: 'window', pid: w.pid, window_id: w.window_id },
      window: { title: w.title, pid: w.pid, window_id: w.window_id },
    };
  }
  if (focused.length === 0) {
    return { ok: false, error: 'no focused window could be identified from the window list — pass an explicit target {pid, window_id}', windows };
  }
  return { ok: false, error: 'multiple windows report focused — pass an explicit target {pid, window_id}', windows };
}

function observationFromState(state, target, window) {
  let win = window || null;
  if (!win && state && typeof state === 'object') {
    const title = state.window_title || state.title || null;
    if (title) win = { title: String(title), pid: target?.pid ?? null, window_id: target?.window_id ?? null };
  }
  return {
    target: target ? { kind: 'window', pid: target.pid, window_id: target.window_id } : null,
    window: win,
    elements: Array.isArray(state?.elements) ? state.elements : [],
    degraded: state?.degraded === true,
    screenshot: typeof state?.screenshot === 'string' ? state.screenshot : null,
    size: resolveSize(state, null),
  };
}

// Short target descriptor for step results: what was acted on, never
// typed text content (only its length) and never screenshot bytes.
function describeStepTarget(step) {
  switch (step.kind) {
    case 'click':
      return step.element_token ? 'element_token' : `(${step.x},${step.y})`;
    case 'drag':
      return step.element_token ? `element_token→(${step.to_x},${step.to_y})` : `(${step.from_x},${step.from_y})→(${step.to_x},${step.to_y})`;
    case 'type':
      return `${step.text.length} chars${step.element_token ? ' via element_token' : ''}`;
    case 'key':
      return step.key || step.keys.join('+');
    case 'menu':
      return step.menu_path.join(' > ');
    default:
      return step.kind;
  }
}

// Map one validated general step to a driver tool call. Returns
// { tool, args } or { error }. Drag with only an element_token resolves
// the drag source from the current tree's bounds center (same helper the
// fixed loop uses for pixel escalation).
function mapGeneralStep(step, state) {
  switch (step.kind) {
    case 'click':
      if (step.element_token) return { tool: 'click', args: { element_token: step.element_token } };
      return { tool: 'click', args: { x: step.x, y: step.y } };
    case 'drag': {
      let from = null;
      if (step.element_token) {
        const center = tokenCenter({ args: { element_token: step.element_token } }, state);
        if (center) from = center;
      }
      if (!from) {
        if (typeof step.from_x !== 'number') {
          return { error: 'drag element_token not found in current tree and no from_x/from_y given' };
        }
        from = { x: step.from_x, y: step.from_y };
      }
      return { tool: 'drag', args: { from_x: from.x, from_y: from.y, to_x: step.to_x, to_y: step.to_y } };
    }
    case 'type':
      return { tool: 'type_text', args: step.element_token ? { element_token: step.element_token, text: step.text } : { text: step.text } };
    case 'key':
      return step.key ? { tool: 'press_key', args: { key: step.key } } : { tool: 'hotkey', args: { keys: step.keys } };
    case 'menu':
      return { tool: 'invoke_menu', args: { menu_path: step.menu_path } };
    default:
      return { error: `unmappable step kind ${step.kind}` };
  }
}

/**
 * Execute a general steps array against one window target through an
 * already-started driver. Observe-first (screenshot context), then one
 * step at a time with a fresh read after every step. Returns an
 * executor-style outcome plus stepResults (per-step tool/effect, no
 * bytes), observations (one per explicit observe step + the final
 * observation), and lastObservation. Screenshots travel ONLY inside
 * observations, in memory, for the caller to forward to the LLM —
 * never logged here (the audit path redacts them).
 */
export async function runGeneralSteps({
  driver,
  steps = [],
  target,
  maxSteps = null,
  maxMs = null,
  windowSize = null,
  window = null,
  onProgress = null,
} = {}) {
  const task = CUA_TASKS['run_steps'];
  const limitSteps = maxSteps ?? task.maxSteps;
  const limitMs = maxMs ?? task.maxMs;
  const validated = validateGeneralSteps(steps);
  if (!validated.ok) {
    return { status: 'failed', reason: validated.error, steps: 0, stepResults: [], observations: [], lastObservation: null };
  }
  const list = validated.steps;
  if (list.length > limitSteps) {
    return { status: 'failed', reason: `steps (${list.length}) exceed step budget (${limitSteps})`, steps: 0, stepResults: [], observations: [], lastObservation: null };
  }
  const startTime = Date.now();
  const progress = (info) => {
    if (typeof onProgress === 'function') {
      try { onProgress(info); } catch {}
    }
  };
  const stepResults = [];
  const observations = [];
  const failWith = (reason, doneCount) => ({ status: 'failed', reason, steps: doneCount, stepResults, observations, lastObservation });

  async function readState() {
    const raw = await driver.callTool('get_window_state', { target, include_screenshot: true });
    return parseDriverResult(raw);
  }

  let state;
  try {
    state = await readState();
  } catch (err) {
    return { ...cancelledOrFailed(err, 0), stepResults, observations, lastObservation: null };
  }
  let lastObservation = observationFromState(state, target, window);

  for (let i = 0; i < list.length; i++) {
    const stepNo = i + 1;
    const step = list[i];
    if (Date.now() - startTime >= limitMs) {
      return failWith(`time budget exceeded (${Date.now() - startTime}ms/${limitMs}ms) at step ${stepNo}`, i);
    }
    if (step.kind === 'wait') {
      const remaining = limitMs - (Date.now() - startTime);
      if (step.ms > remaining) {
        return failWith(`wait of ${step.ms}ms exceeds remaining time budget (${remaining}ms)`, i);
      }
      await sleep(step.ms);
      stepResults.push({ kind: 'wait', ms: step.ms, status: 'done' });
      progress({ step: stepNo, tool: 'wait', rung: 'wait' });
      try {
        state = await readState();
      } catch (err) {
        return { ...cancelledOrFailed(err, stepNo), stepResults, observations, lastObservation };
      }
      lastObservation = observationFromState(state, target, window);
      continue;
    }
    if (step.kind === 'observe') {
      try {
        state = await readState();
      } catch (err) {
        return { ...cancelledOrFailed(err, stepNo), stepResults, observations, lastObservation };
      }
      lastObservation = observationFromState(state, target, window);
      observations.push(lastObservation);
      stepResults.push({ kind: 'observe', status: 'done', elements: lastObservation.elements.length, degraded: lastObservation.degraded });
      progress({ step: stepNo, tool: 'get_window_state', rung: 'observe' });
      continue;
    }

    const mapped = mapGeneralStep(step, state);
    if (mapped.error) {
      return failWith(`step ${stepNo} (${step.kind}): ${mapped.error}`, i);
    }
    const { tool, args } = mapped;
    if (!isTaskTool('run_steps', tool)) {
      return failWith(`step ${stepNo}: tool ${tool} not allowed for run_steps`, i);
    }
    const size = resolveSize(state, windowSize);
    const xy = extractXY(args);
    if (xy && !size) {
      return failWith(`step ${stepNo}: cannot determine window size for coordinate clamping — refusing pixel action`, i);
    }
    if (xy && !xy.every(([x, y]) => isWithinWindow(x, y, size))) {
      return failWith(`step ${stepNo}: pixel coordinates outside observed window — refusing`, i);
    }

    // Escalation ladder, same as the fixed loop: element → pixel →
    // foreground. No dialog guard here by design (general tasks act on
    // any dialog; the LLM decides, the result reports).
    let rung = 'element';
    let stepFailure = null;
    let stepDone = false;
    while (!stepDone && !stepFailure) {
      let callArgs = { ...args, target };
      if (rung === 'pixel') {
        const center = tokenCenter({ args }, state);
        if (!center) { stepFailure = `step ${stepNo}: pixel escalation impossible — element bounds unknown`; break; }
        callArgs = { ...callArgs, x: center.x, y: center.y };
        delete callArgs.element_token;
        callArgs.delivery_mode = 'background';
      } else if (rung === 'foreground') {
        callArgs.delivery_mode = 'foreground';
      }
      let result;
      try {
        progress({ step: stepNo, tool, rung });
        result = parseDriverResult(await driver.callTool(tool, callArgs));
      } catch (err) {
        return { ...cancelledOrFailed(err, stepNo), stepResults, observations, lastObservation };
      }
      const decision = decideNextAction(result, {
        step: stepNo,
        maxSteps: limitSteps,
        maxMs: limitMs,
        elapsedMs: Date.now() - startTime,
      });
      if (decision.action === 'proceed') stepDone = true;
      else if (decision.action === 'escalate') {
        if (decision.mode === 'pixel' && rung === 'element') { rung = 'pixel'; continue; }
        if (decision.mode === 'foreground' && (rung === 'element' || rung === 'pixel')) { rung = 'foreground'; continue; }
        stepFailure = `step ${stepNo}: escalation ${decision.mode} unavailable from rung ${rung} (driver: ${decision.reason})`;
      } else if (decision.action === 'reread') stepDone = true;
      else stepFailure = `step ${stepNo}: ${decision.reason}`;
    }
    if (stepFailure) {
      return failWith(stepFailure, i);
    }
    stepResults.push({ kind: step.kind, tool, status: 'done', rung, target: describeStepTarget(step) });
    try {
      state = await readState();
    } catch (err) {
      return { ...cancelledOrFailed(err, stepNo), stepResults, observations, lastObservation };
    }
    lastObservation = observationFromState(state, target, window);
  }

  observations.push(lastObservation);
  return { status: 'succeeded', steps: list.length, stepResults, observations, lastObservation };
}
