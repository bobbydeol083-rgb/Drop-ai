// Drop AI — HyperFrames renderer: Chromium → FFmpeg → transparent video.
// Copyright by Dork Industry.
//
// Renders HTML frame-by-frame (driving window.__setTime(t)) and pipes PNGs
// to FFmpeg for VP9/WebM with alpha channel (transparent, Premiere-readable).
//
// Capture backends (first available wins):
//   1. Electron offscreen BrowserWindow — when running inside Electron's
//      main process (e.g. the Drop AI launcher).
//   2. Headless Chromium via the DevTools protocol — plain Node (the MCP
//      server runs as a plain node process, where Electron's BrowserWindow
//      is NOT available). Binary resolved from DORK_DROP_AI_CHROME, then
//      well-known install locations, then PATH.
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import http from 'node:http';

/**
 * Resolve a headless-capable Chromium/Chrome/Edge binary.
 * @returns {string|null} executable path (or bare name on PATH), or null
 */
export function resolveChromeBinary() {
  const env = process.env.DORK_DROP_AI_CHROME;
  if (env && env.trim() && existsSync(env.trim())) return env.trim();
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
    for (const c of candidates) {
      if (c && existsSync(c)) return c;
    }
    return null;
  }
  if (process.platform === 'darwin') {
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return existsSync(mac) ? mac : null;
  }
  // Linux: well-known install locations, then PATH
  for (const p of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
    '/opt/meta-chromium/chrome',
  ]) {
    if (existsSync(p)) return p;
  }
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome']) {
    try {
      execFileSync('which', [name], { stdio: 'pipe' });
      return name;
    } catch { /* not on PATH */ }
  }
  return null;
}

/**
 * True when Electron's BrowserWindow is usable (Electron main process).
 * In a plain node process, `import('electron')` resolves to the path string
 * of the electron binary — BrowserWindow is undefined there.
 */
async function tryElectronWindow() {
  try {
    const electron = await import('electron');
    const { BrowserWindow } = electron;
    if (typeof BrowserWindow === 'function') return BrowserWindow;
  } catch { /* no electron */ }
  return null;
}

async function resolveFfmpeg() {
  const { resolveFfmpegPaths } = await import('@drop-ai/reference').catch(() => ({ resolveFfmpegPaths: null }));
  return resolveFfmpegPaths ? resolveFfmpegPaths().ffmpeg : 'ffmpeg';
}

function spawnFfmpegEncoder(ffmpeg, fps, outPath, { lossless = false } = {}) {
  const args = [
    '-hide_banner', '-nostats', '-loglevel', 'error',
    '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
  ];
  if (lossless) {
    // Lossless opaque intermediate (difference-matting passes)
    args.push('-c:v', 'ffv1', '-pix_fmt', 'bgr24');
  } else {
    args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0');
  }
  args.push('-y', outPath);
  const ff = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  let stdinError = null;
  ff.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-500); });
  ff.stdin.on('error', (e) => { stdinError = e; });
  const done = new Promise((resolve, reject) => {
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg encode failed: ${stderr || stdinError?.message || ''}`))));
  });
  const writePng = async (png) => {
    if (stdinError) throw stdinError;
    if (!ff.stdin.write(png)) {
      await new Promise((resolve, reject) => {
        ff.stdin.once('drain', resolve);
        ff.stdin.once('error', reject);
      });
    }
  };
  const finish = async () => { ff.stdin.end(); await done; };
  return { writePng, finish };
}

/**
 * Capture frames with Electron's offscreen BrowserWindow.
 */
async function captureWithElectron(BrowserWindow, workDir, htmlPath, totalFrames, fps, width, height, writePng) {
  const win = new BrowserWindow({
    width, height, show: false,
    webPreferences: { offscreen: true, transparent: true },
  });
  try {
    await win.loadFile(htmlPath);
    await win.webContents.executeJavaScript(
      'new Promise((r) => { const c = () => window.__ready ? r() : setTimeout(c, 50); c(); })'
    );
    for (let frame = 0; frame < totalFrames; frame++) {
      const t = frame / fps;
      await win.webContents.executeJavaScript(`window.__setTime(${t})`);
      await new Promise((r) => setTimeout(r, 1000 / fps / 2));
      const img = await win.webContents.capturePage();
      await writePng(img.toPNG());
    }
  } finally {
    try { win.destroy(); } catch { /* already gone */ }
  }
}

// --- Headless Chromium via the DevTools protocol ---------------------------

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    const { default: WebSocket } = await import('ws');
    this.ws = new WebSocket(this.wsUrl, { maxPayload: 256 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
    });
    this.ws.on('error', () => {});
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) { this.pending.delete(id); reject(err); }
      });
    });
  }
  close() {
    for (const [, { reject }] of this.pending) reject(new Error('CDP connection closed'));
    this.pending.clear();
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function httpGetJson(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`bad DevTools JSON: ${e.message}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('DevTools HTTP timeout')); });
  });
}

