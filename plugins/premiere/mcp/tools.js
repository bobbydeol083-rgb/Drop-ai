// Drop AI — MCP tool definitions for Premiere Pro control.
// Copyright by Dork Industry.
//
// Each handler builds ExtendScript for the __dropai contract (implemented by
// the CEP panel), sends it through the relay client, parses the JSON result
// string, and returns a text envelope. Relay/JSX failures are returned as
// `{ error }` envelopes — handlers only throw for argument-validation errors
// (surfaced by the SDK as tool-call errors).

import { z } from 'zod';
import {
  ticksToTimecode,
  timecodeToTicks,
  normalizePaths,
  toJsxPath,
} from '@drop-ai/common';
import { scanJsx } from './danger.js';

// Re-exported so sibling plugin modules can keep importing envelopes from
// './tools.js' as before; the canonical definitions live in core.
import {
  textEnvelope,
  errorEnvelope,
} from '../../../packages/mcp-server/envelopes.js';

export { textEnvelope, errorEnvelope };

const RESULT_TRUNCATE_AT = 8000;

/** Run JSX through the relay and parse the JSON result string. Throws on failure. */
export async function execJson(relayClient, jsx, opts) {
  let raw;
  try {
    raw = await relayClient.exec(jsx, opts);
  } catch (err) {
    throw new Error(`relay exec failed: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Premiere returned invalid JSON: ${err.message} (raw: ${raw.slice(0, 200)})`);
  }
}

/** Fetch the active sequence info; throws with the panel's error message. */
export async function fetchActiveSequence(relayClient) {
  const info = await execJson(relayClient, '__dropai.getActiveSequenceInfo()');
  if (info && typeof info === 'object' && info.error) {
    throw new Error(String(info.error));
  }
  if (!info || typeof info.timebase === 'undefined' || info.timebase === null) {
    throw new Error('active sequence info is missing its timebase');
  }
  return info;
}

function safeTimecode(ticks, timebase) {
  try {
    return ticksToTimecode(ticks, timebase);
  } catch {
    return null;
  }
}

/**
 * Build the 7 tool definitions bound to a relay client.
 * @param {import('./relay-client.js').RelayClient} relayClient
 */
