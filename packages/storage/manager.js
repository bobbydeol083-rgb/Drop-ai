// Drop AI — storage manager: picks the backend per asset and guarantees a
// local file path for the place pipeline.
// Copyright by Dork Industry.
//
// `ensureLocal(asset)` is the single entry point:
//   - local assets (no `storage` field, or `storage.backend === 'local'`):
//     the manifest path is validated and returned — behavior identical to
//     before this package existed.
//   - Drive assets (`storage.backend === 'gdrive'`): downloaded on demand
//     with progress into <dataDir>/assets/cache/gdrive/<fileId>.<md5>.<ext>.
//     The checksum in the file name invalidates the cache automatically when
//     the Drive file changes; a second ensureLocal() for an unchanged file
//     is a cache hit (no download).

import fs from 'node:fs';
import path from 'node:path';
import { LocalBackend, GoogleDriveBackend } from './backends.js';
import { STORAGE_BACKENDS, loadStorageConfig, isStorageConfigError } from './config.js';
import * as dropAiCommon from '@drop-ai/common';

/** Cache root (relative to dataDir) for downloaded remote assets. */
export const STORAGE_CACHE_ROOT = path.join('assets', 'cache');

/** True when the asset lives on a remote backend (needs download). */
export function isRemoteAsset(asset) {
  return !!asset && !!asset.storage && asset.storage.backend !== 'local';
}

/** Storage errors with a machine-readable code. */
export function storageError(code, message) {
  return Object.assign(new Error(message), { code });
}

function resolveDataDir(explicit) {
  if (explicit) return path.resolve(explicit);
  if (typeof dropAiCommon.getDropAiDataDir === 'function') {
    return dropAiCommon.getDropAiDataDir();
  }
  const env = process.env.DORK_DROP_AI_DATA_DIR;
  if (env && env.trim().length > 0) return path.resolve(env.trim());
  throw storageError(
    'STORAGE_CONFIG',
    '@drop-ai/common does not export getDropAiDataDir() yet and DORK_DROP_AI_DATA_DIR is not set — ' +
      'pass an explicit dataDir to createStorageManager()'
  );
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort: the mkdir mode already applied on creation.
    }
  }
}

/** Keep only [A-Za-z0-9._-] so cache names are filesystem-safe. */
function safeSegment(s, fallback) {
  const clean = String(s ?? '').replace(/[^A-Za-z0-9._-]/g, '');
  return clean.length > 0 ? clean : fallback;
}

/**
 * Create a storage manager.
 *
 * @param {{ config?: object, dataDir?: string, httpRequest?: function }} [opts]
 *   - config: from loadStorageConfig(); loaded automatically when omitted.
 *   - httpRequest: injected HTTP adapter for the Drive backend (tests).
 */
export function createStorageManager({ config, dataDir, httpRequest } = {}) {
  const resolvedDir = resolveDataDir(dataDir ?? config?.dataDir);
  const cfg = config ?? loadStorageConfig({ dataDir: resolvedDir });
  if (!STORAGE_BACKENDS.includes(cfg.backend)) {
    throw storageError(
      'STORAGE_CONFIG',
      `unknown storage backend "${cfg.backend}" — expected one of: ${STORAGE_BACKENDS.join(', ')}`
    );
  }

  const backends = {
    local: new LocalBackend(),
    gdrive: new GoogleDriveBackend({ ...(cfg.gdrive || {}), httpRequest }),
  };

  function cacheDirFor(backendName) {
    const dir = path.join(resolvedDir, STORAGE_CACHE_ROOT, backendName);
    ensurePrivateDir(dir);
    return dir;
  }

  /** Remove stale cached variants of the same fileId (checksum changed). */
  function pruneStaleCache(dir, fileId, keepName) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(`${fileId}.`) && name !== keepName && !name.endsWith('.part')) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch {
          // Best effort.
        }
      }
    }
  }

  return {
    /** The resolved config and data dir (no secrets exposed). */
    get config() {
      return { backend: cfg.backend, dataDir: resolvedDir };
    },

    /** Get a backend instance by name; throws on unknown names. */
    getBackend(name) {
      const b = backends[name];
      if (!b) {
        throw storageError(
          'STORAGE_UNKNOWN_BACKEND',
          `unknown storage backend "${name}" — expected one of: ${STORAGE_BACKENDS.join(', ')}`
        );
      }
      return b;
    },

    /** Which backend an asset resolves to ('local' when no storage field). */
    backendFor(asset) {
      const name = (asset && asset.storage && asset.storage.backend) || 'local';
      return this.getBackend(name).name;
    },

    /**
     * Guarantee a local file path for an asset.
     *
     * Local assets: validates the manifest path exists and returns it.
     * Drive assets: downloads (with progress) into the local cache and
     * returns the cached path; cache hits return immediately.
     *
     * @param {object} asset manifest asset (needs `path` and/or `storage`)
     * @param {{ onProgress?: function, signal?: AbortSignal }} [opts]
     * @returns {Promise<string>} absolute local file path
     */
    async ensureLocal(asset, { onProgress, signal } = {}) {
      if (!asset || typeof asset !== 'object') {
        throw storageError('STORAGE_BAD_ASSET', 'ensureLocal requires an asset object');
      }
      const backendName = this.backendFor(asset);
      const backend = this.getBackend(backendName);

      if (backendName === 'local') {
        if (!asset.path) {
          throw storageError(
            'STORAGE_NO_PATH',
            `asset "${asset.name || asset.id || 'unknown'}" has no local path and no remote storage reference`
          );
        }
        const { path: localPath } = await backend.download(
          { path: asset.path },
          { onProgress, signal }
        );
        return localPath;
      }

      // Remote backend (gdrive): resolve + cache.
      const storage = asset.storage || {};
      if (!backend.isAvailable()) {
        throw storageError(
          'STORAGE_NOT_CONFIGURED',
          `asset "${asset.name || asset.id || 'unknown'}" lives on Google Drive, but Drive storage is not configured — ` +
            'see docs/STORAGE.md (run scripts/gdrive-auth.js or set DROP_AI_GDRIVE_* env vars)'
        );
      }
      const meta = await backend.metadata({ fileId: storage.fileId });
      const ext = path.extname(meta.name || '') || '';
      const checksumSlice = meta.checksum ? safeSegment(meta.checksum.slice(0, 16), 'nocheck') : 'nocheck';
      const fileName = `${safeSegment(meta.fileId, 'file')}.${checksumSlice}${safeSegment(ext, '')}`;
      const dir = cacheDirFor(backendName);
      const destPath = path.join(dir, fileName);

      if (fs.existsSync(destPath)) {
        if (typeof onProgress === 'function') {
          onProgress({
            downloadedBytes: meta.size,
            totalBytes: meta.size,
            percent: 100,
            cached: true,
          });
        }
        pruneStaleCache(dir, safeSegment(meta.fileId, 'file'), fileName);
        return destPath;
      }

      pruneStaleCache(dir, safeSegment(meta.fileId, 'file'), fileName);
      const { path: downloaded } = await backend.download(
        { fileId: storage.fileId },
        { destPath, onProgress, signal }
      );
      return downloaded;
    },
  };
}

export { isStorageConfigError };
