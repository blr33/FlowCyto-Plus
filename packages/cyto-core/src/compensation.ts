import type {
  ChannelMeta,
  CompensationMatrix,
  FcsDataset,
  SpectralUnmixingModel,
  SpilloverMatrixData,
} from './types.js';

/** Invert a square matrix using Gauss-Jordan elimination with partial pivoting (Float64). */
export function invertMatrix(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length;
  if (n === 0) return [];
  const a: Float64Array[] = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(2 * n);
    for (let j = 0; j < n; j++) row[j] = matrix[i][j];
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
    if (maxAbs < 1e-12) {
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
    for (let j = 0; j < n; j++) out[j] = a[i][n + j];
    return out;
  });
}

/** Symmetric Jacobi eigendecomposition returning eigenvalues of a real symmetric matrix. */
export function symmetricEigenvalues(mat: readonly (readonly number[])[]): number[] {
  const n = mat.length;
  if (n === 0) return [];
  if (n === 1) return [mat[0][0]];
  const A = mat.map((r) => Float64Array.from(r));

  for (let sweep = 0; sweep < 60; sweep++) {
    let maxOff = 0;
    let p = 0;
    let q = 1;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const v = Math.abs(A[i][j]);
        if (v > maxOff) {
          maxOff = v;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-12) break;

    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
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

function medianOf(arr: Float32Array | number[]): number {
  if (arr.length === 0) return 0;
  const copy = Float64Array.from(arr);
  copy.sort();
  const mid = copy.length >>> 1;
  return copy.length % 2 === 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

function quantileOf(arr: Float32Array | number[], q: number): number {
  if (arr.length === 0) return 0;
  const copy = Float64Array.from(arr);
  copy.sort();
  const pos = Math.max(0, Math.min(copy.length - 1, q * (copy.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(copy.length - 1, lo + 1);
  return copy[lo] + (pos - lo) * (copy[hi] - copy[lo]);
}

/** Find optimal 1D bimodal split (Otsu threshold) on a numeric column. */
function otsuSplitThreshold(values: Float32Array): number {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || max <= min) return min;
  const bins = 128;
  const hist = new Uint32Array(bins);
  const scale = (bins - 1) / (max - min);
  for (let i = 0; i < values.length; i++) {
    const b = Math.max(0, Math.min(bins - 1, Math.floor((values[i] - min) * scale)));
    hist[b]++;
  }
  const total = values.length;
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
  return min + ((bestBin + 0.5) / bins) * (max - min);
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
    const thresh = otsuSplitThreshold(primaryCol);

    const posIndices: number[] = [];
    const negIndices: number[] = [];
    for (let e = 0; e < ctrl.eventCount; e++) {
      if (primaryCol[e] >= thresh) posIndices.push(e);
      else negIndices.push(e);
    }

    // Fallback to upper/lower quartiles if control has poor split
    if (posIndices.length < 10) {
      const q75 = quantileOf(primaryCol, 0.75);
      posIndices.length = 0;
      for (let e = 0; e < ctrl.eventCount; e++) {
        if (primaryCol[e] >= q75) posIndices.push(e);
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
    if (Math.abs(primaryDelta) < 1e-6) {
      throw new Error(`Single-stain control for "${chName}" has negligible positive signal`);
    }

    for (let j = 0; j < k; j++) {
      if (i === j) {
        spillover[i][j] = 1.0;
      } else {
        spillover[i][j] = (posMed[j] - negMed[j]) / primaryDelta;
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

  return {
    ...dataset,
    columns: newColumns,
    spillover: {
      channels: [...channels],
      matrix: spillover.map((r) => [...r]),
      sourceKeyword: '$SPILLOVER',
    },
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
    const ds = applyCompensation(rawDs, comp);
    const pIdx = getChannelIdx(ds, channels[i]);
    const pCol = ds.columns[pIdx];
    const q80 = quantileOf(pCol, 0.8);
    const q20 = quantileOf(pCol, 0.2);

    const posIdx: number[] = [];
    const negIdx: number[] = [];
    for (let e = 0; e < ds.eventCount; e++) {
      if (pCol[e] >= q80) posIdx.push(e);
      else if (pCol[e] <= q20) negIdx.push(e);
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
      const sPos = new Float32Array(posIdx.length);
      const sNeg = new Float32Array(negIdx.length);
      for (let u = 0; u < posIdx.length; u++) sPos[u] = sCol[posIdx[u]];
      for (let u = 0; u < negIdx.length; u++) sNeg[u] = sCol[negIdx[u]];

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
  method?: 'ols' | 'nnls';
}): SpectralUnmixingModel {
  const { detectors, singleStains, unstained } = options;
  const includeAutofluorescence = options.includeAutofluorescence ?? Boolean(unstained);
  const fluorNames = Object.keys(singleStains);
  const endmembers = includeAutofluorescence
    ? [...fluorNames, 'Autofluorescence']
    : [...fluorNames];

  const D = detectors.length;
  const F = endmembers.length;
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

    const thresh = otsuSplitThreshold(energy);
    const posIdx: number[] = [];
    const negIdx: number[] = [];
    for (let e = 0; e < ctrl.eventCount; e++) {
      if (energy[e] >= thresh) posIdx.push(e);
      else negIdx.push(e);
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

    const denom = maxVal > 1e-9 ? maxVal : 1;
    for (let d = 0; d < D; d++) {
      signatures[d][f] = rawSig[d] / denom;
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
    const denom = maxAf > 1e-9 ? maxAf : 1;
    for (let d = 0; d < D; d++) {
      signatures[d][afCol] = Math.max(0, unstainedVec[d]) / denom;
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

/**
 * Solve small symmetric positive-definite linear system A x = b via Gauss-Jordan.
 * Used inside the Lawson-Hanson NNLS inner loop.
 */
function solveSmallLinearSystem(
  G: readonly Float64Array[],
  c: Float64Array,
  activeSet: number[],
): Float64Array {
  const m = activeSet.length;
  const aug = Array.from({ length: m }, (_, i) => {
    const row = new Float64Array(m + 1);
    const gi = G[activeSet[i]];
    for (let j = 0; j < m; j++) row[j] = gi[activeSet[j]];
    row[m] = c[activeSet[i]];
    return row;
  });

  for (let col = 0; col < m; col++) {
    let piv = col;
    let maxV = Math.abs(aug[col][col]);
    for (let r = col + 1; r < m; r++) {
      const v = Math.abs(aug[r][col]);
      if (v > maxV) {
        maxV = v;
        piv = r;
      }
    }
    if (maxV < 1e-14) {
      // Tikhonov micro-regularization for numerical safety
      aug[piv][col] += 1e-10;
    }
    if (piv !== col) {
      const tmp = aug[col];
      aug[col] = aug[piv];
      aug[piv] = tmp;
    }
    const div = aug[col][col];
    for (let j = col; j <= m; j++) aug[col][j] /= div;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const f = aug[r][col];
      if (f === 0) continue;
      for (let j = col; j <= m; j++) aug[r][j] -= f * aug[col][j];
    }
  }

  const sol = new Float64Array(m);
  for (let i = 0; i < m; i++) sol[i] = aug[i][m];
  return sol;
}

/**
 * Exact Lawson-Hanson (1974) active-set Non-Negative Least Squares (NNLS) solver:
 * minimizes ||M x - y||_2^2 subject to x >= 0, given precomputed Gram G = M^T M and c = M^T y.
 */
export function solveNnlsFromGram(
  G: readonly Float64Array[],
  c: Float64Array,
  xOut: Float64Array,
): void {
  const F = c.length;
  xOut.fill(0);
  const inPassive = new Uint8Array(F);
  const w = new Float64Array(F);
  const s = new Float64Array(F);
  const maxIter = 5 * F;

  for (let iter = 0; iter < maxIter; iter++) {
    // Compute negative gradient w = c - G * x
    let bestJ = -1;
    let maxW = 1e-11;
    for (let j = 0; j < F; j++) {
      if (inPassive[j]) continue;
      let gx = 0;
      const gj = G[j];
      for (let k = 0; k < F; k++) gx += gj[k] * xOut[k];
      const wj = c[j] - gx;
      w[j] = wj;
      if (wj > maxW) {
        maxW = wj;
        bestJ = j;
      }
    }
    if (bestJ < 0) break; // KKT optimality satisfied!

    inPassive[bestJ] = 1;

    // Inner loop: move x toward unconstrained solution s on passive set P
    for (let inner = 0; inner < maxIter; inner++) {
      const passive: number[] = [];
      for (let j = 0; j < F; j++) {
        if (inPassive[j]) passive.push(j);
      }
      if (passive.length === 0) break;

      const sSub = solveSmallLinearSystem(G, c, passive);
      s.fill(0);
      let minS = Infinity;
      for (let idx = 0; idx < passive.length; idx++) {
        const val = sSub[idx];
        s[passive[idx]] = val;
        if (val < minS) minS = val;
      }

      if (minS > 0) {
        for (let j = 0; j < F; j++) xOut[j] = s[j];
        break;
      }

      // Interpolate to boundary
      let alpha = Infinity;
      for (let idx = 0; idx < passive.length; idx++) {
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

      for (let idx = 0; idx < passive.length; idx++) {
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
  method: 'ols' | 'nnls';
  /** Per-event RMS spectral unmixing residual */
  rmsResiduals: Float32Array;
  meanRmsResidual: number;
}

/**
 * Unmix a full-spectrum FcsDataset using OLS ((M^T M)^{-1} M^T y) or
 * Lawson-Hanson active-set NNLS (min_{x >= 0} ||M x - y||_2).
 */
export function unmixSpectral(
  dataset: FcsDataset,
  model: SpectralUnmixingModel,
  method: 'ols' | 'nnls' = model.method ?? 'ols',
): SpectralUnmixResult {
  const { detectors, endmembers, signatures } = model;
  const D = detectors.length;
  const F = endmembers.length;
  const n = dataset.eventCount;

  const detIdxSet = new Set<number>();
  const detCols = detectors.map((det) => {
    const idx = getChannelIdx(dataset, det);
    detIdxSet.add(idx);
    return dataset.columns[idx];
  });

  // Precompute Gram matrix G = M^T M (F x F)
  const G: Float64Array[] = Array.from({ length: F }, () => new Float64Array(F));
  for (let i = 0; i < F; i++) {
    for (let j = i; j < F; j++) {
      let s = 0;
      for (let d = 0; d < D; d++) s += signatures[d][i] * signatures[d][j];
      G[i][j] = s;
      G[j][i] = s;
    }
  }

  // Allocate unmixed endmember columns
  const unmixedCols: Float32Array[] = Array.from({ length: F }, () => new Float32Array(n));
  const rmsResiduals = new Float32Array(n);
  const invSqrtD = 1 / Math.sqrt(Math.max(1, D));
  let sumRms = 0;

  if (method === 'ols') {
    const Ginv = invertMatrix(G.map((r) => Array.from(r)));
    // Pseudoinverse P = G^{-1} M^T (F x D)
    const P = new Float64Array(F * D);
    for (let f = 0; f < F; f++) {
      for (let d = 0; d < D; d++) {
        let s = 0;
        for (let k = 0; k < F; k++) s += Ginv[f][k] * signatures[d][k];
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
        const sigRow = signatures[d];
        for (let f = 0; f < F; f++) pred += sigRow[f] * x[f];
        const diff = y[d] - pred;
        sqErr += diff * diff;
      }
      const rms = Math.sqrt(sqErr) * invSqrtD;
      rmsResiduals[e] = rms;
      sumRms += rms;
    }
  } else {
    // Lawson-Hanson NNLS per event
    const y = new Float64Array(D);
    const c = new Float64Array(F);
    const x = new Float64Array(F);
    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) y[d] = detCols[d][e];
      for (let f = 0; f < F; f++) {
        let s = 0;
        for (let d = 0; d < D; d++) s += signatures[d][f] * y[d];
        c[f] = s;
      }
      solveNnlsFromGram(G, c, x);
      for (let f = 0; f < F; f++) unmixedCols[f][e] = x[f];

      let sqErr = 0;
      for (let d = 0; d < D; d++) {
        let pred = 0;
        const sigRow = signatures[d];
        for (let f = 0; f < F; f++) pred += sigRow[f] * x[f];
        const diff = y[d] - pred;
        sqErr += diff * diff;
      }
      const rms = Math.sqrt(sqErr) * invSqrtD;
      rmsResiduals[e] = rms;
      sumRms += rms;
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

  const outDataset: FcsDataset = {
    ...dataset,
    channels: outChannels,
    columns: outColumns,
    keywords: {
      ...dataset.keywords,
      FLOWCYTO_UNMIX_METHOD: method,
      FLOWCYTO_UNMIX_AF: String(model.includeAutofluorescence),
    },
  };

  return {
    dataset: outDataset,
    method,
    rmsResiduals,
    meanRmsResidual: n > 0 ? sumRms / n : 0,
  };
}