export function createTools(relayClient) {
  return [
    {
      name: 'premiere_ping',
      description:
        'Check whether Premiere Pro (via the CEP panel) and the Drop AI relay are reachable. ' +
        'Returns premiere/busy/version/state plus relayConnected. state is one of ' +
        'ready|busy|stale|dead|disconnected.',
      inputSchema: {},
      handler: async () => {
        try {
          const pong = await relayClient.ping();
          return textEnvelope({
            premiere: pong.premiere,
            busy: pong.busy,
            version: pong.version,
            state: pong.state ?? (pong.premiere ? (pong.busy ? 'busy' : 'ready') : 'disconnected'),
            relayConnected: true,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'get_project_info',
      description:
        'Get the currently open Premiere Pro project: name, file path, and the list of sequences.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await execJson(relayClient, '__dropai.getProjectInfo()');
          if (info && typeof info === 'object' && info.error) {
            return errorEnvelope(info.error);
          }
          return textEnvelope({
            name: info?.name ?? null,
            path: info?.path ?? null,
            sequences: Array.isArray(info?.sequences) ? info.sequences : [],
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'get_active_sequence_info',
      description:
        'Get the active (currently open) sequence: name, timebase, duration in ticks and ' +
        'as timecode, and the number of video/audio tracks.',
      inputSchema: {},
      handler: async () => {
        try {
          const info = await fetchActiveSequence(relayClient);
          return textEnvelope({
            name: info.name ?? null,
            timebase: String(info.timebase),
            durationTicks: info.durationTicks != null ? String(info.durationTicks) : null,
            durationTimecode:
              info.durationTicks != null ? safeTimecode(info.durationTicks, info.timebase) : null,
            videoTracks: info.videoTracks ?? 0,
            audioTracks: info.audioTracks ?? 0,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'list_timeline_clips',
      description:
        'List all clips on the timeline of the active sequence, grouped by track, with ' +
        'start/end/in/out positions in ticks and as timecode strings.',
      inputSchema: {
        sequenceIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Sequence index (0-based). Phase 1 supports only the active sequence (0).'),
      },
      handler: async (args) => {
        try {
          if (args.sequenceIndex !== undefined && args.sequenceIndex !== 0) {
            return errorEnvelope(
              'Only the active sequence is supported in Phase 1 — pass sequenceIndex 0 or omit it.'
            );
          }
          const seqInfo = await fetchActiveSequence(relayClient);
          const timebase = seqInfo.timebase;
          const data = await execJson(relayClient, '__dropai.listTimelineClips()');
          if (data && typeof data === 'object' && data.error) {
            return errorEnvelope(data.error);
          }
          const tracks = (Array.isArray(data?.tracks) ? data.tracks : []).map((track) => ({
            type: track?.type ?? null,
            index: track?.index ?? null,
            clips: (Array.isArray(track?.clips) ? track.clips : []).map((clip) => ({
              name: clip?.name ?? null,
              startTicks: clip?.startTicks != null ? String(clip.startTicks) : null,
              endTicks: clip?.endTicks != null ? String(clip.endTicks) : null,
              startTimecode:
                clip?.startTicks != null ? safeTimecode(clip.startTicks, timebase) : null,
              endTimecode: clip?.endTicks != null ? safeTimecode(clip.endTicks, timebase) : null,
              inTicks: clip?.inTicks != null ? String(clip.inTicks) : null,
              outTicks: clip?.outTicks != null ? String(clip.outTicks) : null,
            })),
          }));
          return textEnvelope({ tracks });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'import_media',
      description:
        'Import media files into the open Premiere Pro project. Paths may be absolute, ' +
        'relative (resolved against the server working directory), file:// URIs, or use ~. ' +
        'Returns the number imported and any per-file errors.',
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Media file paths to import (at least one).'),
      },
      handler: async (args) => {
        let jsxPaths;
        try {
          const abs = normalizePaths(args.paths);
          jsxPaths = abs.map((p) => toJsxPath(p));
        } catch (err) {
          // Argument validation error: throw so the SDK reports a call error.
          throw new Error(`invalid paths: ${err.message}`);
        }
        try {
          const result = await execJson(
            relayClient,
            `__dropai.importMedia(${JSON.stringify(jsxPaths)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.error);
          }
          return textEnvelope({
            imported: result?.imported ?? 0,
            errors: Array.isArray(result?.errors) ? result.errors : [],
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'insert_clip_to_timeline',
      description:
        'Insert a project item (by clip name) onto a timeline track of the active sequence ' +
        'at an exact position. Provide exactly one of positionTicks or positionTimecode ' +
        '(HH:MM:SS:FF, interpreted with the active sequence timebase).',
      inputSchema: z
        .object({
          clipName: z.string().min(1).describe('Name of the project item to insert.'),
          trackType: z.enum(['video', 'audio']).describe('Target track type.'),
          trackIndex: z.number().int().min(0).describe('0-based index within the track type.'),
          positionTicks: z
            .string()
            .optional()
            .describe('Insert position in Premiere ticks (decimal string).'),
          positionTimecode: z
            .string()
            .optional()
            .describe('Insert position as HH:MM:SS:FF timecode.'),
        })
        .refine(
          (d) =>
            (typeof d.positionTicks === 'string' && d.positionTicks.length > 0 ? 1 : 0) +
              (typeof d.positionTimecode === 'string' && d.positionTimecode.length > 0 ? 1 : 0) ===
            1,
          { message: 'Provide exactly one of positionTicks or positionTimecode.' }
        ),
      handler: async (args) => {
        try {
          let positionTicks = args.positionTicks;
          if (!positionTicks || positionTicks.length === 0) {
            const seqInfo = await fetchActiveSequence(relayClient);
            try {
              positionTicks = timecodeToTicks(args.positionTimecode, seqInfo.timebase);
            } catch (err) {
              // Argument validation error: throw so the SDK reports a call error.
              throw new Error(`invalid positionTimecode: ${err.message}`);
            }
          }
          const result = await execJson(
            relayClient,
            `__dropai.insertClip(${JSON.stringify(args.clipName)}, ${JSON.stringify(
              args.trackType
            )}, ${args.trackIndex}, ${JSON.stringify(String(positionTicks))})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.error);
          }
          return textEnvelope({ ok: result?.ok ?? true, clipName: result?.clipName ?? args.clipName });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'execute_extendscript',
      description:
        'Before writing JSX, call knowledge_search to find the relevant API documentation — the knowledge base holds the Premiere ExtendScript reference and the user\'s rulebooks. ' +
        'Escape hatch: run raw ExtendScript in Premiere Pro. The script is statically scanned ' +
        'first — quitting Premiere, destructive filesystem removal, shell execution, nested ' +
        'eval, and infinite loops are blocked. Returns the raw result string (truncated at ' +
        '8000 chars).',
      inputSchema: {
        jsx: z
          .string()
          .min(1)
          .max(200000)
          .describe('ExtendScript source to execute (1–200000 chars).'),
      },
      handler: async (args) => {
        const scan = scanJsx(args.jsx);
        if (!scan.allowed) {
          return errorEnvelope(`blocked: ${scan.reason}`);
        }
        try {
          const result = await relayClient.exec(args.jsx);
          if (result.length > RESULT_TRUNCATE_AT) {
            return textEnvelope({
              result: result.slice(0, RESULT_TRUNCATE_AT),
              truncated: true,
              note: `Result truncated to ${RESULT_TRUNCATE_AT} characters.`,
            });
          }
          return textEnvelope({ result });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

/**
 * Register the 7 core tools on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./relay-client.js').RelayClient} relayClient
 */
export function registerTools(server, relayClient) {
  for (const tool of createTools(relayClient)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
