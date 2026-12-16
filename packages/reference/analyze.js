// Drop AI — reference video analysis: probe, shot detection, transition
// classification, audio extraction/segmentation, frame sampling.
// Copyright by Dork Industry.
//
// Everything runs through the FFmpeg/FFprobe binaries resolved by ffmpeg.js.
// Transition classification is deliberately coarse and honest:
//   cut | fade-black | fade-white | dissolve
// Exact vendor preset names (e.g. "Film Dissolve" vs "Cross Dissolve") are not
// recoverable from pixels; the DNA records the observable type + duration so
// the agent can apply the closest Premiere equivalent.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveFfmpegPaths } from './ffmpeg.js';

const RUN_TIMEOUT_MS = 120000;
// Frame extraction streams (no timeout) — a 2-hour video decodes longer than
// any fixed timeout; the process ends when ffmpeg finishes or errors.

function run(bin, args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: RUN_TIMEOUT_MS, maxBuffer }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message).slice(-2000);
        reject(new Error(`${path.basename(bin)} failed: ${detail}`));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function parseFps(rate) {
  if (!rate) return 30;
  if (String(rate).includes('/')) {
    const [n, d] = String(rate).split('/').map(Number);
    if (n > 0 && d > 0) return n / d;
  }
  const f = Number(rate);
  return f > 0 ? f : 30;
}

/**
 * Probe a video file.
 * @returns {Promise<{duration,fps,width,height,hasAudio,videoCodec,audioCodec}>}
 */
export async function probeVideo(videoPath) {
  if (!existsSync(videoPath)) throw new Error(`reference video not found: ${videoPath}`);
  const { ffprobe } = resolveFfmpegPaths();
  const { stdout } = await run(ffprobe, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate,codec_name,duration',
    '-show_entries', 'format=duration',
    '-of', 'json',
    videoPath,
  ]);
  let info;
  try {
    info = JSON.parse(stdout);
  } catch {
    throw new Error('ffprobe returned unparseable output');
  }
  const vs = (info.streams || [])[0] || {};
  const duration = Number(info.format?.duration || vs.duration || 0);
  if (!duration || duration <= 0) throw new Error('could not determine video duration');
  const { stdout: aout } = await run(ffprobe, [
    '-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', videoPath,
  ]).catch(() => ({ stdout: '' }));
  const audioCodec = aout.trim().split('\n')[0].trim();
  return {
    duration,
    fps: parseFps(vs.r_frame_rate),
    width: Number(vs.width) || 0,
    height: Number(vs.height) || 0,
    videoCodec: vs.codec_name || 'unknown',
    hasAudio: audioCodec.length > 0,
    audioCodec: audioCodec || null,
  };
}

function parseShowinfoTimes(stderr) {
  const times = [];
  for (const line of String(stderr).split('\n')) {
    const m = line.match(/pts_time:([0-9.]+)/);
    if (m) times.push(Number(m[1]));
  }
  return times.sort((a, b) => a - b);
}

/**
 * Extract downscaled RGB frames at a fixed fps for change analysis.
 * RGB (not luma-only) so cuts between isoluminant colors are caught.
 *
 * STREAMING: frames are processed incrementally via spawn() — never buffered
 * whole. A 2-hour video would need ~780MB as one buffer (and hit execFile's
 * maxBuffer); streaming keeps memory flat regardless of video length.
 *
 * MEMORY: when `onFrame` is provided, each frame is passed to the callback
 * and then discarded — the returned `frames` array stays empty. Use this for
 * long videos where holding all frames (1.5GB for 2h at 8fps) would OOM.
 * @returns {Promise<{width,height,fps,frames: Buffer[]}>}
 */
