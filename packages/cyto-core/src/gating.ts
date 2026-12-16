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

/** Resolve a channel name/stain/ontology alias to its 0-based column index in a dataset. */
export function resolveChannelIndex(dataset: FcsDataset, query: string): number {
  const exact = dataset.channels.findIndex(
    (c) => c.name === query || c.stain === query || c.label === query,
  );
  if (exact >= 0) return exact;

  const norm = query.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const ci = dataset.channels.findIndex(
    (c) =>
      c.name.toLowerCase().replace(/[^a-z0-9]/g, '') === norm ||
      c.stain.toLowerCase().replace(/[^a-z0-9]/g, '') === norm,
  );
  if (ci >= 0) return ci;

  // Ontology fallback
  const targetOnt = matchMarkerOntology(query);
  if (targetOnt) {
    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      const ont = matchMarkerOntology(ch.stain || ch.name) ?? matchMarkerOntology(ch.name);
      if (ont && ont.id === targetOnt.id) return i;
    }
  }
  return -1;
}

/** Topological sort of GateNode DAG with explicit cycle detection. */
export function topologicalSortGates(gates: readonly GateNode[]): GateNode[] {
  const byId = new Map<string, GateNode>();
  for (const g of gates) byId.set(g.id, g);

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

  // Cache transformed display columns by key
  const txCache = new Map<string, Float32Array>();

  const getColumn = (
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
      options.transforms?.[ch.name] ??
      options.transforms?.[channelName] ??
      defaultTransformForChannel(ch, dataset.modality);
    const cacheKey = `${idx}:${JSON.stringify(tx)}`;
    let cached = txCache.get(cacheKey);
    if (!cached) {
      cached = transformColumn(rawCol, tx);
      txCache.set(cacheKey, cached);
    }
    return cached;
  };

  for (const gate of sorted) {
    const parentMask = gate.parentId ? masks.get(gate.parentId) ?? rootMask : rootMask;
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
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        if (x >= lo && x <= hi) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.type === 'rectangle') {
      const xCol = getColumn(gate.xChannel, space, gate.xTransform);
      const yCol = getColumn(gate.yChannel, space, gate.yTransform);
      const xLo = Math.min(gate.xMin, gate.xMax);
      const xHi = Math.max(gate.xMin, gate.xMax);
      const yLo = Math.min(gate.yMin, gate.yMax);
      const yHi = Math.max(gate.yMin, gate.yMax);
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (x >= xLo && x <= xHi && y >= yLo && y <= yHi) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.type === 'polygon') {
      const xCol = getColumn(gate.xChannel, space, gate.xTransform);
      const yCol = getColumn(gate.yChannel, space, gate.yTransform);
      const nv = gate.vertices.length;
      const vx = new Float64Array(nv);
      const vy = new Float64Array(nv);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < nv; k++) {
        const px = gate.vertices[k][0];
        const py = gate.vertices[k][1];
        vx[k] = px;
        vy[k] = py;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (x < minX || x > maxX || y < minY || y > maxY) continue;
        if (pointInPolygon(x, y, vx, vy, nv)) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.type === 'ellipse') {
      const xCol = getColumn(gate.xChannel, space, gate.xTransform);
      const yCol = getColumn(gate.yChannel, space, gate.yTransform);
      const cos = Math.cos(gate.angleRad);
      const sin = Math.sin(gate.angleRad);
      const invRx = 1 / Math.max(1e-12, gate.rx);
      const invRy = 1 / Math.max(1e-12, gate.ry);
      const cx = gate.cx;
      const cy = gate.cy;

      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const dx = xCol[i] - cx;
        const dy = yCol[i] - cy;
        const u = (dx * cos + dy * sin) * invRx;
        const v = (-dx * sin + dy * cos) * invRy;
        if (u * u + v * v <= 1.0) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.type === 'quadrant') {
      const xCol = getColumn(gate.xChannel, space, gate.xTransform);
      const yCol = getColumn(gate.yChannel, space, gate.yTransform);
      const cx = gate.cx;
      const cy = gate.cy;
      const reg = gate.region ?? 'Q2';

      for (let i = 0; i < n; i++) {
        if (parentMask && parentMask[i] === 0) continue;
        const x = xCol[i];
        const y = yCol[i];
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

    masks.set(gate.id, out);
    counts.set(gate.id, count);
  }

  return {
    order: sorted.map((g) => g.id),
    masks,
    counts,
  };
}

/** Find a bimodal valley / Otsu threshold in [0, 1] display space for a transformed column. */
function detectBimodalThreshold(
  col: Float32Array,
  mask: Uint8Array | null,
  tx: TransformSpec,
): { threshold: number; separation: number; lowPeak: number; highPeak: number } {
  const h = bin1D(col, mask, { bins: 128, transform: tx, range: [0, 1], kdeSigma: 2.2 });
  const kde = h.kde;

  // Otsu variance split on 1D KDE
  let total = 0;
  let sumAll = 0;
  for (let i = 0; i < kde.length; i++) {
    total += kde[i];
    sumAll += i * kde[i];
  }
  if (total <= 0) return { threshold: 0.5, separation: 0, lowPeak: 0.2, highPeak: 0.7 };

  let wB = 0;
  let sumB = 0;
  let bestBin = 64;
  let maxBetween = -1;
  let bestMB = 30;
  let bestMF = 90;

  for (let i = 8; i < kde.length - 8; i++) {
    wB += kde[i];
    if (wB <= 0) continue;
    const wF = total - wB;
    if (wF <= 0) break;
    sumB += i * kde[i];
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

  // Refine to deepest local valley between bestMB and bestMF
  const left = Math.max(4, Math.floor(bestMB));
  const right = Math.min(kde.length - 5, Math.ceil(bestMF));
  let valleyBin = bestBin;
  let minVal = kde[bestBin];
  for (let i = left; i <= right; i++) {
    if (kde[i] < minVal) {
      minVal = kde[i];
      valleyBin = i;
    }
  }

  const threshold = (valleyBin + 0.5) / kde.length;
  const lowPeak = bestMB / kde.length;
  const highPeak = bestMF / kde.length;
  const separation = Math.max(0, highPeak - lowPeak);
  return { threshold, separation, lowPeak, highPeak };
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
      vals.push(rawCol[i]);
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
 * AI Gating Proposer: inspects channels, marker ontologies, and modality to automatically
 * synthesize a biologically sound hierarchical gating strategy with confidence scores & rationale.
 */
export function proposeGatingStrategy(
  dataset: FcsDataset,
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
  } = {},
): ProposedGate[] {
  const proposed: ProposedGate[] = [];
  const builtGates: GateNode[] = [];

  const getCh = (query: string): ChannelMeta | undefined => {
    const idx = resolveChannelIndex(dataset, query);
    return idx >= 0 ? dataset.channels[idx] : undefined;
  };

  const getTx = (ch: ChannelMeta): TransformSpec =>
    options.transforms?.[ch.name] ?? defaultTransformForChannel(ch, dataset.modality);

  const register = (gate: GateNode, confidence: number, rationale: string): Uint8Array => {
    builtGates.push(gate);
    const ev = evaluateGateDag(dataset, builtGates, {
      transforms: options.transforms,
      rootMask: options.rootMask,
    });
    const mask = ev.masks.get(gate.id)!;
    const count = ev.counts.get(gate.id) ?? 0;
    const parentCount = gate.parentId
      ? ev.counts.get(gate.parentId) ?? dataset.eventCount
      : ev.counts.get('root') ?? dataset.eventCount;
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
      lastMask = register(
        {
          id: 'ai_dna_intact',
          name: 'Intact Nucleated (DNA+)',
          parentId: null,
          type: 'rectangle',
          xChannel: dna1.name,
          yChannel: dna2.name,
          xMin: 0.35,
          xMax: 0.92,
          yMin: 0.35,
          yMax: 0.95,
          coordinateSpace: 'display',
        },
        0.93,
        'Selects Ir191+/Ir193+ nucleated intact cells and excludes calibration beads/debris.',
      );
      lastId = 'ai_dna_intact';
    }
    if (evLen && dna1) {
      lastMask = register(
        {
          id: 'ai_cytof_singlets',
          name: 'Singlets (Event_length)',
          parentId: lastId,
          type: 'rectangle',
          xChannel: evLen.name,
          yChannel: dna1.name,
          xMin: 0.05,
          xMax: 0.26,
          yMin: 0.35,
          yMax: 0.85,
          coordinateSpace: 'display',
        },
        0.91,
        'Excludes extended ion-cloud doublets with high Event_length.',
      );
      lastId = 'ai_cytof_singlets';
    }
    if (cis && cd45) {
      const cisSplit = detectBimodalThreshold(dataset.columns[cis.index - 1], lastMask, getTx(cis));
      lastMask = register(
        {
          id: 'ai_cytof_live',
          name: 'Live CD45+ Leukocytes',
          parentId: lastId,
          type: 'rectangle',
          xChannel: cis.name,
          yChannel: cd45.name,
          xMin: 0.0,
          xMax: Math.max(0.28, Math.min(0.55, cisSplit.threshold)),
          yMin: 0.3,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.92,
        'Selects Cisplatin-negative viable CD45+ leukocytes.',
      );
      lastId = 'ai_cytof_live';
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
      }
    }
    return proposed;
  }

  // Conventional / Spectral / Cell Cycle / Bead hierarchy
  const fscA = getCh('FSC-A');
  const fscH = getCh('FSC-H');
  const sscA = getCh('SSC-A');
  const liveDead = getCh('Live/Dead');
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
    curMask = register(
      {
        id: 'ai_cells',
        name: 'Cells (Non-Debris)',
        parentId: null,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: [
          [0.18, 0.04],
          [0.95, 0.04],
          [0.95, 0.85],
          [0.18, 0.85],
        ],
        coordinateSpace: 'display',
      },
      0.95,
      'Excludes low-FSC/low-SSC cellular debris below 18% of forward scatter range.',
    );
    curParent = 'ai_cells';
  }

  if (fscA && fscH) {
    curMask = register(
      {
        id: 'ai_singlets',
        name: 'Singlets',
        parentId: curParent,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: fscH.name,
        vertices: [
          [0.15, 0.12],
          [0.92, 0.78],
          [0.86, 0.96],
          [0.12, 0.24],
        ],
        coordinateSpace: 'display',
      },
      0.94,
      'Diagonal FSC-A vs FSC-H gate removes cell doublets with disproportionate area-to-height ratio.',
    );
    curParent = 'ai_singlets';
  }

  if (liveDead && sscA) {
    const ldSplit = detectBimodalThreshold(
      dataset.columns[liveDead.index - 1],
      curMask,
      getTx(liveDead),
    );
    const cutoff = Math.max(0.32, Math.min(0.68, ldSplit.threshold));
    curMask = register(
      {
        id: 'ai_live',
        name: 'Live Cells',
        parentId: curParent,
        type: 'rectangle',
        xChannel: liveDead.name,
        yChannel: sscA.name,
        xMin: 0.0,
        xMax: cutoff,
        yMin: 0.0,
        yMax: 0.9,
        coordinateSpace: 'display',
      },
      0.92,
      `Excludes viability-dye bright dead cells above display threshold ${cutoff.toFixed(2)}.`,
    );
    curParent = 'ai_live';
  }

  // Separate Lymphocytes vs Monocytes if CD14 or scatter allows
  let lymphParent = curParent;
  let lymphMask = curMask;
  if (fscA && sscA && (cd3 || cd19 || cd14)) {
    lymphMask = register(
      {
        id: 'ai_lymphocytes',
        name: 'Lymphocytes',
        parentId: curParent,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: [
          [0.20, 0.04],
          [0.52, 0.04],
          [0.52, 0.24],
          [0.20, 0.24],
        ],
        coordinateSpace: 'display',
      },
      0.91,
      'Low-SSC lymphoid cluster separated from higher-SSC monocytes/granulocytes.',
    );
    lymphParent = 'ai_lymphocytes';
  }

  if (cd14 && sscA) {
    const cd14Split = detectBimodalThreshold(
      dataset.columns[cd14.index - 1],
      curMask,
      getTx(cd14),
    );
    register(
      {
        id: 'ai_monocytes',
        name: 'Monocytes (CD14+)',
        parentId: curParent,
        type: 'rectangle',
        xChannel: cd14.name,
        yChannel: sscA.name,
        xMin: cd14Split.threshold,
        xMax: 1.0,
        yMin: 0.15,
        yMax: 0.75,
        coordinateSpace: 'display',
      },
      0.9,
      'CD14+ intermediate-SSC myeloid monocytes.',
    );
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

    const tMask = register(
      {
        id: 'ai_t_cells',
        name: 'T Cells (CD3+)',
        parentId: lymphParent,
        type: 'rectangle',
        xChannel: cd3.name,
        yChannel: cd19.name,
        xMin: cd3Split.threshold,
        xMax: 1.0,
        yMin: 0.0,
        yMax: cd19Split.threshold,
        coordinateSpace: 'display',
      },
      0.93,
      `CD3+ CD19- T cell lineage (valley threshold x=${cd3Split.threshold.toFixed(2)}).`,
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
        xMax: cd3Split.threshold,
        yMin: cd19Split.threshold,
        yMax: 1.0,
        coordinateSpace: 'display',
      },
      0.92,
      `CD3- CD19+ B cell lineage (valley threshold y=${cd19Split.threshold.toFixed(2)}).`,
    );

    if (cd56) {
      const cd56Split = detectBimodalThreshold(
        dataset.columns[cd56.index - 1],
        lymphMask,
        getTx(cd56),
      );
      register(
        {
          id: 'ai_nk_cells',
          name: 'NK Cells (CD3- CD56+)',
          parentId: lymphParent,
          type: 'rectangle',
          xChannel: cd3.name,
          yChannel: cd56.name,
          xMin: 0.0,
          xMax: cd3Split.threshold,
          yMin: cd56Split.threshold,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.89,
        'CD3- CD56+ Natural Killer cell population.',
      );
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

      const cd4Mask = register(
        {
          id: 'ai_cd4_t',
          name: 'CD4+ Helper T',
          parentId: 'ai_t_cells',
          type: 'rectangle',
          xChannel: cd4.name,
          yChannel: cd8.name,
          xMin: cd4Split.threshold,
          xMax: 1.0,
          yMin: 0.0,
          yMax: cd8Split.threshold,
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
          xMax: cd4Split.threshold,
          yMin: cd8Split.threshold,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        0.92,
        'CD4- CD8+ cytotoxic T cell subset.',
      );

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
        const cx = raSplit.threshold;
        const cy = ccr7Split.threshold;
        const quads: Array<{ id: string; name: string; region: 'Q1' | 'Q2' | 'Q3' | 'Q4' }> = [
          { id: 'ai_cd4_naive', name: 'CD4 Naive (RA+ CCR7+)', region: 'Q2' },
          { id: 'ai_cd4_cm', name: 'CD4 Central Memory (RA- CCR7+)', region: 'Q1' },
          { id: 'ai_cd4_em', name: 'CD4 Effector Memory (RA- CCR7-)', region: 'Q4' },
          { id: 'ai_cd4_temra', name: 'CD4 TEMRA (RA+ CCR7-)', region: 'Q3' },
        ];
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
            0.86,
            `CD45RA/CCR7 memory quadrant ${q.region} centered at (${cx.toFixed(2)}, ${cy.toFixed(2)}).`,
          );
        }
      }
    }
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
    // Remap channel names via ontology onto target dataset
    const mapped: GateNode[] = [];
    const skippedSteps: string[] = [];
    const validIds = new Set<string>();

    for (const g of template as readonly GateNode[]) {
      if (g.parentId && !validIds.has(g.parentId)) {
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

  // Instantiate GatingTemplatePack steps with ontology channel resolution & adaptive thresholds
  const pack = template as GatingTemplatePack;
  const gates: GateNode[] = [];
  const skippedSteps: string[] = [];
  const validIds = new Set<string>();

  for (const step of pack.steps) {
    if (step.parentId && !validIds.has(step.parentId)) {
      skippedSteps.push(step.id);
      continue;
    }
    if (step.gateType === 'boolean') {
      const refs = step.booleanRefs ?? [];
      if (refs.length > 0 && refs.every((r) => validIds.has(r))) {
        gates.push({
          id: step.id,
          name: step.name,
          parentId: step.parentId,
          type: 'boolean',
          op: step.booleanOp ?? 'AND',
          refs,
          metadata: { proposedBy: 'template', rationale: step.description },
        });
        validIds.add(step.id);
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
    const parentEv =
      gates.length > 0 ? evaluateGateDag(dataset, gates, options) : undefined;
    const parentMask =
      step.parentId && parentEv ? parentEv.masks.get(step.parentId) ?? null : options.rootMask ?? null;

    if (step.gateType === 'range' || !step.yMarker) {
      const split = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
      const min = step.defaultBounds?.xMin ?? split.threshold;
      const max = step.defaultBounds?.xMax ?? 1.0;
      gates.push({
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
      validIds.add(step.id);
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
      gates.push({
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
      gates.push({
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
      gates.push({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'quadrant',
        xChannel: xCh.name,
        yChannel: yCh.name,
        cx,
        cy,
        region: 'Q2',
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    } else {
      // Rectangle with smart polarity inference from step name (e.g. Live = negative, B cells = x- y+)
      const xNeg = /live|cisplatin-|cd3-|cd4-/i.test(step.name) || /cd3- /i.test(step.description);
      const yPos = /cd19\+|cd56\+|cd8\+/i.test(step.name) && !/cd3\+/i.test(step.name);
      const xMin = step.defaultBounds?.xMin ?? (xNeg ? 0.0 : xSplit.threshold);
      const xMax = step.defaultBounds?.xMax ?? (xNeg ? xSplit.threshold : 1.0);
      const yMin = step.defaultBounds?.yMin ?? (yPos ? ySplit.threshold : 0.0);
      const yMax = step.defaultBounds?.yMax ?? (yPos ? 1.0 : yCh.isScatterOrTime ? 0.9 : ySplit.threshold);
      gates.push({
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
    validIds.add(step.id);
  }

  const evaluation = evaluateGateDag(dataset, gates, options);
  return { gates, evaluation, skippedSteps };
}

export { inverseTransformValue };
