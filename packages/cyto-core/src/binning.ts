import { forwardTransformValue, transformColumn } from './transforms.js';
import type { TransformSpec } from './types.js';

export type ColormapName = 'viridis' | 'turbo' | 'plasma' | 'magma' | 'jet';

export interface Bin2DResult {
  width: number;
  height: number;
  /** Row-major (row = y from bottom 0 to height-1, col = x from 0 to width-1) */
  counts: Uint32Array;
  maxCount: number;
  totalPlotted: number;
  xRange: [number, number];
  yRange: [number, number];
}

export interface Bin2DOptions {
  bins?: number;
  width?: number;
  height?: number;
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
  xRange?: [number, number];
  yRange?: [number, number];
}

function normalizeAxisRange(min: number, max: number): [number, number] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return [0, 1];
  }
  let lo = min;
  let hi = max;
  if (lo > hi) {
    const tmp = lo;
    lo = hi;
    hi = tmp;
  }
  if (!(hi > lo)) {
    const pad = Math.max(0.5, Math.abs(lo) * 1e-3);
    return [lo - pad, hi + pad];
  }
  return [lo, hi];
}

const MAX_HIST_BINS = 4096;

function clampBins(raw: number | undefined, fallback = 256): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(MAX_HIST_BINS, Math.floor(raw)));
}

/**
 * Ultra-fast 2D density histogram binning directly from columnar Float32Array buffers
 * and optional Uint8Array event mask.
 */
export function bin2D(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null = null,
  options: Bin2DOptions = {},
): Bin2DResult {
  const width = clampBins(options.width ?? options.bins, 256);
  const height = clampBins(options.height ?? options.bins, 256);
  const baseN = Math.min(xCol.length, yCol.length);
  const n = mask ? Math.min(baseN, mask.length) : baseN;

  const tx = options.xTransform ? transformColumn(xCol, options.xTransform) : xCol;
  const ty = options.yTransform ? transformColumn(yCol, options.yTransform) : yCol;

  let xMin = 0;
  let xMax = 1;
  let yMin = 0;
  let yMax = 1;
  let needAutoX = false;
  let needAutoY = false;

  if (options.xRange) {
    [xMin, xMax] = normalizeAxisRange(options.xRange[0], options.xRange[1]);
  } else if (options.xTransform && options.xTransform.type !== 'arcsinh') {
    xMin = 0;
    xMax = 1;
  } else if (
    options.xTransform?.type === 'arcsinh' &&
    options.xTransform.min !== undefined &&
    options.xTransform.max !== undefined &&
    options.xTransform.max !== options.xTransform.min
  ) {
    xMin = 0;
    xMax = 1;
  } else {
    needAutoX = true;
  }

  if (options.yRange) {
    [yMin, yMax] = normalizeAxisRange(options.yRange[0], options.yRange[1]);
  } else if (options.yTransform && options.yTransform.type !== 'arcsinh') {
    yMin = 0;
    yMax = 1;
  } else if (
    options.yTransform?.type === 'arcsinh' &&
    options.yTransform.min !== undefined &&
    options.yTransform.max !== undefined &&
    options.yTransform.max !== options.yTransform.min
  ) {
    yMin = 0;
    yMax = 1;
  } else {
    needAutoY = true;
  }

  // Pairwise finite auto-range so a single-axis NaN/Infinity event cannot stretch the partner axis
  if (needAutoX || needAutoY) {
    let axMin = Infinity;
    let axMax = -Infinity;
    let ayMin = Infinity;
    let ayMax = -Infinity;
    for (let i = 0; i < n; i++) {
      if (mask && !mask[i]) continue;
      const vx = tx[i];
      const vy = ty[i];
      if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;
      if (needAutoX) {
        if (vx < axMin) axMin = vx;
        if (vx > axMax) axMax = vx;
      }
      if (needAutoY) {
        if (vy < ayMin) ayMin = vy;
        if (vy > ayMax) ayMax = vy;
      }
    }
    if (needAutoX) [xMin, xMax] = normalizeAxisRange(axMin, axMax);
    if (needAutoY) [yMin, yMax] = normalizeAxisRange(ayMin, ayMax);
  }

  const counts = new Uint32Array(width * height);
  const xSpan = xMax - xMin;
  const ySpan = yMax - yMin;
  const xFiniteSpan = Number.isFinite(xSpan) && xSpan > 0;
  const yFiniteSpan = Number.isFinite(ySpan) && ySpan > 0;
  const xScale = xFiniteSpan ? width / xSpan : width / (xMax * 0.5 - xMin * 0.5);
  const yScale = yFiniteSpan ? height / ySpan : height / (yMax * 0.5 - yMin * 0.5);
  const wMax = width - 1;
  const hMax = height - 1;
  let maxCount = 0;
  let totalPlotted = 0;

  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    const vx = tx[i];
    const vy = ty[i];
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;

    let bx = xFiniteSpan
      ? Math.floor((vx - xMin) * xScale)
      : Math.floor((vx * 0.5 - xMin * 0.5) * xScale);
    let by = yFiniteSpan
      ? Math.floor((vy - yMin) * yScale)
      : Math.floor((vy * 0.5 - yMin * 0.5) * yScale);
    if (bx < 0) bx = 0;
    else if (bx > wMax) bx = wMax;
    if (by < 0) by = 0;
    else if (by > hMax) by = hMax;

    const idx = by * width + bx;
    const next = ++counts[idx];
    if (next > maxCount) maxCount = next;
    totalPlotted++;
  }

  return {
    width,
    height,
    counts,
    maxCount,
    totalPlotted,
    xRange: [xMin, xMax],
    yRange: [yMin, yMax],
  };
}

