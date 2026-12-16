// Drop AI — shot thumbnail extraction for vision-LLM classification.
// Copyright by Dork Industry.
//
// Extracts one JPEG thumbnail per shot (middle frame) to disk. These are
// the "eyes" for the vision LLM: MCP tools serve them as images so
// Claude/ChatGPT/Gemini can classify framing, b-roll, effects, caption style.
// Local analysis never tries to do vision — it just prepares the frames.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveFfmpegPaths } from './ffmpeg.js';

/**
 * Extract one JPEG thumbnail per shot (middle frame) to outDir.
 * @param {string} videoPath
 * @param {Array<{index,start,end}>} shots
 * @param {string} outDir - thumbnails land as shot-<index>.jpg
 * @param {{ width?: number, quality?: number, onProgress?: function }} opts
 * @returns {Promise<Array<{ shotIndex, file, timestamp }>>}
 */
export async function extractShotThumbnails(videoPath, shots, outDir, { width = 320, quality = 3, onProgress } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const results = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const mid = (shot.start + shot.end) / 2;
    const file = path.join(outDir, `shot-${shot.index}.jpg`);
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, [
          '-hide_banner', '-nostats', '-loglevel', 'error',
          '-ss', mid.toFixed(3), '-i', videoPath,
          '-frames:v', '1',
          '-vf', `scale=${width}:-2`,
          '-q:v', String(quality),
          '-y', file,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-300); });
        child.on('error', (e) => reject(new Error(`thumbnail spawn failed: ${e.message}`)));
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`thumbnail failed (code ${code}): ${stderr}`));
        });
      });
      results.push({ shotIndex: shot.index, file, timestamp: Number(mid.toFixed(3)) });
    } catch (err) {
      results.push({ shotIndex: shot.index, file: null, timestamp: Number(mid.toFixed(3)), error: err.message });
    }
    if (onProgress) onProgress({ phase: 'thumbnails', done: i + 1, total: shots.length });
  }
  return results;
}

/**
 * Extract transition frame buffers (N frames before + after a cut) for
 * vision-LLM transition classification.
 * @returns {Promise<{ before: string[], after: string[] }>} JPEG paths
 */
export async function extractTransitionFrames(videoPath, cutTime, outDir, { count = 5, width = 320 } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const before = [], after = [];
  // Frames before the cut
  for (let i = 0; i < count; i++) {
    const t = Math.max(0, cutTime - (count - i) * 0.08);
    const file = path.join(outDir, `trans-b${i}.jpg`);
    await extractSingleFrame(videoPath, t, file, width).catch(() => {});
    before.push(file);
  }
  // Frames after the cut
  for (let i = 0; i < count; i++) {
    const t = cutTime + (i + 1) * 0.08;
    const file = path.join(outDir, `trans-a${i}.jpg`);
    await extractSingleFrame(videoPath, t, file, width).catch(() => {});
    after.push(file);
  }
  return { before, after };
}

function extractSingleFrame(videoPath, timestamp, outFile, width) {
  const { ffmpeg } = resolveFfmpegPaths();
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-nostats', '-loglevel', 'error',
      '-ss', timestamp.toFixed(3), '-i', videoPath,
      '-frames:v', '1',
      '-vf', `scale=${width}:-2`,
      '-q:v', '3',
      '-y', outFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`frame extract failed: ${code}`)));
  });
}
