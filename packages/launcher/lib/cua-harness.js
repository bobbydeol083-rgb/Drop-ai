// Drop AI — CUA (trycua/cua-driver) harness policy layer.
// Copyright by Dork Industry.
//
// This file is the SAFETY core of Drop AI's hands-on editing: it decides
// what the CUA driver may ever be asked to do, and what each driver result
// means. It contains NO driver process and NO MCP client yet — those are
// the next pieces (they need the cua-driver binary + a Windows machine to
// test the handshake against). Everything here is pure logic, so it is
// unit-testable without a driver, a desktop, or Premiere.
//
// VERIFIED CONTRACT (cua.ai docs, read 2026-10-22 — not the earlier summary):
// - Transport: `cua-driver mcp` over stdio. On Windows/Linux the MCP process
//   owns its runtime and exits on stdin EOF (so closing stdin is a clean
//   stop, no orphan daemon). One-shot `cua-driver call` commands each get a
//   DISPOSABLE session, so multi-step tasks MUST hold one persistent MCP
//   connection — never one-shot per step (tokens/snapshots would not survive).
// - Sessions: one implicit session per MCP connection, reused by unnamed
//   calls, cleaned up on close / end_session / 5 idle minutes. Pass one
//   `session` label on every call of a task (readable name + cursor badge,
//   NOT a credential). After idle expiry, tokens/snapshots stay invalid —
//   observe again before acting. Native input is admitted one action at a
//   time: tasks serialize, never parallelize.
// - Targets: every input tool names its target per call:
//   {kind:"window", pid, window_id} (window-local screenshot pixels) or
//   {kind:"desktop", display_id} (foreground only). Drop AI uses WINDOW
//   targets ONLY (never desktop, never get_desktop_state). A pid owning
//   several top-level windows without a window_id is refused with
//   ambiguous_window_target; a pid with no eligible window returns
//   window_target_not_found. A window action needs a screenshot read of
//   that window in the SAME session first (screenshot_context_missing
//   otherwise) — so every task reads before it acts.
// - Action ladder (background first): 1. element_token (UI Automation
//   Invoke on Windows — the ONLY rung the driver can verify itself),
//   2. pixel (x,y from the same screenshot; for keyboard tools the pixel
//   click first gives the field renderer focus — how to type into
//   Chromium/Electron inputs, i.e. Premiere's CEP panels), 3. page
//   (browser tabs over CDP — NOT applicable to Premiere desktop),
//   4. foreground (raise, act, restore — only after background reports it
//   did not land). Each response reports effect + escalation + verified.
// - Results: effect confirmed (read back through accessibility) /
//   unverifiable / suspected_noop / partial / refused; escalation
//   {recommended: "px" | "page" | "foreground", reason} when a next rung
//   exists; verified true only for accessibility read-back. "A delivered
//   event is not an applied change": Electron/Chromium content can echo a
//   write it did not apply, so the driver reports those as unverifiable —
//   after ANYTHING short of confirmed, observe again and check. Refusals
//   carry a code + recovery hint; stale_element_token means snapshot
//   again, not that the element route is broken. get_window_state may
//   return degraded:true (no actionable elements — e.g. a non-accessible
//   surface) — then elements:[] is incomplete and the task acts by pixel
//   on the screenshot in the same response.
// - Permissions (all layers must pass, each can only narrow): hard
//   invariants, built-in tool/risk map, admin policy, user policy,
//   permission mode, capability manifest, launch grant. The TRUSTED
//   LAUNCHER fixes mode + manifest + grants at startup; an agent cannot
//   widen them from a tool call, and a running daemon cannot be
//   reconfigured (restart it). Modes: standard (default), bounded
//   (REQUIRES a capability manifest; in-scope silent, else denied),
//   unrestricted (bypasses checks, NO prompt-injection protection —
//   NEVER used by Drop AI; unrestricted alone fails closed anyway).
//   For `cua-driver mcp` on Windows/Linux the settings come from env:
//   CUA_DRIVER_PERMISSION_MODE, CUA_DRIVER_CAPABILITY_MANIFEST_FILE,
//   CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED=1, CUA_DRIVER_POLICY_FILE.
//   Bounded needs manifest + approval; a missing half FAILS STARTUP
//   (never falls back to standard). The HTTP MCP listener is OFF unless
//   CUA_DRIVER_RS_MCP_HTTP_PORT is set — Drop AI never sets it (stdio
//   only, no network exposure) and never sets
//   CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS.
// - Manifest (v3, deny by default): a tool must be in allow.tools AND
//   every resource it touches must match. Apps by ABSOLUTE executable on
//   Windows/Linux (bundle_id on macOS); terminate: driver_launched only
//   kills processes this runtime started (Drop AI never terminates
//   Premiere, so kill_app is not in allow.tools at all). Files roots are
//   compared by canonical path component. desktop.display:false means
//   no full-display capture / screen-coordinate input. A manifest listing
//   browser origins may ONLY use typed browser_* tools, and generic
//   tools + browser origins together refuse to start — so Drop AI's
//   desktop manifest has NO browser section (Premiere only).
// - Policy (YAML or Rego, deny by default once set, loaded once at
//   startup, missing/invalid file STOPS the daemon): evaluation is
//   deny.tools → allow.tools → matching allow.rules → deny. Drop AI
//   adds a policy as defense-in-depth: type_text is allowed ONLY via a
//   rule (max 500 chars, printable ASCII + newline/tab — no control
//   characters smuggled into dialogs), and the dangerous tools are
//   denied outright. Policies do not filter responses, rate-limit, or
//   authenticate callers — so the harness bounds below still apply.
// - Packaging: the npm package does NOT bundle the driver binary. The
//   launcher must ship it as a signed resource OUTSIDE Electron's ASAR
//   archive, with its executable bit (or detect an existing install and
//   guide the user). The perception extension (OmniParser, AGPL-3.0-only)
//   is NOT bundled (license review required); without it,
//   parse_visual_regions returns not_installed and the harness continues
//   with tree/pixels (Windows parsing is 8–9s/screenshot anyway —
//   last resort, not the default).
// - Validation philosophy (the docs', matching Drop AI's): "A tool
//   returning ok is not evidence." Premiere's surfaces need their own
//   validation on the user's machine (Effects/timeline/menus/dialogs
//   tree richness, background vs foreground drags, invoke_menu resolving
//   the Graphics menu, integrity levels, CEP windows confusing targeting).

