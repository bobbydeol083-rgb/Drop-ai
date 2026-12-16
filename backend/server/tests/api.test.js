// Drop AI preset library — API tests.
// Copyright by Dork Industry.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDb } from '../src/db.js';
import { createApp } from '../src/index.js';
import { Preset } from '../src/models/Preset.js';
import { Filter } from '../src/models/Filter.js';

let mongo;
let app;
const ADMIN = { 'x-admin-key': 'change-me-in-production' };

before(async () => {
  mongo = await MongoMemoryServer.create();
  await connectDb(mongo.getUri());
  app = createApp();
});

after(async () => {
  const mongoose = (await import('mongoose')).default;
  await mongoose.disconnect();
  await mongo.stop();
});

test('health check', async () => {
  const res = await request(app).get('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('admin auth rejects missing key', async () => {
  const res = await request(app).get('/api/admin/presets');
  assert.equal(res.status, 401);
});

test('admin creates filter; public lists it', async () => {
  const created = await request(app).post('/api/admin/filters').set(ADMIN).send({
    key: 'transitions', label: 'Transitions', order: 1, types: ['transition'],
  });
  assert.equal(created.status, 201);
  const pub = await request(app).get('/api/filters');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.filters[0].label, 'Transitions');
});

test('admin creates preset (unpublished hidden, published visible)', async () => {
  const created = await request(app)
    .post('/api/admin/presets')
    .set(ADMIN)
    .field('name', 'Whip Zoom Pack')
    .field('type', 'transition')
    .field('filters', 'transitions')
    .field('published', 'true')
    .attach('files', Buffer.from('fake-mogrt'), 'whip.mogrt');
  assert.equal(created.status, 201);
  assert.equal(created.body.item.slug, 'whip-zoom-pack');

  const list = await request(app).get('/api/presets?type=transition');
  assert.equal(list.body.total, 1);
  assert.equal(list.body.items[0].name, 'Whip Zoom Pack');
  assert.ok(list.body.items[0].files[0].url.includes('/files/'));

  // unpublish hides it from the public catalog
  await request(app).delete(`/api/admin/presets/${created.body.item._id}`).set(ADMIN);
  const list2 = await request(app).get('/api/presets');
  assert.equal(list2.body.total, 0);
});

test('preset rejects unknown type and bad file extension', async () => {
  const bad = await request(app).post('/api/admin/presets').set(ADMIN).send({ name: 'X', type: 'nope' });
  assert.equal(bad.status, 400);
  const badFile = await request(app)
    .post('/api/admin/presets').set(ADMIN)
    .field('name', 'Evil').field('type', 'music')
    .attach('files', Buffer.from('x'), 'evil.exe');
  assert.equal(badFile.status, 400);
});

test('catalog version endpoint reflects latest update', async () => {
  const res = await request(app).get('/api/catalog/version');
  assert.equal(res.status, 200);
  assert.ok(res.body.version);
});

test('duplicate preset name auto-suffixes slug (no 409)', async () => {
  const mk = (name) => request(app).post('/api/admin/presets').set(ADMIN).field('name', name).field('type', 'transition');
  const a = await mk('Glow Pack');
  const b = await mk('Glow Pack');
  const c = await mk('Glow Pack');
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(c.status, 201);
  assert.equal(a.body.item.slug, 'glow-pack');
  assert.equal(b.body.item.slug, 'glow-pack-2');
  assert.equal(c.body.item.slug, 'glow-pack-3');
});

