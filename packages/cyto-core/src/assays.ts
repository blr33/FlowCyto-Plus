import { resolveChannelIndex } from './gating.js';
import type {
  BeadAnalyteResult,
  BeadAssayResult,
  CellCycleResult,
  FcsDataset,
  FourPLParams,
  ProliferationGeneration,
  ProliferationResult,
} from './types.js';

/** Abramowitz & Stegun 7.1.26 approximation to erf(x) (error < 1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return sign * (1 - poly * Math.exp(-ax * ax));
}

function gaussianPdf(x: number, mu: number, sd: number): number {
  const s = Math.max(1e-9, sd);
  const z = (x - mu) / s;
  return Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI));
}

function sPhasePdf(x: number, mu1: number, mu2: number, sd: number): number {
  const span = Math.max(1e-6, mu2 - mu1);
  const denom = Math.max(1e-9, Math.SQRT2 * sd);
  return Math.max(0, 0.5 * (erf((x - mu1) / denom) - erf((x - mu2) / denom)) / span);
}

/**
 * Cell-Cycle DNA Content Modeling (Watson Pragmatic / Dean-Jett-Fox Gaussian + broadened S-phase).
 * Automatically locates 2N (G0/G1) and 4N (G2/M) peaks and fits mixture proportions via EM.
 */
