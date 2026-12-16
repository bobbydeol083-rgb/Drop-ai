// Drop AI — MCP tools for reference video deconstruction ("reverse
// engineering"): shot/transition analysis, look LUT synthesis, audio
// extraction, and auto-tagged asset registration.
// Copyright by Dork Industry.
//
// The @drop-ai/reference module is loaded LAZILY — never at import/boot.
// `deps` overrides support tests: { referenceMod, assetStore, dataDir }.
import { z } from 'zod';
import { normalizePath, getDropAiDataDir } from '@drop-ai/common';
import { createAssetStore } from '@drop-ai/assets';
import { textEnvelope, errorEnvelope } from './envelopes.js';

let defaultAssetStorePromise = null;
function getAssetStore(deps) {
  if (deps && deps.assetStore) return Promise.resolve(deps.assetStore);
  if (!defaultAssetStorePromise) {
    defaultAssetStorePromise = (async () => {
      const store = createAssetStore();
      await store.ready();
      return store;
    })();
  }
  return defaultAssetStorePromise;
}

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

function getDataDir(deps) {
  if (deps && deps.dataDir) return deps.dataDir;
  return getDropAiDataDir();
}

// wordsToSrt lives in @drop-ai/common (shared with the launcher panel bridge
// and the Premiere edit tools); imported for local use and re-exported so
// existing imports keep working.
import { wordsToSrt } from '@drop-ai/common';
export { wordsToSrt };

const dnaSummary = (dna) => ({
  name: dna.name,
  slug: dna.slug,
  duration: dna.duration,
  fps: dna.fps,
  shots: dna.shots.length,
  pacing: dna.pacing,
  transitions: dna.transitions.map((t) => ({
    at: t.at,
    type: t.type,
    durationFrames: t.durationFrames,
    premiereEquivalent: t.premiereEquivalent,
  })),
  look: { stats: dna.look.stats, cubeFile: dna.look.cubeFile },
  audio: dna.audio
    ? { file: dna.audio.file, segments: dna.audio.segments.length }
    : null,
  assets: dna.assets,
});

/**
 * Register the 3 reference tools on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./relay-client.js').RelayClient} relayClient (unused; kept for signature symmetry)
 * @param {{ referenceMod?: object, assetStore?: object, dataDir?: string }} [deps]
 */
