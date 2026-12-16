// Drop AI preset library — Express app entry.
// Copyright by Dork Industry.
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { config } from './config.js';
import { connectDb } from './db.js';
import { presetsRouter } from './routes/presets.js';
import { filtersRouter } from './routes/filters.js';
import { adminRouter } from './routes/admin.js';
import { adminLoginHandler, adminLogoutHandler } from './middleware/adminSession.js';
import { clientRouter } from './routes/client.js';
import { chatHandler, chatStatusHandler, chatUsageHandler, chatProjectsRouter } from './routes/chat.js';
import { authRouter } from './routes/auth.js';
import { billingRouter } from './routes/billing.js';
import { userAssetsRouter, adminListUserAssets } from './routes/userAssets.js';
import { blockCheck } from './middleware/blockCheck.js';
import { absolutePath } from './lib/storage.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Behind Apache (X-Forwarded-For) — needed for real client IPs in
  // blockCheck and rate limiting.
  app.set('trust proxy', 1);
  app.use(cors({ origin: config.corsOrigins.includes('*') ? '*' : config.corsOrigins }));
  app.use(express.json({ limit: '1mb' }));
  app.use(rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'dropai-preset-library', version: '0.2.0' }));
  // Catalog version endpoint: the Electron app polls this to know when the
  // cloud catalog changed (preset updates are independent of app updates).
  app.get('/api/catalog/version', async (_req, res, next) => {
    try {
      const { Preset } = await import('./models/Preset.js');
      const latest = await Preset.findOne().sort({ updatedAt: -1 }).select('updatedAt');
      const count = await Preset.countDocuments({ published: true });
      // Include the count so deletions also bump the version.
      res.json({ version: latest ? `${count}:${latest.updatedAt.toISOString()}` : null });
    } catch (err) { next(err); }
  });

  // Phone-home stays reachable even for blocked devices (they need to learn
  // they are blocked from the response itself).
  app.use('/api/client', clientRouter);
  // IP / device block enforcement on everything else under /api.
  app.use('/api', blockCheck);

  app.use('/api/presets', presetsRouter);
  app.use('/api/filters', filtersRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/billing', billingRouter);
  app.use('/api/user-assets', userAssetsRouter);

  // Public legal pages (needed for Google OAuth branding/verification).
  const legalPage = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} — Drop AI</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222}h1{font-size:26px}h2{font-size:18px;margin-top:28px}</style></head><body><h1>${title}</h1>${body}<p style="color:#666;margin-top:40px">Drop AI by Dork Industry · Contact: bobbydeol083@gmail.com · Last updated: 20 October 2026</p></body></html>`;
  app.get('/privacy', (_req, res) => {
    res.type('html').send(legalPage('Privacy Policy', `
      <p>Drop AI is a desktop application by Dork Industry that helps video editors discover, download and use creative presets and assets inside Adobe Premiere Pro.</p>
      <h2>What we collect</h2>
      <p>Account information (name and email address), a device identifier derived from your computer's network hardware address, and usage information such as which presets you download and your subscription status.</p>
      <h2>How we use it</h2>
      <p>To operate your account and subscription, deliver preset and asset downloads, prevent abuse, and improve the service. Assets you upload to your personal library are stored on our servers so they are available to you across your devices and in our admin system.</p>
      <h2>Google Drive</h2>
      <p>Our servers use Google Drive storage to host preset files. The application accesses only files that we store for the service; it does not access your personal Google Drive files.</p>
      <h2>Payments</h2>
      <p>Payments are processed by Razorpay. We do not store your card details on our servers.</p>
      <h2>Sharing</h2>
      <p>We do not sell your personal information. Data is shared only with the service providers needed to run Drop AI (hosting, storage and payment processing).</p>
      <h2>Your choices</h2>
      <p>You may request access to or deletion of your account data at any time by contacting us at the email below.</p>`));
  });
  app.get('/terms', (_req, res) => {
    res.type('html').send(legalPage('Terms of Service', `
      <p>By using Drop AI, a desktop application by Dork Industry, you agree to these terms.</p>
      <h2>The service</h2>
      <p>Drop AI provides a library of creative presets and assets for use in video editing, an AI-assisted panel for Adobe Premiere Pro, and related tools, offered under free-trial and paid subscription plans.</p>
      <h2>Your account</h2>
      <p>You are responsible for your account and for keeping your sign-in details secure. One subscription covers the devices permitted by your plan.</p>
      <h2>Acceptable use</h2>
      <p>Do not redistribute, resell or share downloaded presets or assets outside your own projects, and do not attempt to bypass subscription, payment or access controls.</p>
      <h2>Content you upload</h2>
      <p>Assets you upload to your personal library remain yours. You grant us the right to store and deliver them back to you as part of the service.</p>
      <h2>Payments and refunds</h2>
      <p>Paid plans are billed through Razorpay. Refund requests are handled case by case; contact us at the email below.</p>
      <h2>Liability</h2>
      <p>The service is provided "as is" without warranties. To the maximum extent permitted by law, Dork Industry is not liable for indirect or consequential damages arising from use of the service.</p>
      <h2>Changes</h2>
      <p>We may update these terms; continued use of Drop AI after an update means you accept the revised terms.</p>`));
  });

  // Hosted Razorpay checkout page — the desktop opens this in the system browser.
  app.get('/pay/:orderId', async (req, res, next) => {
    try {
      const { Order } = await import('./models/Order.js');
      const order = await Order.findById(req.params.orderId).lean();
      if (!order) return res.status(404).send('Order not found');
      if (order.status === 'paid') return res.send('<h2>Already paid</h2><p>Return to the Drop AI app.</p>');
      const { razorpayCreds } = await import('./lib/payments.js');
      const { keyId } = await razorpayCreds();
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Drop AI — Complete payment</title>
        <script src="https://checkout.razorpay.com/v1/checkout.js"><\/script>
        <style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
        .card{background:#fff;padding:40px;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.1);text-align:center;max-width:400px}
        button{background:#000;color:#fff;border:0;padding:14px 32px;border-radius:8px;font-size:16px;cursor:pointer}
        button:disabled{opacity:.5}</style></head><body>
        <div class="card"><h2>Drop AI — ${order.plan}</h2>
        <p>Amount: ₹${(order.amountPaise/100).toFixed(2)}</p>
        <button id="pay">Pay now</button>
        <p id="msg" style="color:#666;margin-top:16px"></p></div>
        <script>
        document.getElementById('pay').onclick = function() {
          this.disabled = true;
          var rzp = new Razorpay({
            key: '${keyId}',
            amount: ${order.amountPaise},
            currency: '${order.currency || 'INR'}',
            order_id: '${order.gatewayOrderId}',
            name: 'Drop AI',
            description: '${order.plan} plan',
            handler: function(resp) {
              fetch('/api/billing/verify', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({
                  orderId: '${order._id}',
                  gatewayPaymentId: resp.razorpay_payment_id,
                  gatewaySignature: resp.razorpay_signature
                })
              }).then(r=>r.json()).then(d=>{
                if (d.ok || d.user) {
                  document.getElementById('msg').innerHTML = '<b style="color:green">Payment successful!</b><br>Return to the Drop AI app and press "Refresh status".';
                } else {
                  document.getElementById('msg').textContent = 'Verification failed: ' + (d.error||'unknown');
                }
              });
            },
            modal: { ondismiss: function() { document.getElementById('pay').disabled = false; } }
          });
          rzp.open();
        };
        <\/script></body></html>`;
      res.send(html);
    } catch (err) { next(err); }
  });
  // Admin login/logout (username + password → session token).
  app.post('/api/admin/login', adminLoginHandler);
  app.post('/api/admin/logout', adminLogoutHandler);
  app.use('/api/admin', adminRouter);

  // Public banners for the desktop home page slider (managed from the admin panel).
  // Returns every active banner sorted by `order` ascending; `banner` is the
  // first one for backward compatibility with older desktop builds.
  app.get('/api/banner', async (_req, res, next) => {
    try {
      const { Banner } = await import('./models/Banner.js');
      const banners = await Banner.find({ active: true }).sort({ order: 1, createdAt: 1 }).lean();
      res.json({ banners, banner: banners[0] || null });
    } catch (err) { next(err); }
  });

  // In-app LLM chatbox (Phase E — review-gated, token-metered).
  app.post('/api/chat', chatHandler);
  app.get('/api/chat/status', chatStatusHandler);
  app.get('/api/chat/usage', chatUsageHandler);
  app.use('/api/chat/projects', chatProjectsRouter);

  // OTA updates (Phase E). Desktop checks on startup.
  app.get('/api/updates/latest', async (req, res, next) => {
    try {
      const { AppVersion, compareVersions } = await import('./models/AppVersion.js');
      const current = String(req.query.current || '0.0.0');
      const latest = await AppVersion.findOne({ active: true }).sort({ createdAt: -1 }).lean();
      if (!latest || compareVersions(latest.version, current) <= 0) {
        return res.json({ updateAvailable: false, current });
      }
      res.json({
        updateAvailable: true,
        current,
        version: latest.version,
        url: latest.url,
        notes: latest.notes,
        mandatory: !!latest.mandatory,
      });
    } catch (err) { next(err); }
  });

  // Serve uploaded files (previews/thumbnails); preset binaries go through
  // /api/presets/:id/download so downloads are counted.
  app.use('/files', express.static(config.uploadDir, { fallthrough: true }));

  // ---- Robust OTA (replaces fragile direct links) ----
  // GET /api/ota/latest.yml — manifest for the desktop updater.
  app.get('/api/ota/latest.yml', async (req, res, next) => {
    try {
      const { AppVersion, compareVersions } = await import('./models/AppVersion.js');
      const { findUpdatePackage, sha256File } = await import('./lib/ota.js');
      const current = String(req.query.current || '0.0.0');
      const latest = await AppVersion.findOne({ active: true }).sort({ createdAt: -1 }).lean();
      if (!latest || compareVersions(latest.version, current) <= 0) {
        return res.status(204).end(); // no update
      }
      const pkg = findUpdatePackage(latest.version);
      if (!pkg) {
        // Version published but package not uploaded yet — fall back to URL.
        return res.json({ updateAvailable: true, version: latest.version, url: latest.url, notes: latest.notes, legacy: true });
      }
      const sha256 = await sha256File(pkg.path);
      // Delta patch: if we have a patch from the requester's version, offer it.
      let patchYml = '';
      try {
        const { findPatchPackage } = await import('./lib/ota.js');
        const patch = findPatchPackage(current, latest.version);
        if (patch) {
          const patchSha = await sha256File(patch.path);
          patchYml =
            `patchFrom: ${current}\n` +
            `patchFile: ${patch.file}\n` +
            `patchSha256: ${patchSha}\n` +
            `patchSize: ${patch.size}\n` +
            `patchUrl: /api/ota/patch/${latest.version}/from/${current}\n`;
        }
      } catch { /* no patch available — full download only */ }
      res.type('text/yaml').send(
        `version: ${latest.version}\n` +
        `notes: ${(latest.notes || '').replace(/\n/g, ' ').slice(0, 500)}\n` +
        `mandatory: ${!!latest.mandatory}\n` +
        `file: ${latest.version}.zip\n` +
        `sha256: ${sha256}\n` +
        `size: ${pkg.size}\n` +
        `url: /api/ota/download/${latest.version}.zip\n` +
        patchYml
      );
    } catch (err) { next(err); }
  });

  // GET /api/ota/download/:version.zip — the update package.
  app.get('/api/ota/download/:file', async (req, res, next) => {
    try {
      const { findUpdatePackage } = await import('./lib/ota.js');
      const m = String(req.params.file || '').match(/^([0-9a-zA-Z.\-]+)\.zip$/);
      if (!m) return res.status(400).json({ error: 'bad file' });
      const pkg = findUpdatePackage(m[1]);
      if (!pkg) return res.status(404).json({ error: 'update package not found' });
      const fs = await import('node:fs');
      const total = pkg.size;
      const range = req.headers.range;
      res.type('application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${m[1]}.zip"`);
      res.setHeader('Accept-Ranges', 'bytes');
      if (range) {
        // Resume support: serve the requested byte range (RFC 7233).
        const rm = String(range).match(/bytes=(\d*)-(\d*)/);
        const start = rm && rm[1] ? parseInt(rm[1], 10) : 0;
        const end = rm && rm[2] ? parseInt(rm[2], 10) : total - 1;
        if (Number.isNaN(start) || Number.isNaN(end) || start >= total || end >= total || start > end) {
          res.setHeader('Content-Range', `bytes */${total}`);
          return res.status(416).end();
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', end - start + 1);
        fs.createReadStream(pkg.path, { start, end }).pipe(res);
      } else {
        res.setHeader('Content-Length', total);
        fs.createReadStream(pkg.path).pipe(res);
      }
    } catch (err) { next(err); }
  });

  // GET /api/ota/patch/:toVersion/from/:fromVersion — delta patch package.
  app.get('/api/ota/patch/:toVersion/from/:fromVersion', async (req, res, next) => {
    try {
      const { findPatchPackage } = await import('./lib/ota.js');
      const patch = findPatchPackage(req.params.fromVersion, req.params.toVersion);
      if (!patch) return res.status(404).json({ error: 'patch not found' });
      const fs = await import('node:fs');
      res.type('application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${patch.file}"`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', patch.size);
      const range = req.headers.range;
      if (range) {
        const rm = String(range).match(/bytes=(\d*)-(\d*)/);
        const total = patch.size;
        const start = rm && rm[1] ? parseInt(rm[1], 10) : 0;
        const end = rm && rm[2] ? parseInt(rm[2], 10) : total - 1;
        if (Number.isNaN(start) || Number.isNaN(end) || start >= total || end >= total || start > end) {
          res.setHeader('Content-Range', `bytes */${total}`);
          return res.status(416).end();
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', end - start + 1);
        fs.createReadStream(patch.path, { start, end }).pipe(res);
      } else {
        fs.createReadStream(patch.path).pipe(res);
      }
    } catch (err) { next(err); }
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error('[preset-library]', err.message);
    const status = err.status || 500;
    res.status(status).json({ error: status === 500 ? 'internal error' : err.message });
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const app = createApp();
  connectDb()
    .then(async () => {
      // Seed default subscription plans on first boot.
      const { seedPlans } = await import('./models/Plan.js');
      await seedPlans().catch((e) => console.error('plan seed failed:', e.message));
      app.listen(config.port, () => console.log(`preset library listening on :${config.port}`));
    })
    .catch((err) => { console.error('db connect failed:', err.message); process.exit(1); });
}