test('categories: CRUD + preset assignment + public filters derived', async () => {
  const { Category } = await import('../src/models/Category.js');
  const parent = await request(app).post('/api/admin/categories').set(ADMIN).send({ name: 'Transitions' });
  assert.equal(parent.status, 201);
  const child = await request(app).post('/api/admin/categories').set(ADMIN).send({ name: 'Zoom', parent: parent.body.item._id });
  assert.equal(child.status, 201);
  assert.equal(child.body.item.parent, parent.body.item._id);

  const preset = await request(app).post('/api/admin/presets').set(ADMIN)
    .field('name', 'Zoom Blur Pro').field('type', 'transition')
    .field('categoryId', child.body.item._id).field('published', 'true');
  assert.equal(preset.status, 201);

  const pub = await request(app).get('/api/presets/zoom-blur-pro');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.categorySlug, 'zoom');

  const byCat = await request(app).get('/api/presets?filter=zoom');
  assert.equal(byCat.status, 200);
  assert.ok(byCat.body.items.some((p) => p.slug === 'zoom-blur-pro'));

  // legacy filters still win when present — clear them to test category derivation
  const legacyList = await request(app).get('/api/admin/filters').set(ADMIN);
  for (const f of legacyList.body.items) {
    await request(app).delete(`/api/admin/filters/${f._id}`).set(ADMIN);
  }
  const filters = await request(app).get('/api/filters');
  assert.equal(filters.body.source, 'categories');
  assert.ok(filters.body.filters.some((f) => f.key === 'transitions' && f.children.some((s) => s.key === 'zoom')));

  // deleting a category clears preset assignment, keeps preset
  const del = await request(app).delete(`/api/admin/categories/${child.body.item._id}`).set(ADMIN);
  assert.equal(del.status, 200);
  const after = await request(app).get('/api/presets/zoom-blur-pro');
  assert.equal(after.body.category, null);
  await Category.deleteOne({ _id: parent.body.item._id });
});

test('devices: register, block, IP block enforcement', async () => {
  const reg = await request(app).post('/api/client/register').send({ deviceId: 'dev-123', appVersion: '3.0.3', platform: 'win32' });
  assert.equal(reg.status, 200);
  assert.equal(reg.body.blocked, false);

  const list = await request(app).get('/api/admin/devices').set(ADMIN);
  assert.ok(list.body.items.some((d) => d.deviceId === 'dev-123'));

  const block = await request(app).put(`/api/admin/devices/${list.body.items.find((d) => d.deviceId === 'dev-123')._id}`).set(ADMIN).send({ blocked: true, blockReason: 'test' });
  assert.equal(block.body.item.blocked, true);

  // blocked device learns it from register itself
  const reg2 = await request(app).post('/api/client/register').send({ deviceId: 'dev-123' });
  assert.equal(reg2.body.blocked, true);
  assert.equal(reg2.body.error, 'IP_BLOCKED');

  // blocked device gets 403 on api routes
  const denied = await request(app).get('/api/presets').set('x-device-id', 'dev-123');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'IP_BLOCKED');

  // IP block
  const ipb = await request(app).post('/api/admin/ip-blocks').set(ADMIN).send({ ip: '9.9.9.9', reason: 'spam' });
  assert.equal(ipb.status, 201);
  const deniedIp = await request(app).get('/api/presets').set('x-forwarded-for', '9.9.9.9');
  assert.equal(deniedIp.status, 403);
  // health stays open
  const health = await request(app).get('/api/health').set('x-forwarded-for', '9.9.9.9');
  assert.equal(health.status, 200);

  // unblock
  await request(app).put(`/api/admin/devices/${block.body.item._id}`).set(ADMIN).send({ blocked: false });
  await request(app).delete(`/api/admin/ip-blocks/${ipb.body.item._id}`).set(ADMIN);
  const okAgain = await request(app).get('/api/presets').set('x-device-id', 'dev-123');
  assert.equal(okAgain.status, 200);
});

test('PUT preset: published "false" string unpublishes (parseBool fix)', async () => {
  const created = await request(app).post('/api/admin/presets').set(ADMIN)
    .field('name', 'Unpublish Me').field('type', 'lut').field('published', 'true');
  const id = created.body.item._id;
  const upd = await request(app).put(`/api/admin/presets/${id}`).set(ADMIN).send({ published: 'false' });
  assert.equal(upd.body.item.published, false);
  const pub = await request(app).get('/api/presets/unpublish-me');
  assert.equal(pub.status, 404);
});

test('rejected file extension returns 400 with a clear message (not 500)', async () => {
  const res = await request(app).post('/api/admin/presets').set(ADMIN)
    .field('name', 'AEP Project').field('type', 'effect')
    .attach('files', Buffer.from('fake'), 'project.aep');
  assert.equal(res.status, 400);
  assert.match(res.body.error, /file type not allowed: \.aep/);
});