/** Separable zero-padded 2D Gaussian blur for KDE contour and zebra plots (avoids edge/corner inflation). */
export function smoothGrid2D(
  counts: Uint32Array | Float32Array,
  width: number,
  height: number,
  sigma = 1.6,
): Float32Array {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return new Float32Array(0);
  }
  const w = Math.floor(width);
  const h = Math.floor(height);
  const total = w * h;
  if (!Number.isFinite(sigma) || sigma <= 0) {
    const out = new Float32Array(total);
    const len = Math.min(total, counts.length);
    for (let i = 0; i < len; i++) {
      const v = counts[i];
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }
  const radius = Math.max(1, Math.min(Math.max(w, h), Math.ceil(sigma * 2.5)));
  const kernel = new Float32Array(2 * radius + 1);
  let kSum = 0;
  for (let i = -radius; i <= radius; i++) {
    const wgt = Math.exp(-0.5 * (i / sigma) ** 2);
    kernel[i + radius] = wgt;
    kSum += wgt;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;

  const tmp = new Float32Array(total);
  const out = new Float32Array(total);
  const srcLen = counts.length;

  // Horizontal pass (zero-padded at boundaries to avoid edge/corner density inflation)
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      const kStart = Math.max(-radius, -x);
      const kEnd = Math.min(radius, w - 1 - x);
      for (let k = kStart; k <= kEnd; k++) {
        const idx = rowOff + x + k;
        const v = idx < srcLen ? counts[idx] : 0;
        if (Number.isFinite(v)) {
          acc += v * kernel[k + radius];
        }
      }
      tmp[rowOff + x] = acc;
    }
  }

  // Vertical pass (zero-padded at boundaries)
  for (let y = 0; y < h; y++) {
    const kStart = Math.max(-radius, -y);
    const kEnd = Math.min(radius, h - 1 - y);
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = kStart; k <= kEnd; k++) {
        acc += tmp[(y + k) * w + x] * kernel[k + radius];
      }
      out[y * w + x] = acc;
    }
  }

  return out;
}

