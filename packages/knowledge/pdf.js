// Drop AI — PDF text extraction for the knowledge RAG store.
// Copyright by Dork Industry.
//
// Pure-JS extraction via pdfjs-dist (no native deps, safe for the packaged
// app). Returns plain text with page breaks preserved as blank lines so the
// markdown chunker can split on them naturally.
//
// NOTE: pdfjs is loaded via dynamic import(), not require() — the .mjs entry
// is an ES module and the Node version bundled with the app cannot
// require() ES modules.

/**
 * Extract readable text from a PDF buffer.
 * @param {Buffer|Uint8Array} data PDF file bytes.
 * @returns {Promise<string>} Plain text, pages separated by blank lines.
 */
export async function extractPdfText(data) {
  const { pages } = await extractPdfContent(data);
  return pages.map((p) => p.text).filter(Boolean).join('\n\n');
}

/**
 * Extract text AND images from a PDF buffer.
 * @param {Buffer|Uint8Array} data PDF file bytes.
 * @param {{ onImage?: (img: {pageNum:number,width:number,height:number,data:Uint8Array}) => Promise<void> }} [opts]
 *   onImage is called per image as it's extracted — use it to save to disk
 *   immediately instead of accumulating all images in memory (critical for
 *   large PDFs; a 60MB guide can hold hundreds of MB of pixel data).
 * @returns {Promise<{pages: Array<{pageNum:number,text:string}>, images: Array}>}
 *   images is empty when onImage is provided (images were streamed).
 */
export async function extractPdfContent(data, { onImage, onProgress, fromPage, toPage } = {}) {
  const bytes = Buffer.isBuffer(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : data instanceof Uint8Array ? data : new Uint8Array(data);
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true }).promise;
  const pages = [];
  const images = [];
  // Cap absurdly large images (e.g. full-page 4K scans) — skip, don't OOM.
  const MAX_IMAGE_PIXELS = 12_000_000; // ~12MP
  try {
    // Per-page timeout: a single malformed page must not hang the entire
    // ingestion and block the Electron main process event loop.
    const PAGE_TIMEOUT_MS = 30000;
    const withPageTimeout = (promise, pageNum, op) =>
      Promise.race([
        promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`page ${pageNum} ${op} timed out after 30s — skipping`)), PAGE_TIMEOUT_MS)
        ),
      ]);

  // Page range support for packet-first ingestion: extract only fromPage..toPage.
  // This keeps memory bounded and lets large PDFs be processed packet by packet.
  const startPage = Math.max(1, fromPage || 1);
  const endPage = toPage || doc.numPages;

  for (let pageNum = startPage; pageNum <= Math.min(endPage, doc.numPages); pageNum++) {
    let page;
    try {
      page = await withPageTimeout(doc.getPage(pageNum), pageNum, 'load');
    } catch (err) {
      // Skip unparseable pages instead of hanging
      pages.push({ pageNum, text: '', skipped: true, skipReason: err.message });
      if (onProgress && pageNum % 5 === 0) onProgress(pageNum - startPage + 1, endPage - startPage + 1);
      continue;
    }
    // --- text ---
    let content;
    try {
      content = await withPageTimeout(page.getTextContent(), pageNum, 'text extraction');
    } catch (err) {
      pages.push({ pageNum, text: '', skipped: true, skipReason: err.message });
      if (onProgress && pageNum % 5 === 0) onProgress(pageNum - startPage + 1, endPage - startPage + 1);
      continue;
    }
      const lines = [];
      let currentLine = [];
      let lastY = null;
      for (const item of content.items) {
        const y = item.transform ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && currentLine.length > 0) {
          lines.push(currentLine.join(' '));
          currentLine = [];
        }
        if (item.str && item.str.trim()) currentLine.push(item.str.trim());
        if (y !== null) lastY = y;
      }
      if (currentLine.length > 0) lines.push(currentLine.join(' '));
      const text = lines.join('\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      pages.push({ pageNum, text });
      // Report per-page progress so large PDFs don't look stuck
      if (onProgress && pageNum % 5 === 0) {
        onProgress(pageNum - startPage + 1, endPage - startPage + 1);
      }
      // Yield to the event loop every page — lets the 30s watchdog tick,
      // progress IPC, and logging flush even during a long extraction.
      // Without this, a CPU-heavy pdf.js page can starve the Electron main loop.
      await new Promise((r) => setImmediate(r));
      // --- images ---
      try {
        const ops = await page.getOperatorList();
        for (let i = 0; i < ops.fnArray.length; i++) {
          if (ops.fnArray[i] !== pdfjs.OPS.paintImageXObject) continue;
          const name = ops.argsArray[i]?.[0];
          if (!name) continue;
          let img = null;
          try { img = page.objs.get(name); } catch { continue; }
          if (!img || !img.width || !img.height || !img.data) continue;
          // Skip tiny decorative images (icons, bullets, logos < 120px)
          if (img.width < 120 || img.height < 120) continue;
          // Skip gigantic images that would blow memory
          if (img.width * img.height > MAX_IMAGE_PIXELS) continue;
          const record = {
            pageNum,
            width: img.width,
            height: img.height,
            kind: img.kind || 'unknown',
            data: img.data instanceof Uint8Array ? img.data : new Uint8Array(img.data),
          };
          if (onImage) {
            await onImage(record);
            // Free pixel data immediately — do not accumulate
            record.data = null;
          } else {
            images.push(record);
          }
        }
      } catch { /* image extraction is best-effort per page */ }
      if (typeof page.cleanup === 'function') page.cleanup();
    }
  } finally {
    if (typeof doc.destroy === 'function') await doc.destroy();
    else if (typeof doc.cleanup === 'function') doc.cleanup();
  }
  return { pages, images };
}
