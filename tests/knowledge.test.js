// Drop AI — knowledge RAG tests: chunker, test embedder, LanceDB store.
// Uses the deterministic test embedder only — no network, no model download.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createKnowledgeStore,
  createTestEmbedder,
  createTransformersEmbedder,
  chunkMarkdown,
} from '../packages/knowledge/index.js';
import {
  getDropAiDataDir,
  getKnowledgeDir,
  getAssetsDir,
} from '../packages/common/index.js';

let tmpDir;
let store;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dropai-knowledge-test-'));
  process.env.DORK_DROP_AI_DATA_DIR = tmpDir;
  store = createKnowledgeStore({ embedder: createTestEmbedder() });
});

afterEach(async () => {
  delete process.env.DORK_DROP_AI_DATA_DIR;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

/** Build a minimal single-page PDF containing the given text (for PDF ingest tests). */
function makeMinimalPdf(text) {
  const content = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

/**
 * Build a multi-page PDF where specific pages carry an embedded RGB image.
 * Used to regression-test screenshot extraction on pages whose numbers share
 * a suffix (e.g. pages 1 and 11 — the old p<page>-<idx>.png naming collided).
 * @param {number} numPages
 * @param {number[]} imagePages 1-based page numbers that get an image
 */
function makeMultiPagePdfWithImages(numPages, imagePages) {
  const W = 130, H = 130; // above the 120px screenshot threshold
  const imgBytes = Buffer.alloc(W * H * 3, 0x88);
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kidRefs = [];
  let n = 3;
  const pageDefs = [];
  for (let p = 1; p <= numPages; p++) {
    const hasImg = imagePages.includes(p);
    const contentNum = n++;
    const imgNum = hasImg ? n++ : null;
    const pageNum = n++;
    kidRefs.push(`${pageNum} 0 R`);
    pageDefs.push({ p, hasImg, contentNum, imgNum, pageNum });
  }
  objs[2] = `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${numPages} >>`;
  for (const d of pageDefs) {
    const draw = `BT /F1 12 Tf 72 720 Td (Page ${d.p} text) Tj ET` +
      (d.hasImg ? `\nq ${W} 0 0 ${H} 72 600 cm /Im${d.p} Do Q` : '');
    objs[d.contentNum] = `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`;
    if (d.hasImg) {
      objs[d.imgNum] = `<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imgBytes.length} >>\nstream\n` +
        imgBytes.toString('latin1') + '\nendstream';
    }
    const resX = d.hasImg ? ` /XObject << /Im${d.p} ${d.imgNum} 0 R >>` : '';
    objs[d.pageNum] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Contents ${d.contentNum} 0 R /Resources << /Font << /F1 ${n} 0 R >>${resX} >> >>`;
  }
  const fontNum = n++;
  objs[fontNum] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = pdf.length;
    pdf += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

describe('common data dirs', () => {
  it('honors DORK_DROP_AI_DATA_DIR', () => {
    expect(getDropAiDataDir()).toBe(tmpDir);
  });
  it('derives knowledge/assets dirs from the data dir', () => {
    expect(getKnowledgeDir()).toBe(path.join(tmpDir, 'knowledge'));
    expect(getAssetsDir()).toBe(path.join(tmpDir, 'assets'));
  });
});

describe('createTestEmbedder', () => {
  it('is deterministic across calls and instances', async () => {
    const a = createTestEmbedder();
    const b = createTestEmbedder();
    const [v1] = await a.embed(['hello premiere']);
    const [v2] = await b.embed(['hello premiere']);
    expect(v1).toEqual(v2);
    expect(v1).toHaveLength(64);
    const norm = Math.sqrt(v1.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);
  });
  it('produces different vectors for different text and honors dim', async () => {
    const e = createTestEmbedder(32);
    const [v1, v2] = await e.embed(['apple orange', 'quantum zebra xylophone']);
    expect(v1).toHaveLength(32);
    expect(v1).not.toEqual(v2);
  });
  it('throws on invalid dim', () => {
    expect(() => createTestEmbedder(0)).toThrow(/positive integer/);
  });
});

describe('chunkMarkdown', () => {
  it('tracks header paths as section names', () => {
    const chunks = chunkMarkdown('# Sequence\n\nintro\n\n## Tracks\n\nbody\n\n### Video\n\ndeep\n');
    const sections = chunks.map((c) => c.section);
    expect(sections).toContain('Sequence');
    expect(sections).toContain('Sequence > Tracks');
    expect(sections).toContain('Sequence > Tracks > Video');
  });
  it('splits long bodies into ~2000-char windows with overlap, never mid-word', () => {
    const body = Array(400).fill('supercalifragilistic').join(' ') + ' ';
    const chunks = chunkMarkdown(body);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(2000);
    }
    // The long marker word always survives whole.
    expect(chunks.some((c) => c.text.includes('supercalifragilistic'))).toBe(true);
    // Overlap: the tail of chunk 0 reappears in chunk 1.
    expect(chunks[1].text).toContain(chunks[0].text.slice(-100));
  });
  it('handles header-only docs and empty input', () => {
    expect(chunkMarkdown('')).toEqual([]);
    // A title-only doc still indexes its title rather than vanishing.
    const [only] = chunkMarkdown('# Title\n');
    expect(only.text).toContain('Title');
  });
});

describe('knowledge store round-trip', () => {
  it('addText -> search finds content with source/title/section', async () => {
    const res = await store.addText({
      title: 'Lumetri Notes',
      text: '# Lumetri\n\n## Exposure\n\nRaise exposure for backlit interview subjects.',
      source: 'notes:lumetri',
    });
    expect(res.source).toBe('notes:lumetri');
    expect(res.chunks).toBeGreaterThan(0);

    const hits = await store.search('how to fix exposure on backlit interviews');
    expect(hits.length).toBeGreaterThan(0);
    const top = hits[0];
    expect(top.source).toBe('notes:lumetri');
    expect(top.title).toBe('Lumetri Notes');
    expect(top.section).toBe('Lumetri > Exposure');
    expect(top.text).toContain('backlit');
    expect(top.score).toBeGreaterThan(0);
    expect(top.score).toBeLessThanOrEqual(1);
  });

  it('re-ingesting a changed file REPLACES chunks', async () => {
    const file = path.join(tmpDir, 'doc.md');
    await fs.writeFile(file, `# Doc\n\n${'quizzical wombat footage '.repeat(120)}\n`);
    const first = await store.addFile(file, { sourceId: 'doc' });
    expect(first.chunks).toBeGreaterThan(1);

    await fs.writeFile(file, '# Doc\n\nShort note about zebra transitions.\n');
    const second = await store.addFile(file, { sourceId: 'doc' });
    expect(second.chunks).toBe(1);

    const sources = await store.listSources();
    const entry = sources.find((s) => s.source === 'doc');
    expect(entry.chunks).toBe(1);

    const newHits = await store.search('zebra transitions');
    expect(newHits.some((h) => h.text.includes('zebra'))).toBe(true);

    const staleHits = await store.search('quizzical wombat footage');
    expect(staleHits.some((h) => h.text.includes('quizzical'))).toBe(false);
  });

  it('search on an empty store returns []', async () => {
    await store.ready();
    expect(await store.search('anything')).toEqual([]);
  });
});

describe('importUpload', () => {
  it('copies into the private knowledge dir and ingests the copy', async () => {
    const original = path.join(tmpDir, 'rulebook.md');
    await fs.writeFile(original, '# My Rules\n\nAlways label timelines clearly.\n');
    const res = await store.importUpload(original, { title: 'My Rules' });

    expect(res.storedPath.startsWith(getKnowledgeDir() + path.sep)).toBe(true);
    expect(res.storedPath).not.toBe(original);
    expect(await fs.readFile(original, 'utf8')).toContain('My Rules');

    const hits = await store.search('label timelines');
    expect(hits.some((h) => h.source === res.source)).toBe(true);

    const removed = await store.removeSource(res.source);
    expect(removed).toBe(true);
    expect(await fs.stat(res.storedPath).then(() => true).catch(() => false)).toBe(false);
    expect(await store.removeSource(res.source)).toBe(false);
  });

  (process.platform === 'win32' ? it.skip : it)(
    'writes the stored file with mode 0600',
    async () => {
      const original = path.join(tmpDir, 'secret.md');
      await fs.writeFile(original, '# Secret\n\nPrivate notes.\n');
      const res = await store.importUpload(original);
      const stat = await fs.stat(res.storedPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }
  );

  it('throws for a missing upload source', async () => {
    await expect(store.importUpload(path.join(tmpDir, 'nope.md'))).rejects.toThrow(/not a readable file/);
  });

  it('extracts text from a PDF upload and makes it searchable', async () => {
    const pdfPath = path.join(tmpDir, 'guide.pdf');
    await fs.writeFile(pdfPath, makeMinimalPdf('Edit the audio with the Razor tool'));
    const res = await store.importUpload(pdfPath, { title: 'Tool Guide' });
    expect(res.source).toMatch(/\.pdf$/);
    expect(res.chunks).toBeGreaterThan(0);
    const hits = await store.search('how to edit audio');
    expect(hits.some((h) => h.source === res.source && h.text.includes('Razor tool'))).toBe(true);
  });

  it('rejects a PDF with no readable text', async () => {
    const pdfPath = path.join(tmpDir, 'empty.pdf');
    await fs.writeFile(pdfPath, makeMinimalPdf(''));
    await expect(store.importUpload(pdfPath)).rejects.toThrow(/no readable text/);
  });

  it('returns the correct screenshot for pages with colliding suffixes (1 and 11)', async () => {
    // Regression: image files were named p<page>-<idx>.png and looked up via
    // endsWith(`-${idx}.png`), so p1-0.png and p11-0.png collided for idx=0
    // and readdir order decided which image the LLM saw.
    const pdfPath = path.join(tmpDir, 'screenshots.pdf');
    await fs.writeFile(pdfPath, makeMultiPagePdfWithImages(11, [1, 11]));
    const res = await store.importUpload(pdfPath, { title: 'Screenshot Guide' });
    expect(res.images).toBe(2);
    const img0 = await store.getImage(`${res.source}#img-0`);
    const img1 = await store.getImage(`${res.source}#img-1`);
    expect(img0.page).toBe(1);
    expect(img1.page).toBe(11);
    expect(img0.pngBase64.length).toBeGreaterThan(100);
    expect(img1.pngBase64.length).toBeGreaterThan(100);
    // Search results should carry the image IDs
    const hits = await store.search('Page 11 text');
    const withImages = hits.filter((h) => h.images && h.images.length > 0);
    expect(withImages.length).toBeGreaterThan(0);
  });
});

describe('validation', () => {
  it('addText rejects empty text', async () => {
    await expect(store.addText({ title: 'T', text: '   ' })).rejects.toThrow(/non-empty string/);
    await expect(store.addText({ title: '', text: 'x' })).rejects.toThrow(/non-empty string/);
  });
  it('addFile rejects missing paths', async () => {
    await expect(store.addFile(path.join(tmpDir, 'missing.md'))).rejects.toThrow(/cannot read knowledge file/);
    await expect(store.addFile('')).rejects.toThrow(/non-empty string/);
  });
  it('search rejects empty queries', async () => {
    await expect(store.search('  ')).rejects.toThrow(/non-empty string/);
  });
});

describe('syncSeedKnowledge', () => {
  it('ingests nested markdown with seed: source ids', async () => {
    const seedRoot = path.join(tmpDir, 'seed');
    await fs.mkdir(path.join(seedRoot, 'rules'), { recursive: true });
    await fs.writeFile(path.join(seedRoot, 'a.md'), '# Alpha\n\nSeed content about ripple deletes.\n');
    await fs.writeFile(path.join(seedRoot, 'rules', 'b.md'), '# Beta\n\nSeed content about audio ducking.\n');
    await fs.writeFile(path.join(seedRoot, 'ignore.txt'), 'not markdown');

    const res = await store.syncSeedKnowledge(seedRoot);
    expect(res.files).toBe(2);
    expect(res.chunks).toBeGreaterThan(0);

    const sources = await store.listSources();
    const ids = sources.map((s) => s.source);
    expect(ids).toContain('seed:a.md');
    expect(ids).toContain('seed:rules/b.md');

    const hits = await store.search('ripple deletes');
    expect(hits.some((h) => h.source === 'seed:a.md')).toBe(true);
  });
});

describe('createTransformersEmbedder', () => {
  it('constructs lazily without downloading (no cache dir created)', () => {
    const cacheDir = path.join(tmpDir, 'models');
    const embedder = createTransformersEmbedder({ cacheDir });
    expect(embedder.model).toBe('Xenova/all-MiniLM-L6-v2');
    expect(embedder.cacheDir).toBe(cacheDir);
    return fs.stat(cacheDir).then(
      () => { throw new Error('cache dir should not exist before first embed()'); },
      (err) => expect(err.code).toBe('ENOENT')
    );
  });
});
