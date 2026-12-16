// Drop AI — desktop user authentication middleware.
// Copyright by Dork Industry.
//
// The desktop app sends `x-user-token` (JWT from /api/auth/verify-otp).
// Attaches `req.user`; rejects expired subscriptions and blocked users.
import { User } from '../models/User.js';
import { verifyUserToken } from '../lib/tokens.js';
import { effectiveAccessActive, freeAccessForAll } from '../lib/access.js';

export async function userAuth(req, res, next) {
  try {
    const token = req.headers['x-user-token'];
    if (!token) return res.status(401).json({ error: 'login required', code: 'LOGIN_REQUIRED' });
    let payload;
    try {
      payload = verifyUserToken(String(token));
    } catch {
      return res.status(401).json({ error: 'session expired — please log in again', code: 'LOGIN_REQUIRED' });
    }
    const user = await User.findById(payload.sub);
    if (!user) return res.status(401).json({ error: 'account not found', code: 'LOGIN_REQUIRED' });
    if (user.blocked) {
      return res.status(403).json({ error: 'Your account has been blocked — contact support.', code: 'ACCOUNT_BLOCKED' });
    }
    if (!effectiveAccessActive(user, await freeAccessForAll())) {
      return res.status(402).json({
        error: 'Your subscription has ended — renew to continue using Drop AI.',
        code: 'SUBSCRIPTION_REQUIRED',
        plan: user.plan,
      });
    }
    req.user = user;
    next();
  } catch (err) { next(err); }
}

/** Lighter check for routes that only need "logged in", not "paid". */
export async function userAuthSoft(req, res, next) {
  try {
    const token = req.headers['x-user-token'];
    if (!token) return res.status(401).json({ error: 'login required', code: 'LOGIN_REQUIRED' });
    let payload;
    try { payload = verifyUserToken(String(token)); }
    catch { return res.status(401).json({ error: 'session expired', code: 'LOGIN_REQUIRED' }); }
    const user = await User.findById(payload.sub);
    if (!user || user.blocked) return res.status(401).json({ error: 'login required', code: 'LOGIN_REQUIRED' });
    req.user = user;
    next();
  } catch (err) { next(err); }
}
