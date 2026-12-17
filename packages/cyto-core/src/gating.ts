import { matchMarkerOntology, type GatingTemplatePack } from '@flowcyto/cyto-data';
import { bin1D } from './binning.js';
import {
  defaultTransformForChannel,
  forwardTransformValue,
  inverseTransformValue,
  transformColumn,
} from './transforms.js';
import type {
  ChannelMeta,
  FcsDataset,
  FmoValidationResult,
  GateNode,
  ProposedGate,
  TransformSpec,
} from './types.js';

export interface GateEvaluationResult {
  order: string[];
  masks: Map<string, Uint8Array>;
  counts: Map<string, number>;
}

const COMP_PREFIX_RE = /^(?:FJComp-|Comp-|Unmixed-)/i;

function stripCompPrefix(name: string): string {
  return name.trim().replace(COMP_PREFIX_RE, '');
}

/** Resolve a channel name/stain/ontology alias to its 0-based column index in a dataset. */
export function resolveChannelIndex(dataset: FcsDataset, query: string): number {
  if (!query || !query.trim()) return -1;
  const trimmed = query.trim();

  const exact = dataset.channels.findIndex(
    (c) =>
      c.name === trimmed ||
      (c.stain.length > 0 && c.stain === trimmed) ||
      c.label === trimmed,
  );
  if (exact >= 0) return exact;

  const stripped = stripCompPrefix(trimmed);
  if (stripped && stripped !== trimmed) {
    const exactStripped = dataset.channels.findIndex(
      (c) =>
        c.name === stripped ||
        stripCompPrefix(c.name) === stripped ||
        (c.stain.length > 0 && c.stain === stripped) ||
        c.label === stripped,
    );
    if (exactStripped >= 0) return exactStripped;
  }

  const norm = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  const strippedNorm = stripped.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm.length > 0) {
    const ci = dataset.channels.findIndex((c) => {
      const cNameNorm = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const cNameStrippedNorm = stripCompPrefix(c.name).toLowerCase().replace(/[^a-z0-9]/g, '');
      const cStainNorm = c.stain.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      return (
        cNameNorm === norm ||
        (strippedNorm.length > 0 &&
          (cNameNorm === strippedNorm || cNameStrippedNorm === strippedNorm)) ||
        (cStainNorm.length > 0 &&
          (cStainNorm === norm || (strippedNorm.length > 0 && cStainNorm === strippedNorm)))
      );
    });
    if (ci >= 0) return ci;
  }

  // Ontology fallback (try both raw query and prefix-stripped query)
  const targetOnt =
    matchMarkerOntology(trimmed) ?? (stripped !== trimmed ? matchMarkerOntology(stripped) : undefined);
  if (targetOnt) {
    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      const ont =
        (ch.stain ? matchMarkerOntology(ch.stain) : undefined) ??
        matchMarkerOntology(ch.name) ??
        matchMarkerOntology(stripCompPrefix(ch.name));
      if (ont && ont.id === targetOnt.id) return i;
    }
  }
  return -1;
}

/** Topological sort of GateNode DAG with explicit duplicate-ID and cycle detection. */
export function topologicalSortGates(gates: readonly GateNode[]): GateNode[] {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    if (byId.has(g.id)) {
      throw new Error(`Duplicate gate ID "${g.id}" in gating DAG`);
    }
    byId.set(g.id, g);
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const order: GateNode[] = [];

  const visit = (g: GateNode) => {
    const st = state.get(g.id) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      throw new Error(`Cycle detected in gating DAG involving gate "${g.id}"`);
    }
    state.set(g.id, 1);

    if (g.parentId && byId.has(g.parentId)) {
      visit(byId.get(g.parentId)!);
    }
    if (g.type === 'boolean') {
      for (const ref of g.refs) {
        if (byId.has(ref)) visit(byId.get(ref)!);
      }
    }

    state.set(g.id, 2);
    order.push(g);
  };

  for (const g of gates) visit(g);
  return order;
}

/** Fast point-in-polygon ray casting with bounding box pre-filter. */
function pointInPolygon(
  x: number,
  y: number,
  vx: Float64Array,
  vy: Float64Array,
  nVerts: number,
): boolean {
  let inside = false;
  for (let i = 0, j = nVerts - 1; i < nVerts; j = i++) {
    const xi = vx[i];
    const yi = vy[i];
    const xj = vx[j];
    const yj = vy[j];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function evaluateSingleGate(
  n: number,
  gate: GateNode,
  parentMask: Uint8Array | null,
  masks: Map<string, Uint8Array>,
  getColumn: (
    channelName: string,
    space: 'display' | 'raw',
    explicitTransform?: TransformSpec,
  ) => Float32Array,
): { mask: Uint8Array; count: number } {
  const out = new Uint8Array(n);
  let count = 0;
  const space = gate.coordinateSpace ?? 'display';

  if (gate.type === 'boolean') {
    const refMasks = gate.refs.map((r) => {
      const m = masks.get(r);
      if (!m) {
        throw new Error(`Boolean gate "${gate.id}" references unknown gate "${r}"`);
      }
      return m;
    });
    if (gate.op === 'AND') {
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        let ok = 1;
        for (let r = 0; r < refMasks.length; r++) {
          if (refMasks[r][i] === 0) {
            ok = 0;
            break;
          }
        }
        if (ok) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.op === 'OR') {
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        let ok = 0;
        for (let r = 0; r < refMasks.length; r++) {
          if (refMasks[r][i] !== 0) {
            ok = 1;
            break;
          }
        }
        if (ok) {
          out[i] = 1;
          count++;
        }
      }
    } else {
      // NOT (exclude union of refs, constrained to parent)
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        let inAny = 0;
        for (let r = 0; r < refMasks.length; r++) {
          if (refMasks[r][i] !== 0) {
            inAny = 1;
            break;
          }
        }
        if (!inAny) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'range') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform);
    const lo = Math.min(gate.min, gate.max);
    const hi = Math.max(gate.min, gate.max);
    if (!Number.isNaN(lo) && !Number.isNaN(hi)) {
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        if (Number.isNaN(x)) continue;
        if (x >= lo && x <= hi) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'rectangle') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform);
    const xLo = Math.min(gate.xMin, gate.xMax);
    const xHi = Math.max(gate.xMin, gate.xMax);
    const yLo = Math.min(gate.yMin, gate.yMax);
    const yHi = Math.max(gate.yMin, gate.yMax);
    if (
      !Number.isNaN(xLo) &&
      !Number.isNaN(xHi) &&
      !Number.isNaN(yLo) &&
      !Number.isNaN(yHi)
    ) {
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        if (x >= xLo && x <= xHi && y >= yLo && y <= yHi) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'polygon') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform);
    const nv = gate.vertices.length;
    if (nv >= 3) {
      const vx = new Float64Array(nv);
      const vy = new Float64Array(nv);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let validVerts = true;
      for (let k = 0; k < nv; k++) {
        const px = gate.vertices[k][0];
        const py = gate.vertices[k][1];
        if (!Number.isFinite(px) || !Number.isFinite(py)) {
          validVerts = false;
          break;
        }
        vx[k] = px;
        vy[k] = py;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (validVerts) {
        for (let i = 0; i < n; i++) {
          if (parentMask && parentMask[i] === 0) continue;
          const x = xCol[i];
          const y = yCol[i];
          if (!(x >= minX && x <= maxX && y >= minY && y <= maxY)) continue;
          if (pointInPolygon(x, y, vx, vy, nv)) {
            out[i] = 1;
            count++;
          }
        }
      }
    }
  } else if (gate.type === 'ellipse') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform);
    if (
      Number.isFinite(gate.cx) &&
      Number.isFinite(gate.cy) &&
      Number.isFinite(gate.angleRad) &&
      Number.isFinite(gate.rx) &&
      Number.isFinite(gate.ry) &&
      gate.rx > 0 &&
      gate.ry > 0
    ) {
      const cos = Math.cos(gate.angleRad);
      const sin = Math.sin(gate.angleRad);
      const invRx = 1 / gate.rx;
      const invRy = 1 / gate.ry;
      const cx = gate.cx;
      const cy = gate.cy;

      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        const dx = x - cx;
        const dy = y - cy;
        const u = (dx * cos + dy * sin) * invRx;
        const v = (-dx * sin + dy * cos) * invRy;
        if (u * u + v * v <= 1.0) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'quadrant') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform);
    const cx = gate.cx;
    const cy = gate.cy;
    const reg = gate.region ?? 'Q2';
    if (!Number.isNaN(cx) && !Number.isNaN(cy)) {
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        const match =
          reg === 'Q1'
            ? x < cx && y >= cy
            : reg === 'Q2'
              ? x >= cx && y >= cy
              : reg === 'Q3'
                ? x >= cx && y < cy
                : x < cx && y < cy;
        if (match) {
          out[i] = 1;
          count++;
        }
      }
    }
  }

  return { mask: out, count };
}

function createColumnAccessor(
  dataset: FcsDataset,
  transforms?: Record<string, TransformSpec>,
): (channelName: string, space: 'display' | 'raw', explicitTransform?: TransformSpec) => Float32Array {
  const txCache = new Map<string, Float32Array>();
  return (
    channelName: string,
    space: 'display' | 'raw',
    explicitTransform?: TransformSpec,
  ): Float32Array => {
    const idx = resolveChannelIndex(dataset, channelName);
    if (idx < 0) {
      throw new Error(`Channel "${channelName}" not found in dataset "${dataset.sampleName}"`);
    }
    const rawCol = dataset.columns[idx];
    if (space === 'raw') return rawCol;

    const ch: ChannelMeta = dataset.channels[idx];
    const tx =
      explicitTransform ??
      transforms?.[ch.name] ??
      transforms?.[channelName] ??
      defaultTransformForChannel(ch, dataset.modality);
    const cacheKey = `${idx}:${JSON.stringify(tx)}`;
    let cached = txCache.get(cacheKey);
    if (!cached) {
      cached = transformColumn(rawCol, tx);
      txCache.set(cacheKey, cached);
    }
    return cached;
  };
}