test('auth: request-otp validates email; verify-otp full flow', async () => {
  const { User } = await import('../src/models/User.js');
  const bad = await request(app).post('/api/auth/request-otp').send({ email: 'not-an-email' });
  assert.equal(bad.status, 400);

  // No SMTP in test env → 503 fail-closed with a clear message
  const noSmtp = await request(app).post('/api/auth/request-otp').send({ email: 'boss@test.dev' });
  assert.equal(noSmtp.status, 503);
  assert.match(noSmtp.body.error, /Login email is not configured/);

  // Drive the flow directly: set an OTP on the user, then verify
  const user = await User.findOne({ email: 'boss@test.dev' });
  assert.ok(user);
  user.setOtp('123456');
  await user.save();

  const wrong = await request(app).post('/api/auth/verify-otp').send({ email: 'boss@test.dev', otp: '000000' });
  assert.equal(wrong.status, 400);

  const ok = await request(app).post('/api/auth/verify-otp').send({ email: 'boss@test.dev', otp: '123456', name: 'Boss' });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  assert.equal(ok.body.user.plan, 'trial');
  assert.equal(ok.body.user.accessActive, true);
  assert.ok(ok.body.user.trialEndsAt);

  // /me with the token
  const me = await request(app).get('/api/auth/me').set('x-user-token', ok.body.token);
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, 'boss@test.dev');

  // no token → 401
  const anon = await request(app).get('/api/auth/me');
  assert.equal(anon.status, 401);

  // expired trial → accessActive false
  user.trialEndsAt = new Date(Date.now() - 1000);
  await user.save();
  const me2 = await request(app).get('/api/auth/me').set('x-user-token', ok.body.token);
  assert.equal(me2.body.user.accessActive, false);
  assert.equal(me2.body.user.features.mcp, false);
});

test('billing: plans listed; order fails closed without gateway keys', async () => {
  const { seedPlans } = await import('../src/models/Plan.js');
  await seedPlans();
  const plans = await request(app).get('/api/billing/plans');
  assert.equal(plans.status, 200);
  assert.ok(plans.body.plans.length >= 3);
  assert.ok(plans.body.plans.some((p) => p.slug === 'trial' && p.pricePaise === 0));

  // create a verified user and get a token
  const { User } = await import('../src/models/User.js');
  const user = new User({ email: 'buyer@test.dev', emailVerified: true, plan: 'trial' });
  await user.save();
  const { issueUserToken } = await import('../src/lib/tokens.js');
  const token = issueUserToken(user);

  // no Razorpay keys in test env → 503 fail-closed
  const order = await request(app).post('/api/billing/order').set('x-user-token', token).send({ plan: 'basic' });
  assert.equal(order.status, 503);
  assert.match(order.body.error, /Razorpay is not configured/);

  // bad plan → 400
  const badPlan = await request(app).post('/api/billing/order').set('x-user-token', token).send({ plan: 'nope' });
  assert.equal(badPlan.status, 400);
});

test('billing: webhook signature verification logic', async () => {
  const { verifyRazorpaySignature } = await import('../src/lib/payments.js');
  // with the default test secret the signature won't verify — assert false, not throw
  assert.equal(await verifyRazorpaySignature('order_x', 'pay_y', 'bogus'), false);
});

