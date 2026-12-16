// Drop AI — global account access mode.
// Copyright by Dork Industry.
//
// Boss can keep every account free for now from Admin → Settings. The
// underlying plan/trial/subscription dates are preserved, so turning the
// switch off restores the previous billing state. Blocked accounts stay
// blocked in both modes.
import { getSetting } from '../models/Setting.js';

export async function freeAccessForAll() {
  const value = await getSetting('freeAccessForAll', false).catch(() => false);
  return value === true || value === 'true' || value === '1' || value === 1;
}

export function effectiveAccessActive(user, freeForAll = false) {
  if (!user || user.blocked) return false;
  if (freeForAll) return true;
  if (typeof user.accessActive === 'function') return user.accessActive();
  const now = new Date();
  if (user.plan === 'trial') return !user.trialEndsAt || new Date(user.trialEndsAt) > now;
  return user.planStatus === 'active'
    && (!user.subscriptionEndsAt || new Date(user.subscriptionEndsAt) > now);
}
