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

export type DetailedQcResult = QcResult & {
  /** Whether a Time / HDR-T channel with finite values was present. */
  hasTimeChannel: boolean;
  /** Whether flow-rate stability was actually evaluated (false if Time is missing, constant, coarse, or n < 50). */
  flowRateAssessed: boolean;
  /** Physical unit of flowRate denominator ('seconds' when $TIMESTEP > 0, 'raw_ticks', or 'event_index'). */
  timeUnit: 'seconds' | 'raw_ticks' | 'event_index';
  /** $TIMESTEP seconds-per-tick keyword value when present and > 0. */
  timestep?: number;
  /** True if Time values were out of chronological order and had to be sorted. */
  nonMonotonicTime: boolean;
  /** Diagnostic warnings (missing/constant/coarse Time, low event count, etc.). */
  warnings: string[];
};

const TIME_CHANNEL_RE = /^(?:time|hdr-?t)$/i;

const ACQUISITION_COUNTER_RE =
  /^(time|hdr-?t|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id)$/i;

const NON_SIGNAL_QC_RE =
  /^(time|hdr-?t|fsc|ssc|fs|ss|event[\s_-]*length|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|center|offset|width|residual|cluster_)/i;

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
  const finite: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) finite.push(arr[i]);
  }
  if (finite.length === 0) return 0;
  finite.sort((a, b) => a - b);
  const mid = finite.length >>> 1;
  return finite.length % 2 === 1 ? finite[mid] : 0.5 * (finite[mid - 1] + finite[mid]);
}

function mad(arr: Float64Array, med: number): number {
  const devs: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) devs.push(Math.abs(arr[i] - med));
  }
  if (devs.length === 0) return 0;
  devs.sort((a, b) => a - b);
  const mid = devs.length >>> 1;
  return devs.length % 2 === 1 ? devs[mid] : 0.5 * (devs[mid - 1] + devs[mid]);
}

/**
 * PeacoQC / FlowAI-inspired time-series quality control:
 * 1. Equal-event binning along Time (or synthetic acquisition index)
 * 2. Flow-rate stability via MAD z-score (detects clogs, pressure drops, and air-bubble bursts)
 * 3. Signal stability across channels via bin upper-quantile/median MAD drift detection
 * 4. Per-event margin saturation detection
 */
