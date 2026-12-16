// Drop AI — reference video deconstruction orchestrator.
// Copyright by Dork Industry.
//
// deconstructReference() turns a reference video into reusable, tagged
// assets plus a machine-readable "DNA" edit decision list:
//   - shots + pacing (cut points, shot durations)
//   - transitions (classified: cut | fade-black | fade-white | dissolve,
//     with duration and the closest Premiere equivalent)
//   - a synthesized .cube LUT capturing the global look (perceptual match)
//   - the extracted audio mix (+ silence-based segments), saved as an asset
// Everything is auto-registered in the asset store with `reference:<slug>`
// tags so the user can pick which pieces to apply to their own footage.
import { existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  probeVideo,
  detectShots,
  detectTransitions,
  extractAudio,
  detectSilence,
  sampleShotFrames,
} from './analyze.js';
import { analyzeLook, bakeLutLattice, latticeToBase64, latticeFromBase64, writeCubeFromLattice } from './lut.js';
import { analyzeCameraMotion } from './motion.js';
import { analyzeRhythm } from './rhythm.js';
import { extractShotThumbnails } from './thumbnails.js';
import { analyzeStructure } from './structure.js';
import { transcribeVideo, whisperAvailable } from './transcribe.js';

export function slugify(name) {
  return String(name || 'reference')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'reference';
}

function invertSpans(spans, duration) {
  // Silence spans -> sound segments.
  const segs = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start - cursor > 0.25) segs.push({ start: Number(cursor.toFixed(2)), end: Number(s.start.toFixed(2)) });
    cursor = Math.max(cursor, s.end);
  }
  if (duration - cursor > 0.25) segs.push({ start: Number(cursor.toFixed(2)), end: Number(duration.toFixed(2)) });
  return segs;
}

/**
 * Deconstruct a reference video into DNA + tagged assets.
 * @param {string} videoPath absolute path to the reference video
 * @param {{ name?: string, dataDir: string, assetStore?: object, onProgress?: function }} opts
 *   dataDir: Drop AI data dir (references land in <dataDir>/references/<slug>/).
 *   assetStore: object with add({path,type,tags,description}) — assets are
 *     registered when provided; otherwise files are still written to outDir.
 * @returns {Promise<{ name, slug, outDir, dna, assets }>}
 */