export function analyzeCellCycle(
  dataset: FcsDataset,
  options: {
    dnaChannel?: string;
    mask?: Uint8Array | null;
  } = {},
): CellCycleResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for cell cycle analysis');
  }
  const dnaName =
    options.dnaChannel ??
    dataset.channels.find((c) => /^(PI-A|DAPI-A|DNA-PI-A|PI|DAPI|7-?AAD)/i.test(c.name) || /dna/i.test(c.stain))
      ?.name ??
    dataset.channels[0].name;

  const chIdx = resolveChannelIndex(dataset, dnaName);
  if (chIdx < 0) throw new Error(`DNA channel "${dnaName}" not found`);
  const col = dataset.columns[chIdx];
  const mask = options.mask ?? null;

  const vals: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    const v = col[i];
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  const n = vals.length;
  if (n < 20) {
    throw new Error(`Insufficient events (${n}) for cell cycle DNA modeling`);
  }

  vals.sort((a, b) => a - b);
  const xMin = vals[Math.floor(0.005 * (n - 1))];
  const xMax = vals[Math.floor(0.995 * (n - 1))];
  const bins = 180;

  // Constant or zero-spread DNA signal: single diploid G0/G1 population (100% G0/G1, 0% S, 0% G2/M)
  if (xMax - xMin <= 1e-6 * Math.max(1, Math.abs(xMin))) {
    const mu1 = vals[Math.floor(n / 2)];
    const mu2 = 2 * mu1;
    const fitCurve = [
      {
        x: Number(mu1.toFixed(1)),
        observed: n,
        fitted: n,
        g0g1: n,
        s: 0,
        g2m: 0,
      },
    ];
    return {
      dnaChannel: dataset.channels[chIdx].name,
      totalEvents: n,
      pctG0G1: 100,
      pctS: 0,
      pctG2M: 0,
      g0g1Mean: Number(mu1.toFixed(2)),
      g0g1Sd: 0,
      g2mMean: Number(mu2.toFixed(2)),
      g2mSd: 0,
      g2g1Ratio: 2,
      cvG1: 0,
      cvG2M: 0,
      fitCurve,
    };
  }

  const binWidth = Math.max(1e-6, (xMax - xMin) / bins);
  const hist = new Float64Array(bins);
  for (let i = 0; i < n; i++) {
    const b = Math.max(0, Math.min(bins - 1, Math.floor((vals[i] - xMin) / binWidth)));
    hist[b]++;
  }

  // Smooth histogram for peak detection
  const smooth = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let acc = 0;
    let wSum = 0;
    for (let k = -4; k <= 4; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const w = Math.exp(-0.5 * (k / 1.8) ** 2);
      acc += hist[idx] * w;
      wSum += w;
    }
    smooth[i] = acc / wSum;
  }

  const binCenter = (b: number) => xMin + (b + 0.5) * binWidth;

  // Locate G0/G1 peak (dominant peak in lower 65% of bins)
  let g1Bin = 0;
  let g1PeakVal = -1;
  const searchEnd = Math.floor(bins * 0.65);
  for (let i = 2; i < searchEnd; i++) {
    if (smooth[i] > g1PeakVal) {
      g1PeakVal = smooth[i];
      g1Bin = i;
    }
  }
  let mu1 = binCenter(g1Bin);

  // Estimate initial sd1 from left half-width at half-maximum (uncontaminated by S-phase)
  let leftHalf = g1Bin;
  while (leftHalf > 0 && smooth[leftHalf] > g1PeakVal * 0.5) leftHalf--;
  let sd1 = Math.max(binWidth * 1.5, ((g1Bin - leftHalf) * binWidth) / Math.sqrt(2 * Math.LN2));

  // Locate G2/M peak near 2 * mu1 (in [1.7 * mu1, 2.3 * mu1])
  const loG2 = Math.max(g1Bin + 5, Math.floor((1.7 * mu1 - xMin) / binWidth));
  const hiG2 = Math.min(bins - 2, Math.ceil((2.3 * mu1 - xMin) / binWidth));
  let g2Bin = Math.min(bins - 2, Math.max(loG2, Math.round((2 * mu1 - xMin) / binWidth)));
  let g2PeakVal = -1;
  for (let i = loG2; i <= hiG2; i++) {
    if (smooth[i] > g2PeakVal) {
      g2PeakVal = smooth[i];
      g2Bin = i;
    }
  }
  let mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, binCenter(g2Bin)));
  let rightHalf = g2Bin;
  while (rightHalf < bins - 1 && smooth[rightHalf] > g2PeakVal * 0.5) rightHalf++;
  let sd2 = Math.max(
    sd1 * 1.1,
    ((rightHalf - g2Bin) * binWidth) / Math.sqrt(2 * Math.LN2),
  );

  // 3-component EM on binned DNA histogram (G0/G1 Gaussian, broadened-uniform S, G2/M Gaussian)
  let w1 = 0.55;
  let wS = 0.25;
  let w2 = 0.20;

  for (let iter = 0; iter < 40; iter++) {
    let sum1 = 0;
    let sumS = 0;
    let sum2 = 0;
    let numMu1 = 0;
    let numVar1 = 0;
    let numMu2 = 0;
    let numVar2 = 0;
    const sSd = 0.5 * (sd1 + sd2);

    for (let b = 0; b < bins; b++) {
      const count = hist[b];
      if (count <= 0) continue;
      const x = binCenter(b);
      const p1 = w1 * gaussianPdf(x, mu1, sd1);
      const pS = wS * sPhasePdf(x, mu1, mu2, sSd);
      const p2 = w2 * gaussianPdf(x, mu2, sd2);
      const tot = p1 + pS + p2 + 1e-18;

      const r1 = (count * p1) / tot;
      const rS = (count * pS) / tot;
      const r2 = (count * p2) / tot;

      sum1 += r1;
      sumS += rS;
      sum2 += r2;
      numMu1 += r1 * x;
      numMu2 += r2 * x;
    }

    const total = sum1 + sumS + sum2 + 1e-12;
    w1 = sum1 / total;
    wS = sumS / total;
    w2 = sum2 / total;

    if (sum1 > 10) mu1 = numMu1 / sum1;
    if (sum2 > 10) {
      const candidateMu2 = numMu2 / sum2;
      // Keep G2/M physically anchored near diploid doubling ratio [1.75, 2.25]
      mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, candidateMu2));
    } else {
      mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, mu2));
    }

    for (let b = 0; b < bins; b++) {
      const count = hist[b];
      if (count <= 0) continue;
      const x = binCenter(b);
      const p1 = w1 * gaussianPdf(x, mu1, sd1);
      const pS = wS * sPhasePdf(x, mu1, mu2, sSd);
      const p2 = w2 * gaussianPdf(x, mu2, sd2);
      const tot = p1 + pS + p2 + 1e-18;
      numVar1 += ((count * p1) / tot) * (x - mu1) ** 2;
      numVar2 += ((count * p2) / tot) * (x - mu2) ** 2;
    }
    if (sum1 > 10) sd1 = Math.max(mu1 * 0.02, Math.min(mu1 * 0.2, Math.sqrt(numVar1 / sum1)));
    if (sum2 > 10) {
      sd2 = Math.max(mu2 * 0.02, Math.min(mu2 * 0.2, Math.sqrt(numVar2 / sum2)));
    } else {
      sd2 = Math.max(sd1, sd2);
    }
  }

  const sSdFinal = 0.5 * (sd1 + sd2);
  const fitCurve = Array.from({ length: bins }, (_, b) => {
    const x = binCenter(b);
    const scale = n * binWidth;
    const g0g1 = w1 * gaussianPdf(x, mu1, sd1) * scale;
    const s = wS * sPhasePdf(x, mu1, mu2, sSdFinal) * scale;
    const g2m = w2 * gaussianPdf(x, mu2, sd2) * scale;
    return {
      x: Number(x.toFixed(1)),
      observed: hist[b],
      fitted: Number((g0g1 + s + g2m).toFixed(3)),
      g0g1: Number(g0g1.toFixed(3)),
      s: Number(s.toFixed(3)),
      g2m: Number(g2m.toFixed(3)),
    };
  });

  return {
    dnaChannel: dataset.channels[chIdx].name,
    totalEvents: n,
    pctG0G1: Number((w1 * 100).toFixed(2)),
    pctS: Number((wS * 100).toFixed(2)),
    pctG2M: Number((w2 * 100).toFixed(2)),
    g0g1Mean: Number(mu1.toFixed(2)),
    g0g1Sd: Number(sd1.toFixed(2)),
    g2mMean: Number(mu2.toFixed(2)),
    g2mSd: Number(sd2.toFixed(2)),
    g2g1Ratio: Number((mu2 / Math.max(1e-6, mu1)).toFixed(4)),
    cvG1: Number(((sd1 / Math.max(1e-6, mu1)) * 100).toFixed(2)),
    cvG2M: Number(((sd2 / Math.max(1e-6, mu2)) * 100).toFixed(2)),
    fitCurve,
  };
}

