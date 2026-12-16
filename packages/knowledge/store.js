// Drop AI — LanceDB-backed knowledge store for the RAG package.
// Copyright by Dork Industry.
//
// Local vector search over ingested Markdown (Premiere Pro API notes, user
// rulebooks, how-tos). LanceDB runs embedded — no server, no network.
// A small JSON registry alongside the DB tracks sources (titles, chunk
// counts, upload paths) for listSources()/removeSource().

import fs from 'node:fs/promises';
import path from 'node:path';
import * as lancedb from '@lancedb/lancedb';
import { getDropAiDataDir } from '@drop-ai/common';
import { chunkMarkdown } from './chunk.js';

const TABLE_NAME = 'chunks';
const REGISTRY_FILE = 'knowledge-registry.json';
const SEARCH_TRUNCATE_AT = 1200;

/**
 * Create a knowledge store.
 * @param {{ dataDir?: string, embedder: { embed: (texts: string[]) => Promise<number[][]> }, dbDir?: string }} [opts]
 *   dataDir defaults to getDropAiDataDir(); LanceDB lives at dbDir
 *   (default: <dataDir>/lancedb).
 */
export function createKnowledgeStore({ dataDir, embedder, dbDir } = {}) {
  if (!embedder || typeof embedder.embed !== 'function') {
    throw new Error('createKnowledgeStore requires an embedder with an embed(texts) method');
  }
  const root = dataDir || getDropAiDataDir();
  const lanceDir = dbDir || path.join(root, 'lancedb');
  const knowledgeDir = path.join(root, 'knowledge');
  const registryPath = path.join(root, REGISTRY_FILE);

  let db = null;
  let table = null;

  // Background ingestion worker state (must be before the return — const/let
  // after the return statement never initialize due to TDZ)
  let ingestRunning = false;
  let ingestRunStartedAt = 0;
  const INGEST_STUCK_MS = 10 * 60 * 1000; // 10 min max per run — stuck runs get reset
  const ingestListeners = new Set();

  /** Connect and open the chunks table when it exists (created on first write). */
  async function ready() {
    if (!db) {
      await fs.mkdir(lanceDir, { recursive: true });
      db = await lancedb.connect(lanceDir);
    }
    if (!table) {
      try {
        table = await db.openTable(TABLE_NAME);
      } catch {
        table = null;
      }
    }
    // On startup, reset any entries stranded in 'processing' (app was closed
    // or crashed mid-ingest) back to 'pending' so they auto-resume instead
    // of becoming zombies the worker never picks up.
    try {
      const registry = await readRegistry();
      let reset = 0;
      for (const [sid, entry] of Object.entries(registry)) {
        if (entry?.status === 'processing') {
          registry[sid] = { ...entry, status: 'pending', error: null };
          reset++;
        }
      }
      if (reset > 0) await writeRegistry(registry);
    } catch { /* non-fatal */ }
    return { db, table };
  }

  /** Escape a string literal for a LanceDB SQL filter. */
  function filterEq(column, value) {
    return `${column} = '${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }

  async function readRegistry() {
    try {
      return JSON.parse(await fs.readFile(registryPath, 'utf8'));
    } catch {
      return {};
    }
  }

  async function writeRegistry(registry) {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });
  }

  /** Merge a patch into the registry entry for a source. */
  async function upsertRegistry(source, patch) {
    const registry = await readRegistry();
    registry[source] = {
      ...(registry[source] || {}),
      ...patch,
      source,
      updatedAt: new Date().toISOString(),
    };
    await writeRegistry(registry);
  }

  /**
   * Embed chunks, replace any existing rows for the source, and persist.
   * Embedding happens BEFORE deletion so a failed embed never loses data.
   */
  async function writeChunks(source, title, chunks, onBatchProgress) {
    // Batch embedding: a 60MB PDF can produce thousands of chunks — running
    // them all through the model at once OOMs and crashes the app.
    // 32 at a time keeps memory flat.
    const EMBED_BATCH = 32;
    const vectors = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      const batch = chunks.slice(i, i + EMBED_BATCH);
      const vecs = await embedder.embed(batch.map((c) => c.text));
      vectors.push(...vecs);
      if (onBatchProgress) onBatchProgress(Math.min(i + EMBED_BATCH, chunks.length), chunks.length);
      // Yield to event loop so the app stays responsive during long ingestions
      await new Promise((r) => setImmediate(r));
    }
    await ready();
    if (table) {
      await table.delete(filterEq('source', source));
      // Schema migration: older tables lack the 'seq' field. If the schema
      // doesn't have it, drop and recreate — old data is from failed ingests.
      try {
        const schema = await table.schema();
        const hasSeq = schema?.fields?.some((f) => f.name === 'seq');
        if (!hasSeq) {
          await db.dropTable(TABLE_NAME);
          table = null;
        }
      } catch {
        // Schema check failed — proceed, createTable will handle it
      }
    }
    const rows = chunks.map((c, i) => ({
      id: `${source}#${i}`,
      source,
      title,
      section: c.section || '',
      text: c.text,
      page: c.page || 0,
      // Sequence number from the .drop bundle — guarantees document order
      seq: typeof c.seq === 'number' ? c.seq : i,
      // LanceDB can't infer array types — store as JSON string
      images: JSON.stringify(c.images || []),
      vector: vectors[i],
    }));
    if (rows.length > 0) {
      if (!table) {
        try {
          table = await db.createTable(TABLE_NAME, rows, { mode: 'create' });
        } catch (err) {
          // Table already exists (e.g., from a killed previous run) — open it
          if (err?.message?.includes('already exists')) {
            table = await db.openTable(TABLE_NAME);
            await table.add(rows);
          } else {
            throw err;
          }
        }
      } else {
        await table.add(rows);
      }
    }
    return rows.length;
  }

  /** Collect all *.md files under a directory, recursively, sorted. */
  async function collectMarkdown(dir) {
    const found = [];
    const walk = async (current) => {
      const entries = await fs.readdir(current, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          found.push(full);
        }
      }
    };
    await walk(dir);
    return found;
  }

  const exists = async (p) => {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  };

  return {
    ready,
    addFile: storeAddFile,
    addText: storeAddText,
    importUpload: storeImportUpload,
    queueUpload: storeQueueUpload,
    retryUpload: storeRetryUpload,
    processPendingUploads,
    getWorkerState: () => ({ ingestRunning, ingestRunStartedAt }),
    getBundle: storeGetBundle,
    onIngestProgress,
    search: storeSearch,
    listSources: storeListSources,
    removeSource: storeRemoveSource,
    syncSeedKnowledge: storeSyncSeedKnowledge,
    getImage: storeGetImage,
  };

  /**
   * Retrieve a saved screenshot by image ID (`<source>#img-<idx>`).
   * @returns {Promise<{ id:string, page:number, width:number, height:number, pngBase64:string }>}
   */
  async function storeGetImage(imageId) {
    const m = String(imageId).match(/^(.*)#img-(\d+)$/);
    if (!m) throw new Error(`invalid image id: ${imageId}`);
    const [, source, idx] = m;
    const imgDir = path.join(knowledgeDir, 'images', encodeURIComponent(source));
    const files = await fs.readdir(imgDir).catch(() => []);
    // Find the file matching this index. Files are named img<idx>-p<page>.png;
    // the idx-first prefix makes collisions impossible (img11-p1.png does
    // NOT start with "img1-p").
    const match = files.find((f) => f.startsWith(`img${idx}-p`) && f.endsWith('.png'));
    if (!match) throw new Error(`image not found: ${imageId}`);
    const buf = await fs.readFile(path.join(imgDir, match));
    const pm = match.match(/^img\d+-p(\d+)\.png$/);
    return {
      id: imageId,
      page: pm ? Number(pm[1]) : 0,
      pngBase64: buf.toString('base64'),
      size: buf.length,
    };
  }

  /**
   * Ingest a Markdown file. Re-ingesting the same source replaces its
   * chunks (idempotent): old rows are deleted before new ones are added.
   * @param {string} filePath Path to a UTF-8 Markdown file.
   * @param {{ title?: string, sourceId?: string }} [opts]
   * @returns {Promise<{ source: string, title: string, chunks: number }>}
   */
  async function storeAddFile(filePath, { title, sourceId } = {}) {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new Error('filePath must be a non-empty string');
    }
    const abs = path.resolve(filePath);
    let text;
    try {
      text = await fs.readFile(abs, 'utf8');
    } catch (err) {
      throw new Error(`cannot read knowledge file "${abs}": ${err.message}`);
    }
    const resolvedTitle = title || path.basename(abs);
    const source = sourceId || abs;
    const chunks = chunkMarkdown(text, { source, title: resolvedTitle });
    const count = await writeChunks(source, resolvedTitle, chunks);
    await upsertRegistry(source, { title: resolvedTitle, chunks: count });
    return { source, title: resolvedTitle, chunks: count };
  }

  /**
   * Ingest raw text (same replacement semantics as addFile).
   * @param {{ title: string, text: string, source?: string }} opts
   * @returns {Promise<{ source: string, title: string, chunks: number }>}
   */
  async function storeAddText({ title, text, source } = {}) {
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new Error('title must be a non-empty string');
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('text must be a non-empty string');
    }
    const resolvedSource = source || `text:${title.trim()}`;
    const chunks = chunkMarkdown(text, { source: resolvedSource, title: title.trim() });
    const count = await writeChunks(resolvedSource, title.trim(), chunks);
    await upsertRegistry(resolvedSource, { title: title.trim(), chunks: count });
    return { source: resolvedSource, title: title.trim(), chunks: count };
  }

  /**
   * Copy a file into the private knowledge dir (0600) and ingest the copy.
   * The original is left untouched.
   * @param {string} srcPath Path to the file to upload.
   * @param {{ title?: string }} [opts]
   * @returns {Promise<{ source: string, title: string, chunks: number, storedPath: string }>}
   */
  /**
   * Queue a file for background ingestion. Returns IMMEDIATELY — the file is
   * copied to the knowledge dir and registered as 'pending'. A background
   * worker (see processPendingUploads) picks it up, extracts content, writes
   * a .drop bundle, embeds, and marks it 'ready'.
   *
   * This keeps the UI responsive: uploading a 60MB PDF returns in milliseconds;
   * the heavy work happens behind the scenes with progress events.
   */
  async function storeQueueUpload(srcPath, { title, sourceId, fileMtimeMs, fileSize, skipCopy } = {}) {
    if (typeof srcPath !== 'string' || srcPath.trim().length === 0) {
      throw new Error('srcPath must be a non-empty string');
    }
    const abs = path.resolve(srcPath);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      throw new Error(`upload source is not a readable file: "${abs}"`);
    }
    await fs.mkdir(knowledgeDir, { recursive: true, mode: 0o700 });
    const base = path.basename(abs);
    const parsed = path.parse(base);
    // Replace, don't duplicate: if this exact filename was uploaded before,
    // remove the old entry (vectors, bundle, file) first so search results
    // don't mix chunks from both versions.
    const registry = await readRegistry();
    for (const [sid, entry] of Object.entries(registry)) {
      const oldBase = entry?.storedPath ? path.basename(entry.storedPath) : null;
      // Match exact name or previously-suffixed versions (file-1.pdf etc.)
      const oldParsed = oldBase ? path.parse(oldBase) : null;
      const oldNameNoSuffix = oldParsed ? oldParsed.name.replace(/-\d+$/, '') : null;
      if (oldBase === base || oldNameNoSuffix === parsed.name) {
        await storeRemoveSource(sid).catch(() => {});
      }
    }
    let dest;
    if (skipCopy) {
      // Watch-folder files: reference in place, don't copy. The file is already
      // in a Drop AI-managed directory, and copying a large file can hit
      // EBUSY (Windows lock from antivirus/indexer) causing silent failures.
      dest = abs;
    } else {
      dest = path.join(knowledgeDir, base);
      for (let i = 1; await exists(dest); i++) {
        dest = path.join(knowledgeDir, `${parsed.name}-${i}${parsed.ext}`);
      }
      // Retry copy with backoff — large files may be temporarily locked
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fs.copyFile(abs, dest);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (err?.code === 'EBUSY' && attempt < 2) {
            await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
      await fs.chmod(dest, 0o600);
    }
    const resolvedTitle = title || parsed.name;
    const source = sourceId || `upload:${path.basename(dest)}`;
    // Register as pending — the background worker will process it
    await upsertRegistry(source, {
      title: resolvedTitle,
      chunks: 0,
      storedPath: dest,
      status: 'pending',
      queuedAt: new Date().toISOString(),
      // Record the source file's mtime+size so the watch folder can tell
      // "unchanged since last ingest" apart from "registry was just written".
      fileMtimeMs: fileMtimeMs ?? stat.mtimeMs,
      fileSize: fileSize ?? stat.size,
    });
    // Kick the background worker (no-op if already running)
    void processPendingUploads().catch(() => {});
    return { source, title: resolvedTitle, status: 'pending', storedPath: dest };
  }

  // Background ingestion worker state — declared at top of function (see above)

  /** Subscribe to ingestion progress events. Returns unsubscribe fn. */
  function onIngestProgress(cb) {
    ingestListeners.add(cb);
    return () => ingestListeners.delete(cb);
  }

  function emitIngestProgress(evt) {
    for (const cb of ingestListeners) {
      try { cb(evt); } catch { /* listener must not break ingestion */ }
    }
  }

  /**
   * Process all pending uploads in the background, one at a time.
   * Emits progress events: { source, phase, done, total, status }
   */
  async function processPendingUploads() {
    // Self-healing: if a previous run got stuck (hung promise, killed process),
    // reset the flag after the timeout so pending entries aren't stranded.
    if (ingestRunning) {
      if (Date.now() - ingestRunStartedAt > INGEST_STUCK_MS) {
        ingestRunning = false;
      } else {
        return { processed: 0, skipped: 'already running' };
      }
    }
    ingestRunning = true;
    ingestRunStartedAt = Date.now();
    let processed = 0;
    try {
      const registry = await readRegistry();
      const pending = Object.values(registry).filter((e) => e.status === 'pending');
      for (const entry of pending) {
        const source = entry.source;
        try {
          emitIngestProgress({ source, phase: 'starting', done: 0, total: 100, status: 'processing' });
          await upsertRegistry(source, { status: 'processing' });
          await processSingleUpload(source, entry, (done, total, phase) => {
            emitIngestProgress({ source, phase, done, total, status: 'processing' });
          });
          emitIngestProgress({ source, phase: 'done', done: 100, total: 100, status: 'ready' });
          processed++;
        } catch (err) {
          await upsertRegistry(source, { status: 'failed', error: err?.message ?? String(err) });
          emitIngestProgress({ source, phase: 'failed', done: 0, total: 100, status: 'failed', error: err?.message ?? String(err) });
        }
      }
    } finally {
      ingestRunning = false;
    }
    return { processed };
  }

  /**
   * Retry a stuck or failed upload: reset to pending and kick the worker.
   */
  async function storeRetryUpload(source) {
    await upsertRegistry(source, { status: 'pending', error: null });
    void processPendingUploads().catch(() => {});
    return { source, status: 'pending' };
  }

  /**
   * Process a single pending upload: extract → .drop bundle → embed → ready.
   * Large PDFs are split into page packets in the backend (transparent to UI).
   */
  async function processSingleUpload(source, entry, onProgress) {
    const dest = entry.storedPath;
    const resolvedTitle = entry.title;
    const parsed = path.parse(dest);
    const isPdf = parsed.ext.toLowerCase() === '.pdf';
    const bundleDir = path.join(knowledgeDir, 'bundles');
    await fs.mkdir(bundleDir, { recursive: true, mode: 0o700 });
    const bundlePath = path.join(bundleDir, `${encodeURIComponent(source)}.drop`);

    let packets = []; // { seq, page, section, text, images: [{seq, id, file, page}] }

    if (isPdf) {
      const { extractPdfContent } = await import('./pdf.js');
      const { encodePng } = await import('./png.js');
      const { chunkMarkdown } = await import('./chunk.js');
      const imgDir = path.join(knowledgeDir, 'images', encodeURIComponent(source));
      await fs.mkdir(imgDir, { recursive: true, mode: 0o700 });

      // PACKET-FIRST ARCHITECTURE: split into 50-page packets BEFORE extraction.
      // Each packet is extracted → chunked → embedded as an independent unit.
      // The LLM sees one unified source; packets are backend-only. This bounds
      // memory, gives natural progress, and isolates failures.
      const PAGES_PER_PACKET = 50;
      let imgIdx = 0;
      let seq = 0;
      const pdfImages = [];

      const onImage = async (img) => {
        try {
          const pxCount = img.width * img.height;
          const channels = img.data.length === pxCount * 4 ? 4 : 3;
          const png = encodePng(img.data, img.width, img.height, channels);
          const fname = `img${imgIdx}-p${img.pageNum}.png`;
          await fs.writeFile(path.join(imgDir, fname), png, { mode: 0o600 });
          pdfImages.push({ seq: imgIdx, id: `${source}#img-${imgIdx}`, page: img.pageNum, file: fname, width: img.width, height: img.height });
          imgIdx++;
        } catch { /* skip unencodable images */ }
      };

      // Peek page count (fast — just parses document structure).
      // Note: pdf.js requires a transferable Uint8Array. Node Buffers use pooled
      // ArrayBuffers which can't be transferred — slice out a clean copy.
      const _buf = await fs.readFile(dest);
      // pdfBytes is the pristine master copy — NEVER pass it directly to pdf.js.
      // pdf.js transfers/detaches the ArrayBuffer on use. The peek and each
      // packet get their own .slice() copy.
      const pdfBytes = new Uint8Array(_buf.buffer.slice(_buf.byteOffset, _buf.byteOffset + _buf.byteLength));
      let numPages = 0;
      try {
        const pdfjsPeek = await import('pdfjs-dist/legacy/build/pdf.mjs');
        const peekDoc = await pdfjsPeek.getDocument({ data: pdfBytes.slice(), useSystemFonts: true }).promise;
        numPages = peekDoc.numPages;
        await peekDoc.destroy().catch(() => {});
      } catch { /* fall through — extraction will determine */ }
      // If peek failed, extract without a preset range (single packet, clamped by pdf.js)
      const singlePacket = !numPages;

      try {
        const { appendLog } = await import('./log.js').catch(() => ({}));
        if (appendLog) appendLog('knowledge', `pdf ${source}: pdf.js reports ${numPages} pages, processing in ${Math.ceil(numPages / PAGES_PER_PACKET)} packets`);
      } catch { /* non-fatal */ }

      const useImages = !numPages || numPages <= 200;
      const numPackets = numPages ? Math.ceil(numPages / PAGES_PER_PACKET) : 1;
      let totalChunks = 0;
      let totalPackets = 0;

      // Process each packet: extract range → chunk → embed → next
      // (single packet when page count unknown — extraction clamps the range)
      for (let pkt = 0; pkt < numPackets; pkt++) {
        const fromPage = singlePacket ? 1 : pkt * PAGES_PER_PACKET + 1;
        const toPage = singlePacket ? undefined : Math.min((pkt + 1) * PAGES_PER_PACKET, numPages);
        const pktLabel = singlePacket ? 'packet 1/1' : `packet ${pkt + 1}/${numPackets} (pages ${fromPage}-${toPage})`;
        onProgress(Math.round((pkt / numPackets) * 90), 100, `extracting ${pktLabel}`);

        // Fresh copy per packet: pdf.js transfers/detaches the ArrayBuffer on
        // first use. Reusing the same buffer fails with "Unable to deserialize
        // cloned data" on packets 2+.
        const { pages } = await extractPdfContent(pdfBytes.slice(), {
          fromPage,
          toPage,
          onImage: useImages ? onImage : undefined,
          onProgress: (done, total) => {
            const base = (pkt / numPackets) * 90;
            onProgress(Math.round(base + (done / total) * (90 / numPackets) * 0.5), 100, `extracting ${pktLabel}`);
          },
        });

        const pktPackets = [];
        for (const pg of pages) {
          if (!pg.text?.trim()) continue;
          const chunks = chunkMarkdown(pg.text, { source, title: resolvedTitle });
          for (const c of chunks) {
            const packetImages = pdfImages
              .filter((im) => im.page === pg.pageNum)
              .map((im) => ({ seq: im.seq, id: im.id, file: im.file, page: im.page }));
            pktPackets.push({
              seq: seq++,
              page: pg.pageNum,
              packetGroup: pkt,
              section: c.section || '',
              text: c.text,
              images: packetImages,
            });
          }
        }
        packets.push(...pktPackets);
        totalPackets += pktPackets.length;

        if (pktPackets.length > 0) {
          onProgress(Math.round((pkt / numPackets) * 90 + 2), 100, `embedding ${pktLabel}`);
          const count = await writeChunks(source, resolvedTitle, pktPackets.map((p) => ({
            text: p.text,
            section: p.section,
            page: p.page,
            images: p.images.map((im) => im.id),
            seq: p.seq,
          })), (done, total) => {
            const base = (pkt / numPackets) * 90;
            const span = 90 / numPackets;
            onProgress(Math.round(base + span * 0.5 + (done / total) * span * 0.5), 100, `embedding ${pktLabel}`);
          });
          totalChunks += count;
        }

        await upsertRegistry(source, {
          title: resolvedTitle,
          chunks: totalChunks,
          storedPath: dest,
          status: 'processing',
          packets: totalPackets,
        });
        await new Promise((r) => setImmediate(r));
      }

      if (totalPackets === 0) {
        throw new Error('no readable text found in this PDF (it may be scanned images)');
      }

      onProgress(95, 100, 'finalizing');
      const bundle = {
        format: 'drop-knowledge',
        formatVersion: 1,
        source,
        title: resolvedTitle,
        createdAt: new Date().toISOString(),
        packetGroups: numPackets,
        packets,
      };
      await fs.writeFile(bundlePath, JSON.stringify(bundle), { mode: 0o600 });

      onProgress(100, 100, 'done');
      await upsertRegistry(source, {
        title: resolvedTitle,
        chunks: totalChunks,
        storedPath: dest,
        bundlePath,
        images: pdfImages.length,
        packets: totalPackets,
        status: 'ready',
        readyAt: new Date().toISOString(),
      });
      return { source, title: resolvedTitle, chunks: totalChunks, images: pdfImages.length, packets: totalPackets };
    } else {
      // Text/markdown files
      const { chunkMarkdown } = await import('./chunk.js');
      onProgress(30, 100, 'chunking');
      const text = await fs.readFile(dest, 'utf8');
      const chunks = chunkMarkdown(text, { source, title: resolvedTitle });
      packets = chunks.map((c, i) => ({
        seq: i,
        page: 0,
        packetGroup: 0,
        section: c.section || '',
        text: c.text,
        images: [],
      }));
      const bundle = {
        format: 'drop-knowledge',
        formatVersion: 1,
        source,
        title: resolvedTitle,
        createdAt: new Date().toISOString(),
        packetGroups: 1,
        packets,
      };
      await fs.writeFile(bundlePath, JSON.stringify(bundle), { mode: 0o600 });

      onProgress(50, 100, 'embedding');
      const count = await writeChunks(source, resolvedTitle, packets.map((p) => ({
        text: p.text,
        section: p.section,
        page: p.page,
        images: [],
        seq: p.seq,
      })), (done, total) => onProgress(50 + Math.round((done / total) * 45), 100, 'embedding'));

      await upsertRegistry(source, {
        title: resolvedTitle,
        chunks: count,
        storedPath: dest,
        bundlePath,
        packets: packets.length,
        status: 'ready',
        readyAt: new Date().toISOString(),
      });
      return { source, title: resolvedTitle, chunks: count, packets: packets.length };
    }
  }

  /**
   * Get the .drop bundle for a source (the sequence-guaranteed packet store).
   */
  async function storeGetBundle(source) {
    const registry = await readRegistry();
    const entry = registry[source];
    if (!entry) throw new Error(`unknown source: ${source}`);
    const bundlePath = entry.bundlePath || path.join(knowledgeDir, 'bundles', `${encodeURIComponent(source)}.drop`);
    try {
      const data = await fs.readFile(bundlePath, 'utf8');
      return JSON.parse(data);
    } catch {
      throw new Error(`no bundle found for source: ${source} (it may still be processing)`);
    }
  }

  /**
   * Legacy synchronous import (used by tests and MCP). Kept for compatibility.
   * For UI uploads, prefer queueUpload + background processing.
   */
  async function storeImportUpload(srcPath, { title, sourceId } = {}) {
    const queued = await storeQueueUpload(srcPath, { title, sourceId });
    // Process synchronously for API compatibility
    const registry = await readRegistry();
    const entry = registry[queued.source];
    await processSingleUpload(queued.source, entry, () => {});
    const updated = await readRegistry();
    const final = updated[queued.source];
    if (final.status === 'failed') throw new Error(final.error || 'ingestion failed');
    return { source: queued.source, title: final.title, chunks: final.chunks, storedPath: final.storedPath, images: final.images };
  }

  /**
   * Vector search over ingested chunks.
   * @param {string} query Natural-language query.
   * @param {{ topK?: number }} [opts]
   * @returns {Promise<{ source: string, title: string, section: string, text: string, score: number }[]>}
   *   score = 1 / (1 + distance); text truncated to ~1200 chars.
   */
  async function storeSearch(query, { topK = 5 } = {}) {
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new Error('query must be a non-empty string');
    }
    await ready();
    if (!table) return [];
    const [queryVector] = await embedder.embed([query]);
    const rows = await table.search(queryVector).limit(topK).toArray();
    return rows.map((row) => {
      const full = String(row.text ?? '');
      const out = {
        source: row.source,
        title: row.title,
        section: row.section || '',
        text: full.length > SEARCH_TRUNCATE_AT ? `${full.slice(0, SEARCH_TRUNCATE_AT)}…` : full,
        score: 1 / (1 + Number(row._distance ?? 0)),
      };
      if (row.page) out.page = row.page;
      if (typeof row.seq === 'number') out.seq = row.seq;
      try {
        const imgs = typeof row.images === 'string' ? JSON.parse(row.images) : row.images;
        if (Array.isArray(imgs) && imgs.length > 0) out.images = imgs;
      } catch { /* ignore malformed */ }
      return out;
    });
  }

  /**
   * List ingested sources, most recently updated first.
   * @returns {Promise<{ source: string, title: string, chunks: number, updatedAt: string }[]>}
   */
  async function storeListSources() {
    const registry = await readRegistry();
    return Object.values(registry)
      .map((entry) => ({
        source: entry.source,
        title: entry.title,
        chunks: entry.chunks,
        updatedAt: entry.updatedAt,
        status: entry.status || 'ready',
        packets: entry.packets || 0,
        images: entry.images || 0,
        error: entry.error || null,
        fileMtimeMs: entry.fileMtimeMs ?? null,
        fileSize: entry.fileSize ?? null,
      }))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  /**
   * Delete a source's rows and its uploaded file (when the file lives in
   * the private knowledge dir). Other sources are untouched.
   * @param {string} sourceId Source id as returned by the add methods and listSources.
   * @returns {Promise<boolean>} True when the source was known and removed.
   */
  async function storeRemoveSource(sourceId) {
    if (typeof sourceId !== 'string' || sourceId.length === 0) {
      throw new Error('sourceId must be a non-empty string');
    }
    await ready();
    const registry = await readRegistry();
    const entry = registry[sourceId];
    if (table) {
      await table.delete(filterEq('source', sourceId));
    }
    if (!entry) return false;
    delete registry[sourceId];
    await writeRegistry(registry);
    const storedPath = entry.storedPath;
    const prefix = knowledgeDir + path.sep;
    if (typeof storedPath === 'string' && storedPath.startsWith(prefix)) {
      await fs.unlink(storedPath).catch(() => {});
    }
    // Clean up extracted screenshots for this source
    const imgDir = path.join(knowledgeDir, 'images', encodeURIComponent(sourceId));
    await fs.rm(imgDir, { recursive: true, force: true }).catch(() => {});
    // Clean up the .drop bundle for this source (was orphaned before)
    const bundlePath = path.join(knowledgeDir, 'bundles', `${encodeURIComponent(sourceId)}.drop`);
    await fs.unlink(bundlePath).catch(() => {});
    return true;
  }

  /**
   * Recursively ingest every *.md under seedRoot with source ids
   * `seed:<relative/path>`.
   * @param {string} seedRoot Directory containing seed Markdown files.
   * @returns {Promise<{ files: number, chunks: number }>}
   */
  async function storeSyncSeedKnowledge(seedRoot) {
    if (typeof seedRoot !== 'string' || seedRoot.trim().length === 0) {
      throw new Error('seedRoot must be a non-empty string');
    }
    const abs = path.resolve(seedRoot);
    const files = await collectMarkdown(abs);
    let chunks = 0;
    for (const file of files) {
      const rel = path.relative(abs, file).split(path.sep).join('/');
      const res = await storeAddFile(file, { sourceId: `seed:${rel}`, title: rel });
      chunks += res.chunks;
    }
    return { files: files.length, chunks };
  }
}
