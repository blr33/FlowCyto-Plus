import { formatSpilloverKeyword } from './codecs/fcs.js';
import { detectBimodalThreshold } from './gating.js';
import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  ChannelMeta,
  CompensationMatrix,
  FcsDataset,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
} from './types.js';

/** Invert a square matrix using Gauss-Jordan elimination with partial pivoting (Float64). */
export function invertMatrix(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length;
  if (n === 0) {
    throw new Error('Cannot invert an empty matrix');
  }
  const a: Float64Array[] = Array.from({ length: n }, (_, i) => {
    const srcRow = matrix[i];
    if (!srcRow || srcRow.length !== n) {
      throw new Error(
        `Matrix must be square (${n}x${n}), but row ${i} has length ${srcRow?.length ?? 0}`,
      );
    }
    const row = new Float64Array(2 * n);
    for (let j = 0; j < n; j++) {
      const val = srcRow[j];
      if (!Number.isFinite(val)) {
        throw new Error(`Matrix contains non-finite value (${val}) at [${i}, ${j}]`);
      }
      row[j] = val;
    }
    row[n + i] = 1;
    return row;
  });

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(a[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(a[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-12) {
      throw new Error(`Matrix is singular or nearly singular at pivot column ${col}`);
    }
    if (pivotRow !== col) {
      const tmp = a[col];
      a[col] = a[pivotRow];
      a[pivotRow] = tmp;
    }
    const pivotVal = a[col][col];
    const rowCol = a[col];
    for (let j = col; j < 2 * n; j++) {
      rowCol[j] /= pivotVal;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      const rowR = a[r];
      for (let j = col; j < 2 * n; j++) {
        rowR[j] -= factor * rowCol[j];
      }
    }
  }

  return Array.from({ length: n }, (_, i) => {
    const out = new Array<number>(n);
    for (let j = 0; j < n; j++) {
      const v = a[i][n + j];
      if (!Number.isFinite(v)) {
        throw new Error(`Matrix inversion produced non-finite value at [${i}, ${j}]`);
      }
      out[j] = v;
    }
    return out;
  });
}

/** Symmetric cyclic Jacobi eigendecomposition returning eigenvalues of a real symmetric matrix. */
export function symmetricEigenvalues(mat: readonly (readonly number[])[]): number[] {
  const n = mat.length;
  if (n === 0) return [];
  if (n === 1) return [mat[0][0]];
  const A = mat.map((r) => Float64Array.from(r));

  for (let sweep = 0; sweep < 50; sweep++) {
    let maxOff = 0;
    let diagScale = 1e-12;
    for (let i = 0; i < n; i++) {
      const dAbs = Math.abs(A[i][i]);
      if (dAbs > diagScale) diagScale = dAbs;
      for (let j = i + 1; j < n; j++) {
        const v = Math.abs(A[i][j]);
        if (v > maxOff) maxOff = v;
      }
    }
    if (maxOff <= 1e-12 * diagScale) break;

    const thresh = sweep < 3 ? (0.2 * maxOff) / (n * n) : 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p][q];
        const absApq = Math.abs(apq);
        if (absApq <= 1e-15 * diagScale || absApq < thresh) continue;

        const app = A[p][p];
        const aqq = A[q][q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
        const c = 1 / Math.hypot(1, t);
        const s = t * c;

        A[p][p] = app - t * apq;
        A[q][q] = aqq + t * apq;
        A[p][q] = 0;
        A[q][p] = 0;

        for (let k = 0; k < n; k++) {
          if (k === p || k === q) continue;
          const akp = A[k][p];
          const akq = A[k][q];
          const np = c * akp - s * akq;
          const nq = s * akp + c * akq;
          A[k][p] = np;
          A[p][k] = np;
          A[k][q] = nq;
          A[q][k] = nq;
        }
      }
    }
  }

  return Array.from({ length: n }, (_, i) => A[i][i]);
}

/** Compute exact 2-norm condition number sqrt(lambda_max(M^T M) / lambda_min(M^T M)). */
export function matrixConditionNumber(M: readonly (readonly number[])[]): number {
  const rows = M.length;
  const cols = M[0]?.length ?? 0;
  if (rows === 0 || cols === 0) return 1;
  // Gram matrix G = M^T M (cols x cols)
  const G: number[][] = Array.from({ length: cols }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < cols; i++) {
    for (let j = i; j < cols; j++) {
      let sum = 0;
      for (let r = 0; r < rows; r++) {
        sum += M[r][i] * M[r][j];
      }
      G[i][j] = sum;
      G[j][i] = sum;
    }
  }
  const eigs = symmetricEigenvalues(G);
  const maxEig = Math.max(...eigs);
  const minEig = Math.min(...eigs);
  if (minEig <= 1e-15) return Infinity;
  return Math.sqrt(maxEig / minEig);
}

/** Build a CompensationMatrix object with precomputed inverse and condition number. */
export function buildCompensationMatrix(
  spill: SpilloverMatrixData,
  id = 'comp_matrix',
  name = 'Compensation Matrix',
): CompensationMatrix {
  const inverse = invertMatrix(spill.matrix);
  const conditionNumber = matrixConditionNumber(spill.matrix);
  return {
    id,
    name,
    channels: [...spill.channels],
    spillover: spill.matrix.map((r) => [...r]),
    inverse,
    conditionNumber,
  };
}