/**
 * CFSE / CellTrace Dye-Dilution Proliferation Analysis:
 * Fits geometric halving peaks (G0..Gn) in log2 intensity space via constrained Gaussian EM
 * and computes Division Index, Proliferation Index, and % Divided (Roederer 2011).
 */
export function analyzeProliferation(
  dataset: FcsDataset,
  options: {
    dyeChannel?: string;
    mask?: Uint8Array | null;
    maxGenerations?: number;
    undividedPeak?: number;
  } = {},
): ProliferationResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for proliferation analysis');
  }
  if (
    options.undividedPeak !== undefined &&
    (!Number.isFinite(options.undividedPeak) || options.undividedPeak <= 0)
  ) {
    throw new Error(
      `Invalid undividedPeak (${options.undividedPeak}): must be finite and > 0`,
    );
  }
  if (
    options.maxGenerations !== undefined &&
    (!Number.isInteger(options.maxGenerations) ||
      options.maxGenerations < 1 ||
      options.maxGenerations > 32)
  ) {
    throw new Error(
      `Invalid maxGenerations (${options.maxGenerations}): must be an integer between 1 and 32`,
    );
  }
  const dyeName =
    options.dyeChannel ??
    dataset.channels.find((c) => /cfse|ctv|celltrace/i.test(`${c.name} ${c.stain}`))?.name ??
    dataset.channels[0].name;

  const chIdx = resolveChannelIndex(dataset, dyeName);
  if (chIdx < 0) throw new Error(`Proliferation dye channel "${dyeName}" not found`);
  const col = dataset.columns[chIdx];
  const mask = options.mask ?? null;

  const log2Vals: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    const v = col[i];
    if (Number.isFinite(v) && v > 1) log2Vals.push(Math.log2(v));
  }
  const n = log2Vals.length;
  if (n < 20) {
    throw new Error(`Insufficient positive events (${n}) for proliferation analysis`);
  }

  log2Vals.sort((a, b) => a - b);
  const minL = log2Vals[Math.floor(0.002 * (n - 1))];
  const maxL = log2Vals[Math.floor(0.998 * (n - 1))];

  // Build 1D KDE on log2 scale to identify the rightmost undivided G0 peak
  const bins = 200;
  const bw = Math.max(1e-4, (maxL - minL) / bins);
  const hist = new Float64Array(bins);
  for (let i = 0; i < n; i++) {
    const b = Math.max(0, Math.min(bins - 1, Math.floor((log2Vals[i] - minL) / bw)));
    hist[b]++;
  }
  const kde = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let s = 0;
    let w = 0;
    for (let k = -5; k <= 5; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const wt = Math.exp(-0.5 * (k / 2.2) ** 2);
      s += hist[idx] * wt;
      w += wt;
    }
    kde[i] = s / w;
  }

  let mu0: number;
  if (options.undividedPeak && options.undividedPeak > 0) {
    mu0 = Math.log2(options.undividedPeak);
  } else {
    // Find rightmost prominent local peak (height >= 12% of global max)
    const maxKde = Math.max(...kde);
    let g0Bin = Math.floor(bins * 0.9);
    for (let i = bins - 3; i >= 2; i--) {
      if (kde[i] >= maxKde * 0.12 && kde[i] >= kde[i - 1] && kde[i] >= kde[i + 1]) {
        g0Bin = i;
        break;
      }
    }
    mu0 = minL + (g0Bin + 0.5) * bw;
  }

  const maxGen =
    options.maxGenerations ??
    Math.max(4, Math.min(8, Math.ceil(mu0 - minL) + 1));
  const K = maxGen; // generations 0 .. K-1
  const weights = new Float64Array(K).fill(1 / K);
  let sigma = 0.22;

  // Constrained EM in log2 space: peak_g = mu0 - g, shared sigma
  for (let iter = 0; iter < 50; iter++) {
    const compSums = new Float64Array(K);
    let mu0ShiftNum = 0;
    let varNum = 0;

    for (let b = 0; b < bins; b++) {
      const count = hist[b];
      if (count <= 0) continue;
      const x = minL + (b + 0.5) * bw;
      let tot = 1e-18;
      const probs = new Float64Array(K);
      for (let g = 0; g < K; g++) {
        const p = weights[g] * gaussianPdf(x, mu0 - g, sigma);
        probs[g] = p;
        tot += p;
      }
      for (let g = 0; g < K; g++) {
        const r = (count * probs[g]) / tot;
        compSums[g] += r;
        mu0ShiftNum += r * (x + g);
        varNum += r * (x - (mu0 - g)) ** 2;
      }
    }

    let sumW = 0;
    for (let g = 0; g < K; g++) sumW += compSums[g];
    if (sumW <= 0) break;
    for (let g = 0; g < K; g++) weights[g] = compSums[g] / sumW;

    if (!options.undividedPeak) {
      mu0 = mu0ShiftNum / sumW;
    }
    sigma = Math.max(0.08, Math.min(0.45, Math.sqrt(varNum / sumW)));
  }

  const generations: ProliferationGeneration[] = [];
  let pTotal = 0;
  let pDiv = 0;
  let dTotal = 0;
  let dividedEvents = 0;

  for (let g = 0; g < K; g++) {
    const fraction = weights[g];
    const count = Math.round(fraction * n);
    const peakIntensity = Math.pow(2, mu0 - g);
    generations.push({
      generation: g,
      peakIntensity: Number(peakIntensity.toFixed(1)),
      count,
      fraction: Number(fraction.toFixed(4)),
    });

    const precursors = count / Math.pow(2, g);
    pTotal += precursors;
    if (g >= 1) {
      pDiv += precursors;
      dTotal += g * precursors;
      dividedEvents += count;
    }
  }

  const divisionIndex = pTotal > 0 ? dTotal / pTotal : 0;
  const proliferationIndex = pDiv > 0 ? dTotal / pDiv : 0;
  const percentDivided = pTotal > 0 ? (pDiv / pTotal) * 100 : 0;
  const percentDividedEvents = n > 0 ? (dividedEvents / n) * 100 : 0;

  return {
    dyeChannel: dataset.channels[chIdx].name,
    totalEvents: n,
    generations,
    divisionIndex: Number(divisionIndex.toFixed(4)),
    proliferationIndex: Number(proliferationIndex.toFixed(4)),
    percentDivided: Number(percentDivided.toFixed(2)),
    percentDividedEvents: Number(percentDividedEvents.toFixed(2)),
  };
}

