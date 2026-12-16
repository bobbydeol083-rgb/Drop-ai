// Drop AI preset library — server configuration.
// Copyright by Dork Industry.
import 'dotenv/config';

const num = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};

export const config = {
  port: num(process.env.PORT, 3101),
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/dropai-presets',
  // Simple shared-secret admin auth for v0 (free tier). Swap for JWT/OAuth
  // when subscriptions launch — the middleware boundary stays the same.
  adminKey: process.env.ADMIN_KEY || 'change-me-in-production',
  // User session JWTs (desktop login). Set a long random value in production.
  jwtSecret: process.env.JWT_SECRET || 'change-me-in-production',
  uploadDir: process.env.UPLOAD_DIR || new URL('../uploads', import.meta.url).pathname,
  maxFileMb: num(process.env.MAX_FILE_MB, 200),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()),
  // Outgoing email for login OTPs (fail-closed when unset).
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: num(process.env.SMTP_PORT, 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || '',
  },
  // Payments (gateway switchable from the admin panel; Razorpay first).
  paymentGateway: process.env.PAYMENT_GATEWAY || 'razorpay',
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
  },
};
