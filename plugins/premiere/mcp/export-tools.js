// Drop AI — MCP export tools (Phase 3): job-based Adobe Media Encoder export.
// Copyright by Dork Industry.
//
// Four tools: export_sequence_start, export_job_status, export_job_cancel,
// export_job_list. Follows the envelope conventions of tools.js:
// handlers return text envelopes; argument-validation errors are thrown so
// the SDK reports them as tool-call errors.

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { normalizePath, toJsxPath, timecodeToTicks } from '@drop-ai/common';
import { textEnvelope, errorEnvelope, fetchActiveSequence } from './tools.js';
import { createExportJobRegistry } from './export-jobs.js';

const timecodeField = (name) =>
  z
    .string()
    .regex(/^\d+:\d{1,2}:\d{1,2}[:;]\d{1,2}$/, `${name} must look like HH:MM:SS:FF`)
    .optional()
    .describe(`${name} as HH:MM:SS:FF (optional)`);

/**
 * Build the 4 export tool definitions bound to a relay client. The registry
 * is created per call so tests can inject a fresh one alongside a fake
 * relay client; registerExportTools (the binding contract) creates one per
 * server instead.
 * @param {import('./relay-client.js').RelayClient} relayClient
 * @param {ReturnType<createExportJobRegistry>} [registry]
 */
export function createExportTools(relayClient, registry) {
  const jobs = registry ?? createExportJobRegistry(relayClient);

  return [
    {
      name: 'export_sequence_start',
      description:
        'Queue an Adobe Media Encoder export of a Premiere Pro sequence (by name) ' +
        'using a saved .epr export preset. Returns a jobId immediately; poll ' +
        'export_job_status for progress. Optional inTimecode/outTimecode ' +
        '(HH:MM:SS:FF) restrict the export to that range via the sequence in/out ' +
        'points (converted with the ACTIVE sequence timebase — target the active ' +
        'sequence when exporting a range).',
      inputSchema: z
        .object({
          sequenceName: z.string().min(1).describe('Name of the sequence to export.'),
          presetPath: z
            .string()
            .min(1)
            .describe(
              'Absolute path to the export preset (.epr). Create one in Premiere via Export > Media > Save Preset.'
            ),
          outputPath: z
            .string()
            .min(1)
            .describe('Absolute path of the file to write. Its parent directory must exist and be writable.'),
          inTimecode: timecodeField('inTimecode'),
          outTimecode: timecodeField('outTimecode'),
        })
        .refine(
          (d) =>
            (typeof d.inTimecode === 'string' ? 1 : 0) +
              (typeof d.outTimecode === 'string' ? 1 : 0) !==
            1,
          { message: 'Provide inTimecode and outTimecode together, or neither.' }
        ),
      handler: async (args) => {
        let presetAbs;
        try {
          presetAbs = normalizePath(args.presetPath);
        } catch (err) {
          throw new Error(`invalid presetPath: ${err.message}`);
        }
        if (!/\.epr$/i.test(presetAbs)) {
          throw new Error(
            'presetPath must point to a Premiere/Media Encoder export preset file (.epr)'
          );
        }
        if (!fs.existsSync(presetAbs)) {
          throw new Error(
            `preset file not found: ${presetAbs} — create one in Premiere via Export > Media > Save Preset`
          );
        }
        let outputAbs;
        try {
          outputAbs = normalizePath(args.outputPath);
        } catch (err) {
          throw new Error(`invalid outputPath: ${err.message}`);
        }
        const outDir = path.dirname(outputAbs);
        if (!fs.existsSync(outDir)) {
          throw new Error(`output directory does not exist: ${outDir}`);
        }
        try {
          fs.accessSync(outDir, fs.constants.W_OK);
        } catch {
          throw new Error(`output directory is not writable: ${outDir}`);
        }
        let inTicks = null;
        let outTicks = null;
        const hasIn = typeof args.inTimecode === 'string' && args.inTimecode.length > 0;
        const hasOut = typeof args.outTimecode === 'string' && args.outTimecode.length > 0;
        if (hasIn !== hasOut) {
          // Same rule as the Zod refine (which the SDK enforces first);
          // enforced here too so direct handler calls can't silently drop half a range.
          throw new Error('Provide inTimecode and outTimecode together, or neither.');
        }
        if (hasIn && hasOut) {
          // Convert with the active sequence's timebase (existing
          // get_active_sequence_info path), so export a range on the active
          // sequence or confirm both sequences share the timebase.
          const seqInfo = await fetchActiveSequence(relayClient);
          try {
            inTicks = timecodeToTicks(args.inTimecode, seqInfo.timebase);
          } catch (err) {
            throw new Error(`invalid inTimecode: ${err.message}`);
          }
          try {
            outTicks = timecodeToTicks(args.outTimecode, seqInfo.timebase);
          } catch (err) {
            throw new Error(`invalid outTimecode: ${err.message}`);
          }
          if (BigInt(outTicks) <= BigInt(inTicks)) {
            throw new Error('outTimecode must be after inTimecode');
          }
        }
        try {
          const job = await jobs.start({
            sequenceName: args.sequenceName,
            presetPath: toJsxPath(presetAbs),
            outputPath: toJsxPath(outputAbs),
            inTicks,
            outTicks,
          });
          return textEnvelope({ jobId: job.id });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'export_job_status',
      description:
        'Poll the current state of an export job started by export_sequence_start. ' +
        'Polls the CEP panel on every call. States: queued, encoding, done, ' +
        'failed, cancelled, interrupted (panel unreachable mid-encode).',
      inputSchema: {
        jobId: z.string().min(1).describe('Job id returned by export_sequence_start.'),
      },
      handler: async (args) => {
        try {
          const job = await jobs.poll(args.jobId);
          return textEnvelope({
            jobId: job.id,
            state: job.state,
            progress: job.progress,
            outputPath: job.outputPath,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'export_job_cancel',
      description:
        'Cancel an export job. Honest limit: the ExtendScript encoder API has no ' +
        'cancel method, so the job is marked cancelled in Drop AI while the encode ' +
        'may keep running in Adobe Media Encoder — stop it from the AME queue UI.',
      inputSchema: {
        jobId: z.string().min(1).describe('Job id returned by export_sequence_start.'),
      },
      handler: async (args) => {
        try {
          const job = await jobs.cancel(args.jobId);
          return textEnvelope({ jobId: job.id, state: job.state, note: job.note });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'export_job_list',
      description:
        'List recent export jobs, newest first (capped at 50). In-memory only: ' +
        'jobs do not survive an MCP server restart.',
      inputSchema: {},
      handler: async () => {
        try {
          return textEnvelope({ jobs: jobs.list() });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

/**
 * Register the 4 export tools on an McpServer instance. The binding contract:
 * Worker C's HTTP server imports this name.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./relay-client.js').RelayClient} relayClient
 */
export function registerExportTools(server, relayClient) {
  const registry = createExportJobRegistry(relayClient);
  for (const tool of createExportTools(relayClient, registry)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