export async function extractRgbFrames(videoPath, { fps = 8, width = 128, onFrame } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  const probe = await probeVideo(videoPath);
  const height = Math.max(2, Math.round(((probe.height * width) / probe.width / 2)) * 2);
  const frameSize = width * height * 3;
  const frames = [];
  const useCallback = typeof onFrame === 'function';
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-nostats', '-loglevel', 'error',
      '-i', videoPath,
      '-vf', `fps=${fps},scale=${width}:-2`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let leftover = Buffer.alloc(0);
    let stderrTail = '';
    child.stdout.on('data', (chunk) => {
      leftover = Buffer.concat([leftover, chunk]);
      // Carve complete frames out of the stream; keep only the partial tail
      while (leftover.length >= frameSize) {
        const frame = leftover.subarray(0, frameSize);
        if (useCallback) {
          // Copy before handing off: the next chunk reuses the buffer
          onFrame(Buffer.from(frame));
        } else {
          frames.push(frame);
        }
        leftover = leftover.subarray(frameSize);
      }
      // Safety: if leftover grows unbounded (shouldn't happen), drop it
      if (leftover.length > frameSize * 4) leftover = leftover.subarray(leftover.length - frameSize);
    });
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-500);
    });
    child.on('error', (err) => reject(new Error(`frame extraction spawn failed: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0 || code === null) resolve();
      else reject(new Error(`frame extraction failed (code ${code}): ${stderrTail}`));
    });
  });
  return { width, height, fps, frames };
}

/** @deprecated use extractRgbFrames */
export const extractGrayFrames = extractRgbFrames;

function meanAbsDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length / 255;
}

/**
 * Find transition events by frame-difference analysis. Hard cuts are single
 * sharp spikes; dissolves/fades are sustained moderate differences.
 * @returns {Promise<Array<{start,end,center,kind:'abrupt'|'gradual'}>>}
 */
export async function findTransitionEvents(
  videoPath,
  { fps = 8, cutThreshold = 0.25, gradualThreshold = 0.04, minGradualFrames = 3 } = {}
) {
  // Stream frames and compute diffs on the fly — only consecutive frames are
  // ever compared, so we keep diffs (one float per pair) instead of frames.
  // Memory stays flat even for multi-hour videos.
  const diffs = [0]; // diffs[k] compares frame k-1 -> frame k; diffs[0] unused
  let prevFrame = null;
  let actualFps = fps;
  const { fps: probedFps } = await extractRgbFrames(videoPath, {
    fps,
    onFrame: (frame) => {
      if (prevFrame) diffs.push(meanAbsDiff(prevFrame, frame));
      prevFrame = frame;
    },
  });
  actualFps = probedFps;
  const ts = (k) => k / actualFps; // timestamp of frame k
  const events = [];
  let i = 1; // diffs[i] compares frames[i-1] -> frames[i]
  const diffAt = (k) => diffs[k] ?? 0;
  while (i < diffs.length) {
    const d = diffAt(i);
    if (d >= cutThreshold) {
      events.push({ start: ts(i), end: ts(i), center: ts(i), kind: 'abrupt' });
      i++;
    } else if (d >= gradualThreshold) {
      let j = i;
      while (j < diffs.length && diffAt(j) >= gradualThreshold * 0.5) j++;
      if (j - i >= minGradualFrames) {
        events.push({ start: ts(i), end: ts(j - 1), center: (ts(i) + ts(j - 1)) / 2, kind: 'gradual' });
      }
      i = j;
    } else {
      i++;
    }
  }
  return events;
}

/**
 * Detect shots. Shot edges are the centers of transition events.
 * @returns {Promise<Array<{index,start,end,duration}>>}
 */
export async function detectShots(videoPath) {
  const { duration } = await probeVideo(videoPath);
  const events = await findTransitionEvents(videoPath);
  const edges = [0, ...events.map((e) => e.center).filter((t) => t > 0.05 && t < duration - 0.05), duration];
  const shots = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const start = edges[i];
    const end = edges[i + 1];
    if (end - start < 0.04) continue;
    shots.push({ index: shots.length, start, end, duration: end - start });
  }
  return shots;
}

function parseDetectSpans(stderr, kind) {
  // blackdetect: "black_start:1.2 black_end:1.8"; whitedetect: "white_start:.."
  const spans = [];
  const re = new RegExp(`${kind}_start:([0-9.]+)\\s+${kind}_end:([0-9.]+)`, 'g');
  let m;
  while ((m = re.exec(String(stderr)))) spans.push({ start: Number(m[1]), end: Number(m[2]) });
  return spans;
}

/**
 * Classify a transition event (from findTransitionEvents).
 * Abrupt events are hard cuts. Gradual events are checked for fades
 * through black/white, otherwise they are dissolves.
 * @param {{start,end,center,kind}} event
 * @returns {Promise<{type:'cut'|'fade-black'|'fade-white'|'dissolve'|'flash', durationSec:number, durationFrames:number}>}
 */
export async function classifyTransition(videoPath, event, fps) {
  if (event.kind === 'abrupt') {
    return { type: 'cut', durationSec: 0, durationFrames: 0 };
  }
  const { ffmpeg } = resolveFfmpegPaths();
  const t = event.center;
  const span = event.end - event.start;
  const win = 0.4;
  const ss = Math.max(0, t - win).toFixed(3);
  const dur = (Math.min(win, t) + win).toFixed(3);
  const offset = t - Number(ss); // event center inside the window

  const covers = (spans) => spans.some((s) => s.start <= offset + 0.15 && s.end >= offset - 0.15);

  // Single ffmpeg pass: run blackdetect AND whitedetect together instead of
  // two separate invocations — halves the process spawn overhead per transition.
  const { stderr: detectOut } = await run(ffmpeg, [
    '-hide_banner', '-nostats', '-ss', ss, '-t', dur, '-i', videoPath,
    '-filter:v', 'blackdetect=d=0.08:pix_th=0.10,whitedetect=d=0.08:whiteness_th=4.0',
    '-f', 'null', '-',
  ]).catch(() => ({ stderr: '' }));
  if (covers(parseDetectSpans(detectOut, 'black'))) {
    const d = Math.max(span, 0.3);
    return { type: 'fade-black', durationSec: Number(d.toFixed(3)), durationFrames: Math.round(d * fps) };
  }
  if (covers(parseDetectSpans(detectOut, 'white'))) {
    const d = Math.max(span, 0.3);
    return { type: 'fade-white', durationSec: Number(d.toFixed(3)), durationFrames: Math.round(d * fps) };
  }

  // Flash: sudden brightness spike (shorter than a fade — a punch, not a dissolve).
  // Detected via frame brightness delta: a sharp peak surrounded by darker frames.
  if (event.kind === 'abrupt' || span < 0.25) {
    const flash = await detectFlashFrame(videoPath, t).catch(() => false);
    if (flash) {
      return { type: 'flash', durationSec: 0.12, durationFrames: Math.max(2, Math.round(0.12 * fps)) };
    }
  }

  return {
    type: 'dissolve',
    durationSec: Number(Math.max(span, 0.12).toFixed(3)),
    durationFrames: Math.max(2, Math.round(Math.max(span, 0.12) * fps)),
  };
}

/**
 * Detect a flash frame (brightness punch) at time t.
 * Samples 5 frames around t; a flash is a brightness spike >2x neighbors.
 */
async function detectFlashFrame(videoPath, t) {
  const { ffmpeg } = resolveFfmpegPaths();
  const { stdout } = await run(ffmpeg, [
    '-hide_banner', '-nostats', '-loglevel', 'error',
    '-ss', Math.max(0, t - 0.2).toFixed(3), '-t', '0.4', '-i', videoPath,
    '-vf', 'fps=12,scale=32:32,format=gray',
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { maxBuffer: 8 * 1024 * 1024 }).catch(() => ({ stdout: Buffer.alloc(0) }));
  const buf = Buffer.from(stdout);
  const frameSize = 32 * 32;
  const count = Math.floor(buf.length / frameSize);
  if (count < 5) return false;
  const brightness = [];
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let j = 0; j < frameSize; j++) sum += buf[i * frameSize + j];
    brightness.push(sum / frameSize);
  }
  const mid = Math.floor(count / 2);
  const midB = brightness[mid];
  const neighborAvg = (brightness[0] + brightness[count - 1]) / 2;
  // Flash: middle frame >1.8x brighter than edges, and edges aren't already bright
  return midB > neighborAvg * 1.8 && neighborAvg < 180 && midB > 100;
}

/**
 * Detect + classify every transition in the video.
 * @returns {Promise<Array<{at,shotBefore,shotAfter,type,durationSec,durationFrames,premiereEquivalent}>>}
 */
export async function detectTransitions(videoPath, fps, onProgress) {
  const PREMIERE_EQUIV = {
    cut: null,
    'fade-black': 'Dip to Black',
    'fade-white': 'Dip to White',
    dissolve: 'Cross Dissolve',
    flash: 'Dip to White (short, 3-4 frames — flash punch)',
    'zoom-in': 'Transform: scale keyframes 100% → 115% (zoom punch)',
    'zoom-out': 'Transform: scale keyframes 115% → 100%',
  };
  const { duration } = await probeVideo(videoPath);
  const events = await findTransitionEvents(videoPath);
  // Shot index for a time: shots are segments between event centers.
  const centers = events.map((e) => e.center).filter((t) => t > 0.05 && t < duration - 0.05);
  const shotIndexAt = (t) => {
    let idx = 0;
    for (const c of centers) if (t >= c) idx++;
    return idx;
  };
  const out = [];
  let i = 0;
  for (const event of events) {
    if (event.center < 0.05 || event.center > duration - 0.05) continue;
    const cls = await classifyTransition(videoPath, event, fps);
    const after = shotIndexAt(event.center + 0.001);
    out.push({
      at: Number(event.center.toFixed(3)),
      shotBefore: Math.max(0, after - 1),
      shotAfter: after,
      ...cls,
      premiereEquivalent: PREMIERE_EQUIV[cls.type],
    });
    i++;
    if (onProgress) onProgress({ phase: 'transitions', done: i, total: events.length });
  }
  return out;
}

/**
 * Extract the audio mix to a file (mp3, 192k).
 * @returns {Promise<string>} output path
 */
export async function extractAudio(videoPath, outPath) {
  const { ffmpeg } = resolveFfmpegPaths();
  await run(ffmpeg, [
    '-hide_banner', '-nostats', '-y',
    '-i', videoPath,
    '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '192k',
    outPath,
  ]);
  return outPath;
}

/**
 * Find silence segments (for audio segmentation).
 * @returns {Promise<Array<{start,end}>>} silence spans in seconds
 */
export async function detectSilence(videoPath, { noiseDb = -30, minDur = 0.5 } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  const { stderr } = await run(ffmpeg, [
    '-hide_banner', '-nostats',
    '-i', videoPath,
    '-filter:a', `silencedetect=noise=${noiseDb}dB:d=${minDur}`,
    '-f', 'null', '-',
  ]);
  const starts = [...String(stderr).matchAll(/silence_start: ([0-9.]+)/g)].map((m) => Number(m[1]));
  const ends = [...String(stderr).matchAll(/silence_end: ([0-9.]+)/g)].map((m) => Number(m[1]));
  const spans = [];
  for (let i = 0; i < Math.min(starts.length, ends.length); i++) {
    spans.push({ start: starts[i], end: ends[i] });
  }
  return spans;
}

/**
 * Merge overlapping/adjacent spans, sorted by start.
 * @param {Array<{start,end}>} spans seconds
 * @returns {Array<{start,end}>}
 */
export function mergeSpans(spans) {
  const list = (Array.isArray(spans) ? spans : [])
    .filter((s) => s && isFinite(s.start) && isFinite(s.end) && s.end > s.start)
    .map((s) => ({ start: s.start, end: s.end }))
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const cur of list) {
    const last = merged[merged.length - 1];
    if (last && cur.start <= last.end + 0.001) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Map per-source-file spans (e.g. silence) onto timeline time.
 *
 * @param {Object<string, Array<{start,end}>>} spansByFile source-time spans keyed by media path
 * @param {Array<{mediaPath,startSec,inPointSec,durationSec}>} sources timeline clips
 * @returns {Array<{start,end,clipName?,trackIndex?}>} merged timeline spans in seconds
 */
export function mapSpansToTimeline(spansByFile, sources) {
  const timeline = [];
  for (const src of sources || []) {
    const spans = spansByFile[src.mediaPath] || [];
    const clipStart = Number(src.startSec) || 0;
    const inPoint = Number(src.inPointSec) || 0;
    const clipEnd = clipStart + (Number(src.durationSec) || 0);
    for (const s of spans) {
      const tStart = clipStart + (s.start - inPoint);
      const tEnd = clipStart + (s.end - inPoint);
      const cStart = Math.max(tStart, clipStart);
      const cEnd = Math.min(tEnd, clipEnd);
      if (cEnd - cStart > 0.01) {
        timeline.push({
          start: Number(cStart.toFixed(3)),
          end: Number(cEnd.toFixed(3)),
          clipName: src.clipName,
          trackIndex: src.trackIndex,
        });
      }
    }
  }
  return mergeSpans(timeline);
}

/**
 * Sample the middle frame of each shot as raw RGB24 (scaled to `width` px).
 * @returns {Promise<Array<{shotIndex, width, height, data: Buffer}>>}
 */
export async function sampleShotFrames(videoPath, shots, { width = 160 } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  const out = [];
  for (const shot of shots) {
    const mid = (shot.start + shot.end) / 2;
    const { stdout } = await new Promise((resolve, reject) => {
      execFile(
        ffmpeg,
        [
          '-hide_banner', '-nostats', '-loglevel', 'error',
          '-ss', mid.toFixed(3), '-i', videoPath,
          '-frames:v', '1',
          '-vf', `scale=${width}:-2`,
          '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
        ],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: RUN_TIMEOUT_MS },
        (err, stdoutBuf, stderrBuf) => {
          if (err) return reject(new Error(`frame sample failed: ${String(stderrBuf).slice(-500)}`));
          resolve({ stdout: stdoutBuf });
        }
      );
    });
    const buf = Buffer.from(stdout);
    // height derived from buffer length (rgb24 => 3 bytes/px)
    const height = Math.round(buf.length / (width * 3));
    if (height > 0 && buf.length === width * height * 3) {
      out.push({ shotIndex: shot.index, width, height, data: buf });
    }
  }
  return out;
}