export async function deconstructReference(videoPath, { name, dataDir, assetStore, onProgress } = {}) {
  if (!videoPath || !existsSync(videoPath)) throw new Error(`reference video not found: ${videoPath}`);
  if (!dataDir) throw new Error('deconstructReference: dataDir is required');
  const progress = (p) => { if (onProgress) { try { onProgress(p); } catch { /* ignore */ } } };

  const slug = slugify(name || path.basename(videoPath, path.extname(videoPath)));
  const refRoot = path.join(dataDir, 'references');
  mkdirSync(refRoot, { recursive: true, mode: 0o700 });

  progress({ phase: 'probe', message: 'Reading video metadata…' });
  const probe = await probeVideo(videoPath);

  progress({ phase: 'shots', message: 'Detecting shots…' });
  const shots = await detectShots(videoPath);

  progress({ phase: 'transitions', message: `Classifying transitions…` });
  const transitions = await detectTransitions(videoPath, probe.fps, (p) => progress(p));

  // Audio: keep the ANALYSIS only (segments, silence spans). The full MP3 is
  // not stored — it was the storage hog and nothing needs it after analysis.
  let audio = null;
  if (probe.hasAudio) {
    progress({ phase: 'audio', message: 'Analyzing audio…' });
    const silence = await detectSilence(videoPath).catch(() => []);
    audio = {
      segments: invertSpans(silence, probe.duration),
      silenceSpans: silence.map((s) => ({ start: Number(s.start.toFixed(2)), end: Number(s.end.toFixed(2)) })),
      hasAudio: true,
    };
  }

  progress({ phase: 'look', message: `Sampling ${shots.length} shots for look analysis…` });
  const frames = await sampleShotFrames(videoPath, shots);
  const lookParams = analyzeLook(frames);
  // Bake the 33-point LUT lattice and embed it — no separate .cube file.
  const lattice = bakeLutLattice(lookParams, 33);

  // NEW (v2): camera motion per shot — push-in, pan, zoom, shake, static.
  // Pure-JS block matching; no OpenCV.
  progress({ phase: 'motion', message: 'Estimating camera motion…' });
  const motion = await analyzeCameraMotion(videoPath, shots, {
    onProgress: (p) => progress({ phase: 'motion', message: `Estimating camera motion… ${p.done}/${p.total}` }),
  }).catch((err) => ({ error: err.message, shots: [] }));

  // NEW (v2): audio rhythm — does this editor cut on beats?
  // Onset detection + cut correlation = rhythm profile for style transfer.
  progress({ phase: 'rhythm', message: 'Analyzing audio rhythm…' });
  const rhythm = await analyzeRhythm(videoPath, shots).catch((err) => ({ hasAudio: false, note: err.message }));

  // NEW (v2): shot thumbnails for vision-LLM classification.
  // The LLM (Claude/ChatGPT/Gemini) reads these via reference_get_thumbnails
  // to label framing, b-roll, effects, caption style — local code only
  // prepares the frames, never tries to do vision itself.
  progress({ phase: 'thumbnails', message: 'Extracting shot thumbnails…' });
  const thumbDir = path.join(refRoot, `${slug}-thumbs`);
  const thumbnails = await extractShotThumbnails(videoPath, shots, thumbDir, {
    onProgress: (p) => progress({ phase: 'thumbnails', message: `Extracting thumbnails… ${p.done}/${p.total}` }),
  }).catch(() => []);

  // NEW (v3): Whisper transcription — word-level timestamps for caption pipelines.
  // Runs locally on the bundled model; skipped gracefully if unavailable.
  progress({ phase: 'transcribe', message: 'Transcribing audio (Whisper)…' });
  let transcript = { status: 'pending', note: 'Whisper model not available' };
  if (whisperAvailable() && probe.hasAudio) {
    try {
      const t = await transcribeVideo(videoPath);
      transcript = {
        status: 'complete',
        text: t.text,
        wordCount: t.words.length,
        words: t.words.slice(0, 500), // cap in DNA; full via re-transcribe
        segments: t.segments,
        note: 'Word timestamps for kinetic caption generation via HyperFrames.',
      };
      progress({ phase: 'transcribe', message: `Transcribed ${t.words.length} words.` });
    } catch (err) {
      transcript = { status: 'failed', note: err.message };
    }
  } else if (!probe.hasAudio) {
    transcript = { status: 'skipped', note: 'no audio track' };
  }

  // NEW (v3): structure — hook pattern, pacing curve, build/payoff.
  // Derived from shots + rhythm; no new tools needed.
  const structure = analyzeStructure(shots, rhythm, probe.duration);

  const totalShotSec = shots.reduce((a, s) => a + s.duration, 0);
  const drop = {
    format: 'drop',
    formatVersion: 3,
    name: name || path.basename(videoPath),
    slug,
    createdAt: new Date().toISOString(),
    sourceVideo: path.resolve(videoPath),
    duration: Number(probe.duration.toFixed(3)),
    fps: Number(probe.fps.toFixed(3)),
    width: probe.width,
    height: probe.height,
    shots: shots.map((s) => ({
      index: s.index,
      start: Number(s.start.toFixed(3)),
      end: Number(s.end.toFixed(3)),
      duration: Number(s.duration.toFixed(3)),
    })),
    pacing: {
      shotCount: shots.length,
      avgShotSec: shots.length ? Number((totalShotSec / shots.length).toFixed(2)) : 0,
      cutsPerMinute: probe.duration > 0 ? Number(((shots.length - 1) / (probe.duration / 60)).toFixed(1)) : 0,
    },
    transitions,
    look: {
      lutSize: 33,
      lutData: latticeToBase64(lattice),
      stats: lookParams.stats,
      note: 'Global perceptual look match baked into an embedded 33-point 3D LUT. Materialize via materializeLut() to apply in Lumetri.',
    },
    audio,
    // v2 layers:
    motion: Array.isArray(motion) ? motion : (motion.shots || []),
    motionNote: 'Per-shot camera motion with Premiere keyframe recipes. Apply via ExtendScript Motion properties.',
    rhythm,
    thumbnails: {
      dir: thumbDir,
      count: thumbnails.filter((t) => t.file).length,
      note: 'One JPEG per shot for vision-LLM classification. Use reference_get_thumbnails MCP tool to have the LLM label framing, b-roll, effects, caption style.',
    },
    // Vision-LLM classification layers — populated via MCP tools, not local analysis.
    // The LLM reads thumbnails and writes structured labels back into the DNA.
    visionLayers: {
      framing: { status: 'pending', note: 'Classify each shot: wide/medium/close-up via reference_get_thumbnails + vision LLM' },
      broll: { status: 'pending', note: 'Label A-roll vs b-roll per shot + descriptions via vision LLM' },
      captionStyle: { status: 'pending', note: 'Caption style spec via caption frames + vision LLM (needs Whisper timestamps first)' },
      effects: { status: 'pending', note: 'Per-shot effects detection via vision LLM' },
    },
    whisper: transcript.status === 'pending' || transcript.status === 'failed'
      ? {
          status: transcript.status,
          note: transcript.note + ' Bundle the Whisper model, then transcribe.',
        }
      : transcript,
    structure,
    applyGuide: [
      '1. Place your raw footage on the timeline.',
      `2. Materialize the "${slug}" LUT from the .drop bundle and apply it to clips for the reference look (Lumetri Creative).`,
      '3. Match the pacing: aim for ~' + (shots.length ? (totalShotSec / shots.length).toFixed(1) : '?') + 's average shot length; cut points listed in shots[].',
      '4. Recreate transitions at your edit points using the types/durations in transitions[] (premiereEquivalent names the closest Premiere transition).',
      audio ? '5. Cut your dialogue on the pause points in audio.segments for invisible edits.' : '5. No audio track was found in the reference.',
      '6. (v2) Apply camera motion: motion[] has per-shot keyframe recipes for push-in/pan/zoom via ExtendScript.',
      rhythm?.beatSynced ? '7. (v2) This editor cuts on beats — detect beats in YOUR audio and cut on YOUR beats, not these timestamps.' : '7. (v2) Rhythm is dialogue-driven; match energy, not beats.',
      '8. (v2) Use reference_get_thumbnails + your vision LLM to classify framing/b-roll/effects, then apply those patterns.',
      transcript.status === 'complete'
        ? `9. (v3) ${transcript.wordCount} words transcribed — use HyperFrames to render kinetic captions in the reference style.`
        : '9. (v3) Transcription pending — needed for caption pipelines.',
      `10. (v3) Structure: ${structure.hook?.pattern || '?'} hook, ${structure.pacingTrend || '?'} pacing, energy peaks in segment ${structure.peakEnergy?.segment || '?'}. Map your content onto this skeleton.`,
    ],
  };

  // Single-file bundle: everything in one .drop file.
  const dropPath = path.join(refRoot, `${slug}.drop`);
  writeFileSync(dropPath, JSON.stringify(drop), { mode: 0o600 });

  const assets = {};
  if (assetStore) {
    progress({ phase: 'assets', message: 'Registering bundle…' });
    const bundleAsset = assetStore.add({
      path: dropPath, type: 'other', tags: ['reference', `reference:${slug}`, 'drop', 'bundle'],
      description: `Reference bundle "${drop.name}" (.drop v2 — full style DNA: shots, transitions, motion, rhythm, LUT, thumbnails)`,
    });
    assets.bundle = bundleAsset.id;
    // Register thumbnails as a browsable asset set for vision-LLM classification
    const thumbCount = thumbnails.filter((t) => t.file).length;
    if (thumbCount > 0) {
      const thumbsAsset = assetStore.add({
        path: thumbDir, type: 'other',
        tags: ['reference', `reference:${slug}`, 'thumbnails', 'vision'],
        description: `${thumbCount} shot thumbnails from "${drop.name}" — feed to vision LLM via reference_get_thumbnails for framing/b-roll/effects labels`,
      });
      assets.thumbnails = thumbsAsset.id;
    }
  }
  drop.assets = assets;

  progress({ phase: 'done', message: 'Reference deconstructed.' });
  return { name: drop.name, slug, dropPath, dna: drop, assets };
}

