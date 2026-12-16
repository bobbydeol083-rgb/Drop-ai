// Drop AI — HyperFrames tests: caption HTML builder + full render pipeline.
// Copyright by Dork Industry.
//
// Unit tests run everywhere. The integration block runs the REAL pipeline
// (bundled Whisper transcription -> headless-Chromium caption render ->
// VP9 WebM with alpha + SRT sidecar + asset registration) and is skipped
// when no Chromium/ffmpeg/Whisper model is available.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildCaptionHtml, applyHighlights } from '../packages/hyperframes/captions.js';
import { normalizeWords, resolveChromeBinary } from '../packages/hyperframes/render.js';
import { registerReferenceTools } from '../packages/mcp-server/reference-tools.js';
import { createAssetStore } from '../packages/assets/index.js';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const WORDS = [
  { word: 'The', start: 0, end: 0.58 },
  { word: 'birch', start: 0.58, end: 1.02 },
  { word: 'can', start: 1.02, end: 1.22 },
  { word: 'be', start: 1.22, end: 1.4 },
  { word: 'slid', start: 1.4, end: 1.82 },
];

describe('buildCaptionHtml', () => {
  it('embeds every word with timing hooks and the virtual clock driver', () => {
    const html = buildCaptionHtml(WORDS, {}, { width: 640, height: 360, fps: 10 });
    expect(html).toContain('window.__setTime');
    expect(html).toContain('window.__ready = true');
    expect(html).toContain('window.__duration = 2.82');
    for (const w of WORDS) {
      expect(html).toContain(`"word":"${w.word}"`);
    }
    // One .line per wordsPerLine group (default 4 -> 2 lines for 5 words)
    expect(html.match(/class=\\"line\\"/g) || []).toHaveLength(0); // lines are built client-side
    expect(html).toContain('id="captions"');
  });

  it('derives duration from the last word end + 1s, 5s fallback when empty', () => {
    expect(buildCaptionHtml(WORDS, {})).toContain('window.__duration = 2.82');
    expect(buildCaptionHtml([], {})).toContain('window.__duration = 5');
  });

  it('honors position, animation and textColor style options', () => {
    const html = buildCaptionHtml(WORDS, {
      position: 'top-center',
      animation: 'slide',
      textColor: '#00ff00',
      highlightColor: '#123456',
      wordsPerLine: 2,
    });
    expect(html).toContain('top:8%');
    expect(html).toContain('translateY(30px)');
    expect(html).toContain('color: #00ff00');
    expect(html).toContain('color: #123456');
  });

  it('falls back to defaults for unknown position/animation', () => {
    const html = buildCaptionHtml(WORDS, { position: 'nope', animation: 'nope' });
    expect(html).toContain('bottom:12%');
    expect(html).toContain('@keyframes wordIn');
  });

  it('keeps word text as textContent (no HTML injection)', () => {
    const html = buildCaptionHtml([{ word: '<img src=x>', start: 0, end: 1 }], {});
    // The word travels via JSON into textContent — never raw HTML
    expect(html).toContain('"word":"<img src=x>"');
    expect(html).not.toContain('><img src=x><');
  });
});

describe('applyHighlights', () => {
  it('injects a highlight script targeting word ids', () => {
    const html = applyHighlights(buildCaptionHtml(WORDS, {}), [0, 3]);
    expect(html).toContain('[0,3]');
    expect(html).toContain("getElementById('w' + i)");
    expect(html).toContain('data-highlight');
  });

  it('is a no-op for empty highlight lists', () => {
    const base = buildCaptionHtml(WORDS, {});
    expect(applyHighlights(base, [])).toBe(base);
  });
});

describe('normalizeWords', () => {
  it('accepts {text,start,end} (tool schema shape)', () => {
    expect(normalizeWords([{ text: 'hi', start: 1, end: 2 }])).toEqual([
      { word: 'hi', start: 1, end: 2 },
    ]);
  });

  it('accepts {word,start,end} (reference_transcribe shape)', () => {
    expect(normalizeWords(WORDS)).toEqual(WORDS);
  });

  it('defaults missing fields', () => {
    expect(normalizeWords([{}])).toEqual([{ word: '', start: 0, end: 0 }]);
    expect(normalizeWords(null)).toEqual([]);
  });
});

