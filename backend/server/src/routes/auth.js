// Drop AI — public auth routes (OTP login + session status).
// Copyright by Dork Industry.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { User, PLANS } from '../models/User.js';
import { generateOtp, sendOtpEmail } from '../lib/otp.js';
import { issueUserToken } from '../lib/tokens.js';
import { clientIp } from '../middleware/blockCheck.js';
import { userAuthSoft } from '../middleware/userAuth.js';
import { effectiveAccessActive, freeAccessForAll } from '../lib/access.js';

export const authRouter = Router();

// Stricter rate limit for OTP endpoints (brute-force protection).
const otpLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, standardHeaders: true, legacyHeaders: false });

const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());

// POST /api/auth/request-otp { email }
authRouter.post('/request-otp', otpLimit, async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!validEmail(email)) return res.status(400).json({ error: 'enter a valid email address' });
    let user = await User.findOne({ email });
    if (!user) {
      // New signup: 14-day free trial starts on first verified login.
      user = new User({ email });
    }
    const code = generateOtp();
    user.setOtp(code);
    await user.save();
    try {
      await sendOtpEmail(email, code);
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }
    res.json({ ok: true, message: 'code sent — check your email' });
  } catch (err) { next(err); }
});

// POST /api/auth/verify-otp { email, otp, name? }
authRouter.post('/verify-otp', otpLimit, async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const otp = String(req.body?.otp || '').trim();
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ error: 'request a code first' });
    if (!user.verifyOtp(otp)) {
      user.otpAttempts += 1;
      await user.save();
      return res.status(400).json({ error: 'wrong or expired code — request a new one' });
    }
    user.clearOtp();
    user.emailVerified = true;
    if (req.body?.name && !user.name) user.name = String(req.body.name).slice(0, 120);
    // First verified login starts the 14-day trial (boss can change/extend it).
    if (!user.trialEndsAt && user.plan === 'trial') {
      user.trialEndsAt = new Date(Date.now() + 14 * 24 * 3600 * 1000);
    }
    user.lastLoginAt = new Date();
    user.lastIp = clientIp(req);
    await user.save();
    const token = issueUserToken(user);
    res.json({
      ok: true,
      token,
      user: publicUser(user, await freeAccessForAll()),
    });
  } catch (err) { next(err); }
});

// GET /api/auth/me — session status (desktop calls on launch + poll)
authRouter.get('/me', userAuthSoft, async (req, res) => {
  res.json({ user: publicUser(req.user, await freeAccessForAll()) });
});

function publicUser(u, freeForAll = false) {
  const active = effectiveAccessActive(u, freeForAll);
  return {
    id: String(u._id),
    email: u.email,
    name: u.name,
    phone: u.phone,
    // In free-for-all mode the desktop must not show a trial countdown or
    // paywall. The stored plan/dates remain untouched underneath.
    plan: freeForAll ? 'free' : u.plan,
    planStatus: freeForAll ? 'active' : u.planStatus,
    accessActive: active,
    freeAccess: freeForAll,
    trialEndsAt: freeForAll ? null : u.trialEndsAt,
    subscriptionEndsAt: freeForAll ? null : u.subscriptionEndsAt,
    features: {
      mcp: active,
      chatbox: active && u.chatAccess === 'approved',
    },
    chatAccess: u.chatAccess || 'none',
    tokensUsed: u.tokensUsed || 0,
    tokensLimit: u.tokensLimit || 0,
  };
}

export { PLANS };