/**
 * List deconstructed references in a data dir.
 * Reads .drop bundles; falls back to the legacy per-slug directory format.
 * @returns {Array<{slug,name,duration,shots,createdAt,format}>}
 */
export function listReferences(dataDir) {
  const root = path.join(dataDir, 'references');
  if (!existsSync(root)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    // New format: <slug>.drop single-file bundle
    if (entry.isFile() && entry.name.endsWith('.drop')) {
      const slug = entry.name.slice(0, -5);
      try {
        const drop = JSON.parse(readFileSync(path.join(root, entry.name), 'utf8'));
        if (drop.format !== 'drop') continue;
        seen.add(slug);
        out.push({
          slug: drop.slug || slug, name: drop.name, duration: drop.duration,
          shots: drop.shots.length, createdAt: drop.createdAt || null, format: 'drop',
        });
      } catch { /* skip unreadable */ }
      continue;
    }
    // Legacy format: <slug>/<slug>-dna.json directory
    if (entry.isDirectory() && !seen.has(entry.name)) {
      const dnaPath = path.join(root, entry.name, `${entry.name}-dna.json`);
      if (!existsSync(dnaPath)) continue;
      try {
        const dna = JSON.parse(readFileSync(dnaPath, 'utf8'));
        out.push({
          slug: dna.slug, name: dna.name, duration: dna.duration,
          shots: dna.shots.length, createdAt: dna.createdAt || null, format: 'legacy',
        });
      } catch { /* skip unreadable */ }
    }
  }
  return out;
}

