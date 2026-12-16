// Drop AI preset library — public filter routes.
// Copyright by Dork Industry.
//
// The Electron Library tab fetches these on launch: filter chips, labels,
// order and icons are all backend-controlled, never hardcoded in the app.
//
// v2: filters are DERIVED from categories (the boss's category/subcategory
// system replaces the old free-text filters). The legacy Filter collection is
// still honored if it has entries, so old setups keep working; otherwise the
// enabled top-level categories become the chips.
import { Router } from 'express';
import { Filter } from '../models/Filter.js';
import { Category } from '../models/Category.js';

export const filtersRouter = Router();

// GET /api/filters — enabled filters in display order
// ?host=premiere — only return categories relevant to this host
filtersRouter.get('/', async (req, res, next) => {
  try {
    const host = String(req.query.host || '').toLowerCase().trim();
    const legacy = await Filter.find({ enabled: true }).sort({ order: 1 }).lean();
    if (legacy.length) {
      return res.json({
        filters: legacy.map((f) => ({ key: f.key, label: f.label, icon: f.icon, types: f.types })),
        source: 'legacy',
      });
    }
    let cats = await Category.find({ enabled: true, parent: null }).sort({ order: 1, name: 1 }).lean();
    // Filter parents by host: "Premiere Pro" ↔ host=premiere, "After Effects" ↔ host=aftereffects
    if (host) {
      cats = cats.filter(c => {
        const n = c.name.toLowerCase().replace(/\s+/g, '');
        return n.includes(host) || host.includes(n);
      });
    }
    const catIds = cats.map(c => String(c._id));
    const subs = await Category.find({ enabled: true, parent: { $in: cats.map(c => c._id) } }).sort({ order: 1, name: 1 }).lean();
    // Build parent > children map for the hierarchical response (newer apps).
    const byParent = new Map();
    for (const s of subs) {
      const pid = String(s.parent);
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push({ key: s.slug, label: s.name, icon: s.icon });
    }
    // FLAT list for current desktop app (it ignores `children`).
    // Parents first, then all subcategories — the app renders them as chips.
    // Labels include parent name to avoid duplicates (e.g. "Premiere Pro › Text Animations").
    const flat = [];
    for (const c of cats) {
      flat.push({ key: c.slug, label: c.name, icon: c.icon });
      const children = byParent.get(String(c._id)) || [];
      for (const ch of children) {
        flat.push({ key: ch.key, label: `${c.name} › ${ch.label}`, icon: ch.icon });
      }
    }
    res.json({
      filters: flat,
      // Hierarchical version for apps that support it:
      grouped: cats.map((c) => ({
        key: c.slug,
        label: c.name,
        icon: c.icon,
        children: byParent.get(String(c._id)) || [],
      })),
      source: 'categories',
    });
  } catch (err) { next(err); }
});