import path from 'node:path';

// Production tool allowlist: the ONLY tools Drop AI's harness may ever
// call. Everything else (kill_app, launch_app, clipboard_*, browser_*,
// get_desktop_state, shell_execute, ...) is denied by the manifest, the
// policy, AND this list (triple bound).
export const CUA_ALLOWED_TOOLS = [
  'start_session',
  'end_session',
  'list_windows',
  'list_apps',
  'get_window_state',
  'verify_state',
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
  'invoke_menu',
  'run_steps',
  'set_agent_cursor_enabled',
  'get_session',
];

// Explicitly denied (checked first, even if ever added to allowed by mistake).
export const CUA_DENIED_TOOLS = [
  'kill_app',
  'launch_app',
  'bring_to_front',
  'set_window_frame',
  'clipboard_read',
  'clipboard_write',
  'get_desktop_state',
  'get_screen_size',
  'get_cursor_position',
  'zoom',
  'set_value',
  'move_cursor',
  'mouse_button_down',
  'mouse_button_up',
  'mouse_drag',
  'parallel_mouse_drag',
  'page',
  'get_browser_state',
  'browser_prepare',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_pointer',
  'browser_dialog',
  'browser_set_input_files',
  'browser_download',
  'parse_visual_regions',
  'shell_execute',
  'debug_window_info',
  'history_status',
  'history_query',
  'escalate_session',
  'get_session_state',
];

/** True only for tools the harness may call (allowlist wins, deny wins over allow). */
export function isAllowedTool(tool) {
  if (typeof tool !== 'string') return false;
  if (tool.startsWith('browser_')) return false;
  if (CUA_DENIED_TOOLS.includes(tool)) return false;
  return CUA_ALLOWED_TOOLS.includes(tool);
}

