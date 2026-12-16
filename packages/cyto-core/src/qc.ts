import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  FcsDataset,
  QcAnomalyInterval,
  QcBinSummary,
  QcResult,
} from './types.js';

export interface QcOptions {
  /** Number of equal-event time bins (auto-selected if omitted) */
  numBins?: number;
  /** MAD z-score threshold for flow-rate stability (default 3.5) */
  flowRateZThreshold?: number;
  /** MAD z-score threshold for per-channel signal drift (default 4.0) */
  signalDriftZThreshold?: number;
  /** Minimum fraction of good events required to pass QC (default 0.85) */
  minGoodFraction?: number;
  /** Whether to flag margin-pegged events (default true) */
  checkMargins?: boolean;
  /** Specific channels to monitor for signal stability (defaults to all non-scatter/time channels) */
  channels?: string[];
}

const ACQUISITION_COUNTER_RE =
  /^(time|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id)$/i;

const NON_SIGNAL_QC_RE =
  /^(time|fsc|ssc|fs|ss|event[\s_-]*length|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|center|offset|width|residual)/i;

/**
 * Detect strictly or near-monotonically increasing acquisition counter columns
 * (e.g., BD Aria/FACSDiva `Event #`, acquisition index, or time-like counters)
 * where >= 98% of consecutive steps are non-decreasing and > 50% of values are unique.
 */
function isMonotonicCounterColumn(col: Float32Array): boolean {
  const n = col.length;
  if (n < 20) return false;
  let nonDecreasing = 0;
  let strictlyIncreasing = 0;
  for (let i = 1; i < n; i++) {
    const prev = col[i - 1];
    const curr = col[i];
    if (curr >= prev) nonDecreasing++;
    if (curr > prev) strictlyIncreasing++;
  }
  if (nonDecreasing / (n - 1) < 0.98) return false;
  if (strictlyIncreasing / (n - 1) > 0.52) return true;
  const step = n > 50_000 ? Math.floor(n / 50_000) : 1;
  const uniq = new Set<number>();
  let sampled = 0;
  for (let i = 0; i < n; i += step) {
    uniq.add(col[i]);
    sampled++;
  }
  return uniq.size > 0.5 * sampled;
}

function median(arr: Float64Array): number {
  if (arr.length === 0) return 0;
  const sorted = Float64Array.from(arr).sort();
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function mad(arr: Float64Array, med: number): number {
  const devs = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i++) devs[i] = Math.abs(arr[i] - med);
  return median(devs);
}

/**
 * PeacoQC / FlowAI-inspired time-series quality control:
 * 1. Equal-event binning along Time (or synthetic acquisition index)
 * 2. Flow-rate stability via MAD z-score (detects clogs, pressure drops, and air-bubble bursts)
 * 3. Signal stability across channels via bin upper-quantile/median MAD drift detection
 * 4. Per-event margin saturation detection
 */
