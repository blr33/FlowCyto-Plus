import { evaluateGateDag, type GateEvaluationResult } from './gating.js';
import type {
  ChannelMeta,
  ChannelStats,
  FcsDataset,
  GateNode,
  PopulationStats,
  TransformSpec,
} from './types.js';

function sortedPercentile(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const pos = Math.max(0, Math.min(n - 1, q * (n - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

export interface ChannelStatsOptions {
  /**
   * Handling of non-positive (<= 0) compensated/background events when computing gMFI:
   * - 'strict' (default): returns NaN if any finite event is <= 0 (transparently refusing to drop negative events).
   * - 'positive_only': computes geometric mean over strictly positive events only (inspect `nonPositiveCount`).
   */
  gMfiMode?: 'strict' | 'positive_only';
}

export type DetailedChannelStats = ChannelStats & {
  /** Count of finite events <= 0 that cannot enter a real geometric mean. */
  nonPositiveCount?: number;
};

/**
 * Compute full cytometry distribution statistics for a single channel within a gated event mask:
 * MFI (mean), gMFI, median, SD, rSD (1.4826 * MAD), CV%, rCV%, and p5/p25/p75/p95.
 */
export function computeChannelStats(
  col: Float32Array,
  mask: Uint8Array | null,
  channel: Pick<ChannelMeta, 'name' | 'stain'>,
  options: ChannelStatsOptions = {},
): DetailedChannelStats {
  const nTotal = col.length;
  let count = 0;
  for (let i = 0; i < nTotal; i++) {
    if (mask && mask[i] === 0) continue;
    if (Number.isFinite(col[i])) count++;
  }

  if (count === 0) {
    return {
      channel: channel.name,
      stain: channel.stain,
      mean: Number.NaN,
      gMFI: Number.NaN,
      median: Number.NaN,
      sd: Number.NaN,
      rSD: Number.NaN,
      cv: Number.NaN,
      rCV: Number.NaN,
      p5: Number.NaN,
      p25: Number.NaN,
      p75: Number.NaN,
      p95: Number.NaN,
      nonPositiveCount: 0,
    };
  }

  const vals = new Float32Array(count);
  let sum = 0;
  let logSum = 0;
  let posCount = 0;
  let k = 0;
  for (let i = 0; i < nTotal; i++) {
    if (mask && mask[i] === 0) continue;
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    vals[k++] = v;
    sum += v;
    if (v > 0) {
      logSum += Math.log(v);
      posCount++;
    }
  }

  const nonPositiveCount = count - posCount;
  const gMfiMode = options.gMfiMode ?? 'strict';
  const mean = sum / count;
  const gMFI =
    gMfiMode === 'strict'
      ? nonPositiveCount === 0 && posCount > 0
        ? Math.exp(logSum / posCount)
        : Number.NaN
      : posCount > 0
        ? Math.exp(logSum / posCount)
        : Number.NaN;

  let sqDiff = 0;
  for (let i = 0; i < count; i++) {
    const d = vals[i] - mean;
    sqDiff += d * d;
  }
  const sd = count > 1 ? Math.sqrt(sqDiff / (count - 1)) : Number.NaN;

  vals.sort();
  const median = sortedPercentile(vals, 0.5);
  const p5 = sortedPercentile(vals, 0.05);
  const p25 = sortedPercentile(vals, 0.25);
  const p75 = sortedPercentile(vals, 0.75);
  const p95 = sortedPercentile(vals, 0.95);

  const absDevs = new Float32Array(count);
  for (let i = 0; i < count; i++) absDevs[i] = Math.abs(vals[i] - median);
  absDevs.sort();
  const mad = sortedPercentile(absDevs, 0.5);
  const rSD = count > 1 ? 1.4826 * mad : Number.NaN;

  const cv = Number.isFinite(sd) && mean > 1e-9 ? (sd / mean) * 100 : Number.NaN;
  const rCV = Number.isFinite(rSD) && median > 1e-9 ? (rSD / median) * 100 : Number.NaN;

  return {
    channel: channel.name,
    stain: channel.stain,
    mean,
    gMFI,
    median,
    sd,
    rSD,
    cv,
    rCV,
    p5,
    p25,
    p75,
    p95,
    nonPositiveCount,
  };
}

/**
 * Compute Maecker / BD Stain Index between positive and negative populations:
 * SI = (median_pos - median_neg) / (2 * rSD_neg), where rSD_neg = P84.13(neg) - P50(neg)
 * (robust to zero-inflated CyTOF negative distributions where symmetric MAD collapses to 0).
 */
export function computeStainIndex(
  col: Float32Array,
  posMask: Uint8Array,
  negMask: Uint8Array,
): number {
  const nTotal = col.length;
  let posCount = 0;
  let negCount = 0;
  for (let i = 0; i < nTotal; i++) {
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    if (posMask[i]) posCount++;
    if (negMask[i]) negCount++;
  }
  if (posCount === 0 || negCount < 2) return Number.NaN;

  const posVals = new Float32Array(posCount);
  const negVals = new Float32Array(negCount);
  let pi = 0;
  let ni = 0;
  for (let i = 0; i < nTotal; i++) {
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    if (posMask[i]) posVals[pi++] = v;
    if (negMask[i]) negVals[ni++] = v;
  }
  posVals.sort();
  negVals.sort();

  const medPos = sortedPercentile(posVals, 0.5);
  const medNeg = sortedPercentile(negVals, 0.5);
  const p84Neg = sortedPercentile(negVals, 0.8413);
  let rSdNeg = p84Neg - medNeg;
  if (rSdNeg <= 1e-9) {
    // Fallback to symmetric MAD if upper half is tied while lower half varies
    const devs = new Float32Array(negCount);
    for (let i = 0; i < negCount; i++) devs[i] = Math.abs(negVals[i] - medNeg);
    devs.sort();
    rSdNeg = 1.4826 * sortedPercentile(devs, 0.5);
  }
  const denom = 2 * rSdNeg;
  if (!Number.isFinite(denom) || denom <= 1e-9) return Number.NaN;
  return (medPos - medNeg) / denom;
}

/**
 * Compute live population statistics across the root population and every gate in a DAG.
 */
export function computePopulationStats(
  dataset: FcsDataset,
  gates: readonly GateNode[],
  options: {
    channels?: string[];
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
    evaluation?: GateEvaluationResult;
    includeRoot?: boolean;
    gMfiMode?: 'strict' | 'positive_only';
  } = {},
): PopulationStats[] {
  const evaluation =
    options.evaluation ??
    evaluateGateDag(dataset, gates, {
      transforms: options.transforms,
      rootMask: options.rootMask,
    });
  const effectiveRootMask = options.rootMask ?? evaluation.rootMask ?? null;

  const targetChannels = options.channels
    ? dataset.channels.filter(
        (c) => options.channels!.includes(c.name) || options.channels!.includes(c.stain),
      )
    : dataset.channels.filter((c) => !/^(?:time|hdr-?t)$/i.test(c.name.trim()));

  const totalCount = evaluation.counts.get('root') ?? dataset.eventCount;
  const results: PopulationStats[] = [];

  const buildChannelMap = (mask: Uint8Array | null): Record<string, ChannelStats> => {
    const out: Record<string, ChannelStats> = Object.create(null);
    for (const ch of targetChannels) {
      out[ch.name] = computeChannelStats(dataset.columns[ch.index - 1], mask, ch, {
        gMfiMode: options.gMfiMode,
      });
    }
    return out;
  };

  if (options.includeRoot !== false) {
    results.push({
      gateId: 'root',
      gateName: 'All Events',
      parentId: null,
      count: totalCount,
      parentCount: totalCount,
      totalCount,
      pctParent: totalCount > 0 ? 100 : 0,
      pctTotal: totalCount > 0 ? 100 : 0,
      channels: buildChannelMap(effectiveRootMask),
    });
  }

  const byId = new Map(gates.map((g) => [g.id, g]));
  for (const id of evaluation.order) {
    const gate = byId.get(id);
    if (!gate) continue;
    const mask = evaluation.masks.get(id) ?? null;
    const count = evaluation.counts.get(id) ?? 0;
    const parentCount = gate.parentId
      ? evaluation.counts.get(gate.parentId) ?? totalCount
      : totalCount;

    results.push({
      gateId: gate.id,
      gateName: gate.name,
      parentId: gate.parentId,
      count,
      parentCount,
      totalCount,
      pctParent: parentCount > 0 ? (count / parentCount) * 100 : 0,
      pctTotal: totalCount > 0 ? (count / totalCount) * 100 : 0,
      channels: buildChannelMap(mask),
    });
  }

  return results;
}