/**
 * Evaluate a complete hierarchical gating DAG against a columnar FcsDataset.
 * Uses transformed Float32Array column caching and compact Uint8Array event masks.
 */
export function evaluateGateDag(
  dataset: FcsDataset,
  gates: readonly GateNode[],
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
  } = {},
): GateEvaluationResult {
  const n = dataset.eventCount;
  const sorted = topologicalSortGates(gates);
  const masks = new Map<string, Uint8Array>();
  const counts = new Map<string, number>();

  const rootMask = options.rootMask ?? null;
  let rootCount = n;
  if (rootMask) {
    rootCount = 0;
    for (let i = 0; i < n; i++) if (rootMask[i]) rootCount++;
  }
  counts.set('root', rootCount);

  const getColumn = createColumnAccessor(dataset, options.transforms);

  for (const gate of sorted) {
    let parentMask: Uint8Array | null;
    if (!gate.parentId || gate.parentId === 'root') {
      parentMask = rootMask;
    } else {
      const resolved = masks.get(gate.parentId);
      if (!resolved) {
        throw new Error(`Gate "${gate.id}" references unknown parent gate "${gate.parentId}"`);
      }
      parentMask = resolved;
    }
    const { mask, count } = evaluateSingleGate(n, gate, parentMask, masks, getColumn);
    masks.set(gate.id, mask);
    counts.set(gate.id, count);
  }

  return {
    order: sorted.map((g) => g.id),
    masks,
    counts,
  };
}

export interface BimodalSplit {
  threshold: number;
  separation: number;
  lowPeak: number;
  highPeak: number;
  valleyDepth: number;
  lowFraction: number;
  highFraction: number;
  isBimodal: boolean;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

function quantileSorted(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0.5;
  const pos = clamp01(q) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function collectTransformedSorted(
  col: Float32Array,
  mask: Uint8Array | null,
  tx: TransformSpec,
): Float32Array {
  const txCol = transformColumn(col, tx);
  let count = 0;
  for (let i = 0; i < txCol.length; i++) {
    if (!mask || mask[i]) {
      const v = txCol[i];
      if (Number.isFinite(v)) count++;
    }
  }
  const out = new Float32Array(count);
  let k = 0;
  for (let i = 0; i < txCol.length; i++) {
    if (!mask || mask[i]) {
      const v = txCol[i];
      if (Number.isFinite(v)) out[k++] = clamp01(v);
    }
  }
  out.sort();
  return out;
}

/** Find a bimodal valley / Otsu threshold in [0, 1] display space for a transformed column. */
export function detectBimodalThreshold(
  col: Float32Array,
  mask: Uint8Array | null,
  tx: TransformSpec,
): BimodalSplit {
  const h = bin1D(col, mask, { bins: 128, transform: tx, range: [0, 1], kdeSigma: 2.2 });
  const kde = h.kde;

  // Otsu variance split on 1D KDE
  let total = 0;
  let sumAll = 0;
  for (let i = 0; i < kde.length; i++) {
    total += kde[i];
    sumAll += i * kde[i];
  }
  if (total <= 0) {
    return {
      threshold: 0.5,
      separation: 0,
      lowPeak: 0.2,
      highPeak: 0.7,
      valleyDepth: 0,
      lowFraction: 0.5,
      highFraction: 0.5,
      isBimodal: false,
    };
  }

  let wB = 0;
  let sumB = 0;
  let bestBin = 64;
  let maxBetween = -1;
  let bestMB = 30;
  let bestMF = 90;

  // Pre-accumulate lower edge bins 0..5 into background class before Otsu split scan
  const startBin = Math.min(6, kde.length);
  for (let i = 0; i < startBin; i++) {
    wB += kde[i];
    sumB += i * kde[i];
  }

  for (let i = startBin; i < kde.length - 6; i++) {
    wB += kde[i];
    sumB += i * kde[i];
    if (wB <= 0) continue;
    const wF = total - wB;
    if (wF <= 0) break;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = (wB / total) * (wF / total) * (mB - mF) ** 2;
    if (between > maxBetween) {
      maxBetween = between;
      bestBin = i;
      bestMB = mB;
      bestMF = mF;
    }
  }

  // Locate actual mode peaks on each side of the Otsu split
  let lowModeBin = Math.max(0, Math.min(kde.length - 1, Math.round(bestMB)));
  let lowModeVal = -1;
  for (let i = 0; i <= bestBin; i++) {
    if (kde[i] > lowModeVal) {
      lowModeVal = kde[i];
      lowModeBin = i;
    }
  }
  let highModeBin = Math.max(0, Math.min(kde.length - 1, Math.round(bestMF)));
  let highModeVal = -1;
  for (let i = bestBin; i < kde.length; i++) {
    if (kde[i] > highModeVal) {
      highModeVal = kde[i];
      highModeBin = i;
    }
  }

  // Refine to deepest local valley between lowModeBin and highModeBin
  const left = Math.max(2, Math.min(lowModeBin, Math.floor(bestMB)));
  const right = Math.min(kde.length - 3, Math.max(highModeBin, Math.ceil(bestMF)));
  let valleyBin = bestBin;
  let minVal = kde[bestBin];
  for (let i = left; i <= right; i++) {
    if (kde[i] < minVal) {
      minVal = kde[i];
      valleyBin = i;
    }
  }

  let lowMass = 0;
  for (let i = 0; i <= valleyBin; i++) lowMass += kde[i];
  const lowFraction = lowMass / total;
  const highFraction = 1 - lowFraction;

  const threshold = (valleyBin + 0.5) / kde.length;
  const lowPeak = (lowModeBin + 0.5) / kde.length;
  const highPeak = (highModeBin + 0.5) / kde.length;
  const separation = Math.max(0, highPeak - lowPeak);
  const smallerPeak = Math.min(lowModeVal, highModeVal);
  const valleyDepth = smallerPeak > 1e-12 ? clamp01(1 - minVal / smallerPeak) : 0;
  const isBimodal =
    separation >= 0.14 && valleyDepth >= 0.22 && lowFraction >= 0.02 && highFraction >= 0.02;

  return {
    threshold,
    separation,
    lowPeak,
    highPeak,
    valleyDepth,
    lowFraction,
    highFraction,
    isBimodal,
  };
}

/**
 * Data-fitted non-debris scatter polygon for any cell size or instrument voltage.
 * Detects a low-FSC debris valley when present and wraps the true cell envelope on FSC-A/SSC-A.
 */
function fitScatterCellsPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);
  const hX = bin1D(xCol, mask, { bins: 128, transform: xTx, range: [0, 1], kdeSigma: 2.0 });
  const kde = hX.kde;

  // Locate dominant cell mode (prefer non-origin peak if substantial, else global peak for small microbes)
  let globalMax = 0;
  let globalModeBin = 32;
  for (let i = 0; i < kde.length; i++) {
    if (kde[i] > globalMax) {
      globalMax = kde[i];
      globalModeBin = i;
    }
  }
  let cellModeBin = globalModeBin;
  let cellModeVal = globalMax;
  if (globalModeBin < 16) {
    let upperMax = 0;
    let upperBin = globalModeBin;
    for (let i = 16; i < kde.length; i++) {
      if (kde[i] > upperMax) {
        upperMax = kde[i];
        upperBin = i;
      }
    }
    if (upperMax >= globalMax * 0.35) {
      cellModeBin = upperBin;
      cellModeVal = upperMax;
    }
  }

  // Scan strictly left of the main cell mode for a low-FSC debris peak + valley
  let hasLowDebrisPeak = false;
  let debrisValleyX = 0.04;
  let valleyDepth = 0;
  if (cellModeBin >= 24) {
    let minBin = -1;
    let minVal = Infinity;
    const scanStart = 6;
    const scanEnd = Math.min(cellModeBin - 6, 44);
    for (let i = scanStart; i <= scanEnd; i++) {
      if (kde[i] < minVal) {
        minVal = kde[i];
        minBin = i;
      }
    }
    if (minBin > scanStart) {
      let leftPeak = 0;
      for (let i = 0; i < minBin; i++) {
        if (kde[i] > leftPeak) leftPeak = kde[i];
      }
      if (leftPeak > cellModeVal * 0.03 && minVal < leftPeak * 0.72 && minVal < cellModeVal * 0.35) {
        let total = 0;
        let lowMass = 0;
        for (let i = 0; i < kde.length; i++) {
          total += kde[i];
          if (i <= minBin) lowMass += kde[i];
        }
        const lowFrac = total > 0 ? lowMass / total : 0;
        if (lowFrac >= 0.015 && lowFrac <= 0.45) {
          hasLowDebrisPeak = true;
          debrisValleyX = (minBin + 0.5) / kde.length;
          valleyDepth = clamp01(1 - minVal / Math.max(1e-12, leftPeak));
        }
      }
    }
  }

  const allX = collectTransformedSorted(xCol, mask, xTx);
  const xMin = hasLowDebrisPeak
    ? clamp01(Math.max(0.03, Math.min(0.35, debrisValleyX)))
    : clamp01(Math.max(0.02, quantileSorted(allX, 0.015) - 0.015));

  const keptX: number[] = [];
  const keptY: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (x >= xMin) {
      keptX.push(x);
      keptY.push(y);
    }
  }
  if (keptX.length < 20) {
    return {
      vertices: [
        [0.05, 0.02],
        [0.98, 0.02],
        [0.98, 0.96],
        [0.05, 0.96],
      ],
      confidence: 0.72,
      rationale: 'Fallback broad scatter envelope (insufficient events for debris valley fit).',
    };
  }
  const sX = Float32Array.from(keptX).sort();
  const sY = Float32Array.from(keptY).sort();
  const xMax = clamp01(Math.max(xMin + 0.15, quantileSorted(sX, 0.995) + 0.03));
  const yMin = clamp01(Math.max(0.01, quantileSorted(sY, 0.005) - 0.02));
  const yMax = clamp01(Math.max(yMin + 0.15, quantileSorted(sY, 0.995) + 0.04));

  const conf = hasLowDebrisPeak
    ? Number(Math.min(0.97, 0.85 + 0.11 * valleyDepth).toFixed(2))
    : 0.86;
  return {
    vertices: [
      [Number(xMin.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMax.toFixed(4))],
      [Number(xMin.toFixed(4)), Number(yMax.toFixed(4))],
    ],
    confidence: conf,
    rationale: hasLowDebrisPeak
      ? `Data-fitted scatter envelope excluding low-FSC debris below valley x=${xMin.toFixed(2)} (cell envelope x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}]).`
      : `Data-fitted scatter envelope hugging main cell cloud x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}].`,
  };
}

