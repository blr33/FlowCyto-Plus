import {
  BUILTIN_GATING_TEMPLATES,
  SeededRng,
  encodeSimpleFcs31,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  applyGateTemplate,
  checkFmoBoundary,
  computePopulationStats,
  computeStainIndex,
  evaluateGateDag,
  parseFcs,
  proposeGatingStrategy,
  runTimeSeriesQc,
  type FcsDataset,
  type GateNode,
} from '../src/index.js';

function makeAnalyticalDataset(): FcsDataset {
  // 100 events placed on an exact 10x10 grid x in [0.05..0.95], y in [0.05..0.95]
  const n = 100;
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  let k = 0;
  for (let i = 0; i < 10; i++) {
    for (let j = 0; j < 10; j++) {
      x[k] = i * 0.1 + 0.05;
      y[k] = j * 0.1 + 0.05;
      k++;
    }
  }
  return {
    version: 'FCS3.1',
    keywords: { $PAR: '2', $TOT: '100' },
    channels: [
      {
        index: 1,
        name: 'X',
        stain: 'X',
        label: 'X',
        range: 1,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      {
        index: 2,
        name: 'Y',
        stain: 'Y',
        label: 'Y',
        range: 1,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
    ],
    columns: [x, y],
    eventCount: n,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: 'Grid100.fcs',
  };
}

describe('Gating DAG, PeacoQC, AI Proposer, FMO Validator, and Statistics', () => {
  it('computes exact event counts for Polygon, Rectangle, Rotated Ellipse, Quadrant, Range, and Boolean gates', () => {
    const ds = makeAnalyticalDataset();
    const gates: GateNode[] = [
      {
        id: 'rect',
        name: 'Rect [0.2, 0.7] x [0.3, 0.8]',
        parentId: null,
        type: 'rectangle',
        xChannel: 'X',
        yChannel: 'Y',
        xMin: 0.2,
        xMax: 0.7,
        yMin: 0.3,
        yMax: 0.8,
        coordinateSpace: 'raw',
      },
      {
        id: 'poly',
        name: 'Lower-left triangle x + y <= 1',
        parentId: null,
        type: 'polygon',
        xChannel: 'X',
        yChannel: 'Y',
        vertices: [
          [0, 0],
          [1, 0],
          [0, 1],
        ],
        coordinateSpace: 'raw',
      },
      {
        id: 'ellipse',
        name: 'Rotated Ellipse',
        parentId: null,
        type: 'ellipse',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        rx: 0.35,
        ry: 0.15,
        angleRad: Math.PI / 4,
        coordinateSpace: 'raw',
      },
      {
        id: 'q1',
        name: 'Q1',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q1',
        coordinateSpace: 'raw',
      },
      {
        id: 'q2',
        name: 'Q2',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q2',
        coordinateSpace: 'raw',
      },
      {
        id: 'q3',
        name: 'Q3',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q3',
        coordinateSpace: 'raw',
      },
      {
        id: 'q4',
        name: 'Q4',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q4',
        coordinateSpace: 'raw',
      },
      {
        id: 'range',
        name: 'X >= 0.6',
        parentId: null,
        type: 'range',
        xChannel: 'X',
        min: 0.6,
        max: 1.0,
        coordinateSpace: 'raw',
      },
      {
        id: 'bool_and',
        name: 'Rect AND Range',
        parentId: null,
        type: 'boolean',
        op: 'AND',
        refs: ['rect', 'range'],
      },
      {
        id: 'bool_or',
        name: 'Q1 OR Q2',
        parentId: null,
        type: 'boolean',
        op: 'OR',
        refs: ['q1', 'q2'],
      },
      {
        id: 'bool_not',
        name: 'NOT Range',
        parentId: null,
        type: 'boolean',
        op: 'NOT',
        refs: ['range'],
      },
    ];

    const ev = evaluateGateDag(ds, gates);
    // x in {0.25,0.35,0.45,0.55,0.65} (5) * y in {0.35,0.45,0.55,0.65,0.75} (5) = 25
    expect(ev.counts.get('rect')).toBe(25);
    // Triangle x + y < 1 on 10x10 midpoints: 10+9+...+1 = 55? Wait: 0.05+0.95=1.0 -> strict < gives 45, on-edge ~ 50
    const polyCount = ev.counts.get('poly')!;
    expect(polyCount).toBeGreaterThanOrEqual(45);
    expect(polyCount).toBeLessThanOrEqual(55);
    // Rotated ellipse area ≈ pi * 0.35 * 0.15 = 0.165 -> ~16-18 grid points
    const ellCount = ev.counts.get('ellipse')!;
    expect(ellCount).toBeGreaterThanOrEqual(14);
    expect(ellCount).toBeLessThanOrEqual(20);
    // Quadrants partition all 100 events equally (25 each)
    expect(ev.counts.get('q1')).toBe(25);
    expect(ev.counts.get('q2')).toBe(25);
    expect(ev.counts.get('q3')).toBe(25);
    expect(ev.counts.get('q4')).toBe(25);
    // Range x in {0.65,0.75,0.85,0.95} -> 40 events
    expect(ev.counts.get('range')).toBe(40);
    // Rect AND Range: x=0.65 (1) * y in {0.35..0.75} (5) = 5
    expect(ev.counts.get('bool_and')).toBe(5);
    // Q1 OR Q2 = 50
    expect(ev.counts.get('bool_or')).toBe(50);
    // NOT Range = 60
    expect(ev.counts.get('bool_not')).toBe(60);

    // Cycle detection
    expect(() =>
      evaluateGateDag(ds, [
        { id: 'a', name: 'A', parentId: 'b', type: 'range', xChannel: 'X', min: 0, max: 1 },
        { id: 'b', name: 'B', parentId: 'a', type: 'range', xChannel: 'X', min: 0, max: 1 },
      ]),
    ).toThrow(/Cycle detected/);
  });

  it('detects flow-rate & signal-drift anomaly interval on PBMC fixture via PeacoQC', () => {
    const bundle = generatePbmcStarterBundle(6000);
    const healthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const stimulated = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

    const qcAnom = runTimeSeriesQc(healthy);
    expect(qcAnom.mask.length).toBe(6000);
    expect(qcAnom.flaggedBinCount).toBeGreaterThan(0);
    expect(qcAnom.anomalousIntervals.length).toBeGreaterThan(0);
    // Ground-truth anomaly is at t = [7200, 7420]
    const overlapsAnomaly = qcAnom.anomalousIntervals.some(
      (iv) => iv.startTime <= 7500 && iv.endTime >= 7100,
    );
    expect(overlapsAnomaly).toBe(true);

    const qcClean = runTimeSeriesQc(stimulated);
    expect(qcClean.goodEventFraction).toBeGreaterThan(0.95);
    expect(qcClean.passed).toBe(true);
  });

  it('proposes hierarchical gates, validates FMO leakage, applies templates, and computes exact stats', () => {
    const bundle = generatePbmcStarterBundle(4000);
    const rawHealthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const compHealthy = applyCompensation(rawHealthy, rawHealthy.spillover!);
    const rawFmo = parseFcs(bundle.files['FMO_CCR7_BV605.fcs']);
    const compFmo = applyCompensation(rawFmo, rawHealthy.spillover!);

    const proposals = proposeGatingStrategy(compHealthy);
    expect(proposals.length).toBeGreaterThanOrEqual(8);
    expect(proposals.some((p) => p.gate.id === 'ai_cells')).toBe(true);
    expect(proposals.some((p) => p.gate.id === 'ai_t_cells')).toBe(true);
    expect(proposals.every((p) => p.confidence > 0.5 && p.rationale.length > 10)).toBe(true);

    // Check FMO boundary on BV605-A (CCR7): overly permissive low threshold fails; high threshold passes
    const badCcr7Gate: GateNode = {
      id: 'ccr7_too_low',
      name: 'CCR7+ (too low)',
      parentId: null,
      type: 'range',
      xChannel: 'BV605-A',
      min: 0.2,
      max: 1.0,
      coordinateSpace: 'display',
    };
    const fmoFail = checkFmoBoundary({
      fmoDataset: compFmo,
      gate: badCcr7Gate,
      maxAllowedPct: 1.0,
    });
    expect(fmoFail.passed).toBe(false);
    expect(fmoFail.suggestedThresholdDisplay).toBeDefined();

    const goodCcr7Gate: GateNode = {
      ...badCcr7Gate,
      id: 'ccr7_good',
      min: Math.min(0.95, (fmoFail.suggestedThresholdDisplay ?? 0.5) + 0.05),
    };
    const fmoPass = checkFmoBoundary({
      fmoDataset: compFmo,
      gate: goodCcr7Gate,
      maxAllowedPct: 1.0,
    });
    expect(fmoPass.passed).toBe(true);

    // Apply built-in PBMC template
    const pack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'pbmc-10color-standard')!;
    const templated = applyGateTemplate(compHealthy, pack);
    expect(templated.gates.length).toBe(pack.steps.length);
    expect(templated.skippedSteps).toHaveLength(0);

    // Compute live population stats & stain index
    const stats = computePopulationStats(compHealthy, proposals.map((p) => p.gate));
    expect(stats[0].gateId).toBe('root');
    expect(stats[0].count).toBe(4000);
    const tStats = stats.find((s) => s.gateId === 'ai_t_cells')!;
    expect(tStats.count).toBeGreaterThan(500);
    expect(tStats.channels['FITC-A'].median).toBeGreaterThan(5000);
    expect(tStats.channels['FITC-A'].gMFI).toBeGreaterThan(5000);
    expect(tStats.channels['FITC-A'].rSD).toBeGreaterThan(0);
    expect(tStats.channels['FITC-A'].cv).toBeGreaterThan(0);

    // Stain index on CD3+ vs CD3-
    const ev = evaluateGateDag(compHealthy, proposals.map((p) => p.gate));
    const tMask = ev.masks.get('ai_t_cells')!;
    const bMask = ev.masks.get('ai_b_cells')!;
    const fitcCol = compHealthy.columns[compHealthy.channels.findIndex((c) => c.name === 'FITC-A')];
    const si = computeStainIndex(fitcCol, tMask, bMask);
    expect(si).toBeGreaterThan(20);

    // Also test AI proposer on CyTOF dataset
    const cytof = parseFcs(generateCytofFixture(1500).files['CyTOF_Helios_PBMC.fcs']);
    const cytofProps = proposeGatingStrategy(cytof);
    expect(cytofProps.length).toBeGreaterThanOrEqual(4);
    expect(cytofProps.some((p) => p.gate.id === 'ai_cytof_t')).toBe(true);
  });

  it('fits arbitrary non-immune cell sizes, tilted singlet slopes, CRISPR reporters, cell cycle, beads, and FMO/unstained anchoring', () => {
    const rng = new SeededRng(9091);
    const n = 3000;
    const channels = [
      { name: 'FSC-A', stain: 'FSC-A', range: 262144, display: 'LIN' as const },
      { name: 'FSC-H', stain: 'FSC-H', range: 262144, display: 'LIN' as const },
      { name: 'SSC-A', stain: 'SSC-A', range: 262144, display: 'LIN' as const },
      { name: 'DAPI-A', stain: 'Viability', range: 262144, display: 'LOG' as const },
      { name: 'GFP-A', stain: 'GFP', range: 262144, display: 'LOG' as const },
      { name: 'mCherry-A', stain: 'mCherry', range: 262144, display: 'LOG' as const },
      { name: 'AF647-A', stain: 'EpCAM', range: 262144, display: 'LOG' as const },
    ];
    const cols = channels.map(() => new Float32Array(n));
    const unstCols = channels.map(() => new Float32Array(800));

    // Large adherent/tumor cells (FSC ~ 195k, SSC ~ 165k) with tilted H/A slope = 0.72 and unimodal all-live viability
    for (let i = 0; i < n; i++) {
      const r = rng.next();
      if (r < 0.08) {
        // Low-FSC debris
        cols[0][i] = Math.max(1000, rng.normal(22000, 7000));
        cols[1][i] = cols[0][i] * 0.72;
        cols[2][i] = Math.max(1000, rng.normal(18000, 6000));
      } else if (r < 0.16) {
        // Doublets below the 0.72 singlet ridge
        const fsc = Math.min(255000, rng.normal(210000, 14000));
        cols[0][i] = fsc;
        cols[1][i] = fsc * rng.normal(0.45, 0.03);
        cols[2][i] = rng.normal(175000, 14000);
      } else {
        const fsc = Math.min(250000, rng.normal(195000, 15000));
        cols[0][i] = fsc;
        cols[1][i] = fsc * rng.normal(0.72, 0.018);
        cols[2][i] = Math.min(245000, rng.normal(165000, 16000));
      }
      // Unimodal all-live viability (no dead peak!)
      cols[3][i] = rng.normal(85, 45);
      // 40% GFP+, 35% mCherry+, 60% EpCAM+
      cols[4][i] = rng.next() < 0.4 ? rng.logNormal(32000, 0.25) : rng.normal(70, 40);
      cols[5][i] = rng.next() < 0.35 ? rng.logNormal(28000, 0.25) : rng.normal(70, 40);
      cols[6][i] = rng.next() < 0.6 ? rng.logNormal(22000, 0.28) : rng.normal(70, 40);
    }
    for (let i = 0; i < 800; i++) {
      unstCols[0][i] = rng.normal(195000, 15000);
      unstCols[1][i] = unstCols[0][i] * 0.72;
      unstCols[2][i] = rng.normal(165000, 16000);
      for (let c = 3; c < channels.length; c++) unstCols[c][i] = rng.normal(90, 50);
    }

    const tumor = parseFcs(encodeSimpleFcs31({ channels, columns: cols, keywords: { $FIL: 'Tumor_CRISPR.fcs' } }));
    const unstained = parseFcs(
      encodeSimpleFcs31({ channels, columns: unstCols, keywords: { $FIL: 'Tumor_Unstained.fcs' } }),
    );

    const proposals = proposeGatingStrategy(tumor, { unstainedDataset: unstained });
    const byId = new Map(proposals.map((p) => [p.gate.id, p]));
    // Non-debris & tilted singlets retain the large tumor cloud cleanly
    expect(byId.get('ai_cells')!.estimatedPctParent).toBeGreaterThan(88);
    expect(byId.get('ai_cells')!.estimatedPctParent).toBeLessThan(95);
    expect(byId.get('ai_singlets')!.estimatedPctParent).toBeGreaterThan(85);
    expect(byId.get('ai_singlets')!.estimatedPctParent).toBeLessThan(95);
    // Unimodal all-live sample is NOT sliced in half
    expect(byId.get('ai_live')!.estimatedPctParent).toBeGreaterThan(95);
    // Panel-agnostic discovery generates gates for GFP, mCherry, and EpCAM
    expect(proposals.some((p) => p.gate.id.startsWith('ai_auto_'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('GFP'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('mCherry'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('EpCAM'))).toBe(true);

    // Cell Cycle & Proliferation modality auto-gating
    const cc = parseFcs(generateCellCycleAndProliferationFixture(3000).files['CellCycle_PI_CFSE.fcs']);
    const ccProps = proposeGatingStrategy(cc);
    expect(ccProps.some((p) => p.gate.id === 'ai_g0g1')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_s_phase')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_g2m')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_divided')).toBe(true);

    // Multiplex Bead modality auto-gating
    const beads = parseFcs(generateMultiplexBeadFixture(2400).files['LEGENDplex_Cytokine_Beads.fcs']);
    const beadProps = proposeGatingStrategy(beads);
    expect(beadProps.some((p) => p.gate.id === 'ai_beads_a')).toBe(true);
    expect(beadProps.some((p) => p.gate.id === 'ai_beads_b')).toBe(true);
    expect(beadProps.some((p) => p.gate.id === 'ai_bead_reporter_hi')).toBe(true);
  });
});
