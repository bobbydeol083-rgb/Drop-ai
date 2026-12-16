// Drop AI — Adobe host installation detector (Premiere Pro + After Effects).
// Copyright by Dork Industry.
//
// Pure fs probing of standard install paths PLUS a best-effort Windows
// registry fallback; never executes the host apps themselves. Platform,
// filesystem, environment, and registry reads are injectable so the logic
// can be unit-tested on any OS.
//
// DIAGNOSIS (2026-10-24, boss's screenshots): the launcher showed
// "Premiere Pro not found" while the Premiere panel showed installed.
// Two separate facts were conflated in the UI, and the detector itself
// topped out at 2025 — the user runs Premiere 2026 (and 2024). This
// module now covers 2026/2025/2024/2023, env-aware Program Files roots
// (Creative Cloud can install to a non-C: drive, which ProgramFiles
// reflects), and a registry fallback for installs the fs candidates
// miss. Panel-installed vs app-found are DIFFERENT states and must be
// reported with different words in the UI (see renderer.js) — a panel
// being installed never implies the app was found.
//
// Track 1d: After Effects detection sits alongside detectPremiere because
// AE animation is cursor-level CUA work — the CUA driver targets the AE
// app window the same way it targets Premiere. The Windows AE exe lives
// under "Support Files" (AfterFX.exe), unlike Premiere's flat exe path.
// The macOS AE bundle names follow the same year pattern as Premiere;
// both hosts' real install layouts still need his-machine confirmation,
// and no CUA task type is AE-specific (the fixed CUA_TASKS set is
// unchanged — which existing task types are meaningful against an AE
// window is pending boss-machine validation, not asserted here).

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** Host ids the CUA layer can target. 'premiere' stays the default. */
export const CUA_HOSTS = ['premiere', 'aftereffects'];

/** Years probed, newest first. 2026 was missing before 2026-10-24. */
const YEARS = ['2026', '2025', '2024', '2023'];

const PREMIERE_EXE = 'Adobe Premiere Pro.exe';
const AE_EXE_REL = 'Support Files\\AfterFX.exe';

/** Windows install roots: env-aware (Creative Cloud custom drive) + C: fallback. */
function windowsRoots(env) {
  const roots = [];
  for (const key of ['ProgramFiles', 'ProgramW6432']) {
    const value = env?.[key];
    if (typeof value === 'string' && value.length > 0) roots.push(value);
  }
  roots.push('C:\\Program Files');
  return [...new Set(roots)];
}

function windowsPaths(folder, exeRel, env) {
  // Years outer: newest-first globally, across every root.
  return YEARS.flatMap((year) =>
    windowsRoots(env).map((root) => ({
      version: year,
      path: `${root}\\Adobe\\${folder} ${year}\\${exeRel}`,
    })),
  );
}

function macosPaths(folder, bundleSuffix, env) {
  void env;
  return YEARS.map((year) => ({
    version: year,
    path: `/Applications/${folder} ${year}/${folder} ${year}${bundleSuffix}`,
  }));
}

/** Return the candidate install paths for a platform ('win32' | 'darwin'). */
export function candidatePaths(platform, env = process.env) {
  if (platform === 'win32') return windowsPaths('Adobe Premiere Pro', PREMIERE_EXE, env);
  if (platform === 'darwin') return macosPaths('Adobe Premiere Pro', '.app', env);
  return [];
}

/** Candidate After Effects install paths for a platform. */
export function candidateAfterEffectsPaths(platform, env = process.env) {
  if (platform === 'win32') return windowsPaths('Adobe After Effects', AE_EXE_REL, env);
  if (platform === 'darwin') return macosPaths('Adobe After Effects', '.app', env);
  return [];
}

function detectFrom(candidates, { existsSync = fs.existsSync } = {}) {
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate.path)) {
        return { found: true, path: candidate.path, version: candidate.version };
      }
    } catch {
      // Treat stat errors as "not found" and keep scanning.
    }
  }
  return { found: false, path: null, version: null };
}