/** Resolve the bundle path for a slug (.drop preferred, legacy dir fallback). */
function resolveReference(dataDir, slug) {
  const safe = slugify(slug);
  if (!safe) throw new Error('reference slug is required');
  const dropPath = path.join(dataDir, 'references', `${safe}.drop`);
  if (existsSync(dropPath)) return { kind: 'drop', path: dropPath, slug: safe };
  const legacyDna = path.join(dataDir, 'references', safe, `${safe}-dna.json`);
  if (existsSync(legacyDna)) return { kind: 'legacy', path: legacyDna, slug: safe };
  throw new Error(`no reference found for: ${slug}`);
}

/**
 * Load a reference's DNA by slug (.drop or legacy).
 */
export function getReferenceDna(dataDir, slug) {
  const ref = resolveReference(dataDir, slug);
  return JSON.parse(readFileSync(ref.path, 'utf8'));
}

/**
 * Persist vision-LLM classification labels into a .drop bundle's visionLayers.
 * Flips each provided layer from "pending" to "complete".
 *
 * Labels use fixed sets so DNA stays consistent regardless of which LLM
 * classified (Claude / ChatGPT / Gemini):
 *   framing: [{ shotIndex, label }]  label: wide|medium|close-up|extreme-close-up
 *   broll: [{ shotIndex, role, description }]  role: a-roll|b-roll
 *   effects: [{ shotIndex, effects: [..] }]  effects: rgb-split|shake|grain|light-leak|glow|flash-frame|none
 *   captionStyle: { position, textColor, highlightColor, highlightLogic, animation, wordsPerLine, fontApprox }
 *   transitions: [{ at, type }]  refined types: whip-pan|glitch|zoom-in|zoom-out|flash|...
 *
 * @returns the updated visionLayers section
 */