test('admin: user plan control + gateway setting', async () => {
  const { User } = await import('../src/models/User.js');
  const user = await User.findOne({ email: 'buyer@test.dev' });
  const upd = await request(app).put(`/api/admin/users/${user._id}`).set(ADMIN).send({
    plan: 'pro', planStatus: 'active', subscriptionEndsAt: new Date(Date.now() + 30 * 864e5).toISOString(),
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.item.plan, 'pro');

  const bad = await request(app).put(`/api/admin/users/${user._id}`).set(ADMIN).send({ plan: 'not a plan!!' });
  assert.equal(bad.status, 400);

  // custom plan slugs are allowed (billing supports boss-created plans)
  const custom = await request(app).put(`/api/admin/users/${user._id}`).set(ADMIN).send({ plan: 'diamond' });
  assert.equal(custom.status, 200);
  assert.equal(custom.body.item.plan, 'diamond');
  await request(app).put(`/api/admin/users/${user._id}`).set(ADMIN).send({ plan: 'pro' });

  const list = await request(app).get('/api/admin/users').set(ADMIN);
  assert.ok(list.body.items.some((u) => u.email === 'buyer@test.dev' && u.accessActive === true));

  const settings = await request(app).get('/api/admin/settings').set(ADMIN);
  assert.equal(settings.status, 200);
  assert.ok(settings.body.gateway);
  const set = await request(app).put('/api/admin/settings').set(ADMIN).send({ key: 'paymentGateway', value: 'razorpay' });
  assert.equal(set.body.ok, true);
});

test('admin: create custom plan', async () => {
  const created = await request(app).post('/api/admin/plans').set(ADMIN).send({
    name: 'Team', slug: 'team', description: 'For teams', priceRupees: 1999,
    interval: 'monthly', trialDays: 7, features: ['mcp', 'chatbox'], active: true,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.item.slug, 'team');
  assert.equal(created.body.item.pricePaise, 199900);

  const dup = await request(app).post('/api/admin/plans').set(ADMIN).send({ name: 'Team 2', slug: 'team' });
  assert.equal(dup.status, 409);

  const missing = await request(app).post('/api/admin/plans').set(ADMIN).send({ name: 'No slug' });
  assert.equal(missing.status, 400);
});

test('admin: gateway key status masked', async () => {
  const s = await request(app).get('/api/admin/settings').set(ADMIN);
  assert.equal(s.status, 200);
  assert.ok(s.body.keys);
  assert.equal(s.body.items.razorpayKeySecret, undefined);
});

test('admin: storage status reports backend configuration', async () => {
  const s = await request(app).get('/api/admin/storage/status').set(ADMIN);
  assert.equal(s.status, 200);
  assert.equal(s.body.local.configured, true);
  assert.equal(s.body.s3.configured, false);
  assert.equal(s.body.drive.configured, false);
});

test('storage: getBackend resolves local; unknown throws', async () => {
  const { getBackend, STORAGE_BACKENDS } = await import('../src/lib/storage.js');
  assert.ok(STORAGE_BACKENDS.includes('local'));
  assert.ok(STORAGE_BACKENDS.includes('drive'));
  assert.ok(STORAGE_BACKENDS.includes('s3'));
  assert.ok(getBackend('local'));
  assert.throws(() => getBackend('nope'), /unknown storage backend/);
});

test('drive cache: miss fetches, hit serves, stats track', async () => {
  const { Readable } = await import('node:stream');
  const { getCachedDriveFile, cacheStats, clearCache } = await import('../src/lib/driveCache.js');
  await clearCache();
  let fetches = 0;
  const fetchFn = async () => {
    fetches++;
    return { stream: Readable.from(Buffer.from('hello-drive')), size: 11, mime: 'text/plain' };
  };
  const miss = await getCachedDriveFile('test-key-1', 'a.txt', fetchFn);
  assert.equal(miss.cached, false);
  assert.equal(fetches, 1);
  const hit = await getCachedDriveFile('test-key-1', 'a.txt', fetchFn);
  assert.equal(hit.cached, true);
  assert.equal(fetches, 1); // no second fetch
  const stats = await cacheStats();
  assert.equal(stats.files, 1);
  assert.ok(stats.bytes >= 11);
  await clearCache();
  const cleared = await cacheStats();
  assert.equal(cleared.files, 0);
});

test('drive cache: single-flight coalesces concurrent misses into one fetch', async () => {
  const { Readable } = await import('node:stream');
  const { getCachedDriveFile, clearCache } = await import('../src/lib/driveCache.js');
  await clearCache();
  let fetches = 0;
  const fetchFn = async () => {
    fetches++;
    await new Promise((r) => setTimeout(r, 50)); // simulate slow Drive
    return { stream: Readable.from(Buffer.from('coalesced')), size: 10, mime: 'text/plain' };
  };
  // Fire 5 concurrent requests for the same uncached file.
  const results = await Promise.all([
    getCachedDriveFile('coalesce-key', 'c.txt', fetchFn),
    getCachedDriveFile('coalesce-key', 'c.txt', fetchFn),
    getCachedDriveFile('coalesce-key', 'c.txt', fetchFn),
    getCachedDriveFile('coalesce-key', 'c.txt', fetchFn),
    getCachedDriveFile('coalesce-key', 'c.txt', fetchFn),
  ]);
  assert.equal(fetches, 1); // only ONE Drive fetch for 5 concurrent users
  assert.ok(results.every((r) => r.size === 9));
  await clearCache();
});

test('banners: CRUD + ordering + public slider shape', async () => {
  // empty at first — backward-compat `banner` is null
  const empty = await request(app).get('/api/banner');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.banners, []);
  assert.equal(empty.body.banner, null);

  const a = await request(app).post('/api/admin/banners').set(ADMIN).send({ title: 'First', order: 2 });
  assert.equal(a.status, 200);
  assert.equal(a.body.item.order, 2);
  assert.equal(a.body.item.active, true);
  const b = await request(app).post('/api/admin/banners').set(ADMIN).send({ title: 'Second', order: 1 });
  assert.equal(b.status, 200);

  // admin list sorted by order ascending
  const list = await request(app).get('/api/admin/banners').set(ADMIN);
  assert.equal(list.status, 200);
  assert.equal(list.body.items.map((i) => i.title).join(','), 'Second,First');

  // public shape: { banners: [...], banner: first }
  const pub = await request(app).get('/api/banner');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.banners.length, 2);
  assert.equal(pub.body.banners[0].title, 'Second');
  assert.equal(pub.body.banner.title, 'Second');

  // old single-banner docs (no order field) still load — default 0
  const { Banner } = await import('../src/models/Banner.js');
  await Banner.updateOne({ _id: b.body.item._id }, { $unset: { order: '' } });
  const pub3 = await request(app).get('/api/banner');
  assert.equal(pub3.body.banners[0].title, 'Second');

  // hide one from the slider
  const upd = await request(app).put(`/api/admin/banners/${a.body.item._id}`).set(ADMIN).send({ active: false });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.item.active, false);
  const pub2 = await request(app).get('/api/banner');
  assert.equal(pub2.body.banners.length, 1);

  // delete
  const del = await request(app).delete(`/api/admin/banners/${a.body.item._id}`).set(ADMIN);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);

  // admin auth required
  const noAuth = await request(app).get('/api/admin/banners');
  assert.equal(noAuth.status, 401);
});

