// Drop AI — MCP-side CUA engine resolution.
// Copyright by Dork Industry.
//
// The CUA runner engine lives in the launcher (packages/launcher/lib) —
// the MCP server process does NOT duplicate it. This module resolves the
// engine modules from whichever layout the MCP server is running in:
//
//   - packages layout (launcher-spawned + dev): the MCP entry lives at
//     <root>/packages/mcp-server/, so the engine is at
//     <root>/packages/launcher/lib/.
//   - node_modules layout (Claude Desktop stdio config points at
//     <resources>/app/node_modules/@drop-ai/mcp-server/): the engine is
//     at <resources>/app/packages/launcher/lib/.
//
// If no layout resolves, the caller gets { ok:false, error } and the CUA
// tools register as honest engine-unavailable errors — boot never
// crashes because of CUA, and tools/list still shows the CUA tools so
// the LLM can see they exist but are unavailable in this install.
//
// The engine modules are plain Node (no Electron), so they import fine
// in the MCP process. The engine is resolved once per process and
// cached; tests inject engineDir to point at a fake engine.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REQUIRED_MODULES = [
  { file: 'cua-runner.js', exports: ['createCuaRunner'] },
  { file: 'cua-harness.js', exports: ['CUA_TASKS'] },
  { file: 'cua-driver-process.js', exports: ['CuaDriverProcess', 'detectCuaDriver'] },
  { file: 'cua-executors.js', exports: ['normalizeProbeWindows', 'parseDriverResult', 'resolveFocusedWindow'] },
  { file: 'cua-run-ipc.js', exports: ['sanitizeCuaRunRequest'] },
  { file: 'premiere-detector.js', exports: ['detectHost', 'CUA_HOSTS'] },
];

function candidateLibDirs(mcpDir, env) {
  const dirs = [];
  if (env.DROP_AI_CUA_ENGINE_DIR) dirs.push(env.DROP_AI_CUA_ENGINE_DIR);
  dirs.push(path.join(mcpDir, '..', 'launcher', 'lib'));
  dirs.push(path.join(mcpDir, '..', '..', '..', 'packages', 'launcher', 'lib'));
  return dirs;
}

async function tryImport(libDir) {
  const engine = {};
  for (const mod of REQUIRED_MODULES) {
    const modPath = path.join(libDir, mod.file);
    let imported;
    try {
      imported = await import(pathToFileURL(modPath).href);
    } catch {
      return null;
    }
    for (const name of mod.exports) {
      if (typeof imported[name] === 'undefined') return null;
      engine[name] = imported[name];
    }
  }
  return engine;
}

/**
 * Resolve the launcher CUA engine. Returns { ok:true, engine, libDir }
 * or { ok:false, error }. Never throws on a bad layout.
 */
export async function resolveCuaEngine({
  mcpDir = path.dirname(fileURLToPath(import.meta.url)),
  engineDir = null,
  env = process.env,
} = {}) {
  const dirs = engineDir ? [engineDir] : candidateLibDirs(mcpDir, env);
  for (const dir of dirs) {
    const engine = await tryImport(dir);
    if (engine) return { ok: true, engine, libDir: dir };
  }
  return {
    ok: false,
    error: `CUA engine not found in any launcher layout (tried: ${dirs.join(', ')})`,
  };
}