// ---- Windows registry fallback (best-effort, never required) --------------
// `reg query <key> /s` output lines look like:
//   <4 spaces>ValueName<spaces>REG_SZ<spaces>ValueData
// Value names may contain single spaces, so the name is matched lazily up
// to the first 2+-space run before REG_. REG_EXPAND_SZ values get %VAR%
// expansion from the injected env. Any failure (reg missing, key absent,
// parse trouble) yields no candidates — the fs paths stay primary.
export function parseRegSzValues(output, env = process.env) {
  const values = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    // Data must start with a non-space char: a line with an empty value
    // (only spaces after REG_SZ) must not yield a ' ' value.
    const match = /^\s+(.+?)\s+REG_(SZ|EXPAND_SZ)\s+(\S.*?)\s*$/.exec(line);
    if (!match) continue;
    let data = match[3];
    if (match[2] === 'EXPAND_SZ') {
      data = data.replace(/%([^%]+)%/g, (_, name) => (env?.[name] ?? `%${name}%`));
    }
    if (data.length > 0) values.push(data);
  }
  return values;
}

function defaultReadRegistry(productKey) {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync('reg', ['query', productKey, '/s'], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    });
    return parseRegSzValues(out);
  } catch {
    return [];
  }
}

const REGISTRY_KEYS = {
  premiere: 'HKLM\\SOFTWARE\\Adobe\\Premiere Pro',
  aftereffects: 'HKLM\\SOFTWARE\\Adobe\\After Effects',
};

function versionFromPath(pathStr) {
  const match = /(\d{4})/.exec(pathStr ?? '');
  return match ? match[1] : null;
}

/**
 * Registry fallback: scan REG_SZ values under the product key; each value
 * is tried as a directory (joined with the exe) or as the exe itself.
 * Returns a found result or { found:false, path:null, version:null }.
 * Deliberately value-name-agnostic: Adobe's value names are not assumed,
 * only path-shaped values that actually exist on disk count.
 */
export function detectFromRegistry(host, { existsSync = fs.existsSync, readRegistry = null } = {}) {
  const key = REGISTRY_KEYS[host];
  if (!key) return { found: false, path: null, version: null };
  const exeRel = host === 'aftereffects' ? AE_EXE_REL : PREMIERE_EXE;
  let values = [];
  try {
    const reader = readRegistry || defaultReadRegistry;
    values = reader(key) || [];
  } catch {
    return { found: false, path: null, version: null };
  }
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) continue;
    const candidates = [];
    if (value.toLowerCase().endsWith(exeRel.toLowerCase())) candidates.push(value);
    candidates.push(`${value.replace(/[\\/]+$/, '')}\\${exeRel}`);
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate)) {
          return { found: true, path: candidate, version: versionFromPath(candidate) };
        }
      } catch {
        // Keep scanning.
      }
    }
  }
  return { found: false, path: null, version: null };
}

/**
 * Check standard install paths (then the Windows registry fallback) and
 * return `{ found, path, version }`. Checks 2026 → 2025 → 2024 → 2023
 * in order, newest first.
 */
export function detectPremiere({ platform = process.platform, existsSync = fs.existsSync, env = process.env, readRegistry = null } = {}) {
  const fromFs = detectFrom(candidatePaths(platform, env), { existsSync });
  if (fromFs.found) return fromFs;
  if (platform === 'win32') return detectFromRegistry('premiere', { existsSync, readRegistry });
  return fromFs;
}

/** After Effects equivalent of detectPremiere. */
export function detectAfterEffects({ platform = process.platform, existsSync = fs.existsSync, env = process.env, readRegistry = null } = {}) {
  const fromFs = detectFrom(candidateAfterEffectsPaths(platform, env), { existsSync });
  if (fromFs.found) return fromFs;
  if (platform === 'win32') return detectFromRegistry('aftereffects', { existsSync, readRegistry });
  return fromFs;
}

/**
 * Detect one host by id. Returns `{ found, path, version, host }`.
 * Throws on an unknown host id — callers must pass a validated CUA host,
 * never a user-supplied string straight through.
 */
export function detectHost(host, opts = {}) {
  if (host === 'premiere') return { ...detectPremiere(opts), host: 'premiere' };
  if (host === 'aftereffects') return { ...detectAfterEffects(opts), host: 'aftereffects' };
  throw new Error(`unknown CUA host ${String(host)} (expected one of ${CUA_HOSTS.join(', ')})`);
}
