// Drop AI — local speech transcription via Whisper (transformers.js).
// Copyright by Dork Industry.
//
// Bundled Xenova/whisper-base (quantized ONNX) — no network, no API.
// Produces word-level timestamps for kinetic caption pipelines.
//
// Reuses the same ONNX runtime as the knowledge embedder. Model lives in
// packages/reference/models/Xenova/whisper-base/.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const MODELS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models');
const MODEL_ID = 'Xenova/whisper-base';

let transcriberPromise = null;

/**
 * Load the Whisper transcriber (lazy, singleton).
 * Uses bundled model only — never touches the network.
 */
async function loadTranscriber() {
  if (transcriberPromise) return transcriberPromise;
  transcriberPromise = (async () => {
    // Note: the build script patches @xenova/transformers to lazy-load sharp
    // (scripts/patch-transformers-sharp.cjs) — no runtime handling needed.
    const { pipeline, env } = await import('@xenova/transformers');
    const bundledPath = path.join(MODELS_DIR, MODEL_ID);
    let hasBundled = false;
    try {
      fs.accessSync(path.join(bundledPath, 'config.json'));
      fs.accessSync(path.join(bundledPath, 'onnx', 'encoder_model_quantized.onnx'));
      hasBundled = true;
    } catch { /* fall through to remote */ }

    if (hasBundled) {
      env.allowLocalModels = true;
      env.localModelPath = MODELS_DIR.split(path.sep).join('/') + '/';
      env.allowRemoteModels = false;
    }
    // quantized: true prefers the _quantized.onnx files we bundled
    const transcriber = await pipeline('automatic-speech-recognition', MODEL_ID, {
      quantized: true,
    });
    return transcriber;
  })();
  transcriberPromise.catch(() => { transcriberPromise = null; });
  return transcriberPromise;
}

/**
 * Transcribe audio to word-level timestamps.
 * @param {Float32Array|number[]} samples - mono PCM at 16000Hz
 * @param {{ chunkLengthSec?: number }} opts
 * @returns {Promise<{ text: string, words: Array<{ word, start, end }>, segments: Array<{ start, end, text }> }>}
 */
export async function transcribeWords(samples, { chunkLengthSec = 30 } = {}) {
  const transcriber = await loadTranscriber();
  // transformers.js Whisper expects 16kHz mono Float32Array
  const audio = samples instanceof Float32Array ? samples : Float32Array.from(samples);
  const out = await transcriber(audio, {
    return_timestamps: 'word',
    chunk_length_s: chunkLengthSec,
  });
  // Normalize output shape across transformers.js versions
  const words = [];
  const chunks = out.chunks || [];
  for (const c of chunks) {
    const [start, end] = c.timestamp || [0, 0];
    words.push({
      word: String(c.text || '').trim(),
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
    });
  }
  // Group words into segments (pauses > 0.8s split segments)
  const segments = [];
  let current = null;
  for (const w of words) {
    if (!current || (w.start - current.end) > 0.8) {
      if (current) segments.push(current);
      current = { start: w.start, end: w.end, text: w.word };
    } else {
      current.end = w.end;
      current.text += ' ' + w.word;
    }
  }
  if (current) segments.push(current);
  return {
    text: String(out.text || '').trim(),
    words: words.filter((w) => w.word.length > 0),
    segments,
  };
}

/**
 * Transcribe a video file's audio track to word timestamps.
 * Decodes audio to 16kHz mono via FFmpeg, then runs Whisper.
 */
export async function transcribeVideo(videoPath, opts = {}) {
  const { decodeAudioPcm } = await import('./rhythm.js');
  const { samples, sampleRate } = await decodeAudioPcm(videoPath, { sampleRate: 16000 });
  if (!samples.length) throw new Error('no audio in video');
  return transcribeWords(samples, opts);
}

/** Check if the bundled Whisper model is present. */
export function whisperAvailable() {
  try {
    fs.accessSync(path.join(MODELS_DIR, MODEL_ID, 'config.json'));
    fs.accessSync(path.join(MODELS_DIR, MODEL_ID, 'onnx', 'encoder_model_quantized.onnx'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Map per-file word timestamps onto timeline seconds for a set of timeline
 * clips. Shared by the Premiere MCP tools and the CEP panel bridge.
 *
 * @param {Object<string, Array<{text,start,end}>>} wordsByFile words keyed by media path
 * @param {Array<{mediaPath,startSec,inPointSec,durationSec}>} sources timeline clips
 * @returns {Array<{text,start,end}>} timeline-mapped words, sorted by start
 */
export function mapWordsToTimeline(wordsByFile, sources) {
  const words = [];
  for (const src of sources || []) {
    const fileWords = wordsByFile[src.mediaPath] || [];
    const clipStart = Number(src.startSec) || 0;
    const offset = clipStart - (Number(src.inPointSec) || 0);
    const clipEnd = clipStart + (Number(src.durationSec) || 0);
    for (const w of fileWords) {
      const start = Number(w.start) + offset;
      const end = Number(w.end) + offset;
      if (end <= clipStart + 0.01 || start >= clipEnd - 0.01) continue;
      words.push({
        text: String(w.text),
        start: Number(Math.max(start, clipStart).toFixed(3)),
        end: Number(Math.min(end, clipEnd).toFixed(3)),
      });
    }
  }
  words.sort((a, b) => a.start - b.start);
  return words;
}
