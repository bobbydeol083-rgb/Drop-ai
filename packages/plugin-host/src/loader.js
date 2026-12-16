// Drop AI — plugin discovery and plugin-directory resolution.
// Copyright by Dork Industry.

import fs from 'node:fs';
import path from 'node:path';
import { validateManifest } from './manifest.js';

/**
 * Resolve the built-in and user plugin directories for the current runtime.
 *
 * Built-in plugin sources live at `<repo>/plugins` in dev and at
 * `<resources>/app/plugins` when the launcher is packaged. User-installed
 * plugins live at `<dataDir>/plugins` in both cases.
 *
 * @param {object} opts
 * @param {string} opts.resourcesPath Electron `process.resourcesPath` (packaged only).
 * @param {boolean} opts.isPackaged True when running from a packaged app.
 * @param {string} opts.dataDir Per-user Drop AI data directory (see @drop-ai/common paths).
 * @param {string} opts.repoRoot Repository root (dev only).
 * @returns {{ builtinDir: string, userDir: string }}
 * @throws {TypeError} When a required option is missing or not a string.
 */
export function getPluginDirs({ resourcesPath, isPackaged, dataDir, repoRoot } = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new TypeError('dataDir must be a non-empty string');
  }
  let builtinDir;
  if (isPackaged) {
    if (typeof resourcesPath !== 'string' || resourcesPath.length === 0) {
      throw new TypeError('resourcesPath must be a non-empty string when isPackaged is true');
    }
    builtinDir = path.join(resourcesPath, 'app', 'plugins');
  } else {
    if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
      throw new TypeError('repoRoot must be a non-empty string when isPackaged is false');
    }
    builtinDir = path.join(repoRoot, 'plugins');
  }
  return { builtinDir, userDir: path.join(dataDir, 'plugins') };
}

/**
 * Resolve the built-in plugin directory from a server entry point, without
 * Electron. The mcp-server runs as plain node (no `process.resourcesPath`),
 * launched either from the repo (dev / Claude Desktop dev config) or from
 * the packaged resources tree (`<resources>/app/node_modules/@drop-ai/
 * mcp-server/index.js`). The packaged layout is detected by directory
 * existence: the first candidate that exists wins; when neither exists the
 * dev default is returned (discoverPlugins tolerates a missing dir).
 *
 * @param {string} entryDir Directory containing the server entry file
 *   (e.g. `path.dirname(fileURLToPath(import.meta.url))`).
 * @returns {string} Absolute path of the built-in plugin directory.
 */
export function resolveBuiltinPluginDir(entryDir) {
  const candidates = [
    // Packaged: <resources>/app/node_modules/@drop-ai/mcp-server -> <resources>/app/plugins
    path.resolve(entryDir, '..', '..', '..', 'plugins'),
    // Dev: <repo>/packages/mcp-server -> <repo>/plugins
    path.resolve(entryDir, '..', '..', 'plugins'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // try the next candidate
    }
  }
  return candidates[1];
}

/**
 * @param {string} dir
 * @returns {string[]} Sorted names of child directories (symlinks included).
 */
function listPluginDirs(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map((e) => e.name)
    .sort();
}

/**
 * Discover installed plugins from the built-in and user plugin directories.
 *
 * Each immediate subdirectory is expected to contain a `plugin.json`
 * manifest. Directories with a missing, unparsable, or invalid manifest are
 * skipped with a `console.warn` — discovery never throws because of one bad
 * plugin. On id conflict between the two roots the built-in plugin wins.
 *
 * The `builtin` flag on each result reflects where the plugin was found
 * (the built-in root), not the manifest's `builtin` field; a mismatch is
 * reported with a warning.
 *
 * @param {object} opts
 * @param {string} [opts.builtinDir] Directory of built-in plugins.
 * @param {string} [opts.userDir] Directory of user-installed plugins.
 * @returns {{ manifest: object, dir: string, builtin: boolean }[]} Discovered
 *   plugins, built-ins first, in directory-sorted order.
 */
export function discoverPlugins({ builtinDir, userDir } = {}) {
  const found = [];
  const seenIds = new Set();

  /**
   * @param {string|undefined} root
   * @param {boolean} builtin
   */
  const scan = (root, builtin) => {
    if (typeof root !== 'string' || root.length === 0) return;
    let subdirs;
    try {
      subdirs = listPluginDirs(root);
    } catch {
      return; // A missing plugin root simply holds no plugins.
    }
    for (const name of subdirs) {
      const dir = path.join(root, name);
      const manifestPath = path.join(dir, 'plugin.json');
      let raw;
      try {
        raw = fs.readFileSync(manifestPath, 'utf8');
      } catch {
        console.warn(`[plugin-host] skipping ${dir}: plugin.json not found or unreadable`);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (parseErr) {
        console.warn(`[plugin-host] skipping ${dir}: plugin.json is not valid JSON (${parseErr.message})`);
        continue;
      }
      const { ok, errors } = validateManifest(parsed);
      if (!ok) {
        console.warn(`[plugin-host] skipping ${dir}: invalid manifest: ${errors.join('; ')}`);
        continue;
      }
      if (seenIds.has(parsed.id)) {
        console.warn(`[plugin-host] skipping ${dir}: id "${parsed.id}" is already registered (built-in wins)`);
        continue;
      }
      if (parsed.builtin !== builtin) {
        console.warn(
          `[plugin-host] ${dir}: manifest builtin=${parsed.builtin} disagrees with install location; ` +
            `treating as ${builtin ? 'built-in' : 'user-installed'}`
        );
      }
      seenIds.add(parsed.id);
      found.push({ manifest: parsed, dir, builtin });
    }
  };

  scan(builtinDir, true);
  scan(userDir, false);
  return found;
}
