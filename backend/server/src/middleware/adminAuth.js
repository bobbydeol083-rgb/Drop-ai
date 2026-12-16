// Drop AI preset library — admin auth middleware.
// Copyright by Dork Industry.
//
// v0: shared-secret via `x-admin-key` header (ADMIN_KEY env). The boundary is
// deliberately narrow so JWT/OAuth can replace it later without touching routes.
import { config } from '../config.js';

export function adminAuth(req, res, next) {
  const key = req.header('x-admin-key');
  if (!key || key !== config.adminKey) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}
