// Drop AI — CEP panel asset-fetch bridge.
// Copyright by Dork Industry.
//
// Bridges the CEP panel (which can only do file I/O via ExtendScript) with
// the launcher's Node side for on-demand remote-asset downloads, mirroring
// the b-roll request/response pattern in panel-sync.js:
//
//   asset-fetch-request.json  -> panel writes { assetId, requestedAt }
//                                launcher consumes + downloads via the
//                                storage manager (progress below)
//   asset-fetch-progress.json <- launcher writes { assetId, state,
//                                downloadedBytes, totalBytes, percent,
//                                updatedAt } while downloading
//   asset-fetch-result.json   <- launcher writes { assetId, ok, localPath?,
//                                error?, completedAt }
//
// The panel polls the progress + result files; the launcher resolves cache
// hits without downloading, so a cached asset completes in ~one poll cycle.

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const POLL_MS = 2000;
const PROGRESS_THROTTLE_MS = 250;

function panelDir(dataDir) {
  const dir = path.join(dataDir, 'panel');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(filePath, obj) {
  writeFileSync(filePath, JSON.stringify(obj), 'utf8');
}

/**
 * Watch for panel asset-fetch requests and fulfill them through the
 * storage manager (download with progress → local cache → result file).
 *
 * @param {string} dataDir Drop AI data dir
 * @param {() => Promise<{ manager: object, store: object }>} getDeps
 *   resolves the storage manager and the asset store (for assetId lookup)
 * @param {{ append(section: string, msg: string): void }} [logger]
 * @returns {() => void} stop function
 */
export function watchAssetFetchRequests(dataDir, getDeps, logger) {
  const dir = panelDir(dataDir);
  const reqPath = path.join(dir, 'asset-fetch-request.json');
  const progressPath = path.join(dir, 'asset-fetch-progress.json');
  const resPath = path.join(dir, 'asset-fetch-result.json');
  let busy = false;
  let pending = null; // latest request received while busy

  const poll = async () => {
    if (!existsSync(reqPath)) return;
    const req = readJson(reqPath);
    // Consume immediately so we never reprocess.
    try { unlinkSync(reqPath); } catch { /* ignore */ }
    if (!req || typeof req.assetId !== 'string' || req.assetId.length === 0) {
      logger?.append('asset-fetch', 'ignored malformed fetch request (missing assetId)');
      return;
    }
    if (busy) {
      pending = req; // latest wins
      writeJson(progressPath, {
        assetId: req.assetId,
        state: 'queued',
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        updatedAt: Date.now(),
      });
      return;
    }
    busy = true;
    try {
      await fulfill(req);
    } finally {
      busy = false;
      if (pending) {
        const next = pending;
        pending = null;
        busy = true;
        try {
          await fulfill(next);
        } finally {
          busy = false;
        }
      }
    }
  };

  async function fulfill(req) {
    const { assetId } = req;
    try { unlinkSync(resPath); } catch { /* ignore stale result */ }
    let manager;
    let store;
    try {
      ({ manager, store } = await getDeps());
    } catch (err) {
      writeJson(resPath, { assetId, ok: false, error: `storage unavailable: ${err.message}`, completedAt: Date.now() });
      logger?.append('asset-fetch', `fetch ${assetId}: storage unavailable (${err.message})`);
      return;
    }
    if (!manager || !store) {
      writeJson(resPath, { assetId, ok: false, error: 'storage unavailable — launcher is running local-only', completedAt: Date.now() });
      logger?.append('asset-fetch', `fetch ${assetId}: storage manager unavailable`);
      return;
    }
    let asset = null;
    try {
      asset = store.get(assetId);
    } catch (err) {
      writeJson(resPath, { assetId, ok: false, error: `asset lookup failed: ${err.message}`, completedAt: Date.now() });
      return;
    }
    if (!asset) {
      writeJson(resPath, { assetId, ok: false, error: `unknown asset id: ${assetId}`, completedAt: Date.now() });
      logger?.append('asset-fetch', `fetch ${assetId}: unknown asset id`);
      return;
    }

    logger?.append('asset-fetch', `fetch ${assetId} (${asset.name || 'unnamed'}): resolving…`);
    let lastWrite = 0;
    const onProgress = (p) => {
      const now = Date.now();
      const done = p.percent === 100 || p.cached === true;
      if (!done && now - lastWrite < PROGRESS_THROTTLE_MS) return;
      lastWrite = now;
      writeJson(progressPath, {
        assetId,
        state: p.cached ? 'cached' : 'downloading',
        downloadedBytes: p.downloadedBytes ?? 0,
        totalBytes: p.totalBytes ?? null,
        percent: p.percent ?? null,
        updatedAt: now,
      });
    };

    try {
      const localPath = await manager.ensureLocal(asset, { onProgress });
      onProgress({ downloadedBytes: 1, totalBytes: 1, percent: 100 });
      writeJson(resPath, { assetId, ok: true, localPath, completedAt: Date.now() });
      logger?.append('asset-fetch', `fetch ${assetId}: ready at ${localPath}`);
    } catch (err) {
      writeJson(resPath, { assetId, ok: false, error: err.message, completedAt: Date.now() });
      logger?.append('asset-fetch', `fetch ${assetId} failed: ${err.message}`);
    }
  }

  const timer = setInterval(poll, POLL_MS);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}
