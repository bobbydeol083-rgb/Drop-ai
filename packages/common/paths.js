// Drop AI — cross-platform path normalization for ExtendScript execution.
// Copyright by Dork Industry.
//
// Premiere Pro runs on Windows and macOS. ExtendScript's File()/Folder()
// accept absolute paths; this module turns whatever the LLM hands us
// (relative paths, file:// URIs, ~, mixed separators, stray quotes)
// into clean absolute OS paths, plus a JSX-safe forward-slash variant.

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// Convert a file:// URI to an OS path. Non-URI input passes through.
// Never throws: unparseable URIs are returned unchanged.
export function fromFileUri(p) {
  if (typeof p !== 'string' || !/^file:/i.test(p)) return p;
  try {
    return fileURLToPath(p);
  } catch {
    return p;
  }
}

// Expand a leading ~ to the user's home directory.
export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Normalize to an absolute path with OS-correct separators.
// Relative paths resolve against opts.baseDir (default: process.cwd()).
// Throws on empty / non-string input.
export function normalizePath(p, { baseDir = process.cwd() } = {}) {
  if (typeof p !== 'string' || p.trim().length === 0) {
    throw new Error('path must be a non-empty string');
  }
  let s = p.trim().replace(/^["']+|["']+$/g, '');
  s = fromFileUri(s);
  s = expandHome(s);
  const abs = path.isAbsolute(s) ? s : path.resolve(baseDir, s);
  return path.normalize(abs);
}

// Normalize, then convert to forward slashes: safe to embed in JSX
// File("...") on both Windows and macOS.
export function toJsxPath(p, opts) {
  return normalizePath(p, opts).split(path.sep).join('/');
}

// Batch version for arrays (e.g. import_media paths). Throws if not an array.
export function normalizePaths(paths, opts) {
  if (!Array.isArray(paths)) throw new Error('paths must be an array of strings');
  return paths.map((p) => normalizePath(p, opts));
}

// Drop AI — private per-user app-data directories (knowledge, assets, models).
// Copyright by Dork Industry.

/**
 * Private Drop AI data root. Honors the DORK_DROP_AI_DATA_DIR override
 * (used by tests and portable installs). Otherwise per-OS:
 *   Windows: %APPDATA%/DropAI
 *   macOS:   ~/Library/Application Support/DropAI
 *   Linux:   ~/.config/dropai
 * The directory is NOT created by this function; callers create what they need.
 * @returns {string} Absolute path of the Drop AI data directory.
 */
export function getDropAiDataDir() {
  const override = process.env.DORK_DROP_AI_DATA_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return override;
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'DropAI');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'DropAI');
  }
  return path.join(home, '.config', 'dropai');
}

/**
 * Directory holding user-uploaded knowledge files (rulebooks, notes).
 * Stored as mode 0o600 files inside the private data dir.
 * @returns {string} Absolute path of the knowledge directory.
 */
export function getKnowledgeDir() {
  return path.join(getDropAiDataDir(), 'knowledge');
}

/**
 * Directory holding the asset library (MOGRTs, LUTs, B-roll).
 * @returns {string} Absolute path of the assets directory.
 */
export function getAssetsDir() {
  return path.join(getDropAiDataDir(), 'assets');
}

// Drop AI — API token location (Phase-3 Streamable HTTP transport).
// Copyright by Dork Industry.

/**
 * Absolute path of the shared API-token file ({ token }), read by the
 * Streamable HTTP server and written by the launcher. Honors the
 * DORK_DROP_AI_TOKEN_FILE override (used by tests and the launcher, which
 * points the HTTP child at its own userData token file); otherwise
 * <getDropAiDataDir()>/drop-ai-token.json. Pure function.
 * @returns {string} Absolute path of the API-token file.
 */
export function getTokenFilePath() {
  const override = process.env.DORK_DROP_AI_TOKEN_FILE;
  if (typeof override === 'string' && override.trim().length > 0) {
    return override;
  }
  return path.join(getDropAiDataDir(), 'drop-ai-token.json');
}
