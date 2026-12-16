// Drop AI — AME export job registry (Phase 3).
// Copyright by Dork Industry.
//
// Tracks Adobe Media Encoder export jobs started through
// `__dropai.exportSequence()`. The registry is in-memory only: jobs do not
// survive an MCP server restart (documented in docs/EXPORT.md).
//
// Job states: queued | encoding | done | failed | cancelled | interrupted
//   - queued/encoding/done/failed/cancelled mirror the panel-side table that
//     the onEncoderJob* callbacks maintain.
//   - interrupted is assigned locally: if the panel is unreachable (relay ping
//     throws, or answers premiere:false) while a job is still encoding, the
//     encode's fate is unknown, so it is marked interrupted rather than
//     silently staying "encoding" forever.
//   - cancelled is assigned locally because the ExtendScript encoder API has
//     no cancel method — the encoder keeps running in AME after a cancel.

import { execJson } from './tools.js';

// encodeSequence() only queues; give it a full minute to return the job id
// (queueing can wait on AME launch).
const START_TIMEOUT_MS = 60000;

// Local-only cap on how many recent jobs list() returns.
const LIST_CAP = 50;

const TERMINAL_STATES = new Set(['done', 'failed', 'cancelled', 'interrupted']);

const nowIso = () => new Date().toISOString();

/**
 * @param {import('./relay-client.js').RelayClient} relayClient
 */
export function createExportJobRegistry(relayClient) {
  const jobs = new Map(); // id -> record; insertion order = start order

  const snapshot = (entry) => ({
    id: entry.id,
    sequenceName: entry.sequenceName,
    presetPath: entry.presetPath,
    outputPath: entry.outputPath,
    state: entry.state,
    progress: entry.progress,
    note: entry.note,
    startedAt: entry.startedAt,
    updatedAt: entry.updatedAt,
  });

  const getEntry = (jobId) => {
    const entry = jobs.get(String(jobId));
    if (!entry) {
      throw new Error(`unknown export job: ${jobId}`);
    }
    return entry;
  };

  /**
   * Start a new export: queue it in AME via the CEP panel and register the
   * Adobe job id locally. Throws when the panel reports an error or no job id.
   * @returns {object} the new job record snapshot
   */
  async function start({ sequenceName, presetPath, outputPath, inTicks = null, outTicks = null }) {
    const jsx =
      `__dropai.exportSequence(${JSON.stringify(sequenceName)}, ` +
      `${JSON.stringify(presetPath)}, ${JSON.stringify(outputPath)}, ` +
      `${inTicks != null ? JSON.stringify(String(inTicks)) : 'null'}, ` +
      `${outTicks != null ? JSON.stringify(String(outTicks)) : 'null'})`;
    const result = await execJson(relayClient, jsx, { timeoutMs: START_TIMEOUT_MS });
    if (result && typeof result === 'object' && result.error) {
      throw new Error(String(result.error));
    }
    const jobId = result && result.jobId != null ? String(result.jobId) : '';
    if (!jobId || jobId === '0') {
      throw new Error('Premiere queued no export job (encodeSequence returned no job id)');
    }
    const entry = {
      id: jobId,
      sequenceName,
      presetPath,
      outputPath,
      state: 'queued',
      progress: 0,
      note: '',
      startedAt: nowIso(),
      updatedAt: nowIso(),
    };
    jobs.set(jobId, entry);
    // Best-effort immediate sync with the panel-side table; the job was
    // already queued, so a transient poll failure must not fail the start.
    try {
      await poll(jobId);
    } catch {
      // keep the queued entry; export_job_status will re-poll
    }
    return snapshot(entry);
  }

  /**
   * Poll the panel for a job's current state/progress and update the record.
   * Throws for unknown job ids. Never throws for panel-unreachable: an
   * encoding job becomes interrupted instead.
   * @returns {object} the updated job record snapshot
   */
  async function poll(jobId) {
    const entry = getEntry(jobId);
    if (TERMINAL_STATES.has(entry.state)) {
      return snapshot(entry);
    }
    let panelUp = false;
    try {
      const pong = await relayClient.ping();
      panelUp = !!(pong && pong.premiere);
    } catch {
      panelUp = false;
    }
    if (!panelUp) {
      if (entry.state === 'encoding') {
        entry.state = 'interrupted';
        entry.note =
          'Premiere Pro panel unreachable while the job was encoding; ' +
          'the encode may still be running in Adobe Media Encoder';
        entry.updatedAt = nowIso();
      }
      return snapshot(entry);
    }
    const result = await execJson(
      relayClient,
      `__dropai.getExportStatus(${JSON.stringify(String(entry.id))})`
    );
    if (result && typeof result === 'object' && result.error) {
      throw new Error(String(result.error));
    }
    if (result && typeof result.state === 'string') {
      entry.state = result.state;
    }
    if (typeof result?.progress === 'number' && Number.isFinite(result.progress)) {
      entry.progress = Math.min(100, Math.max(0, result.progress));
    }
    entry.updatedAt = nowIso();
    return snapshot(entry);
  }

  /**
   * Cancel a job. There is no ExtendScript cancel API, so this marks the job
   * cancelled in the local registry; the encode keeps running in AME.
   * No-op for already-terminal jobs. Throws for unknown job ids.
   * @returns {object} the updated job record snapshot
   */
  async function cancel(jobId) {
    const entry = getEntry(jobId);
    if (TERMINAL_STATES.has(entry.state)) {
      return snapshot(entry);
    }
    try {
      // The panel answers with the honest "not supported" error; the local
      // mark below is the actual cancel. Failures (e.g. panel down) are
      // swallowed for the same reason.
      await execJson(
        relayClient,
        `__dropai.cancelExport(${JSON.stringify(String(entry.id))})`
      );
    } catch {
      // local cancellation still applies
    }
    entry.state = 'cancelled';
    entry.note =
      'cancelled locally — the ExtendScript encoder API has no cancel method, ' +
      'so the encode may still be running in Adobe Media Encoder; stop it from the AME queue UI';
    entry.updatedAt = nowIso();
    return snapshot(entry);
  }

  /**
   * Recent jobs, newest first, capped at 50.
   * @returns {object[]}
   */
  function list() {
    return [...jobs.values()].reverse().slice(0, LIST_CAP).map(snapshot);
  }

  /**
   * @returns {object|null} the job record snapshot, or null for unknown ids
   */
  function get(jobId) {
    const entry = jobs.get(String(jobId));
    return entry ? snapshot(entry) : null;
  }

  return { start, poll, cancel, list, get };
}