export function runTimeSeriesQc(dataset: FcsDataset, options: QcOptions = {}): QcResult {
  const n = dataset.eventCount;
  const minGoodFraction = options.minGoodFraction ?? 0.85;
  const flowRateZThreshold = options.flowRateZThreshold ?? 3.5;
  const signalDriftZThreshold = options.signalDriftZThreshold ?? 4.0;
  const checkMargins = options.checkMargins ?? true;

  const mask = new Uint8Array(n);
  mask.fill(1);

  if (n === 0) {
    return {
      sampleName: dataset.sampleName,
      totalEvents: 0,
      goodEvents: 0,
      goodEventFraction: 1,
      marginEvents: 0,
      flaggedBinCount: 0,
      totalBins: 0,
      passed: true,
      minGoodFraction,
      mask,
      anomalousIntervals: [],
      bins: [],
      flaggedChannels: [],
    };
  }

  // Locate Time channel or synthesize monotonic acquisition time
  const timeIdx = dataset.channels.findIndex((c) => /^time$/i.test(c.name));
  let timeCol: Float32Array;
  if (timeIdx >= 0) {
    timeCol = dataset.columns[timeIdx];
  } else {
    timeCol = new Float32Array(n);
    for (let i = 0; i < n; i++) timeCol[i] = i;
  }

  // Pre-detect monotonic acquisition counter columns so they are excluded from both signal-drift & margin QC
  const monotonicFlags = dataset.channels.map((ch, i) =>
    ACQUISITION_COUNTER_RE.test(ch.name.trim()) || isMonotonicCounterColumn(dataset.columns[i]),
  );

  // Determine signal channels to monitor (exclude Time, scatter, acquisition metadata, and monotonic counters)
  const monitoredIndices: number[] = [];
  if (options.channels && options.channels.length > 0) {
    for (const name of options.channels) {
      const idx = dataset.channels.findIndex((c) => c.name === name || c.stain === name);
      if (idx >= 0) monitoredIndices.push(idx);
    }
  } else {
    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      if (ch.isScatterOrTime) continue;
      if (NON_SIGNAL_QC_RE.test(ch.name.trim())) continue;
      if (monotonicFlags[i]) continue;
      monitoredIndices.push(i);
    }
  }

  // 1. Margin event check (events pegged at upper ceiling or negative scatter)
  const marginMask = new Uint8Array(n);
  let marginEvents = 0;
  if (checkMargins) {
    for (let c = 0; c < dataset.channels.length; c++) {
      const ch = dataset.channels[c];
      if (/^time$/i.test(ch.name) || monotonicFlags[c]) continue;
      const col = dataset.columns[c];
      const upperMargin = ch.range * 0.999;
      const isScatter = /^(FSC|SSC|FS|SS)/i.test(ch.name);
      for (let e = 0; e < n; e++) {
        const v = col[e];
        if (v >= upperMargin || (isScatter && v <= 0)) {
          if (marginMask[e] === 0) {
            marginMask[e] = 1;
            marginEvents++;
          }
        }
      }
    }
  }

  // 2. Partition acquisition into equal-event bins
  const numBins = options.numBins ?? Math.max(10, Math.min(80, Math.floor(n / 150)));
  const binStarts = new Int32Array(numBins);
  const binEnds = new Int32Array(numBins);
  const binFlowRates = new Float64Array(numBins);
  const binStartTimes = new Float64Array(numBins);
  const binEndTimes = new Float64Array(numBins);
  const binMarginFracs = new Float64Array(numBins);

  for (let b = 0; b < numBins; b++) {
    const start = Math.floor((b * n) / numBins);
    const end = Math.floor(((b + 1) * n) / numBins);
    binStarts[b] = start;
    binEnds[b] = end;
    const count = Math.max(1, end - start);

    let tMin = Infinity;
    let tMax = -Infinity;
    let mCount = 0;
    for (let e = start; e < end; e++) {
      const t = timeCol[e];
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
      if (marginMask[e]) mCount++;
    }
    binStartTimes[b] = tMin;
    binEndTimes[b] = tMax;
    const dt = Math.max(1e-6, tMax - tMin);
    binFlowRates[b] = count / dt;
    binMarginFracs[b] = mCount / count;
  }

  // Robust flow-rate MAD z-score
  const medRate = median(binFlowRates);
  const madRate = mad(binFlowRates, medRate);
  // Floor scale to 2% of median rate so perfectly uniform synthetic time doesn't divide by 0
  const rateScale = Math.max(1.4826 * madRate, Math.abs(medRate) * 0.02, 1e-9);
  const flowRateZs = new Float64Array(numBins);
  for (let b = 0; b < numBins; b++) {
    flowRateZs[b] = Math.abs(binFlowRates[b] - medRate) / rateScale;
  }

  // 3. Per-channel signal drift in stabilized display space (Logicle/Arcsinh/Linear).
  // Use bin mean (smooth and continuous even for 50/50 bimodal lineage markers like CD3,
  // whereas raw p50 jumps discontinuously across the bimodal gap on small bins).
  const maxSignalZs = new Float64Array(numBins);
  const flaggedChannelSet = new Set<string>();

  for (const chIdx of monitoredIndices) {
    const ch = dataset.channels[chIdx];
    const tx = defaultTransformForChannel(ch, dataset.modality);
    const col = transformColumn(dataset.columns[chIdx], tx);

    const binMean = new Float64Array(numBins);
    for (let b = 0; b < numBins; b++) {
      const start = binStarts[b];
      const end = binEnds[b];
      let sum = 0;
      for (let e = start; e < end; e++) sum += col[e];
      binMean[b] = sum / Math.max(1, end - start);
    }

    const medMean = median(binMean);
    const scaleMean = Math.max(1.4826 * mad(binMean, medMean), 0.015);

    for (let b = 0; b < numBins; b++) {
      const z = Math.abs(binMean[b] - medMean) / scaleMean;
      if (z > maxSignalZs[b]) maxSignalZs[b] = z;
      if (z > signalDriftZThreshold) {
        flaggedChannelSet.add(ch.name);
      }
    }
  }

  // 4. Combine per-bin flags and produce event mask + merged anomaly intervals
  const bins: QcBinSummary[] = [];
  let flaggedBinCount = 0;

  for (let b = 0; b < numBins; b++) {
    const reasons: Array<'flow_rate' | 'signal_drift' | 'margin'> = [];
    if (flowRateZs[b] > flowRateZThreshold) reasons.push('flow_rate');
    if (maxSignalZs[b] > signalDriftZThreshold) reasons.push('signal_drift');
    if (binMarginFracs[b] > 0.15) reasons.push('margin');

    const flagged = reasons.length > 0;
    if (flagged) {
      flaggedBinCount++;
      for (let e = binStarts[b]; e < binEnds[b]; e++) {
        mask[e] = 0;
      }
    }

    bins.push({
      binIndex: b,
      startTime: binStartTimes[b],
      endTime: binEndTimes[b],
      eventCount: binEnds[b] - binStarts[b],
      flowRate: binFlowRates[b],
      flowRateZ: flowRateZs[b],
      maxSignalDriftZ: maxSignalZs[b],
      marginFraction: binMarginFracs[b],
      flagged,
      reasons,
    });
  }

  // Also exclude individual margin events
  if (checkMargins) {
    for (let e = 0; e < n; e++) {
      if (marginMask[e]) mask[e] = 0;
    }
  }

  // Merge contiguous flagged bins into anomalous intervals
  const anomalousIntervals: QcAnomalyInterval[] = [];
  let cur: QcAnomalyInterval | null = null;
  for (const bin of bins) {
    if (bin.flagged) {
      const sev = Math.max(bin.flowRateZ, bin.maxSignalDriftZ);
      if (!cur) {
        cur = {
          startTime: bin.startTime,
          endTime: bin.endTime,
          startBin: bin.binIndex,
          endBin: bin.binIndex,
          reasons: [...bin.reasons],
          severity: sev,
        };
      } else {
        cur.endTime = Math.max(cur.endTime, bin.endTime);
        cur.endBin = bin.binIndex;
        cur.severity = Math.max(cur.severity, sev);
        for (const r of bin.reasons) {
          if (!cur.reasons.includes(r)) cur.reasons.push(r);
        }
      }
    } else if (cur) {
      anomalousIntervals.push(cur);
      cur = null;
    }
  }
  if (cur) anomalousIntervals.push(cur);

  let goodEvents = 0;
  for (let e = 0; e < n; e++) {
    if (mask[e]) goodEvents++;
  }
  const goodEventFraction = goodEvents / n;

  return {
    sampleName: dataset.sampleName,
    totalEvents: n,
    goodEvents,
    goodEventFraction,
    marginEvents,
    flaggedBinCount,
    totalBins: numBins,
    passed: goodEventFraction >= minGoodFraction,
    minGoodFraction,
    mask,
    anomalousIntervals,
    bins,
    flaggedChannels: [...flaggedChannelSet],
  };
}