/** Evaluate 4-parameter logistic (4PL) standard curve: y = d + (a - d) / (1 + (x/c)^b). */
export function evaluate4PL(x: number, params: FourPLParams): number {
  const { a, b, c, d } = params;
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    c <= 0
  ) {
    return Number.NaN;
  }
  if (Number.isNaN(x)) return Number.NaN;
  if (x <= 0) return b > 0 ? a : b < 0 ? d : 0.5 * (a + d);
  if (!Number.isFinite(x)) {
    return b > 0 ? d : b < 0 ? a : 0.5 * (a + d);
  }
  return d + (a - d) / (1 + Math.pow(x / c, b));
}

/** Invert 4PL curve to interpolate analyte concentration from reporter MFI y. */
export function interpolate4PL(y: number, params: FourPLParams): number | undefined {
  const { a, b, c, d } = params;
  if (
    !Number.isFinite(y) ||
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    b === 0 ||
    c <= 0
  ) {
    return undefined;
  }
  const lo = Math.min(a, d);
  const hi = Math.max(a, d);
  if (y <= lo || y >= hi) return undefined;
  const ratio = (a - y) / (y - d);
  if (ratio <= 0) return undefined;
  return c * Math.pow(ratio, 1 / b);
}

/**
 * Multiplex Bead Assay Analysis (LEGENDplex / CBA):
 * Identifies bead analyte clusters across size (FSC/SSC) and APC classification intensity,
 * computes PE reporter median/gMFI/rCV, and optionally interpolates 4PL concentrations.
 */