/**
 * Data-fitted diagonal singlet polygon along Area vs Height (FSC-A/FSC-H, SSC-A/SSC-H, PI-A/PI-H).
 * Finds the upper-mode H/A ridge slope and fits a robust upper-tail MAD band so doublets never widen the gate.
 */
function fitSingletDiagonalPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);

  const xs: number[] = [];
  const ys: number[] = [];
  const ratios: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (x > 0.03 && y > 0.01) {
      xs.push(x);
      ys.push(y);
      ratios.push(y / x);
    }
  }

  if (xs.length < 30) {
    return {
      vertices: [
        [0.08, 0.04],
        [0.95, 0.85],
        [0.90, 0.98],
        [0.04, 0.16],
      ],
      confidence: 0.72,
      rationale: 'Fallback diagonal singlet gate (too few events for ridge regression).',
    };
  }

  // Histogram ratios in [0.2, 2.0] to find the dominant singlet ridge slope (upper strong mode)
  const rMin = 0.2;
  const rMax = 2.0;
  const nBins = 120;
  const hist = new Float64Array(nBins);
  for (const r of ratios) {
    if (r < rMin || r > rMax) continue;
    const b = Math.min(nBins - 1, Math.floor(((r - rMin) / (rMax - rMin)) * nBins));
    hist[b] += 1;
  }
  // Light 3-tap smoothing
  const smooth = new Float64Array(nBins);
  let maxH = 0;
  let globalModeBin = Math.floor(nBins * 0.45);
  for (let i = 0; i < nBins; i++) {
    const v =
      (i > 0 ? hist[i - 1] * 0.25 : 0) +
      hist[i] * 0.5 +
      (i < nBins - 1 ? hist[i + 1] * 0.25 : 0);
    smooth[i] = v;
    if (v > maxH) {
      maxH = v;
      globalModeBin = i;
    }
  }
  // Prefer the highest-ratio local peak with at least 35% of max density (singlets have higher H/A than doublets)
  let ridgeBin = globalModeBin;
  for (let i = nBins - 2; i >= 1; i--) {
    if (smooth[i] >= maxH * 0.35 && smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
      ridgeBin = i;
      break;
    }
  }
  const slope = rMin + ((ridgeBin + 0.5) / nBins) * (rMax - rMin);
  const invNorm = 1 / Math.hypot(1, slope);

  // Perpendicular residuals around the singlet ridge
  const res: number[] = [];
  const ridgeX: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const d = (ys[i] - slope * xs[i]) * invNorm;
    if (Math.abs(d) < 0.25) {
      res.push(d);
    }
  }
  res.sort((a, b) => a - b);
  const medD = res.length > 0 ? res[Math.floor(res.length * 0.5)] : 0;
  // Estimate clean singlet spread from upper half (d >= medD) so doublets below the ridge don't inflate width
  const upperAbs: number[] = [];
  for (const d of res) {
    if (d >= medD) upperAbs.push(d - medD);
  }
  upperAbs.sort((a, b) => a - b);
  const madUpper = upperAbs.length > 5 ? upperAbs[Math.floor(upperAbs.length * 0.5)] : 0.015;
  const sigma = 1.4826 * madUpper;
  const halfWidthPerp = Math.max(0.032, Math.min(0.11, 3.5 * sigma));
  const dy = halfWidthPerp * Math.hypot(1, slope);
  const intercept = medD * Math.hypot(1, slope);

  for (let i = 0; i < xs.length; i++) {
    const d = (ys[i] - slope * xs[i]) * invNorm - medD;
    if (Math.abs(d) <= halfWidthPerp * 1.4) ridgeX.push(xs[i]);
  }
  const sRidgeX = Float32Array.from(ridgeX.length >= 10 ? ridgeX : xs).sort();
  const xLo = clamp01(Math.max(0.02, quantileSorted(sRidgeX, 0.004) - 0.02));
  const xHi = clamp01(Math.min(0.99, quantileSorted(sRidgeX, 0.996) + 0.02));

  const yAt = (x: number, delta: number) => clamp01(slope * x + intercept + delta);
  const vertices: Array<[number, number]> = [
    [Number(xLo.toFixed(4)), Number(yAt(xLo, -dy).toFixed(4))],
    [Number(xHi.toFixed(4)), Number(yAt(xHi, -dy).toFixed(4))],
    [Number(xHi.toFixed(4)), Number(yAt(xHi, dy).toFixed(4))],
    [Number(xLo.toFixed(4)), Number(yAt(xLo, dy).toFixed(4))],
  ];

  const tightness = clamp01(1 - sigma / 0.08);
  const confidence = Number((0.86 + 0.1 * tightness).toFixed(2));
  return {
    vertices,
    confidence,
    rationale: `Data-fitted diagonal singlet ridge (H/A slope=${slope.toFixed(2)}, ±${dy.toFixed(3)} band) removing off-diagonal doublets.`,
  };
}

/**
 * Data-fitted lymphocyte low-SSC polygon when SSC-A separates lymphoid vs myeloid/granulocyte populations.
 */
function fitLymphocyteScatterPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);
  const sscSplit = detectBimodalThreshold(yCol, mask, yTx);

  const yCut = sscSplit.isBimodal ? sscSplit.threshold : 0.98;
  const lx: number[] = [];
  const ly: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (y <= yCut) {
      lx.push(x);
      ly.push(y);
    }
  }
  const sX = Float32Array.from(lx.length >= 20 ? lx : []).sort();
  const sY = Float32Array.from(ly.length >= 20 ? ly : []).sort();
  if (sX.length < 20) {
    return {
      vertices: [
        [0.15, 0.02],
        [0.60, 0.02],
        [0.60, 0.30],
        [0.15, 0.30],
      ],
      confidence: 0.78,
      rationale: 'Fallback lymphoid scatter gate.',
    };
  }
  const xMin = clamp01(Math.max(0.02, quantileSorted(sX, 0.008) - 0.02));
  const xMax = clamp01(Math.min(0.98, quantileSorted(sX, 0.992) + 0.03));
  const yMin = clamp01(Math.max(0.01, quantileSorted(sY, 0.005) - 0.015));
  const yMax = sscSplit.isBimodal
    ? clamp01(yCut)
    : clamp01(Math.min(0.98, quantileSorted(sY, 0.995) + 0.02));

  return {
    vertices: [
      [Number(xMin.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMax.toFixed(4))],
      [Number(xMin.toFixed(4)), Number(yMax.toFixed(4))],
    ],
    confidence: sscSplit.isBimodal
      ? Number(Math.min(0.95, 0.84 + 0.1 * sscSplit.valleyDepth).toFixed(2))
      : 0.82,
    rationale: sscSplit.isBimodal
      ? `Data-fitted low-SSC lymphoid cluster separated at SSC valley y=${yMax.toFixed(2)}.`
      : `Unimodal SSC distribution — fitted lymphoid envelope around active cell cloud (y<=${yMax.toFixed(2)}).`,
  };
}

/**
 * Compute the (1 - maxAllowedPct/100) quantile display threshold from an FMO or unstained control.
 * When `parentMask` or `parentGates` + `parentGateId` is supplied, evaluates parent cleanup/lineage
 * gates on the control dataset first so debris, doublets, and dead cells do not bias the cutoff.
 */
function computeControlThreshold(
  control: FcsDataset | undefined,
  channelName: string,
  tx: TransformSpec,
  maxAllowedPct = 1.0,
  options: {
    parentMask?: Uint8Array | null;
    parentGates?: readonly GateNode[];
    parentGateId?: string | null;
    transforms?: Record<string, TransformSpec>;
  } = {},
): number | undefined {
  if (!control) return undefined;
  const idx = resolveChannelIndex(control, channelName);
  if (idx < 0) return undefined;

  let ctrlMask = options.parentMask ?? null;
  if (!ctrlMask && options.parentGates && options.parentGates.length > 0 && options.parentGateId) {
    // Collect ancestor chain of parentGateId so only relevant parent gates are evaluated on the control
    const byId = new Map(options.parentGates.map((g) => [g.id, g]));
    const needed: GateNode[] = [];
    const seen = new Set<string>();
    const collect = (id: string) => {
      if (seen.has(id)) return;
      const g = byId.get(id);
      if (!g) return;
      seen.add(id);
      if (g.parentId) collect(g.parentId);
      if (g.type === 'boolean') {
        for (const r of g.refs) collect(r);
      }
      needed.push(g);
    };
    collect(options.parentGateId);
    if (needed.length > 0) {
      try {
        const ev = evaluateGateDag(control, needed, { transforms: options.transforms });
        const m = ev.masks.get(options.parentGateId);
        const cnt = ev.counts.get(options.parentGateId) ?? 0;
        if (m && cnt >= 20) {
          ctrlMask = m;
        }
      } catch {
        // Control may lack an upstream lineage channel; fall back gracefully to ungated control
      }
    }
  }

  const sorted = collectTransformedSorted(control.columns[idx], ctrlMask, tx);
  if (sorted.length < 20) return undefined;
  return quantileSorted(sorted, Math.max(0.5, Math.min(0.999, 1 - maxAllowedPct / 100)));
}

function isScatterOrMetaChannel(ch: ChannelMeta): boolean {
  const n = (ch.name + ' ' + ch.stain).toLowerCase();
  return (
    /(^|[^a-z0-9])(fsc|ssc|fs|ss|time|event_length|center|offset|width|residual|autofluorescence|af)([^a-z0-9]|$)/i.test(
      n,
    ) ||
    ch.name.toLowerCase() === 'time'
  );
}

function isViabilityChannel(ch: ChannelMeta): boolean {
  const n = (ch.stain + ' ' + ch.name).toLowerCase();
  return /(live\/?dead|viab|zombie|fvs|cisplatin|pt195|7-?aad|fixable)/i.test(n);
}