function extractFiniteSorted(arr: Float32Array | number[]): Float64Array {
  const n = arr.length;
  if (n === 0) return new Float64Array(0);
  const out = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (Number.isFinite(v)) out[k++] = v;
  }
  const view = k === n ? out : out.subarray(0, k);
  view.sort();
  return view;
}

function medianOf(arr: Float32Array | number[]): number {
  const copy = extractFiniteSorted(arr);
  if (copy.length === 0) return 0;
  const mid = copy.length >>> 1;
  return copy.length % 2 === 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

function quantileOf(arr: Float32Array | number[], q: number): number {
  const copy = extractFiniteSorted(arr);
  if (copy.length === 0) return 0;
  const pos = Math.max(0, Math.min(copy.length - 1, q * (copy.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(copy.length - 1, lo + 1);
  return copy[lo] + (pos - lo) * (copy[hi] - copy[lo]);
}

/** Trimmed 1D Otsu split on [p01, p995] range so single bright outliers never collapse peaks into bin 0. */
function trimmedOtsuThreshold(values: Float32Array): number {
  const n = values.length;
  if (n === 0) return 0;
  const lo = quantileOf(values, 0.01);
  const hi = quantileOf(values, 0.995);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return lo;
  const bins = 128;
  const hist = new Uint32Array(bins);
  const scale = (bins - 1) / (hi - lo);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || v < lo || v > hi) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - lo) * scale)));
    hist[b]++;
    total++;
  }
  if (total === 0) return 0.5 * (lo + hi);
  let sumAll = 0;
  for (let i = 0; i < bins; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestBin = Math.floor(bins / 2);
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > maxVar) {
      maxVar = between;
      bestBin = i;
    }
  }
  return lo + ((bestBin + 0.5) / bins) * (hi - lo);
}

/**
 * Robustly split positive vs negative populations in single-stain / spectral controls
 * using Logicle display-space bimodal valley detection (immune to bright aggregate outliers).
 */
function splitControlPositiveNegative(
  values: Float32Array,
  ch?: ChannelMeta,
  modality = 'conventional',
): { posIndices: number[]; negIndices: number[] } {
  const n = values.length;
  const posIndices: number[] = [];
  const negIndices: number[] = [];
  if (n === 0) return { posIndices, negIndices };

  const p995 = quantileOf(values, 0.995);
  const safeTop = Math.max(
    ch && ch.range > 1000 ? ch.range : 262144,
    Math.min(1e7, Number.isFinite(p995) && p995 > 0 ? p995 * 1.15 : 262144),
  );
  let tx: TransformSpec;
  if (ch) {
    const baseTx = defaultTransformForChannel(ch, modality);
    tx = baseTx.type === 'logicle' ? { ...baseTx, T: safeTop } : { type: 'logicle', T: safeTop, W: 0.5, M: 4.5, A: 0 };
  } else {
    tx = { type: 'logicle', T: safeTop, W: 0.5, M: 4.5, A: 0 };
  }

  const txVals = transformColumn(values, tx);
  const split = detectBimodalThreshold(values, null, tx);
  const thresh = split.isBimodal ? split.threshold : trimmedOtsuThreshold(txVals);

  for (let e = 0; e < n; e++) {
    const raw = values[e];
    const txVal = txVals[e];
    if (!Number.isFinite(raw) || !Number.isFinite(txVal)) continue;
    if (txVal >= thresh) posIndices.push(e);
    else negIndices.push(e);
  }
  return { posIndices, negIndices };
}

function getChannelIdx(ds: FcsDataset, name: string): number {
  const idx = ds.channels.findIndex((c) => c.name === name);
  if (idx < 0) {
    throw new Error(`Channel "${name}" not found in "${ds.sampleName}"`);
  }
  return idx;
}

/**
 * Compute an N x N fluorescence spillover matrix from an optional unstained control
 * and per-channel single-stain compensation controls.
 */