export function updateVisionLabels(dataDir, slug, labels = {}) {
  const ref = resolveReference(dataDir, slug);
  if (ref.kind !== 'drop') {
    throw new Error(`vision labels require a v2 .drop bundle (got ${ref.kind} for ${slug})`);
  }
  const dna = JSON.parse(readFileSync(ref.path, 'utf8'));
  if (!dna.visionLayers) dna.visionLayers = {};

  const now = new Date().toISOString();
  const apply = (key, value, validCheck) => {
    if (value === undefined) return;
    if (validCheck && !validCheck(value)) {
      throw new Error(`invalid ${key} labels: failed validation`);
    }
    dna.visionLayers[key] = {
      status: 'complete',
      labeledAt: now,
      labels: value,
    };
  };

  const isArray = (v) => Array.isArray(v);
  const hasShotIndex = (arr) => arr.every((e) => typeof e?.shotIndex === 'number');

  apply('framing', labels.framing, (v) => isArray(v) && hasShotIndex(v) &&
    v.every((e) => ['wide', 'medium', 'close-up', 'extreme-close-up'].includes(e.label)));
  apply('broll', labels.broll, (v) => isArray(v) && hasShotIndex(v) &&
    v.every((e) => ['a-roll', 'b-roll'].includes(e.role)));
  apply('effects', labels.effects, (v) => isArray(v) && hasShotIndex(v) &&
    v.every((e) => Array.isArray(e.effects)));
  apply('captionStyle', labels.captionStyle, (v) => typeof v === 'object' && v !== null);
  apply('transitions', labels.transitions, (v) => isArray(v) &&
    v.every((e) => typeof e?.at === 'number' && typeof e?.type === 'string'));

  writeFileSync(ref.path, JSON.stringify(dna), { mode: 0o600 });
  return dna.visionLayers;
}

/**
 * Delete a reference and all its files by slug (.drop or legacy dir).
 * Returns the slug and whether anything was removed.
 */
export function deleteReference(dataDir, slug) {
  const ref = resolveReference(dataDir, slug);
  if (ref.kind === 'drop') {
    rmSync(ref.path, { force: true });
  } else {
    rmSync(path.dirname(ref.path), { recursive: true, force: true });
  }
  return { slug: ref.slug, deleted: true, format: ref.kind };
}

/**
 * Materialize the embedded LUT from a .drop bundle as a .cube file
 * (for applying in Premiere Lumetri). Legacy references already have a
 * cubeFile on disk — returns its path directly.
 * @returns {string} path to the .cube file
 */
export function materializeLut(dataDir, slug, outPath) {
  const ref = resolveReference(dataDir, slug);
  const dna = JSON.parse(readFileSync(ref.path, 'utf8'));
  if (ref.kind === 'legacy') {
    if (!dna.look?.cubeFile || !existsSync(dna.look.cubeFile)) {
      throw new Error(`no LUT available for reference: ${slug}`);
    }
    return dna.look.cubeFile;
  }
  if (!dna.look?.lutData || !dna.look?.lutSize) {
    throw new Error(`no embedded LUT in bundle: ${slug}`);
  }
  const lattice = latticeFromBase64(dna.look.lutData, dna.look.lutSize);
  const dest = outPath || path.join(dataDir, 'references', `${ref.slug}-look.cube`);
  return writeCubeFromLattice(lattice, dna.look.lutSize, dest, { title: `Drop AI reference look: ${ref.slug}` });
}

export {
  probeVideo,
  detectShots,
  findTransitionEvents,
  extractRgbFrames,
  detectTransitions,
  classifyTransition,
  extractAudio,
  detectSilence,
  mergeSpans,
  mapSpansToTimeline,
  sampleShotFrames,
} from './analyze.js';
export { analyzeLook, writeCubeFile, applyLook } from './lut.js';
export { bakeLutLattice, writeCubeFromLattice, latticeToBase64, latticeFromBase64 } from './lut.js';
export { resolveFfmpegPaths, ffmpegAvailable } from './ffmpeg.js';
export { analyzeCameraMotion, classifyCameraMotion } from './motion.js';
export { analyzeRhythm, detectOnsets, decodeAudioPcm, correlateCutsWithBeats } from './rhythm.js';
export { extractShotThumbnails, extractTransitionFrames } from './thumbnails.js';
export { analyzeStructure } from './structure.js';
export { transcribeWords, transcribeVideo, whisperAvailable, mapWordsToTimeline } from './transcribe.js';