function slugId(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
}

/**
 * FMO (Fluorescence Minus One) boundary validator:
 * evaluates a gate or threshold on an FMO control dataset to verify spillover leakage <= maxAllowedPct.
 */
export function checkFmoBoundary(options: {
  fmoDataset: FcsDataset;
  gate: GateNode;
  allGates?: readonly GateNode[];
  channel?: string;
  maxAllowedPct?: number;
  transforms?: Record<string, TransformSpec>;
}): FmoValidationResult {
  const { fmoDataset, gate } = options;
  const maxAllowedPct = options.maxAllowedPct ?? 1.0;

  const evalGates = options.allGates
    ? [...options.allGates.filter((g) => g.id !== gate.id), gate]
    : [gate];
  const res = evaluateGateDag(fmoDataset, evalGates, { transforms: options.transforms });

  const fmoPositiveCount = res.counts.get(gate.id) ?? 0;
  const fmoTotalCount = gate.parentId
    ? res.counts.get(gate.parentId) ?? fmoDataset.eventCount
    : fmoDataset.eventCount;
  const fmoLeakagePct = fmoTotalCount > 0 ? (fmoPositiveCount / fmoTotalCount) * 100 : 0;
  const passed = fmoLeakagePct <= maxAllowedPct;

  const targetChannel =
    options.channel ??
    (gate.type !== 'boolean' ? gate.xChannel : fmoDataset.channels[0]?.name ?? '');

  let suggestedThresholdDisplay: number | undefined;
  let suggestedThresholdRaw: number | undefined;

  const chIdx = resolveChannelIndex(fmoDataset, targetChannel);
  if (chIdx >= 0) {
    const parentMask = gate.parentId ? res.masks.get(gate.parentId) ?? null : null;
    const rawCol = fmoDataset.columns[chIdx];
    const ch = fmoDataset.channels[chIdx];
    const tx =
      options.transforms?.[ch.name] ?? defaultTransformForChannel(ch, fmoDataset.modality);
    const vals: number[] = [];
    for (let i = 0; i < fmoDataset.eventCount; i++) {
      if (parentMask && parentMask[i] === 0) continue;
      const v = rawCol[i];
      if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length > 0) {
      vals.sort((a, b) => a - b);
      const q = Math.max(0.5, Math.min(0.999, 1 - maxAllowedPct / 100));
      suggestedThresholdRaw = vals[Math.min(vals.length - 1, Math.floor(q * (vals.length - 1)))];
      suggestedThresholdDisplay = forwardTransformValue(suggestedThresholdRaw, tx);
    }
  }

  return {
    gateId: gate.id,
    channel: targetChannel,
    fmoPositiveCount,
    fmoTotalCount,
    fmoLeakagePct: Number(fmoLeakagePct.toFixed(3)),
    maxAllowedPct,
    passed,
    suggestedThresholdRaw,
    suggestedThresholdDisplay,
    message: passed
      ? `FMO check PASSED: ${fmoLeakagePct.toFixed(2)}% positive leakage in ${targetChannel} (<= ${maxAllowedPct}%).`
      : `FMO check WARNING: ${fmoLeakagePct.toFixed(2)}% positive leakage in ${targetChannel} (> ${maxAllowedPct}%). Suggested display cutoff >= ${suggestedThresholdDisplay?.toFixed(3) ?? 'N/A'}.`,
  };
}

/**
 * Data-fitted, panel-agnostic Auto-Gate proposer:
 * fits scatter/singlet cleanup boundaries directly to the sample's cell cloud and diagonal ridge,
 * supports optional FMO/unstained threshold anchoring, handles CyTOF/Cell-Cycle/Bead/Immune hierarchies,
 * and automatically discovers bimodal/quadrant gates across arbitrary non-immune marker panels.
 */