export function computeSpilloverFromControls(options: {
  unstained?: FcsDataset;
  singleStains: Record<string, FcsDataset>;
  channels?: string[];
  id?: string;
  name?: string;
}): CompensationMatrix {
  const channels = options.channels ?? Object.keys(options.singleStains);
  const k = channels.length;
  if (k === 0) {
    throw new Error('computeSpilloverFromControls requires at least one channel');
  }

  // Optional unstained baseline medians per channel
  const unstainedMeds = new Float64Array(k);
  if (options.unstained) {
    for (let j = 0; j < k; j++) {
      const col = options.unstained.columns[getChannelIdx(options.unstained, channels[j])];
      unstainedMeds[j] = medianOf(col);
    }
  }

  const spillover: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => (i === j ? 1.0 : 0.0)),
  );

  for (let i = 0; i < k; i++) {
    const chName = channels[i];
    const ctrl = options.singleStains[chName];
    if (!ctrl) {
      throw new Error(`Missing single-stain control for channel "${chName}"`);
    }
    const primaryIdx = getChannelIdx(ctrl, chName);
    const primaryCol = ctrl.columns[primaryIdx];
    const { posIndices, negIndices } = splitControlPositiveNegative(
      primaryCol,
      ctrl.channels[primaryIdx],
      ctrl.modality,
    );

    // Fallback to upper/lower quartiles if control has poor split
    if (posIndices.length < 10) {
      const q75 = quantileOf(primaryCol, 0.75);
      posIndices.length = 0;
      for (let e = 0; e < ctrl.eventCount; e++) {
        const v = primaryCol[e];
        if (Number.isFinite(v) && v >= q75) posIndices.push(e);
      }
    }

    const useInternalNeg = negIndices.length >= Math.max(20, ctrl.eventCount * 0.1);
    const colIndices = channels.map((c) => getChannelIdx(ctrl, c));

    const posMed = new Float64Array(k);
    const negMed = new Float64Array(k);

    for (let j = 0; j < k; j++) {
      const col = ctrl.columns[colIndices[j]];
      const posVals = new Float32Array(posIndices.length);
      for (let p = 0; p < posIndices.length; p++) posVals[p] = col[posIndices[p]];
      posMed[j] = medianOf(posVals);

      if (useInternalNeg) {
        const negVals = new Float32Array(negIndices.length);
        for (let q = 0; q < negIndices.length; q++) negVals[q] = col[negIndices[q]];
        negMed[j] = medianOf(negVals);
      } else if (options.unstained) {
        negMed[j] = unstainedMeds[j];
      } else {
        negMed[j] = quantileOf(col, 0.1);
      }
    }

    const primaryDelta = posMed[i] - negMed[i];
    if (!Number.isFinite(primaryDelta) || primaryDelta <= 1e-6) {
      throw new Error(
        `Single-stain control for "${chName}" has non-positive or invalid primary signal delta (${primaryDelta})`,
      );
    }

    for (let j = 0; j < k; j++) {
      if (i === j) {
        spillover[i][j] = 1.0;
      } else {
        const rawRatio = (posMed[j] - negMed[j]) / primaryDelta;
        if (!Number.isFinite(rawRatio)) {
          throw new Error(
            `Single-stain control for "${chName}" produced non-finite spillover ratio into "${channels[j]}"`,
          );
        }
        spillover[i][j] = Math.max(-0.05, Math.min(5.0, rawRatio));
      }
    }
  }

  return buildCompensationMatrix(
    { channels, matrix: spillover, sourceKeyword: 'computed' },
    options.id ?? 'auto_comp',
    options.name ?? 'Auto-Computed Compensation Matrix',
  );
}

/**
 * Apply fluorescence compensation (x = (S^{-1})^T y) across all events in an FcsDataset.
 * Operates strictly on columnar Float32Array buffers without mutating the input dataset.
 */
export function applyCompensation(
  dataset: FcsDataset,
  comp: CompensationMatrix | SpilloverMatrixData,
): FcsDataset {
  const channels = comp.channels;
  const inv = 'inverse' in comp ? comp.inverse : invertMatrix(comp.matrix);
  const spillover = 'spillover' in comp ? comp.spillover : comp.matrix;
  const k = channels.length;

  const colIdx = channels.map((c) => getChannelIdx(dataset, c));
  const n = dataset.eventCount;

  // Clone columns array; allocate fresh Float32Arrays for compensated channels
  const newColumns = dataset.columns.map((col, idx) =>
    colIdx.includes(idx) ? new Float32Array(n) : col,
  );

  // Pre-extract flat inverse transposed matrix: invT[i * k + j] = inv[j][i]
  const invT = new Float64Array(k * k);
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      invT[i * k + j] = inv[j][i];
    }
  }

  const srcCols = colIdx.map((idx) => dataset.columns[idx]);
  const dstCols = colIdx.map((idx) => newColumns[idx]);
  const yBuf = new Float64Array(k);

  for (let e = 0; e < n; e++) {
    for (let j = 0; j < k; j++) {
      yBuf[j] = srcCols[j][e];
    }
    for (let i = 0; i < k; i++) {
      const rowOff = i * k;
      let sum = 0;
      for (let j = 0; j < k; j++) {
        sum += invT[rowOff + j] * yBuf[j];
      }
      dstCols[i][e] = sum;
    }
  }

  // Strip $SPILLOVER / $SPILL / SPILL from returned compensated dataset to prevent double-compensation on re-import
  const newKeywords: Record<string, string> = {};
  for (const [key, val] of Object.entries(dataset.keywords)) {
    const upper = key.toUpperCase();
    if (upper === '$SPILLOVER' || upper === '$SPILL' || upper === 'SPILL') continue;
    newKeywords[key] = val;
  }
  newKeywords.FLOWCYTO_COMPENSATED = 'true';
  newKeywords.FLOWCYTO_APPLIED_SPILLOVER = formatSpilloverKeyword({
    channels: [...channels],
    matrix: spillover.map((r) => [...r]),
    sourceKeyword: '$SPILLOVER',
  });

  return {
    ...dataset,
    keywords: newKeywords,
    columns: newColumns,
    spillover: undefined,
  };
}

