// Drop AI — User Library routes (personal assets uploaded from the CEP panel).
// Copyright by Dork Industry.
import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { UserAsset } from '../models/UserAsset.js';
import { userAuth } from '../middleware/userAuth.js';
import { storeUploadedFile, inspectMogrt } from '../lib/storage.js';

export const userAssetsRouter = Router();

// All routes require a logged-in user.
userAssetsRouter.use(userAuth);

const upload = multer({
  dest: path.join(process.cwd(), 'uploads', 'tmp'),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB max
});

/** Detect asset type from filename. */
function detectType(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.mogrt') return 'mogrt';
  if (['.cube', '.3dl', '.look'].includes(ext)) return 'lut';
  if (['.mp3', '.wav', '.ogg', '.m4a', '.flac'].includes(ext)) return 'music';
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm'].includes(ext)) return 'video';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) return 'image';
  if (['.ttf', '.otf', '.woff', '.woff2'].includes(ext)) return 'font';
  if (['.prproj', '.aep'].includes(ext)) return 'project';
  return 'other';
}

function toPublic(a) {
  return {
    id: a._id.toString(),
    name: a.name,
    filename: a.filename,
    size: a.size,
    mime: a.mime,
    assetType: a.assetType,
    mogrt: a.mogrt || null,
    thumbnail: a.thumbnail || '',
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

// GET /api/user-assets — list the current user's assets.
userAssetsRouter.get('/', async (req, res, next) => {
  try {
    const assets = await UserAsset.find({ user: req.user._id })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ assets: assets.map(toPublic) });
  } catch (err) { next(err); }
});

// POST /api/user-assets/upload — upload one or more files to the user's library.
userAssetsRouter.post('/upload', upload.array('files', 20), async (req, res, next) => {
  try {
    const uploaded = [];
    for (const f of req.files || []) {
      const stored = await storeUploadedFile(f, 'user-assets');
      let mogrtInfo = null;
      if (f.originalname.toLowerCase().endsWith('.mogrt')) {
        try {
          mogrtInfo = await inspectMogrt(stored.absPath);
        } catch { /* not critical */ }
      }
      const asset = await UserAsset.create({
        user: req.user._id,
        userEmail: req.user.email || '',
        deviceMac: req.headers['x-device-mac'] || '',
        name: req.body.name || path.parse(f.originalname).name,
        filename: f.originalname,
        relPath: stored.relPath,
        size: f.size,
        mime: f.mimetype,
        assetType: detectType(f.originalname),
        mogrt: mogrtInfo,
      });
      uploaded.push(toPublic(asset.toObject()));
    }
    // Clean up tmp files.
    for (const f of req.files || []) {
      try { fs.unlinkSync(f.path); } catch { /* ignore */ }
    }
    res.status(201).json({ uploaded });
  } catch (err) { next(err); }
});

// DELETE /api/user-assets/:id — delete one of the user's assets.
userAssetsRouter.delete('/:id', async (req, res, next) => {
  try {
    const asset = await UserAsset.findOne({ _id: req.params.id, user: req.user._id });
    if (!asset) return res.status(404).json({ error: 'asset not found' });
    // Delete the file from disk.
    if (asset.relPath) {
      try {
        const { absolutePath } = await import('../lib/storage.js');
        const abs = absolutePath(asset.relPath);
        if (abs && fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch { /* ignore */ }
    }
    await asset.deleteOne();
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// Admin: GET /api/admin/user-assets — list all user uploads (for the admin panel).
export async function adminListUserAssets(req, res, next) {
  try {
    const assets = await UserAsset.find({})
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('user', 'email')
      .lean();
    res.json({
      items: assets.map((a) => ({
        ...toPublic(a),
        userEmail: a.userEmail || a.user?.email || '',
      })),
    });
  } catch (err) { next(err); }
}
