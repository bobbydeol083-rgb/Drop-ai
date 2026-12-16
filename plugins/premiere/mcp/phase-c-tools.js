// Drop AI — Phase C MCP tools (roadmap §9.2 steps 6–13, local tools).
// Copyright by Dork Industry.
//
// These tools are LOCAL ONLY: no cloud API, no account, no metering, no
// billing. Silence and filler feed the Phase B preview/apply core (never
// delete directly); b-roll, zooms and effect stacks go through the new
// __dropai JSX methods in plugins/premiere/jsx/premiere-lib.jsx; SFX,
// music and paste-image harden the existing placeAsset path (landed
// verification + undo records) instead of duplicating it.
//
// Registration: registerPhaseCTools() is called from mcp/index.js
// alongside registerEditTools(). Tool names follow the existing
// {feature}_{action} convention.

import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { getDropAiDataDir } from '@drop-ai/common';
import { placeAsset } from '@drop-ai/assets';
import { getAssetStore } from '../../../packages/mcp-server/asset-tools.js';
import { textEnvelope, errorEnvelope, execJson } from './tools.js';
import { detectSilenceSpans } from './edit-tools.js';
import { silenceTightnessParams, silenceSpansToCutPlan } from './silence-cutter.js';
import { findFillerSpans, fillerSpansToCutPlan, DROP_AI_FILLER_WORDS } from './filler-words.js';
import { findSteadyRanges, buildSelectsPlan } from './broll-selects.js';
import { pickZoomMoments, zoomKeyframes } from './zooms.js';
import {
  validateEffectStack,
  findBuiltInStack,
  DROP_AI_STACKS,
} from './effect-stacks.js';
import { createTranscriptStore } from './transcript-store.js';

const TPS = 254016000000;
const secToTicks = (sec) => String(Math.round(sec * TPS));

let referenceModPromise = null;
function getReferenceMod(deps) {
  if (deps && deps.referenceMod) return Promise.resolve(deps.referenceMod);
  if (!referenceModPromise) {
    referenceModPromise = (async () => {
      const specifier = '@drop-ai/' + 'reference';
      try {
        return await import(specifier);
      } catch (err) {
        throw new Error(
          `reference analysis is unavailable: @drop-ai/reference could not be loaded (${err.message})`
        );
      }
    })();
  }
  return referenceModPromise;
}

function getStore(deps) {
  if (deps && deps.assetStore) return Promise.resolve(deps.assetStore);
  return getAssetStore();
}

function getDataDir(deps) {
  if (deps && deps.dataDir) return deps.dataDir;
  return getDropAiDataDir();
}

function getTranscriptStore(deps) {
  if (deps && deps.transcriptStore) return deps.transcriptStore;
  return createTranscriptStore({ dir: path.join(getDataDir(deps), 'transcripts') });
}

/** Resolve transcript words from { transcriptId, words } inputs. */
function resolveWords(args, store) {
  if (Array.isArray(args.words) && args.words.length > 0) {
    return args.words;
  }
  if (args.transcriptId) {
    const found = store.get(args.transcriptId);
    if (!found) {
      throw new Error(
        `unknown transcriptId "${args.transcriptId}" — transcribe first (transcribe_sequence) or pass words directly`
      );
    }
    return found.words;
  }
  throw new Error('pass transcriptId (a stored transcript) or words directly');
}

async function previewCutPlanEnvelope(relayClient, plan) {
  const result = await execJson(relayClient, `__dropai.previewCutPlan(${JSON.stringify(plan)})`);
  if (result && typeof result === 'object' && result.error) {
    return { error: result.code ? `${result.error} [${result.code}]` : result.error };
  }
  return { result };
}

const wordsSchema = z
  .array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
  .optional();

