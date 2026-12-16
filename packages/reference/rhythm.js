// Drop AI — audio rhythm analysis: onset detection + beat-cut correlation.
// Copyright by Dork Industry.
//
// Extracts the audio rhythm profile from a reference video:
//   1. Decode audio to PCM via FFmpeg (mono, 22050Hz, small)
//   2. Spectral-flux onset detection in pure JS (no new binaries)
//   3. Correlate onset times with cut timestamps -> beat-synced profile
//
// The rhythm profile answers: "does this editor cut on beats?" If yes,
// applying the style means detecting beats in the USER's audio and cutting
// on THEIR beats — style transfer, not timestamp copying.
import { spawn } from 'node:child_process';
import { resolveFfmpegPaths } from './ffmpeg.js';

/**
 * Decode audio to raw PCM float32 mono.
 * @returns {Promise<{ sampleRate: number, samples: Float32Array, duration: number }>}
 */
export async function decodeAudioPcm(videoPath, { sampleRate = 22050 } = {}) {
  const { ffmpeg } = resolveFfmpegPaths();
  const samples = [];
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-nostats', '-loglevel', 'error',
      '-i', videoPath,
      '-map', '0:a:0',
      '-ac', '1', '-ar', String(sampleRate),
      '-f', 'f32le', '-acodec', 'pcm_f32le', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let leftover = Buffer.alloc(0);
    child.stdout.on('data', (chunk) => {
      leftover = Buffer.concat([leftover, chunk]);
      // Process complete float32 samples (4 bytes each)
      const complete = Math.floor(leftover.length / 4) * 4;
      if (complete > 0) {
        const buf = leftover.subarray(0, complete);
        leftover = leftover.subarray(complete);
        const floats = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
        for (let i = 0; i < floats.length; i++) samples.push(floats[i]);
      }
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-300); });
    child.on('error', (e) => reject(new Error(`audio decode spawn failed: ${e.message}`)));
    child.on('close', (code) => {
      if (code === 0 || code === null) resolve();
      else reject(new Error(`audio decode failed (code ${code}): ${stderr}`));
    });
  });
  return {
    sampleRate,
    samples: Float32Array.from(samples),
    duration: samples.length / sampleRate,
  };
}

/**
 * Spectral-flux onset detection.
 * Computes energy flux between consecutive windows; peaks = onsets (beats).
 * @returns {Array<{ time: number, strength: number }>}
 */
export function detectOnsets(samples, sampleRate, { windowSec = 0.05, hopSec = 0.01, threshold = 1.5 } = {}) {
  const windowSize = Math.floor(sampleRate * windowSec);
  const hopSize = Math.floor(sampleRate * hopSec);
  const flux = [];
  let prevEnergy = 0;
  for (let start = 0; start + windowSize < samples.length; start += hopSize) {
    let energy = 0;
    for (let i = start; i < start + windowSize; i++) {
      energy += samples[i] * samples[i];
    }
    energy = Math.sqrt(energy / windowSize);
    const diff = Math.max(0, energy - prevEnergy);
    flux.push({ time: start / sampleRate, flux: diff });
    prevEnergy = energy;
  }
  // Adaptive threshold: mean + k * stddev
  const mean = flux.reduce((a, f) => a + f.flux, 0) / flux.length;
  const variance = flux.reduce((a, f) => a + (f.flux - mean) ** 2, 0) / flux.length;
  const stddev = Math.sqrt(variance);
  const thresh = mean + threshold * stddev;
  // Peak picking: local maxima above threshold, min 0.15s apart
  const onsets = [];
  let lastOnset = -1;
  for (let i = 1; i < flux.length - 1; i++) {
    const f = flux[i];
    if (f.flux > thresh && f.flux > flux[i - 1].flux && f.flux >= flux[i + 1].flux) {
      if (f.time - lastOnset > 0.15) {
        onsets.push({ time: Number(f.time.toFixed(3)), strength: Number((f.flux / (thresh || 1)).toFixed(2)) });
        lastOnset = f.time;
      }
    }
  }
  return onsets;
}

/**
 * Correlate cut timestamps with onset times.
 * @param {number[]} cutTimes - cut timestamps in seconds
 * @param {Array<{time,strength}>} onsets
 * @returns {{ beatSynced: boolean, confidence: number, avgOffsetMs: number, matchedCuts: number, totalCuts: number }}
 */
export function correlateCutsWithBeats(cutTimes, onsets, { maxOffsetMs = 150 } = {}) {
  if (!cutTimes.length || !onsets.length) {
    return { beatSynced: false, confidence: 0, avgOffsetMs: 0, matchedCuts: 0, totalCuts: cutTimes.length };
  }
  const maxOffsetSec = maxOffsetMs / 1000;
  let matched = 0;
  let totalOffset = 0;
  for (const cut of cutTimes) {
    let nearest = Infinity;
    for (const o of onsets) {
      const d = Math.abs(o.time - cut);
      if (d < nearest) nearest = d;
    }
    if (nearest <= maxOffsetSec) {
      matched++;
      totalOffset += nearest;
    }
  }
  const ratio = matched / cutTimes.length;
  return {
    beatSynced: ratio >= 0.5,
    confidence: Number(ratio.toFixed(2)),
    avgOffsetMs: matched ? Math.round((totalOffset / matched) * 1000) : 0,
    matchedCuts: matched,
    totalCuts: cutTimes.length,
  };
}

/**
 * Full rhythm analysis for a reference video.
 * @param {string} videoPath
 * @param {Array<{start}>} shots - shot list (cut at shot.start for index > 0)
 * @returns {Promise<{ hasAudio, beatSynced, confidence, avgOffsetMs, beats, cutBeatCorrelation, note }>}
 */
export async function analyzeRhythm(videoPath, shots) {
  const cutTimes = shots.slice(1).map((s) => s.start);
  try {
    const { samples, sampleRate } = await decodeAudioPcm(videoPath);
    if (!samples.length) {
      return { hasAudio: false, note: 'no audio samples decoded' };
    }
    const beats = detectOnsets(samples, sampleRate);
    const corr = correlateCutsWithBeats(cutTimes, beats);
    return {
      hasAudio: true,
      beatSynced: corr.beatSynced,
      confidence: corr.confidence,
      avgOffsetMs: corr.avgOffsetMs,
      beats: beats.slice(0, 200), // cap at 200 beats in DNA
      totalBeats: beats.length,
      cutBeatCorrelation: corr,
      note: corr.beatSynced
        ? `Editor cuts on beats (${corr.matchedCuts}/${corr.totalCuts} cuts within 150ms of a beat). To apply: detect beats in YOUR audio and cut on YOUR beats.`
        : 'Cuts do not strongly correlate with audio beats — rhythm is dialogue/pacing driven.',
    };
  } catch (err) {
    return { hasAudio: false, note: `rhythm analysis failed: ${err.message}` };
  }
}
