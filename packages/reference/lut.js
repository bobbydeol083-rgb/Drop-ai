// Drop AI — look analysis + .cube LUT synthesis from reference frames.
// Copyright by Dork Industry.
//
// Honest scope: this is a GLOBAL perceptual look match, not an inversion of
// the reference's exact filter chain. From sampled frames we estimate a
// parametric grade (per-channel tone curve through shadow/mid/highlight
// anchors, white-balance tint, saturation) and bake it into a standard 3D
// .cube LUT. Applied to the user's footage in Premiere's Lumetri Creative
// "Look" slot, it reproduces the reference's overall color character.
// It cannot recover exact slider values or per-object secondary grades.
import { writeFileSync } from 'node:fs';

function channelPercentiles(values, ps) {
  const sorted = Float64Array.from(values).sort();
  const n = sorted.length;
  return ps.map((p) => {
    if (n === 0) return 0;
    const idx = Math.min(n - 1, Math.max(0, (p / 100) * (n - 1)));
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  });
}

// Cosine-eased interpolation through control points [[x,y],...] (x ascending).
function makeCurve(points) {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return (x) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
    let i = 0;
    while (i < xs.length - 2 && x > xs[i + 1]) i++;
    const t = (x - xs[i]) / (xs[i + 1] - xs[i]);
    const e = (1 - Math.cos(Math.PI * t)) / 2;
    return ys[i] + (ys[i + 1] - ys[i]) * e;
  };
}

/**
 * Estimate a parametric look from sampled frames.
 * @param {Array<{width:number,height:number,data:Buffer}>} frames raw RGB24
 * @returns {{ curves: {r,g,b}, saturation:number, tint:[number,number,number], stats: object }}
 *   curves map input 0..1 -> output 0..1 per channel; saturation is a
 *   multiplier around luma; tint is an RGB gain triple near 1.0.
 */
export function analyzeLook(frames) {
  const rs = [];
  const gs = [];
  const bs = [];
  const sats = [];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let midR = 0;
  let midG = 0;
  let midB = 0;
  let midN = 0;

  for (const f of frames) {
    const d = f.data;
    for (let i = 0; i < d.length; i += 3) {
      const r = d[i] / 255;
      const g = d[i + 1] / 255;
      const b = d[i + 2] / 255;
      rs.push(r);
      gs.push(g);
      bs.push(b);
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      sats.push(mx > 0.001 ? (mx - mn) / mx : 0);
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma > 0.25 && luma < 0.75) {
        midR += r;
        midG += g;
        midB += b;
        midN++;
      }
      sumR += r;
      sumG += g;
      sumB += b;
    }
  }
  const n = rs.length;
  if (n === 0) throw new Error('analyzeLook: no pixels sampled');

  const [r1, r50, r99] = channelPercentiles(rs, [1, 50, 99]);
  const [g1, g50, g99] = channelPercentiles(gs, [1, 50, 99]);
  const [b1, b50, b99] = channelPercentiles(bs, [1, 50, 99]);

  const curves = {
    r: makeCurve([[0, r1], [0.5, r50], [1, r99]]),
    g: makeCurve([[0, g1], [0.5, g50], [1, g99]]),
    b: makeCurve([[0, b1], [0.5, b50], [1, b99]]),
  };

  // Saturation: push toward the reference's mean saturation. Baseline 0.30 is
  // typical for natural footage; the factor is clamped to a sane range.
  const meanSat = sats.reduce((a, s) => a + s, 0) / sats.length;
  const saturation = Math.min(2.0, Math.max(0.25, meanSat / 0.3));

  // Tint: mid-tone channel imbalance, expressed as gentle gains around 1.0.
  let tint = [1, 1, 1];
  if (midN > 0) {
    const mr = midR / midN;
    const mg = midG / midN;
    const mb = midB / midN;
    const avg = (mr + mg + mb) / 3 || 1;
    tint = [mr / avg, mg / avg, mb / avg].map((v) =>
      Math.min(1.25, Math.max(0.8, 1 + (v - 1) * 0.5))
    );
  }

  return {
    curves,
    saturation,
    tint,
    stats: {
      pixels: n,
      blackPoint: [r1, g1, b1].map((v) => Number(v.toFixed(3))),
      midPoint: [r50, g50, b50].map((v) => Number(v.toFixed(3))),
      whitePoint: [r99, g99, b99].map((v) => Number(v.toFixed(3))),
      meanSaturation: Number(meanSat.toFixed(3)),
    },
  };
}