export interface ContourLevelSegments {
  level: number;
  quantile: number;
  /** Line segments in normalized [0, 1] x [0, 1] coordinates: [x1, y1, x2, y2] */
  segments: Array<[number, number, number, number]>;
}

/**
 * Marching-squares iso-contour extraction from a 2D smoothed density grid.
 * Aligns grid nodes with bin2D cell centers ((x + 0.5)/W, (y + 0.5)/H) and uses
 * the bilinear asymptotic decider for saddle cases (5 and 10).
 */
export function extractContourLevels(
  density: Float32Array,
  width: number,
  height: number,
  quantiles: readonly number[] = [0.1, 0.25, 0.45, 0.65, 0.85],
  options?: { mode?: 'peak' | 'probability' },
): ContourLevelSegments[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) return [];
  const w = Math.floor(width);
  const h = Math.floor(height);
  const limit = Math.min(density.length, w * h);
  let maxVal = 0;
  for (let i = 0; i < limit; i++) {
    const v = density[i];
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(maxVal) || maxVal <= 0) return [];

  const mode = options?.mode ?? 'peak';
  let sortedPos: Float64Array | null = null;
  let totalMass = 0;
  if (mode === 'probability') {
    const posVals: number[] = [];
    for (let i = 0; i < limit; i++) {
      const v = density[i];
      if (Number.isFinite(v) && v > 0) {
        posVals.push(v);
        totalMass += v;
      }
    }
    posVals.sort((a, b) => b - a);
    sortedPos = Float64Array.from(posVals);
  }

  const results: ContourLevelSegments[] = [];
  const invW = 1 / w;
  const invH = 1 / h;

  const interp = (a: number, b: number, level: number): number => {
    const d = b - a;
    if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return 0.5;
    const t = (level - a) / d;
    if (!Number.isFinite(t)) return 0.5;
    return Math.max(0, Math.min(1, t));
  };

  for (const q of quantiles) {
    if (!Number.isFinite(q) || q <= 0 || q >= 1) continue;
    let level: number;
    if (mode === 'probability' && sortedPos && sortedPos.length > 0 && totalMass > 0) {
      const targetMass = (1 - q) * totalMass;
      let acc = 0;
      level = sortedPos[sortedPos.length - 1];
      for (let i = 0; i < sortedPos.length; i++) {
        acc += sortedPos[i];
        if (acc >= targetMass) {
          level = sortedPos[i];
          break;
        }
      }
    } else {
      level = maxVal * Math.pow(q, 2.2);
    }
    if (!Number.isFinite(level) || level <= 0) continue;
    const segments: Array<[number, number, number, number]> = [];

    for (let y = 0; y < h - 1; y++) {
      const r0 = y * w;
      const r1 = (y + 1) * w;
      if (r1 + w - 1 >= density.length) break;
      for (let x = 0; x < w - 1; x++) {
        const v00 = density[r0 + x];
        const v10 = density[r0 + x + 1];
        const v11 = density[r1 + x + 1];
        const v01 = density[r1 + x];
        if (
          !Number.isFinite(v00) ||
          !Number.isFinite(v10) ||
          !Number.isFinite(v11) ||
          !Number.isFinite(v01)
        ) {
          continue;
        }

        const mask =
          (v00 >= level ? 1 : 0) |
          (v10 >= level ? 2 : 0) |
          (v11 >= level ? 4 : 0) |
          (v01 >= level ? 8 : 0);

        if (mask === 0 || mask === 15) continue;

        // Edge crossing points aligned with bin2D bin centers ((x + 0.5)/W, (y + 0.5)/H)
        const p0: [number, number] = [(x + 0.5 + interp(v00, v10, level)) * invW, (y + 0.5) * invH];
        const p1: [number, number] = [(x + 1.5) * invW, (y + 0.5 + interp(v10, v11, level)) * invH];
        const p2: [number, number] = [(x + 0.5 + interp(v01, v11, level)) * invW, (y + 1.5) * invH];
        const p3: [number, number] = [(x + 0.5) * invW, (y + 0.5 + interp(v00, v01, level)) * invH];

        const addSeg = (a: [number, number], b: [number, number]) => {
          segments.push([a[0], a[1], b[0], b[1]]);
        };

        switch (mask) {
          case 1:
          case 14:
            addSeg(p3, p0);
            break;
          case 2:
          case 13:
            addSeg(p0, p1);
            break;
          case 3:
          case 12:
            addSeg(p3, p1);
            break;
          case 4:
          case 11:
            addSeg(p1, p2);
            break;
          case 5: {
            // Asymptotic decider: separate diagonal high corners (v00, v11) when saddle < level
            const denom = v00 + v11 - v10 - v01;
            const saddle =
              Math.abs(denom) > 1e-12
                ? (v00 * v11 - v10 * v01) / denom
                : 0.25 * (v00 + v10 + v11 + v01);
            if (saddle >= level) {
              addSeg(p3, p2);
              addSeg(p0, p1);
            } else {
              addSeg(p3, p0);
              addSeg(p1, p2);
            }
            break;
          }
          case 6:
          case 9:
            addSeg(p0, p2);
            break;
          case 7:
          case 8:
            addSeg(p3, p2);
            break;
          case 10: {
            // Asymptotic decider: separate diagonal high corners (v10, v01) when saddle < level
            const denom = v00 + v11 - v10 - v01;
            const saddle =
              Math.abs(denom) > 1e-12
                ? (v00 * v11 - v10 * v01) / denom
                : 0.25 * (v00 + v10 + v11 + v01);
            if (saddle >= level) {
              addSeg(p3, p0);
              addSeg(p1, p2);
            } else {
              addSeg(p3, p2);
              addSeg(p0, p1);
            }
            break;
          }
        }
      }
    }

    results.push({ level, quantile: q, segments });
  }

  return results;
}

