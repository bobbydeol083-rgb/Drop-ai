// Drop AI — Premiere plugin: asset_place MCP tool.
// Copyright by Dork Industry.
//
// The ExtendScript-touching half of the old packages/mcp-server/asset-tools.js.
// Places a manifest asset into Premiere Pro via placeAsset() from
// @drop-ai/assets, driving the CEP panel through the host-scoped relay
// client. The asset store itself stays in core: this module shares the
// core's lazy default store via getAssetStore() so store tools and
// asset_place always see the same in-memory manifest.

import { z } from 'zod';
import { timecodeToTicks } from '@drop-ai/common';
import { placeAsset } from '@drop-ai/assets';
import { textEnvelope, errorEnvelope, execJson, fetchActiveSequence } from './tools.js';
import { getAssetStore } from '../../../packages/mcp-server/asset-tools.js';

/**
 * Register the asset_place tool on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{ exec(code: string, opts?: object): Promise<string>, ping(hostId?: string): Promise<object> }} relayClient (host-scoped)
 * @param {{ store?: object, storage?: object }} [deps]
 *   - store: asset-store override (tests)
 *   - storage: @drop-ai/storage manager — when provided, remote-backed
 *     assets (Google Drive) are downloaded on demand before placement.
 */
export function registerAssetPlaceTools(server, relayClient, deps = {}) {
  const storage = deps && deps.storage ? deps.storage : null;
  const placeInputSchema = z
    .object({
      asset: z.string().min(1).describe('Asset id or search query.'),
      trackType: z
        .enum(['video', 'audio'])
        .default('video')
        .describe('Target track type (media assets).'),
      trackIndex: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('0-based track index (media assets).'),
      positionTicks: z
        .string()
        .optional()
        .describe('Insert position in ticks (media assets; exactly one of this or positionTimecode).'),
      positionTimecode: z
        .string()
        .optional()
        .describe('Insert position as HH:MM:SS:FF (media assets; exactly one of this or positionTicks).'),
      clipName: z
        .string()
        .min(1)
        .optional()
        .describe('Timeline clip name to apply the LUT to (LUT assets only; required).'),
    })
    .refine(
      (d) =>
        (typeof d.positionTicks === 'string' && d.positionTicks.length > 0 ? 1 : 0) +
          (typeof d.positionTimecode === 'string' && d.positionTimecode.length > 0 ? 1 : 0) <=
        1,
      { message: 'Provide at most one of positionTicks or positionTimecode.' }
    );

  server.registerTool(
    'asset_place',
    {
      description:
        'Place a manifest asset into Premiere Pro. Media assets (broll/' +
        'other) are imported and inserted onto a timeline track — provide ' +
        'exactly one of positionTicks or positionTimecode. MOGRT assets are ' +
        'placed on the timeline via Premiere\'s native importMGT call (new ' +
        'top track or topmost free track at the position) — no drag from ' +
        'Essential Graphics needed. LUT assets are ' +
        'installed into the Adobe Creative LUTs folder and applied by name to ' +
        'a timeline clip\'s Lumetri Color effect — provide clipName instead ' +
        '(position is not used for LUTs).',
      inputSchema: placeInputSchema,
    },
    async (args) => {
      const store = await getAssetStore(deps);
      const resolved = store.resolve(args.asset);
      if (!resolved) {
        return errorEnvelope(`no asset found for: ${args.asset}`);
      }
      const hasTicks =
        typeof args.positionTicks === 'string' && args.positionTicks.length > 0;
      const hasTimecode =
        typeof args.positionTimecode === 'string' && args.positionTimecode.length > 0;

      if (resolved.type === 'lut') {
        // Argument validation error: throw so the SDK reports a call error.
        if (!args.clipName) throw new Error('clipName is required to apply a LUT asset');
      } else {
        if ((hasTicks ? 1 : 0) + (hasTimecode ? 1 : 0) !== 1) {
          // Argument validation error: throw so the SDK reports a call error.
          throw new Error('Provide exactly one of positionTicks or positionTimecode.');
        }
      }

      let positionTicks;
      if (!hasTicks && hasTimecode) {
        try {
          const seqInfo = await fetchActiveSequence(relayClient);
          positionTicks = timecodeToTicks(args.positionTimecode, seqInfo.timebase);
        } catch (err) {
          // Argument validation error: throw so the SDK reports a call error.
          throw new Error(`invalid positionTimecode: ${err.message}`);
        }
      } else if (hasTicks) {
        positionTicks = args.positionTicks;
      }

      try {
        const result = await placeAsset({
          store,
          exec: async (jsx) => execJson(relayClient, jsx),
          asset: resolved,
          storage,
          trackType: args.trackType ?? 'video',
          trackIndex: args.trackIndex ?? 0,
          positionTicks,
          clipName: args.clipName,
        });
        return textEnvelope(result);
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );
}