function applyLook(look, r, g, b) {
  let R = look.curves.r(r);
  let G = look.curves.g(g);
  let B = look.curves.b(b);
  R = Math.min(1, Math.max(0, R * look.tint[0]));
  G = Math.min(1, Math.max(0, G * look.tint[1]));
  B = Math.min(1, Math.max(0, B * look.tint[2]));
  // Saturation around Rec.709 luma.
  const luma = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const s = look.saturation;
  R = Math.min(1, Math.max(0, luma + (R - luma) * s));
  G = Math.min(1, Math.max(0, luma + (G - luma) * s));
  B = Math.min(1, Math.max(0, luma + (B - luma) * s));
  return [R, G, B];
}

/**
 * Bake a look into a .cube file.
 * @param {object} look from analyzeLook()
 * @param {string} filePath destination .cube path
 * @param {{size?: number, title?: string}} [opts]
 * @returns {string} filePath
 */
export function writeCubeFile(look, filePath, { size = 33, title = 'Drop AI reference look' } = {}) {
  if (!Number.isInteger(size) || size < 2 || size > 64) {
    throw new Error('cube size must be an integer 2..64');
  }
  const lines = [];
  lines.push(`TITLE "${String(title).replace(/"/g, "'")}"`);
  lines.push('');
  lines.push(`LUT_3D_SIZE ${size}`);
  lines.push('');
  const step = 1 / (size - 1);
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const [R, G, B] = applyLook(look, ri * step, gi * step, bi * step);
        lines.push(`${R.toFixed(6)} ${G.toFixed(6)} ${B.toFixed(6)}`);
      }
    }
  }
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return filePath;
}

// Exported for unit tests.
export { applyLook };

/**
 * Bake a look into a flat Float32Array lattice (size^3 x RGB), suitable for
 * embedding in a .drop bundle. Ordering matches writeCubeFile: B outer, G
 * middle, R inner.
 */
export function bakeLutLattice(look, size = 33) {
  if (!Number.isInteger(size) || size < 2 || size > 64) {
    throw new Error('cube size must be an integer 2..64');
  }
  const lattice = new Float32Array(size * size * size * 3);
  const step = 1 / (size - 1);
  let o = 0;
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const [R, G, B] = applyLook(look, ri * step, gi * step, bi * step);
        lattice[o++] = R;
        lattice[o++] = G;
        lattice[o++] = B;
      }
    }
  }
  return lattice;
}

/**
 * Write a .cube file from a baked lattice (as produced by bakeLutLattice).
 */
export function writeCubeFromLattice(lattice, size, filePath, { title = 'Drop AI reference look' } = {}) {
  if (!(lattice instanceof Float32Array) || lattice.length !== size * size * size * 3) {
    throw new Error('lattice size mismatch');
  }
  const lines = [];
  lines.push(`TITLE "${String(title).replace(/"/g, "'")}"`);
  lines.push('');
  lines.push(`LUT_3D_SIZE ${size}`);
  lines.push('');
  for (let i = 0; i < lattice.length; i += 3) {
    lines.push(`${lattice[i].toFixed(6)} ${lattice[i + 1].toFixed(6)} ${lattice[i + 2].toFixed(6)}`);
  }
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
  return filePath;
}

/** Encode a Float32Array lattice as base64 for embedding in a .drop file. */
export function latticeToBase64(lattice) {
  return Buffer.from(lattice.buffer, lattice.byteOffset, lattice.byteLength).toString('base64');
}

/** Decode a base64 lattice back to Float32Array. */
export function latticeFromBase64(b64, size) {
  const buf = Buffer.from(b64, 'base64');
  const lattice = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  if (lattice.length !== size * size * size * 3) throw new Error('lattice size mismatch');
  return lattice;
}