function yamlSingleQuoted(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function isAbsoluteAny(p) {
  return path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
}

/**
 * Build the bounded capability manifest (v3 YAML) for one CUA task run.
 * Premiere ONLY: one absolute executable, launch:false, windows:all,
 * desktop.display:false, no files section (no file-transfer tools are
 * allowed, so the driver performs no file IO — MOGRT paths reach Premiere
 * as typed text in the file picker, not as driver file reads).
 * Throws on a non-absolute exe path or a malformed expiry (fail closed —
 * never start the driver with a loose manifest).
 */
export function buildBoundedManifest({ premiereExePath, expiresAfter = '2h', idleTimeout = '20m' } = {}) {
  if (!premiereExePath || !isAbsoluteAny(premiereExePath)) {
    throw new Error('bounded manifest requires an absolute Premiere executable path');
  }
  if (!/^\d+[hm]$/.test(expiresAfter) || !/^\d+[hm]$/.test(idleTimeout)) {
    throw new Error('bounded manifest expiry must look like "2h" / "20m"');
  }
  const tools = CUA_ALLOWED_TOOLS.map((t) => `      - ${t}`).join('\n');
  return [
    'version: 3',
    `expires_after: ${expiresAfter}`,
    `idle_timeout: ${idleTimeout}`,
    'allow:',
    '  tools:',
    tools,
    '  resources:',
    '    apps:',
    `      - executable: ${yamlSingleQuoted(premiereExePath)}`,
    '        launch: false',
    '        windows: all',
    '    desktop:',
    '      display: false',
    '',
  ].join('\n');
}

/**
 * Build the defense-in-depth policy YAML. type_text is allowed ONLY via
 * its rule (max 500 chars, printable ASCII + newline/tab); every other
 * task tool is allowed with any arguments (the harness still clamps
 * coordinates to the Premiere window and pins the target — policy
 * constraints do not cover coordinates, so that bound lives in code).
 */
export function buildPolicyYaml() {
  const allowTools = CUA_ALLOWED_TOOLS.filter((t) => t !== 'type_text')
    .map((t) => `      - ${t}`)
    .join('\n');
  const denyTools = CUA_DENIED_TOOLS.map((t) => `      - ${t}`).join('\n');
  return [
    'allow:',
    '  tools:',
    allowTools,
    '  rules:',
    '    - tool: type_text',
    '      constraints:',
    '        text:',
    '          max_length: 500',
    "          pattern: '^[\\x20-\\x7E\\n\\t]*$'",
    'deny:',
    '  tools:',
    denyTools,
    '',
  ].join('\n');
}

// Refusal codes from the docs: fail honestly, never retry blindly.
// (stale_element_token is the exception — it means re-read, not fail.)
const REFUSAL_CODES = new Set([
  'permission_denied',
  'bounded_resource_outside_manifest',
  'ambiguous_window_target',
  'window_target_not_found',
  'session_ended',
  'screenshot_context_missing',
  'authorization_required',
  'authorization_suspended',
  'capture_expired',
  'capture_not_found',
  'background_unavailable',
]);

/**
 * Decide the harness's next move from one driver tool result.
 * Returns {action, reason, mode?}:
 * - proceed: the effect was confirmed (read back) — the step landed.
 * - escalate: climb the ladder (mode 'pixel' or 'foreground') per the
 *   driver's recommendation, within budget.
 * - reread: observe again (fresh get_window_state) and verify whether the
 *   change landed despite the driver not confirming it.
 * - fail: stop the task honestly (refusal, budget, unknown result, or a
 *   browser rung recommended for a desktop task).
 * A confirmed effect wins even at the budget edge (success is success);
 * every other outcome past budget fails (never keep clicking).
 */
export function decideNextAction(result, ctx = {}) {
  const maxSteps = ctx.maxSteps ?? 25;
  const maxMs = ctx.maxMs ?? 120000;
  const step = ctx.step ?? 0;
  const elapsedMs = ctx.elapsedMs ?? 0;
  const effect = result?.effect;
  const code = result?.code;

  if (effect === 'confirmed') {
    return { action: 'proceed', reason: 'effect confirmed (read back through accessibility)' };
  }
  if (code === 'stale_element_token') {
    return { action: 'reread', reason: 'snapshot replaced — re-read before acting' };
  }
  if (step >= maxSteps || elapsedMs >= maxMs) {
    return { action: 'fail', reason: `budget exceeded (step ${step}/${maxSteps}, ${elapsedMs}ms/${maxMs}ms)` };
  }
  if (effect === 'refused' || (code && REFUSAL_CODES.has(code))) {
    return { action: 'fail', reason: `driver refused (${code || effect})` };
  }
  if (effect === 'unverifiable' || effect === 'suspected_noop' || effect === 'partial') {
    const rec = result?.escalation?.recommended;
    if (rec === 'px') return { action: 'escalate', mode: 'pixel', reason: 'driver recommends pixel rung' };
    if (rec === 'foreground') return { action: 'escalate', mode: 'foreground', reason: 'driver recommends foreground rung' };
    if (rec === 'page') return { action: 'fail', reason: 'driver recommends browser rung, not applicable to Premiere desktop' };
    return { action: 'reread', reason: `effect ${effect} with no escalation — observe again and verify` };
  }
  return { action: 'fail', reason: `unknown driver result (effect=${effect}, code=${code})` };
}

/**
 * Window-local coordinate clamp check. Drag/click coordinates are
 * window-local screenshot pixels (the space get_window_state returns),
 * so bounds are the screenshot's {width, height} — NOT desktop coords.
 * Out-of-bounds coordinates are refused (the harness never calls).
 */
export function isWithinWindow(x, y, size) {
  if (typeof x !== 'number' || typeof y !== 'number') return false;
  if (!size || typeof size.width !== 'number' || typeof size.height !== 'number') return false;
  return x >= 0 && x <= size.width && y >= 0 && y <= size.height;
}

// Task types. The five fixed tasks are narrow, taught, and guarded
// (notably the dialog allowlist, which belongs ONLY to
// dismiss-known-dialog: any other FIXED task that meets a dialog FAILS
// with a screenshot to the user instead of clicking). Since 2026-10-24
// (boss decision: open CUA up — any task on the whole PC) there is also
// the general `run_steps` task: an ordered steps array the calling LLM
// composes, executed on any window on the desktop. General tasks have
// NO dialog allowlist, NO host pinning, and NO fixed-task gate — the
// LLM decides what to click, and the result reports what was clicked.
// What stays for ALL tasks: the global tool allowlist below, single-
// flight, step/time budgets, audit log, user stop wins, driver stopped
// in finally. Each task lists its own tool subset (narrower than the
// global allowlist), its step/time budget, and its notes.
export const CUA_TASKS = {
  'dismiss-known-dialog': {
    allowedTools: ['get_window_state', 'click', 'verify_state', 'end_session'],
    maxSteps: 10,
    maxMs: 60000,
    dialogAllowlist: [['File Import Failure', 'OK']],
    note: 'Only allowlisted (title, button) pairs may be clicked. Any other dialog → fail with screenshot to user, never click. The allowlist grows ONLY from observed, user-confirmed dialogs — never auto-added.',
  },
  'drag-transition': {
    allowedTools: ['get_window_state', 'list_windows', 'click', 'drag', 'scroll', 'verify_state', 'end_session'],
    maxSteps: 25,
    maxMs: 120000,
    dialogAllowlist: [],
    note: 'Effects panel → timeline cut. Requires handles (trim ~1s each side first, or detect missing handles and report instead of failing silently). Background first, pixel on escalation, foreground last.',
  },
  'install-mogrt': {
    allowedTools: ['get_window_state', 'invoke_menu', 'click', 'type_text', 'press_key', 'verify_state', 'end_session'],
    maxSteps: 25,
    maxMs: 120000,
    dialogAllowlist: [],
    note: 'Graphics menu → Install Motion Graphics Template → file picker → type the .mogrt path → Enter. Verify the template appears in Essential Graphics before reporting success.',
  },
  'pick-file': {
    allowedTools: ['get_window_state', 'click', 'type_text', 'press_key', 'verify_state', 'end_session'],
    maxSteps: 15,
    maxMs: 90000,
    dialogAllowlist: [],
    note: 'Generic file-picker driver (used by install-mogrt and any future picker step). Types an absolute path; the harness checks the path prefix against approved dirs before typing.',
  },
  'open_app': {
    allowedTools: ['list_windows', 'end_session'],
    maxSteps: 30,
    maxMs: 120000,
    dialogAllowlist: [],
    note: 'Launch an application by absolute path, known host id (premiere / aftereffects), or display-name alias, then verify its window appears. The launch itself is a spawn from the trusted launcher/MCP process (no shell, detached) — the driver NEVER launches: launch_app stays denied at every layer, and the driver is used only to observe/verify the new window. No window target is needed to start (there is no window yet); the runner skips the pinned-target requirement for this task only.',
  },
  // GENERAL task (boss decision 2026-10-24: open CUA up — any task on
  // the whole PC). Step kinds: click (element_token preferred, x/y
  // fallback), drag, type, key, menu, wait, observe. No dialog
  // allowlist, no host pinning, no fixed plan: the LLM composes the
  // steps and decides. The driver runs in its default standard mode
  // for this task (no Premiere-bound manifest — see
  // cua-driver-process.js), and the runner resolves a null target to
  // the focused window (never a guessed window). Budgets: 50 steps /
  // 300s by default, overridable per call like every other task.
  'run_steps': {
    allowedTools: ['get_window_state', 'list_windows', 'click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey', 'invoke_menu', 'verify_state', 'end_session'],
    maxSteps: 50,
    maxMs: 300000,
    dialogAllowlist: [],
    note: 'General step execution on any desktop window. Any dialog is actionable — the LLM decides what to click; the result reports what was clicked (tool, target, effect) and returns the final observation (tree + screenshot) plus one observation per explicit observe step, so the LLM can loop observe → decide → act. No needs-user gate for this task.',
  },
};

/** Task-level + global allowlist: BOTH must pass. */
export function isTaskTool(taskType, tool) {
  const task = CUA_TASKS[taskType];
  if (!task) return false;
  return task.allowedTools.includes(tool) && isAllowedTool(tool);
}

/** Exact (title, button) match against the dismiss task's allowlist. */
export function isDialogAllowed(title, button) {
  return CUA_TASKS['dismiss-known-dialog'].dialogAllowlist.some(
    ([t, b]) => t === title && b === button
  );
}
