// Drop AI — asset manifest store: MOGRT templates, LUTs, and B-roll library.
// Copyright by Dork Industry.
//
// A tiny JSON manifest (0600) mapping stable asset ids to files on disk, with
// weighted keyword/tag search. The manifest directory helpers
// (getDropAiDataDir/getAssetsDir) live in @drop-ai/common and are landing via
// a parallel worker: they are resolved lazily here so this package loads and
// runs with explicit `dataDir` (or DORK_DROP_AI_DATA_DIR) even before they
// exist, and defers to them the moment they are available.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePath } from '@drop-ai/common';
import * as dropAiCommon from '@drop-ai/common';

/** Asset types and the file extensions each type accepts. `other` accepts anything. */
export const ASSET_TYPES = ['mogrt', 'lut', 'broll', 'audio', 'video', 'captions', 'aep', 'other'];

/** Storage backends an asset's bytes can live on. 'local' = manifest path. */
export const ASSET_STORAGE_BACKENDS = ['local', 'gdrive'];

const EXTENSIONS_BY_TYPE = {
  mogrt: ['.mogrt'],
  lut: ['.cube'],
  broll: ['.mp4', '.mov', '.m4v', '.avi', '.mkv'],
  audio: ['.mp3', '.wav', '.aac', '.m4a', '.flac', '.ogg'],
  video: ['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm'],
  captions: ['.srt', '.vtt'],
  // After Effects project files: catalogued for reference, never placeable
  // on a Premiere timeline (see deriveAssetHosts — 'aep' gets no hosts).
  aep: ['.aep'],
  other: null,
};

/**
 * Detect the asset type for a file path from its extension.
 * Returns the type string, or null when no known type matches (callers
 * typically fall back to 'other').
 */
export function detectAssetType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!ext) return null;
  for (const [type, exts] of Object.entries(EXTENSIONS_BY_TYPE)) {
    if (Array.isArray(exts) && exts.includes(ext)) return type;
  }
  return null;
}

/**
 * Resolve the data directory. Explicit `dataDir` wins; otherwise the
 * @drop-ai/common helper is used when available, falling back to
 * DORK_DROP_AI_DATA_DIR. Throws a clear error when neither is available.
 * @param {string|undefined} explicit
 * @returns {string} absolute directory path
 */
function resolveDataDir(explicit) {
  if (explicit) return path.resolve(explicit);
  if (typeof dropAiCommon.getDropAiDataDir === 'function') {
    return dropAiCommon.getDropAiDataDir();
  }
  const env = process.env.DORK_DROP_AI_DATA_DIR;
  if (env && env.trim().length > 0) return path.resolve(env.trim());
  throw new Error(
    '@drop-ai/common does not export getDropAiDataDir() yet and DORK_DROP_AI_DATA_DIR is not set — ' +
      'pass an explicit dataDir to createAssetStore()'
  );
}

/**
 * Resolve the manifest file path. With an explicit `dataDir` the manifest
 * lives directly inside it (test isolation); otherwise it lives at
 * join(getAssetsDir(), 'assets-manifest.json') per the package contract.
 * @param {string|undefined} explicitDataDir
 * @returns {string} absolute manifest file path
 */
function resolveManifestPath(explicitDataDir) {
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'assets-manifest.json');
  }
  if (typeof dropAiCommon.getAssetsDir === 'function') {
    return path.join(dropAiCommon.getAssetsDir(), 'assets-manifest.json');
  }
  // Helpers not landed yet: keep the manifest under the data dir's assets/
  // subfolder so the on-disk layout still matches the contract.
  return path.join(resolveDataDir(undefined), 'assets', 'assets-manifest.json');
}

/** Ensure a directory exists with 0700 permissions (private app data). */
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

