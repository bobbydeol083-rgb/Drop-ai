// Drop AI — admin username/password session auth.
// Copyright by Dork Industry.
//
// POST /api/admin/login { username, password } → { token }
// Token is sent as `x-admin-token` header. Legacy `x-admin-key` still works.
import crypto from 'node:crypto';
import { config } from '../config.js';

const sessions = new Map(); // token -> { createdAt }
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export function adminLoginHandler(req, res) {
  const { username, password } = req.body || {};
  const expectedUser = process.env.ADMIN_USER || 'admin';
  const expectedPass = process.env.ADMIN_PASS || '';
  if (!expectedPass) {
    return res.status(500).json({ error: 'admin password not configured (set ADMIN_PASS)' });
  }
  const userOk = String(username || '') === expectedUser;
  // Constant-time compare for the password.
  const a = Buffer.from(String(password || ''));
  const b = Buffer.from(expectedPass);
  const passOk = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!userOk || !passOk) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { createdAt: Date.now() });
  // Prune expired.
  for (const [t, s] of sessions) {
    if (Date.now() - s.createdAt > SESSION_TTL_MS) sessions.delete(t);
  }
  res.json({ token });
}

export function adminLogoutHandler(req, res) {
  const token = req.header('x-admin-token');
  if (token) sessions.delete(token);
  res.json({ ok: true });
}

/** Middleware: accepts x-admin-token session OR legacy x-admin-key. */
export function adminAuth(req, res, next) {
  const token = req.header('x-admin-token');
  if (token) {
    const s = sessions.get(token);
    if (s && Date.now() - s.createdAt <= SESSION_TTL_MS) return next();
    if (s) sessions.delete(token);
    return res.status(401).json({ error: 'session expired' });
  }
  // Legacy: shared secret.
  const key = req.header('x-admin-key');
  if (key && key === config.adminKey) return next();
  return res.status(401).json({ error: 'unauthorized' });
}
