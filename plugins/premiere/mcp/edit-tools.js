// Drop AI — Premiere Pro built-in plugin: one-click edit-feature MCP tools.
// Copyright by Dork Industry.
//
// These tools power the CEP panel's Quick Actions buttons AND give Claude
// Desktop the same one-click pipelines:
//
//   silence_detect        detect dead air on the active sequence (ffmpeg silencedetect)
//   silence_ripple_delete detect + razor/remove/ripple-close the dead air
//   reframe_apply         Auto Reframe effect per clip, or native sequence reframe (Phase C)
//   lut_apply             install a .cube + apply it as a Lumetri Look on clips
//   transcribe_sequence   Whisper-transcribe sequence audio (timeline-mapped words)
//   captions_create       transcribe -> HyperFrames overlay -> import + place on V2
//   captions_mogrt_create transcript -> native MOGRT caption clips (importMGT,
//                           update-in-place on re-render; local store, no cloud)
//   transitions_apply     overlay transitions at edit points + QE NLE video/audio transitions (Phase C)
//   roughcut_preview      preview a cut plan: split + disable cut spans (nothing deleted)
//   roughcut_toggle       re-enable one preview-disabled span
//   roughcut_apply        delete only the still-disabled spans, ripple closed, relink A/V
//   roughcut_discard      restore a preview run without deleting anything
//
// NAMING CONVENTION (new tools only — existing tool names are byte-identical
// and untouched): {feature}_{action}, where {feature} matches the panel
// feature name (silence, reframe, lut, transcribe, captions, transitions)
// and {action} is the verb phrase. See docs/PANEL_FEATURES.md.
//
// HONESTY CONTRACT: every handler reports what actually happened. ExtendScript
// limits (no official effect/transition APIs, read-only sequence settings)
// are surfaced in results, never papered over with fake "success".

import { z } from 'zod';
import { wordsToSrt } from '@drop-ai/common';
import { getDropAiDataDir } from '@drop-ai/common';
import { installLutFile } from '@drop-ai/assets';
import { getAssetStore } from '../../../packages/mcp-server/asset-tools.js';
import { textEnvelope, errorEnvelope, execJson } from './tools.js';
import {
  createTranscriptStore,
  chunkWordsToPages,
  pageKeyFor,
} from './transcript-store.js';
import {
  SILENCE_TIGHTNESS,
  silenceTightnessParams,
  silenceSpansToCutPlan,
} from './silence-cutter.js';

const WORDS_RETURN_CAP = 2000;

// ---------------------------------------------------------------------------
// Lazy dependency loaders (same pattern as reference-tools.js): the heavy
// modules are never loaded at MCP server boot; tests inject fakes via deps.
// ---------------------------------------------------------------------------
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

let hyperframesPromise = null;
function getHyperframes(deps) {
  if (deps && deps.hyperframes) return Promise.resolve(deps.hyperframes);
  if (!hyperframesPromise) {
    hyperframesPromise = (async () => {
      const specifier = '@drop-ai/' + 'hyperframes';
      try {
        return await import(specifier);
      } catch (err) {
        throw new Error(
          `caption rendering is unavailable: @drop-ai/hyperframes could not be loaded (${err.message})`
        );
      }
    })();
  }
  return hyperframesPromise;
}

/** Shared lazy asset store (same default store as the core asset tools). */
function getStore(deps) {
  if (deps && deps.assetStore) return Promise.resolve(deps.assetStore);
  return getAssetStore();
}

function getDataDir(deps) {
  if (deps && deps.dataDir) return deps.dataDir;
  return getDropAiDataDir();
}

/** Fetch audio clip sources (with source media paths) from the panel. Throws on failure. */
async function fetchAudioSources(relayClient) {
  const info = await execJson(relayClient, '__dropai.getAudioClipSources()');
  if (info && typeof info === 'object' && info.error) {
    throw new Error(String(info.error));
  }
  const sources = Array.isArray(info?.sources) ? info.sources : [];
  const withMedia = sources.filter((s) => s && typeof s.mediaPath === 'string' && s.mediaPath.length > 0);
  if (withMedia.length === 0) {
    throw new Error(
      'no audio clips with source media found in the active sequence — ' +
        'add audio to the timeline first'
    );
  }
  return withMedia;
}

/**
 * Run ffmpeg silencedetect on each unique source file and map the spans to
 * timeline seconds. Shared by silence_detect, silence_ripple_delete and
 * the Phase C silence_preview tool (which imports this helper rather
 * than duplicating detection).
 */
export async function detectSilenceSpans(relayClient, referenceMod, { noiseDb, minDur }) {
  const sources = await fetchAudioSources(relayClient);
  const uniquePaths = [...new Set(sources.map((s) => s.mediaPath))];
  const spansByFile = {};
  const perFile = {};
  for (const mediaPath of uniquePaths) {
    let spans = [];
    try {
      spans = await referenceMod.detectSilence(mediaPath, { noiseDb, minDur });
    } catch (err) {
      perFile[mediaPath] = { error: err.message, spans: [] };
      spansByFile[mediaPath] = [];
      continue;
    }
    spansByFile[mediaPath] = spans;
    perFile[mediaPath] = { spans };
  }
  const spans = referenceMod.mapSpansToTimeline(spansByFile, sources);
  return { spans, perFile, clipCount: sources.length, fileCount: uniquePaths.length };
}

/**
 * Whisper-transcribe each unique source file and map words to timeline time.
 * Shared by transcribe_sequence and captions_create.
 */
