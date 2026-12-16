// Drop AI — MCP-process CUA driver detection.
// Copyright by Dork Industry.
//
// The MCP process is plain Node (no Electron process.resourcesPath), so
// it cannot reuse the launcher's detectCuaDriver bundled candidates
// verbatim. This detector mirrors its order and sources for the layouts
// the MCP server actually runs in:
//
//   bundled → CUA_DRIVER_PATH env → PATH → %LOCALAPPDATA%\Programs\Cua
//
// Bundled candidates cover both the packages layout
// (<root>/packages/mcp-server → <root>/packages/launcher/resources/…
// and <resources>/cua-driver/ outside the ASAR) and the node_modules
// layout (<resources>/app/node_modules/@drop-ai/mcp-server →
// <resources>/app/packages/launcher/resources/… and
// <resources>/cua-driver/). All inputs are injectable for tests.
// Pure logic: no spawn, no driver start — detection only.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function bundledCandidates({ entryDir, resourcesPath, platform }) {
  const join = platform === 'win32' ? path.win32.join : path.join;
  const ext = platform === 'win32' ? '.exe' : '';
  const name = `cua-driver${ext}`;
  const out = [];
  // Packages layout: mcp-server/../launcher/resources + resources/cua-driver.
  out.push(join(entryDir, '..', 'launcher', 'resources', 'cua-driver', name));
  out.push(join(entryDir, '..', '..', '..', 'cua-driver', name));
  // node_modules layout: up to <resources>/app, then packages/launcher.
  out.push(join(entryDir, '..', '..', '..', 'packages', 'launcher', 'resources', 'cua-driver', name));
  out.push(join(entryDir, '..', '..', '..', '..', 'cua-driver', name));
  // Electron resourcesPath, when present (launcher-spawned children).
  if (resourcesPath) {
    out.push(join(resourcesPath, 'cua-driver', name));
    out.push(join(resourcesPath, '..', 'cua-driver', name));
  }
  return out;
}

/**
 * Detect the CUA driver binary from the MCP process. Returns
 * { found, path, source } with source in
 * bundled | env | path | localappdata | none.
 */
export function detectMcpCuaDriver({
  existsSync = fs.existsSync,
  env = process.env,
  entryDir = path.dirname(fileURLToPath(import.meta.url)),
  resourcesPath = process.resourcesPath,
  platform = process.platform,
} = {}) {
  const exists = (p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  };
  for (const candidate of bundledCandidates({ entryDir, resourcesPath, platform })) {
    if (exists(candidate)) return { found: true, path: candidate, source: 'bundled' };
  }
  if (env.CUA_DRIVER_PATH && exists(env.CUA_DRIVER_PATH)) {
    return { found: true, path: env.CUA_DRIVER_PATH, source: 'env' };
  }
  const join = platform === 'win32' ? path.win32.join : path.join;
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const names = platform === 'win32' ? ['cua-driver.exe', 'cua-driver'] : ['cua-driver'];
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      if (exists(full)) return { found: true, path: full, source: 'path' };
    }
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA
      || (typeof env.USERPROFILE === 'string' && env.USERPROFILE.length > 0
        ? `${env.USERPROFILE}\\AppData\\Local`
        : null);
    if (localAppData) {
      const candidate = join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
      if (exists(candidate)) return { found: true, path: candidate, source: 'localappdata' };
    }
  }
  return { found: false, path: null, source: 'none' };
}