/**
 * Compute Roederer's Spillover Spreading Matrix (SSM) on compensated single-stain controls
 * or a compensated dataset: SSM[i][j] = sqrt(max(0, σ_pos(j)^2 - σ_neg(j)^2)) / sqrt(ΔF_i).
 */
export function computeSpilloverSpreadingMatrix(
  datasetOrControls: FcsDataset | Record<string, FcsDataset>,
  comp: CompensationMatrix,
): number[][] {
  const channels = comp.channels;
  const k = channels.length;
  const ssm: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const isSingleDataset = 'columns' in datasetOrControls;

  for (let i = 0; i < k; i++) {
    const rawDs = isSingleDataset
      ? (datasetOrControls as FcsDataset)
      : (datasetOrControls as Record<string, FcsDataset>)[channels[i]];
    if (!rawDs) continue;
    const alreadyCompensated =
      rawDs.keywords?.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true';
    const ds = alreadyCompensated ? rawDs : applyCompensation(rawDs, comp);
    const pIdx = getChannelIdx(ds, channels[i]);
    const pCol = ds.columns[pIdx];
    const q80 = quantileOf(pCol, 0.8);
    const q20 = quantileOf(pCol, 0.2);

    const posIdx: number[] = [];
    const negIdx: number[] = [];
    for (let e = 0; e < ds.eventCount; e++) {
      const v = pCol[e];
      if (!Number.isFinite(v)) continue;
      if (v >= q80) posIdx.push(e);
      else if (v <= q20) negIdx.push(e);
    }
    if (posIdx.length < 10 || negIdx.length < 10) continue;

    const pPos = new Float32Array(posIdx.length);
    const pNeg = new Float32Array(negIdx.length);
    for (let u = 0; u < posIdx.length; u++) pPos[u] = pCol[posIdx[u]];
    for (let u = 0; u < negIdx.length; u++) pNeg[u] = pCol[negIdx[u]];
    const deltaF = Math.max(1, medianOf(pPos) - medianOf(pNeg));
    const sqrtDeltaF = Math.sqrt(deltaF);

    for (let j = 0; j < k; j++) {
      if (i === j) {
        ssm[i][j] = 0;
        continue;
      }
      const sCol = ds.columns[getChannelIdx(ds, channels[j])];
      const sPos: number[] = [];
      const sNeg: number[] = [];
      for (let u = 0; u < posIdx.length; u++) {
        const v = sCol[posIdx[u]];
        if (Number.isFinite(v)) sPos.push(v);
      }
      for (let u = 0; u < negIdx.length; u++) {
        const v = sCol[negIdx[u]];
        if (Number.isFinite(v)) sNeg.push(v);
      }
      if (sPos.length === 0 || sNeg.length === 0) continue;

      const sigmaPos = Math.max(0, quantileOf(sPos, 0.8413) - medianOf(sPos));
      const sigmaNeg = Math.max(0, quantileOf(sNeg, 0.8413) - medianOf(sNeg));
      const spreadVar = Math.max(0, sigmaPos * sigmaPos - sigmaNeg * sigmaNeg);
      ssm[i][j] = Number((Math.sqrt(spreadVar) / sqrtDeltaF).toFixed(4));
    }
  }

  return ssm;
}

/**
 * Extract normalized full-spectrum reference signatures from single-stain controls
 * and an optional unstained control (with explicit Autofluorescence endmember).
 */
