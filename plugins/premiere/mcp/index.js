// Drop AI — Premiere Pro built-in plugin: MCP tool registration entry point.
// Copyright by Dork Industry.
//
// Manifest: ../plugin.json  (mcp.module "mcp/index.js", registerExport
// "registerPluginTools"). The MCP server (packages/mcp-server/index.js)
// discovers this plugin via @drop-ai/plugin-host and calls
// registerPluginTools(server, relayClient.forHost('premiere')) — the relay
// client is ALREADY host-scoped, so every register function below just uses
// it as before. All tool names are byte-identical to the pre-plugin build.

import { registerTools } from './tools.js';
import { registerExportTools } from './export-tools.js';
import { registerAssetPlaceTools } from './asset-place.js';
import { registerEditTools } from './edit-tools.js';
import { registerPhaseCTools } from './phase-c-tools.js';
import { registerPhaseDTools } from './phase-d-tools.js';
import { registerSupportTools } from './support-tools.js';

/**
 * Register every Premiere Pro MCP tool on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {object} relayClient Host-scoped relay client (relayClient.forHost('premiere')).
 * @param {{ store?: object, storage?: object, referenceMod?: object, hyperframes?: object, assetStore?: object, dataDir?: string }} [deps] Optional overrides (tests)
 *   and @drop-ai/storage manager (remote-asset downloads).
 */
export function registerPluginTools(server, relayClient, deps = {}) {
  registerTools(server, relayClient);
  registerExportTools(server, relayClient);
  registerAssetPlaceTools(server, relayClient, deps);
  registerEditTools(server, relayClient, deps);
  registerPhaseCTools(server, relayClient, deps);
  registerPhaseDTools(server, relayClient, deps);
  registerSupportTools(server, relayClient, deps);
}
