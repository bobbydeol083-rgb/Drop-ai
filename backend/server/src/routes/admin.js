// Drop AI preset library — admin routes (x-admin-key protected).
// Copyright by Dork Industry.
import { Router } from 'express';
import path from 'node:path';
import { Preset, PRESET_TYPES } from '../models/Preset.js';
import { Filter } from '../models/Filter.js';
import { Category } from '../models/Category.js';
import { Device, IpBlock } from '../models/Device.js';
import { User, PLANS } from '../models/User.js';
import { Plan } from '../models/Plan.js';
import { Order } from '../models/Order.js';
import { Setting, getSetting, setSetting } from '../models/Setting.js';
import { activeGateway, gatewayKeyStatus } from '../lib/payments.js';
import { getBackend, storeUploadedFile, storageStatus, STORAGE_BACKENDS } from '../lib/storage.js';
import { clientIp } from '../middleware/blockCheck.js';
import fs from 'node:fs';
import { adminAuth } from '../middleware/adminSession.js';
import { upload } from '../middleware/upload.js';
import { publicUrl, removeFile } from '../lib/storage.js';
import { saveSmtpSettings, smtpStatus, verifySmtpSettings } from '../lib/otp.js';
import { effectiveAccessActive, freeAccessForAll } from '../lib/access.js';

export const adminRouter = Router();
adminRouter.use(adminAuth);

const slugify = (s) =>
  String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

const parseArr = (v) =>
  Array.isArray(v) ? v.map(String) : String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

// Unique slug: "my-preset", "my-preset-2", "my-preset-3", … — never 409s on a
// re-submit; the boss's "submit not working" was a slug conflict on retry.
async function uniqueSlug(model, base) {
  const clean = slugify(base) || 'item';
  let slug = clean;
  for (let n = 2; await model.findOne({ slug }).lean(); n++) slug = `${clean}-${n}`;
  return slug;
}

const parseBool = (v) => v === true || v === 'true' || v === '1' || v === 1;

// ---- presets ----

// GET /api/admin/presets — includes unpublished
adminRouter.get('/user-assets', async (req, res, next) => {
  const { adminListUserAssets } = await import('./userAssets.js');
  return adminListUserAssets(req, res, next);
});

adminRouter.get('/presets', async (_req, res, next) => {
  try {
    const items = await Preset.find().populate('category', 'name slug').sort({ updatedAt: -1 });
    res.json({ items });
  } catch (err) { next(err); }
});

// POST /api/admin/presets — multipart: fields + files[]
adminRouter.post('/presets', upload.fields([{ name: 'files', maxCount: 20 }, { name: 'previewFile', maxCount: 1 }]), async (req, res, next) => {
  try {
    const { name, type, description, tags, filters, version, plan, published, previewUrl, thumbnailUrl, categoryId, storage } = req.body;
    if (!name || !type) return res.status(400).json({ error: 'name and type are required' });
    if (!PRESET_TYPES.includes(type)) return res.status(400).json({ error: `unknown type: ${type}` });
    const backendName = STORAGE_BACKENDS.includes(storage) ? storage : 'local';
    const cleanup = async () => {
      for (const f of [...(req.files?.files || []), ...(req.files?.previewFile || [])]) {
        try { await fs.promises.unlink(f.path); } catch { /* gone */ }
      }
    };
    const slug = await uniqueSlug(Preset, req.body.slug || name);
    let category = null;
    if (categoryId) {
      category = await Category.findById(categoryId);
      if (!category) { await cleanup(); return res.status(400).json({ error: 'unknown category' }); }
    }
    // Store asset files to the selected backend.
    const files = [];
    const driveAccount = req.body.driveAccount !== undefined && req.body.driveAccount !== '' ? Number(req.body.driveAccount) : null;
    for (const f of req.files?.files || []) {
      try {
        files.push(await storeUploadedFile(f, backendName, { account: driveAccount }));
      } catch (err) { await cleanup(); return res.status(err.status || 500).json({ error: `storage (${backendName}): ${err.message}` }); }
    }
    // Preview: direct GIF upload wins over pasted link.
    let finalPreviewUrl = String(previewUrl || '');
    const previewFile = req.files?.previewFile?.[0];
    if (previewFile) {
      try {
        const driveAccount = req.body.driveAccount !== undefined && req.body.driveAccount !== '' ? Number(req.body.driveAccount) : null;
        const stored = await storeUploadedFile(previewFile, backendName, { account: driveAccount });
        const backend = getBackend(backendName);
        finalPreviewUrl = await backend.url(stored.storage.storageKey);
        // For local backend, store the relPath so /files serves it.
        if (backendName === 'local') finalPreviewUrl = publicUrl(stored.relPath);
      } catch (err) { await cleanup(); return res.status(err.status || 500).json({ error: `preview storage (${backendName}): ${err.message}` }); }
    }
    const preset = await Preset.create({
      name: name.trim(), slug, type,
      description: String(description || ''),
      tags: parseArr(tags), filters: parseArr(filters),
      category: category ? category._id : null,
      version: String(version || '1.0.0'),
      plan: plan === 'pro' ? 'pro' : 'free',
      published: parseBool(published),
      previewUrl: finalPreviewUrl, thumbnailUrl: String(thumbnailUrl || ''),
      files,
    });
    res.status(201).json({ item: preset });
  } catch (err) { next(err); }
});