export function proposeGatingStrategy(
  dataset: FcsDataset,
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
    unstainedDataset?: FcsDataset;
    fmoDatasets?: Record<string, FcsDataset>;
  } = {},
): ProposedGate[] {
  if (dataset.eventCount === 0 || dataset.channels.length === 0) {
    return [];
  }
  const proposed: ProposedGate[] = [];
  const builtGates: GateNode[] = [];
  const coveredChannels = new Set<string>();

  const getCh = (query: string): ChannelMeta | undefined => {
    const idx = resolveChannelIndex(dataset, query);
    return idx >= 0 ? dataset.channels[idx] : undefined;
  };

  const getTx = (ch: ChannelMeta): TransformSpec =>
    options.transforms?.[ch.name] ?? defaultTransformForChannel(ch, dataset.modality);

  const fmoFor = (ch: ChannelMeta): FcsDataset | undefined => {
    if (!options.fmoDatasets) return undefined;
    return (
      options.fmoDatasets[ch.name] ??
      (ch.stain ? options.fmoDatasets[ch.stain] : undefined) ??
      Object.entries(options.fmoDatasets).find(
        ([k]) =>
          k.toLowerCase() === ch.name.toLowerCase() ||
          (ch.stain && k.toLowerCase() === ch.stain.toLowerCase()),
      )?.[1]
    );
  };

  const anchoredThreshold = (
    ch: ChannelMeta,
    parentGateId: string | null,
    split: BimodalSplit,
  ): { threshold: number; anchoredBy?: string } => {
    const tx = getTx(ch);
    const fmoCut = computeControlThreshold(fmoFor(ch), ch.name, tx, 1.0, {
      parentGates: builtGates,
      parentGateId,
      transforms: options.transforms,
    });
    if (fmoCut !== undefined) {
      return {
        threshold: clamp01(Math.max(split.threshold, fmoCut)),
        anchoredBy: `FMO P99 (${fmoCut.toFixed(2)})`,
      };
    }
    const unstainedCut = computeControlThreshold(options.unstainedDataset, ch.name, tx, 1.0, {
      parentGates: builtGates,
      parentGateId,
      transforms: options.transforms,
    });
    if (unstainedCut !== undefined && !split.isBimodal) {
      return {
        threshold: clamp01(unstainedCut),
        anchoredBy: `Unstained P99 (${unstainedCut.toFixed(2)})`,
      };
    }
    return { threshold: clamp01(split.threshold) };
  };

  // Incremental DAG evaluation cache: O(G * N) instead of O(G^2 * N)
  const rootMask = options.rootMask ?? null;
  let rootCount = dataset.eventCount;
  if (rootMask) {
    rootCount = 0;
    for (let i = 0; i < dataset.eventCount; i++) if (rootMask[i]) rootCount++;
  }
  if (rootCount === 0) {
    return [];
  }
  const incMasks = new Map<string, Uint8Array>();
  const incCounts = new Map<string, number>([['root', rootCount]]);
  const incGetColumn = createColumnAccessor(dataset, options.transforms);

  const register = (gate: GateNode, confidence: number, rationale: string): Uint8Array => {
    builtGates.push(gate);
    const parentMask = gate.parentId ? incMasks.get(gate.parentId) ?? rootMask : rootMask;
    const { mask, count } = evaluateSingleGate(
      dataset.eventCount,
      gate,
      parentMask,
      incMasks,
      incGetColumn,
    );
    incMasks.set(gate.id, mask);
    incCounts.set(gate.id, count);
    const parentCount = gate.parentId
      ? incCounts.get(gate.parentId) ?? dataset.eventCount
      : incCounts.get('root') ?? dataset.eventCount;
    proposed.push({
      gate: {
        ...gate,
        metadata: {
          confidence,
          rationale,
          proposedBy: 'ai',
        },
      },
      confidence,
      rationale,
      estimatedCount: count,
      estimatedPctParent: parentCount > 0 ? Number(((count / parentCount) * 100).toFixed(2)) : 0,
    });
    return mask;
  };

  const discoverGenericMarkerGates = (
    parentId: string | null,
    parentMask: Uint8Array | null,
    yRefChannel?: ChannelMeta,
    maxGates = 6,
  ): void => {
    const candidates: Array<{
      ch: ChannelMeta;
      split: BimodalSplit;
      threshold: number;
      anchoredBy?: string;
      score: number;
    }> = [];

    for (const ch of dataset.channels) {
      if (coveredChannels.has(ch.name)) continue;
      if (isScatterOrMetaChannel(ch) || isViabilityChannel(ch)) continue;
      const col = dataset.columns[ch.index - 1];
      const split = detectBimodalThreshold(col, parentMask, getTx(ch));
      const { threshold, anchoredBy } = anchoredThreshold(ch, parentId, split);
      if (split.isBimodal || anchoredBy) {
        const score = split.isBimodal
          ? split.valleyDepth * 0.65 + Math.min(1, split.separation / 0.45) * 0.35
          : 0.45;
        candidates.push({ ch, split, threshold, anchoredBy, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    if (candidates.length === 0) return;

    // Pair the top 2 strongly bimodal markers into a 2D quadrant gate when both have clean separation
    let startIdx = 0;
    if (candidates.length >= 2 && candidates[0].split.isBimodal && candidates[1].split.isBimodal) {
      const a = candidates[0];
      const b = candidates[1];
      const aLabel = a.ch.stain || a.ch.name;
      const bLabel = b.ch.stain || b.ch.name;
      const cx = a.threshold;
      const cy = b.threshold;
      const pairConf = Number(
        Math.min(0.95, 0.72 + 0.22 * ((a.score + b.score) / 2)).toFixed(2),
      );
      const regions: Array<{ region: 'Q1' | 'Q2' | 'Q3' | 'Q4'; suffix: string }> = [
        { region: 'Q2', suffix: `${aLabel}+ ${bLabel}+` },
        { region: 'Q1', suffix: `${aLabel}- ${bLabel}+` },
        { region: 'Q3', suffix: `${aLabel}+ ${bLabel}-` },
        { region: 'Q4', suffix: `${aLabel}- ${bLabel}-` },
      ];
      for (const r of regions) {
        register(
          {
            id: `ai_auto_${slugId(aLabel)}_${slugId(bLabel)}_${r.region.toLowerCase()}`,
            name: `${r.suffix} (${r.region})`,
            parentId,
            type: 'quadrant',
            xChannel: a.ch.name,
            yChannel: b.ch.name,
            cx,
            cy,
            region: r.region,
            coordinateSpace: 'display',
          },
          pairConf,
          `Panel-agnostic bimodal quadrant ${r.region} on ${aLabel} vs ${bLabel} (valley thresholds x=${cx.toFixed(2)}, y=${cy.toFixed(2)}${a.anchoredBy ? `, ${a.anchoredBy}` : ''}${b.anchoredBy ? `, ${b.anchoredBy}` : ''}).`,
        );
      }
      coveredChannels.add(a.ch.name);
      coveredChannels.add(b.ch.name);
      startIdx = 2;
    }

    // Add positive gates for remaining informative markers (up to maxGates total)
    let added = 0;
    for (let i = startIdx; i < candidates.length && added < maxGates; i++) {
      const c = candidates[i];
      const label = c.ch.stain || c.ch.name;
      const conf = Number(Math.min(0.94, 0.70 + 0.22 * c.score).toFixed(2));
      const note = c.anchoredBy
        ? `anchored via ${c.anchoredBy}`
        : `valley depth ${(c.split.valleyDepth * 100).toFixed(0)}%, peak separation ${c.split.separation.toFixed(2)}`;
      if (yRefChannel) {
        register(
          {
            id: `ai_auto_${slugId(label)}_pos`,
            name: `${label}+`,
            parentId,
            type: 'rectangle',
            xChannel: c.ch.name,
            yChannel: yRefChannel.name,
            xMin: c.threshold,
            xMax: 1.0,
            yMin: 0.0,
            yMax: 0.98,
            coordinateSpace: 'display',
          },
          conf,
          `Panel-agnostic ${label}+ gate at display threshold ${c.threshold.toFixed(2)} (${note}).`,
        );
      } else {
        register(
          {
            id: `ai_auto_${slugId(label)}_pos`,
            name: `${label}+`,
            parentId,
            type: 'range',
            xChannel: c.ch.name,
            min: c.threshold,
            max: 1.0,
            coordinateSpace: 'display',
          },
          conf,
          `Panel-agnostic 1D ${label}+ gate at display threshold ${c.threshold.toFixed(2)} (${note}).`,
        );
      }
      coveredChannels.add(c.ch.name);
      added++;
    }
  };

  // =========================================================================
  // 1. Mass Cytometry (CyTOF / Helios)
  // =========================================================================
  if (dataset.modality === 'cytof') {
    const dna1 = getCh('Ir191Di') ?? getCh('DNA');
    const dna2 = getCh('Ir193Di');
    const evLen = getCh('Event_length');
    const cis = getCh('Pt195Di') ?? getCh('Live/Dead');
    const cd45 = getCh('CD45');
    const cd3 = getCh('CD3');
    const cd19 = getCh('CD19');
    const cd4 = getCh('CD4');
    const cd8 = getCh('CD8');

    let lastId: string | null = null;
    let lastMask: Uint8Array | null = options.rootMask ?? null;

    if (dna1 && dna2) {
      const s1 = collectTransformedSorted(dataset.columns[dna1.index - 1], lastMask, getTx(dna1));
      const s2 = collectTransformedSorted(dataset.columns[dna2.index - 1], lastMask, getTx(dna2));
      const xMin = clamp01(Math.max(0.15, quantileSorted(s1, 0.02) - 0.04));
      const xMax = clamp01(Math.min(0.99, quantileSorted(s1, 0.99) + 0.04));
      const yMin = clamp01(Math.max(0.15, quantileSorted(s2, 0.02) - 0.04));
      const yMax = clamp01(Math.min(0.99, quantileSorted(s2, 0.99) + 0.04));
      lastMask = register(
        {
          id: 'ai_dna_intact',
          name: 'Intact Nucleated (DNA+)',
          parentId: null,
          type: 'rectangle',
          xChannel: dna1.name,
          yChannel: dna2.name,
          xMin: Number(xMin.toFixed(4)),
          xMax: Number(xMax.toFixed(4)),
          yMin: Number(yMin.toFixed(4)),
          yMax: Number(yMax.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.93,
        `Data-fitted Ir191+/Ir193+ nucleated cell box x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}].`,
      );
      lastId = 'ai_dna_intact';
      coveredChannels.add(dna1.name);
      coveredChannels.add(dna2.name);
    }
    if (evLen && dna1) {
      const evSplit = detectBimodalThreshold(dataset.columns[evLen.index - 1], lastMask, getTx(evLen));
      const evSorted = collectTransformedSorted(
        dataset.columns[evLen.index - 1],
        lastMask,
        getTx(evLen),
      );
      const dnaSorted = collectTransformedSorted(
        dataset.columns[dna1.index - 1],
        lastMask,
        getTx(dna1),
      );
      const xMin = clamp01(Math.max(0.02, quantileSorted(evSorted, 0.005) - 0.02));
      const xMax = evSplit.isBimodal
        ? clamp01(evSplit.threshold)
        : clamp01(Math.min(0.95, quantileSorted(evSorted, 0.92) + 0.03));
      const yMin = clamp01(Math.max(0.15, quantileSorted(dnaSorted, 0.01) - 0.03));
      const yMax = clamp01(Math.min(0.98, quantileSorted(dnaSorted, 0.96) + 0.03));
      lastMask = register(
        {
          id: 'ai_cytof_singlets',
          name: 'Singlets (Event_length)',
          parentId: lastId,
          type: 'rectangle',
          xChannel: evLen.name,
          yChannel: dna1.name,
          xMin: Number(xMin.toFixed(4)),
          xMax: Number(xMax.toFixed(4)),
          yMin: Number(yMin.toFixed(4)),
          yMax: Number(yMax.toFixed(4)),
          coordinateSpace: 'display',
        },
        evSplit.isBimodal ? 0.93 : 0.88,
        `Data-fitted Event_length singlet gate (x<=${xMax.toFixed(2)}) removing extended ion-cloud doublets.`,
      );
      lastId = 'ai_cytof_singlets';
      coveredChannels.add(evLen.name);
    }
    if (cis && cd45) {
      const cisSplit = detectBimodalThreshold(dataset.columns[cis.index - 1], lastMask, getTx(cis));
      const cd45Sorted = collectTransformedSorted(
        dataset.columns[cd45.index - 1],
        lastMask,
        getTx(cd45),
      );
      const cisMax = cisSplit.isBimodal
        ? clamp01(cisSplit.threshold)
        : clamp01(Math.max(0.28, Math.min(0.55, cisSplit.threshold)));
      const cd45Min = clamp01(Math.max(0.15, quantileSorted(cd45Sorted, 0.02) - 0.04));
      lastMask = register(
        {
          id: 'ai_cytof_live',
          name: 'Live CD45+ Leukocytes',
          parentId: lastId,
          type: 'rectangle',
          xChannel: cis.name,
          yChannel: cd45.name,
          xMin: 0.0,
          xMax: Number(cisMax.toFixed(4)),
          yMin: Number(cd45Min.toFixed(4)),
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.92,
        `Data-fitted Cisplatin-negative (x<=${cisMax.toFixed(2)}) CD45+ viable leukocytes.`,
      );
      lastId = 'ai_cytof_live';
      coveredChannels.add(cis.name);
      coveredChannels.add(cd45.name);
    }
    if (cd3 && cd19) {
      const cd3Split = detectBimodalThreshold(dataset.columns[cd3.index - 1], lastMask, getTx(cd3));
      const cd19Split = detectBimodalThreshold(dataset.columns[cd19.index - 1], lastMask, getTx(cd19));
      const tMask = register(
        {
          id: 'ai_cytof_t',
          name: 'CD3+ T Cells',
          parentId: lastId,
          type: 'rectangle',
          xChannel: cd3.name,
          yChannel: cd19.name,
          xMin: cd3Split.threshold,
          xMax: 1.0,
          yMin: 0.0,
          yMax: cd19Split.threshold,
          coordinateSpace: 'display',
        },
        0.9,
        'Bimodal Otsu/valley separation of CD3+ CD19- T lymphocytes.',
      );
      coveredChannels.add(cd3.name);
      coveredChannels.add(cd19.name);
      if (cd4 && cd8) {
        const cd4Split = detectBimodalThreshold(dataset.columns[cd4.index - 1], tMask, getTx(cd4));
        const cd8Split = detectBimodalThreshold(dataset.columns[cd8.index - 1], tMask, getTx(cd8));
        register(
          {
            id: 'ai_cytof_cd4',
            name: 'CD4+ T Cells',
            parentId: 'ai_cytof_t',
            type: 'rectangle',
            xChannel: cd4.name,
            yChannel: cd8.name,
            xMin: cd4Split.threshold,
            xMax: 1.0,
            yMin: 0.0,
            yMax: cd8Split.threshold,
            coordinateSpace: 'display',
          },
          0.89,
          'CD4+ CD8- helper T cell subset.',
        );
        register(
          {
            id: 'ai_cytof_cd8',
            name: 'CD8+ T Cells',
            parentId: 'ai_cytof_t',
            type: 'rectangle',
            xChannel: cd4.name,
            yChannel: cd8.name,
            xMin: 0.0,
            xMax: cd4Split.threshold,
            yMin: cd8Split.threshold,
            yMax: 1.0,
            coordinateSpace: 'display',
          },
          0.89,
          'CD4- CD8+ cytotoxic T cell subset.',
        );
        coveredChannels.add(cd4.name);
        coveredChannels.add(cd8.name);
      }
    } else {
      discoverGenericMarkerGates(lastId, lastMask, dna1);
    }
    return proposed;
  }

  const fscA = getCh('FSC-A');
  const fscH = getCh('FSC-H');
  const sscA = getCh('SSC-A');
  const sscH = getCh('SSC-H');

  // =========================================================================
  // 2. Cell Cycle (DNA) & Proliferation (CFSE/CTV)
  // =========================================================================
  if (dataset.modality === 'cell_cycle') {
    const dnaA = getCh('PI-A') ?? getCh('DAPI-A') ?? getCh('DNA');
    const dnaH = getCh('PI-H') ?? getCh('DAPI-H');
    const cfse = getCh('CFSE') ?? getCh('CTV');
    let curParent: string | null = null;
    let curMask: Uint8Array | null = options.rootMask ?? null;

    if (fscA && sscA) {
      const fit = fitScatterCellsPolygon(
        dataset.columns[fscA.index - 1],
        dataset.columns[sscA.index - 1],
        curMask,
        getTx(fscA),
        getTx(sscA),
      );
      curMask = register(
        {
          id: 'ai_cells',
          name: 'Cells (Non-Debris)',
          parentId: null,
          type: 'polygon',
          xChannel: fscA.name,
          yChannel: sscA.name,
          vertices: fit.vertices,
          coordinateSpace: 'display',
        },
        fit.confidence,
        fit.rationale,
      );
      curParent = 'ai_cells';
    }
    if (dnaA && dnaH && dnaA.name !== dnaH.name) {
      const fit = fitSingletDiagonalPolygon(
        dataset.columns[dnaA.index - 1],
        dataset.columns[dnaH.index - 1],
        curMask,
        getTx(dnaA),
        getTx(dnaH),
      );
      curMask = register(
        {
          id: 'ai_dna_singlets',
          name: 'DNA Singlets',
          parentId: curParent,
          type: 'polygon',
          xChannel: dnaA.name,
          yChannel: dnaH.name,
          vertices: fit.vertices,
          coordinateSpace: 'display',
        },
        fit.confidence,
        fit.rationale,
      );
      curParent = 'ai_dna_singlets';
    }
    if (dnaA) {
      const dnaTx = getTx(dnaA);
      const h = bin1D(dataset.columns[dnaA.index - 1], curMask, {
        bins: 128,
        transform: dnaTx,
        range: [0, 1],
        kdeSigma: 2.0,
      });
      // Locate 2N (G0/G1) dominant peak and 4N (G2/M) peak around 2x G1
      let g1Bin = 20;
      let g1Max = -1;
      for (let i = 4; i < 85; i++) {
        if (h.kde[i] > g1Max) {
          g1Max = h.kde[i];
          g1Bin = i;
        }
      }
      const g1Pos = (g1Bin + 0.5) / 128;
      const expectedG2Bin = Math.min(122, Math.round(g1Bin * 2));
      let g2Bin = expectedG2Bin;
      let g2Max = -1;
      for (let i = Math.max(g1Bin + 8, expectedG2Bin - 18); i <= Math.min(124, expectedG2Bin + 18); i++) {
        if (h.kde[i] > g2Max) {
          g2Max = h.kde[i];
          g2Bin = i;
        }
      }
      const g2Pos = (g2Bin + 0.5) / 128;
      const g1Half = Math.max(0.03, Math.min(0.06, (g2Pos - g1Pos) * 0.19));
      const g2Half = Math.max(0.035, Math.min(0.08, (g2Pos - g1Pos) * 0.24));
      const g1Lo = clamp01(g1Pos - g1Half);
      const g1Hi = clamp01(g1Pos + g1Half);
      const g2Lo = clamp01(Math.max(g1Hi + 0.01, g2Pos - g2Half));
      const g2Hi = clamp01(g2Pos + g2Half);

      register(
        {
          id: 'ai_g0g1',
          name: 'G0/G1 (2N)',
          parentId: curParent,
          type: 'range',
          xChannel: dnaA.name,
          min: Number(g1Lo.toFixed(4)),
          max: Number(g1Hi.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.92,
        `Data-fitted 2N diploid G0/G1 DNA peak centered at x=${g1Pos.toFixed(2)}.`,
      );
      register(
        {
          id: 'ai_s_phase',
          name: 'S Phase',
          parentId: curParent,
          type: 'range',
          xChannel: dnaA.name,
          min: Number(g1Hi.toFixed(4)),
          max: Number(g2Lo.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.87,
        `DNA synthesis S-phase region spanning between G0/G1 (${g1Hi.toFixed(2)}) and G2/M (${g2Lo.toFixed(2)}).`,
      );
      register(
        {
          id: 'ai_g2m',
          name: 'G2/M (4N)',
          parentId: curParent,
          type: 'range',
          xChannel: dnaA.name,
          min: Number(g2Lo.toFixed(4)),
          max: Number(g2Hi.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.9,
        `Data-fitted 4N tetraploid G2/M DNA peak centered at x=${g2Pos.toFixed(2)} (G2/G1 ratio ${(g2Pos / Math.max(0.01, g1Pos)).toFixed(2)}).`,
      );
      coveredChannels.add(dnaA.name);
      if (dnaH) coveredChannels.add(dnaH.name);
    }
    if (cfse) {
      const sorted = collectTransformedSorted(dataset.columns[cfse.index - 1], curMask, getTx(cfse));
      const g0Cutoff = clamp01(Math.max(0.2, quantileSorted(sorted, 0.88) - 0.04));
      register(
        {
          id: 'ai_divided',
          name: 'Divided (CFSE-low)',
          parentId: curParent,
          type: 'range',
          xChannel: cfse.name,
          min: 0.0,
          max: Number(g0Cutoff.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.88,
        `Proliferating cell generations below undivided G0 CFSE peak (x<=${g0Cutoff.toFixed(2)}).`,
      );
      coveredChannels.add(cfse.name);
    }
    return proposed;
  }

  // =========================================================================
  // 3. Multiplex Cytokine Bead Assay (LEGENDplex / CBA)
  // =========================================================================
  if (dataset.modality === 'bead') {
    let curParent: string | null = null;
    let curMask: Uint8Array | null = options.rootMask ?? null;
    if (fscA && sscA) {
      const fscSplit = detectBimodalThreshold(dataset.columns[fscA.index - 1], curMask, getTx(fscA));
      if (fscSplit.isBimodal) {
        const sX = collectTransformedSorted(dataset.columns[fscA.index - 1], curMask, getTx(fscA));
        const sY = collectTransformedSorted(dataset.columns[sscA.index - 1], curMask, getTx(sscA));
        const yMin = clamp01(Math.max(0.01, quantileSorted(sY, 0.01) - 0.02));
        const yMax = clamp01(Math.min(0.99, quantileSorted(sY, 0.99) + 0.02));
        const xLo = clamp01(Math.max(0.01, quantileSorted(sX, 0.005) - 0.02));
        const xHi = clamp01(Math.min(0.99, quantileSorted(sX, 0.995) + 0.02));
        register(
          {
            id: 'ai_beads_a',
            name: 'Bead Class A',
            parentId: null,
            type: 'rectangle',
            xChannel: fscA.name,
            yChannel: sscA.name,
            xMin: Number(xLo.toFixed(4)),
            xMax: Number(fscSplit.threshold.toFixed(4)),
            yMin: Number(yMin.toFixed(4)),
            yMax: Number(yMax.toFixed(4)),
            coordinateSpace: 'display',
          },
          0.93,
          `Data-fitted lower-FSC multiplex bead class A (x<=${fscSplit.threshold.toFixed(2)}).`,
        );
        register(
          {
            id: 'ai_beads_b',
            name: 'Bead Class B',
            parentId: null,
            type: 'rectangle',
            xChannel: fscA.name,
            yChannel: sscA.name,
            xMin: Number(fscSplit.threshold.toFixed(4)),
            xMax: Number(xHi.toFixed(4)),
            yMin: Number(yMin.toFixed(4)),
            yMax: Number(yMax.toFixed(4)),
            coordinateSpace: 'display',
          },
          0.93,
          `Data-fitted higher-FSC multiplex bead class B (x>=${fscSplit.threshold.toFixed(2)}).`,
        );
      } else {
        const fit = fitScatterCellsPolygon(
          dataset.columns[fscA.index - 1],
          dataset.columns[sscA.index - 1],
          curMask,
          getTx(fscA),
          getTx(sscA),
        );
        curMask = register(
          {
            id: 'ai_beads_all',
            name: 'Singlet Beads',
            parentId: null,
            type: 'polygon',
            xChannel: fscA.name,
            yChannel: sscA.name,
            vertices: fit.vertices,
            coordinateSpace: 'display',
          },
          fit.confidence,
          fit.rationale,
        );
        curParent = 'ai_beads_all';
      }
    }
    const apc = getCh('Bead-APC') ?? getCh('APC-A') ?? getCh('APC');
    const pe = getCh('Reporter-PE') ?? getCh('PE-A') ?? getCh('PE');
    if (apc && pe) {
      const peSplit = detectBimodalThreshold(dataset.columns[pe.index - 1], curMask, getTx(pe));
      register(
        {
          id: 'ai_bead_reporter_hi',
          name: 'Reporter-PE High',
          parentId: curParent,
          type: 'rectangle',
          xChannel: apc.name,
          yChannel: pe.name,
          xMin: 0.05,
          xMax: 0.99,
          yMin: Number(peSplit.threshold.toFixed(4)),
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.88,
        `Multiplex analyte beads above PE reporter threshold y=${peSplit.threshold.toFixed(2)}.`,
      );
    }
    return proposed;
  }

  // =========================================================================
  // 4. Conventional, Spectral & Arbitrary Custom Cell Panels
  // =========================================================================
  const liveDead =
    getCh('Live/Dead') ?? dataset.channels.find((c) => isViabilityChannel(c));
  const cd3 = getCh('CD3');
  const cd19 = getCh('CD19');
  const cd56 = getCh('CD56');
  const cd14 = getCh('CD14');
  const cd4 = getCh('CD4');
  const cd8 = getCh('CD8');
  const cd45ra = getCh('CD45RA');
  const ccr7 = getCh('CCR7');

  let curParent: string | null = null;
  let curMask: Uint8Array | null = options.rootMask ?? null;

  if (fscA && sscA) {
    const fit = fitScatterCellsPolygon(
      dataset.columns[fscA.index - 1],
      dataset.columns[sscA.index - 1],
      curMask,
      getTx(fscA),
      getTx(sscA),
    );
    curMask = register(
      {
        id: 'ai_cells',
        name: 'Cells (Non-Debris)',
        parentId: null,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    curParent = 'ai_cells';
  }

  const singletPair: [ChannelMeta, ChannelMeta] | undefined =
    fscA && fscH && fscA.name !== fscH.name
      ? [fscA, fscH]
      : sscA && sscH && sscA.name !== sscH.name
        ? [sscA, sscH]
        : undefined;
  if (singletPair) {
    const [sx, sy] = singletPair;
    const fit = fitSingletDiagonalPolygon(
      dataset.columns[sx.index - 1],
      dataset.columns[sy.index - 1],
      curMask,
      getTx(sx),
      getTx(sy),
    );
    curMask = register(
      {
        id: 'ai_singlets',
        name: 'Singlets',
        parentId: curParent,
        type: 'polygon',
        xChannel: sx.name,
        yChannel: sy.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    curParent = 'ai_singlets';
  }

  if (liveDead) {
    const ldSplit = detectBimodalThreshold(
      dataset.columns[liveDead.index - 1],
      curMask,
      getTx(liveDead),
    );
    const ldSorted = collectTransformedSorted(
      dataset.columns[liveDead.index - 1],
      curMask,
      getTx(liveDead),
    );
    // If unimodal (all live cells), avoid cutting through the live peak — place cutoff above P98
    const cutoff = ldSplit.isBimodal
      ? clamp01(Math.max(0.24, Math.min(0.75, ldSplit.threshold)))
      : clamp01(Math.min(0.85, quantileSorted(ldSorted, 0.98) + 0.04));
    const ldConf = ldSplit.isBimodal
      ? Number(Math.min(0.96, 0.84 + 0.12 * ldSplit.valleyDepth).toFixed(2))
      : 0.84;
    if (sscA) {
      curMask = register(
        {
          id: 'ai_live',
          name: 'Live Cells',
          parentId: curParent,
          type: 'rectangle',
          xChannel: liveDead.name,
          yChannel: sscA.name,
          xMin: 0.0,
          xMax: Number(cutoff.toFixed(4)),
          yMin: 0.0,
          yMax: 0.98,
          coordinateSpace: 'display',
        },
        ldConf,
        ldSplit.isBimodal
          ? `Data-fitted viability gate excluding dead cells above valley x=${cutoff.toFixed(2)}.`
          : `Unimodal viability profile — retaining live population below P98 cutoff x=${cutoff.toFixed(2)}.`,
      );
    } else {
      curMask = register(
        {
          id: 'ai_live',
          name: 'Live Cells',
          parentId: curParent,
          type: 'range',
          xChannel: liveDead.name,
          min: 0.0,
          max: Number(cutoff.toFixed(4)),
          coordinateSpace: 'display',
        },
        ldConf,
        `1D viability gate retaining live events below x=${cutoff.toFixed(2)}.`,
      );
    }
    curParent = 'ai_live';
    coveredChannels.add(liveDead.name);
  }

  // Canonical Immune Hierarchy (when immune lineage markers are detected)
  let lymphParent = curParent;
  let lymphMask = curMask;
  const hasImmuneMarkers = Boolean(cd3 || cd19 || cd14);
  if (fscA && sscA && hasImmuneMarkers) {
    const fit = fitLymphocyteScatterPolygon(
      dataset.columns[fscA.index - 1],
      dataset.columns[sscA.index - 1],
      curMask,
      getTx(fscA),
      getTx(sscA),
    );
    lymphMask = register(
      {
        id: 'ai_lymphocytes',
        name: 'Lymphocytes',
        parentId: curParent,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    lymphParent = 'ai_lymphocytes';
  }

  if (cd14 && sscA) {
    const cd14Split = detectBimodalThreshold(
      dataset.columns[cd14.index - 1],
      curMask,
      getTx(cd14),
    );
    const { threshold: cd14Cut } = anchoredThreshold(cd14, curParent, cd14Split);
    const sscSorted = collectTransformedSorted(dataset.columns[sscA.index - 1], curMask, getTx(sscA));
    const yLo = clamp01(Math.max(0.08, quantileSorted(sscSorted, 0.12)));
    const yHi = clamp01(Math.min(0.95, quantileSorted(sscSorted, 0.995) + 0.03));
    register(
      {
        id: 'ai_monocytes',
        name: 'Monocytes (CD14+)',
        parentId: curParent,
        type: 'rectangle',
        xChannel: cd14.name,
        yChannel: sscA.name,
        xMin: Number(cd14Cut.toFixed(4)),
        xMax: 1.0,
        yMin: Number(yLo.toFixed(4)),
        yMax: Number(yHi.toFixed(4)),
        coordinateSpace: 'display',
      },
      0.9,
      `Data-fitted CD14+ myeloid monocytes (x>=${cd14Cut.toFixed(2)}).`,
    );
    coveredChannels.add(cd14.name);
  }

  if (cd3 && cd19) {
    const cd3Split = detectBimodalThreshold(
      dataset.columns[cd3.index - 1],
      lymphMask,
      getTx(cd3),
    );
    const cd19Split = detectBimodalThreshold(
      dataset.columns[cd19.index - 1],
      lymphMask,
      getTx(cd19),
    );
    const { threshold: cd3Cut } = anchoredThreshold(cd3, lymphParent, cd3Split);
    const { threshold: cd19Cut } = anchoredThreshold(cd19, lymphParent, cd19Split);

    const tMask = register(
      {
        id: 'ai_t_cells',
        name: 'T Cells (CD3+)',
        parentId: lymphParent,
        type: 'rectangle',
        xChannel: cd3.name,
        yChannel: cd19.name,
        xMin: cd3Cut,
        xMax: 1.0,
        yMin: 0.0,
        yMax: cd19Cut,
        coordinateSpace: 'display',
      },
      0.93,
      `CD3+ CD19- T cell lineage (valley threshold x=${cd3Cut.toFixed(2)}).`,
    );

    register(
      {
        id: 'ai_b_cells',
        name: 'B Cells (CD19+)',
        parentId: lymphParent,
        type: 'rectangle',
        xChannel: cd3.name,
        yChannel: cd19.name,
        xMin: 0.0,
        xMax: cd3Cut,
        yMin: cd19Cut,
        yMax: 1.0,
        coordinateSpace: 'display',
      },
      0.92,
      `CD3- CD19+ B cell lineage (valley threshold y=${cd19Cut.toFixed(2)}).`,
    );
    coveredChannels.add(cd3.name);
    coveredChannels.add(cd19.name);

    if (cd56) {
      const cd56Split = detectBimodalThreshold(
        dataset.columns[cd56.index - 1],
        lymphMask,
        getTx(cd56),
      );
      const { threshold: cd56Cut } = anchoredThreshold(cd56, lymphParent, cd56Split);
      register(
        {
          id: 'ai_nk_cells',
          name: 'NK Cells (CD3- CD56+)',
          parentId: lymphParent,
          type: 'rectangle',
          xChannel: cd3.name,
          yChannel: cd56.name,
          xMin: 0.0,
          xMax: cd3Cut,
          yMin: cd56Cut,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.89,
        'CD3- CD56+ Natural Killer cell population.',
      );
      coveredChannels.add(cd56.name);
    }

    if (cd4 && cd8) {
      const cd4Split = detectBimodalThreshold(
        dataset.columns[cd4.index - 1],
        tMask,
        getTx(cd4),
      );
      const cd8Split = detectBimodalThreshold(
        dataset.columns[cd8.index - 1],
        tMask,
        getTx(cd8),
      );
      const { threshold: cd4Cut } = anchoredThreshold(cd4, 'ai_t_cells', cd4Split);
      const { threshold: cd8Cut } = anchoredThreshold(cd8, 'ai_t_cells', cd8Split);

      const cd4Mask = register(
        {
          id: 'ai_cd4_t',
          name: 'CD4+ Helper T',
          parentId: 'ai_t_cells',
          type: 'rectangle',
          xChannel: cd4.name,
          yChannel: cd8.name,
          xMin: cd4Cut,
          xMax: 1.0,
          yMin: 0.0,
          yMax: cd8Cut,
          coordinateSpace: 'display',
        },
        0.92,
        'CD4+ CD8- helper T cell subset.',
      );

      register(
        {
          id: 'ai_cd8_t',
          name: 'CD8+ Cytotoxic T',
          parentId: 'ai_t_cells',
          type: 'rectangle',
          xChannel: cd4.name,
          yChannel: cd8.name,
          xMin: 0.0,
          xMax: cd4Cut,
          yMin: cd8Cut,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.92,
        'CD4- CD8+ cytotoxic T cell subset.',
      );
      coveredChannels.add(cd4.name);
      coveredChannels.add(cd8.name);

      if (cd45ra && ccr7) {
        const raSplit = detectBimodalThreshold(
          dataset.columns[cd45ra.index - 1],
          cd4Mask,
          getTx(cd45ra),
        );
        const ccr7Split = detectBimodalThreshold(
          dataset.columns[ccr7.index - 1],
          cd4Mask,
          getTx(ccr7),
        );
        const { threshold: cx, anchoredBy: raAnchor } = anchoredThreshold(cd45ra, 'ai_cd4_t', raSplit);
        const { threshold: cy, anchoredBy: ccr7Anchor } = anchoredThreshold(ccr7, 'ai_cd4_t', ccr7Split);
        const quads: Array<{ id: string; name: string; region: 'Q1' | 'Q2' | 'Q3' | 'Q4' }> = [
          { id: 'ai_cd4_naive', name: 'CD4 Naive (RA+ CCR7+)', region: 'Q2' },
          { id: 'ai_cd4_cm', name: 'CD4 Central Memory (RA- CCR7+)', region: 'Q1' },
          { id: 'ai_cd4_em', name: 'CD4 Effector Memory (RA- CCR7-)', region: 'Q4' },
          { id: 'ai_cd4_temra', name: 'CD4 TEMRA (RA+ CCR7-)', region: 'Q3' },
        ];
        const anchorNote =
          raAnchor || ccr7Anchor ? ` [${[raAnchor, ccr7Anchor].filter(Boolean).join(', ')}]` : '';
        for (const q of quads) {
          register(
            {
              id: q.id,
              name: q.name,
              parentId: 'ai_cd4_t',
              type: 'quadrant',
              xChannel: cd45ra.name,
              yChannel: ccr7.name,
              cx,
              cy,
              region: q.region,
              coordinateSpace: 'display',
            },
            0.88,
            `CD45RA/CCR7 memory quadrant ${q.region} centered at (${cx.toFixed(2)}, ${cy.toFixed(2)})${anchorNote}.`,
          );
        }
        coveredChannels.add(cd45ra.name);
        coveredChannels.add(ccr7.name);
      }
    }
  } else {
    // Panel-agnostic discovery for ANY non-PBMC / custom / spectral / reporter cell panel!
    discoverGenericMarkerGates(curParent, curMask, sscA);
  }

  return proposed;
}

/**
 * Batch group templating: apply either a GatingTemplatePack (matching channels via marker ontology)
 * or a list of GateNode templates onto a target FcsDataset.
 */
export function applyGateTemplate(
  dataset: FcsDataset,
  template: GatingTemplatePack | readonly GateNode[],
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
  } = {},
): { gates: GateNode[]; evaluation: GateEvaluationResult; skippedSteps: string[] } {
  if (Array.isArray(template)) {
    // Topologically sort template gates (parents before children) before remapping channels
    const orderedTemplate = topologicalSortGates(template as readonly GateNode[]);
    const mapped: GateNode[] = [];
    const skippedSteps: string[] = [];
    const validIds = new Set<string>();

    for (const g of orderedTemplate) {
      if (g.parentId && g.parentId !== 'root' && !validIds.has(g.parentId)) {
        skippedSteps.push(g.id);
        continue;
      }
      if (g.type === 'boolean') {
        if (g.refs.every((r) => validIds.has(r))) {
          mapped.push({ ...g });
          validIds.add(g.id);
        } else {
          skippedSteps.push(g.id);
        }
        continue;
      }
      const xIdx = resolveChannelIndex(dataset, g.xChannel);
      if (xIdx < 0) {
        skippedSteps.push(g.id);
        continue;
      }
      const xName = dataset.channels[xIdx].name;
      if (g.type === 'range') {
        mapped.push({ ...g, xChannel: xName });
        validIds.add(g.id);
      } else {
        const yIdx = resolveChannelIndex(dataset, g.yChannel);
        if (yIdx < 0) {
          skippedSteps.push(g.id);
          continue;
        }
        mapped.push({ ...g, xChannel: xName, yChannel: dataset.channels[yIdx].name });
        validIds.add(g.id);
      }
    }

    const evaluation = evaluateGateDag(dataset, mapped, options);
    return { gates: mapped, evaluation, skippedSteps };
  }

  // Instantiate GatingTemplatePack steps with ontology channel resolution, adaptive thresholds,
  // and incremental mask caching.
  const pack = template as GatingTemplatePack;
  const gates: GateNode[] = [];
  const skippedSteps: string[] = [];
  const validIds = new Set<string>();
  const tplMasks = new Map<string, Uint8Array>();
  const tplCounts = new Map<string, number>();
  const tplRootMask = options.rootMask ?? null;
  let tplRootCount = dataset.eventCount;
  if (tplRootMask) {
    tplRootCount = 0;
    for (let i = 0; i < dataset.eventCount; i++) if (tplRootMask[i]) tplRootCount++;
  }
  tplCounts.set('root', tplRootCount);
  const tplGetColumn = createColumnAccessor(dataset, options.transforms);
  const addTemplateGate = (g: GateNode) => {
    gates.push(g);
    const pMask = g.parentId ? tplMasks.get(g.parentId) ?? tplRootMask : tplRootMask;
    const { mask, count } = evaluateSingleGate(dataset.eventCount, g, pMask, tplMasks, tplGetColumn);
    tplMasks.set(g.id, mask);
    tplCounts.set(g.id, count);
    validIds.add(g.id);
  };

  // Topologically sort template pack steps (parents & boolean refs before dependents)
  const stepById = new Map(pack.steps.map((s) => [s.id, s]));
  for (const s of pack.steps) {
    if (s.gateType === 'quadrant') {
      for (const qSuffix of ['_q1', '_q2', '_q3', '_q4']) {
        const qId = `${s.id}${qSuffix}`;
        if (!stepById.has(qId)) stepById.set(qId, s);
      }
    }
  }
  const stepState = new Map<string, 0 | 1 | 2>();
  const orderedSteps: Array<(typeof pack.steps)[number]> = [];
  const visitStep = (s: (typeof pack.steps)[number]) => {
    const st = stepState.get(s.id) ?? 0;
    if (st === 2 || st === 1) return;
    stepState.set(s.id, 1);
    if (s.parentId && stepById.has(s.parentId)) {
      visitStep(stepById.get(s.parentId)!);
    }
    if (s.gateType === 'boolean' && s.booleanRefs) {
      for (const ref of s.booleanRefs) {
        if (stepById.has(ref)) visitStep(stepById.get(ref)!);
      }
    }
    stepState.set(s.id, 2);
    orderedSteps.push(s);
  };
  for (const s of pack.steps) visitStep(s);

  for (const step of orderedSteps) {
    if (step.parentId && step.parentId !== 'root' && !validIds.has(step.parentId)) {
      skippedSteps.push(step.id);
      continue;
    }
    if (step.gateType === 'boolean') {
      const refs = step.booleanRefs ?? [];
      if (refs.length > 0 && refs.every((r) => validIds.has(r))) {
        addTemplateGate({
          id: step.id,
          name: step.name,
          parentId: step.parentId,
          type: 'boolean',
          op: step.booleanOp ?? 'AND',
          refs,
          metadata: { proposedBy: 'template', rationale: step.description },
        });
      } else {
        skippedSteps.push(step.id);
      }
      continue;
    }

    const xIdx = resolveChannelIndex(dataset, step.xMarker);
    if (xIdx < 0) {
      skippedSteps.push(step.id);
      continue;
    }
    const xCh = dataset.channels[xIdx];
    const xTx = options.transforms?.[xCh.name] ?? defaultTransformForChannel(xCh, dataset.modality);
    const parentMask =
      step.parentId ? tplMasks.get(step.parentId) ?? tplRootMask : tplRootMask;

    if (step.gateType === 'range' || !step.yMarker) {
      const split = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
      const min = step.defaultBounds?.xMin ?? split.threshold;
      const max = step.defaultBounds?.xMax ?? 1.0;
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'range',
        xChannel: xCh.name,
        min,
        max,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
      continue;
    }

    const yIdx = resolveChannelIndex(dataset, step.yMarker);
    if (yIdx < 0) {
      skippedSteps.push(step.id);
      continue;
    }
    const yCh = dataset.channels[yIdx];
    const yTx = options.transforms?.[yCh.name] ?? defaultTransformForChannel(yCh, dataset.modality);
    const xSplit = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
    const ySplit = detectBimodalThreshold(dataset.columns[yIdx], parentMask, yTx);

    if (step.gateType === 'polygon') {
      const verts: Array<[number, number]> =
        step.defaultBounds?.polygon ??
        (/singlet/i.test(step.name)
          ? [
              [0.14, 0.11],
              [0.92, 0.78],
              [0.86, 0.96],
              [0.11, 0.24],
            ]
          : /lymph/i.test(step.name)
            ? [
                [0.2, 0.04],
                [0.52, 0.04],
                [0.52, 0.25],
                [0.2, 0.25],
              ]
            : [
                [0.18, 0.04],
                [0.95, 0.04],
                [0.95, 0.85],
                [0.18, 0.85],
              ]);
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'polygon',
        xChannel: xCh.name,
        yChannel: yCh.name,
        vertices: verts,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    } else if (step.gateType === 'ellipse') {
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'ellipse',
        xChannel: xCh.name,
        yChannel: yCh.name,
        cx: 0.55,
        cy: 0.55,
        rx: 0.3,
        ry: 0.25,
        angleRad: 0.2,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    } else if (step.gateType === 'quadrant') {
      const [cx, cy] = step.defaultBounds?.quadrantCenter ?? [xSplit.threshold, ySplit.threshold];
      const xLabel = xCh.stain || xCh.name;
      const yLabel = yCh.stain || yCh.name;
      const quadSpecs: Array<{ region: 'Q1' | 'Q2' | 'Q3' | 'Q4'; suffix: string }> = [
        { region: 'Q1', suffix: `${xLabel}- ${yLabel}+` },
        { region: 'Q2', suffix: `${xLabel}+ ${yLabel}+` },
        { region: 'Q3', suffix: `${xLabel}+ ${yLabel}-` },
        { region: 'Q4', suffix: `${xLabel}- ${yLabel}-` },
      ];
      for (const q of quadSpecs) {
        addTemplateGate({
          id: `${step.id}_${q.region.toLowerCase()}`,
          name: `${step.name} ${q.region} (${q.suffix})`,
          parentId: step.parentId,
          type: 'quadrant',
          xChannel: xCh.name,
          yChannel: yCh.name,
          cx,
          cy,
          region: q.region,
          coordinateSpace: 'display',
          metadata: { proposedBy: 'template', rationale: step.description },
        });
      }
    } else {
      // Rectangle with smart polarity inference from step name (e.g. Live = negative, B cells = x- y+)
      const xNeg = /live|cisplatin-|cd3-|cd4-/i.test(step.name) || /cd3- /i.test(step.description);
      const yPos = /cd19\+|cd56\+|cd8\+/i.test(step.name) && !/cd3\+/i.test(step.name);
      const xMin = step.defaultBounds?.xMin ?? (xNeg ? 0.0 : xSplit.threshold);
      const xMax = step.defaultBounds?.xMax ?? (xNeg ? xSplit.threshold : 1.0);
      const yMin = step.defaultBounds?.yMin ?? (yPos ? ySplit.threshold : 0.0);
      const yMax = step.defaultBounds?.yMax ?? (yPos ? 1.0 : yCh.isScatterOrTime ? 0.9 : ySplit.threshold);
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'rectangle',
        xChannel: xCh.name,
        yChannel: yCh.name,
        xMin,
        xMax,
        yMin,
        yMax,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    }
  }

  const evaluation: GateEvaluationResult = {
    order: gates.map((g) => g.id),
    masks: tplMasks,
    counts: tplCounts,
  };
  return { gates, evaluation, skippedSteps };
}

export { inverseTransformValue };