export function analyzeMultiplexBeads(
  dataset: FcsDataset,
  options: {
    apcChannel?: string;
    peChannel?: string;
    fscChannel?: string;
    analyteCount?: number;
    analyteNames?: string[];
    standardCurves?: Record<string, FourPLParams>;
    mask?: Uint8Array | null;
  } = {},
): BeadAssayResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for multiplex bead analysis');
  }
  const apcName =
    options.apcChannel ??
    dataset.channels.find((c) => /apc|bead/i.test(`${c.name} ${c.stain}`))?.name ??
    'APC-A';
  const peName =
    options.peChannel ??
    dataset.channels.find((c) => /pe|reporter/i.test(`${c.name} ${c.stain}`))?.name ??
    'PE-A';
  const fscName =
    options.fscChannel ??
    dataset.channels.find((c) => /^fsc/i.test(c.name))?.name ??
    dataset.channels[0].name;

  const apcIdx = resolveChannelIndex(dataset, apcName);
  const peIdx = resolveChannelIndex(dataset, peName);
  const fscIdx = resolveChannelIndex(dataset, fscName);
  if (apcIdx < 0 || peIdx < 0) {
    throw new Error(`Multiplex bead channels not found (APC="${apcName}", PE="${peName}")`);
  }

  const apcCol = dataset.columns[apcIdx];
  const peCol = dataset.columns[peIdx];
  const fscCol = fscIdx >= 0 ? dataset.columns[fscIdx] : null;
  const mask = options.mask ?? null;

  const indices: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    const apc = apcCol[i];
    const pe = peCol[i];
    if (Number.isFinite(apc) && Number.isFinite(pe) && apc > 1 && pe > 0) indices.push(i);
  }
  const n = indices.length;
  const k = options.analyteCount ?? options.analyteNames?.length ?? 6;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`Invalid analyteCount (${k}): must be a positive integer`);
  }
  if (n < k) {
    throw new Error(`Insufficient bead events (${n}) for ${k} analytes`);
  }

  // Deterministic 1D k-means in log10(APC) space (cleanly separates bead classification tiers)
  const logApc = new Float64Array(n);
  for (let i = 0; i < n; i++) logApc[i] = Math.log10(Math.max(1, apcCol[indices[i]]));

  const sortedLog = Float64Array.from(logApc).sort();
  const centers = new Float64Array(k);
  for (let c = 0; c < k; c++) {
    const q = (c + 0.5) / k;
    centers[c] = sortedLog[Math.min(n - 1, Math.floor(q * (n - 1)))];
  }

  const assign = new Int32Array(n);
  for (let iter = 0; iter < 35; iter++) {
    let changed = false;
    const sums = new Float64Array(k);
    const cnts = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      const v = logApc[i];
      let best = 0;
      let bestDist = Math.abs(v - centers[0]);
      for (let c = 1; c < k; c++) {
        const d = Math.abs(v - centers[c]);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed = true;
      }
      sums[best] += v;
      cnts[best]++;
    }
    for (let c = 0; c < k; c++) {
      if (cnts[c] > 0) centers[c] = sums[c] / cnts[c];
    }
    if (!changed) break;
  }

  // Sort cluster ids by ascending APC center
  const order = Array.from({ length: k }, (_, i) => i).sort((a, b) => centers[a] - centers[b]);
  const default6Names = ['IL-2', 'IL-4', 'IL-6', 'IL-10', 'TNF-a', 'IFN-g'];

  // Determine FSC midpoint to label sizeClass A vs B
  let fscMid = 120000;
  if (fscCol) {
    const fscFinite: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = fscCol[indices[i]];
      if (Number.isFinite(v)) fscFinite.push(v);
    }
    if (fscFinite.length > 0) {
      fscFinite.sort((a, b) => a - b);
      fscMid = fscFinite[Math.floor(fscFinite.length / 2)];
    }
  }

  const analytes: BeadAnalyteResult[] = order.map((clusterIdx, rank) => {
    const apcVals: number[] = [];
    const peVals: number[] = [];
    const fscVals: number[] = [];
    let logPeSum = 0;
    for (let i = 0; i < n; i++) {
      if (assign[i] !== clusterIdx) continue;
      const e = indices[i];
      apcVals.push(apcCol[e]);
      const pe = peCol[e];
      peVals.push(pe);
      if (pe > 0) logPeSum += Math.log(pe);
      if (fscCol) {
        const fsc = fscCol[e];
        if (Number.isFinite(fsc)) fscVals.push(fsc);
      }
    }
    apcVals.sort((a, b) => a - b);
    peVals.sort((a, b) => a - b);
    fscVals.sort((a, b) => a - b);

    const cnt = peVals.length;
    const med = (arr: number[]) =>
      arr.length === 0
        ? 0
        : arr.length % 2 === 1
          ? arr[arr.length >>> 1]
          : 0.5 * (arr[(arr.length >>> 1) - 1] + arr[arr.length >>> 1]);

    const apcMedian = med(apcVals);
    const peMedian = med(peVals);
    const peGMFI = cnt > 0 ? Math.exp(logPeSum / cnt) : 0;
    const absDevs = peVals.map((v) => Math.abs(v - peMedian)).sort((a, b) => a - b);
    const rSD = 1.4826 * med(absDevs);
    const peRCV = peMedian > 1e-9 ? (rSD / peMedian) * 100 : 0;
    const fscMed = fscVals.length > 0 ? med(fscVals) : rank >= k / 2 ? fscMid + 1 : fscMid - 1;
    const sizeClass: 'A' | 'B' = fscMed >= fscMid ? 'B' : 'A';

    const name =
      options.analyteNames?.[rank] ??
      (k === 6 ? default6Names[rank] : `Bead_${rank + 1}`);
    const curve = options.standardCurves?.[name];
    const concentration = curve ? interpolate4PL(peMedian, curve) : undefined;

    return {
      id: `bead_${rank + 1}`,
      name,
      sizeClass,
      count: cnt,
      apcMedian: Number(apcMedian.toFixed(1)),
      peMedian: Number(peMedian.toFixed(1)),
      peGMFI: Number(peGMFI.toFixed(1)),
      peRCV: Number(peRCV.toFixed(2)),
      concentration: concentration !== undefined ? Number(concentration.toFixed(4)) : undefined,
    };
  });

  return {
    apcChannel: dataset.channels[apcIdx].name,
    peChannel: dataset.channels[peIdx].name,
    totalEvents: n,
    analytes,
  };
}