// PUT /api/admin/presets/:id — JSON body; use /files endpoints for file changes
adminRouter.put('/presets/:id', async (req, res, next) => {
  try {
    const p = await Preset.findById(req.params.id);
    if (!p) return res.status(404).json({ error: 'preset not found' });
    const up = req.body || {};
    if (up.name !== undefined) p.name = String(up.name).trim().slice(0, 120);
    if (up.description !== undefined) p.description = String(up.description).slice(0, 2000);
    if (up.type !== undefined) {
      if (!PRESET_TYPES.includes(up.type)) return res.status(400).json({ error: `unknown type: ${up.type}` });
      p.type = up.type;
    }
    if (up.tags !== undefined) p.tags = parseArr(up.tags);
    if (up.filters !== undefined) p.filters = parseArr(up.filters);
    if (up.version !== undefined) p.version = String(up.version).slice(0, 20);
    if (up.published !== undefined) p.published = parseBool(up.published);
    if (up.previewUrl !== undefined) p.previewUrl = String(up.previewUrl);
    if (up.thumbnailUrl !== undefined) p.thumbnailUrl = String(up.thumbnailUrl);
    if (up.categoryId !== undefined) {
      if (!up.categoryId) { p.category = null; }
      else {
        const cat = await Category.findById(up.categoryId);
        if (!cat) return res.status(400).json({ error: 'unknown category' });
        p.category = cat._id;
      }
    }
    await p.save();
    res.json({ item: p });
  } catch (err) { next(err); }
});

// POST /api/admin/presets/:id/files — append files (multipart, backend-selectable)
adminRouter.post('/presets/:id/files', upload.array('files', 20), async (req, res, next) => {
  try {
    const p = await Preset.findById(req.params.id);
    const backendName = STORAGE_BACKENDS.includes(req.body?.storage) ? req.body.storage : 'local';
    if (!p) {
      for (const f of req.files || []) { try { await fs.promises.unlink(f.path); } catch { /* gone */ } }
      return res.status(404).json({ error: 'preset not found' });
    }
    for (const f of req.files || []) {
      try {
        const driveAccount2 = req.body.driveAccount !== undefined && req.body.driveAccount !== '' ? Number(req.body.driveAccount) : null;
      p.files.push(await storeUploadedFile(f, backendName, { account: driveAccount2 }));
      } catch (err) {
        return res.status(err.status || 500).json({ error: `storage (${backendName}): ${err.message}` });
      }
    }
    await p.save();
    res.status(201).json({ item: p });
  } catch (err) { next(err); }
});