test('chat: review gate replaces plan gate', async () => {
  const { User } = await import('../src/models/User.js');
  const { issueUserToken } = await import('../src/lib/tokens.js');

  // no token → 401
  const anon = await request(app).post('/api/chat').send({ message: 'hi' });
  assert.equal(anon.status, 401);

  // pro plan but chatAccess 'none' → 403 CHAT_NOT_APPROVED (not the old 402 plan gate)
  const pro = new User({ email: 'chatgate@test.dev', emailVerified: true, plan: 'pro', planStatus: 'active' });
  await pro.save();
  const proToken = issueUserToken(pro);
  const gated = await request(app).post('/api/chat').set('x-user-token', proToken).send({ message: 'hi' });
  assert.equal(gated.status, 403);
  assert.equal(gated.body.error, 'CHAT_NOT_APPROVED');

  // pending → 403 as well
  pro.chatAccess = 'pending';
  await pro.save();
  const pending = await request(app).post('/api/chat').set('x-user-token', proToken).send({ message: 'hi' });
  assert.equal(pending.status, 403);
  assert.equal(pending.body.error, 'CHAT_NOT_APPROVED');

  const status = await request(app).get('/api/chat/status').set('x-user-token', proToken);
  assert.equal(status.body.allowed, false);
  assert.equal(status.body.reason, 'pending_review');
  assert.equal(status.body.chatAccess, 'pending');

  // approved but no LLM keys configured → 503 (gate passed, pool empty)
  pro.chatAccess = 'approved';
  await pro.save();
  const noKeys = await request(app).post('/api/chat').set('x-user-token', proToken).send({ message: 'hi' });
  assert.equal(noKeys.status, 503);
  assert.equal(noKeys.body.error, 'chatbox_not_configured');

  const statusOk = await request(app).get('/api/chat/status').set('x-user-token', proToken);
  assert.equal(statusOk.body.allowed, true);
  assert.equal(statusOk.body.reason, null);
});