/**
 * Headless Chromium session over the DevTools protocol.
 * Returned handle: { page, close() }. The page is loaded, viewport-pinned,
 * and past the caption template's __ready flag.
 */
async function launchHeadlessChrome(chromeBin, workDir, htmlPath, width, height) {
  const profileDir = path.join(workDir, 'chrome-profile');
  mkdirSync(profileDir, { recursive: true });
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ];
  const child = spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const devtoolsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chromium did not expose a DevTools endpoint in time')), 30000);
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-2000);
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chromium exited early (code ${code}): ${stderr}`)); });
  });

  const session = { browser: null, page: null };
  session.close = () => {
    try { session.page.close(); } catch { /* ignore */ }
    try { session.browser.close(); } catch { /* ignore */ }
    child.kill('SIGKILL');
  };
  try {
    const browser = new CdpClient(devtoolsUrl);
    session.browser = browser;
    await browser.connect();
    const httpBase = devtoolsUrl.replace(/^ws:\/\/([^/]+)\/.*$/, 'http://$1');
    // Open the caption page in its own target
    const { targetId } = await browser.send('Target.createTarget', {
      url: pathToFileURL(htmlPath).href,
    });
    // Give the target a moment to appear in /json, then attach
    let pageWs = null;
    for (let attempt = 0; attempt < 50 && !pageWs; attempt++) {
      const targets = await httpGetJson(`${httpBase}/json/list`).catch(() => []);
      const hit = targets.find((t) => t.id === targetId && t.webSocketDebuggerUrl);
      if (hit) pageWs = hit.webSocketDebuggerUrl;
      else await new Promise((r) => setTimeout(r, 200));
    }
    if (!pageWs) throw new Error('Chromium page target never appeared in DevTools target list');
    const page = new CdpClient(pageWs);
    session.page = page;
    await page.connect();
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    // Pin the viewport to the requested render size
    await page.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    // Wait for the caption page's own ready flag
    for (let attempt = 0; attempt < 100; attempt++) {
      const { result } = await page.send('Runtime.evaluate', { expression: '!!window.__ready' });
      if (result?.value) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return session;
  } catch (err) {
    session.close();
    throw err;
  }
}

/**
 * Capture one matting pass: force the page background to `bg`, drive the
 * virtual clock, and screenshot every frame.
 */
async function captureChromePass(page, totalFrames, fps, writePng, bg) {
  // Solid background for this matting pass (overrides the page's transparent bg)
  await page.send('Runtime.evaluate', {
    expression: `document.documentElement.style.background='${bg}';document.body.style.background='${bg}';`,
  });
  for (let frame = 0; frame < totalFrames; frame++) {
    const t = frame / fps;
    await page.send('Runtime.evaluate', { expression: `window.__setTime(${t})` });
    // Let style/layout settle before capture
    await new Promise((r) => setTimeout(r, 60));
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    await writePng(Buffer.from(data, 'base64'));
  }
}

/**
 * Combine the black/white matting passes into the final transparent WebM.
 * alpha = 1 - |white - black| (exact for "over" compositing); the black
 * pass holds alpha-premultiplied RGB, so unpremultiply restores straight
 * colors for the yuva420p output.
 */
async function combineMattingPasses(ffmpeg, blackPath, whitePath, outPath) {
  const { execFile } = await import('node:child_process');
  await new Promise((resolve, reject) => {
    execFile(ffmpeg, [
      '-hide_banner', '-nostats', '-loglevel', 'error',
      '-i', blackPath, '-i', whitePath,
      '-filter_complex',
      '[0:v]format=gbrp[black];[1:v]format=gbrp[white];' +
      '[black][white]blend=all_mode=difference,format=gray,negate[alpha];' +
      '[black][alpha]unpremultiply[rgb];[rgb][alpha]alphamerge,format=yuva420p[out]',
      '-map', '[out]',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p',
      '-auto-alt-ref', '0',
      '-y', outPath,
    ], { timeout: 300000 }, (err, stdout, stderr) =>
      err ? reject(new Error(`matting combine failed: ${String(stderr).slice(-500)}`)) : resolve());
  });
}

/**
 * Capture frames with headless Chromium over the DevTools protocol.
 *
 * Headless Chrome's screenshot path composites onto an opaque background
 * (no alpha in the PNG), so transparency is recovered with two-pass
 * difference matting: the page is captured once over a black background
 * and once over white, then the passes are combined into a true-alpha
 * WebM (see combineMattingPasses).
 */
async function captureWithHeadlessChrome(chromeBin, workDir, htmlPath, totalFrames, fps, width, height, ffmpeg, outPath) {
  const session = await launchHeadlessChrome(chromeBin, workDir, htmlPath, width, height);
  try {
    const blackPath = path.join(workDir, 'black.mkv');
    const whitePath = path.join(workDir, 'white.mkv');
    for (const [bg, passPath] of [['#000', blackPath], ['#fff', whitePath]]) {
      const { writePng, finish } = spawnFfmpegEncoder(ffmpeg, fps, passPath, { lossless: true });
      try {
        await captureChromePass(session.page, totalFrames, fps, writePng, bg);
        await finish();
      } catch (err) {
        try { await finish().catch(() => {}); } catch { /* ignore */ }
        throw err;
      }
    }
    await combineMattingPasses(ffmpeg, blackPath, whitePath, outPath);
  } finally {
    session.close();
  }
}

/**
 * Render HTML to a transparent video file.
 * @param {string} html - full HTML document with window.__setTime(t) and window.__duration
 * @param {string} outPath - output .webm path
 * @param {{width,height,fps}} opts
 * @returns {Promise<string>} outPath
 */
export async function renderHtmlToVideo(html, outPath, { width = 1080, height = 1920, fps = 30 } = {}) {
  const workDir = path.join(tmpdir(), `hyperframes-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(workDir, { recursive: true });
  const htmlPath = path.join(workDir, 'index.html');
  writeFileSync(htmlPath, html);

  // The virtual clock driver must exist; duration drives the frame count.
  // (Evaluated cheaply here via regex so a broken template fails fast.)
  const durMatch = html.match(/window\.__duration\s*=\s*([\d.]+)/);
  const duration = durMatch ? Number(durMatch[1]) : 5;
  const totalFrames = Math.max(1, Math.ceil(duration * fps));

  const ffmpeg = await resolveFfmpeg();

  try {
    const BrowserWindow = await tryElectronWindow();
    if (BrowserWindow) {
      const { writePng, finish } = spawnFfmpegEncoder(ffmpeg, fps, outPath);
      try {
        await captureWithElectron(BrowserWindow, workDir, htmlPath, totalFrames, fps, width, height, writePng);
        await finish();
      } catch (err) {
        try { await finish().catch(() => {}); } catch { /* ignore */ }
        throw err;
      }
    } else {
      const chromeBin = resolveChromeBinary();
      if (!chromeBin) {
        throw new Error(
          'HyperFrames render needs a Chromium renderer: Electron\'s BrowserWindow is unavailable ' +
          'in this process and no headless Chrome/Edge was found. Install Google Chrome or set ' +
          'DORK_DROP_AI_CHROME to the browser executable.'
        );
      }
      await captureWithHeadlessChrome(chromeBin, workDir, htmlPath, totalFrames, fps, width, height, ffmpeg, outPath);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return outPath;
}

/**
 * Normalize word timestamps: accept {word,start,end} (reference_transcribe)
 * or {text,start,end} (tool schema) — the caption builder uses `word`.
 */
export function normalizeWords(words) {
  return (words || []).map((w) => ({
    word: String(w.word ?? w.text ?? ''),
    start: Number(w.start ?? 0),
    end: Number(w.end ?? 0),
  }));
}

/**
 * High-level: words + style -> captioned transparent video.
 * @param {Array<{word,start,end}|{text,start,end}>} words
 * @param {object} style - caption style spec
 * @param {string} outPath
 * @param {object} opts - { width, height, fps, highlightIndices }
 */
export async function renderCaptions(words, style, outPath, opts = {}) {
  const { buildCaptionHtml, applyHighlights } = await import('./captions.js');
  const normalized = normalizeWords(words);
  // buildCaptionHtml reads textColor; the MCP tool schema exposes `color`.
  const mappedStyle = { ...(style || {}) };
  if (mappedStyle.color && !mappedStyle.textColor) mappedStyle.textColor = mappedStyle.color;
  let html = buildCaptionHtml(normalized, mappedStyle, opts);
  if (opts.highlightIndices?.length) {
    html = applyHighlights(html, opts.highlightIndices);
  }
  return renderHtmlToVideo(html, outPath, opts);
}
