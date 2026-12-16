// Drop AI — one bounded cua-driver MCP sidecar for one CUA task.
// Copyright by Dork Industry.
//
// Owns the driver process lifecycle + the bounded env. It does NOT decide
// what may be called (cua-harness.js does) and it does NOT execute tasks
// (the task executors do, on top of callTool). One instance = one task:
// start() spawns + handshakes, callTool() injects the task's session label,
// stop() ends the session + closes stdin (on Windows/Linux the driver
// exits on stdin EOF — no orphan daemon).
//
// Env hygiene (the launcher owns these; the agent cannot widen them):
// - Sets: CUA_DRIVER_PERMISSION_MODE=bounded,
//   CUA_DRIVER_CAPABILITY_MANIFEST_FILE=<fresh per-run manifest>,
//   CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED=1,
//   CUA_DRIVER_POLICY_FILE=<fresh per-run policy>.
// - DELETES from the child env even if present in the parent:
//   CUA_DRIVER_RS_MCP_HTTP_PORT (HTTP listener stays OFF — stdio only)
//   and CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS (never).
// - The manifest + policy are written FRESH per run into a launcher-owned
//   run dir (never reused across runs); the driver loads them at startup
//   and cannot be reconfigured mid-run (restart required).
// - The session label is fixed per task: callTool() injects it, and
//   refuses a caller-supplied DIFFERENT session (a session switch
//   mid-task would invalidate tokens — that is a harness bug, fail fast).
//
// Binary resolution (detectCuaDriver): bundled resource outside the ASAR
// (Electron resourcesPath) -> explicit CUA_DRIVER_PATH override
// (dev/diagnostics) -> PATH scan (no shell) ->
// %LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe (Windows).
// If none is found, start() throws a clear "not installed" error with the
// official installer reference — it never silently falls back to an
// unbounded mode.
// Audit: every tools/call + lifecycle event is appended via onAudit with
// screenshot/image payloads redacted (large + possibly private) and long
// strings truncated. The audit log is local-only (launcher logs).

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpStdioClient } from './mcp-stdio-client.js';
import { buildBoundedManifest, buildPolicyYaml } from './cua-harness.js';

/**
 * Resolve the driver binary AND say where it came from, so callers can
 * report an honest detection result (bundled / env / PATH / localappdata
 * / not found) instead of a bare boolean. Source order (2026-10-24):
 * bundled resource outside the ASAR (see electron-builder.yml
 * extraResources) → explicit CUA_DRIVER_PATH env override → PATH scan
 * (no shell) → the official installer's per-user location
 * %LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe (Windows
 * only). All inputs are injectable so tests can fake the filesystem,
 * env, and platform without touching a real install.
 */
export function detectCuaDriver({
  exists = existsSync,
  env = process.env,
  resourcesPath = process.resourcesPath,
  platform = process.platform,
} = {}) {
  // Platform-appropriate joining: the injected platform may differ from
  // the host (tests run win32 logic on Linux), so path.join alone would
  // mix separators. On a real Windows run path === path.win32 anyway.
  const join = platform === 'win32' ? path.win32.join : path.join;
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const ext = platform === 'win32' ? '.exe' : '';
  if (resourcesPath) {
    for (const candidate of [
      join(resourcesPath, 'cua-driver', `cua-driver${ext}`),
      join(resourcesPath, '..', 'cua-driver', `cua-driver${ext}`),
    ]) {
      try {
        if (exists(candidate)) return { found: true, path: candidate, source: 'bundled' };
      } catch { /* keep scanning */ }
    }
  }
  if (env.CUA_DRIVER_PATH) {
    try {
      if (exists(env.CUA_DRIVER_PATH)) return { found: true, path: env.CUA_DRIVER_PATH, source: 'env' };
    } catch { /* keep scanning */ }
  }
  const pathDirs = (env.PATH || '').split(delimiter);
  const names = platform === 'win32' ? ['cua-driver.exe', 'cua-driver'] : ['cua-driver'];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      try {
        if (exists(full)) return { found: true, path: full, source: 'path' };
      } catch { /* keep scanning */ }
    }
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA
      || (typeof env.USERPROFILE === 'string' && env.USERPROFILE.length > 0
        ? `${env.USERPROFILE}\\AppData\\Local`
        : null);
    if (localAppData) {
      const candidate = join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
      try {
        if (exists(candidate)) return { found: true, path: candidate, source: 'localappdata' };
      } catch { /* fall through to not found */ }
    }
  }
  return { found: false, path: null, source: 'none' };
}

export function findDriverBinary(opts) {
  return detectCuaDriver(opts).path;
}