test('devices: MAC hardware identity makes blocks sticky', async () => {
  const { Device } = await import('../src/models/Device.js');
  const mac = 'a'.repeat(64);

  // register with a mac → stored on the device record
  const reg = await request(app).post('/api/client/register').send({ deviceId: 'dev-mac-1', mac, platform: 'win32' });
  assert.equal(reg.status, 200);
  const stored = await Device.findOne({ deviceId: 'dev-mac-1' }).lean();
  assert.ok(stored.macs.includes(mac));

  // bad mac values are ignored, not stored
  const regBad = await request(app).post('/api/client/register').send({ deviceId: 'dev-mac-2', mac: 'not-a-hash' });
  assert.equal(regBad.status, 200);
  const storedBad = await Device.findOne({ deviceId: 'dev-mac-2' }).lean();
  assert.deepEqual(storedBad.macs, []);

  // block the device → x-device-mac header alone gets 403 on api routes
  await request(app).put(`/api/admin/devices/${stored._id}`).set(ADMIN).send({ blocked: true, blockReason: 'mac test' });
  const deniedMac = await request(app).get('/api/presets').set('x-device-mac', mac);
  assert.equal(deniedMac.status, 403);
  assert.equal(deniedMac.body.error, 'IP_BLOCKED');

  // user wipes app data → new deviceId, same mac → register reports blocked (sticky)
  const regNew = await request(app).post('/api/client/register').send({ deviceId: 'dev-mac-3', mac });
  assert.equal(regNew.body.blocked, true);
  assert.equal(regNew.body.error, 'IP_BLOCKED');
  const newStored = await Device.findOne({ deviceId: 'dev-mac-3' }).lean();
  assert.equal(newStored.blocked, true); // inherited the hardware block

  // cleanup
  await Device.deleteMany({ deviceId: { $in: ['dev-mac-1', 'dev-mac-2', 'dev-mac-3'] } });
  const okAgain = await request(app).get('/api/presets').set('x-device-mac', mac);
  assert.equal(okAgain.status, 200);
});

test('chat: token metering counts usage; exhausted budget → 402', async () => {
  const { User } = await import('../src/models/User.js');
  const { setSetting } = await import('../src/models/Setting.js');
  const { issueUserToken } = await import('../src/lib/tokens.js');

  await setSetting('llmApiKeys', ['test-key-1']);
  await setSetting('llmApiUrl', 'https://llm.test/v1');
  await setSetting('llmModel', 'test-model');

  // stub the LLM provider: fixed reply + usage
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: 'hello back' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  });
  try {
    const u = new User({ email: 'chatmeter@test.dev', emailVerified: true, plan: 'pro', planStatus: 'active', chatAccess: 'approved', tokensLimit: 20 });
    await u.save();
    const token = issueUserToken(u);

    const r1 = await request(app).post('/api/chat').set('x-user-token', token).send({ message: 'hi' });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.reply, 'hello back');
    assert.deepEqual(r1.body.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

    const usage = await request(app).get('/api/chat/usage').set('x-user-token', token);
    assert.equal(usage.status, 200);
    assert.equal(usage.body.used, 15);
    assert.equal(usage.body.limit, 20);

    // second call pushes used to 30 ≥ limit 20 → the call after is refused
    const r2 = await request(app).post('/api/chat').set('x-user-token', token).send({ message: 'hi again' });
    assert.equal(r2.status, 200);
    const r3 = await request(app).post('/api/chat').set('x-user-token', token).send({ message: 'one more' });
    assert.equal(r3.status, 402);
    assert.equal(r3.body.error, 'TOKENS_EXHAUSTED');

    // unlimited (limit 0) never exhausts
    u.tokensLimit = 0;
    await u.save();
    const r4 = await request(app).post('/api/chat').set('x-user-token', token).send({ message: 'unlimited' });
    assert.equal(r4.status, 200);

    await User.deleteOne({ _id: u._id });
  } finally {
    globalThis.fetch = realFetch;
    await setSetting('llmApiKeys', []);
  }
});