export function extractSpectralSignatures(options: {
  unstained?: FcsDataset;
  singleStains: Record<string, FcsDataset>;
  detectors: string[];
  includeAutofluorescence?: boolean;
  id?: string;
  name?: string;
  method?: 'ols' | 'wls' | 'nnls';
}): SpectralUnmixingModel {
  const { detectors, singleStains, unstained } = options;
  const includeAutofluorescence = options.includeAutofluorescence ?? Boolean(unstained);
  const fluorNames = Object.keys(singleStains);
  const endmembers = includeAutofluorescence
    ? [...fluorNames, 'Autofluorescence']
    : [...fluorNames];

  const D = detectors.length;
  const F = endmembers.length;
  if (D === 0) {
    throw new Error('extractSpectralSignatures requires at least one detector channel');
  }
  if (fluorNames.length === 0) {
    throw new Error('extractSpectralSignatures requires at least one single-stain control');
  }
  const signatures: number[][] = Array.from({ length: D }, () => new Array<number>(F).fill(0));

  // Unstained median spectrum (used as AF endmember and fallback background)
  const unstainedVec = new Float64Array(D);
  if (unstained) {
    for (let d = 0; d < D; d++) {
      unstainedVec[d] = medianOf(unstained.columns[getChannelIdx(unstained, detectors[d])]);
    }
  }

  // Extract each fluorophore signature by subtracting negative population from positive population
  for (let f = 0; f < fluorNames.length; f++) {
    const fName = fluorNames[f];
    const ctrl = singleStains[fName];
    const detCols = detectors.map((det) => ctrl.columns[getChannelIdx(ctrl, det)]);

    // Rank events by total L2 spectral energy to robustly split positive vs negative beads/cells
    const energy = new Float32Array(ctrl.eventCount);
    for (let e = 0; e < ctrl.eventCount; e++) {
      let s = 0;
      for (let d = 0; d < D; d++) {
        const v = detCols[d][e];
        s += v * v;
      }
      energy[e] = Math.sqrt(s);
    }

    const { posIndices: posIdx, negIndices: negIdx } = splitControlPositiveNegative(energy);
    if (posIdx.length < 10) {
      const q75 = quantileOf(energy, 0.75);
      posIdx.length = 0;
      for (let e = 0; e < ctrl.eventCount; e++) {
        const v = energy[e];
        if (Number.isFinite(v) && v >= q75) posIdx.push(e);
      }
    }

    const useInternalNeg = negIdx.length >= Math.max(20, ctrl.eventCount * 0.1);
    const rawSig = new Float64Array(D);
    let maxVal = 0;
    for (let d = 0; d < D; d++) {
      const col = detCols[d];
      const posVals = new Float32Array(posIdx.length);
      for (let u = 0; u < posIdx.length; u++) posVals[u] = col[posIdx[u]];
      const pMed = medianOf(posVals);

      let nMed: number;
      if (useInternalNeg) {
        const negVals = new Float32Array(negIdx.length);
        for (let u = 0; u < negIdx.length; u++) negVals[u] = col[negIdx[u]];
        nMed = medianOf(negVals);
      } else {
        nMed = unstainedVec[d];
      }
      const diff = Math.max(0, pMed - nMed);
      rawSig[d] = diff;
      if (diff > maxVal) maxVal = diff;
    }

    if (!(maxVal > 1e-9)) {
      throw new Error(
        `Single-stain spectral control "${fName}" produced an all-zero signature across all ${D} detectors`,
      );
    }
    for (let d = 0; d < D; d++) {
      signatures[d][f] = rawSig[d] / maxVal;
    }
  }

  // Autofluorescence endmember column
  if (includeAutofluorescence) {
    const afCol = F - 1;
    let maxAf = 0;
    for (let d = 0; d < D; d++) {
      const v = Math.max(0, unstainedVec[d]);
      if (v > maxAf) maxAf = v;
    }
    if (!(maxAf > 1e-9)) {
      throw new Error(
        'Autofluorescence endmember produced an all-zero signature across all detectors',
      );
    }
    for (let d = 0; d < D; d++) {
      signatures[d][afCol] = Math.max(0, unstainedVec[d]) / maxAf;
    }
  }

  const conditionNumber = matrixConditionNumber(signatures);

  return {
    id: options.id ?? 'spectral_unmix_model',
    name: options.name ?? 'Full-Spectrum Unmixing Model',
    detectors: [...detectors],
    endmembers,
    signatures,
    includeAutofluorescence,
    conditionNumber,
    method: options.method ?? 'ols',
  };
}

/** Preallocated flat typed scratch buffers for zero-allocation per-event Lawson-Hanson NNLS. */
export interface NnlsScratch {
  inPassive: Uint8Array;
  passive: Int32Array;
  s: Float64Array;
  aug: Float64Array;
  sSub: Float64Array;
}

export function createNnlsScratch(F: number): NnlsScratch {
  return {
    inPassive: new Uint8Array(F),
    passive: new Int32Array(F),
    s: new Float64Array(F),
    aug: new Float64Array(F * (F + 1)),
    sSub: new Float64Array(F),
  };
}

/**
 * Solve small symmetric linear system A x = b in-place using a preallocated flat augmented matrix.
 * Zero heap allocations per call.
 */
function solveSmallLinearSystemFlat(
  G: readonly Float64Array[],
  c: Float64Array,
  passive: Int32Array,
  m: number,
  aug: Float64Array,
  solOut: Float64Array,
): void {
  const stride = m + 1;
  let maxDiag = 0;
  for (let i = 0; i < m; i++) {
    const rowOff = i * stride;
    const gi = G[passive[i]];
    for (let j = 0; j < m; j++) {
      const val = gi[passive[j]];
      aug[rowOff + j] = val;
      if (i === j && Number.isFinite(val)) {
        const absD = Math.abs(val);
        if (absD > maxDiag) maxDiag = absD;
      }
    }
    aug[rowOff + m] = c[passive[i]];
  }
  const scale = Math.max(1, maxDiag);
  const pivTol = 1e-14 * scale;
  const reg = 1e-10 * scale;

  for (let col = 0; col < m; col++) {
    let piv = col;
    let maxV = Math.abs(aug[col * stride + col]);
    for (let r = col + 1; r < m; r++) {
      const v = Math.abs(aug[r * stride + col]);
      if (v > maxV) {
        maxV = v;
        piv = r;
      }
    }
    if (!Number.isFinite(maxV) || maxV < pivTol) {
      // Scale-aware Tikhonov micro-regularization for numerical safety
      const cur = aug[piv * stride + col];
      aug[piv * stride + col] = Number.isFinite(cur) ? cur + (cur < 0 ? -reg : reg) : reg;
    }
    if (piv !== col) {
      const offA = col * stride;
      const offB = piv * stride;
      for (let j = col; j <= m; j++) {
        const tmp = aug[offA + j];
        aug[offA + j] = aug[offB + j];
        aug[offB + j] = tmp;
      }
    }
    const colOff = col * stride;
    const invDiv = 1 / aug[colOff + col];
    for (let j = col; j <= m; j++) aug[colOff + j] *= invDiv;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const rOff = r * stride;
      const f = aug[rOff + col];
      if (f === 0) continue;
      for (let j = col; j <= m; j++) aug[rOff + j] -= f * aug[colOff + j];
    }
  }

  for (let i = 0; i < m; i++) solOut[i] = aug[i * stride + m];
}