function sanitizeForAudit(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => sanitizeForAudit(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/screenshot|image|base64/i.test(k)) out[k] = '[redacted-screenshot]';
      else out[k] = sanitizeForAudit(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return `${value.slice(0, 2000)}…[truncated]`;
  return value;
}

export class CuaDriverProcess {
  constructor({
    premiereExePath = null,
    sessionLabel,
    // Driver permission mode for this run. 'bounded' (default) is the
    // fixed-task mode: a fresh per-run Premiere-bound manifest + policy
    // (see below). 'standard' is the general-task mode (run_steps /
    // cua_observe): NO manifest, NO policy, and the bounded env vars
    // are deleted from the child env so the driver runs in its own
    // default standard mode and can act on any window. Standard mode
    // is NOT the driver's unrestricted mode and does NOT set
    // CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS (never set, either mode);
    // whatever the driver itself permits or refuses in standard mode
    // is reported honestly to the caller.
    mode = 'bounded',
    runDir = null,
    command = null,
    args = null,
    onAudit = null,
    onUnexpectedExit = null,
    logger = null,
  } = {}) {
    if (mode !== 'bounded' && mode !== 'standard') {
      throw new Error(`CuaDriverProcess mode must be "bounded" or "standard" (got ${String(mode)})`);
    }
    if (mode === 'bounded' && !premiereExePath) {
      throw new Error('CuaDriverProcess requires premiereExePath in bounded mode');
    }
    if (!sessionLabel) throw new Error('CuaDriverProcess requires sessionLabel');
    this.mode = mode;
    this.premiereExePath = premiereExePath;
    this.sessionLabel = sessionLabel;
    this.runDir = runDir || path.join(os.tmpdir(), `dropai-cua-${process.pid}-${Date.now()}`);
    this.command = command; // Injected for tests (e.g., node + mock script). Null = resolve the real driver.
    this.args = args; // Injected for tests. Null = ['mcp'].
    this.onAudit = onAudit;
    this.onUnexpectedExit = onUnexpectedExit;
    this.logger = logger;
    this.client = null;
    this.stopped = false;
    this.started = false;
    this.stopResult = null;
    this.manifestPath = null;
    this.policyPath = null;
  }

  _audit(entry) {
    if (typeof this.onAudit === 'function') {
      try {
        this.onAudit({ at: Date.now(), session: this.sessionLabel, ...sanitizeForAudit(entry) });
      } catch {}
    }
  }

  async start({ initializeTimeoutMs = 30000 } = {}) {
    if (this.started) throw new Error('already started');
    let command = this.command;
    let args = this.args;
    if (!command) {
      command = findDriverBinary();
      if (!command) {
        throw new Error(
          'cua-driver not found. Install it with the official installer (PowerShell: irm https://cua.ai/driver/install.ps1) or bundle the signed binary as a launcher resource outside the ASAR.'
        );
      }
      args = ['mcp'];
    }
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    const env = { ...process.env };
    delete env.CUA_DRIVER_RS_MCP_HTTP_PORT;
    delete env.CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS;
    if (this.mode === 'bounded') {
      this.manifestPath = path.join(this.runDir, 'cua-session.yaml');
      this.policyPath = path.join(this.runDir, 'cua-policy.yaml');
      writeFileSync(this.manifestPath, buildBoundedManifest({ premiereExePath: this.premiereExePath }), 'utf8');
      writeFileSync(this.policyPath, buildPolicyYaml(), 'utf8');
      env.CUA_DRIVER_PERMISSION_MODE = 'bounded';
      env.CUA_DRIVER_CAPABILITY_MANIFEST_FILE = this.manifestPath;
      env.CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED = '1';
      env.CUA_DRIVER_POLICY_FILE = this.policyPath;
    } else {
      // Standard mode: no manifest, no policy. Delete the bounded vars
      // outright (a stray bounded mode in the parent env + no manifest
      // file would fail driver startup) so the driver runs in its own
      // default standard mode. HTTP listener stays OFF (deleted above).
      this.manifestPath = null;
      this.policyPath = null;
      delete env.CUA_DRIVER_PERMISSION_MODE;
      delete env.CUA_DRIVER_CAPABILITY_MANIFEST_FILE;
      delete env.CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED;
      delete env.CUA_DRIVER_POLICY_FILE;
    }

    this.client = new McpStdioClient({
      command,
      args: args ?? ['mcp'],
      env,
      onExit: (exitInfo) => {
        if (!this.stopped && typeof this.onUnexpectedExit === 'function') {
          try {
            this.onUnexpectedExit(exitInfo);
          } catch {}
        }
        this._audit({ event: 'driver-exited', exit: exitInfo, unexpected: !this.stopped });
      },
      logger: typeof this.logger === 'function' ? (msg) => this.logger(msg) : null,
    });
    this.client.spawn();
    try {
      const init = await this.client.initialize({ timeoutMs: initializeTimeoutMs });
      this.started = true;
      this._audit({
        event: 'driver-started',
        command,
        serverInfo: init?.serverInfo ?? null,
        negotiatedVersion: this.client.negotiatedVersion ?? null,
      });
      return init;
    } catch (err) {
      try {
        await this.client.close({ graceMs: 3000 });
      } catch {}
      throw new Error(`cua-driver did not initialize: ${err.message}`);
    }
  }

  async callTool(name, args = {}, opts = {}) {
    if (!this.started || !this.client) throw new Error('driver not started — call start() first');
    if (args.session !== undefined && args.session !== this.sessionLabel) {
      throw new Error(`refusing session switch mid-task (got ${args.session}, task session is ${this.sessionLabel})`);
    }
    const fullArgs = { ...args, session: this.sessionLabel };
    const result = await this.client.callTool(name, fullArgs, opts);
    this._audit({ event: 'tool-call', tool: name, args: fullArgs, result });
    return result;
  }

  async stop({ graceMs = 5000 } = {}) {
    if (this.stopped) return this.stopResult;
    this.stopped = true;
    if (this.client) {
      try {
        await this.client.callTool('end_session', { session: this.sessionLabel }, { timeoutMs: 5000 });
      } catch {}
    }
    const exit = this.client ? await this.client.close({ graceMs }) : null;
    this.stopResult = exit;
    this._audit({ event: 'driver-stopped', exit });
    return exit;
  }
}
