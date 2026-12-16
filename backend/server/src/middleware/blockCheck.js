// Drop AI preset library — IP / device block enforcement.
// Copyright by Dork Industry.
//
// Mounted on /api (after the public register + health routes). A blocked IP
// or blocked device gets 403 { error: 'IP_BLOCKED' }; the desktop app turns
// that into "Your IP got blocked — contact support" and closes.
import { Device, IpBlock } from '../models/Device.js';

export const BLOCKED_MESSAGE = 'You are no longer authorised to use Drop AI contact support.';

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || '';
}

export function blockCheck(req, res, next) {
  const deviceId = req.headers['x-device-id'] ? String(req.headers['x-device-id']).slice(0, 120) : '';
  const deviceMac = req.headers['x-device-mac'] ? String(req.headers['x-device-mac']).toLowerCase().slice(0, 64) : '';
  Promise.all([
    IpBlock.findOne({ ip: clientIp(req) }).lean(),
    deviceId ? Device.findOne({ deviceId }).lean() : null,
    // Hardware identity: the desktop sends sha256 hex of its sorted MACs.
    /^[0-9a-f]{64}$/.test(deviceMac) ? Device.findOne({ macs: deviceMac }).lean() : null,
  ])
    .then(([ipBlock, device, macDevice]) => {
      if (ipBlock || (device && device.blocked) || (macDevice && macDevice.blocked)) {
        return res.status(403).json({ error: 'IP_BLOCKED', message: BLOCKED_MESSAGE });
      }
      next();
    })
    .catch(next);
}
