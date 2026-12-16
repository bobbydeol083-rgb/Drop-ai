// Drop AI — MCP tools for the asset manifest (MOGRT/LUT/B-roll library),
// host-agnostic store operations only.
// Copyright by Dork Industry.
//
// The asset store is built LAZILY — never at import/boot. `deps.store`
// overrides the default factory (used by tests).
//
// NOTE (plugin architecture): the Premiere placement tool `asset_place`
// lives in plugins/premiere/mcp/asset-place.js — it builds/sends
// ExtendScript, so it belongs to the Premiere plugin. It shares this
// module's lazy default store via getAssetStore() so store tools and
// asset_place always see the same in-memory manifest.

import { z } from 'zod';
import { createAssetStore, isAssetValidationError } from '@drop-ai/assets';
import { textEnvelope, errorEnvelope } from './envelopes.js';

let defaultStorePromise = null;

/**
 * Resolve the store: deps.store wins, otherwise the lazy default singleton.
 * Exported so the Premiere plugin's asset_place tool shares the exact same
 * store instance as these store tools.
 */
export function getAssetStore(deps) {
  if (deps && deps.store) return Promise.resolve(deps.store);
  if (!defaultStorePromise) {
    defaultStorePromise = (async () => {
      const store = createAssetStore();
      await store.ready();
      return store;
    })();
  }
  return defaultStorePromise;
}

/** Public asset shape: internal fields (path, addedAt) stay out of listings. */
const publicAsset = (a) =>
  a
    ? {
        id: a.id,
        code: a.code ?? null,
        name: a.name,
        type: a.type,
        category: a.category ?? null,
        thumbnail: a.thumbnail ?? null,
        tags: Array.isArray(a.tags) ? [...a.tags] : [],
        description: a.description ?? '',
        // Present only for remote-backed assets (local assets omit the key).
        ...(a.storage
          ? {
              storage: {
                backend: a.storage.backend,
                fileId: a.storage.fileId ?? null,
                size: a.storage.size ?? null,
                mimeType: a.storage.mimeType ?? null,
              },
            }
          : {}),
      }
    : null;

/**
 * Register the 7 host-agnostic asset-store tools on an McpServer instance.
 * (asset_place moved to the Premiere plugin: plugins/premiere/mcp/asset-place.js.)
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./relay-client.js').RelayClient} relayClient (unused; kept for signature compatibility)
 * @param {{ store?: object }} [deps]
 */