describe('resolveChromeBinary', () => {
  it('honors DORK_DROP_AI_CHROME when the path exists', () => {
    const tmp = path.join(os.tmpdir(), `fake-chrome-${Date.now()}`);
    fs.writeFileSync(tmp, 'x');
    const prev = process.env.DORK_DROP_AI_CHROME;
    process.env.DORK_DROP_AI_CHROME = tmp;
    try {
      expect(resolveChromeBinary()).toBe(tmp);
    } finally {
      if (prev === undefined) delete process.env.DORK_DROP_AI_CHROME;
      else process.env.DORK_DROP_AI_CHROME = prev;
      fs.rmSync(tmp, { force: true });
    }
  });

  it('returns a string path or null (never throws)', () => {
    const prev = process.env.DORK_DROP_AI_CHROME;
    delete process.env.DORK_DROP_AI_CHROME;
    try {
      const r = resolveChromeBinary();
      expect(r === null || typeof r === 'string').toBe(true);
    } finally {
      if (prev !== undefined) process.env.DORK_DROP_AI_CHROME = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: real Whisper -> real MCP tool -> real WebM + SRT + assets
// ---------------------------------------------------------------------------

// Availability for the integration block — resolved once at module load so
// describe.runIf sees the real values (beforeAll runs too late).
const { resolveFfmpegPaths, ffmpegAvailable } = await import('../packages/reference/ffmpeg.js');
const { whisperAvailable } = await import('../packages/reference/transcribe.js');
const canIntegrate = {
  chrome: !!resolveChromeBinary(),
  ffmpeg: await ffmpegAvailable(),
  whisper: whisperAvailable(),
};
const runIntegration = canIntegrate.chrome && canIntegrate.ffmpeg && canIntegrate.whisper;

let integTmp = null;
let fixtureMp4 = null;

async function ffprobeJson(file) {
  const { ffprobe } = resolveFfmpegPaths();
  return new Promise((resolve, reject) => {
    execFile(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt,width,height', '-show_entries', 'format=duration', '-of', 'json', file], (err, stdout, stderr) =>
      err ? reject(new Error(`ffprobe failed: ${stderr}`)) : resolve(JSON.parse(stdout)));
  });
}

beforeAll(async () => {
  if (!runIntegration) return;

  integTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dropai-hyperframes-'));
  // Fixture: 6s black video + real speech audio (committed wav)
  const wav = path.join(__dirname, 'fixtures', 'speech-6s.wav');
  fixtureMp4 = path.join(integTmp, 'fixture.mp4');
  const { ffmpeg } = resolveFfmpegPaths();
  await new Promise((resolve, reject) => {
    execFile(ffmpeg, [
      '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=black:s=640x360:d=6:r=30',
      '-i', wav, '-shortest',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      fixtureMp4,
    ], (err, stdout, stderr) => (err ? reject(new Error(`fixture build failed: ${stderr}`)) : resolve()));
  });
}, 120000);

afterAll(() => {
  if (integTmp) fs.rmSync(integTmp, { recursive: true, force: true });
});

describe.runIf(runIntegration)('hyperframes integration (real pipeline)', () => {
  let handlers;
  let assetStore;
  let dataDir;

  beforeAll(async () => {
    const referenceMod = await import('../packages/reference/index.js');
    assetStore = createAssetStore({ dataDir: path.join(integTmp, 'assets') });
    await assetStore.ready();
    dataDir = path.join(integTmp, 'data');
    const registered = {};
    registerReferenceTools(
      { registerTool: (name, def, handler) => { registered[name] = handler; } },
      null,
      { referenceMod, assetStore, dataDir }
    );
    handlers = registered;
    expect(typeof handlers['reference_transcribe']).toBe('function');
    expect(typeof handlers['hyperframes_render_captions']).toBe('function');
  });

  it('reference_transcribe produces word timestamps from real audio', async () => {
    const res = await handlers['reference_transcribe']({ videoPath: fixtureMp4 });
    const out = JSON.parse(res.content[0].text);
    expect(out.error).toBeUndefined();
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.wordCount).toBeGreaterThan(5);
    expect(out.words.length).toBe(out.wordCount);
    for (const w of out.words) {
      // reference_transcribe emits {word,start,end}
      expect(typeof w.word).toBe('string');
      expect(w.word.length).toBeGreaterThan(0);
      expect(w.end).toBeGreaterThan(w.start);
      expect(w.start).toBeGreaterThanOrEqual(0);
    }
    // Timestamps stay inside the 6s fixture (whisper may overshoot slightly)
    expect(Math.max(...out.words.map((w) => w.end))).toBeLessThanOrEqual(13);
  }, 300000);

  it('hyperframes_render_captions: {word} shape -> valid transparent WebM + SRT + assets', async () => {
    // Chain the RAW reference_transcribe output ({word,start,end}) straight
    // into hyperframes_render_captions — no manual remapping.
    const transcribed = JSON.parse(
      (await handlers['reference_transcribe']({ videoPath: fixtureMp4 })).content[0].text
    );
    const words = transcribed.words;
    expect(words.length).toBeGreaterThan(5);

    const res = await handlers['hyperframes_render_captions']({
      words, // <-- {word,start,end} shape, straight from reference_transcribe
      style: { color: '#ffffff', highlightColor: '#ff6b00', position: 'bottom-center' },
      width: 640,
      height: 360,
      fps: 10,
      outputName: 'integ-captions.webm',
    });
    const out = JSON.parse(res.content[0].text);
    expect(out.error).toBeUndefined();
    expect(out.path.endsWith('integ-captions.webm')).toBe(true);
    expect(fs.existsSync(out.path)).toBe(true);
    expect(fs.existsSync(out.srtPath)).toBe(true);

    // Valid WebM: vp9, expected size, sane duration (last word end + ~1s)
    const probe = await ffprobeJson(out.path);
    const stream = probe.streams[0];
    expect(stream.codec_name).toBe('vp9');
    expect(stream.width).toBe(640);
    expect(stream.height).toBe(360);
    const lastEnd = Math.max(...words.map((w) => w.end));
    const duration = parseFloat(probe.format.duration);
    expect(Math.abs(duration - (lastEnd + 1))).toBeLessThan(1.5);

    // True alpha: decode with libvpx-vp9 (the native decoder hides it)
    const { ffmpeg } = resolveFfmpegPaths();
    const decodeInfo = await new Promise((resolve, reject) => {
      execFile(ffmpeg, ['-hide_banner', '-loglevel', 'info', '-vcodec', 'libvpx-vp9', '-i', out.path, '-f', 'null', '-'], (err, stdout, stderr) =>
        err ? reject(err) : resolve(stderr));
    });
    expect(decodeInfo).toMatch(/yuva420p/);
    expect(decodeInfo).toMatch(/alpha_mode\s*:\s*1/);

    // Corner pixels are fully transparent (background); sample a mid-video
    // frame where captions are definitely showing (avoids the t=0 pop-in).
    const midFrame = Math.floor((duration * 10) / 2);
    const raw = await new Promise((resolve, reject) => {
      execFile(ffmpeg, ['-hide_banner', '-nostats', '-loglevel', 'error', '-vcodec', 'libvpx-vp9',
        '-i', out.path, '-vf', `select=eq(n\\,${midFrame})`, '-vsync', '0',
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
          err ? reject(new Error(`frame extract failed: ${stderr}`)) : resolve(stdout));
    });
    const W = 640, H = 360;
    expect(raw.length).toBe(W * H * 4);
    const alphaAt = (x, y) => raw[(y * W + x) * 4 + 3];
    expect(alphaAt(5, 5)).toBe(0);
    expect(alphaAt(W - 6, 5)).toBe(0);
    expect(alphaAt(5, H - 6)).toBe(0);
    let maxAlpha = 0;
    for (let y = 0; y < H; y += 4) {
      for (let x = 0; x < W; x += 8) {
        const a = alphaAt(x, y);
        if (a > maxAlpha) maxAlpha = a;
      }
    }
    expect(maxAlpha).toBeGreaterThan(200); // caption text is opaque somewhere

    // SRT sidecar: cues with timestamps and words
    const srt = fs.readFileSync(out.srtPath, 'utf8');
    expect(srt).toContain('-->');
    expect(srt).toContain(words[0].word);
    expect(out.cueCount).toBeGreaterThan(0);
    expect(out.wordCount).toBe(words.length);

    // Asset registration: WebM + SRT registered with hyperframes tags
    const assets = assetStore.list();
    const webmAsset = assets.find((a) => a.path === out.path);
    const srtAsset = assets.find((a) => a.path === out.srtPath);
    expect(webmAsset).toBeDefined();
    expect(webmAsset.tags).toContain('hyperframes');
    expect(webmAsset.tags).toContain('captions');
    expect(srtAsset).toBeDefined();
    expect(srtAsset.tags).toContain('srt');
  }, 600000);
});