/**
 * Solve flat F x F linear system A x = b in-place into preallocated flat augmented matrix aug (F x (F+1)).
 */
function solveFlatSystemInPlace(
  Aflat: Float64Array,
  b: Float64Array,
  F: number,
  aug: Float64Array,
  xOut: Float64Array,
): void {
  const stride = F + 1;
  let maxDiag = 0;
  for (let i = 0; i < F; i++) {
    const aOff = i * F;
    const rowOff = i * stride;
    for (let j = 0; j < F; j++) {
      const val = Aflat[aOff + j];
      aug[rowOff + j] = val;
      if (i === j && Number.isFinite(val)) {
        const absD = Math.abs(val);
        if (absD > maxDiag) maxDiag = absD;
      }
    }
    aug[rowOff + F] = b[i];
  }
  const scale = Math.max(1, maxDiag);
  const pivTol = 1e-14 * scale;
  const reg = 1e-10 * scale;

  for (let col = 0; col < F; col++) {
    let piv = col;
    let maxV = Math.abs(aug[col * stride + col]);
    for (let r = col + 1; r < F; r++) {
      const v = Math.abs(aug[r * stride + col]);
      if (v > maxV) {
        maxV = v;
        piv = r;
      }
    }
    if (!Number.isFinite(maxV) || maxV < pivTol) {
      const cur = aug[piv * stride + col];
      aug[piv * stride + col] = Number.isFinite(cur) ? cur + (cur < 0 ? -reg : reg) : reg;
    }
    if (piv !== col) {
      const offA = col * stride;
      const offB = piv * stride;
      for (let j = col; j <= F; j++) {
        const tmp = aug[offA + j];
        aug[offA + j] = aug[offB + j];
        aug[offB + j] = tmp;
      }
    }
    const colOff = col * stride;
    const invDiv = 1 / aug[colOff + col];
    for (let j = col; j <= F; j++) aug[colOff + j] *= invDiv;
    for (let r = 0; r < F; r++) {
      if (r === col) continue;
      const rOff = r * stride;
      const f = aug[rOff + col];
      if (f === 0) continue;
      for (let j = col; j <= F; j++) aug[rOff + j] -= f * aug[colOff + j];
    }
  }

  for (let i = 0; i < F; i++) xOut[i] = aug[i * stride + F];
}

/**
 * Exact Lawson-Hanson (1974) active-set Non-Negative Least Squares (NNLS) solver:
 * minimizes ||M x - y||_2^2 subject to x >= 0, given precomputed Gram G = M^T M and c = M^T y.
 * Pass a preallocated NnlsScratch from createNnlsScratch(F) for zero-allocation per-event execution.
 */
export function solveNnlsFromGram(
  G: readonly Float64Array[],
  c: Float64Array,
  xOut: Float64Array,
  scratch?: NnlsScratch,
): void {
  const F = c.length;
  xOut.fill(0);
  if (F === 0 || G.length < F) return;

  // Guard non-finite inputs in c or G before active-set iteration
  for (let i = 0; i < F; i++) {
    if (!Number.isFinite(c[i])) return;
    const gi = G[i];
    if (!gi || gi.length < F) return;
    for (let j = 0; j < F; j++) {
      if (!Number.isFinite(gi[j])) return;
    }
  }

  const buf = scratch ?? createNnlsScratch(F);
  const { inPassive, passive, s, aug, sSub } = buf;
  inPassive.fill(0);
  const maxIter = 5 * F;

  for (let iter = 0; iter < maxIter; iter++) {
    // Compute negative gradient w = c - G * x
    let bestJ = -1;
    let maxW = 1e-11;
    for (let j = 0; j < F; j++) {
      if (inPassive[j]) continue;
      // Skip degenerate zero/non-positive diagonal variables
      if (!(G[j][j] > 1e-15)) continue;
      let gx = 0;
      const gj = G[j];
      for (let k = 0; k < F; k++) gx += gj[k] * xOut[k];
      const wj = c[j] - gx;
      if (Number.isFinite(wj) && wj > maxW) {
        maxW = wj;
        bestJ = j;
      }
    }
    if (bestJ < 0) break; // KKT optimality satisfied!

    inPassive[bestJ] = 1;

    // Inner loop: move x toward unconstrained solution s on passive set P
    for (let inner = 0; inner < maxIter; inner++) {
      let m = 0;
      for (let j = 0; j < F; j++) {
        if (inPassive[j]) passive[m++] = j;
      }
      if (m === 0) break;

      solveSmallLinearSystemFlat(G, c, passive, m, aug, sSub);
      s.fill(0);
      let minS = Infinity;
      let allFinite = true;
      for (let idx = 0; idx < m; idx++) {
        const val = sSub[idx];
        if (!Number.isFinite(val)) {
          allFinite = false;
          break;
        }
        s[passive[idx]] = val;
        if (val < minS) minS = val;
      }
      if (!allFinite) {
        inPassive[bestJ] = 0;
        break;
      }

      if (minS > 0) {
        for (let j = 0; j < F; j++) xOut[j] = s[j];
        break;
      }

      // Interpolate to boundary
      let alpha = Infinity;
      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        if (s[j] <= 0) {
          const denom = xOut[j] - s[j];
          if (denom > 0) {
            const ratio = xOut[j] / denom;
            if (ratio < alpha) alpha = ratio;
          }
        }
      }
      if (!Number.isFinite(alpha)) alpha = 0;

      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        xOut[j] += alpha * (s[j] - xOut[j]);
        if (xOut[j] <= 1e-12) {
          xOut[j] = 0;
          inPassive[j] = 0;
        }
      }
    }
  }
}