export function registerAssetTools(server, relayClient, deps = {}) {
  server.registerTool(
    'asset_search',
    {
      description:
        'Search the asset manifest (MOGRT templates, LUTs, B-roll, other files) ' +
        'by keyword. Matches against names (weight 2), tags (weight 3) and ' +
        'descriptions (weight 1); ranked best-first.',
      inputSchema: {
        query: z.string().min(1).describe('Keyword search query.'),
        topK: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe('Maximum number of assets (1-50).'),
      },
    },
    async (args) => {
      try {
        const store = await getAssetStore(deps);
        const assets = store.search(args.query, { topK: args.topK ?? 10 });
        return textEnvelope({ assets: assets.map(publicAsset) });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'asset_add',
    {
      description:
        'Add a file to the asset manifest. The file must exist; its extension ' +
        'must match the type (.mogrt, .cube for lut, video extensions for ' +
        'broll; other accepts anything). To register a file that lives on ' +
        'Google Drive instead of local disk, pass `storage` with the Drive ' +
        'fileId — no local file is required and the file downloads on demand ' +
        'when placed (see docs/STORAGE.md).',
      inputSchema: {
        path: z.string().min(1).optional().describe('Path of the asset file on disk (omit for Drive assets).'),
        type: z.enum(['mogrt', 'lut', 'broll', 'audio', 'other']).describe('Asset type.'),
        name: z.string().optional().describe('Display name (defaults to filename).'),
        code: z.string().optional().describe('Unique human-readable code like "TRANS-001" (auto-generated if omitted).'),
        category: z.string().optional().describe('Category like "Transitions", "Caption Styles" (defaults to capitalized type).'),
        thumbnail: z.string().optional().describe('Path to a GIF preview thumbnail.'),
        tags: z.array(z.string()).optional().describe('Search tags.'),
        description: z.string().optional().describe('Human-readable description.'),
        storage: z
          .object({
            backend: z.enum(['gdrive']).describe('Remote storage backend.'),
            fileId: z.string().min(1).describe('Google Drive file id.'),
            fileName: z.string().optional().describe('File name on Drive (used for extension validation).'),
            size: z.number().int().nonnegative().optional().describe('File size in bytes.'),
            mimeType: z.string().optional().describe('MIME type reported by Drive.'),
            checksum: z.string().optional().describe('md5 hex checksum reported by Drive.'),
          })
          .optional()
          .describe('Remote storage reference (omit for local files).'),
      },
    },
    async (args) => {
      try {
        const store = await getAssetStore(deps);
        const asset = store.add({
          path: args.path,
          type: args.type,
          name: args.name,
          code: args.code,
          category: args.category,
          thumbnail: args.thumbnail,
          tags: args.tags ?? [],
          description: args.description ?? '',
          storage: args.storage ?? null,
        });
        return textEnvelope({ asset: publicAsset(asset) });
      } catch (err) {
        // Validation errors (missing file, wrong extension) surface as
        // tool-call errors; anything else (e.g. disk failure) is an envelope.
        if (isAssetValidationError(err)) throw err;
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'asset_remove',
    {
      description: 'Remove an asset from the manifest by id.',
      inputSchema: {
        id: z.string().min(1).describe('Asset id (a_ + 12 hex chars).'),
      },
    },
    async (args) => {
      try {
        const store = await getAssetStore(deps);
        const removed = store.remove(args.id);
        if (!removed) return errorEnvelope(`unknown asset id: ${args.id}`);
        return textEnvelope({ removed: true });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'asset_list',
    {
      description: 'List every asset in the manifest, newest first.',
      inputSchema: {},
    },
    async () => {
      try {
        const store = await getAssetStore(deps);
        return textEnvelope({ assets: store.list().map(publicAsset) });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  // ---- Library tools: user-friendly wrappers for the asset library ----
  // These give LLMs full access to browse, pick, and apply library assets
  // by name, code, or category — supporting both "apply TRANS-001" and
  // "pick a random transition" workflows.

  server.registerTool(
    'library_list',
    {
      description:
        'List the full Drop AI asset library, grouped by category. Each asset ' +
        'has a unique code (e.g. "TRANS-001"), a name, category, type, and ' +
        'optional GIF thumbnail. Use this to browse everything available, or ' +
        'filter by category. When the user asks for a specific asset by name, ' +
        'find its code here first.',
      inputSchema: {
        category: z.string().optional().describe('Filter to a single category (e.g. "Transitions"). Omit for all.'),
      },
    },
    async (args) => {
      const store = await getAssetStore(deps);
      const categories = store.listCategories();
      let assets = store.list().map(publicAsset);
      if (args.category) {
        const cat = args.category.toLowerCase();
        assets = assets.filter((a) => (a.category || '').toLowerCase() === cat);
      }
      // Group by category for easy browsing
      const grouped = {};
      for (const a of assets) {
        const c = a.category || 'Uncategorized';
        if (!grouped[c]) grouped[c] = [];
        grouped[c].push(a);
      }
      return textEnvelope({ categories, grouped, total: assets.length });
    }
  );

  server.registerTool(
    'library_get',
    {
      description:
        'Get a single library asset by its unique code (e.g. "TRANS-001"), ' +
        'its id, or a search query. Returns the full asset record including ' +
        'code, category, and thumbnail path.',
      inputSchema: {
        query: z.string().min(1).describe('Asset code, id, or search query (e.g. "TRANS-001" or "glitch transition").'),
      },
    },
    async (args) => {
      const store = await getAssetStore(deps);
      const asset = store.resolve(args.query);
      if (!asset) return errorEnvelope(`no library asset found for "${args.query}"`);
      return textEnvelope({ asset: publicAsset(asset) });
    }
  );

  server.registerTool(
    'library_categories',
    {
      description:
        'List all dynamic categories in the Drop AI asset library. Categories ' +
        'are user-defined (e.g. "Transitions", "Caption Styles", "LUTs"). ' +
        'Use library_list with a category name to see its assets.',
      inputSchema: {},
    },
    async () => {
      const store = await getAssetStore(deps);
      const categories = store.listCategories();
      const counts = {};
      for (const a of store.list()) {
        const c = a.category || 'Uncategorized';
        counts[c] = (counts[c] || 0) + 1;
      }
      return textEnvelope({ categories, counts });
    }
  );

  // --- Backend library tools (NEW in 3.0.35) ---
  // These let Claude search/download/place from the 1145-preset backend
  // library directly, not just locally-installed assets.

  server.registerTool(
    'backend_search',
    {
      description:
        'Search the Drop AI backend preset library (1145+ presets: transitions, ' +
        'text animations, SFX, LUTs, MOGRTs, backgrounds, overlays). Returns ' +
        'matching presets with names, categories, and thumbnails. Use this to ' +
        'find assets by keyword, then backend_download to get the file.',
      inputSchema: {
        query: z.string().min(1).describe('Keyword search query (e.g. "glitch transition", "text animation").'),
        category: z.string().optional().describe('Filter by category name (e.g. "Transitions", "Text Animations").'),
        topK: z.number().int().min(1).max(50).default(10).describe('Maximum results (1-50).'),
      },
    },
    async (args) => {
      try {
        const params = new URLSearchParams({ search: args.query, limit: String(args.topK ?? 10) });
        if (args.category) params.set('category', args.category);
        const backendBase = process.env.DROP_AI_BACKEND_URL || 'https://mcpagent.cloud';
        const res = await fetch(`${backendBase}/api/presets?${params}`);
        if (!res.ok) return errorEnvelope(`Backend search failed: ${res.status}`);
        const data = await res.json();
        const presets = (data.presets || data || []).map(p => ({
          id: p._id || p.id,
          name: p.name,
          slug: p.slug,
          type: p.type,
          category: p.category?.name || p.category,
          thumbnailUrl: p.thumbnailUrl || null,
          description: p.description || '',
        }));
        return textEnvelope({ presets, total: data.total || presets.length });
      } catch (err) {
        return errorEnvelope(`Backend search error: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'backend_download',
    {
      description:
        'Download a preset from the Drop AI backend library by its slug or ID. ' +
        'Downloads the file to the local presets folder and registers it in ' +
        'the asset store, so it can then be placed with asset_place.',
      inputSchema: {
        slug: z.string().min(1).describe('Preset slug or ID from backend_search.'),
      },
    },
    async (args) => {
      try {
        const { getDropAiDataDir } = await import('@drop-ai/common');
        const fs = await import('node:fs');
        const path = await import('node:path');

        // 1. Get preset details from backend
        const backendBase2 = process.env.DROP_AI_BACKEND_URL || 'https://mcpagent.cloud';
        const searchRes = await fetch(`${backendBase2}/api/presets?search=${encodeURIComponent(args.slug)}&limit=5`);
        if (!searchRes.ok) return errorEnvelope(`Failed to find preset: ${searchRes.status}`);
        const searchData = await searchRes.json();
        const presets = searchData.presets || [];
        const preset = presets.find(p => p.slug === args.slug || String(p._id) === args.slug) || presets[0];
        if (!preset) return errorEnvelope(`Preset not found: ${args.slug}`);

        // 2. Download the file
        const dataDir = getDropAiDataDir();
        const presetDir = path.join(dataDir, 'presets', preset.slug);
        if (!fs.existsSync(presetDir)) fs.mkdirSync(presetDir, { recursive: true });

        const dlRes = await fetch(`${backendBase2}/api/presets/${preset._id}/download`);
        if (!dlRes.ok) return errorEnvelope(`Download failed: ${dlRes.status}`);

        const filename = preset.files?.[0]?.filename || `${preset.slug}.bin`;
        const destPath = path.join(presetDir, filename);
        const buffer = Buffer.from(await dlRes.arrayBuffer());
        fs.writeFileSync(destPath, buffer);

        // 3. Register in asset store
        const store = await getAssetStore(deps);
        store.add({
          id: `preset-${preset.slug}`,
          name: preset.name,
          type: preset.type,
          category: preset.category?.name || preset.category,
          path: destPath,
          tags: ['preset', `preset:${preset.slug}`, ...(preset.tags || [])],
        });

        return textEnvelope({
          ok: true,
          name: preset.name,
          path: destPath,
          message: `Downloaded "${preset.name}". Use asset_place to place it.`,
        });
      } catch (err) {
        return errorEnvelope(`Download error: ${err.message}`);
      }
    }
  );
}
