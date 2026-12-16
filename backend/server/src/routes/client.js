// Drop AI preset library — desktop client phone-home routes.
// Copyright by Dork Industry.
//
// The desktop app calls POST /api/client/register on startup so the admin
// panel's Devices tab can see every install. The response always carries the
// block state, so a blocked device learns it immediately. These routes are NOT
// behind blockCheck (a blocked device must be able to ask "am I blocked?").
import { Router } from 'express';
import { Device, IpBlock } from '../models/Device.js';
import { clientIp, BLOCKED_MESSAGE } from '../middleware/blockCheck.js';

export const clientRouter = Router();

// POST /api/client/register { deviceId, mac?, appVersion?, platform?, label? }
// `mac` is the desktop app's sha256 hex digest of its sorted MAC addresses —
// the hardware identity that makes blocks stick across app-data wipes.
clientRouter.post('/register', async (req, res, next) => {
  try {
    const deviceId = String(req.body?.deviceId || '').trim().slice(0, 120);
    if (!deviceId) return res.status(400).json({ error: 'deviceId is required' });
    const rawMac = String(req.body?.mac || '').trim().toLowerCase();
    const mac = /^[0-9a-f]{64}$/.test(rawMac) ? rawMac : '';
    const ip = clientIp(req);
    const setOnInsert = { firstSeen: new Date(), blocked: false };
    const update = {
      $set: {
        lastIp: ip,
        lastSeen: new Date(),
        appVersion: String(req.body?.appVersion || '').slice(0, 40),
        platform: String(req.body?.platform || '').slice(0, 40),
      },
      $setOnInsert: setOnInsert,
      $addToSet: { ips: ip },
    };
    if (mac) update.$addToSet.macs = mac;
    if (req.body?.label !== undefined) update.$set.label = String(req.body.label).slice(0, 120);
    // Sticky block: if this hardware was blocked under a different deviceId
    // (app data wiped → new random id), the new record inherits the block.
    // (MongoDB forbids the same path in $set and $setOnInsert together.)
    if (mac) {
      const macBlocked = await Device.findOne({ macs: mac, blocked: true }).lean();
      if (macBlocked) {
        update.$set.blocked = true;
        update.$set.blockedAt = macBlocked.blockedAt || new Date();
        update.$set.blockReason = macBlocked.blockReason || 'blocked device (hardware match)';
        delete update.$setOnInsert.blocked;
      }
    }
    const device = await Device.findOneAndUpdate({ deviceId }, update, {
      new: true, upsert: true, setDefaultsOnInsert: true,
    }).lean();
    const ipBlocked = await IpBlock.findOne({ ip }).lean();
    const blocked = ipBlocked || device.blocked;
    res.json({
      ok: true,
      deviceId: device.deviceId,
      blocked: !!blocked,
      ...(blocked ? { error: 'IP_BLOCKED', message: BLOCKED_MESSAGE } : {}),
    });
  } catch (err) { next(err); }
});
