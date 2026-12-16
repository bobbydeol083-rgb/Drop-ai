// Drop AI — HyperFrames: HTML/CSS/JS → transparent video renderer.
// Copyright by Dork Industry.
//
// Renders kinetic captions and overlays as transparent-background video:
//   1. Generate HTML with word-level timing + style spec
//   2. Render frames via headless Chromium (Electron offscreen window)
//   3. Pipe PNG frames to FFmpeg → VP9 WebM with alpha (Premiere-readable)
//
// v3.0: kinetic caption templates. Overlays/titles build on the same engine.
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

/**
 * Generate kinetic caption HTML.
 * @param {Array<{word,start,end}>} words - word timestamps (seconds)
 * @param {object} style - caption style spec from vision LLM
 * @param {{width,height,fps}} opts
 * @returns {string} HTML document
 */
export function buildCaptionHtml(words, style = {}, { width = 1080, height = 1920, fps = 30 } = {}) {
  const {
    position = 'bottom-center',
    textColor = '#ffffff',
    highlightColor = '#ff6b00',
    highlightLogic = 'emphasis words',
    animation = 'pop',
    wordsPerLine = 4,
    fontApprox = 'heavy sans-serif',
  } = style;

  // Group words into lines
  const lines = [];
  for (let i = 0; i < words.length; i += wordsPerLine) {
    lines.push(words.slice(i, i + wordsPerLine));
  }
  const totalDuration = words.length ? Math.max(...words.map((w) => w.end)) + 1 : 5;

  // Position CSS
  const posCss = {
    'bottom-center': 'left:50%; bottom:12%; transform:translateX(-50%); text-align:center;',
    'middle-center': 'left:50%; top:50%; transform:translate(-50%,-50%); text-align:center;',
    'top-center': 'left:50%; top:8%; transform:translateX(-50%); text-align:center;',
  }[position] || 'left:50%; bottom:12%; transform:translateX(-50%); text-align:center;';

  // Animation CSS per type
  const animCss = {
    pop: `@keyframes wordIn { 0% { transform: scale(0.3); opacity: 0; } 60% { transform: scale(1.15); opacity: 1; } 100% { transform: scale(1); opacity: 1; } }`,
    slide: `@keyframes wordIn { 0% { transform: translateY(30px); opacity: 0; } 100% { transform: translateY(0); opacity: 1; } }`,
    typewriter: `@keyframes wordIn { 0% { opacity: 0; } 100% { opacity: 1; } }`,
    fade: `@keyframes wordIn { 0% { opacity: 0; } 100% { opacity: 1; } }`,
  }[animation] || `@keyframes wordIn { 0% { transform: scale(0.3); opacity: 0; } 100% { transform: scale(1); opacity: 1; } }`;

  const wordsJson = JSON.stringify(words);
  const linesJson = JSON.stringify(lines.map((l) => l.map((w) => words.indexOf(w))));

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: ${width}px; height: ${height}px; background: transparent; overflow: hidden; }
  body { font-family: 'Arial Black', 'Helvetica Neue', sans-serif; }
  #captions { position: absolute; ${posCss} width: 90%; }
  .line { margin: 8px 0; white-space: nowrap; }
  .word {
    display: inline-block; margin: 0 6px; padding: 4px 10px;
    font-size: 64px; font-weight: 900; color: ${textColor};
    text-shadow: 3px 3px 0 rgba(0,0,0,0.8);
    opacity: 0;
  }
  .word.highlight { color: ${highlightColor}; }
  .word.visible { opacity: 1; animation: wordIn 0.25s ease-out; }
  ${animCss}
</style></head><body>
<div id="captions"></div>
<script>
  const words = ${wordsJson};
  const lines = ${linesJson};
  const container = document.getElementById('captions');
  // Build DOM
  lines.forEach((lineIdxs) => {
    const div = document.createElement('div');
    div.className = 'line';
    lineIdxs.forEach((wi) => {
      const w = words[wi];
      const span = document.createElement('span');
      span.className = 'word';
      span.textContent = w.word;
      span.dataset.start = w.start;
      span.dataset.end = w.end;
      span.id = 'w' + wi;
      div.appendChild(span);
    });
    container.appendChild(div);
  });
  // Virtual clock driver: window.__setTime(t) called by the renderer
  window.__setTime = (t) => {
    const wordEls = [...document.querySelectorAll('.word')];
    wordEls.forEach((el) => {
      const s = parseFloat(el.dataset.start), e = parseFloat(el.dataset.end);
      // Word visible from its start until 0.4s after its end (or next word)
      const visible = t >= s && t < e + 0.6;
      el.classList.toggle('visible', visible);
      // Highlight logic: mark words (LLM can inject data-highlight="1")
      if (el.dataset.highlight === '1') el.classList.add('highlight');
    });
    // Show the (up to) two most recent lines holding visible words, newest
    // last. Hidden words still occupy layout space, so showing every line
    // with a visible word would push early lines above the viewport on long
    // transcripts; two anchored lines keep captions readable. Re-showing a
    // line restarts its pop animation — desired.
    const lines = [...document.querySelectorAll('.line')];
    const withVisible = lines.filter((line) => line.querySelector('.word.visible'));
    const toShow = new Set(withVisible.slice(-2));
    lines.forEach((line) => {
      line.style.display = toShow.has(line) ? '' : 'none';
    });
  };
  window.__duration = ${totalDuration};
  window.__ready = true;
</script></body></html>`;
}

/**
 * Mark highlight words in the HTML (called before render).
 * @param {string} html
 * @param {number[]} highlightIndices - word indices to highlight
 */
export function applyHighlights(html, highlightIndices = []) {
  if (!highlightIndices.length) return html;
  // Inject data-highlight via a script addition
  const inject = `<script>(${JSON.stringify(highlightIndices)}.forEach((i) => {
    const el = document.getElementById('w' + i);
    if (el) el.dataset.highlight = '1';
  }));</script></body>`;
  return html.replace('</body>', inject);
}
