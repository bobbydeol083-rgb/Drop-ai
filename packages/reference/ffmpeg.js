// Drop AI — FFmpeg/FFprobe binary resolution for reference video analysis.
// Copyright by Dork Industry.
//
// Resolution order:
//   1. DORK_DROP_AI_FFMPEG / DORK_DROP_AI_FFPROBE env overrides (tests, dev).
//   2. Binaries bundled with the packaged app
//      (<app>/build-res/ffmpeg-win/{ffmpeg,ffprobe}.exe on Windows).
//   3. `ffmpeg` / `ffprobe` on the system PATH (dev machines).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function bundledWinBin(name) {
  // The reference package can be loaded from two packaged layouts:
  //   <app>/node_modules/@drop-ai/reference/  -> 3 levels up to <app>/
  //   <app>/packages/reference/               -> 2 levels up to <app>/
  // The bundled binaries live at <app>/build-res/ffmpeg-win/.
  const candidates = [
    path.resolve(here, '..', '..', '..', 'build-res', 'ffmpeg-win', `${name}.exe`),
    path.resolve(here, '..', '..', 'build-res', 'ffmpeg-win', `${name}.exe`),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Resolve ffmpeg/ffprobe executable paths.
 * @returns {{ ffmpeg: string, ffprobe: string }}
 */
export function resolveFfmpegPaths() {
  const envFfmpeg = process.env.DORK_DROP_AI_FFMPEG;
  if (envFfmpeg && envFfmpeg.trim()) {
    const envProbe = process.env.DORK_DROP_AI_FFPROBE;
    return {
      ffmpeg: envFfmpeg.trim(),
      ffprobe: envProbe && envProbe.trim() ? envProbe.trim() : 'ffprobe',
    };
  }
  if (process.platform === 'win32') {
    const ffmpeg = bundledWinBin('ffmpeg');
    const ffprobe = bundledWinBin('ffprobe');
    if (ffmpeg && ffprobe) return { ffmpeg, ffprobe };
  }
  return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
}

/**
 * True when an ffmpeg binary is reachable (used to skip e2e tests gracefully).
 * @returns {Promise<boolean>}
 */
export async function ffmpegAvailable() {
  const { execFile } = await import('node:child_process');
  const { ffmpeg } = resolveFfmpegPaths();
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-version'], { timeout: 15000 }, (err) => resolve(!err));
  });
}
