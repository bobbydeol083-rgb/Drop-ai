// Drop AI — payment gateway abstraction.
// Copyright by Dork Industry.
//
// The active gateway is switchable from the admin panel (Setting
// 'paymentGateway'); it defaults to PAYMENT_GATEWAY env. API keys can be set
// from the admin panel too (Settings 'razorpayKeyId' / 'razorpayKeySecret')
// and override the server .env. Razorpay is the first driver; adding
// Stripe/PayU later means adding a driver here — the billing routes don't
// change.
import Razorpay from 'razorpay';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getSetting } from '../models/Setting.js';

export async function activeGateway() {
  const fromDb = await getSetting('paymentGateway', null).catch(() => null);
  return fromDb || config.paymentGateway || 'razorpay';
}

export async function razorpayCreds() {
  const [keyId, keySecret] = await Promise.all([
    getSetting('razorpayKeyId', null).catch(() => null),
    getSetting('razorpayKeySecret', null).catch(() => null),
  ]);
  return {
    keyId: keyId || config.razorpay.keyId,
    keySecret: keySecret || config.razorpay.keySecret,
  };
}

function razorpayClient(keyId, keySecret) {
  if (!keyId || !keySecret) {
    const err = new Error('Razorpay is not configured — set the Key ID and Key Secret from the admin panel (Settings → Payments), or RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET in the server .env');
    err.status = 503;
    throw err;
  }
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

export async function createGatewayOrder({ amountPaise, currency = 'INR', receipt }) {
  const gateway = await activeGateway();
  if (gateway === 'razorpay') {
    const { keyId, keySecret } = await razorpayCreds();
    const client = razorpayClient(keyId, keySecret);
    const order = await client.orders.create({ amount: amountPaise, currency, receipt });
    return { gateway, orderId: order.id, amount: order.amount, currency: order.currency, keyId };
  }
  const err = new Error(`payment gateway '${gateway}' is not implemented yet`);
  err.status = 503;
  throw err;
}

/** Verify a Razorpay webhook/payment signature. */
export async function verifyRazorpaySignature(orderId, paymentId, signature) {
  try {
    const { keySecret } = await razorpayCreds();
    if (!keySecret) return false;
    const body = `${orderId}|${paymentId}`;
    const expected = crypto.createHmac('sha256', keySecret).update(body).digest('hex');
    const sig = String(signature || '');
    if (sig.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
}

/** For the admin panel: which key slots are configured (never returns values). */
export async function gatewayKeyStatus() {
  const { keyId, keySecret } = await razorpayCreds();
  return {
    gateway: await activeGateway(),
    razorpay: {
      keyIdSet: !!keyId,
      keySecretSet: !!keySecret,
      keyIdTail: keyId ? `…${keyId.slice(-4)}` : '',
    },
  };
}
