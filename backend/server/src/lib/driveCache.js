// Drop AI — Drive download cache (LRU, size-capped).
// Copyright by Dork Industry.
//
// Problem: proxying every Drive download through the server means N users =
// N Drive fetches = bandwidth bottleneck + Google throttling.
// Fix: cache Drive files on local disk. First user triggers one Drive fetch;
// everyone after gets the cached copy. LRU eviction keeps the disk bounded:
// when the cache exceeds maxSizeMB (Setting 'driveCacheMaxMb', default 10240),
// the least-recently-downloaded files are deleted first.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getSetting } from '../models/Setting.js';

const CACHE_DIR = path.join(config.uploadDir, '..', 'drive-cache');
const INDEX_FILE = path.join(CACHE_DIR, 'index.json');
const DEFAULT_MAX_MB = 10240; // 10 GB

function cacheKey(storageKey) {
  return crypto.createHash('sha256').update(String(storageKey)).digest('hex');
}

async function loadIndex() {
  try {
    return JSON.parse(await fs.promises.readFile(INDEX_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveIndex(index) {
  await fs.promises.mkdir(CACHE_DIR, { recursive: true });
  await fs.promises.writeFile(INDEX_FILE, JSON.stringify(index));
}

export async function cacheMaxMb() {
  const v = await getSetting('driveCacheMaxMb', null).catch(() => null);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_MB;
}

// ---------- single-flight coalescer (the "agent") ----------
// When 1,000 users request the same uncached file in the same second, only
// ONE Drive fetch happens. Everyone else awaits the same promise.
// Drive sees 1 downloader; all 1,000 users get served from that single fetch.
const inflight = new Map();

/**
 * Get a Drive file from cache, fetching it on miss.
 * fetchFn: async () => { stream, size, mime } — streams the file from Drive.
 * Returns { filePath, size, mime, cached }.
 *
 * Coalescing: concurrent calls for the same storageKey share one fetch.
 */
export function getCachedDriveFile(storageKey, filename, fetchFn) {
  const key = cacheKey(storageKey);

  // SINGLE-FLIGHT: everything below is synchronous until the promise is
  // registered. If a fetch for this key is already running, join it.
  // This is what makes 1,000 concurrent users = 1 Drive fetch.
  if (inflight.has(key)) {
    return inflight.get(key);
  }
  const fetchPromise = doFetchCached(key, storageKey, filename, fetchFn)
    .finally(() => inflight.delete(key));
  inflight.set(key, fetchPromise);
  return fetchPromise;
}

async function doFetchCached(key, storageKey, filename, fetchFn) {
  await fs.promises.mkdir(CACHE_DIR, { recursive: true });
  const filePath = path.join(CACHE_DIR, key);
  const index = await loadIndex();
  const entry = index[key];

  // Cache hit: file exists on disk.
  if (entry) {
    try {
      await fs.promises.access(filePath);
      entry.lastAccess = Date.now();
      entry.hits = (entry.hits || 0) + 1;
      await saveIndex(index);
      return { filePath, size: entry.size, mime: entry.mime, cached: true };
    } catch {
      delete index[key]; // file vanished — treat as miss
    }
  }

  // Cache miss: fetch from Drive and store.
  return doFetch(key, filePath, storageKey, filename, fetchFn);
}

async function doFetch(key, filePath, storageKey, filename, fetchFn) {
  const { stream, size, mime } = await fetchFn();
  const tmpPath = `${filePath}.tmp`;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    stream.pipe(out);
    stream.on('error', reject);
    out.on('finish', resolve);
    out.on('error', reject);
  });
  const stat = await fs.promises.stat(tmpPath);
  await fs.promises.rename(tmpPath, filePath);

  const index = await loadIndex();
  index[key] = {
    storageKey, filename, size: stat.size, mime: mime || '',
    lastAccess: Date.now(), hits: 1, cachedAt: Date.now(),
  };
  await saveIndex(index);
  await evictIfNeeded(index);

  return { filePath, size: stat.size, mime: mime || '', cached: false };
}

/** Evict least-recently-used files until under the size cap. */
async function evictIfNeeded(index) {
  const maxBytes = (await cacheMaxMb()) * 1024 * 1024;
  const entries = Object.entries(index);
  let total = entries.reduce((s, [, e]) => s + (e.size || 0), 0);
  if (total <= maxBytes) return;

  // Oldest lastAccess first.
  entries.sort((a, b) => (a[1].lastAccess || 0) - (b[1].lastAccess || 0));
  for (const [key, entry] of entries) {
    if (total <= maxBytes) break;
    try { await fs.promises.unlink(path.join(CACHE_DIR, key)); } catch { /* gone */ }
    total -= entry.size || 0;
    delete index[key];
  }
  await saveIndex(index);
}

/** Cache stats for the admin panel. */
export async function cacheStats() {
  const index = await loadIndex();
  const entries = Object.values(index);
  return {
    files: entries.length,
    bytes: entries.reduce((s, e) => s + (e.size || 0), 0),
    maxMb: await cacheMaxMb(),
    hits: entries.reduce((s, e) => s + (e.hits || 0), 0),
  };
}

/** Clear the entire Drive cache. */
export async function clearCache() {
  const index = await loadIndex();
  for (const key of Object.keys(index)) {
    try { await fs.promises.unlink(path.join(CACHE_DIR, key)); } catch { /* gone */ }
  }
  await saveIndex({});
  return { cleared: true };
}