export interface Bin1DResult {
  bins: number;
  counts: Uint32Array;
  kde: Float32Array;
  maxCount: number;
  maxKde: number;
  range: [number, number];
  edges: Float32Array;
}

/**
 * Fast 1D histogram + Gaussian KDE smoothing for histograms and ridge plots.
 */
export function bin1D(
  col: Float32Array,
  mask: Uint8Array | null = null,
  options: {
    bins?: number;
    transform?: TransformSpec;
    range?: [number, number];
    kdeSigma?: number;
  } = {},
): Bin1DResult {
  const bins = clampBins(options.bins, 256);
  const n = mask ? Math.min(col.length, mask.length) : col.length;
  const tCol = options.transform ? transformColumn(col, options.transform) : col;

  let min: number;
  let max: number;
  if (options.range) {
    [min, max] = normalizeAxisRange(options.range[0], options.range[1]);
  } else if (options.transform && options.transform.type !== 'arcsinh') {
    min = 0;
    max = 1;
  } else if (
    options.transform?.type === 'arcsinh' &&
    options.transform.min !== undefined &&
    options.transform.max !== undefined &&
    options.transform.max !== options.transform.min
  ) {
    min = 0;
    max = 1;
  } else {
    min = Infinity;
    max = -Infinity;
    for (let i = 0; i < n; i++) {
      if (mask && !mask[i]) continue;
      const v = tCol[i];
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    [min, max] = normalizeAxisRange(min, max);
  }

  const counts = new Uint32Array(bins);
  const span = max - min;
  const finiteSpan = Number.isFinite(span) && span > 0;
  const scale = finiteSpan ? bins / span : bins / (max * 0.5 - min * 0.5);
  const maxIdx = bins - 1;
  let maxCount = 0;

  for (let i = 0; i < n; i++) {
    if (mask && !mask[i]) continue;
    const v = tCol[i];
    if (!Number.isFinite(v)) continue;
    let b = finiteSpan
      ? Math.floor((v - min) * scale)
      : Math.floor((v * 0.5 - min * 0.5) * scale);
    if (b < 0) b = 0;
    else if (b > maxIdx) b = maxIdx;
    const c = ++counts[b];
    if (c > maxCount) maxCount = c;
  }

  // Smooth 1D KDE via zero-padded Gaussian kernel (avoids edge-clamping density inflation)
  const sigma = options.kdeSigma ?? Math.max(1.2, bins / 64);
  const kde = new Float32Array(bins);
  let maxKde = 0;
  if (!Number.isFinite(sigma) || sigma <= 0) {
    for (let i = 0; i < bins; i++) kde[i] = counts[i];
    maxKde = maxCount;
  } else {
    const radius = Math.max(1, Math.min(bins, Math.ceil(sigma * 3)));
    const kernel = new Float32Array(2 * radius + 1);
    let kSum = 0;
    for (let k = -radius; k <= radius; k++) {
      const w = Math.exp(-0.5 * (k / sigma) ** 2);
      kernel[k + radius] = w;
      kSum += w;
    }
    for (let k = 0; k < kernel.length; k++) kernel[k] /= kSum;

    for (let i = 0; i < bins; i++) {
      let acc = 0;
      const kStart = Math.max(-radius, -i);
      const kEnd = Math.min(radius, maxIdx - i);
      for (let k = kStart; k <= kEnd; k++) {
        acc += counts[i + k] * kernel[k + radius];
      }
      kde[i] = acc;
      if (acc > maxKde) maxKde = acc;
    }
  }

  const edges = new Float32Array(bins + 1);
  const step = (max - min) / bins;
  for (let i = 0; i <= bins; i++) {
    edges[i] = min + i * step;
  }

  return { bins, counts, kde, maxCount, maxKde, range: [min, max], edges };
}

const COLORMAP_STOPS: Record<ColormapName, Array<[number, number, number, number]>> = {
  viridis: [
    [0.0, 68, 1, 84],
    [0.25, 59, 82, 139],
    [0.5, 33, 145, 140],
    [0.75, 94, 201, 98],
    [1.0, 253, 231, 37],
  ],
  turbo: [
    [0.0, 48, 18, 59],
    [0.2, 65, 118, 240],
    [0.4, 27, 208, 213],
    [0.6, 162, 252, 60],
    [0.8, 251, 126, 33],
    [1.0, 122, 4, 3],
  ],
  plasma: [
    [0.0, 13, 8, 135],
    [0.25, 126, 3, 168],
    [0.5, 204, 71, 120],
    [0.75, 248, 149, 64],
    [1.0, 240, 249, 33],
  ],
  magma: [
    [0.0, 0, 0, 4],
    [0.25, 81, 18, 124],
    [0.5, 183, 55, 121],
    [0.75, 252, 137, 97],
    [1.0, 252, 253, 191],
  ],
  jet: [
    [0.0, 0, 0, 131],
    [0.25, 0, 128, 255],
    [0.5, 64, 255, 191],
    [0.75, 255, 160, 0],
    [1.0, 160, 0, 0],
  ],
};

/** Sample RGB [0..255, 0..255, 0..255] from a named scientific colormap at t in [0, 1]. */
export function sampleColormap(name: ColormapName, t: number): [number, number, number] {
  const clamped = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : t === Infinity ? 1 : 0;
  const stops = COLORMAP_STOPS[name] ?? COLORMAP_STOPS.viridis;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (clamped >= a[0] && clamped <= b[0]) {
      const f = (clamped - a[0]) / Math.max(1e-9, b[0] - a[0]);
      return [
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
        Math.round(a[3] + (b[3] - a[3]) * f),
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}

/** Build a 256-entry RGB lookup table (Uint8Array of length 768). */
export function buildColormapLut(name: ColormapName): Uint8Array {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleColormap(name, i / 255);
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
}

export { forwardTransformValue };