async function transcribeTimeline(relayClient, referenceMod) {
  if (!referenceMod.whisperAvailable()) {
    throw new Error('Whisper model not bundled — transcription unavailable');
  }
  const sources = await fetchAudioSources(relayClient);
  const uniquePaths = [...new Set(sources.map((s) => s.mediaPath))];
  const wordsByFile = {};
  for (const mediaPath of uniquePaths) {
    const result = await referenceMod.transcribeVideo(mediaPath);
    wordsByFile[mediaPath] = Array.isArray(result.words) ? result.words : [];
  }
  const words = referenceMod.mapWordsToTimeline(wordsByFile, sources);
  return { words, clipCount: sources.length, fileCount: uniquePaths.length };
}

const silenceParams = {
  noiseDb: z
    .number()
    .default(-30)
    .describe('Silence threshold in dB (ffmpeg silencedetect noise=, default -30). Lower = stricter.'),
  minDur: z
    .number()
    .positive()
    .default(0.5)
    .describe('Minimum silence duration in seconds (default 0.5).'),
  tightness: z
    .enum(['loose', 'medium', 'tight'])
    .optional()
    .describe(
      'Phase C Silence Cutter preset (Drop AI\'s own re-derived table): when set, ' +
        'it overrides noiseDb/minDur with the preset\'s values. Omit for the legacy noiseDb/minDur behaviour.'
    ),
  keepPauseSec: z
    .number()
    .min(0)
    .default(0.15)
    .describe('Silence retained at each end of a cut span (Phase C tightness path only; default 0.15).'),
  trimEdges: z
    .boolean()
    .default(true)
    .describe('Phase C tightness path only: spans touching the sequence start/end are trimmed fully on that edge.'),
};

/**
 * Build the 12 one-click tool definitions bound to a relay client.
 * @param {object} relayClient Host-scoped relay client.
 * @param {{ referenceMod?: object, hyperframes?: object, assetStore?: object, dataDir?: string, transcriptStore?: object }} [deps]
 */