export function createPhaseCTools(relayClient, deps = {}) {
  const exec = async (jsx) => execJson(relayClient, jsx);
  return [
    {
      name: 'silence_preview',
      description:
        'Phase C Silence Cutter (§6.4): detect dead air with Drop AI\'s own ' +
        'tightness preset (loose/medium/tight — re-derived table, see ' +
        'silence-cutter.js), classify breaths vs cuttable pauses with ' +
        'keep-pause and trim-edges, and feed the result to the Phase B ' +
        'preview/apply core: cut spans are preview-disabled (nothing ' +
        'deleted) and roughcut_apply ripples them closed. Zero cuttable ' +
        'silence is an error, never a silent success. Detection reuses ' +
        'the existing silence_detect path (ffmpeg silencedetect).',
      inputSchema: z.object({
        tightness: z.enum(['loose', 'medium', 'tight']).default('medium'),
        keepPauseSec: z.number().min(0).default(0.15),
        trimEdges: z.boolean().default(true),
        protectedRanges: z
          .array(z.object({ startMs: z.number().min(0), endMs: z.number() }))
          .optional(),
      }),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          const table = silenceTightnessParams(args.tightness ?? 'medium');
          const { spans } = await detectSilenceSpans(relayClient, referenceMod, {
            noiseDb: table.noiseDb,
            minDur: table.minSilenceSec,
          });
          const built = silenceSpansToCutPlan(spans, {
            tightness: args.tightness ?? 'medium',
            keepPauseSec: args.keepPauseSec ?? 0.15,
            trimEdges: args.trimEdges ?? true,
            protectedRanges: args.protectedRanges || [],
          });
          if (built.cutCount === 0) {
            return errorEnvelope(
              `no cuttable silence at tightness "${built.tightness}" — ${spans.length} raw span(s) detected, ` +
                `all kept as breaths, too short, or slivers (${JSON.stringify(built.skipped)}). Timeline unchanged.`
            );
          }
          const { result, error } = await previewCutPlanEnvelope(relayClient, built.plan);
          if (error) return errorEnvelope(error);
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            tightness: built.tightness,
            table: built.table,
            rawSpans: spans.length,
            cutCount: built.cutCount,
            skipped: built.skipped,
            disabledSpans: result.disabledSpans ?? [],
            protectedSkipped: result.protectedSkipped ?? [],
            disableMechanism: result.disableMechanism,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            note: 'Preview only — nothing deleted. Apply with roughcut_apply, discard with roughcut_discard.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'filler_detect',
      description:
        'Phase C filler-word detection (§6.4/§3.3): LOCAL match on the shared ' +
        'transcript store against Drop AI\'s own filler list (see ' +
        'filler-words.js) — no server, no model, no cloud. Returns the ' +
        'filler spans and the cut plan they convert to; it never touches ' +
        'the timeline. Pair with filler_preview to preview-disable them.',
      inputSchema: z.object({
        transcriptId: z.string().optional(),
        words: wordsSchema,
      }),
      handler: async (args) => {
        try {
          const store = getTranscriptStore(deps);
          const words = resolveWords(args, store);
          const found = findFillerSpans(words);
          const plan = fillerSpansToCutPlan(found.spans);
          return textEnvelope({
            wordCount: words.length,
            fillerWordCount: found.matchedWordCount,
            spans: found.spans,
            spanCount: found.spans.length,
            cutPlan: plan,
            fillerList: DROP_AI_FILLER_WORDS,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'filler_preview',
      description:
        'Phase C filler preview: detect filler words locally (same as ' +
        'filler_detect) and feed the spans to the Phase B preview/apply ' +
        'core — preview disables exactly the filler spans, apply ripples ' +
        'them closed. On a test clip with known fillers the disabled list ' +
        'must match the detected spans exactly; a transcript with no ' +
        'fillers errors as zero-change and changes nothing.',
      inputSchema: z.object({
        transcriptId: z.string().optional(),
        words: wordsSchema,
        protectedRanges: z
          .array(z.object({ startMs: z.number().min(0), endMs: z.number() }))
          .optional(),
      }),
      handler: async (args) => {
        try {
          const store = getTranscriptStore(deps);
          const words = resolveWords(args, store);
          const found = findFillerSpans(words);
          if (found.spans.length === 0) {
            return errorEnvelope('no filler words found in this transcript — timeline unchanged');
          }
          const plan = fillerSpansToCutPlan(found.spans, {
            protectedRanges: args.protectedRanges || [],
          });
          const { result, error } = await previewCutPlanEnvelope(relayClient, plan);
          if (error) return errorEnvelope(error);
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            fillerWordCount: found.matchedWordCount,
            spans: found.spans,
            disabledSpans: result.disabledSpans ?? [],
            protectedSkipped: result.protectedSkipped ?? [],
            disableMechanism: result.disableMechanism,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            note: 'Preview only — nothing deleted. Apply with roughcut_apply, discard with roughcut_discard.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'broll_selects',
      description:
        'Phase C B-roll selects (§6.5): LOCAL steady-section analysis ' +
        '(frame-difference runs at/below shakeThreshold lasting ' +
        'minSteadySec, padded at both ends) or quick-select fractions, ' +
        'then a selects-sequence build via __dropai.buildSelectsSequence ' +
        '(new sequence, conformed items, optional stabiliser, per-clip ' +
        'skips reported). A clip with no steady footage is reported ' +
        'explicitly and contributes nothing; an all-skipped build errors.',
      inputSchema: z.object({
        clips: z.array(
          z.object({
            sourcePath: z.string().min(1),
            steadySamples: z
              .array(z.object({ t: z.number(), diff: z.number() }))
              .optional()
              .describe('Per-frame difference series for analysis mode. Omit for quick-select mode (needs durationSec).'),
            durationSec: z.number().positive().optional(),
          })
        ).min(1),
        sequenceName: z.string().optional(),
        shakeThreshold: z.number().min(0).default(12),
        minSteadySec: z.number().positive().default(1.0),
        paddingSec: z.number().min(0).default(0.25),
        minSec: z.number().positive().default(1),
        idealSec: z.number().positive().default(3),
        maxSec: z.number().positive().default(5),
        keepStart: z.number().min(0).default(0.25),
        keepEnd: z.number().max(1).default(0.75),
        stabilize: z.boolean().default(false),
      }),
      handler: async (args) => {
        try {
          const analysed = (args.clips || []).map((clip) => {
            if (Array.isArray(clip.steadySamples)) {
              return {
                sourcePath: clip.sourcePath,
                steadyRanges: findSteadyRanges(clip.steadySamples, {
                  shakeThreshold: args.shakeThreshold ?? 12,
                  minSteadySec: args.minSteadySec ?? 1.0,
                  paddingSec: args.paddingSec ?? 0.25,
                }),
              };
            }
            return { sourcePath: clip.sourcePath, durationSec: clip.durationSec };
          });
          let plan;
          try {
            plan = buildSelectsPlan(analysed, {
              sequenceName: args.sequenceName || 'DropAI Selects',
              stabilize: args.stabilize ?? false,
              minSec: args.minSec ?? 1,
              idealSec: args.idealSec ?? 3,
              maxSec: args.maxSec ?? 5,
              keepStart: args.keepStart ?? 0.25,
              keepEnd: args.keepEnd ?? 0.75,
            });
          } catch (err) {
            return errorEnvelope(err.message);
          }
          const result = await execJson(
            relayClient,
            `__dropai.buildSelectsSequence(${JSON.stringify(plan)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            sequenceName: result.sequenceName,
            placed: result.placed ?? [],
            skipped: [...(plan.skipped || []), ...(result.skipped || [])],
            totalDurationSec: result.totalDurationSec,
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'broll_place_at_markers',
      description:
        'Phase C B-roll place-at-markers (§6.5): place select items at ' +
        'marker times on the active sequence, on an empty/top video ' +
        'track (never an occupied one), video only so no audio routing ' +
        'is involved. Markers and items pair by index; per-item skips ' +
        'are reported. No free track and no addable track refuses ' +
        'cleanly with no write.',
      inputSchema: z.object({
        markers: z.array(z.object({ timeSec: z.number().min(0) })).min(1),
        items: z.array(
          z.object({
            sourcePath: z.string().min(1),
            startSec: z.number().min(0),
            endSec: z.number().positive(),
          })
        ).min(1),
      }),
      handler: async (args) => {
        try {
          const result = await execJson(
            relayClient,
            `__dropai.placeSelectsAtMarkers(${JSON.stringify(args.markers)}, ${JSON.stringify(args.items)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            track: result.track,
            trackAdded: result.trackAdded,
            placed: result.placed ?? [],
            skipped: result.skipped ?? [],
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'sfx_place',
      description:
        'Phase C sound-effects hardening (§6.6): place a library sound ' +
        'effect via the existing placeAsset path (named bin discipline, ' +
        'reuse-if-imported) with LANDED verification after every ' +
        'overwrite — an overwrite that no-ops is reported, never hidden ' +
        '— plus an undo record per placement (removeClipAt lifts it ' +
        'without rippling). A multi-time variant repeats the same steps ' +
        'for a list of times (Drop AI cap: 8 placements per call). ' +
        'Omitting times places at the playhead.',
      inputSchema: z.object({
        asset: z.string().min(1).describe('Asset id or search query.'),
        trackIndex: z.number().int().min(0).default(0).describe('0-based audio track (default 0, i.e. A1).'),
        positionTicks: z.string().optional().describe('Single placement position in ticks.'),
        timesTicks: z
          .array(z.string())
          .max(8)
          .optional()
          .describe('Multi-time variant: placement positions in ticks (max 8 per call).'),
      }),
      handler: async (args) => {
        try {
          const store = await getStore(deps);
          let times = [];
          if (Array.isArray(args.timesTicks) && args.timesTicks.length > 0) {
            times = args.timesTicks;
          } else if (args.positionTicks) {
            times = [args.positionTicks];
          } else {
            const ph = await execJson(relayClient, '__dropai.getPlayheadTicks()');
            if (ph && typeof ph === 'object' && ph.error) throw new Error(ph.error);
            times = [String(ph.ticks)];
          }
          if (times.length > 8) {
            return errorEnvelope('sfx_place places at most 8 times per call — split the call');
          }
          const placements = [];
          const failed = [];
          for (const ticks of times) {
            try {
              const placed = await placeAsset({
                store,
                exec,
                asset: args.asset,
                trackType: 'audio',
                trackIndex: args.trackIndex ?? 0,
                positionTicks: ticks,
              });
              placements.push({
                atTicks: ticks,
                track: placed.track,
                clipName: placed.clipName,
                verified: placed.verified,
                undo: placed.undo,
              });
            } catch (err) {
              failed.push({ atTicks: ticks, error: err.message });
            }
          }
          if (placements.length === 0) {
            return errorEnvelope(`no sound effect placed: ${failed.map((f) => f.error).join('; ')}`);
          }
          return textEnvelope({ ok: true, asset: args.asset, placements, failed });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'music_fill',
      description:
        'Phase C music library hardening (§6.7): loop-fill a target ' +
        'duration with a library music track via the existing placeAsset ' +
        'path (reuse-if-imported, landed verification, undo records). ' +
        'The track loops while shorter than the target; the final copy ' +
        'is trimmed to the target end (paste-image end-trim idiom). ' +
        'The source audio track is untouched (music goes on its own ' +
        'audio track). If the final trim cannot be verified, the fill ' +
        'reports ok:false with the overrun — never a silent overrun.',
      inputSchema: z.object({
        asset: z.string().min(1).describe('Asset id or search query.'),
        targetDurationSec: z.number().positive().describe('Duration to cover, in seconds.'),
        trackDurationSec: z
          .number()
          .positive()
          .optional()
          .describe('Music track duration in seconds. Omit only when the library record carries durationSec.'),
        trackIndex: z.number().int().min(0).default(0).describe('0-based audio track (default 0, i.e. A1).'),
        startTicks: z.string().optional().describe('Fill start in ticks. Omit for the playhead.'),
        startSec: z.number().min(0).optional().describe('Fill start in seconds (alternative to startTicks).'),
      }),
      handler: async (args) => {
        try {
          const store = await getStore(deps);
          const resolved = store.resolve(args.asset);
          if (!resolved) {
            return errorEnvelope(`no asset found for: ${args.asset}`);
          }
          const trackDur = args.trackDurationSec ?? resolved.durationSec ?? null;
          if (!trackDur || !(trackDur > 0)) {
            return errorEnvelope(
              'music_fill needs the music track duration — pass trackDurationSec (the library record has no durationSec)'
            );
          }
          let startSec = args.startSec ?? null;
          let startTicks = args.startTicks ?? null;
          if (startTicks === null && startSec === null) {
            const ph = await execJson(relayClient, '__dropai.getPlayheadTicks()');
            if (ph && typeof ph === 'object' && ph.error) throw new Error(ph.error);
            startTicks = String(ph.ticks);
            startSec = Number(startTicks) / TPS;
          } else if (startTicks === null) {
            startTicks = secToTicks(startSec);
          } else {
            startSec = Number(startTicks) / TPS;
          }
          const target = args.targetDurationSec;
          const loops = Math.ceil(target / trackDur);
          const placements = [];
          const failed = [];
          for (let i = 0; i < loops; i++) {
            const atSec = startSec + i * trackDur;
            const atTicks = secToTicks(atSec);
            try {
              const placed = await placeAsset({
                store,
                exec,
                asset: args.asset,
                trackType: 'audio',
                trackIndex: args.trackIndex ?? 0,
                positionTicks: atTicks,
              });
              placements.push({ loop: i, atTicks, atSec, track: placed.track, clipName: placed.clipName, verified: placed.verified, undo: placed.undo });
            } catch (err) {
              failed.push({ loop: i, atTicks, error: err.message });
            }
          }
          if (placements.length === 0) {
            return errorEnvelope(`no music placed: ${failed.map((f) => f.error).join('; ')}`);
          }
          const endSec = startSec + target;
          const endTicks = secToTicks(endSec);
          const overrunSec = Math.round((loops * trackDur - target) * 1000) / 1000;
          let trimmed = null;
          if (overrunSec > 0 && placements.length > 0) {
            const last = placements[placements.length - 1];
            try {
              const trim = await execJson(
                relayClient,
                `__dropai.trimClipToEnd("audio", ${args.trackIndex ?? 0}, ${JSON.stringify(last.atTicks)}, ${JSON.stringify(endTicks)})`
              );
              trimmed = trim;
            } catch (err) {
              trimmed = { error: err.message };
            }
          }
          const trimOk = overrunSec <= 0 || (trimmed && trimmed.trimmed === true);
          if (!trimOk) {
            return textEnvelope({
              ok: false,
              asset: args.asset,
              placements,
              failed,
              loops,
              targetDurationSec: target,
              coveredSec: loops * trackDur,
              overrunSec,
              trimmed,
              note: 'Music fill overran the target end and the final trim could not be verified — trim the last copy by hand to the target end.',
            });
          }
          return textEnvelope({
            ok: true,
            asset: args.asset,
            placements,
            failed,
            loops,
            targetDurationSec: target,
            startSec,
            endSec,
            endTicks,
            overrunSec,
            trimmed,
            note: overrunSec > 0 ? 'Final copy trimmed to the target end.' : 'Target filled exactly by whole loops.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'paste_image_place',
      description:
        'Phase C paste image (§6.10): place a clipboard image (the panel ' +
        'saves the clipboard PNG to a temp file and passes its path — a ' +
        'missing path is the clipboard-empty error, never a blank clip) ' +
        'on an empty/top video track, scale-to-frame-size set BEFORE the ' +
        'still is framed, trimmed to durationSec, with landed ' +
        'verification and an undo record. A guide-layer range variant ' +
        'is the same call with an explicit positionTicks.',
      inputSchema: z.object({
        imagePath: z.string().min(1).describe('Absolute path to the clipboard PNG (or JPG/WebP/GIF) saved by the panel.'),
        positionTicks: z.string().optional().describe('Placement position in ticks. Omit for the playhead.'),
        durationSec: z.number().positive().default(3).describe('Still duration in seconds (default 3).'),
      }),
      handler: async (args) => {
        try {
          if (!/\.(png|jpe?g|webp|gif)$/i.test(args.imagePath)) {
            return errorEnvelope(`paste_image_place needs an image file (png/jpg/webp/gif), got: ${args.imagePath}`);
          }
          if (!fs.existsSync(args.imagePath)) {
            return errorEnvelope(`clipboard image not found at: ${args.imagePath} — copy an image first, then paste`);
          }
          let positionTicks = args.positionTicks ?? null;
          if (positionTicks === null) {
            const ph = await execJson(relayClient, '__dropai.getPlayheadTicks()');
            if (ph && typeof ph === 'object' && ph.error) throw new Error(ph.error);
            positionTicks = String(ph.ticks);
          }
          const result = await execJson(
            relayClient,
            `__dropai.placeImageAtPlayhead(${JSON.stringify(args.imagePath)}, ${JSON.stringify(positionTicks)}, ${args.durationSec ?? 3})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            placed: result.placed,
            track: result.track,
            trackAdded: result.trackAdded,
            clipName: result.clipName,
            startTicks: result.startTicks,
            endTicks: result.endTicks,
            durationSec: result.durationSec,
            scaleApplied: result.scaleApplied,
            scaleMethod: result.scaleMethod,
            trimmed: result.trimmed,
            verification: result.verification,
            undo: { trackType: 'video', trackIndex: result.track, positionTicks, clipName: result.clipName },
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'zooms_detect',
      description:
        'Phase C zooms, detection half (§6.12): LOCAL rules-based moment ' +
        'picking on the shared transcript store — sentence boundaries ' +
        'plus emphasis scoring, target count from Drop AI\'s own ' +
        'frequency table. NO server detect call, NO LLM, NO cloud: ' +
        'this tool performs no network request. Returns moments plus ' +
        'sampled Transform keyframes per moment; pair with zooms_apply.',
      inputSchema: z.object({
        transcriptId: z.string().optional(),
        words: wordsSchema,
        frequency: z.enum(['low', 'medium', 'high']).default('medium'),
        scalePercent: z.number().gt(100).max(300).default(115),
        easing: z.enum(['smooth-in-ramp-out', 'linear']).default('smooth-in-ramp-out'),
      }),
      handler: async (args) => {
        try {
          const store = getTranscriptStore(deps);
          const words = resolveWords(args, store);
          const picked = pickZoomMoments(words, { frequency: args.frequency ?? 'medium' });
          const moments = picked.moments.map((m) => ({
            ...m,
            keyframes: zoomKeyframes(m, {
              scalePercent: args.scalePercent ?? 115,
              easing: args.easing ?? 'smooth-in-ramp-out',
            }),
          }));
          return textEnvelope({
            wordCount: picked.wordCount,
            targetCount: picked.targetCount,
            frequency: args.frequency ?? 'medium',
            moments,
            momentCount: moments.length,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'zooms_apply',
      description:
        'Phase C zooms, application half (§6.12): WIPE-then-re-add ' +
        'adjustment-layer clips on a dedicated track and keyframe the ' +
        'Transform effect\'s Scale (Transform, not Motion Scale: Motion ' +
        'scales the layer\'s own bounds and leaves the picture ' +
        'unchanged). Re-applying produces the same peak scale as the ' +
        'first apply — scales never compound. Cover scale is applied ' +
        'when the sequence frame exceeds the donor frame. Needs a ' +
        'donor project (donorPath) or an adjustment-layer item already ' +
        'in the project (adjustmentClipName); effectNames lets ' +
        'non-English installs pass their localised Transform name.',
      inputSchema: z.object({
        moments: z.array(
          z.object({ startSec: z.number().min(0), endSec: z.number().positive() })
        ).min(1),
        donorPath: z.string().optional(),
        adjustmentClipName: z.string().optional(),
        scalePercent: z.number().gt(100).max(300).default(115),
        easing: z.enum(['smooth-in-ramp-out', 'linear']).default('smooth-in-ramp-out'),
        effectNames: z.array(z.string()).optional(),
        donorWidth: z.number().int().positive().optional(),
        donorHeight: z.number().int().positive().optional(),
      }),
      handler: async (args) => {
        try {
          const opts = {
            donorPath: args.donorPath || null,
            adjustmentClipName: args.adjustmentClipName || null,
            scalePercent: args.scalePercent ?? 115,
            easing: args.easing ?? 'smooth-in-ramp-out',
            effectNames: args.effectNames || null,
            donorWidth: args.donorWidth || null,
            donorHeight: args.donorHeight || null,
          };
          const result = await execJson(
            relayClient,
            `__dropai.applyZooms(${JSON.stringify(args.moments)}, ${JSON.stringify(opts)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            track: result.track,
            trackAdded: result.trackAdded,
            wipedFromStore: result.wipedFromStore,
            wipedByName: result.wipedByName,
            coverScale: result.coverScale,
            scalePercent: result.scalePercent,
            peakScale: result.peakScale,
            applied: result.applied ?? [],
            skipped: result.skipped ?? [],
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'zooms_remove',
      description:
        'Phase C zooms removal: delete ONLY Drop AI zoom clips ' +
        '(in-session identity + DropAI-Zoom name prefix). Anything else ' +
        'on the timeline is left untouched. Removing when no Drop AI ' +
        'zoom clips exist errors as zero-change.',
      inputSchema: z.object({}),
      handler: async () => {
        try {
          const result = await execJson(relayClient, '__dropai.removeZooms()');
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          if (!result.removed) {
            return errorEnvelope('no Drop AI zoom clips found to remove — timeline unchanged');
          }
          return textEnvelope({
            ok: true,
            removed: result.removed,
            removedFromStore: result.removedFromStore,
            removedByName: result.removedByName,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'effect_stack_apply',
      description:
        'Phase C effect stacks (§6.13): apply a Drop AI effect stack ' +
        '(format dropai-effect-stack/1 — pass the stack object, or a ' +
        'built-in stackName) via the QE effect API: add each recorded ' +
        'effect, write values and keyframes through component ' +
        'parameters, read values back. Target an existing clip ' +
        '(trackIndex + clipIndex) or a fresh adjustment-layer clip ' +
        '(donorPath/adjustmentClipName + startSec + durationSec). ' +
        'Re-applying updates an already-present effect instead of ' +
        'duplicating it; keys past the clip out-point are dropped and ' +
        'counted. The donor project itself is a follow-up (see ' +
        'plugins/premiere/donor/README.md); caller-supplied ' +
        'adjustment-layer clips work today.',
      inputSchema: z.object({
        stack: z.object({}).passthrough().optional().describe('Drop AI effect-stack object (format dropai-effect-stack/1).'),
        stackName: z.string().optional().describe('Built-in stack name (dropai-zoom-out-intro, dropai-punch-in). Exactly one of stack / stackName.'),
        trackIndex: z.number().int().min(0).optional(),
        clipIndex: z.number().int().min(0).optional(),
        donorPath: z.string().optional(),
        adjustmentClipName: z.string().optional(),
        startSec: z.number().min(0).optional(),
        durationSec: z.number().positive().optional(),
        intro: z.boolean().default(false).describe('Intro stacks shift keyframes earlier by settleSec so the treatment settles at the clip start.'),
        settleSec: z.number().min(0).default(0.5),
      }),
      handler: async (args) => {
        try {
          let stack = null;
          if (args.stack) {
            stack = validateEffectStack(args.stack);
          } else if (args.stackName) {
            stack = findBuiltInStack(args.stackName);
            if (!stack) {
              return errorEnvelope(`unknown built-in effect stack "${args.stackName}" — want one of ${DROP_AI_STACKS.map((s) => s.name).join(', ')}`);
            }
          } else {
            return errorEnvelope('effect_stack_apply needs exactly one of stack or stackName');
          }
          const opts = {
            trackIndex: args.trackIndex ?? null,
            clipIndex: args.clipIndex ?? null,
            donorPath: args.donorPath || null,
            adjustmentClipName: args.adjustmentClipName || null,
            startSec: args.startSec ?? null,
            durationSec: args.durationSec ?? null,
            intro: args.intro ?? false,
            settleSec: args.settleSec ?? 0.5,
          };
          const result = await execJson(
            relayClient,
            `__dropai.applyEffectStack(${JSON.stringify(stack)}, ${JSON.stringify(opts)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            stack: result.stack,
            track: result.track,
            clipIndex: result.clipIndex,
            isAdjustment: result.isAdjustment,
            clipStartSec: result.clipStartSec,
            clipEndSec: result.clipEndSec,
            intro: result.intro,
            settleSec: result.settleSec,
            effects: result.effects ?? [],
            duplicatesSkipped: result.duplicatesSkipped,
            droppedKeys: result.droppedKeys,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'intro_apply',
      description:
        'Phase C intro presets (§6.13): apply a built-in Drop AI intro ' +
        'stack (default dropai-zoom-out-intro) with the intro start ' +
        'shift: keyframes shift earlier by settleSec so the zoom-out ' +
        'settles at the clip start, and keys past the clip out-point ' +
        'are dropped. Same applier and dedupe as effect_stack_apply.',
      inputSchema: z.object({
        stackName: z.string().default('dropai-zoom-out-intro'),
        trackIndex: z.number().int().min(0).optional(),
        clipIndex: z.number().int().min(0).optional(),
        donorPath: z.string().optional(),
        adjustmentClipName: z.string().optional(),
        startSec: z.number().min(0).optional(),
        durationSec: z.number().positive().optional(),
        settleSec: z.number().min(0).default(0.5),
      }),
      handler: async (args) => {
        try {
          const stack = findBuiltInStack(args.stackName ?? 'dropai-zoom-out-intro');
          if (!stack) {
            return errorEnvelope(`unknown built-in intro stack "${args.stackName}" — want one of ${DROP_AI_STACKS.map((s) => s.name).join(', ')}`);
          }
          const opts = {
            trackIndex: args.trackIndex ?? null,
            clipIndex: args.clipIndex ?? null,
            donorPath: args.donorPath || null,
            adjustmentClipName: args.adjustmentClipName || null,
            startSec: args.startSec ?? null,
            durationSec: args.durationSec ?? null,
            intro: true,
            settleSec: args.settleSec ?? 0.5,
          };
          const result = await execJson(
            relayClient,
            `__dropai.applyEffectStack(${JSON.stringify(stack)}, ${JSON.stringify(opts)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            stack: result.stack,
            track: result.track,
            clipIndex: result.clipIndex,
            isAdjustment: result.isAdjustment,
            clipStartSec: result.clipStartSec,
            clipEndSec: result.clipEndSec,
            intro: result.intro,
            settleSec: result.settleSec,
            effects: result.effects ?? [],
            duplicatesSkipped: result.duplicatesSkipped,
            droppedKeys: result.droppedKeys,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

export function registerPhaseCTools(server, relayClient, deps = {}) {
  for (const tool of createPhaseCTools(relayClient, deps)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