test('chat projects: CRUD scoped to the owning user', async () => {
  const { User } = await import('../src/models/User.js');
  const { issueUserToken } = await import('../src/lib/tokens.js');
  const mk = async (email) => {
    const u = new User({ email, emailVerified: true, plan: 'pro', planStatus: 'active', chatAccess: 'approved' });
    await u.save();
    return { user: u, token: issueUserToken(u) };
  };
  const a = await mk('projA@test.dev');
  const b = await mk('projB@test.dev');

  const anon = await request(app).get('/api/chat/projects');
  assert.equal(anon.status, 401);

  const created = await request(app).post('/api/chat/projects').set('x-user-token', a.token).send({ name: '  Launch edit  ' });
  assert.equal(created.status, 201);
  assert.equal(created.body.project.name, 'Launch edit');

  const bad = await request(app).post('/api/chat/projects').set('x-user-token', a.token).send({ name: '   ' });
  assert.equal(bad.status, 400);

  const listA = await request(app).get('/api/chat/projects').set('x-user-token', a.token);
  assert.equal(listA.body.projects.length, 1);
  const listB = await request(app).get('/api/chat/projects').set('x-user-token', b.token);
  assert.equal(listB.body.projects.length, 0); // isolated per user

  // user B cannot delete user A's project
  const delOther = await request(app).delete(`/api/chat/projects/${created.body.project.id}`).set('x-user-token', b.token);
  assert.equal(delOther.status, 404);
  const del = await request(app).delete(`/api/chat/projects/${created.body.project.id}`).set('x-user-token', a.token);
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  const delAgain = await request(app).delete(`/api/chat/projects/${created.body.project.id}`).set('x-user-token', a.token);
  assert.equal(delAgain.status, 404);

  await User.deleteMany({ _id: { $in: [a.user._id, b.user._id] } });
});

test('admin: chat-access review queue — approve grants plan tokens', async () => {
  const { User } = await import('../src/models/User.js');
  const { Plan } = await import('../src/models/Plan.js');

  const plan = await Plan.create({ name: 'TestChat', slug: 'testchat', pricePaise: 100, tokensIncluded: 7777, active: true });
  const u = new User({ email: 'chatreview@test.dev', emailVerified: true, plan: 'testchat', planStatus: 'active', chatAccess: 'pending' });
  await u.save();

  const queue = await request(app).get('/api/admin/chat-access').set(ADMIN);
  assert.equal(queue.status, 200);
  assert.ok(queue.body.items.some((i) => i.email === 'chatreview@test.dev'));

  const approved = await request(app).post(`/api/admin/chat-access/${u._id}`).set(ADMIN).send({ action: 'approve' });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.chatAccess, 'approved');
  assert.equal(approved.body.tokensLimit, 7777);
  const after = await User.findById(u._id).lean();
  assert.equal(after.tokensLimit, 7777);

  // approved user leaves the queue
  const queue2 = await request(app).get('/api/admin/chat-access').set(ADMIN);
  assert.ok(!queue2.body.items.some((i) => i.email === 'chatreview@test.dev'));

  // reject path
  const u2 = new User({ email: 'chatreject@test.dev', emailVerified: true, plan: 'testchat', planStatus: 'active', chatAccess: 'pending' });
  await u2.save();
  const rejected = await request(app).post(`/api/admin/chat-access/${u2._id}`).set(ADMIN).send({ action: 'reject' });
  assert.equal(rejected.body.chatAccess, 'none');

  const badAction = await request(app).post(`/api/admin/chat-access/${u2._id}`).set(ADMIN).send({ action: 'maybe' });
  assert.equal(badAction.status, 400);

  await User.deleteMany({ _id: { $in: [u._id, u2._id] } });
  await Plan.deleteOne({ _id: plan._id });
});

test('billing: paid order sets chatAccess to pending (not downgrading approved)', async () => {
  const crypto = await import('node:crypto');
  const { User } = await import('../src/models/User.js');
  const { Order } = await import('../src/models/Order.js');
  const { Plan } = await import('../src/models/Plan.js');
  const { setSetting } = await import('../src/models/Setting.js');
  const { issueUserToken } = await import('../src/lib/tokens.js');

  const secret = 'test-webhook-secret';
  await setSetting('razorpayKeySecret', secret);
  const plan = await Plan.create({ name: 'BillChat', slug: 'billchat', pricePaise: 5000, tokensIncluded: 1000, active: true });
  const u = new User({ email: 'billchat@test.dev', emailVerified: true, plan: 'basic', planStatus: 'active' });
  await u.save();
  const token = issueUserToken(u);
  const order = await Order.create({ user: u._id, plan: 'billchat', gateway: 'razorpay', gatewayOrderId: 'order_test123', amountPaise: 5000, currency: 'INR' });

  const paymentId = 'pay_test123';
  const sig = crypto.createHmac('sha256', secret).update(`order_test123|${paymentId}`).digest('hex');
  const v = await request(app).post('/api/billing/verify').set('x-user-token', token)
    .send({ orderId: String(order._id), gatewayPaymentId: paymentId, gatewaySignature: sig });
  assert.equal(v.status, 200);
  assert.equal(v.body.chatAccess, 'pending');
  const after = await User.findById(u._id).lean();
  assert.equal(after.chatAccess, 'pending');
  assert.equal(after.plan, 'billchat');

  // already-approved user renewing keeps access (no downgrade to pending)
  after.chatAccess = 'approved';
  await User.updateOne({ _id: u._id }, { $set: { chatAccess: 'approved' } });
  const order2 = await Order.create({ user: u._id, plan: 'billchat', gateway: 'razorpay', gatewayOrderId: 'order_test456', amountPaise: 5000, currency: 'INR' });
  const sig2 = crypto.createHmac('sha256', secret).update(`order_test456|${paymentId}`).digest('hex');
  const v2 = await request(app).post('/api/billing/verify').set('x-user-token', token)
    .send({ orderId: String(order2._id), gatewayPaymentId: paymentId, gatewaySignature: sig2 });
  assert.equal(v2.body.chatAccess, 'approved');

  await User.deleteOne({ _id: u._id });
  await Order.deleteMany({ _id: { $in: [order._id, order2._id] } });
  await Plan.deleteOne({ _id: plan._id });
  await setSetting('razorpayKeySecret', '');
});