export function registerReferenceTools(server, relayClient, deps = {}) {
  server.registerTool(
    'reference_analyze',
    {
      description:
        'Reverse-engineer a reference video into reusable, tagged assets: ' +
        'detects shots + pacing, classifies transitions (cut/dip-to-black/dip-to-white/dissolve) ' +
        'with the closest Premiere equivalent, synthesizes a .cube LUT capturing the global look ' +
        '(perceptual match — not exact slider values), and extracts the audio mix. ' +
        'Every piece is auto-registered in the asset library with reference:<name> tags. ' +
        'Returns the edit DNA the agent uses to apply the look, pacing and transitions ' +
        'to the user\'s own footage.',
      inputSchema: {
        videoPath: z.string().min(1).describe('Absolute path to the reference video file.'),
        name: z.string().min(1).optional().describe('Display name for this reference (defaults to the file name).'),
      },
      annotations: { destructiveHint: false, readOnlyHint: false },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        const assetStore = await getAssetStore(deps);
        const dataDir = getDataDir(deps);
        const videoPath = normalizePath(args.videoPath);
        const { dna, assets } = await mod.deconstructReference(videoPath, {
          name: args.name,
          dataDir,
          assetStore,
        });
        return textEnvelope({
          summary: dnaSummary(dna),
          applyGuide: dna.applyGuide,
          message:
            'Reference deconstructed. The LUT, audio and DNA assets are tagged ' +
            `reference:${dna.slug} — search them with asset_search, place the LUT with ` +
            'asset_place, and follow applyGuide to copy the pacing/transitions.',
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_list',
    {
      description: 'List reference videos previously deconstructed by reference_analyze.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const mod = await getReferenceMod(deps);
        const dataDir = getDataDir(deps);
        return textEnvelope({ references: mod.listReferences(dataDir) });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_get_dna',
    {
      description:
        'Fetch the full edit DNA (shots, transitions with Premiere equivalents, ' +
        'camera motion with keyframe recipes, audio rhythm profile, look stats, ' +
        'audio segments, thumbnails, vision-layer placeholders, asset ids, apply guide) ' +
        'for a deconstructed reference. Format v2.',
      inputSchema: {
        slug: z.string().min(1).describe('Reference slug from reference_analyze / reference_list.'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        const dataDir = getDataDir(deps);
        return textEnvelope({ dna: mod.getReferenceDna(dataDir, args.slug) });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_get_thumbnails',
    {
      description:
        'Get shot thumbnails from a reference as viewable images for vision classification. ' +
        'Feed these to your vision (Claude/ChatGPT/Gemini) to label: shot framing ' +
        '(wide/medium/close-up), A-roll vs b-roll + descriptions, per-shot effects, ' +
        'caption style. Returns JPEG images with shot index + timestamp. ' +
        'Use structured labels (fixed sets, not free prose) so DNA stays consistent.',
      inputSchema: {
        slug: z.string().min(1).describe('Reference slug.'),
        fromShot: z.number().int().min(0).optional().describe('Start shot index (default 0).'),
        limit: z.number().int().min(1).max(20).optional().describe('Max thumbnails (default 10, max 20).'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        const dataDir = getDataDir(deps);
        const dna = mod.getReferenceDna(dataDir, args.slug);
        const thumbDir = dna.thumbnails?.dir;
        if (!thumbDir) return errorEnvelope('no thumbnails in this reference (re-analyze with v2)');
        const fromShot = args.fromShot ?? 0;
        const limit = Math.min(args.limit ?? 10, 20);
        const shots = (dna.shots || []).filter((s) => s.index >= fromShot).slice(0, limit);
        const { readFileSync, existsSync } = await import('node:fs');
        const path = (await import('node:path')).default;
        const content = [];
        for (const s of shots) {
          const file = path.join(thumbDir, `shot-${s.index}.jpg`);
          if (!existsSync(file)) continue;
          const buf = readFileSync(file);
          content.push({ type: 'image', data: buf.toString('base64'), mimeType: 'image/jpeg' });
          content.push({ type: 'text', text: JSON.stringify({ shotIndex: s.index, timestamp: Number(((s.start + s.end) / 2).toFixed(2)) }) });
        }
        if (!content.length) return errorEnvelope('no thumbnails found for that range');
        return { content };
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_update_vision_labels',
    {
      description:
        'Persist vision-LLM classification labels into a reference .drop bundle. ' +
        'After using reference_get_thumbnails to SEE the shots, call this with your ' +
        'structured labels to save them permanently — otherwise classifications are ' +
        'lost when the chat closes. Each layer flips from "pending" to "complete". ' +
        'Use FIXED label sets (not free prose) so DNA stays consistent across models: ' +
        'framing: wide|medium|close-up|extreme-close-up; b-roll role: a-roll|b-roll; ' +
        'effects: rgb-split|shake|grain|light-leak|glow|flash-frame|none. ' +
        'All label groups are optional — send only what you classified.',
      inputSchema: {
        slug: z.string().min(1).describe('Reference slug.'),
        framing: z.array(z.object({
          shotIndex: z.number().int().min(0),
          label: z.enum(['wide', 'medium', 'close-up', 'extreme-close-up']),
        })).optional().describe('Per-shot framing labels.'),
        broll: z.array(z.object({
          shotIndex: z.number().int().min(0),
          role: z.enum(['a-roll', 'b-roll']),
          description: z.string().max(200).optional().describe('What the b-roll shows.'),
        })).optional().describe('Per-shot A-roll vs b-roll labels.'),
        effects: z.array(z.object({
          shotIndex: z.number().int().min(0),
          effects: z.array(z.string().max(40)).describe('Effects seen: rgb-split|shake|grain|light-leak|glow|flash-frame|none'),
        })).optional().describe('Per-shot detected effects.'),
        captionStyle: z.object({
          position: z.string().max(60).optional(),
          textColor: z.string().max(30).optional(),
          highlightColor: z.string().max(30).optional(),
          highlightLogic: z.string().max(200).optional().describe('Which words get highlighted and why.'),
          animation: z.enum(['pop', 'slide', 'typewriter', 'fade', 'none']).optional(),
          wordsPerLine: z.number().int().min(1).max(12).optional(),
          fontApprox: z.string().max(100).optional().describe('Closest font description, e.g. "heavy grotesque sans".'),
        }).optional().describe('Caption style spec from caption frames.'),
        transitions: z.array(z.object({
          at: z.number().min(0).describe('Transition timestamp (seconds).'),
          type: z.string().max(40).describe('Refined type: whip-pan|glitch|zoom-in|zoom-out|flash|...'),
        })).optional().describe('Refined transition classifications.'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        const dataDir = getDataDir(deps);
        const { slug, ...labels } = args;
        const visionLayers = mod.updateVisionLabels(dataDir, slug, labels);
        const completed = Object.entries(visionLayers)
          .filter(([, v]) => v?.status === 'complete')
          .map(([k]) => k);
        return textEnvelope({
          slug,
          completedLayers: completed,
          visionLayers,
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_transcribe',
    {
      description:
        'Transcribe a video file\'s audio to word-level timestamps using the bundled ' +
        'Whisper model (local, no network). Returns words with start/end times plus ' +
        'segments — the foundation for kinetic caption generation via HyperFrames. ' +
        'Use on the USER\'s footage to get caption timing, or on a reference to ' +
        'extract its caption rhythm.',
      inputSchema: {
        videoPath: z.string().min(1).describe('Absolute path to the video file.'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        if (!mod.whisperAvailable()) {
          return errorEnvelope('Whisper model not bundled — transcription unavailable');
        }
        const result = await mod.transcribeVideo(args.videoPath);
        return textEnvelope({
          text: result.text,
          wordCount: result.words.length,
          words: result.words.slice(0, 1000),
          segments: result.segments,
          note: result.words.length >= 1000 ? 'Truncated to 1000 words; full transcript available via re-transcribe.' : undefined,
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'reference_materialize_lut',
    {
      description:
        'Write a reference video\'s synthesized look LUT to a .cube file. ' +
        'The LUT is embedded in the .drop bundle — this materializes it to ' +
        '<dataDir>/references/<slug>-look.cube> so it can be loaded in ' +
        'Premiere Pro (Lumetri Color > Creative > Look > Browse) or applied ' +
        'via ExtendScript. Returns the absolute .cube path.',
      inputSchema: {
        slug: z.string().min(1).describe('Reference slug from reference_list.'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      try {
        const mod = await getReferenceMod(deps);
        const dataDir = getDataDir(deps);
        const lutPath = mod.materializeLut(dataDir, args.slug);
        // Register as an asset so it shows up in the Assets tab
        try {
          const store = await getAssetStore(deps);
          await store.add({
            path: lutPath,
            type: 'lut',
            tags: ['reference', `reference:${args.slug}`, 'lut', 'look'],
            description: `Synthesized look LUT from reference "${args.slug}" — load in Lumetri Creative > Look > Browse`,
          });
        } catch { /* asset registration is best-effort */ }
        return textEnvelope({
          path: lutPath,
          slug: args.slug,
          usage: 'In Premiere: Lumetri Color > Creative > Look > Browse > select this .cube. ' +
            'Or via execute_extendscript: apply through the Lumetri effect\'s "Look" parameter.',
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'hyperframes_render_captions',
    {
      description:
        'Render kinetic captions as a transparent WebM overlay using HyperFrames. ' +
        'Takes word-level timestamps (from reference_transcribe — the {word,start,end} ' +
        'shape is accepted directly, no remapping needed) and a caption style ' +
        'spec (from the reference\'s vision labels: font feel, placement, keyword ' +
        'highlighting). Outputs a transparent VP9 WebM sized to the target video — ' +
        'import it into Premiere and place it on a track above the footage. ' +
        'This is how captions get created without native Premiere text assets.',
      inputSchema: {
        // reference_transcribe emits {word,start,end}; accept that shape directly
        // (alias word -> text) so the chain works without manual remapping.
        words: z.preprocess(
          (v) => (Array.isArray(v) ? v.map((w) => ({ ...w, text: w?.text ?? w?.word ?? '' })) : v),
          z.array(z.object({
            text: z.string(),
            start: z.number(),
            end: z.number(),
          })).min(1)
        ).describe('Word-level timestamps from reference_transcribe ({word,start,end} or {text,start,end}).'),
        style: z.object({
          fontFamily: z.string().optional(),
          fontSize: z.number().optional(),
          color: z.string().optional(),
          highlightColor: z.string().optional(),
          position: z.string().optional(),
          wordsPerLine: z.number().optional(),
        }).optional().describe(
          'Caption style spec from the reference vision labels. ' +
          'Omit fields to use clean defaults (white geometric sans, lower-third).'
        ),
        width: z.number().int().positive().optional().describe('Output width px (default 1920).'),
        height: z.number().int().positive().optional().describe('Output height px (default 1080).'),
        fps: z.number().positive().optional().describe('Output fps (default 30).'),
        outputName: z.string().optional().describe('Filename for the WebM (default: captions-<timestamp>.webm).'),
      },
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      try {
        const { renderCaptions, normalizeWords } = await import('@drop-ai/hyperframes');
        const dataDir = getDataDir(deps);
        const path = await import('node:path');
        const { mkdirSync } = await import('node:fs');
        const outDir = path.join(dataDir, 'hyperframes');
        mkdirSync(outDir, { recursive: true });
        const name = args.outputName || `captions-${Date.now()}.webm`;
        const outPath = path.join(outDir, path.basename(name));
        // Normalize defensively: the zod schema aliases word->text, but the
        // handler must also work when invoked without SDK validation.
        const normalized = normalizeWords(args.words);
        const words = normalized.map((w) => ({ text: w.word, start: w.start, end: w.end }));
        await renderCaptions(words, args.style || {}, outPath, {
          width: args.width || 1920,
          height: args.height || 1080,
          fps: args.fps || 30,
        });
        // Register as an asset so it shows up in the Assets tab
        try {
          const store = await getAssetStore(deps);
          await store.add({
            path: outPath,
            type: 'video',
            tags: ['hyperframes', 'captions', 'overlay'],
            description: `Kinetic caption overlay (${words.length} words, transparent WebM) — place on a track above footage`,
          });
        } catch { /* asset registration is best-effort */ }
        // SRT sidecar: fully editable captions in Premiere (Text panel).
        // The WebM is pixel-perfect but baked — the SRT gives the user an
        // editable alternative they can tweak and restyle natively.
        const srtPath = outPath.replace(/\.webm$/i, '.srt');
        const { writeFileSync } = await import('node:fs');
        const srt = wordsToSrt(words);
        writeFileSync(srtPath, srt, 'utf8');
        const cueCount = srt.trim() === '' ? 0 : srt.trim().split(/\n\s*\n/).length;
        try {
          const store = await getAssetStore(deps);
          await store.add({
            path: srtPath,
            type: 'captions',
            tags: ['hyperframes', 'captions', 'srt', 'editable'],
            description: `Editable SRT captions — import into Premiere for native editable captions in the Text panel`,
          });
        } catch { /* asset registration is best-effort */ }
        return textEnvelope({
          path: outPath,
          srtPath,
          wordCount: words.length,
          cueCount,
          usage: 'Two options: (1) WebM overlay — pixel-perfect style match, place on a track above footage (not editable). ' +
            '(2) SRT file — import into Premiere (import_media) for fully editable native captions in the Text panel ' +
            '(plain styling; restyle in Essential Graphics). To fix a typo, edit the SRT and re-import — no re-render needed.',
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );
}
