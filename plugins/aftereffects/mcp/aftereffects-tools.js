// Drop AI — MCP tools for the After Effects plugin (hostId 'aftereffects').
// Copyright by Dork Industry.
//
// Registered by the MCP server via registerPluginTools(server, relayClient)
// with a relayClient already scoped to host 'aftereffects' (see
// docs/plugin-architecture.md section 7). Handlers build ExtendScript for
// the __dropai contract (plugins/aftereffects/jsx/aftereffects-lib.jsx),
// send it through the relay, parse the JSON result string, and return a
// text envelope. Relay/JSX failures are returned as { error } envelopes —
// handlers only throw for argument-validation errors (surfaced by the SDK
// as tool errors).
//
// The envelope helpers are replicated here (not imported from
// packages/mcp-server/tools.js) so this plugin module stays self-contained
// when packaged (<resources>/app/plugins is not a sibling of packages/).
//
// HONEST .MOGRT LIMIT — READ BEFORE ADDING AN EXPORT TOOL: After Effects
// scripting has NO verified API for exporting .mogrt files (Essential
// Graphics export is a manual panel step; the scriptability of that step
// is UNVERIFIED and may stay manual forever). This module therefore offers
// NO export-mogrt tool. The render path below renders transparent video
// (alpha-capable render-queue output, e.g. ProRes 4444 or a PNG sequence)
// for use on Premiere V2/V3, and every description that touches export
// says the .mogrt limit plainly instead of implying a scripted export.

import { z } from 'zod';
import { scanJsx } from './jsx-danger.js';

const RESULT_TRUNCATE_AT = 8000;
const EXEC_TIMEOUT_MS = 60000;

export const textEnvelope = (envelope) => ({
  content: [{ type: 'text', text: JSON.stringify(envelope) }],
});

export const errorEnvelope = (message) => textEnvelope({ error: String(message) });

