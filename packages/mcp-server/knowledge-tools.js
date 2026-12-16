// Drop AI — MCP tools for the knowledge base (Premiere ExtendScript reference
// plus the user's rulebooks). Copyright by Dork Industry.
//
// The knowledge store comes from @drop-ai/knowledge and is built LAZILY —
// never at import/boot — via a default factory that embeds locally with
// transformers.js. `deps.store` overrides the factory (used by tests).

import { z } from 'zod';
import { normalizePath } from '@drop-ai/common';
import { textEnvelope, errorEnvelope } from './envelopes.js';

let defaultStorePromise = null;

/**
 * Load @drop-ai/knowledge on first use, build the store with a local
 * transformers.js embedder, and await ready(). Throws a clear error when the
 * knowledge package is not installed.
 */
async function loadDefaultStore() {
  let mod;
  try {
    // Built from parts so bundlers (vitest/vite) cannot statically pre-resolve
    // it: @drop-ai/knowledge may not be built yet when this file is
    // transformed. At runtime Node resolves it normally via node_modules.
    const specifier = '@drop-ai/' + 'knowledge';
    mod = await import(specifier);
  } catch (err) {
    throw new Error(
      `knowledge store is unavailable: @drop-ai/knowledge could not be loaded (${err.message})`
    );
  }
  const { createKnowledgeStore, createTransformersEmbedder } = mod;
  if (
    typeof createKnowledgeStore !== 'function' ||
    typeof createTransformersEmbedder !== 'function'
  ) {
    throw new Error(
      'knowledge store is unavailable: @drop-ai/knowledge does not export ' +
        'createKnowledgeStore/createTransformersEmbedder'
    );
  }
  const store = createKnowledgeStore({ embedder: createTransformersEmbedder({}) });
  await store.ready();
  return store;
}

/** Resolve the store: deps.store wins, otherwise the lazy default singleton. */
function getStore(deps) {
  if (deps && deps.store) return Promise.resolve(deps.store);
  if (!defaultStorePromise) defaultStorePromise = loadDefaultStore();
  return defaultStorePromise;
}

const searchResultShape = (r) => {
  const out = {
    source: r?.source ?? null,
    title: r?.title ?? null,
    section: r?.section ?? null,
    text: r?.text ?? r?.chunk ?? '',
    score: r?.score ?? 0,
  };
  if (r?.page) out.page = r.page;
  if (Array.isArray(r?.images) && r.images.length > 0) out.images = r.images;
  return out;
};

/**
 * Register the 3 knowledge tools on an McpServer instance.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./relay-client.js').RelayClient} relayClient (unused; kept for signature symmetry)
 * @param {{ store?: object }} [deps]
 */