export function createEditTools(relayClient, deps = {}) {
  return [
    {
      name: 'silence_detect',
      description:
        'Detect dead air on the active sequence: runs ffmpeg silencedetect on each ' +
        'audio clip\'s source media and maps the silence spans to timeline seconds. ' +
        'Returns merged spans [{start, end}] plus per-file detail. Pair with ' +
        'silence_ripple_delete to remove them.',
      inputSchema: z.object(silenceParams),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          let detectParams = { noiseDb: args.noiseDb ?? -30, minDur: args.minDur ?? 0.5 };
          let tightnessUsed = null;
          if (args.tightness) {
            const table = silenceTightnessParams(args.tightness);
            detectParams = { noiseDb: table.noiseDb, minDur: table.minSilenceSec };
            tightnessUsed = args.tightness;
          }
          const { spans, perFile, clipCount, fileCount } = await detectSilenceSpans(
            relayClient,
            referenceMod,
            detectParams
          );
          const totalSec = spans.reduce((a, s) => a + (s.end - s.start), 0);
          return textEnvelope({
            spans,
            spanCount: spans.length,
            totalSilenceSec: Number(totalSec.toFixed(2)),
            clipsAnalyzed: clipCount,
            filesAnalyzed: fileCount,
            perFile,
            tightness: tightnessUsed,
            tightnessTable: tightnessUsed ? SILENCE_TIGHTNESS[tightnessUsed] : null,
            note:
              'Spans are timeline seconds. silence_ripple_delete removes them from ' +
              'ALL tracks (video + audio) and closes the gaps — best for talking-head / A-roll. ' +
              'silence_preview (Phase C) feeds the same spans through preview first instead of deleting directly.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'silence_ripple_delete',
      description:
        'One-click Silence Cutter: detect dead air on the active sequence and ' +
        'ripple-delete it via ExtendScript (razor at span boundaries, remove the ' +
        'silence clips, shift everything after left to close the gap). The range ' +
        'is removed from ALL tracks to keep sync — designed for talking-head / ' +
        'A-roll edits, not multi-cam music timelines. Set dryRun to preview spans ' +
        'without changing the timeline.',
      inputSchema: z.object({
        ...silenceParams,
        dryRun: z
          .boolean()
          .default(false)
          .describe('When true, only report the spans — do not modify the timeline.'),
      }),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          let params = { noiseDb: args.noiseDb ?? -30, minDur: args.minDur ?? 0.5 };
          if (args.tightness) {
            const table = silenceTightnessParams(args.tightness);
            params = { noiseDb: table.noiseDb, minDur: table.minSilenceSec };
          }
          const { spans } = await detectSilenceSpans(relayClient, referenceMod, params);
          // Phase C tightness path: classify spans (breaths kept, pauses
          // retained at the edges) and delete only the resulting cuts.
          let deleteSpans = spans;
          let cutPlanInfo = null;
          if (args.tightness) {
            const built = silenceSpansToCutPlan(spans, {
              tightness: args.tightness,
              keepPauseSec: args.keepPauseSec ?? 0.15,
              trimEdges: args.trimEdges ?? true,
            });
            deleteSpans = built.plan.segments.map((s) => ({
              start: s.startMs / 1000,
              end: s.endMs / 1000,
            }));
            cutPlanInfo = {
              tightness: built.tightness,
              cutCount: built.cutCount,
              skipped: built.skipped,
            };
          }
          if (deleteSpans.length === 0) {
            return textEnvelope({
              ok: true,
              spansRemoved: 0,
              tightness: args.tightness || null,
              cutPlan: cutPlanInfo,
              note: 'No silence spans found — timeline unchanged.',
            });
          }
          if (args.dryRun) {
            return textEnvelope({
              ok: true,
              dryRun: true,
              spans: deleteSpans,
              tightness: args.tightness || null,
              cutPlan: cutPlanInfo,
              note: `dryRun: ${deleteSpans.length} span(s) would be removed. Re-run with dryRun=false to apply.`,
            });
          }
          const result = await execJson(
            relayClient,
            `__dropai.silenceRippleDelete(${JSON.stringify(
              deleteSpans.map((s) => ({ start: s.start, end: s.end }))
            )})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.error);
          }
          return textEnvelope({
            ok: result?.ok ?? true,
            spansProcessed: result?.spansProcessed ?? deleteSpans.length,
            clipsRazored: result?.clipsRazored ?? 0,
            clipsRemoved: result?.clipsRemoved ?? 0,
            clipsShifted: result?.clipsShifted ?? 0,
            tightness: args.tightness || null,
            cutPlan: cutPlanInfo,
            note: result?.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'reframe_apply',
      description:
        'Phase C Auto Reframe (two modes). mode "effect" (default, legacy): ' +
        'apply the Auto Reframe effect to video clips of the active sequence ' +
        '(horizontal -> vertical reframing within the current frame) via the ' +
        'feature-detected QE DOM. mode "sequence" (Phase C, roadmap §6.11): ' +
        'call Premiere\'s NATIVE sequence reframe, which creates a new ' +
        'sequence at the requested aspect, then resize-report, rescale clip ' +
        'motion/position by the size ratio (keyframe-aware), and report the ' +
        'sequence\'s analysis state. HONEST LIMIT (effect mode): the SEQUENCE ' +
        'frame size cannot be changed via ExtendScript (Sequence.getSettings() ' +
        'is read-only); for a true 1080x1920 sequence use mode "sequence" or ' +
        'Premiere\'s Sequence > Auto Reframe Sequence manually. Reframe runs ' +
        'LAST in any chain: it creates a new sequence, so later steps would ' +
        'otherwise strand their work on the old one.',
      inputSchema: z.object({
        clipNames: z
          .array(z.string())
          .optional()
          .describe('Timeline clip names to reframe (effect mode). Omit to reframe ALL video clips.'),
        mode: z
          .enum(['effect', 'sequence'])
          .default('effect')
          .describe('effect = per-clip Auto Reframe effect; sequence = native sequence reframe (new sequence).'),
        numerator: z
          .number()
          .positive()
          .default(9)
          .describe('Sequence mode: aspect numerator (default 9 for 9:16 vertical).'),
        denominator: z
          .number()
          .positive()
          .default(16)
          .describe('Sequence mode: aspect denominator (default 16 for 9:16 vertical).'),
        motionPreset: z
          .string()
          .default('default')
          .describe('Sequence mode: motion preset name passed to the native call.'),
        newName: z
          .string()
          .optional()
          .describe('Sequence mode: name for the new sequence. Omit for "<sequence> reframed".'),
        targetWidth: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Sequence mode: requested frame width of the new sequence. Omit to derive it from the aspect at the source height.'),
        targetHeight: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Sequence mode: requested frame height of the new sequence. Omit to keep the source height.'),
      }),
      handler: async (args) => {
        try {
          if (args.mode === 'sequence') {
            const opts = {
              numerator: args.numerator ?? 9,
              denominator: args.denominator ?? 16,
              motionPreset: args.motionPreset ?? 'default',
              newName: args.newName || null,
              targetWidth: args.targetWidth ?? null,
              targetHeight: args.targetHeight ?? null,
            };
            const result = await execJson(
              relayClient,
              `__dropai.autoReframeSequenceNative(${JSON.stringify(opts)})`
            );
            if (result && typeof result === 'object' && result.error) {
              return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
            }
            return textEnvelope({
              mode: 'sequence',
              method: result.method,
              originalSequenceName: result.originalSequenceName,
              newSequenceName: result.newSequenceName,
              aspect: result.aspect,
              motionPreset: result.motionPreset,
              requestedFrameSize: result.requestedFrameSize,
              actualFrameSize: result.actualFrameSize,
              frameSizeChanged: result.frameSizeChanged,
              rescaledClips: result.rescaledClips,
              analysisState: result.analysisState,
              analysisFlag: result.analysisFlag,
              note: result.note,
            });
          }
          const target = Array.isArray(args.clipNames) && args.clipNames.length > 0
            ? args.clipNames
            : 'all';
          const result = await execJson(
            relayClient,
            `__dropai.applyAutoReframe(${JSON.stringify(target)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.error);
          }
          const applied = (result.results || []).filter((r) => r.applied).length;
          const skipped = (result.results || []).filter((r) => r.skipped).length;
          const failed = (result.results || []).filter((r) => r.error);
          return textEnvelope({
            clipsApplied: applied,
            clipsSkipped: skipped,
            failures: failed,
            sequenceFrameSize: result.sequenceFrameSize ?? null,
            sequenceSettingsWritable: result.sequenceSettingsWritable ?? false,
            honestNote: result.honestNote,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'lut_apply',
      description:
        'One-click style transfer: install a .cube LUT into Premiere\'s Creative ' +
        'LUTs folder and apply it as the Lumetri Color "Look" on timeline clips. ' +
        'Provide exactly one of cubePath or referenceSlug (a reference_slug is ' +
        'materialized via reference_materialize_lut first). Ensures Lumetri Color ' +
        'exists on each clip (feature-detected QE DOM; reports honestly when ' +
        'unavailable). If the Look is missing from the dropdown, restart Premiere ' +
        'so it rescans the LUTs folder.',
      inputSchema: z
        .object({
          cubePath: z.string().min(1).optional().describe('Absolute path to a .cube file.'),
          referenceSlug: z
            .string()
            .min(1)
            .optional()
            .describe('Reference slug from reference_list — its look LUT is materialized and applied.'),
          clipNames: z
            .array(z.string())
            .optional()
            .describe('Timeline clip names to grade. Omit to grade ALL video clips.'),
        })
        .refine(
          (d) =>
            (d.cubePath ? 1 : 0) + (d.referenceSlug ? 1 : 0) === 1,
          { message: 'Provide exactly one of cubePath or referenceSlug.' }
        ),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          const dataDir = getDataDir(deps);
          let cubePath = args.cubePath;
          if (args.referenceSlug) {
            cubePath = referenceMod.materializeLut(dataDir, args.referenceSlug);
            // Best-effort asset registration (mirrors reference_materialize_lut).
            try {
              const store = await getStore(deps);
              await store.add({
                path: cubePath,
                type: 'lut',
                tags: ['reference', `reference:${args.referenceSlug}`, 'lut', 'look'],
                description: `Synthesized look LUT from reference "${args.referenceSlug}"`,
              });
            } catch { /* best-effort */ }
          }
          const { lookName, destPath } = installLutFile(cubePath);
          const target =
            Array.isArray(args.clipNames) && args.clipNames.length > 0 ? args.clipNames : 'all';
          const result = await execJson(
            relayClient,
            `__dropai.applyLutToClips(${JSON.stringify(target)}, ${JSON.stringify(lookName)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.error);
          }
          const applied = (result.results || []).filter((r) => r.lookApplied);
          const failed = (result.results || []).filter((r) => r.error);
          return textEnvelope({
            lutInstalled: destPath,
            lookName: result.lookName ?? lookName,
            clipsApplied: applied.map((r) => r.clip),
            failures: failed,
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'transcribe_sequence',
      description:
        'Transcribe the active sequence\'s audio with the bundled Whisper model ' +
        '(local, no network): each audio clip\'s source file is transcribed and ' +
        'the words are mapped to timeline seconds. Returns timeline-mapped words ' +
        'with start/end times — the foundation for captions_create.',
      inputSchema: z.object({}),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          const { words, clipCount, fileCount } = await transcribeTimeline(relayClient, referenceMod);
          const truncated = words.length > WORDS_RETURN_CAP;
          return textEnvelope({
            text: words.map((w) => w.text).join(' '),
            wordCount: words.length,
            words: truncated ? words.slice(0, WORDS_RETURN_CAP) : words,
            truncated: truncated || undefined,
            clipsTranscribed: clipCount,
            filesTranscribed: fileCount,
            note: truncated
              ? `Truncated to ${WORDS_RETURN_CAP} words; re-run per clip for the full transcript.`
              : undefined,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'captions_create',
      description:
        'One-click Captions: transcribe the active sequence (Whisper, local), ' +
        'render styled kinetic captions as a transparent WebM via HyperFrames ' +
        '(+ an editable SRT sidecar), import the overlay into the project and ' +
        'place it on a video track at the timeline start. Returns the overlay ' +
        'path, the SRT path, and placement info.',
      inputSchema: z.object({
        style: z
          .object({
            fontFamily: z.string().optional(),
            fontSize: z.number().optional(),
            color: z.string().optional(),
            highlightColor: z.string().optional(),
            position: z.string().optional(),
            wordsPerLine: z.number().optional(),
          })
          .optional()
          .describe('Caption style spec (from reference vision labels). Omit for clean defaults.'),
        trackIndex: z
          .number()
          .int()
          .min(0)
          .default(1)
          .describe('0-based video track for the overlay (default 1, i.e. V2).'),
        width: z.number().int().positive().default(1920).describe('Overlay width px.'),
        height: z.number().int().positive().default(1080).describe('Overlay height px.'),
        fps: z.number().positive().default(30).describe('Overlay fps.'),
      }),
      handler: async (args) => {
        try {
          const referenceMod = await getReferenceMod(deps);
          const hyperframes = await getHyperframes(deps);
          const dataDir = getDataDir(deps);
          const { words } = await transcribeTimeline(relayClient, referenceMod);
          if (words.length === 0) {
            return errorEnvelope('transcription produced no words — nothing to render');
          }
          const path = await import('node:path');
          const { mkdirSync, writeFileSync } = await import('node:fs');
          const outDir = path.default.join(dataDir, 'hyperframes');
          mkdirSync(outDir, { recursive: true });
          const outPath = path.default.join(outDir, `captions-${Date.now()}.webm`);
          await hyperframes.renderCaptions(words, args.style || {}, outPath, {
            width: args.width ?? 1920,
            height: args.height ?? 1080,
            fps: args.fps ?? 30,
          });
          const srtPath = outPath.replace(/\.webm$/i, '.srt');
          writeFileSync(srtPath, wordsToSrt(words), 'utf8');
          try {
            const store = await getStore(deps);
            await store.add({
              path: outPath,
              type: 'video',
              tags: ['hyperframes', 'captions', 'overlay'],
              description: `Kinetic caption overlay (${words.length} words, transparent WebM)`,
            });
            await store.add({
              path: srtPath,
              type: 'captions',
              tags: ['hyperframes', 'captions', 'srt', 'editable'],
              description: 'Editable SRT captions — import into Premiere for native captions',
            });
          } catch { /* asset registration is best-effort */ }
          // Place the overlay at the timeline start (tick 0) on the target track.
          const placed = await execJson(
            relayClient,
            `__dropai.importAndInsertOnTrack(${JSON.stringify(outPath)}, ${
              args.trackIndex ?? 1
            }, "0")`
          );
          if (placed && typeof placed === 'object' && placed.error) {
            return textEnvelope({
              webmPath: outPath,
              srtPath,
              wordCount: words.length,
              placed: false,
              placementError: placed.error,
              note: 'Caption files rendered, but automatic placement failed — import the WebM manually and put it on a track above the footage.',
            });
          }
          return textEnvelope({
            webmPath: outPath,
            srtPath,
            wordCount: words.length,
            placed: true,
            track: args.trackIndex ?? 1,
            usage:
              'WebM overlay placed at the timeline start on V' +
              ((args.trackIndex ?? 1) + 1) +
              ' (pixel-perfect style, not editable). For editable native captions, import the SRT instead.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'captions_mogrt_create',
      description:
        'MOGRT Captions: render a transcript as native, editable Motion ' +
        'Graphics caption clips on the timeline — one clip per page, placed ' +
        'via Premiere\'s native importMGT (export-safe, unlike file-inserted ' +
        'MOGRTs). Re-rendering the same transcriptId updates the SAME clips ' +
        'in place (clip count unchanged, no duplicates). Local only: words ' +
        'come from the local transcript store or a fresh local Whisper ' +
        'transcription — nothing is sent to any cloud. Distinct from ' +
        'captions_create, which renders a transparent WebM overlay.',
      inputSchema: z.object({
        transcriptId: z
          .string()
          .optional()
          .describe(
            'Id of a transcript in the local store (from a previous run). ' +
              'Omit to transcribe the active sequence now; pass words to store a new transcript under this id.'
          ),
        words: z
          .array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
          .optional()
          .describe(
            'Timeline words directly ({ text, start, end } in seconds). ' +
              'When given with transcriptId, the store is updated under that id.'
          ),
        templatePath: z
          .string()
          .min(1)
          .describe('Absolute path to the caption .mogrt template file.'),
        textField: z
          .string()
          .default('Text')
          .describe(
            'Essential Graphics text param holding the caption text (Kinetic 01 uses "Text"; ' +
              'Dynamic Text Animation 01 uses "Text Source Text").'
          ),
        wordsPerPage: z
          .number()
          .int()
          .positive()
          .default(8)
          .describe('Max words per caption page (default 8).'),
        minPageSec: z
          .number()
          .positive()
          .default(1.0)
          .describe(
            'Soft minimum page duration in seconds (default 1.0): a trailing ' +
              'shorter page merges into its neighbour, since sub-second MOGRT ' +
              'clips break project saves. Pages that still fall short are flagged short.'
          ),
        formatVersion: z
          .string()
          .default('1')
          .describe("Drop AI's own caption wire version, written into the template as dropaiCaptionFmt."),
        forceFresh: z
          .boolean()
          .default(false)
          .describe(
            'Ignore the placement record and place fresh clips (the old clips ' +
              'stay on the timeline — prefer a plain re-render, which updates in place).'
          ),
        fps: z
          .number()
          .positive()
          .optional()
          .describe('Sequence fps for frame-snapping caption out-points. Omit to skip snapping.'),
      }),
      handler: async (args) => {
        try {
          if (!/\.mogrt$/i.test(args.templatePath || '')) {
            return errorEnvelope('templatePath must be a .mogrt file');
          }
          const path = await import('node:path');
          const dataDir = getDataDir(deps);
          const store =
            deps.transcriptStore ||
            createTranscriptStore({ dir: path.default.join(dataDir, 'transcripts') });
          let transcriptId = args.transcriptId || null;
          let words = null;
          if (Array.isArray(args.words) && args.words.length > 0) {
            words = args.words;
            if (!transcriptId) {
              transcriptId = `tx-${Date.now()}`;
            }
            store.save(transcriptId, words);
          } else if (transcriptId) {
            const found = store.get(transcriptId);
            if (!found) {
              return errorEnvelope(
                `unknown transcriptId "${transcriptId}" — transcribe again (omit transcriptId) or pass words directly`
              );
            }
            words = found.words;
          } else {
            const referenceMod = await getReferenceMod(deps);
            const fresh = await transcribeTimeline(relayClient, referenceMod);
            words = fresh.words;
            transcriptId = `tx-${Date.now()}`;
            store.save(transcriptId, words);
          }
          if (!words || words.length === 0) {
            return errorEnvelope('transcription produced no words — nothing to caption');
          }
          const pages = chunkWordsToPages(words, {
            wordsPerPage: args.wordsPerPage ?? 8,
            minPageSec: args.minPageSec ?? 1.0,
          });
          if (pages.length === 0) {
            return errorEnvelope('transcription produced no words — nothing to caption');
          }
          const textField = args.textField ?? 'Text';
          const formatVersion = args.formatVersion ?? '1';
          const fps = args.fps ?? null;

          // Timeline video-clip counts before/after, for the
          // update-in-place proof (pure re-renders must not change it).
          const countVideoClips = async () => {
            try {
              const tl = await execJson(relayClient, '__dropai.listTimelineClips()');
              if (tl && typeof tl === 'object' && !tl.error && Array.isArray(tl.tracks)) {
                return tl.tracks
                  .filter((t) => t.type === 'video')
                  .reduce((n, t) => n + (Array.isArray(t.clips) ? t.clips.length : 0), 0);
              }
            } catch {
              // Degraded: counts unverified, reported as null.
            }
            return null;
          };
          const beforeClips = await countVideoClips();

          if (args.forceFresh) {
            store.clearPagesFor(transcriptId);
          }
          let sharedTrack = null;
          const placed = [];
          const updated = [];
          const failed = [];
          const identitySeen = new Set();
          for (const page of pages) {
            const pageKey = pageKeyFor(transcriptId, page.index, page.start);
            const textParams = { [textField]: page.text };
            try {
              const prior = args.forceFresh ? null : store.getPage(pageKey);
              let result = null;
              let mode = null;
              if (prior) {
                result = await execJson(
                  relayClient,
                  `__dropai.updateMogrtTextParams(${prior.track}, ${JSON.stringify(String(prior.startTicks))}, ${JSON.stringify(textParams)}, ${JSON.stringify(pageKey)}, ${JSON.stringify(formatVersion)}, ${page.end}, ${fps === null ? 'null' : fps})`
                );
                if (result && typeof result === 'object' && !result.error) {
                  mode = 'updated';
                } else if (
                  result &&
                  (result.code === 'clip-not-found' || result.code === 'track-not-found')
                ) {
                  // Stale record (clip moved/deleted, track gone) — fall
                  // through to a fresh place instead of failing the render.
                  result = null;
                } else if (result && result.error) {
                  failed.push({ page: page.index, text: page.text, error: result.error });
                  continue;
                }
              }
              if (!result) {
                result = await execJson(
                  relayClient,
                  `__dropai.placeCaptionMogrt(${JSON.stringify(args.templatePath)}, ${page.start}, ${page.end}, ${JSON.stringify(pageKey)}, ${JSON.stringify(textParams)}, ${JSON.stringify(formatVersion)}, ${fps === null ? 'null' : fps}, ${sharedTrack === null ? 'null' : sharedTrack})`
                );
                if (result && typeof result === 'object' && !result.error) {
                  mode = 'placed';
                  if (sharedTrack === null && typeof result.track === 'number') {
                    sharedTrack = result.track;
                  }
                } else {
                  failed.push({
                    page: page.index,
                    text: page.text,
                    error: (result && result.error) || 'no result from Premiere',
                  });
                  continue;
                }
              }
              if (result.identitySupport) {
                identitySeen.add(result.identitySupport);
              }
              const rec = {
                page: page.index,
                text: page.text,
                start: page.start,
                end: page.end,
                short: page.short,
                merged: page.merged,
                mode,
                track: result.track,
                clipName: result.clipName,
                identitySupport: result.identitySupport || null,
                paramsSupport: result.paramsSupport || null,
                outPointSnapped: result.outPointSnapped || false,
              };
              if (mode === 'placed') {
                placed.push(rec);
                store.setPage(pageKey, {
                  track: result.track,
                  startTicks: result.startTicks,
                  clipName: result.clipName,
                });
              } else {
                updated.push(rec);
              }
            } catch (err) {
              failed.push({ page: page.index, text: page.text, error: err.message });
            }
          }
          const afterClips = await countVideoClips();
          const clipCountUnchanged =
            beforeClips === null || afterClips === null ? null : beforeClips === afterClips;
          const identitySupport =
            identitySeen.size === 0
              ? null
              : identitySeen.size === 1
                ? [...identitySeen][0]
                : 'mixed';
          return textEnvelope({
            transcriptId,
            templatePath: args.templatePath,
            pages: [...placed, ...updated].sort((a, b) => a.page - b.page),
            placed: placed.length,
            updated: updated.length,
            failed,
            beforeClips,
            afterClips,
            clipCountUnchanged,
            identitySupport,
            note:
              identitySupport === 'placement-only'
                ? 'Template does not define dropaiCaptionId/dropaiCaptionFmt text params — caption identity lives only in the MCP placement record for this run. A future Drop AI caption template revision should define those two text params for true in-template identity; re-renders still update in place via the record.'
                : updated.length > 0 && placed.length === 0
                  ? 'Pure re-render: all pages updated in place, no clips re-imported.'
                  : 'Captions placed as native MOGRT clips via importMGT (export-safe).',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'transitions_apply',
      description:
        'Apply transitions, QE-first (Phase C, roadmap §6.14). OVERLAY-style ' +
        'transitions (whip-pan, glitch, flash, light-leak, zoom-punch) resolve ' +
        'a matching transition asset from the library and place it at every V1 ' +
        'cut (or at the playhead). NATIVE NLE transitions use the QE DOM, not ' +
        'the public API (which has no insert-transition method): dip-to-black, ' +
        'dip-to-white and cross-dissolve go through the QE TRACK-form video ' +
        'transition (ticks-string duration, non-empty-name validation), and ' +
        'audio-crossfade goes through the QE CLIP-form audio crossfade ' +
        '(seconds.frames duration, DOM-counter counting). An unknown ' +
        'transition name errors (the QE lookup returns an object even for ' +
        'unknown names, so a silent no-op is refused). A cut without handles ' +
        'errors or is reported unconfirmed via the DOM counter, never ' +
        'silently shortened. CUA drag is fallback ONLY where QE cannot reach ' +
        '— no such fallback is automated yet (pending, not faked).',
      inputSchema: z.object({
        style: z
          .enum([
            'whip-pan',
            'glitch',
            'flash',
            'light-leak',
            'zoom-punch',
            'dip-to-black',
            'dip-to-white',
            'cross-dissolve',
            'audio-crossfade',
          ])
          .describe('Transition style.'),
        at: z
          .enum(['each-cut', 'playhead'])
          .default('each-cut')
          .describe('Where to place overlay transitions (overlay styles only).'),
        trackIndex: z
          .number()
          .int()
          .min(0)
          .default(1)
          .describe('0-based video track for overlay transitions (default 1, i.e. V2); also the track for track-form NLE video transitions when clipIndex is given.'),
        clipIndex: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Track-form NLE video transitions: 0-based clip index on trackIndex whose following cut gets the transition.'),
        durationTicks: z
          .string()
          .default('101606400000')
          .describe('Track-form NLE video transition duration as a decimal ticks string (default 101606400000 = 12 frames at 30fps).'),
        audioTrackIndex: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Clip-form audio crossfades: 0-based audio track index.'),
        audioClipIndex: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Clip-form audio crossfades: 0-based clip index; the crossfade joins it to the next clip.'),
        crossfadeName: z
          .string()
          .default('Constant Power')
          .describe('Clip-form audio crossfade transition name (default Constant Power).'),
        durationSSFF: z
          .string()
          .default('0.04')
          .describe('Clip-form audio crossfade duration in seconds.frames form (default 0.04 = 4 frames).'),
      }),
      handler: async (args) => {
        const NLE_VIDEO = {
          'dip-to-black': 'Dip to Black',
          'dip-to-white': 'Dip to White',
          'cross-dissolve': 'Cross Dissolve',
        };
        if (NLE_VIDEO[args.style]) {
          try {
            const result = await execJson(
              relayClient,
              `__dropai.addVideoTransition(${args.trackIndex ?? 1}, ${args.clipIndex ?? 0}, ${JSON.stringify(NLE_VIDEO[args.style])}, ${JSON.stringify(args.durationTicks ?? '101606400000')})`
            );
            if (result && typeof result === 'object' && result.error) {
              return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
            }
            return textEnvelope({
              style: args.style,
              transition: result.transition,
              mode: 'nle-video-track-form',
              track: result.track,
              clip: result.clip,
              durationTicks: result.durationTicks,
              transitionsBefore: result.transitionsBefore,
              transitionsAfter: result.transitionsAfter,
              verified: result.verified,
              note: result.verified
                ? 'Track-form video transition applied at the cut and counted in the DOM counter.'
                : 'The QE call did not throw but the DOM counter could not confirm it on this build — confirm in Effect Controls.',
            });
          } catch (err) {
            return errorEnvelope(err.message);
          }
        }
        if (args.style === 'audio-crossfade') {
          try {
            const result = await execJson(
              relayClient,
              `__dropai.addAudioCrossfade(${args.audioTrackIndex ?? 0}, ${args.audioClipIndex ?? 0}, ${JSON.stringify(args.crossfadeName ?? 'Constant Power')}, ${JSON.stringify(args.durationSSFF ?? '0.04')})`
            );
            if (result && typeof result === 'object' && result.error) {
              return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
            }
            return textEnvelope({
              style: args.style,
              transition: result.transition,
              mode: 'audio-clip-form',
              track: result.track,
              clip: result.clip,
              duration: result.duration,
              transitionsBefore: result.transitionsBefore,
              transitionsAfter: result.transitionsAfter,
              verified: result.verified,
              note: result.verified
                ? 'Clip-form audio crossfade applied at the join and counted in the DOM counter.'
                : 'The QE call did not throw but the DOM counter could not confirm it on this build — confirm in Effect Controls.',
            });
          } catch (err) {
            return errorEnvelope(err.message);
          }
        }
        try {
          const store = await getStore(deps);
          let asset = store.resolve(args.style);
          if (!asset) {
            const hits = store
              .search(`${args.style} transition`, { topK: 5 })
              .filter((a) => a.type === 'video' || (a.tags || []).some((t) => /transition/i.test(t)));
            asset = hits[0] || null;
          }
          if (!asset || !asset.path) {
            return errorEnvelope(
              `no transition overlay asset matching '${args.style}' in the library — ` +
                'add a whip/glitch/flash overlay video via the launcher Library tab first'
            );
          }
          // Edit points: end of each V1 clip except the last.
          let positions = [];
          if (args.at === 'playhead') {
            const ph = await execJson(relayClient, '__dropai.getPlayheadTicks()');
            if (ph && typeof ph === 'object' && ph.error) throw new Error(ph.error);
            positions = [String(ph.ticks)];
          } else {
            const tl = await execJson(relayClient, '__dropai.listTimelineClips()');
            if (tl && typeof tl === 'object' && tl.error) throw new Error(tl.error);
            const v1 = (tl.tracks || []).find((t) => t.type === 'video' && t.index === 0);
            const clips = v1?.clips || [];
            positions = clips.slice(0, -1).map((c) => String(c.endTicks));
          }
          if (positions.length === 0) {
            return errorEnvelope('no edit points found on V1 — nothing to transition');
          }
          const placed = [];
          const failed = [];
          for (const ticks of positions) {
            try {
              const res = await execJson(
                relayClient,
                `__dropai.importAndInsertOnTrack(${JSON.stringify(asset.path)}, ${
                  args.trackIndex ?? 1
                }, ${JSON.stringify(ticks)})`
              );
              if (res && typeof res === 'object' && res.error) failed.push({ at: ticks, error: res.error });
              else placed.push(ticks);
            } catch (err) {
              failed.push({ at: ticks, error: err.message });
            }
          }
          return textEnvelope({
            style: args.style,
            asset: asset.name || asset.path,
            placed: placed.length,
            failed,
            note:
              `Placed '${args.style}' overlay at ${placed.length} edit point(s) on V` +
              ((args.trackIndex ?? 1) + 1) +
              '.',
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    // Phase B step 5 — preview-before-apply core (roadmap §6.1 steps 4–5).
    // Cut-plan format is Drop AI's own (see premiere-lib.jsx):
    // { scope: 'full' | 'in-out', inPointSec, segments: [{ id, startMs,
    // endMs, action: 'cut' | 'keep' }], protectedRanges: [{ startMs, endMs }] }.
    // Segment times are scope times: timeline times for 'full', in-point-
    // relative for 'in-out' (the JSX core adds the in-point offset).
    // Protected ranges are explicit input in v1 — no keep-marker reader
    // exists in this repo yet, so none is claimed (see the JSX header).
    // Preview disables NOTHING by deletion: it razor-splits at cut
    // boundaries and marks the cut spans in the run record (plus a
    // native disabled flag where the clip object exposes one); the JSX
    // result reports which mechanism was used. Zero disabled spans is
    // a JSX error, surfaced here, never a silent success.
    {
      name: 'roughcut_preview',
      description:
        'Preview a rough cut WITHOUT deleting anything: razor-split the ' +
        'active sequence at every cut-plan boundary and mark the cut spans ' +
        'as preview-disabled (run record; a native disabled flag is set ' +
        'where the clip object exposes one — the result reports the ' +
        'mechanism honestly). Durations and positions do not change. ' +
        'Protected ranges are never disabled. Returns the disabled-span ' +
        'list and a runId for roughcut_toggle / roughcut_apply / ' +
        'roughcut_discard. Errors (zero-change, overlapping cuts) change nothing.',
      inputSchema: z.object({
        plan: z
          .object({
            scope: z.enum(['full', 'in-out']).default('full'),
            inPointSec: z.number().min(0).optional(),
            segments: z.array(
              z.object({
                id: z.string().min(1),
                startMs: z.number().min(0),
                endMs: z.number(),
                action: z.enum(['cut', 'keep']),
              })
            ),
            protectedRanges: z
              .array(z.object({ startMs: z.number().min(0), endMs: z.number() }))
              .optional(),
          })
          .describe('Drop AI cut plan (own format): segments with id/startMs/endMs/action; protectedRanges are explicit v1 input.'),
      }),
      handler: async (args) => {
        try {
          const result = await execJson(
            relayClient,
            `__dropai.previewCutPlan(${JSON.stringify(args.plan)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            scope: result.scope,
            inPointSec: result.inPointSec ?? null,
            disabledSpans: result.disabledSpans ?? [],
            protectedSkipped: result.protectedSkipped ?? [],
            lockedTracksSkipped: result.lockedTracksSkipped ?? [],
            heldDiscard: result.heldDiscard ?? null,
            clipsRazored: result.clipsRazored ?? 0,
            disableMechanism: result.disableMechanism,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            clipsBefore: result.clipsBefore,
            clipsAfter: result.clipsAfter,
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'roughcut_toggle',
      description:
        'Re-enable one preview-disabled span of a roughcut_preview run ' +
        '(the span is kept when the run is later applied). Only a span ' +
        'currently disabled can be toggled; toggling anything else is a ' +
        'typed error and changes nothing.',
      inputSchema: z.object({
        runId: z.string().min(1).describe('Run id from roughcut_preview.'),
        segmentId: z.string().min(1).describe('Cut segment id to re-enable.'),
      }),
      handler: async (args) => {
        try {
          const result = await execJson(
            relayClient,
            `__dropai.toggleSpan(${JSON.stringify(args.runId)}, ${JSON.stringify(args.segmentId)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            runId: result.runId,
            segmentId: result.segmentId,
            state: result.state,
            disabledRemaining: result.disabledRemaining,
            span: result.span,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'roughcut_apply',
      description:
        'Apply a roughcut_preview run: delete ONLY the spans still ' +
        'disabled, ripple the timeline closed, and relink A/V pairs. ' +
        'Spans toggled back with roughcut_toggle are kept. Returns the ' +
        'removed-duration arithmetic (removedSec must equal the sum of ' +
        'the applied cut spans), gap/overlap audit, and relink results. ' +
        'Optional audio crossfades at the new joins use the existing QE ' +
        'clip-form helper only and never fail the apply. Applying a run ' +
        'with no span still disabled errors as zero-change.',
      inputSchema: z.object({
        runId: z.string().min(1).describe('Run id from roughcut_preview.'),
        crossfades: z
          .boolean()
          .default(false)
          .describe('Add an audio crossfade at each join created by this apply (optional finishing).'),
        crossfadeName: z
          .string()
          .default('Constant Power')
          .describe('QE audio transition name for the crossfades (default Constant Power).'),
        crossfadeDuration: z
          .string()
          .default('0.04')
          .describe('Crossfade duration in seconds.frames form, e.g. 0.04 = 4 frames.'),
      }),
      handler: async (args) => {
        try {
          const opts = {
            crossfades: args.crossfades ?? false,
            crossfadeName: args.crossfadeName ?? 'Constant Power',
            crossfadeDuration: args.crossfadeDuration ?? '0.04',
          };
          const result = await execJson(
            relayClient,
            `__dropai.applyPreview(${JSON.stringify(args.runId)}, ${JSON.stringify(opts)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            spansApplied: result.spansApplied ?? [],
            spansKept: result.spansKept ?? [],
            removedSec: result.removedSec,
            removedMs: result.removedMs,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            durationCheck: result.durationCheck,
            gaps: result.gaps ?? [],
            overlaps: result.overlaps ?? [],
            relinkedPairs: result.relinkedPairs ?? [],
            avPairsRemoved: result.avPairsRemoved ?? 0,
            clipsRemoved: result.clipsRemoved ?? 0,
            clipsShifted: result.clipsShifted ?? 0,
            disabledSpansRemaining: result.disabledSpansRemaining ?? 0,
            crossfades: result.crossfades ?? [],
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },

    {
      name: 'roughcut_discard',
      description:
        'Discard a roughcut_preview run without deleting anything: every ' +
        'preview-disabled span is re-enabled. Razor splits made by the ' +
        'preview remain as ordinary edit points (there is no unsplit ' +
        'primitive); durations and positions are unchanged.',
      inputSchema: z.object({
        runId: z.string().min(1).describe('Run id from roughcut_preview.'),
      }),
      handler: async (args) => {
        try {
          const result = await execJson(
            relayClient,
            `__dropai.discardPreview(${JSON.stringify(args.runId)})`
          );
          if (result && typeof result === 'object' && result.error) {
            return errorEnvelope(result.code ? `${result.error} [${result.code}]` : result.error);
          }
          return textEnvelope({
            ok: true,
            runId: result.runId,
            state: result.state,
            restoredSpans: result.restoredSpans ?? [],
            clipsRemoved: result.clipsRemoved ?? 0,
            durationBeforeSec: result.durationBeforeSec,
            durationAfterSec: result.durationAfterSec,
            timelineUnchanged: result.timelineUnchanged,
            note: result.note,
          });
        } catch (err) {
          return errorEnvelope(err.message);
        }
      },
    },
  ];
}

/**
 * Register the 12 one-click edit tools on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {object} relayClient Host-scoped relay client.
 * @param {{ referenceMod?: object, hyperframes?: object, assetStore?: object, dataDir?: string, transcriptStore?: object }} [deps]
 */
export function registerEditTools(server, relayClient, deps = {}) {
  for (const tool of createEditTools(relayClient, deps)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      tool.handler
    );
  }
}