export function runTimeSeriesQc(dataset: FcsDataset, options: QcOptions = {}): DetailedQcResult {
  const n = dataset.eventCount;
  const minGoodFraction = options.minGoodFraction ?? 0.85;
  const flowRateZThreshold = options.flowRateZThreshold ?? 3.5;
  const signalDriftZThreshold = options.signalDriftZThreshold ?? 4.0;
  const checkMargins = options.checkMargins ?? true;
  const warnings: string[] = [];

  const mask = new Uint8Array(n);
  mask.fill(1);

  if (n === 0) {
    warnings.push('Dataset contains 0 events; time-series QC was not assessed.');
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
      hasTimeChannel: false,
      flowRateAssessed: false,
      timeUnit: 'event_index',
      nonMonotonicTime: false,
      warnings,
    };
  }

  // Locate Time / HDR-T channel or synthesize monotonic acquisition index
  const timeIdx = dataset.channels.findIndex((c) => TIME_CHANNEL_RE.test(c.name.trim()));
  const hasTimeChannel = timeIdx >= 0;
  const hasValidTimestep =
    hasTimeChannel &&
    typeof dataset.timestep === 'number' &&
    Number.isFinite(dataset.timestep) &&
    dataset.timestep > 0;
  const timestep = hasValidTimestep ? dataset.timestep : undefined;
  let timeCol: Float32Array;
  let globalTMin = Infinity;
  let globalTMax = -Infinity;
  let hasFiniteTime = false;
  let isTimeSorted = true;
  let nonMonotonicTime = false;
  let nonFiniteTimeCount = 0;

  if (timeIdx >= 0) {
    const rawTime = dataset.columns[timeIdx];
    let prevFinite = -Infinity;
    let sawNonFinite = false;
    for (let i = 0; i < n; i++) {
      const t = rawTime[i];
      if (Number.isFinite(t)) {
        hasFiniteTime = true;
        if (t < globalTMin) globalTMin = t;
        if (t > globalTMax) globalTMax = t;
        if (t < prevFinite) {
          isTimeSorted = false;
          nonMonotonicTime = true;
        } else if (sawNonFinite) {
          isTimeSorted = false;
        }
        prevFinite = t;
      } else {
        sawNonFinite = true;
        nonFiniteTimeCount++;
      }
    }
    if (hasFiniteTime) {
      timeCol = rawTime;
      if (nonMonotonicTime) {
        warnings.push('Time channel is non-monotonic; events were sorted chronologically by Time before binning.');
      }
      if (nonFiniteTimeCount > 0) {
        warnings.push(`Time channel contains ${nonFiniteTimeCount} non-finite timestamp(s); excluded from flow-rate estimation.`);
      }
    } else {
      warnings.push('Time channel contains no finite timestamps; flow-rate stability was not assessed.');
      timeCol = new Float32Array(n);
      for (let i = 0; i < n; i++) timeCol[i] = i;
      globalTMin = 0;
      globalTMax = Math.max(0, n - 1);
      isTimeSorted = true;
    }
  } else {
    warnings.push('No Time channel present; flow-rate stability was not assessed (signal stability evaluated along event order).');
    timeCol = new Float32Array(n);
    for (let i = 0; i < n; i++) timeCol[i] = i;
    globalTMin = 0;
    globalTMax = Math.max(0, n - 1);
    isTimeSorted = true;
  }

  // Chronological event order (zero overhead O(n) identity when already sorted by Time)
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  if (!isTimeSorted) {
    order.sort((a, b) => {
      const ta = timeCol[a];
      const tb = timeCol[b];
      const fa = Number.isFinite(ta);
      const fb = Number.isFinite(tb);
      if (fa && fb) return ta - tb || a - b;
      if (fa) return -1;
      if (fb) return 1;
      return a - b;
    });
  }
  const hasRealVaryingTime =
    hasTimeChannel &&
    hasFiniteTime &&
    Number.isFinite(globalTMin) &&
    Number.isFinite(globalTMax) &&
    globalTMax > globalTMin;

  if (hasTimeChannel && hasFiniteTime && !hasRealVaryingTime) {
    warnings.push('Time channel is constant (zero elapsed duration); flow-rate stability was not assessed.');
  }

  // Estimate smallest positive Time clock step (tick quantum) to detect coarse integer-second clocks
  let tickQuantum = 0;
  if (hasRealVaryingTime && n >= 2) {
    let minPosDelta = Infinity;
    const stride = n > 5000 ? Math.floor(n / 5000) : 1;
    let prevT = timeCol[order[0]];
    for (let i = stride; i < n; i += stride) {
      const curT = timeCol[order[i]];
      if (Number.isFinite(curT) && Number.isFinite(prevT)) {
        const delta = curT - prevT;
        if (delta > 0 && delta < minPosDelta) minPosDelta = delta;
      }
      if (Number.isFinite(curT)) prevT = curT;
    }
    if (Number.isFinite(minPosDelta)) tickQuantum = minPosDelta;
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

  // 1. Margin event check (events pegged at upper ADC ceiling or negative scatter; skip upper ADC ceiling on CyTOF)
  const marginMask = new Uint8Array(n);
  let marginEvents = 0;
  const checkUpperMargin = dataset.modality !== 'cytof';
  if (checkMargins) {
    for (let c = 0; c < dataset.channels.length; c++) {
      const ch = dataset.channels[c];
      if (TIME_CHANNEL_RE.test(ch.name.trim()) || monotonicFlags[c]) continue;
      const col = dataset.columns[c];
      const hasValidRange = checkUpperMargin && Number.isFinite(ch.range) && ch.range > 0;
      const upperMargin = hasValidRange ? ch.range * 0.999 : Infinity;
      const isScatter = /^(FSC|SSC|FS|SS)/i.test(ch.name);
      for (let e = 0; e < n; e++) {
        const v = col[e];
        if (!Number.isFinite(v)) continue;
        if (v >= upperMargin || (isScatter && v <= 0)) {
          if (marginMask[e] === 0) {
            marginMask[e] = 1;
            marginEvents++;
          }
        }
      }
    }
  }

  // 2. Partition acquisition into equal-event bins without over-fragmenting small files
  const defaultBins =
    n < 50
      ? 1
      : n < 500
        ? Math.max(2, Math.min(10, Math.floor(n / 50)))
        : n < 1500
          ? Math.max(5, Math.min(10, Math.floor(n / 100)))
          : Math.max(10, Math.min(80, Math.floor(n / 150)));
  if (n < 50 && options.numBins === undefined) {
    warnings.push(`Too few events (${n} < 50) for multi-bin time-series drift/flow-rate QC.`);
  }
  const requestedBins = options.numBins ?? defaultBins;
  const numBins = Math.max(1, Math.min(n, Math.floor(Number.isFinite(requestedBins) ? requestedBins : defaultBins)));
  const binStarts = new Int32Array(numBins);
  const binEnds = new Int32Array(numBins);
  const binFlowRates = new Float64Array(numBins);
  const binSpans = new Float64Array(numBins);
  const binStartTimes = new Float64Array(numBins);
  const binEndTimes = new Float64Array(numBins);
  const binMarginFracs = new Float64Array(numBins);
  const timeScaleSec = timestep ?? 1;

  for (let b = 0; b < numBins; b++) {
    const start = Math.floor((b * n) / numBins);
    const end = Math.floor(((b + 1) * n) / numBins);
    binStarts[b] = start;
    binEnds[b] = end;
    const count = Math.max(1, end - start);

    let tMin = Infinity;
    let tMax = -Infinity;
    let finiteTimeCount = 0;
    let mCount = 0;
    for (let e = start; e < end; e++) {
      const idx = order[e];
      const t = timeCol[idx];
      if (Number.isFinite(t)) {
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
        finiteTimeCount++;
      }
      if (marginMask[idx]) mCount++;
    }
    if (finiteTimeCount > 0) {
      binStartTimes[b] = tMin;
      binEndTimes[b] = tMax;
      const rawSpan = tMax - tMin;
      binSpans[b] = finiteTimeCount >= 2 ? rawSpan : Number.NaN;
      if (hasRealVaryingTime && finiteTimeCount >= 2 && rawSpan > 0) {
        // Correct k/(k-1) inter-event interval bias so unequal bin sizes do not distort flow rate
        const unbiasedDt = ((rawSpan * finiteTimeCount) / (finiteTimeCount - 1)) * timeScaleSec;
        binFlowRates[b] = finiteTimeCount / Math.max(1e-9, unbiasedDt);
      } else {
        binFlowRates[b] = Number.NaN;
      }
    } else {
      binStartTimes[b] = start;
      binEndTimes[b] = Math.max(start, end - 1);
      binSpans[b] = Number.NaN;
      binFlowRates[b] = Number.NaN;
    }
    binMarginFracs[b] = mCount / count;
  }

  // Check if Time clock is coarsely quantized relative to bin span (e.g., integer seconds with many bins per second)
  const medBinSpan = median(binSpans);
  const isCoarseClock =
    hasRealVaryingTime &&
    numBins >= 2 &&
    tickQuantum > 0 &&
    medBinSpan < 2 * tickQuantum;
  if (isCoarseClock) {
    warnings.push(
      `Time channel resolution (step ≈ ${tickQuantum}) is too coarse for bin duration (median span ${medBinSpan.toFixed(2)}); flow-rate stability was skipped.`,
    );
  }

  // Robust flow-rate MAD z-score (skip when Time is missing, constant, coarse-quantized, or single-bin)
  const flowRateAssessed = hasRealVaryingTime && !isCoarseClock && numBins >= 2 && n >= 10;
  const flowRateZs = new Float64Array(numBins);
  if (flowRateAssessed) {
    let finiteRateBins = 0;
    for (let b = 0; b < numBins; b++) {
      if (Number.isFinite(binFlowRates[b])) finiteRateBins++;
    }
    if (finiteRateBins >= 2) {
      const medRate = median(binFlowRates);
      const madRate = mad(binFlowRates, medRate);
      // Floor scale to 2% of median rate so perfectly uniform synthetic time doesn't divide by 0
      const rateScale = Math.max(1.4826 * madRate, Math.abs(medRate) * 0.02, 1e-9);
      for (let b = 0; b < numBins; b++) {
        const rate = binFlowRates[b];
        flowRateZs[b] = Number.isFinite(rate) ? Math.abs(rate - medRate) / rateScale : 0;
      }
    }
  }
  for (let b = 0; b < numBins; b++) {
    if (!flowRateAssessed || !Number.isFinite(binFlowRates[b])) binFlowRates[b] = 0;
  }

  // 3. Per-channel signal drift in stabilized display space (Logicle/Arcsinh/Linear).
  // Use bin mean (smooth and continuous even for 50/50 bimodal lineage markers like CD3,
  // whereas raw p50 jumps discontinuously across the bimodal gap on small bins).
  const maxSignalZs = new Float64Array(numBins);
  const flaggedChannelSet = new Set<string>();

  if (numBins >= 2) {
    for (const chIdx of monitoredIndices) {
      const ch = dataset.channels[chIdx];
      const tx = defaultTransformForChannel(ch, dataset.modality);
      const col = transformColumn(dataset.columns[chIdx], tx);

      const binMean = new Float64Array(numBins);
      for (let b = 0; b < numBins; b++) {
        const start = binStarts[b];
        const end = binEnds[b];
        let sum = 0;
        let valid = 0;
        for (let e = start; e < end; e++) {
          const v = col[order[e]];
          if (Number.isFinite(v)) {
            sum += v;
            valid++;
          }
        }
        binMean[b] = valid > 0 ? sum / valid : Number.NaN;
      }

      const medMean = median(binMean);
      const scaleMean = Math.max(1.4826 * mad(binMean, medMean), 0.015);

      for (let b = 0; b < numBins; b++) {
        if (!Number.isFinite(binMean[b])) continue;
        const z = Math.abs(binMean[b] - medMean) / scaleMean;
        if (z > maxSignalZs[b]) maxSignalZs[b] = z;
        if (z > signalDriftZThreshold) {
          flaggedChannelSet.add(ch.name);
        }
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
        mask[order[e]] = 0;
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
    hasTimeChannel: hasTimeChannel && hasFiniteTime,
    flowRateAssessed,
    timeUnit: hasValidTimestep ? 'seconds' : hasTimeChannel && hasFiniteTime ? 'raw_ticks' : 'event_index',
    timestep,
    nonMonotonicTime,
    warnings,
  };
}