export interface SpectralUnmixResult {
  dataset: FcsDataset;
  method: 'ols' | 'wls' | 'nnls';
  /** Per-event RMS spectral unmixing residual */
  rmsResiduals: Float32Array;
  meanRmsResidual: number;
}

/**
 * Unmix a full-spectrum FcsDataset using OLS ((M^T M)^{-1} M^T y),
 * Poisson-weighted WLS ((M^T W M)^{-1} M^T W y), or
 * Lawson-Hanson active-set NNLS (min_{x >= 0} ||M x - y||_2).
 */
export function unmixSpectral(
  dataset: FcsDataset,
  model: SpectralUnmixingModel,
  method: 'ols' | 'wls' | 'nnls' = model.method ?? 'ols',
): SpectralUnmixResult {
  const { detectors, endmembers, signatures } = model;
  const D = detectors.length;
  const F = endmembers.length;
  const n = dataset.eventCount;

  if (D === 0) {
    throw new Error('unmixSpectral requires at least one detector channel');
  }
  if (F === 0) {
    throw new Error('unmixSpectral requires at least one endmember in the spectral model');
  }
  if (signatures.length !== D || signatures.some((row) => !row || row.length !== F)) {
    throw new Error(
      `Spectral signature matrix dimensions do not match ${D} detectors x ${F} endmembers`,
    );
  }

  const detIdxSet = new Set<number>();
  const detCols = detectors.map((det) => {
    const idx = getChannelIdx(dataset, det);
    detIdxSet.add(idx);
    return dataset.columns[idx];
  });

  // Flat signature matrix Mflat[d * F + f] for cache-friendly inner loops
  const Mflat = new Float64Array(D * F);
  for (let d = 0; d < D; d++) {
    const row = signatures[d];
    const off = d * F;
    for (let f = 0; f < F; f++) Mflat[off + f] = row[f];
  }

  // Precompute Gram matrix G = M^T M (F x F)
  const G: Float64Array[] = Array.from({ length: F }, () => new Float64Array(F));
  for (let i = 0; i < F; i++) {
    for (let j = i; j < F; j++) {
      let s = 0;
      for (let d = 0; d < D; d++) s += Mflat[d * F + i] * Mflat[d * F + j];
      G[i][j] = s;
      G[j][i] = s;
    }
  }

  // Allocate unmixed endmember columns
  const unmixedCols: Float32Array[] = Array.from({ length: F }, () => new Float32Array(n));
  const rmsResiduals = new Float32Array(n);
  const invSqrtD = 1 / Math.sqrt(Math.max(1, D));
  let sumRms = 0;
  let validRmsCount = 0;

  if (method === 'ols') {
    const Ginv = invertMatrix(G.map((r) => Array.from(r)));
    // Pseudoinverse P = G^{-1} M^T (F x D)
    const P = new Float64Array(F * D);
    for (let f = 0; f < F; f++) {
      for (let d = 0; d < D; d++) {
        let s = 0;
        for (let k = 0; k < F; k++) s += Ginv[f][k] * Mflat[d * F + k];
        P[f * D + d] = s;
      }
    }

    const y = new Float64Array(D);
    const x = new Float64Array(F);
    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) y[d] = detCols[d][e];
      for (let f = 0; f < F; f++) {
        let s = 0;
        const off = f * D;
        for (let d = 0; d < D; d++) s += P[off + d] * y[d];
        x[f] = s;
        unmixedCols[f][e] = s;
      }
      let sqErr = 0;
      for (let d = 0; d < D; d++) {
        let pred = 0;
        const mOff = d * F;
        for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
        const diff = y[d] - pred;
        sqErr += diff * diff;
      }
      const rms = Math.sqrt(sqErr) * invSqrtD;
      rmsResiduals[e] = rms;
      if (Number.isFinite(rms)) {
        sumRms += rms;
        validRmsCount++;
      }
    }
  } else if (method === 'wls') {
    // Poisson-inspired Weighted Least Squares: w_d = 1 / (max(|y_d|, 50) + sigma0^2)
    const sigma0Sq = 400; // electronic noise floor variance (sigma0 = 20)
    const y = new Float64Array(D);
    const w = new Float64Array(D);
    const Gw = new Float64Array(F * F);
    const cw = new Float64Array(F);
    const x = new Float64Array(F);
    const aug = new Float64Array(F * (F + 1));

    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (!Number.isFinite(yd)) {
          w[d] = 0;
        } else {
          const absY = yd >= 0 ? yd : -yd;
          w[d] = 1 / ((absY > 50 ? absY : 50) + sigma0Sq);
        }
      }

      Gw.fill(0);
      cw.fill(0);
      for (let d = 0; d < D; d++) {
        const wd = w[d];
        if (wd === 0) continue;
        const mOff = d * F;
        const wy = wd * y[d];
        for (let i = 0; i < F; i++) {
          const mdi = Mflat[mOff + i];
          cw[i] += mdi * wy;
          const wMdi = wd * mdi;
          const gRow = i * F;
          for (let j = i; j < F; j++) {
            Gw[gRow + j] += wMdi * Mflat[mOff + j];
          }
        }
      }
      for (let i = 0; i < F; i++) {
        for (let j = i + 1; j < F; j++) {
          Gw[j * F + i] = Gw[i * F + j];
        }
      }

      solveFlatSystemInPlace(Gw, cw, F, aug, x);
      for (let f = 0; f < F; f++) unmixedCols[f][e] = x[f];

      let sqErr = 0;
      for (let d = 0; d < D; d++) {
        let pred = 0;
        const mOff = d * F;
        for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
        const diff = y[d] - pred;
        sqErr += diff * diff;
      }
      const rms = Math.sqrt(sqErr) * invSqrtD;
      rmsResiduals[e] = rms;
      if (Number.isFinite(rms)) {
        sumRms += rms;
        validRmsCount++;
      }
    }
  } else {
    // Fast preallocated Lawson-Hanson NNLS per event (zero allocations inside event loop)
    const y = new Float64Array(D);
    const c = new Float64Array(F);
    const x = new Float64Array(F);
    const scratch = createNnlsScratch(F);

    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) y[d] = detCols[d][e];
      c.fill(0);
      for (let d = 0; d < D; d++) {
        const yd = y[d];
        const mOff = d * F;
        for (let f = 0; f < F; f++) c[f] += Mflat[mOff + f] * yd;
      }
      solveNnlsFromGram(G, c, x, scratch);
      for (let f = 0; f < F; f++) unmixedCols[f][e] = x[f];

      let sqErr = 0;
      for (let d = 0; d < D; d++) {
        let pred = 0;
        const mOff = d * F;
        for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
        const diff = y[d] - pred;
        sqErr += diff * diff;
      }
      const rms = Math.sqrt(sqErr) * invSqrtD;
      rmsResiduals[e] = rms;
      if (Number.isFinite(rms)) {
        sumRms += rms;
        validRmsCount++;
      }
    }
  }

  // Construct new dataset keeping non-detector channels (e.g. FSC-A, SSC-A, Time) + unmixed endmembers
  const outChannels: ChannelMeta[] = [];
  const outColumns: Float32Array[] = [];

  for (let i = 0; i < dataset.channels.length; i++) {
    if (!detIdxSet.has(i)) {
      outChannels.push({ ...dataset.channels[i], index: outChannels.length + 1 });
      outColumns.push(dataset.columns[i]);
    }
  }
  const refRange = dataset.channels[getChannelIdx(dataset, detectors[0])]?.range ?? 262144;
  for (let f = 0; f < F; f++) {
    const name = endmembers[f];
    outChannels.push({
      index: outChannels.length + 1,
      name,
      stain: name,
      label: name,
      range: refRange,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: false,
    });
    outColumns.push(unmixedCols[f]);
  }

  // Strip all stale per-parameter ($P{k}*) and spillover/analysis keywords so re-export
  // never inherits old detector gains, amplification, voltages, or spillover matrices
  const outKeywords: Record<string, string> = {};
  for (const [key, val] of Object.entries(dataset.keywords)) {
    const upper = key.toUpperCase();
    if (/^\$P\d+/i.test(upper)) continue;
    if (
      upper === '$SPILL' ||
      upper === '$SPILLOVER' ||
      upper === 'SPILL' ||
      upper === '$BEGINANALYSIS' ||
      upper === '$ENDANALYSIS'
    ) {
      continue;
    }
    outKeywords[key] = val;
  }
  outKeywords.$PAR = String(outChannels.length);
  outKeywords.FLOWCYTO_UNMIX_METHOD = method;
  outKeywords.FLOWCYTO_UNMIX_AF = String(model.includeAutofluorescence);

  const outDataset: FcsDataset = {
    ...dataset,
    channels: outChannels,
    columns: outColumns,
    keywords: outKeywords,
    spillover: undefined,
  };

  return {
    dataset: outDataset,
    method,
    rmsResiduals,
    meanRmsResidual: validRmsCount > 0 ? sumRms / validRmsCount : 0,
  };
}