export function registerKnowledgeTools(server, relayClient, deps = {}) {
  server.registerTool(
    'knowledge_search',
    {
      description:
        'Semantic search over the Drop AI knowledge base: the Premiere Pro ' +
        'ExtendScript API reference and the user\'s rulebooks. Call this before ' +
        'writing raw JSX — it finds the exact API surface and project conventions. ' +
        'Results may include screenshot image IDs (from PDF pages) — use ' +
        'knowledge_get_image to actually SEE them when visual guidance matters.',
      inputSchema: {
        query: z.string().min(1).describe('Natural-language search query.'),
        topK: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe('Maximum number of results (1-20).'),
      },
    },
    async (args) => {
      try {
        const store = await getStore(deps);
        const results = await store.search(args.query, { topK: args.topK ?? 5 });
        return textEnvelope({
          results: (Array.isArray(results) ? results : []).map(searchResultShape),
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  const addInputSchema = z
    .object({
      filePath: z
        .string()
        .min(1)
        .optional()
        .describe('Absolute path of a document file to import and chunk.'),
      title: z.string().min(1).optional().describe('Title for inline text (with text).'),
      text: z.string().min(1).optional().describe('Inline text to add (with title).'),
    })
    .refine(
      (d) => {
        const hasFile = typeof d.filePath === 'string' && d.filePath.length > 0;
        const hasText =
          typeof d.title === 'string' &&
          d.title.length > 0 &&
          typeof d.text === 'string' &&
          d.text.length > 0;
        return (hasFile ? 1 : 0) + (hasText ? 1 : 0) === 1;
      },
      { message: 'Provide exactly one source: filePath, or both title and text.' }
    );

  server.registerTool(
    'knowledge_add',
    {
      description:
        'Add a document to the knowledge base: either import a file from disk ' +
        '(filePath) or store inline text (title + text). The document is ' +
        'chunked and embedded for semantic search.',
      inputSchema: addInputSchema,
    },
    async (args) => {
      let abs = null;
      if (args.filePath) {
        try {
          abs = normalizePath(args.filePath);
        } catch (err) {
          // Argument validation error: throw so the SDK reports a call error.
          throw new Error(`invalid filePath: ${err.message}`);
        }
      }
      try {
        const store = await getStore(deps);
        const added = abs ? await store.importUpload(abs) : await store.addText({ title: args.title, text: args.text });
        return textEnvelope({
          source: added?.source ?? null,
          title: added?.title ?? null,
          chunks: added?.chunks ?? 0,
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'knowledge_list_sources',
    {
      description:
        'List the documents currently in the knowledge base: source id, title, ' +
        'chunk count, and last-updated timestamp.',
      inputSchema: {},
    },
    async () => {
      try {
        const store = await getStore(deps);
        const sources = await store.listSources();
        return textEnvelope({
          sources: (Array.isArray(sources) ? sources : []).map((s) => ({
            source: s?.source ?? null,
            title: s?.title ?? null,
            chunks: s?.chunks ?? 0,
            updatedAt: s?.updatedAt ?? null,
            status: s?.status ?? 'ready',
            packets: s?.packets ?? 0,
          })),
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'knowledge_get_image',
    {
      description:
        'Retrieve a screenshot extracted from a PDF in the knowledge base, ' +
        'as a viewable image. knowledge_search results include image IDs when ' +
        'the matched text came from a page with screenshots — call this tool ' +
        'with that ID to SEE the screenshot (UI layouts, button positions, ' +
        'panel arrangements) that the text alone cannot describe.',
      inputSchema: {
        imageId: z
          .string()
          .min(1)
          .describe('Image ID from a knowledge_search result (e.g. "upload:guide.pdf#img-0").'),
      },
    },
    async (args) => {
      try {
        const store = await getStore(deps);
        const img = await store.getImage(args.imageId);
        return {
          content: [
            {
              type: 'image',
              data: img.pngBase64,
              mimeType: 'image/png',
            },
            {
              type: 'text',
              text: JSON.stringify({ id: img.id, page: img.page, sizeBytes: img.size }),
            },
          ],
        };
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );

  server.registerTool(
    'knowledge_get_bundle',
    {
      description:
        'Read the full .drop knowledge bundle for a source — all packets in ' +
        'guaranteed sequence order (seq 0, 1, 2…), with page numbers, sections, ' +
        'text, and image references. Use after knowledge_search when you need ' +
        'the complete document structure, to read surrounding context in order, ' +
        'or to verify packet sequence. Each packet\'s images are bound to that ' +
        'packet by page — they never mix across packets.',
      inputSchema: {
        source: z
          .string()
          .min(1)
          .describe('Source ID from knowledge_list_sources (e.g. "upload:guide.pdf").'),
        fromSeq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Start packet sequence (default 0). Use to page through large documents.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max packets to return (default 20). Large bundles are paginated.'),
      },
    },
    async (args) => {
      try {
        const store = await getStore(deps);
        const bundle = await store.getBundle(args.source);
        const fromSeq = args.fromSeq ?? 0;
        const limit = args.limit ?? 20;
        const packets = (bundle.packets || [])
          .filter((p) => p.seq >= fromSeq)
          .slice(0, limit)
          .map((p) => ({
            seq: p.seq,
            page: p.page,
            section: p.section || '',
            text: p.text,
            images: (p.images || []).map((im) => ({ seq: im.seq, id: im.id, page: im.page })),
          }));
        return textEnvelope({
          format: bundle.format,
          source: bundle.source,
          title: bundle.title,
          totalPackets: (bundle.packets || []).length,
          packetGroups: bundle.packetGroups || 1,
          returnedFrom: fromSeq,
          returnedCount: packets.length,
          packets,
        });
      } catch (err) {
        return errorEnvelope(err.message);
      }
    }
  );
}
