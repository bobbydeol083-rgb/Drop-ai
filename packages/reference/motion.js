// Drop AI — camera motion estimation via block matching.
// Copyright by Dork Industry.
//
// Estimates per-shot camera motion (push-in, pull-out, pan, tilt, zoom,
// shake, static) using block-based motion estimation on downscaled frames.
// No OpenCV — pure JS, runs on the RGB frames we already extract.
//
// How it works:
//   1. Take two consecutive downscaled frames (from extractRgbFrames)
//   2. Divide into 16x16 blocks, find best-match offset per block (SAD)
//   3. Aggregate block vectors -> global motion model
//   4. Classify: uniform translation = pan/tilt, radial expansion = zoom,
//      high variance = shake, near-zero = static
import { extractRgbFrames } from './analyze.js';

const BLOCK = 16;      // block size in px
const SEARCH = 8;      // search radius in px
const DOWNSCALE_W = 64; // analyze at tiny resolution for speed

/**
 * Sum of absolute differences between two blocks.
 */
function blockSAD(a, b, ax, ay, bx, by, w, h, stride) {
  let sad = 0;
  for (let y = 0; y < h; y++) {
    const aRow = (ay + y) * stride + ax * 3;
    const bRow = (by + y) * stride + bx * 3;
    for (let x = 0; x < w; x++) {
      const ai = aRow + x * 3;
      const bi = bRow + x * 3;
      sad += Math.abs(a[ai] - b[bi]) + Math.abs(a[ai + 1] - b[bi + 1]) + Math.abs(a[ai + 2] - b[bi + 2]);
    }
  }
  return sad;
}

/**
 * Estimate motion vectors for all blocks between two frames.
 * @returns {Array<{dx, dy, sad}>} per-block motion vectors
 */
function estimateBlockMotion(prev, curr, width, height) {
  const vectors = [];
  const cols = Math.floor(width / BLOCK);
  const rows = Math.floor(height / BLOCK);
  const stride = width * 3;
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      const px = bx * BLOCK;
      const py = by * BLOCK;
      let bestDx = 0, bestDy = 0, bestSad = Infinity;
      // Exhaustive search in SEARCH radius
      for (let dy = -SEARCH; dy <= SEARCH; dy++) {
        for (let dx = -SEARCH; dx <= SEARCH; dx++) {
          const qx = px + dx, qy = py + dy;
          if (qx < 0 || qy < 0 || qx + BLOCK > width || qy + BLOCK > height) continue;
          const sad = blockSAD(prev, curr, px, py, qx, qy, BLOCK, BLOCK, stride);
          if (sad < bestSad) { bestSad = sad; bestDx = dx; bestDy = dy; }
        }
      }
      vectors.push({ dx: bestDx, dy: bestDy, sad: bestSad, bx, by });
    }
  }
  return vectors;
}

/**
 * Classify global camera motion from block vectors.
 * @returns {{ type: string, confidence: number, avgDx: number, avgDy: number, zoomFactor: number }}
 */
export function classifyCameraMotion(vectors, width, height) {
  if (!vectors.length) return { type: 'static', confidence: 0, avgDx: 0, avgDy: 0, zoomFactor: 1 };
  // Filter out high-SAD blocks (occlusions, moving subjects — not camera)
  const sadThreshold = vectors.reduce((a, v) => a + v.sad, 0) / vectors.length * 2;
  const good = vectors.filter((v) => v.sad < sadThreshold);
  if (!good.length) return { type: 'static', confidence: 0, avgDx: 0, avgDy: 0, zoomFactor: 1 };

  const avgDx = good.reduce((a, v) => a + v.dx, 0) / good.length;
  const avgDy = good.reduce((a, v) => a + v.dy, 0) / good.length;
  // Variance: high variance = shake or complex motion
  const varDx = good.reduce((a, v) => a + (v.dx - avgDx) ** 2, 0) / good.length;
  const varDy = good.reduce((a, v) => a + (v.dy - avgDy) ** 2, 0) / good.length;
  const variance = varDx + varDy;

  // Zoom detection: vectors point radially outward/inward from center
  const cx = width / 2, cy = height / 2;
  let radialOut = 0, radialIn = 0;
  for (const v of good) {
    const bx = (v.bx + 0.5) * BLOCK, by = (v.by + 0.5) * BLOCK;
    const rx = bx - cx, ry = by - cy;
    const rLen = Math.hypot(rx, ry) || 1;
    // Dot product of motion vector with radial direction
    const dot = (v.dx * rx + v.dy * ry) / rLen;
    if (dot > 0.5) radialOut++;
    else if (dot < -0.5) radialIn++;
  }
  const zoomRatio = Math.max(radialOut, radialIn) / good.length;
  const zoomFactor = 1 + (radialOut > radialIn ? 0.05 : -0.05) * zoomRatio;

  const mag = Math.hypot(avgDx, avgDy);
  let type = 'static';
  let confidence = 0.5;
  if (variance > 12) {
    type = 'shake';
    confidence = Math.min(0.9, variance / 30);
  } else if (zoomRatio > 0.55 && mag < 3) {
    type = radialOut > radialIn ? 'zoom-in' : 'zoom-out';
    confidence = zoomRatio;
  } else if (mag > 1.5) {
    // Directional: pan vs tilt
    if (Math.abs(avgDx) > Math.abs(avgDy) * 1.5) {
      type = avgDx > 0 ? 'pan-right' : 'pan-left';
    } else if (Math.abs(avgDy) > Math.abs(avgDx) * 1.5) {
      type = avgDy > 0 ? 'tilt-down' : 'tilt-up';
    } else {
      // Diagonal — could be push-in (forward dolly)
      type = mag > 2.5 ? 'push-in' : 'static';
    }
    confidence = Math.min(0.9, mag / 6);
  }
  return {
    type,
    confidence: Number(confidence.toFixed(2)),
    avgDx: Number(avgDx.toFixed(2)),
    avgDy: Number(avgDy.toFixed(2)),
    zoomFactor: Number(zoomFactor.toFixed(3)),
  };
}

