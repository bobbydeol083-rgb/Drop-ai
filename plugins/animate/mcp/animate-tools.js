// Drop AI — MCP tools for the Adobe Animate plugin (hostId 'animate').
// Copyright by Dork Industry.
//
// Registered by the MCP server via registerPluginTools(server, relayClient)
// with a relayClient already scoped to host 'animate' (see
// docs/plugin-architecture.md section 7). Handlers build JSFL for the
// __dropai contract (plugins/animate/jsfl/animate-lib.jsfl), send it through
// the relay, parse the JSON result string, and return a text envelope.
// Relay/JSFL failures are returned as { error } envelopes — handlers only
// throw for argument-validation errors (surfaced by the SDK as tool errors).
//
// The envelope helpers are replicated here (not imported from
// packages/mcp-server/tools.js) so this plugin module stays self-contained
// when packaged (<resources>/app/plugins is not a sibling of packages/).

import { z } from 'zod';
import { scanJsfl } from './jsfl-danger.js';

const RESULT_TRUNCATE_AT = 8000;
const EXEC_TIMEOUT_MS = 60000;

export const textEnvelope = (envelope) => ({
  content: [{ type: 'text', text: JSON.stringify(envelope) }],
});

export const errorEnvelope = (message) => textEnvelope({ error: String(message) });

/** Escape a JS string into a JSFL double-quoted string literal. */
export function jsflEscape(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t') +
    '"'
  );
}

/**
 * Build a __dropai contract call expression.
 * Strings are JSFL-escaped; numbers/booleans pass through; null/undefined
 * become null. Anything else is JSON-serialised.
 */
export function jsflCall(fnName, args = []) {
  const rendered = args.map((a) => {
    if (typeof a === 'string') return jsflEscape(a);
    if (typeof a === 'number' && isFinite(a)) return String(a);
    if (typeof a === 'boolean') return a ? 'true' : 'false';
    if (a === null || a === undefined) return 'null';
    return jsflEscape(JSON.stringify(a));
  });
  return `__dropai.${fnName}(${rendered.join(', ')})`;
}

/** Run JSFL through the host-scoped relay and parse the JSON result string. Throws on failure. */
export async function execJsfl(relayClient, jsfl, opts = {}) {
  let raw;
  try {
    raw = await relayClient.exec(jsfl, { timeoutMs: EXEC_TIMEOUT_MS, engine: 'jsfl', ...opts });
  } catch (err) {
    throw new Error(`relay exec failed: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Animate returned invalid JSON: ${err.message} (raw: ${String(raw).slice(0, 200)})`);
  }
  if (parsed && typeof parsed === 'object' && parsed.error) {
    throw new Error(String(parsed.error));
  }
  return parsed;
}

function truncate(text) {
  const s = String(text);
  return s.length > RESULT_TRUNCATE_AT
    ? s.slice(0, RESULT_TRUNCATE_AT) + `\n…[truncated at ${RESULT_TRUNCATE_AT} chars]`
    : s;
}

export function createAnimateTools(relayClient) {
  return [
    {
      name: 'animate_ping',
      description:
        'Check whether the Drop AI Animate CEP panel is connected to the relay. ' +
        'Returns connection state, busy flag, and the Animate version reported by the panel.',
      inputSchema: {},
      handler: async () => {
        try {
          const pong = await relayClient.ping();
          return textEnvelope({
            ok: true,
            hostId: 'animate',
            connected: true,
            busy: pong.busy ?? false,
            version: pong.version ?? null,
            state: pong.state ?? null,
          });
        } catch (err) {
          return errorEnvelope(`animate-not-connected: ${err.message}`);
        }
      },
    },

    {
      name: 'animate_get_document_info',
      description:
        'Get info about the active Animate document: name, path, stage width/height, frame rate, background color.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await execJsfl(relayClient, jsflCall('getDocumentInfo'));
          return textEnvelope(info);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'animate_get_timeline_info',
      description:
        'Get the active document timeline: layers (name, type, frame count, keyframe spans) and playhead position.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await execJsfl(relayClient, jsflCall('getTimelineInfo'));
          return textEnvelope(info);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'animate_import_to_library',
      description:
        'Import a media file (image, audio, video) into the active document library. ' +
        'Returns the library item name Animate assigned.',
      inputSchema: {
        filePath: z.string().min(1).describe('Absolute OS path of the file to import.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsfl(relayClient, jsflCall('importToLibrary', [args.filePath]));
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'animate_place_symbol',
      description:
        'Place a library symbol on the stage: creates (or reuses) the named layer, ' +
        'moves the playhead to the frame, and drops the symbol at stage center.',
      inputSchema: {
        libraryItemName: z.string().min(1).describe('Exact library item name.'),
        layerName: z.string().min(1).default('DropAI').describe('Target layer (created if missing).'),
        frameNum: z.number().int().min(0).default(0).describe('Frame number to place at.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsfl(
            relayClient,
            jsflCall('placeSymbol', [args.libraryItemName, args.layerName, args.frameNum])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'animate_execute_jsfl',
      description:
        'Escape hatch: run arbitrary JSFL in the Animate panel context. The code is ' +
        'statically scanned for dangerous constructs (eval, MMExecute, fl.runScript, ' +
        'fl.quit, FLfile.remove, FLfile writes outside the project dir, infinite ' +
        'loops) and rejected before it is ever sent. The __dropai contract object ' +
        'is available in the execution context.',
      inputSchema: {
        code: z.string().min(1).max(60000).describe('JSFL source to execute.'),
      },
      handler: async (args) => {
        const scan = scanJsfl(args.code);
        if (!scan.allowed) {
          return errorEnvelope(`blocked by JSFL danger scan: ${scan.reason}`);
        }
        try {
          const res = await execJsfl(relayClient, jsflCall('execute', [args.code]));
          const out = res && typeof res.result !== 'undefined' ? res.result : res;
          return textEnvelope({ ok: true, result: truncate(out) });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'animate_export',
      description:
        'Export the active document. Profile "swf" is fully scriptable via JSFL. ' +
        'Honest limit: video/MP4 export has no scriptable JSFL API (it is a GUI + ' +
        'Adobe Media Encoder flow), so other profiles return an error explaining ' +
        'the manual path.',
      inputSchema: {
        outputPath: z.string().min(1).describe('Absolute OS path for the exported file.'),
        profile: z.enum(['swf', 'video']).default('swf').describe('Export profile.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsfl(
            relayClient,
            jsflCall('exportVideo', [args.outputPath, args.profile]),
            { timeoutMs: 300000 }
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

/**
 * Register the 7 Animate tools on an McpServer instance. Binding contract:
 * the MCP server dynamic-imports this module (per the plugin manifest's
 * mcp.module) and calls this export with a host-scoped relay client.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ exec: Function, ping: Function }} relayClient - scoped to host 'animate'
 */
export function registerPluginTools(server, relayClient) {
  for (const tool of createAnimateTools(relayClient)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
