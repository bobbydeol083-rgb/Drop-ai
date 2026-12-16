// Drop AI — OTP generation + delivery.
// Copyright by Dork Industry.
//
// SMTP settings saved from the admin panel override the server .env and apply
// immediately. Delivery failures are reported to desktop users as a temporary
// 503; provider details stay in the server log / admin test result.
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { getSetting, setSetting } from '../models/Setting.js';

export function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

const asBool = (v, fallback = false) => {
  if (v === undefined || v === null || v === '') return fallback;
  return v === true || v === 'true' || v === '1' || v === 1;
};

const cleanPass = (host, pass) => {
  const value = String(pass || '');
  // Google displays App Passwords in four groups; the spaces are not part of
  // the credential and Gmail SMTP rejects them if pasted verbatim.
  return host === 'smtp.gmail.com' ? value.replace(/\s+/g, '') : value;
};

function normalizeSmtp(input = {}, fallback = {}) {
  const host = String(input.host ?? fallback.host ?? '').trim().toLowerCase();
  const port = Number(input.port ?? fallback.port ?? 587);
  const user = String(input.user ?? fallback.user ?? '').trim();
  const from = String(input.from ?? fallback.from ?? user).trim() || user;
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? Math.round(port) : 587,
    secure: asBool(input.secure, asBool(fallback.secure, false)),
    user,
    pass: cleanPass(host, input.pass ?? fallback.pass ?? ''),
    from,
  };
}

async function panelSmtp() {
  try {
    const [host, port, secure, user, pass, from] = await Promise.all([
      getSetting('smtpHost', null),
      getSetting('smtpPort', null),
      getSetting('smtpSecure', null),
      getSetting('smtpUser', null),
      getSetting('smtpPass', null),
      getSetting('smtpFrom', null),
    ]);
    return { host, port, secure, user, pass, from };
  } catch {
    return {};
  }
}

export async function effectiveSmtpSettings() {
  const panel = await panelSmtp();
  const hasPanel = Object.values(panel).some((v) => v !== null && v !== undefined && v !== '');
  const merged = { ...config.smtp };
  for (const [key, value] of Object.entries(panel)) {
    if (value !== null && value !== undefined && value !== '') merged[key] = value;
  }
  return { ...normalizeSmtp(merged), source: hasPanel ? 'panel' : 'server' };
}

export async function smtpStatus() {
  const s = await effectiveSmtpSettings();
  return {
    configured: !!(s.host && s.user && s.pass),
    host: s.host,
    port: s.port,
    secure: s.secure,
    user: s.user,
    from: s.from,
    passSet: !!s.pass,
    source: s.source,
  };
}

function makeTransporter(s) {
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: { user: s.user, pass: s.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

function smtpError(err, status = 503) {
  const detail = String(err?.response || err?.message || 'SMTP verification failed')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
  const friendly = err?.code === 'EAUTH' || err?.responseCode === 535
    ? 'SMTP login was rejected. For Gmail, create a new App Password and save it here.'
    : `SMTP test failed: ${detail}`;
  const out = new Error(friendly);
  out.status = status;
  out.code = err?.code;
  out.responseCode = err?.responseCode;
  return out;
}

export async function verifySmtpSettings(input) {
  const current = await effectiveSmtpSettings();
  const candidate = normalizeSmtp({
    ...input,
    pass: input?.pass ? input.pass : current.pass,
  }, current);
  if (!candidate.host || !candidate.user || !candidate.pass) {
    const err = new Error('SMTP host, username and password are required.');
    err.status = 400;
    throw err;
  }
  const tx = makeTransporter(candidate);
  try {
    await tx.verify();
    return candidate;
  } catch (err) {
    throw smtpError(err, 400);
  } finally {
    tx.close?.();
  }
}

let cachedTransporter = null;
let cachedSignature = '';

function transporterFor(s) {
  const signature = JSON.stringify(s);
  if (!cachedTransporter || signature !== cachedSignature) {
    cachedTransporter?.close?.();
    cachedTransporter = makeTransporter(s);
    cachedSignature = signature;
  }
  return cachedTransporter;
}

export async function saveSmtpSettings(input = {}) {
  // Verify before saving so a bad credential never replaces a working one.
  const candidate = await verifySmtpSettings(input);
  await Promise.all([
    setSetting('smtpHost', candidate.host),
    setSetting('smtpPort', candidate.port),
    setSetting('smtpSecure', candidate.secure),
    setSetting('smtpUser', candidate.user),
    setSetting('smtpPass', candidate.pass),
    setSetting('smtpFrom', candidate.from),
  ]);
  cachedTransporter?.close?.();
  cachedTransporter = null;
  cachedSignature = '';
  return smtpStatus();
}

export async function sendOtpEmail(email, code) {
  const s = await effectiveSmtpSettings();
  if (!s.host || !s.user || !s.pass) {
    const err = new Error('Login email is not configured yet. Please contact support.');
    err.status = 503;
    throw err;
  }
  try {
    await transporterFor(s).sendMail({
      from: s.from || s.user,
      to: email,
      subject: 'Your Drop AI login code',
      text: `Your Drop AI login code is ${code}. It expires in 10 minutes.\n\nIf you didn't request this, ignore this email.`,
    });
  } catch (err) {
    console.error('[otp] email delivery failed', {
      code: err?.code || 'unknown',
      responseCode: err?.responseCode || null,
      command: err?.command || null,
    });
    const out = new Error('Login email could not be sent right now. Please try again shortly.');
    out.status = 503;
    throw out;
  }
}
