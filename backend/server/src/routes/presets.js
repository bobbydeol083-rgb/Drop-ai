// Drop AI preset library — public catalog routes (what the Electron app calls).
// Copyright by Dork Industry.
import { Router } from 'express';
import { Preset, PRESET_TYPES } from '../models/Preset.js';
import { Category } from '../models/Category.js';
import { absolutePath, publicUrl, getBackend } from '../lib/storage.js';
import fs from 'node:fs';

export const presetsRouter = Router();

function toPublic(p) {
  const cat = p.category && typeof p.category === 'object' ? p.category : null;
  return {
    id: p._id.toString(),
    name: p.name,
    slug: p.slug,
    type: p.type,
    description: p.description,
    tags: p.tags,
    filters: p.filters,
    category: cat ? { id: cat._id.toString(), name: cat.name, slug: cat.slug } : null,
    categorySlug: cat ? cat.slug : null,
    version: p.version,
    plan: p.plan,
    previewUrl: p.previewUrl,
    thumbnailUrl: p.thumbnailUrl,
    downloadCount: p.downloadCount,
    updatedAt: p.updatedAt,
    files: p.files.map((f) => ({
      filename: f.filename,
      size: f.size,
      mime: f.mime,
      meta: f.meta,
      url: publicUrl(f.relPath),
      // Storage backend info — the desktop downloads via /api/presets/:id/download
      // which resolves the backend server-side.
      ...(f.storage && f.storage.backend && f.storage.backend !== 'local'
        ? { storage: { backend: f.storage.backend, storageKey: f.storage.storageKey || f.storage.fileId || '' } }
        : {}),
    })),
  };
}

// GET /api/presets?type=music&filter=transitions&q=upbeat&page=1&limit=24
presetsRouter.get('/', async (req, res, next) => {
  try {
    const { type, filter, q } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 24));
    const where = { published: true };
    if (type) {
      if (!PRESET_TYPES.includes(type)) return res.status(400).json({ error: `unknown type: ${type}` });
      where.type = type;
    }
    if (filter) {
      // Matches the legacy free-text filter keys OR a category slug, so the
      // desktop app's filter chips keep working after the categories migration.
      const cat = await Category.findOne({ slug: String(filter).toLowerCase().trim() }).select('_id').lean();
      const orClauses = [{ filters: filter }];
      if (cat) {
        orClauses.push({ category: cat._id });
        // If this is a parent category, also include all children's presets.
        const children = await Category.find({ parent: cat._id }).select('_id').lean();
        for (const ch of children) orClauses.push({ category: ch._id });
      }
      where.$and = [...(where.$and || []), { $or: orClauses }];
    }
    if (q) {
      const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      (where.$and = where.$and || []).push({ $or: [{ name: rx }, { description: rx }, { tags: rx }] });
    }
    // Duplicate filter: ?duplicates=only (show only duplicates), ?duplicates=hide (hide duplicates)
    const dupFilter = String(req.query.duplicates || '').toLowerCase();
    if (dupFilter === 'only') {
      (where.$and = where.$and || []).push({ tags: 'duplicate' });
    } else if (dupFilter === 'hide') {
      (where.$and = where.$and || []).push({ tags: { $ne: 'duplicate' } });
    }
    const [items, total] = await Promise.all([
      Preset.find(where).populate('category', 'name slug').sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit),
      Preset.countDocuments(where),
    ]);
    res.json({ items: items.map(toPublic), page, limit, total });
  } catch (err) { next(err); }
});

// GET /api/presets/:id  (id or slug)
presetsRouter.get('/:id', async (req, res, next) => {
  try {
    const p = await Preset.findOne({
      $or: [{ _id: req.params.id.match(/^[0-9a-f]{24}$/i) ? req.params.id : null }, { slug: req.params.id }],
      published: true,
    }).populate('category', 'name slug');
    if (!p) return res.status(404).json({ error: 'preset not found' });
    res.json(toPublic(p));
  } catch (err) { next(err); }
});