/** Escape a JS string into an ExtendScript double-quoted string literal. */
export function jsxEscape(s) {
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
 * Strings are ExtendScript-escaped; numbers/booleans pass through;
 * null/undefined become null. Anything else is JSON-serialised.
 */
export function jsxCall(fnName, args = []) {
  const rendered = args.map((a) => {
    if (typeof a === 'string') return jsxEscape(a);
    if (typeof a === 'number' && isFinite(a)) return String(a);
    if (typeof a === 'boolean') return a ? 'true' : 'false';
    if (a === null || a === undefined) return 'null';
    return jsxEscape(JSON.stringify(a));
  });
  return `__dropai.${fnName}(${rendered.join(', ')})`;
}

/** Run ExtendScript through the host-scoped relay and parse the JSON result string. Throws on failure. */
export async function execJsx(relayClient, jsx, opts = {}) {
  let raw;
  try {
    raw = await relayClient.exec(jsx, { timeoutMs: EXEC_TIMEOUT_MS, engine: 'extendscript', ...opts });
  } catch (err) {
    throw new Error(`relay exec failed: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`After Effects returned invalid JSON: ${err.message} (raw: ${String(raw).slice(0, 200)})`);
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

const MOGRT_NOTE =
  'After Effects scripting cannot export .mogrt files (no verified scriptable API; ' +
  'Essential Graphics export stays a manual panel step). Render transparent video here ' +
  'and place it on Premiere V2/V3 instead.';

export function createAfterEffectsTools(relayClient) {
  return [
    {
      name: 'aftereffects_ping',
      description:
        'Check whether the Drop AI After Effects CEP panel is connected to the relay. ' +
        'Returns connection state, busy flag, and the After Effects version reported by the panel.',
      inputSchema: {},
      handler: async () => {
        try {
          const pong = await relayClient.ping();
          return textEnvelope({
            ok: true,
            hostId: 'aftereffects',
            connected: true,
            busy: pong.busy ?? false,
            version: pong.version ?? null,
            state: pong.state ?? null,
          });
        } catch (err) {
          return errorEnvelope(`aftereffects-not-connected: ${err.message}`);
        }
      },
    },

    {
      name: 'aftereffects_get_project_info',
      description:
        'Get info about the open After Effects project: file, project items (comps, footage, folders), and the active item.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await execJsx(relayClient, jsxCall('getProjectInfo'));
          return textEnvelope(info);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_list_comps',
      description: 'List every composition in the open project, each with dimensions, duration, frame rate, and layers.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await execJsx(relayClient, jsxCall('listComps'));
          return textEnvelope(info);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_get_comp_info',
      description:
        'Get one composition in detail: dimensions, duration, frame rate, and layers with in/out points and timing. ' +
        'Omit compName to use the active composition.',
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
      },
      handler: async (args) => {
        try {
          const info = await execJsx(relayClient, jsxCall('getCompInfo', [args.compName ?? null]));
          return textEnvelope(info);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_create_comp',
      description:
        'Template-factory primitive: create an empty composition in the open project.',
      inputSchema: {
        name: z.string().min(1).describe('Name for the new composition.'),
        width: z.number().int().positive().default(1920),
        height: z.number().int().positive().default(1080),
        duration: z.number().positive().default(5).describe('Duration in seconds.'),
        frameRate: z.number().positive().default(30),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('createComp', [args.name, args.width, args.height, args.duration, args.frameRate])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_create_text_comp',
      description:
        'Template factory + render engine in one call: build a composition from text + timing ' +
        '(a text layer spanning inPoint–outPoint, with optional font size and position) — ' +
        'the kinetic-title comp the template factory authors and the render engine renders. ' +
        MOGRT_NOTE,
      inputSchema: {
        name: z.string().min(1).describe('Name for the new composition.'),
        text: z.string().min(1).describe('Text for the title layer.'),
        inPoint: z.number().min(0).default(0).describe('Layer in-point in seconds.'),
        outPoint: z.number().positive().default(5).describe('Layer out-point in seconds.'),
        width: z.number().int().positive().default(1920),
        height: z.number().int().positive().default(1080),
        duration: z.number().positive().default(5).describe('Composition duration in seconds.'),
        frameRate: z.number().positive().default(30),
        fontSize: z.number().positive().optional().describe('Font size in points.'),
        position: z.array(z.number()).length(2).optional().describe('[x, y] layer position in comp pixels.'),
        layerName: z.string().min(1).optional().describe('Name for the text layer.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('createTextComp', [
              {
                name: args.name,
                text: args.text,
                inPoint: args.inPoint,
                outPoint: args.outPoint,
                width: args.width,
                height: args.height,
                duration: args.duration,
                frameRate: args.frameRate,
                fontSize: args.fontSize ?? null,
                position: args.position ?? null,
                layerName: args.layerName ?? null,
              },
            ])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_add_text_layer',
      description:
        'Template factory: add a text layer to a composition (omit compName for the active comp).',
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
        text: z.string().min(1).describe('Text for the new layer.'),
        layerName: z.string().min(1).optional().describe('Name for the new layer.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('addTextLayer', [args.compName ?? null, args.text, args.layerName ?? null])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_set_layer_property',
      description:
        'Set a layer property by display name (Position, Opacity, Scale, Rotation, or a Source Text / effect property). ' +
        'Position takes an [x, y] (or [x, y, z]) array; Opacity/Scale/Rotation take numbers.',
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
        layer: z.union([z.string().min(1), z.number().int().min(1)]).describe('Layer name or 1-based layer index.'),
        property: z.string().min(1).describe('Property display name, e.g. Position, Opacity, Scale.'),
        value: z.union([z.number(), z.array(z.number()), z.string(), z.boolean()]).describe('Value to set.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('setLayerProperty', [args.compName ?? null, args.layer, args.property, args.value])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_set_layer_timing',
      description:
        'Set a layer in-point and/or out-point in seconds (omit compName for the active comp).',
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
        layer: z.union([z.string().min(1), z.number().int().min(1)]).describe('Layer name or 1-based layer index.'),
        inPoint: z.number().min(0).optional(),
        outPoint: z.number().positive().optional(),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('setLayerTiming', [args.compName ?? null, args.layer, args.inPoint ?? null, args.outPoint ?? null])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_import_media',
      description:
        'Import a shared-media file (music, b-roll video, image) from the shared Library into the open project. ' +
        'Returns the project item name After Effects assigned.',
      inputSchema: {
        filePath: z.string().min(1).describe('Absolute OS path of the file to import.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(relayClient, jsxCall('importFile', [args.filePath]));
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_place_footage',
      description:
        'Place an imported project item as a layer in a composition at a start time (omit compName for the active comp).',
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
        itemName: z.string().min(1).describe('Exact project item name.'),
        startTime: z.number().min(0).default(0).describe('Layer start time in seconds.'),
        duration: z.number().positive().optional().describe('Layer duration in seconds; omit for the source duration.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('placeFootage', [args.compName ?? null, args.itemName, args.startTime, args.duration ?? null])
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_queue_render',
      description:
        'Render engine: queue a composition in the render queue with an output file. ' +
        'For transparent video for Premiere V2/V3, pick an alpha-capable output module template ' +
        '(e.g. a ProRes 4444 template or a PNG sequence) via outputModuleTemplate; when omitted, ' +
        'the queue item keeps its existing template and only the output file is set, so ' +
        'transparency then depends on that template — verify on a real build. ' +
        MOGRT_NOTE,
      inputSchema: {
        compName: z.string().min(1).optional().describe('Composition name; omit for the active comp.'),
        outputPath: z.string().min(1).describe('Absolute OS path for the rendered file (or sequence folder pattern).'),
        outputModuleTemplate: z.string().min(1).optional().describe('Render-queue output module template name; omit to keep the existing template.'),
      },
      handler: async (args) => {
        try {
          const res = await execJsx(
            relayClient,
            jsxCall('queueRender', [args.compName ?? null, args.outputPath, args.outputModuleTemplate ?? null]),
            { timeoutMs: 300000 }
          );
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_render_queue_status',
      description: 'List render-queue items with their composition and status.',
      inputSchema: {},
      handler: async () => {
        try {
          const res = await execJsx(relayClient, jsxCall('renderQueueStatus'));
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_render_queue',
      description:
        'Render everything currently in the render queue (blocking; long renders use a 5-minute relay timeout). ' +
        'Check status afterwards with aftereffects_render_queue_status.',
      inputSchema: {},
      handler: async () => {
        try {
          const res = await execJsx(relayClient, jsxCall('renderQueue'), { timeoutMs: 300000 });
          return textEnvelope(res);
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'aftereffects_execute_jsx',
      description:
        'Escape hatch: run arbitrary ExtendScript in the After Effects panel context. The code is ' +
        'statically scanned for dangerous constructs (app.quit, File/Folder remove, system.callSystem, ' +
        '$.evalFile, File.execute, eval, infinite loops) and rejected before it is ever sent. ' +
        'The __dropai contract object is available in the execution context. ' +
        'This hatch cannot export .mogrt files — no scriptable .mogrt API exists (see aftereffects_create_text_comp).',
      inputSchema: {
        code: z.string().min(1).max(60000).describe('ExtendScript source to execute.'),
      },
      handler: async (args) => {
        const scan = scanJsx(args.code);
        if (!scan.allowed) {
          return errorEnvelope(`blocked by ExtendScript danger scan: ${scan.reason}`);
        }
        try {
          const res = await execJsx(relayClient, jsxCall('execute', [args.code]));
          const out = res && typeof res.result !== 'undefined' ? res.result : res;
          return textEnvelope({ ok: true, result: truncate(out) });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

/**
 * Register the 15 After Effects tools on an McpServer instance. Binding contract:
 * the MCP server dynamic-imports this module (per the plugin manifest's
 * mcp.module) and calls this export with a host-scoped relay client.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ exec: Function, ping: Function }} relayClient - scoped to host 'aftereffects'
 */
export function registerPluginTools(server, relayClient) {
  for (const tool of createAfterEffectsTools(relayClient)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
