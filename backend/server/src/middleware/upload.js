// Drop AI preset library — upload middleware (multer, disk storage).
// Copyright by Dork Industry.
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { config } from '../config.js';

fs.mkdirSync(config.uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, config.uploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
  },
});

const ALLOWED_EXT = new Set([
  '.mp3', '.wav', '.ogg', '.flac', '.m4a',          // music
  '.cube',                                          // lut
  '.ttf', '.otf', '.woff', '.woff2',                // fonts
  '.mogrt',                                         // motion graphics
  '.json',                                          // caption-style / effect configs
  '.zip',                                           // packs
  '.png', '.jpg', '.jpeg', '.webp', '.gif',          // thumbnails / previews
  '.mp4', '.webm',                                  // video previews
]);

function fileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    // Tag a 4xx status: otherwise the generic error handler masks this as a
    // cryptic 500 "internal error" and the boss can't tell the file type is
    // the problem (his packs contain .aep files).
    const err = new Error(`file type not allowed: ${ext || '(no extension)'}`);
    err.status = 400;
    return cb(err);
  }
  cb(null, true);
}

export const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: config.maxFileMb * 1024 * 1024, files: 20 },
});