test('admin SMTP settings never expose password and generic save is blocked', async () => {
  const { setSetting } = await import('../src/models/Setting.js');
  await setSetting('smtpHost', 'smtp.gmail.com');
  await setSetting('smtpUser', 'sender@example.com');
  await setSetting('smtpPass', 'super-secret-app-password');
  await setSetting('smtpFrom', 'sender@example.com');

  const settings = await request(app).get('/api/admin/settings').set(ADMIN);
  assert.equal(settings.status, 200);
  assert.equal(settings.body.smtp.configured, true);
  assert.equal(settings.body.smtp.passSet, true);
  assert.equal(settings.body.items.smtpPass, undefined);
  assert.ok(!JSON.stringify(settings.body).includes('super-secret-app-password'));

  const blocked = await request(app).put('/api/admin/settings').set(ADMIN)
    .send({ key: 'smtpPass', value: 'replacement-secret' });
  assert.equal(blocked.status, 400);
  assert.ok(!JSON.stringify(blocked.body).includes('replacement-secret'));

  await setSetting('smtpHost', '');
  await setSetting('smtpUser', '');
  await setSetting('smtpPass', '');
  await setSetting('smtpFrom', '');
});

test('free access for all overrides expiry and checkout, blocked stays blocked', async () => {
  const { User } = await import('../src/models/User.js');
  const { setSetting } = await import('../src/models/Setting.js');
  const { issueUserToken } = await import('../src/lib/tokens.js');
  const expired = await User.create({
    email: 'freeforall@test.dev',
    emailVerified: true,
    plan: 'trial',
    trialEndsAt: new Date(Date.now() - 1000),
  });
  const blocked = await User.create({
    email: 'freeblocked@test.dev',
    emailVerified: true,
    plan: 'trial',
    trialEndsAt: new Date(Date.now() - 1000),
    blocked: true,
  });
  const token = issueUserToken(expired);

  await setSetting('freeAccessForAll', true);
  try {
    const me = await request(app).get('/api/auth/me').set('x-user-token', token);
    assert.equal(me.status, 200);
    assert.equal(me.body.user.plan, 'free');
    assert.equal(me.body.user.accessActive, true);
    assert.equal(me.body.user.freeAccess, true);
    assert.equal(me.body.user.trialEndsAt, null);
    assert.equal(me.body.user.features.mcp, true);

    const assets = await request(app).get('/api/user-assets').set('x-user-token', token);
    assert.equal(assets.status, 200);

    const order = await request(app).post('/api/billing/order').set('x-user-token', token).send({ plan: 'basic' });
    assert.equal(order.status, 409);
    assert.equal(order.body.freeAccess, true);

    const users = await request(app).get('/api/admin/users?q=free').set(ADMIN);
    assert.equal(users.body.freeAccessForAll, true);
    assert.equal(users.body.items.find((u) => u.email === expired.email).accessActive, true);
    assert.equal(users.body.items.find((u) => u.email === blocked.email).accessActive, false);
  } finally {
    await setSetting('freeAccessForAll', false);
    await User.deleteMany({ _id: { $in: [expired._id, blocked._id] } });
  }
});