// DELETE /api/admin/presets/:id/files/:relPath — remove one file
adminRouter.delete('/presets/:id/files/:relPath', async (req, res, next) => {
  try {
    const p = await Preset.findById(req.params.id);
    if (!p) return res.status(404).json({ error: 'preset not found' });
    const rel = req.params.relPath;
    const idx = p.files.findIndex((f) => f.relPath === rel);
    if (idx === -1) return res.status(404).json({ error: 'file not found' });
    removeFile(rel);
    p.files.splice(idx, 1);
    await p.save();
    res.json({ item: p });
  } catch (err) { next(err); }
});

// DELETE /api/admin/presets/:id — unpublish by default; ?hard=1 deletes files too
adminRouter.delete('/presets/:id', async (req, res, next) => {
  try {
    const p = await Preset.findById(req.params.id);
    if (!p) return res.status(404).json({ error: 'preset not found' });
    if (req.query.hard === '1') {
      for (const f of p.files) removeFile(f.relPath);
      await p.deleteOne();
      return res.json({ deleted: true });
    }
    p.published = false;
    await p.save();
    res.json({ item: p, unpublished: true });
  } catch (err) { next(err); }
});

// ---- filters ----

adminRouter.get('/filters', async (_req, res, next) => {
  try {
    res.json({ items: await Filter.find().sort({ order: 1 }) });
  } catch (err) { next(err); }
});

adminRouter.post('/filters', async (req, res, next) => {
  try {
    const { key, label, icon, order, enabled, types } = req.body || {};
    if (!key || !label) return res.status(400).json({ error: 'key and label are required' });
    const cleanKey = slugify(key);
    const badTypes = (types || []).filter((t) => !PRESET_TYPES.includes(t));
    if (badTypes.length) return res.status(400).json({ error: `unknown types: ${badTypes.join(',')}` });
    const f = await Filter.create({
      key: cleanKey, label: String(label).trim().slice(0, 80),
      icon: String(icon || ''), order: Number(order) || 0,
      enabled: enabled !== false, types: types || [],
    });
    res.status(201).json({ item: f });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'filter key already exists' });
    next(err);
  }
});

adminRouter.put('/filters/:id', async (req, res, next) => {
  try {
    const f = await Filter.findById(req.params.id);
    if (!f) return res.status(404).json({ error: 'filter not found' });
    const up = req.body || {};
    if (up.label !== undefined) f.label = String(up.label).trim().slice(0, 80);
    if (up.icon !== undefined) f.icon = String(up.icon);
    if (up.order !== undefined) f.order = Number(up.order) || 0;
    if (up.enabled !== undefined) f.enabled = !!up.enabled;
    if (up.types !== undefined) {
      const bad = up.types.filter((t) => !PRESET_TYPES.includes(t));
      if (bad.length) return res.status(400).json({ error: `unknown types: ${bad.join(',')}` });
      f.types = up.types;
    }
    await f.save();
    res.json({ item: f });
  } catch (err) { next(err); }
});

