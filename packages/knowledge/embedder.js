// Drop AI — embedding backends for the knowledge RAG store.
// Copyright by Dork Industry.
//
// Two embedders share one interface: `{ dim?, embed(texts: string[]): Promise<number[][]> }`.
//   - createTestEmbedder: deterministic SHA-256 hashing-trick embedder. No network,
//     stable across runs. For tests and offline CI only.
//   - createTransformersEmbedder: local transformers.js embeddings (all-MiniLM-L6-v2).
//     LAZY: constructing never downloads anything; the model (~90MB) downloads on the
//     first embed() call into cacheDir (default: <data-dir>/models) and is cached.
//     After that download, embed() makes zero network calls.

import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDropAiDataDir } from '@drop-ai/common';

// Bundled model location (ships with the app — no first-run download needed).
const BUNDLED_MODELS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'models'
);

/**
 * Deterministic test embedder: a hashing-trick vector where each token's
 * SHA-256 digest decides the vector slots it votes into. Identical text
 * always yields an identical unit vector; texts sharing tokens are near
 * each other. No network, no randomness, stable across processes and runs.
 * @param {number} [dim=64] Vector dimension (positive integer).
 * @returns {{ dim: number, embed: (texts: string[]) => Promise<number[][]> }}
 */
export function createTestEmbedder(dim = 64) {
  if (!Number.isInteger(dim) || dim <= 0) {
    throw new Error('dim must be a positive integer');
  }
  return {
    dim,
    async embed(texts) {
      if (!Array.isArray(texts)) {
        throw new Error('texts must be an array of strings');
      }
      return texts.map((t) => embedTestText(String(t), dim));
    },
  };
}

/** Hash one text into a unit-length float vector (see createTestEmbedder). */
function embedTestText(text, dim) {
  const vec = new Float64Array(dim);
  // Token votes: each token's SHA-256 digest selects 8 slots with +/- signs.
  const tokens = text.toLowerCase().match(/[a-z0-9_]{2,}/g) || [];
  for (const token of tokens) {
    const digest = crypto.createHash('sha256').update(token, 'utf8').digest();
    for (let j = 0; j < 8; j++) {
      const idx = (digest[2 * j] * 256 + digest[2 * j + 1]) % dim;
      const sign = digest[16 + j] & 1 ? 1 : -1;
      vec[idx] += sign;
    }
  }
  // Global signal: the full text's own digest seeds 4 extra votes so exact
  // matches outrank token-soup matches.
  const whole = crypto.createHash('sha256').update(text, 'utf8').digest();
  for (let j = 0; j < 4; j++) {
    const idx = (whole[2 * j] * 256 + whole[2 * j + 1]) % dim;
    vec[idx] += whole[16 + j] & 1 ? 3 : -3;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm === 0) {
    // Empty text: deterministic unit vector rather than NaN.
    const out = new Array(dim).fill(0);
    out[0] = 1;
    return out;
  }
  const out = new Array(dim);
  for (let i = 0; i < dim; i++) out[i] = vec[i] / norm;
  return out;
}

/**
 * Local transformers.js embedder (Xenova/all-MiniLM-L6-v2, 384 dims).
 * Constructing is cheap and offline-safe: nothing is downloaded until the
 * first embed() call. The first embed() downloads the model (~90MB) into
 * cacheDir and caches it there; afterwards embed() makes zero network calls.
 * If the model cannot be downloaded or loaded (e.g. no network on first
 * run), embed() throws a clear Error explaining the situation.
 * @param {{ model?: string, cacheDir?: string }} [opts]
 * @returns {{ model: string, cacheDir: string, dim: 384, embed: (texts: string[]) => Promise<number[][]> }}
 */
export function createTransformersEmbedder({ model = 'Xenova/all-MiniLM-L6-v2', cacheDir } = {}) {
  const dir = cacheDir || path.join(getDropAiDataDir(), 'models');
  let extractorPromise = null;

  const loadExtractor = () => {
    if (!extractorPromise) {
      extractorPromise = (async () => {
        const { pipeline, env } = await import('@xenova/transformers');
        // Prefer the bundled model (ships with the app) — no network needed.
        // Falls back to downloading on first run if the bundle is missing.
        const bundledModelPath = path.join(BUNDLED_MODELS_DIR, model);
        const hasBundledModel = (() => {
          try {
            fs.accessSync(path.join(bundledModelPath, 'config.json'));
            // Need at least one ONNX file (quantized preferred, full as fallback)
            const onnxDir = path.join(bundledModelPath, 'onnx');
            const hasQuantized = (() => { try { fs.accessSync(path.join(onnxDir, 'model_quantized.onnx')); return true; } catch { return false; } })();
            const hasFull = (() => { try { fs.accessSync(path.join(onnxDir, 'model.onnx')); return true; } catch { return false; } })();
            return hasQuantized || hasFull;
          } catch {
            return false;
          }
        })();
        if (hasBundledModel) {
          env.allowLocalModels = true;
          // transformers.js pathJoin() uses forward slashes; on Windows a
          // backslash path + forward-slash join = mixed separators which
          // breaks local file resolution. Normalize to forward slashes.
          env.localModelPath = BUNDLED_MODELS_DIR.split(path.sep).join('/') + '/';
          // Never hit the network when a bundled model exists — a blocked
          // fetch surfaces as the cryptic "terminated" error.
          env.allowRemoteModels = false;
        } else {
          // Keep everything in our private dir; never fall back to the CWD.
          env.cacheDir = dir;
          env.allowLocalModels = false;
        }
        try {
          return await pipeline('feature-extraction', model);
        } catch (err) {
          throw new Error(
            `Drop AI could not load the embedding model "${model}". ` +
              (hasBundledModel
                ? `The bundled model at ${bundledModelPath} failed to load. `
                : `The first run needs one network connection to download it (~90MB) into ${dir}. ` +
                  `Check your connection and try again. `) +
              `Original error: ${err && err.message ? err.message : String(err)}`
          );
        }
      })();
    }
    return extractorPromise;
  };

  return {
    model,
    cacheDir: dir,
    dim: 384,
    async embed(texts) {
      if (!Array.isArray(texts)) {
        throw new Error('texts must be an array of strings');
      }
      const extractor = await loadExtractor();
      const output = await extractor(texts.map(String), { pooling: 'mean', normalize: true });
      return output.tolist();
    },
  };
}