// GET /api/presets/:id/download?file=<relPath>
// Streams the file and bumps the download counter.
//
// Backend strategy (scales with users):
//   local → stream from disk (unchanged)
//   s3    → 302 redirect to a signed S3 URL — the user downloads STRAIGHT
//           from S3, the server does zero work, scales forever
//   drive → LRU disk cache — first user triggers one Drive fetch, everyone
//           after gets the cached copy; least-downloaded files auto-evict
//           when the cache hits its size cap (Settings → Storage)
//
// Subscription enforcement plugs in here later (check license vs preset.plan).
presetsRouter.get('/:id/download', async (req, res, next) => {
  try {
    const p = await Preset.findOne({ _id: req.params.id, published: true });
    if (!p) return res.status(404).json({ error: 'preset not found' });
    const rel = String(req.query.file || p.files[0]?.relPath || p.files[0]?.storage?.storageKey || '');
    const f = p.files.find((x) => x.relPath === rel || x.storage?.storageKey === rel || x.storage?.fileId === rel);
    if (!f) return res.status(404).json({ error: 'file not found' });
    const backendName = f.storage?.backend || 'local';
    const storageKey = f.storage?.storageKey || f.storage?.fileId || f.relPath;
    // The agent knows who requested: resolve the user from their login token
    // (desktop sends x-user-token). Anonymous downloads log with user=null.
    let dlUser = null;
    const token = req.headers['x-user-token'];
    if (token) {
      try {
        const { verifyUserToken } = await import('../lib/tokens.js');
        const payload = verifyUserToken(String(token));
        const { User } = await import('../models/User.js');
        dlUser = await User.findById(payload.sub).select('_id email').lean();
      } catch { /* invalid token — treat as anonymous */ }
    }
    // Count unique downloaders, not total attempts (retries don't inflate the count).
    const downloaderId = dlUser ? `user:${dlUser._id}` : `ip:${req.headers['x-device-mac'] || 'anon'}`;
    await Preset.updateOne(
      { _id: p._id, downloadedBy: { $ne: downloaderId } },
      { $inc: { downloadCount: 1 }, $push: { downloadedBy: downloaderId } }
    );
    const { DownloadLog } = await import('../models/DownloadLog.js');
    const { clientIp } = await import('../middleware/blockCheck.js');
    const logDownload = (bytes, cached) => {
      DownloadLog.create({
        user: dlUser?._id || null,
        email: dlUser?.email || '',
        preset: p._id,
        presetName: p.name,
        filename: f.filename,
        backend: backendName,
        bytes, cached,
        ip: clientIp(req),
      }).catch(() => {}); // logging never blocks the download
    };

    if (backendName === 'local') {
      const abs = absolutePath(f.storage?.storageKey || f.relPath);
      if (!fs.existsSync(abs)) return res.status(404).json({ error: 'file missing on server' });
      logDownload(f.size, false);
      return res.download(abs, f.filename);
    }

    if (backendName === 's3') {
      // Redirect — the desktop follows it and downloads directly from S3.
      const backend = getBackend('s3');
      const url = await backend.url(storageKey);
      logDownload(f.size, false);
      return res.redirect(302, url);
    }

    if (backendName === 'drive') {
      // LRU-cached + single-flight — one Drive fetch serves unlimited users.
      const { getCachedDriveFile } = await import('../lib/driveCache.js');
      const backend = getBackend('drive');
      const driveAccount = f.storage?.driveAccount ?? null;
      const cacheKey = driveAccount != null ? `${driveAccount}:${storageKey}` : storageKey;
      const { filePath, size, mime, cached } = await getCachedDriveFile(
        cacheKey, f.filename,
        () => backend.get(storageKey, { account: driveAccount })
      );
      logDownload(size, cached);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(f.filename)}"`);
      if (mime || f.mime) res.setHeader('Content-Type', mime || f.mime);
      if (size) res.setHeader('Content-Length', size);
      return fs.createReadStream(filePath).pipe(res);
    }

    return res.status(400).json({ error: `unknown storage backend: ${backendName}` });
  } catch (err) { next(err); }
});

// GET /api/presets/meta/types
presetsRouter.get('/meta/types', (_req, res) => res.json({ types: PRESET_TYPES }));