adminRouter.delete('/filters/:id', async (req, res, next) => {
  try {
    const f = await Preset.db.model('Filter').findByIdAndDelete(req.params.id);
    if (!f) return res.status(404).json({ error: 'filter not found' });
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// ---- categories ----

// GET /api/admin/categories — tree order (parents then children)
adminRouter.get('/categories', async (_req, res, next) => {
  try {
    const items = await Category.find().sort({ order: 1, name: 1 }).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

adminRouter.post('/categories', async (req, res, next) => {
  try {
    const { name, parent, icon, order, enabled } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name is required' });
    let parentDoc = null;
    if (parent) {
      parentDoc = await Category.findById(parent);
      if (!parentDoc) return res.status(400).json({ error: 'unknown parent category' });
    }
    const slug = await uniqueSlug(Category, name);
    const c = await Category.create({
      name: String(name).trim().slice(0, 80), slug,
      parent: parentDoc ? parentDoc._id : null,
      icon: String(icon || ''), order: Number(order) || 0,
      enabled: enabled !== false,
    });
    res.status(201).json({ item: c });
  } catch (err) { next(err); }
});

adminRouter.put('/categories/:id', async (req, res, next) => {
  try {
    const c = await Category.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'category not found' });
    const up = req.body || {};
    if (up.name !== undefined) c.name = String(up.name).trim().slice(0, 80);
    if (up.icon !== undefined) c.icon = String(up.icon).slice(0, 40);
    if (up.order !== undefined) c.order = Number(up.order) || 0;
    if (up.enabled !== undefined) c.enabled = parseBool(up.enabled);
    if (up.parent !== undefined) {
      if (!up.parent) { c.parent = null; }
      else {
        if (String(up.parent) === String(c._id)) return res.status(400).json({ error: 'category cannot be its own parent' });
        const p = await Category.findById(up.parent);
        if (!p) return res.status(400).json({ error: 'unknown parent category' });
        c.parent = p._id;
      }
    }
    await c.save();
    res.json({ item: c });
  } catch (err) { next(err); }
});

adminRouter.delete('/categories/:id', async (req, res, next) => {
  try {
    const c = await Category.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'category not found' });
    // Children become top-level; presets keep working (category cleared).
    await Category.updateMany({ parent: c._id }, { $set: { parent: null } });
    await Preset.updateMany({ category: c._id }, { $set: { category: null } });
    await c.deleteOne();
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// ---- devices ----

// GET /api/admin/devices — every desktop app that phoned home
adminRouter.get('/devices', async (req, res, next) => {
  try {
    const items = await Device.find().sort({ lastSeen: -1 }).limit(500).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

// PUT /api/admin/devices/:id — { blocked, blockReason?, label? }
adminRouter.put('/devices/:id', async (req, res, next) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return res.status(404).json({ error: 'device not found' });
    const up = req.body || {};
    if (up.blocked !== undefined) {
      d.blocked = parseBool(up.blocked);
      d.blockedAt = d.blocked ? new Date() : null;
      if (up.blockReason !== undefined) d.blockReason = String(up.blockReason).slice(0, 280);
    }
    if (up.label !== undefined) d.label = String(up.label).slice(0, 120);
    await d.save();
    res.json({ item: d });
  } catch (err) { next(err); }
});

// ---- IP blocks ----

// GET /api/admin/ip-blocks
adminRouter.get('/ip-blocks', async (_req, res, next) => {
  try {
    res.json({ items: await IpBlock.find().sort({ createdAt: -1 }).lean() });
  } catch (err) { next(err); }
});

// POST /api/admin/ip-blocks { ip, reason? }
adminRouter.post('/ip-blocks', async (req, res, next) => {
  try {
    const ip = String(req.body?.ip || '').trim();
    if (!ip) return res.status(400).json({ error: 'ip is required' });
    try {
      const b = await IpBlock.create({ ip, reason: String(req.body?.reason || '').slice(0, 280) });
      res.status(201).json({ item: b });
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ error: 'IP already blocked' });
      throw err;
    }
  } catch (err) { next(err); }
});

// DELETE /api/admin/ip-blocks/:id
adminRouter.delete('/ip-blocks/:id', async (req, res, next) => {
  try {
    const b = await IpBlock.findByIdAndDelete(req.params.id);
    if (!b) return res.status(404).json({ error: 'not found' });
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// GET /api/admin/overview — counts for the dashboard
adminRouter.get('/overview', async (_req, res, next) => {
  try {
    const [presets, published, categories, devices, blockedDevices, ipBlocks, downloads] = await Promise.all([
      Preset.countDocuments(),
      Preset.countDocuments({ published: true }),
      Category.countDocuments(),
      Device.countDocuments(),
      Device.countDocuments({ blocked: true }),
      IpBlock.countDocuments(),
      Preset.aggregate([{ $group: { _id: null, total: { $sum: '$downloadCount' } } }]),
    ]);
    res.json({
      presets, published, categories, devices, blockedDevices, ipBlocks,
      downloads: downloads[0]?.total || 0,
      serverIp: '', clientIp: '',
    });
  } catch (err) { next(err); }
});

// ---- users (subscriptions) ----

// GET /api/admin/users?q=&plan=
adminRouter.get('/users', async (req, res, next) => {
  try {
    const where = {};
    if (req.query.plan) where.plan = req.query.plan;
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      where.$or = [{ email: rx }, { name: rx }, { phone: rx }];
    }
    const items = await User.find(where).sort({ createdAt: -1 }).limit(200).lean();
    const freeForAll = await freeAccessForAll();
    res.json({
      freeAccessForAll: freeForAll,
      items: items.map((u) => {
        const doc = { ...u };
        doc.accessActive = effectiveAccessActive(u, freeForAll);
        doc.effectivePlan = freeForAll && !u.blocked ? 'free' : u.plan;
        doc.freeAccess = freeForAll && !u.blocked;
        delete doc.otpHash;
        return doc;
      }),
    });
  } catch (err) { next(err); }
});

// PUT /api/admin/users/:id { plan?, planStatus?, trialEndsAt?, subscriptionEndsAt?, blocked?, blockReason?, notes?, name?, phone? }
// The boss's master control: grant trial, set paid, extend, block — applies live.
adminRouter.put('/users/:id', async (req, res, next) => {
  try {
    const u = await User.findById(req.params.id);
    if (!u) return res.status(404).json({ error: 'user not found' });
    const up = req.body || {};
    if (up.plan !== undefined) {
      const slug = String(up.plan).toLowerCase().trim();
      if (!/^[a-z0-9-]{1,40}$/.test(slug)) return res.status(400).json({ error: `unknown plan: ${up.plan}` });
      u.plan = slug;
    }
    if (up.planStatus !== undefined) {
      if (!['active', 'expired', 'cancelled'].includes(up.planStatus)) return res.status(400).json({ error: 'bad planStatus' });
      u.planStatus = up.planStatus;
    }
    if (up.trialEndsAt !== undefined) u.trialEndsAt = up.trialEndsAt ? new Date(up.trialEndsAt) : null;
    if (up.subscriptionEndsAt !== undefined) u.subscriptionEndsAt = up.subscriptionEndsAt ? new Date(up.subscriptionEndsAt) : null;
    if (up.blocked !== undefined) {
      u.blocked = parseBool(up.blocked);
      u.blockedAt = u.blocked ? new Date() : null;
      if (up.blockReason !== undefined) u.blockReason = String(up.blockReason).slice(0, 280);
    }
    if (up.notes !== undefined) u.notes = String(up.notes).slice(0, 1000);
    if (up.name !== undefined) u.name = String(up.name).slice(0, 120);
    if (up.phone !== undefined) u.phone = String(up.phone).slice(0, 32);
    if (up.emailVerified !== undefined) u.emailVerified = parseBool(up.emailVerified);
    await u.save();
    res.json({ item: u.toObject() });
  } catch (err) { next(err); }
});

// GET /api/admin/orders — recent payments
adminRouter.get('/orders', async (_req, res, next) => {
  try {
    const items = await Order.find().populate('user', 'email name').sort({ createdAt: -1 }).limit(200).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

// ---- chat access review ----

// GET /api/admin/chat-access — users waiting for chat review
adminRouter.get('/chat-access', async (_req, res, next) => {
  try {
    const items = await User.find({ chatAccess: 'pending' })
      .select('email name plan planStatus chatAccess createdAt tokensUsed tokensLimit')
      .sort({ createdAt: 1 }).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

// POST /api/admin/chat-access/:userId { action: 'approve' | 'reject' }
// Approve unlocks chat and grants the plan's token allowance; reject sends
// the user back to 'none' (they can buy again).
adminRouter.post('/chat-access/:userId', async (req, res, next) => {
  try {
    const u = await User.findById(req.params.userId);
    if (!u) return res.status(404).json({ error: 'user not found' });
    const action = String(req.body?.action || '');
    if (action === 'approve') {
      const plan = await Plan.findOne({ slug: u.plan }).lean();
      u.chatAccess = 'approved';
      u.tokensLimit = Math.max(0, Number(plan?.tokensIncluded) || 0);
      await u.save();
      return res.json({ ok: true, chatAccess: u.chatAccess, tokensLimit: u.tokensLimit });
    }
    if (action === 'reject') {
      u.chatAccess = 'none';
      await u.save();
      return res.json({ ok: true, chatAccess: u.chatAccess });
    }
    return res.status(400).json({ error: "action must be 'approve' or 'reject'" });
  } catch (err) { next(err); }
});

// ---- plans ----

adminRouter.get('/plans', async (_req, res, next) => {
  try {
    res.json({ items: await Plan.find().sort({ order: 1 }).lean() });
  } catch (err) { next(err); }
});

// POST /api/admin/plans — create a custom plan
adminRouter.post('/plans', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.name || !b.slug) return res.status(400).json({ error: 'name and slug are required' });
    const slug = String(b.slug).toLowerCase().trim().replace(/[^a-z0-9-]/g, '-');
    if (await Plan.findOne({ slug })) return res.status(409).json({ error: 'a plan with this slug already exists' });
    const plan = await Plan.create({
      name: String(b.name).slice(0, 80),
      slug,
      description: String(b.description || '').slice(0, 500),
      pricePaise: Math.max(0, Math.round(Number(b.priceRupees || 0) * 100)),
      interval: ['monthly', 'yearly', 'one-time'].includes(b.interval) ? b.interval : 'monthly',
      trialDays: Math.max(0, Number(b.trialDays) || 0),
      tokensIncluded: Math.max(0, Math.round(Number(b.tokensIncluded) || 0)),
      features: parseArr(b.features),
      active: b.active === undefined ? true : parseBool(b.active),
      order: Number(b.order) || 0,
    });
    res.status(201).json({ item: plan });
  } catch (err) { next(err); }
});

adminRouter.put('/plans/:id', async (req, res, next) => {
  try {
    const p = await Plan.findById(req.params.id);
    if (!p) return res.status(404).json({ error: 'plan not found' });
    const up = req.body || {};
    if (up.name !== undefined) p.name = String(up.name).slice(0, 80);
    if (up.description !== undefined) p.description = String(up.description).slice(0, 500);
    if (up.pricePaise !== undefined) p.pricePaise = Math.max(0, Number(up.pricePaise) || 0);
    if (up.interval !== undefined && ['monthly', 'yearly', 'one-time'].includes(up.interval)) p.interval = up.interval;
    if (up.trialDays !== undefined) p.trialDays = Math.max(0, Number(up.trialDays) || 0);
    if (up.tokensIncluded !== undefined) p.tokensIncluded = Math.max(0, Math.round(Number(up.tokensIncluded) || 0));
    if (up.features !== undefined) p.features = parseArr(up.features);
    if (up.active !== undefined) p.active = parseBool(up.active);
    if (up.order !== undefined) p.order = Number(up.order) || 0;
    await p.save();
    res.json({ item: p });
  } catch (err) { next(err); }
});

// ---- settings (gateway switching etc.) ----

adminRouter.get('/settings', async (_req, res, next) => {
  try {
    const keys = await gatewayKeyStatus();
    const items = await Setting.find().lean();
    const all = Object.fromEntries(items.map((s) => [s.key, s.value]));
    // Never leak secrets to the panel — only presence indicators.
    delete all.razorpayKeySecret;
    delete all.stripeSecretKey;
    delete all.s3SecretAccessKey;
    delete all.driveClientSecret;
    delete all.driveRefreshToken;
    delete all.driveAccounts; // managed via /storage/drive-accounts (masked)
    delete all.llmApiKeys; // managed via chatbox settings (never sent to panel)
    delete all.smtpPass; // managed via /settings/smtp (never sent to panel)
    res.json({ gateway: keys.gateway, keys: keys.razorpay, items: all, smtp: await smtpStatus(), freeAccessForAll: await freeAccessForAll() });
  } catch (err) { next(err); }
});

// GET /api/admin/storage/status — which storage backends are configured
adminRouter.get('/storage/status', async (_req, res, next) => {
  try {
    res.json(await storageStatus());
  } catch (err) { next(err); }
});

// ---- banner management (multi-banner slider) ----

// GET /api/admin/banners — list all banners, slider order first
adminRouter.get('/banners', async (_req, res, next) => {
  try {
    const { Banner } = await import('../models/Banner.js');
    const items = await Banner.find().sort({ order: 1, createdAt: 1 }).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

const bannerImageUrl = (body, file) => {
  // Uploaded image wins over pasted URL.
  // NOTE: uploads are served under the /files static route (index.js),
  // so the stored URL must use /files — /uploads/ is caught by the SPA fallback.
  if (file) return `/files/${file.filename}`;
  return String(body.imageUrl || '').slice(0, 500);
};

const bannerFields = (body, { partial = false } = {}) => {
  const out = {};
  const pick = (key, fn) => { if (!partial || body[key] !== undefined) out[key] = fn(body[key]); };
  pick('title', (v) => String(v || '').slice(0, 120));
  pick('subtitle', (v) => String(v || '').slice(0, 300));
  pick('linkUrl', (v) => String(v || '').slice(0, 500));
  pick('linkLabel', (v) => String(v || '').slice(0, 40));
  pick('order', (v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  pick('active', (v) => (v === undefined ? true : parseBool(v)));
  return out;
};

// POST /api/admin/banners — create a banner.
// Accepts multipart with an optional 'image' file upload, or JSON with imageUrl.
// Multiple banners can be active at once — the desktop shows them as a slider.
adminRouter.post('/banners', upload.single('image'), async (req, res, next) => {
  try {
    const { Banner } = await import('../models/Banner.js');
    const body = req.body || {};
    const b = await Banner.create({
      ...bannerFields(body),
      imageUrl: bannerImageUrl(body, req.file),
    });
    res.json({ item: b });
  } catch (err) { next(err); }
});

// PUT /api/admin/banners/:id — update a banner (fields incl. order/active;
// optional new 'image' upload replaces imageUrl).
adminRouter.put('/banners/:id', upload.single('image'), async (req, res, next) => {
  try {
    const { Banner } = await import('../models/Banner.js');
    const body = req.body || {};
    const update = bannerFields(body, { partial: true });
    if (req.file || body.imageUrl !== undefined) update.imageUrl = bannerImageUrl(body, req.file);
    const b = await Banner.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!b) return res.status(404).json({ error: 'banner not found' });
    res.json({ item: b });
  } catch (err) { next(err); }
});

// DELETE /api/admin/banners/:id — remove a banner
adminRouter.delete('/banners/:id', async (req, res, next) => {
  try {
    const { Banner } = await import('../models/Banner.js');
    await Banner.deleteOne({ _id: req.params.id });
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// ---- OTA versions ----

// GET /api/admin/versions — list app versions
adminRouter.get('/versions', async (_req, res, next) => {
  try {
    const { AppVersion } = await import('../models/AppVersion.js');
    const items = await AppVersion.find().sort({ createdAt: -1 }).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

// POST /api/admin/versions — publish a new version
adminRouter.post('/versions', async (req, res, next) => {
  try {
    const { AppVersion } = await import('../models/AppVersion.js');
    const { version, url, notes, mandatory } = req.body || {};
    if (!version || !String(version).match(/^\d+\.\d+\.\d+$/)) {
      return res.status(400).json({ error: 'version must look like 3.0.7' });
    }
    const v = await AppVersion.create({
      version: String(version),
      url: String(url || '').slice(0, 500),
      notes: String(notes || '').slice(0, 2000),
      mandatory: !!mandatory,
      active: true,
    });
    res.json({ item: v });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'version already exists' });
    next(err);
  }
});

// DELETE /api/admin/versions/:id — remove a version
adminRouter.delete('/versions/:id', async (req, res, next) => {
  try {
    const { AppVersion } = await import('../models/AppVersion.js');
    await AppVersion.deleteOne({ _id: req.params.id });
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// GET /api/admin/downloads — who downloaded what (the agent's request log)
adminRouter.get('/downloads', async (req, res, next) => {
  try {
    const { DownloadLog } = await import('../models/DownloadLog.js');
    const where = {};
    if (req.query.preset) where.preset = req.query.preset;
    if (req.query.q) {
      const rx = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      where.$or = [{ email: rx }, { presetName: rx }, { filename: rx }];
    }
    const items = await DownloadLog.find(where).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ items });
  } catch (err) { next(err); }
});

// GET /api/admin/storage/drive-accounts — list connected Drive accounts (quota, no secrets)
adminRouter.get('/storage/drive-accounts', async (_req, res, next) => {
  try {
    const { driveAccountsStatus } = await import('../lib/storage.js');
    res.json({ items: await driveAccountsStatus() });
  } catch (err) { next(err); }
});

// PUT /api/admin/storage/drive-accounts — replace the whole accounts list
// Body: { accounts: [{ name, clientId, clientSecret, refreshToken, folderId }] }
// Secrets are masked: send '••••' to keep the existing value.
adminRouter.put('/storage/drive-accounts', async (req, res, next) => {
  try {
    const { getSetting, setSetting } = await import('../models/Setting.js');
    const incoming = Array.isArray(req.body.accounts) ? req.body.accounts : [];
    const existing = await getSetting('driveAccounts', []).catch(() => []);
    const accounts = incoming.map((a, i) => {
      const prev = Array.isArray(existing) ? existing[i] || {} : {};
      const pick = (v, old) => (v === '••••' || v === undefined ? old : String(v || ''));
      return {
        name: String(a.name || `Drive ${i + 1}`),
        clientId: pick(a.clientId, prev.clientId),
        clientSecret: pick(a.clientSecret, prev.clientSecret),
        refreshToken: pick(a.refreshToken, prev.refreshToken),
        folderId: pick(a.folderId, prev.folderId),
      };
    }).filter((a) => a.name);
    await setSetting('driveAccounts', accounts, { secret: false });
    const { driveAccountsStatus } = await import('../lib/storage.js');
    res.json({ items: await driveAccountsStatus() });
  } catch (err) { next(err); }
});

// GET /api/admin/storage/cache — Drive cache stats
adminRouter.get('/storage/cache', async (_req, res, next) => {
  try {
    const { cacheStats } = await import('../lib/driveCache.js');
    res.json(await cacheStats());
  } catch (err) { next(err); }
});

// DELETE /api/admin/storage/cache — clear the Drive cache
adminRouter.delete('/storage/cache', async (_req, res, next) => {
  try {
    const { clearCache } = await import('../lib/driveCache.js');
    res.json(await clearCache());
  } catch (err) { next(err); }
});

// PUT /api/admin/settings/smtp — verify first, then save. Blank pass keeps
// the current password; the saved password is never returned to the panel.
adminRouter.put('/settings/smtp', async (req, res, next) => {
  try {
    const smtp = await saveSmtpSettings(req.body || {});
    res.json({ ok: true, smtp });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/settings/smtp/test — verify the effective SMTP login
// without sending an email.
adminRouter.post('/settings/smtp/test', async (_req, res, next) => {
  try {
    await verifySmtpSettings();
    res.json({ ok: true, smtp: await smtpStatus() });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, smtp: await smtpStatus().catch(() => null) });
    next(err);
  }
});

// PUT /api/admin/settings { key, value } — e.g. { key: 'paymentGateway', value: 'razorpay' }
adminRouter.put('/settings', async (req, res, next) => {
  try {
    const { key, value } = req.body || {};
    if (!key) return res.status(400).json({ error: 'key is required' });
    if (!/^[a-zA-Z0-9_.:-]{1,80}$/.test(key)) return res.status(400).json({ error: 'bad key' });
    if (key === 'smtpPass') return res.status(400).json({ error: 'use the SMTP settings form so the login can be verified before saving' });
    await setSetting(key, value);
    const secret = /secret|password|token|apiKey/i.test(key);
    res.json(secret ? { ok: true, key } : { ok: true, key, value });
  } catch (err) { next(err); }
});

export { publicUrl };