/** Write the manifest atomically-ish with 0600 permissions. */
function writeManifest(manifestPath, assets) {
  const data = JSON.stringify(assets, null, 2) + '\n';
  fs.writeFileSync(manifestPath, data, { mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(manifestPath, 0o600);
  }
}

/** Read the manifest; returns [] when it does not exist yet. */
function readManifest(manifestPath) {
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

/** Mark an error as an asset-validation error (surfaced as a tool-call error). */
function validationError(message) {
  return Object.assign(new Error(message), { code: 'ASSET_VALIDATION' });
}

/**
 * Normalize the optional `storage` descriptor for a remote-backed asset.
 * Returns null for local assets. For remote backends (e.g. 'gdrive')
 * requires a fileId and keeps the Drive metadata the catalog stores.
 */
function normalizeStorage(storage) {
  if (storage === null || storage === undefined) return null;
  if (typeof storage !== 'object' || Array.isArray(storage)) {
    throw validationError('asset storage must be an object like { backend: "gdrive", fileId: "..." }');
  }
  const backend = String(storage.backend ?? 'local').trim();
  if (!ASSET_STORAGE_BACKENDS.includes(backend)) {
    throw validationError(
      `unknown asset storage backend "${backend}" — expected one of: ${ASSET_STORAGE_BACKENDS.join(', ')}`
    );
  }
  if (backend === 'local') return null;
  const fileId = String(storage.fileId ?? '').trim();
  if (fileId.length === 0) {
    throw validationError(`asset storage backend "${backend}" requires a fileId`);
  }
  const out = { backend, fileId };
  for (const key of ['fileName', 'mimeType', 'checksum']) {
    if (typeof storage[key] === 'string' && storage[key].length > 0) out[key] = storage[key];
  }
  if (Number.isFinite(Number(storage.size)) && Number(storage.size) >= 0) {
    out.size = Number(storage.size);
  }
  return out;
}

/** True when the error was raised by asset argument validation. */
export function isAssetValidationError(err) {
  return !!err && err.code === 'ASSET_VALIDATION';
}

function validateType(type) {
  if (!ASSET_TYPES.includes(type)) {
    throw validationError(
      `unknown asset type "${type}" — expected one of: ${ASSET_TYPES.join(', ')}`
    );
  }
}

function validateExtension(assetPath, type) {
  const allowed = EXTENSIONS_BY_TYPE[type];
  if (!allowed) return; // 'other' accepts anything
  const ext = path.extname(assetPath).toLowerCase();
  if (!allowed.includes(ext)) {
    throw validationError(
      `asset type "${type}" requires one of: ${allowed.join(', ')} (got "${ext || '(no extension)'}")`
    );
  }
}

function newId() {
  return `a_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Create an asset store bound to a manifest file.
 *
 * Asset schema: `{ id, code, name, type, category, path, thumbnail, tags, description, addedAt, seq, storage }`.
 * `id` is `a_` + 12 hex chars. `code` is a human-readable unique code like "TRANS-001".
 * `category` is a dynamic user-defined category (e.g., "Transitions", "Caption Styles").
 * `thumbnail` is an optional path to a GIF preview. `path` is stored as an absolute
 * normalized path for local assets, or `null` for remote-backed assets (Drive).
 * `storage` is `null` for local assets or `{ backend: 'gdrive', fileId, fileName?,
 * mimeType?, size?, checksum? }` for remote ones — see @drop-ai/storage.
 * `seq` is a monotonic per-store sequence number that breaks ties when
 * two assets share the same `addedAt` millisecond. `list()` returns newest first.
 *
 * @param {{ dataDir?: string }} [opts]
 * @returns {{ ready(): Promise<void>, add(opts: {path?: string, type: string, name?: string, code?: string, category?: string, thumbnail?: string, tags?: string[], description?: string, storage?: object}): object,
 *   get(id: string): object|undefined, getByCode(code: string): object|undefined, list(): object[],
 *   listCategories(): string[], remove(id: string): boolean,
 *   search(query: string, opts?: { topK?: number }): object[], resolve(queryOrId: string): object|null,
 *   manifestPath: string }}
 */
export function createAssetStore({ dataDir } = {}) {
  const manifestPath = resolveManifestPath(dataDir);
  let assets = null; // loaded lazily by ready()
  let nextSeq = 1;

  function ensureLoaded() {
    if (assets === null) {
      throw new Error('asset store is not ready — call ready() first');
    }
  }

  /** Generate a unique human-readable code like "TRANS-001". */
  function newCode(type, category) {
    const prefix = (category || type || 'AST').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5) || 'AST';
    let n = 1;
    const existing = new Set(assets.map((a) => a.code));
    while (existing.has(`${prefix}-${String(n).padStart(3, '0')}`)) n++;
    return `${prefix}-${String(n).padStart(3, '0')}`;
  }

  return {
    manifestPath,

    /** Create the manifest directory and load (or initialize) the manifest. */
    async ready() {
      ensurePrivateDir(path.dirname(manifestPath));
      assets = readManifest(manifestPath);
      // Resume the monotonic sequence past any records written earlier
      // (records predating `seq` count as 0).
      for (const a of assets) {
        if (Number.isInteger(a.seq) && a.seq >= nextSeq) nextSeq = a.seq + 1;
        // Backfill missing fields on old records
        if (!a.code) a.code = newCode(a.type, a.category);
        if (!a.category) a.category = a.type.charAt(0).toUpperCase() + a.type.slice(1);
        if (!a.thumbnail) a.thumbnail = null;
        if (!('storage' in a)) a.storage = null;
      }
    },

    /**
     * Add a file to the manifest. Local assets: validates that the file
     * exists and that its extension matches the asset type. Remote assets
     * (storage.backend !== 'local'): no local file is required — `path` is
     * stored as null and the extension check runs against the remote
     * fileName/name. Returns the stored asset.
     */
    add({ path: assetPath, type, name, code, category, thumbnail, tags = [], description = '', storage = null }) {
      ensureLoaded();
      validateType(type);
      const st = normalizeStorage(storage);
      const remote = st !== null;
      let abs = null;
      if (remote) {
        // Extension check against the remote file name (falls back to the
        // display name, then the file id).
        validateExtension(String(st.fileName || name || st.fileId), type);
      } else {
        try {
          abs = normalizePath(assetPath);
        } catch (err) {
          throw validationError(`invalid asset path: ${err.message}`);
        }
        if (!fs.existsSync(abs)) {
          throw validationError(`asset file not found: ${abs}`);
        }
        validateExtension(abs, type);
      }
      const cat = typeof category === 'string' && category.length > 0
        ? category
        : type.charAt(0).toUpperCase() + type.slice(1);
      const defaultName = remote
        ? st.fileName || st.fileId
        : path.basename(abs);
      const asset = {
        id: newId(),
        code: typeof code === 'string' && code.length > 0 ? code : newCode(type, cat),
        name: typeof name === 'string' && name.length > 0 ? name : defaultName,
        type,
        category: cat,
        path: abs,
        thumbnail: typeof thumbnail === 'string' && thumbnail.length > 0 ? thumbnail : null,
        tags: Array.isArray(tags) ? tags.map((t) => String(t)) : [],
        description: String(description ?? ''),
        storage: st,
        addedAt: new Date().toISOString(),
        seq: nextSeq++,
      };
      assets.push(asset);
      writeManifest(manifestPath, assets);
      return { ...asset };
    },

    /** Get an asset by id. */
    get(id) {
      ensureLoaded();
      const found = assets.find((a) => a.id === id);
      return found ? { ...found } : undefined;
    },

    /** Get an asset by its unique human-readable code. */
    getByCode(code) {
      ensureLoaded();
      const found = assets.find((a) => a.code === code);
      return found ? { ...found } : undefined;
    },

    /** List all assets, newest first (seq breaks same-millisecond ties). */
    list() {
      ensureLoaded();
      return [...assets]
        .sort(
          (a, b) =>
            (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : 0) ||
            (b.seq ?? 0) - (a.seq ?? 0)
        )
        .map((a) => ({ ...a }));
    },

    /** List all distinct categories, sorted alphabetically. */
    listCategories() {
      ensureLoaded();
      const cats = new Set(assets.map((a) => a.category).filter(Boolean));
      return [...cats].sort();
    },

    /** Remove an asset by id. Returns true when an asset was removed. */
    remove(id) {
      ensureLoaded();
      const idx = assets.findIndex((a) => a.id === id);
      if (idx === -1) return false;
      assets.splice(idx, 1);
      writeManifest(manifestPath, assets);
      return true;
    },

    /**
     * Case-insensitive keyword search over name (weight 2), tags (weight 3
     * each) and description (weight 1). Ranked by score desc, newest first
     * on ties. Empty query returns [].
     */
    search(query, { topK = 10 } = {}) {
      ensureLoaded();
      const q = String(query ?? '').trim().toLowerCase();
      if (q.length === 0) return [];
      const tokens = q.split(/\s+/);
      const scored = [];
      for (const a of assets) {
        let score = 0;
        const name = String(a.name).toLowerCase();
        const desc = String(a.description).toLowerCase();
        const tags = a.tags.map((t) => String(t).toLowerCase());
        for (const tok of tokens) {
          if (name.includes(tok)) score += 2;
          for (const tag of tags) {
            if (tag.includes(tok)) score += 3;
          }
          if (desc.includes(tok)) score += 1;
        }
        if (score > 0) {
          scored.push({ asset: { ...a }, score, addedAt: a.addedAt, seq: a.seq ?? 0 });
        }
      }
      scored.sort(
        (x, y) =>
          y.score - x.score ||
          (x.addedAt < y.addedAt ? 1 : x.addedAt > y.addedAt ? -1 : 0) ||
          y.seq - x.seq
      );
      return scored.slice(0, topK).map((s) => s.asset);
    },

    /**
     * Resolve an id, code, or search query to an asset: exact id match first,
     * then exact code match, then the top search hit, else null.
     */
    resolve(queryOrId) {
      ensureLoaded();
      const q = String(queryOrId ?? '');
      const byId = this.get(q);
      if (byId) return byId;
      const byCode = this.getByCode(q);
      if (byCode) return byCode;
      const hits = this.search(q, { topK: 1 });
      return hits.length > 0 ? hits[0] : null;
    },
  };
}
