// Drop AI — billing routes (plans, orders, Razorpay webhook).
// Copyright by Dork Industry.
import { Router } from 'express';
import { Plan } from '../models/Plan.js';
import { Order } from '../models/Order.js';
import { User } from '../models/User.js';
import { userAuthSoft } from '../middleware/userAuth.js';
import { createGatewayOrder, verifyRazorpaySignature, activeGateway } from '../lib/payments.js';
import { freeAccessForAll } from '../lib/access.js';

export const billingRouter = Router();

// GET /api/billing/plans — public
billingRouter.get('/plans', async (_req, res, next) => {
  try {
    const plans = await Plan.find({ active: true }).sort({ order: 1 }).lean();
    const gateway = await activeGateway();
    res.json({
      gateway,
      freeAccessForAll: await freeAccessForAll(),
      plans: plans.map((p) => ({
        slug: p.slug, name: p.name, description: p.description,
        pricePaise: p.pricePaise, priceDisplay: `₹${(p.pricePaise / 100).toFixed(p.pricePaise % 100 ? 2 : 0)}`,
        interval: p.interval, trialDays: p.trialDays, features: p.features,
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/billing/order { plan } — logged-in user starts checkout
billingRouter.post('/order', userAuthSoft, async (req, res, next) => {
  try {
    if (await freeAccessForAll()) {
      return res.status(409).json({ error: 'Drop AI is free for all accounts right now — no payment needed.', freeAccess: true });
    }
    const plan = await Plan.findOne({ slug: String(req.body?.plan || ''), active: true });
    if (!plan) return res.status(400).json({ error: 'unknown plan' });
    if (plan.pricePaise <= 0) return res.status(400).json({ error: 'this plan is free — no payment needed' });
    const receipt = `dropai_${req.user._id}_${Date.now()}`;
    const gw = await createGatewayOrder({ amountPaise: plan.pricePaise, receipt });
    const order = await Order.create({
      user: req.user._id, plan: plan.slug, gateway: gw.gateway,
      gatewayOrderId: gw.orderId, amountPaise: plan.pricePaise, currency: 'INR',
    });
    res.status(201).json({
      orderId: order._id,
      gateway: gw.gateway,
      gatewayOrderId: gw.orderId,
      amountPaise: gw.amount,
      currency: gw.currency,
      keyId: gw.keyId, // Razorpay checkout key (public)
      email: req.user.email,
      checkoutUrl: `https://mcpagent.cloud/pay/${order._id}`,
    });
  } catch (err) { next(err); }
});

// POST /api/billing/verify { orderId, gatewayPaymentId, gatewaySignature }
// Called after the Razorpay checkout completes — activates the plan.
billingRouter.post('/verify', userAuthSoft, async (req, res, next) => {
  try {
    const { orderId, gatewayPaymentId, gatewaySignature } = req.body || {};
    const order = await Order.findById(orderId);
    if (!order || String(order.user) !== String(req.user._id)) {
      return res.status(404).json({ error: 'order not found' });
    }
    if (order.status === 'paid') return res.json({ ok: true, already: true });
    if (!await verifyRazorpaySignature(order.gatewayOrderId, gatewayPaymentId, gatewaySignature)) {
      order.status = 'failed';
      await order.save();
      return res.status(400).json({ error: 'payment verification failed' });
    }
    order.status = 'paid';
    order.gatewayPaymentId = gatewayPaymentId;
    await order.save();

    const plan = await Plan.findOne({ slug: order.plan });
    const user = await User.findById(req.user._id);
    user.plan = order.plan === 'trial' ? 'trial' : order.plan;
    user.planStatus = 'active';
    const months = plan?.interval === 'yearly' ? 12 : 1;
    const base = user.subscriptionEndsAt && user.subscriptionEndsAt > new Date() ? user.subscriptionEndsAt : new Date();
    user.subscriptionEndsAt = new Date(base.getTime() + months * 30 * 24 * 3600 * 1000);
    // Review-gated chat: a fresh purchase goes to 'pending' — the boss approves
    // in the admin panel, which unlocks chat + sets the token allowance.
    // (Already-approved users renewing keep their access.)
    if (user.chatAccess === 'none') user.chatAccess = 'pending';
    await user.save();
    res.json({ ok: true, plan: user.plan, subscriptionEndsAt: user.subscriptionEndsAt, chatAccess: user.chatAccess });
  } catch (err) { next(err); }
});
