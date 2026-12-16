#!/usr/bin/env node
// Drop AI — MCP server (stdio) driving Adobe host apps through the relay.
// Copyright by Dork Industry.
//
// Tool registration is plugin-driven (docs/plugin-architecture.md §7): on
// boot the server discovers installed plugins via @drop-ai/plugin-host and
// calls each plugin's MCP register export with a host-scoped relay client.
// Host-agnostic tools (knowledge, reference, asset store) stay registered
// directly in core. Server name stays 'drop-ai-premiere' (Claude Desktop
// configs depend on it).

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getDropAiDataDir } from '@drop-ai/common';
import { createRelayClient } from './relay-client.js';
import { registerKnowledgeTools } from './knowledge-tools.js';
import { registerAssetTools } from './asset-tools.js';
import { registerReferenceTools } from './reference-tools.js';
import { registerCuaTools } from './cua-tools.js';

const SERVER_NAME = 'drop-ai-premiere';
const SERVER_VERSION = '0.1.0';

function log(...args) {
  // stdout is the MCP protocol channel — diagnostics go to stderr only.
  console.error(`[${SERVER_NAME}]`, ...args);
}

// Built-in plugins: <repo>/plugins in dev, <resources>/app/plugins when the
// launcher is packaged. resolveBuiltinPluginDir (from @drop-ai/plugin-host)
// detects the packaged layout by directory existence — the mcp-server runs as
// plain node (no Electron `process.resourcesPath`). The old fixed-depth
// computation resolved to <resources>/app/node_modules/plugins in packaged
// mode, so the shipped app discovered ZERO built-in plugins and Claude
// Desktop lost every Premiere/Animate tool.
// User-installed plugins live at <dataDir>/plugins in both layouts and their
// tools register exactly like built-ins (boot-time discovery, §7).
// Resolved inside loadPluginTools via @drop-ai/plugin-host (see below): the
// built-in dir depends on the dev-vs-packaged layout, and the user dir on the
// per-user data directory (<dataDir>/plugins in both layouts).
const ENTRY_DIR = path.dirname(fileURLToPath(import.meta.url));
const USER_PLUGIN_DIR = path.join(getDropAiDataDir(), 'plugins');

/**
 * Lazily build the @drop-ai/storage manager (local backend by default; Drive
 * when configured). A failure here must never crash boot — plugin tools
 * simply get no storage manager and local-only behavior.
 */
let storageManagerPromise = null;
function getStorageManager() {
  if (!storageManagerPromise) {
    storageManagerPromise = (async () => {
      const { loadStorageConfig, createStorageManager } = await import('@drop-ai/storage');
      const config = loadStorageConfig();
      const manager = createStorageManager({ config });
      log(`storage backend: ${config.backend} (config: ${config.source})`);
      return manager;
    })().catch((err) => {
      log(`storage unavailable (${err?.message ?? err}); plugin tools run local-only`);
      return null;
    });
  }
  return storageManagerPromise;
}

/**
 * Discover plugins and register each one's MCP tools with a host-scoped
 * relay client. A plugin whose MCP module fails to load is skipped with a
 * stderr warning — boot never crashes because of one bad plugin.
 */
async function loadPluginTools(server, relayClient) {
  let pluginHost;
  try {
    pluginHost = await import('@drop-ai/plugin-host');
  } catch (err) {
    log(`plugin-host unavailable (${err?.code ?? err?.message ?? err}); plugin tools not loaded`);
    return;
  }

  let discovered;
  try {
    discovered = pluginHost.discoverPlugins({
      builtinDir: pluginHost.resolveBuiltinPluginDir(ENTRY_DIR),
      userDir: USER_PLUGIN_DIR,
    });
  } catch (err) {
    log(`plugin discovery failed (${err?.message ?? err}); continuing without plugin tools`);
    return;
  }

  for (const plugin of discovered) {
    const manifest = plugin.manifest ?? {};
    const id = manifest.id ?? 'unknown';
    try {
      const modulePath = path.join(plugin.dir, manifest.mcp?.module ?? 'mcp/index.js');
      const mod = await import(pathToFileURL(modulePath).href);
      const exportName = manifest.mcp?.registerExport ?? 'registerPluginTools';
      const register = mod[exportName];
      if (typeof register !== 'function') {
        throw new Error(`plugin MCP module has no "${exportName}" export`);
      }
      const scopedClient = relayClient.forHost(manifest.hostId ?? id);
      // Plugins get the storage manager so tools like asset_place can
      // download remote-backed assets on demand (local-only when null).
      const storage = await getStorageManager();
      await register(server, scopedClient, { storage });
      log(`plugin "${id}" tools registered`);
    } catch (err) {
      // Never crash boot on a bad plugin (contract §7).
      log(`WARNING: skipping plugin "${id}": ${err?.message ?? err}`);
    }
  }
}

const relayClient = createRelayClient();
const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

await loadPluginTools(server, relayClient);
registerKnowledgeTools(server, relayClient);
registerAssetTools(server, relayClient);
registerReferenceTools(server, relayClient);
// CUA backend tools: any connected LLM discovers CUA here in tools/list.
// Engine-unavailable degrades to honest per-tool errors, never a boot crash.
registerCuaTools(server, relayClient);

relayClient.on('state', (state) => {
  log(`relay state: ${state}`);
});

// Start the relay connection loop without blocking stdio boot: the client
// auto-reconnects, so the server stays usable even if Premiere/the relay
// start later. The connect() promise is not awaited for logging — state
// transitions above are the source of truth (connect() also resolves if the
// client is closed before ever connecting).
relayClient.connect().catch(() => {
  // connect() never rejects by design; kept for safety.
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, shutting down`);
  try {
    await relayClient.close();
  } catch (err) {
    log('relay close error:', err?.message ?? err);
  }
  try {
    await server.close();
  } catch (err) {
    log('server close error:', err?.message ?? err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const transport = new StdioServerTransport();
await server.connect(transport);
log('MCP server listening on stdio');