/**
 * Analyze camera motion for each shot in a reference video.
 * @param {string} videoPath
 * @param {Array<{index,start,end}>} shots
 * @returns {Promise<Array<{shotIndex,type,confidence,avgDx,avgDy,zoomFactor,premiereKeyframes}>>}
 */
export async function analyzeCameraMotion(videoPath, shots, { onProgress } = {}) {
  const results = [];
  const fps = 4;
  // Extract downscaled frames for the whole video once (tiny: 64px wide)
  let allFrames = [], width = 0, height = 0;
  try {
    const res = await extractRgbFrames(videoPath, { fps, width: DOWNSCALE_W });
    allFrames = res.frames; width = res.width; height = res.height;
  } catch (err) {
    // If extraction fails, mark all shots as static
    return shots.map((s) => ({ shotIndex: s.index, type: 'static', confidence: 0, note: 'frame extraction failed' }));
  }
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    try {
      const startFrame = Math.floor(shot.start * fps);
      const endFrame = Math.floor(shot.end * fps);
      const pairs = [];
      for (let f = startFrame; f < Math.min(endFrame, startFrame + 6); f += 2) {
        if (f + 1 < allFrames.length) pairs.push([allFrames[f], allFrames[f + 1]]);
      }
      if (!pairs.length) {
        results.push({ shotIndex: shot.index, type: 'static', confidence: 0, note: 'shot too short' });
        continue;
      }
      const classifications = pairs.map(([a, b]) =>
        classifyCameraMotion(estimateBlockMotion(a, b, width, height), width, height)
      );
      const typeCounts = {};
      for (const c of classifications) typeCounts[c.type] = (typeCounts[c.type] || 0) + 1;
      const topType = Object.entries(typeCounts).sort((a, b) => b[1] - a[1])[0][0];
      const topClass = classifications.find((c) => c.type === topType);
      results.push({
        shotIndex: shot.index,
        type: topType,
        confidence: topClass.confidence,
        avgDx: topClass.avgDx,
        avgDy: topClass.avgDy,
        zoomFactor: topClass.zoomFactor,
        premiereKeyframes: motionToKeyframes(topType, topClass, shot),
      });
    } catch (err) {
      results.push({ shotIndex: shot.index, type: 'static', confidence: 0, note: err.message });
    }
    if (onProgress) onProgress({ phase: 'motion', done: i + 1, total: shots.length });
  }
  return results;
}

/**
 * Convert a motion classification to Premiere ExtendScript keyframe instructions.
 */
function motionToKeyframes(type, cls, shot) {
  const dur = shot.end - shot.start;
  const base = { property: 'Motion', shotStart: shot.start, shotEnd: shot.end };
  switch (type) {
    case 'zoom-in':
      return { ...base, keyframes: [
        { time: shot.start, scale: 100 },
        { time: shot.end, scale: 100 + (cls.zoomFactor - 1) * 100 * dur * 2 },
      ], note: 'Scale keyframes for zoom-in' };
    case 'zoom-out':
      return { ...base, keyframes: [
        { time: shot.start, scale: 115 },
        { time: shot.end, scale: 100 },
      ], note: 'Scale keyframes for zoom-out' };
    case 'pan-left': case 'pan-right': case 'tilt-up': case 'tilt-down': {
      const dx = cls.avgDx * 10, dy = cls.avgDy * 10; // scale up from downscaled
      return { ...base, keyframes: [
        { time: shot.start, position: [960, 540] },
        { time: shot.end, position: [960 + dx * dur, 540 + dy * dur] },
      ], note: `Position keyframes for ${type}` };
    }
    case 'push-in':
      return { ...base, keyframes: [
        { time: shot.start, scale: 100 },
        { time: shot.end, scale: 112 },
      ], note: 'Scale keyframes for push-in' };
    default:
      return { ...base, keyframes: [], note: 'Static — no keyframes needed' };
  }
}
