import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeSpilloverSpreadingMatrix,
} from './compensation.js';
import {
  applyGateTemplate,
  checkFmoBoundary,
  evaluateGateDag,
  proposeGatingStrategy,
  resolveChannelIndex,
} from './gating.js';
import { runTimeSeriesQc } from './qc.js';
import { computePopulationStats } from './stats.js';
import { defaultTransformForChannel } from './transforms.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  FmoValidationResult,
  GateNode,
  PopulationStats,
  QcResult,
  SpectralUnmixingModel,
  TransformSpec,
} from './types.js';

export type SampleRole = 'sample' | 'unstained' | 'single_stain' | 'fmo';

export interface PanelDiagnosticIssue {
  severity: 'error' | 'warn' | 'info';
  category: 'margins' | 'spillover' | 'spreading' | 'transform' | 'controls' | 'qc';
  channel?: string;
  message: string;
  recommendation: string;
}

export interface ChannelMarginStat {
  channel: string;
  stain: string;
  range: number;
  edgeLowPct: number;
  edgeHighPct: number;
}

export interface SsmHotspot {
  primary: string;
  secondary: string;
  spreading: number;
}

export interface PanelDiagnosticsResult {
  sampleName: string;
  modality: string;
  status: 'pass' | 'warn' | 'fail';
  score: number;
  issues: PanelDiagnosticIssue[];
  marginReport: ChannelMarginStat[];
  ssmHotspots: SsmHotspot[];
}

export interface CohortShiftRow {
  gateId: string;
  gateName: string;
  baselineMeanPct: number;
  treatmentMeanPct: number;
  deltaPctParent: number;
  log2FoldChange: number | null;
  pValue: number | null;
  mfiFoldChanges: Record<string, number>;
}

export interface CohortComparisonResult {
  baselineIds: string[];
  treatmentIds: string[];
  populations: CohortShiftRow[];
  topShifts: CohortShiftRow[];
  findings: string[];
}

export interface StudySampleSummary {
  sampleId: string;
  name: string;
  role: SampleRole;
  modality: string;
  eventCount: number;
  qcPassed: boolean;
  qcGoodFraction: number;
}

export interface StudyAnalysisResult {
  modality: string;
  primarySampleId: string;
  samples: StudySampleSummary[];
  compensationApplied: boolean;
  gateCount: number;
  qc?: Omit<QcResult, 'mask'>;
  populationStats: PopulationStats[];
  fmoChecks: FmoValidationResult[];
  comparison?: CohortComparisonResult;
  diagnostics: PanelDiagnosticsResult;
  keyFindings: string[];
  recommendedNextSteps: string[];
}

/** Infer sample biological vs control role from $SRC keyword and sample filename. */
export function classifySampleRole(dataset: FcsDataset): SampleRole {
  const src = dataset.keywords.$SRC ?? '';
  const name = `${dataset.sampleName} ${src}`;
  if (/unstained/i.test(name)) return 'unstained';
  if (/single[\s_-]*stain|comp_|spectral_ref_/i.test(name) || /^Single Stain Control/i.test(src)) {
    return 'single_stain';
  }
  if (/\bFMO\b|^FMO[_-]/i.test(name)) return 'fmo';
  return 'sample';
}

function regularizeIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // Numerical approximation via continued fraction (Lentz's method) for Welch's t p-value.
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

function logGamma(z: number): number {
  const coeffs = [
    76.18009172947146,
    -86.50532032941677,
    24.01409824083091,
    -1.231739572450155,
    0.1208650973866179e-3,
    -0.5395239384953e-5,
  ];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < coeffs.length; j++) {
    y += 1;
    ser += coeffs[j] / y;
  }
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIter = 100;
  const eps = 3e-7;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function welchTTestPValue(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 2 || b.length < 2) return null;
  const meanA = a.reduce((s, v) => s + v, 0) / a.length;
  const meanB = b.reduce((s, v) => s + v, 0) / b.length;
  const varA = a.reduce((s, v) => s + (v - meanA) ** 2, 0) / (a.length - 1);
  const varB = b.reduce((s, v) => s + (v - meanB) ** 2, 0) / (b.length - 1);
  const se2 = varA / a.length + varB / b.length;
  if (se2 <= 1e-12) return null;
  const t = Math.abs(meanA - meanB) / Math.sqrt(se2);
  const df =
    (se2 * se2) /
    ((varA / a.length) ** 2 / (a.length - 1) + (varB / b.length) ** 2 / (b.length - 1));
  if (!Number.isFinite(df) || df <= 0) return null;
  const x = df / (df + t * t);
  return Math.max(0, Math.min(1, regularizeIncompleteBeta(df / 2, 0.5, x)));
}

/** Audit detector saturation, spillover condition numbers, transforms, and panel controls. */
export function diagnosePanel(
  dataset: FcsDataset,
  options: {
    controls?: Record<string, FcsDataset>;
    unstained?: FcsDataset;
    fmoChannels?: string[];
    comp?: CompensationMatrix;
    model?: SpectralUnmixingModel;
    transforms?: Record<string, TransformSpec>;
    marginWarnFraction?: number;
    ssmWarnThreshold?: number;
  } = {},
): PanelDiagnosticsResult {
  const issues: PanelDiagnosticIssue[] = [];
  const marginReport: ChannelMarginStat[] = [];
  const marginThresholdPct = (options.marginWarnFraction ?? 0.03) * 100;
  const ssmThreshold = options.ssmWarnThreshold ?? 3.5;

  const n = Math.max(1, dataset.eventCount);
  for (const ch of dataset.channels) {
    if (/^time$/i.test(ch.name)) continue;
    const col = dataset.columns[ch.index - 1];
    const upper = ch.range > 0 ? ch.range * 0.995 : 262144 * 0.995;
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < col.length; i++) {
      const v = col[i];
      if (!Number.isFinite(v)) continue;
      if (v <= 0 && ch.isScatterOrTime) lo++;
      else if (v >= upper) hi++;
    }
    const edgeLowPct = Number(((lo / n) * 100).toFixed(2));
    const edgeHighPct = Number(((hi / n) * 100).toFixed(2));
    marginReport.push({ channel: ch.name, stain: ch.stain, range: ch.range, edgeLowPct, edgeHighPct });

    if (edgeHighPct > marginThresholdPct) {
      issues.push({
        severity: edgeHighPct > 10 ? 'error' : 'warn',
        category: 'margins',
        channel: ch.name,
        message: `${edgeHighPct}% of events clipped at top scale limit ($PnR=${ch.range})`,
        recommendation: 'Verify detector PMT/APD gain or expand upper axis limit on margin review.',
      });
    }
  }

  if (dataset.spillover && !options.comp && dataset.modality === 'conventional') {
    issues.push({
      severity: 'warn',
      category: 'spillover',
      message: 'Embedded $SPILLOVER matrix detected but compensation has not been applied',
      recommendation: 'Run `flowcyto compensate --use-embedded` or enable Compensate in Studio.',
    });
  }

  if (options.comp && options.comp.conditionNumber > 15) {
    issues.push({
      severity: options.comp.conditionNumber > 40 ? 'error' : 'warn',
      category: 'spillover',
      message: `High spillover matrix condition number (${options.comp.conditionNumber.toFixed(1)})`,
      recommendation: 'Inspect single-stain compensation controls for dim/contaminated peaks or co-emission.',
    });
  }

  if (options.model && options.model.conditionNumber > 20) {
    issues.push({
      severity: options.model.conditionNumber > 50 ? 'error' : 'warn',
      category: 'spillover',
      message: `High spectral unmixing condition number (${options.model.conditionNumber.toFixed(1)})`,
      recommendation: 'Review fluorophore co-emission pairs or switch solver to WLS/NNLS.',
    });
  }

  const ssmHotspots: SsmHotspot[] = [];
  if (options.comp) {
    const ssm =
      options.comp.ssm ??
      computeSpilloverSpreadingMatrix(
        options.controls && Object.keys(options.controls).length > 0 ? options.controls : dataset,
        options.comp,
      );
    for (let i = 0; i < options.comp.channels.length; i++) {
      for (let j = 0; j < options.comp.channels.length; j++) {
        if (i === j) continue;
        const val = ssm[i]?.[j] ?? 0;
        if (val >= ssmThreshold) {
          ssmHotspots.push({
            primary: options.comp.channels[i],
            secondary: options.comp.channels[j],
            spreading: Number(val.toFixed(2)),
          });
        }
      }
    }
    ssmHotspots.sort((a, b) => b.spreading - a.spreading);
    if (ssmHotspots.length > 0) {
      const top = ssmHotspots[0];
      issues.push({
        severity: top.spreading > 6 ? 'warn' : 'info',
        category: 'spreading',
        channel: top.secondary,
        message: `Spillover spreading hotspot: ${top.primary} → ${top.secondary} (SSM ${top.spreading})`,
        recommendation: 'Pair co-expressed markers onto low-spreading detectors or validate with an FMO control.',
      });
    }
  }

  for (const ch of dataset.channels) {
    if (ch.isScatterOrTime) continue;
    const tx = options.transforms?.[ch.name] ?? defaultTransformForChannel(ch, dataset.modality);
    if (dataset.modality === 'cytof' && tx.type !== 'arcsinh') {
      issues.push({
        severity: 'warn',
        category: 'transform',
        channel: ch.name,
        message: `CyTOF channel ${ch.name} is using ${tx.type} instead of Arcsinh(cofactor=5)`,
        recommendation: 'Switch mass cytometry axes to Arcsinh (cofactor 5).',
      });
    } else if (dataset.modality !== 'cytof' && tx.type === 'log10') {
      issues.push({
        severity: 'info',
        category: 'transform',
        channel: ch.name,
        message: `Channel ${ch.name} is using pure Log10 which clips negative compensated values`,
        recommendation: 'Prefer Logicle (biexponential) for compensated/unmixed fluorescence channels.',
      });
    }
  }

  const dimMarkers = ['CD25', 'CCR7', 'PD-1', 'PD1', 'FOXP3', 'CD69', 'CTLA4', 'LAG3', 'TIM3'];
  const fmoSet = new Set((options.fmoChannels ?? []).map((c) => c.toLowerCase()));
  for (const ch of dataset.channels) {
    if (ch.isScatterOrTime) continue;
    const markerUpper = (ch.stain || ch.name).toUpperCase();
    if (
      dimMarkers.some((m) => markerUpper.includes(m)) &&
      !fmoSet.has(ch.name.toLowerCase()) &&
      !fmoSet.has(ch.stain.toLowerCase())
    ) {
      issues.push({
        severity: 'info',
        category: 'controls',
        channel: ch.name,
        message: `No FMO control provided for continuum/activation marker ${ch.stain || ch.name}`,
        recommendation: 'Include an FMO control tube to validate positive threshold leakage <= 1%.',
      });
    }
  }

  const penalty = issues.reduce(
    (sum, iss) => sum + (iss.severity === 'error' ? 22 : iss.severity === 'warn' ? 9 : 2),
    0,
  );
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const status: PanelDiagnosticsResult['status'] = issues.some((i) => i.severity === 'error')
    ? 'fail'
    : issues.some((i) => i.severity === 'warn')
      ? 'warn'
      : 'pass';

  return {
    sampleName: dataset.sampleName,
    modality: dataset.modality,
    status,
    score,
    issues,
    marginReport,
    ssmHotspots: ssmHotspots.slice(0, 12),
  };
}

/** Compare population frequencies and channel MFIs between baseline and treatment cohorts. */
export function compareSamples(options: {
  baseline: Array<{ id: string; dataset: FcsDataset }>;
  treatment: Array<{ id: string; dataset: FcsDataset }>;
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  channels?: string[];
  minAbsDeltaPct?: number;
}): CohortComparisonResult {
  if (options.baseline.length === 0 || options.treatment.length === 0) {
    throw new Error('Cohort comparison requires at least one baseline and one treatment sample');
  }

  const evalCohort = (items: Array<{ id: string; dataset: FcsDataset }>) =>
    items.map((item) => {
      const ev = evaluateGateDag(item.dataset, options.gates, { transforms: options.transforms });
      const stats = computePopulationStats(item.dataset, options.gates, {
        transforms: options.transforms,
        evaluation: ev,
        channels: options.channels,
      });
      return new Map(stats.map((s) => [s.gateId, s]));
    });

  const baseMaps = evalCohort(options.baseline);
  const treatMaps = evalCohort(options.treatment);
  const populations: CohortShiftRow[] = [];

  for (const gate of options.gates) {
    const basePcts: number[] = [];
    const treatPcts: number[] = [];
    for (const m of baseMaps) {
      const st = m.get(gate.id);
      if (st) basePcts.push(st.pctParent);
    }
    for (const m of treatMaps) {
      const st = m.get(gate.id);
      if (st) treatPcts.push(st.pctParent);
    }
    if (basePcts.length === 0 || treatPcts.length === 0) continue;

    const baselineMeanPct = basePcts.reduce((s, v) => s + v, 0) / basePcts.length;
    const treatmentMeanPct = treatPcts.reduce((s, v) => s + v, 0) / treatPcts.length;
    const deltaPctParent = treatmentMeanPct - baselineMeanPct;
    const log2FoldChange =
      baselineMeanPct > 0.01 && treatmentMeanPct > 0.01
        ? Math.log2(treatmentMeanPct / baselineMeanPct)
        : null;
    const pValue = welchTTestPValue(basePcts, treatPcts);

    const mfiFoldChanges: Record<string, number> = Object.create(null);
    const refChannels = Object.keys(baseMaps[0].get(gate.id)?.channels ?? {});
    for (const chName of refChannels) {
      const baseMeans = baseMaps
        .map((m) => m.get(gate.id)?.channels[chName]?.mean)
        .filter((v): v is number => Number.isFinite(v));
      const treatMeans = treatMaps
        .map((m) => m.get(gate.id)?.channels[chName]?.mean)
        .filter((v): v is number => Number.isFinite(v));
      if (baseMeans.length > 0 && treatMeans.length > 0) {
        const bMean = baseMeans.reduce((s, v) => s + v, 0) / baseMeans.length;
        const tMean = treatMeans.reduce((s, v) => s + v, 0) / treatMeans.length;
        if (Math.abs(bMean) > 1e-6) {
          mfiFoldChanges[chName] = Number((tMean / bMean).toFixed(3));
        }
      }
    }

    populations.push({
      gateId: gate.id,
      gateName: gate.name,
      baselineMeanPct: Number(baselineMeanPct.toFixed(2)),
      treatmentMeanPct: Number(treatmentMeanPct.toFixed(2)),
      deltaPctParent: Number(deltaPctParent.toFixed(2)),
      log2FoldChange: log2FoldChange === null ? null : Number(log2FoldChange.toFixed(3)),
      pValue,
      mfiFoldChanges,
    });
  }

  const minDelta = options.minAbsDeltaPct ?? 0;
  const topShifts = [...populations]
    .filter((p) => Math.abs(p.deltaPctParent) >= minDelta)
    .sort((a, b) => Math.abs(b.deltaPctParent) - Math.abs(a.deltaPctParent));

  const findings = topShifts.slice(0, 5).map((sh) => {
    const dir = sh.deltaPctParent >= 0 ? 'increased' : 'decreased';
    const sign = sh.deltaPctParent >= 0 ? '+' : '';
    const fc = sh.log2FoldChange !== null ? ` (log2FC ${sh.log2FoldChange >= 0 ? '+' : ''}${sh.log2FoldChange})` : '';
    return `${sh.gateName} ${dir} from ${sh.baselineMeanPct}% to ${sh.treatmentMeanPct}% of parent (${sign}${sh.deltaPctParent}%${fc}).`;
  });

  return {
    baselineIds: options.baseline.map((b) => b.id),
    treatmentIds: options.treatment.map((t) => t.id),
    populations,
    topShifts,
    findings,
  };
}

/** Run an end-to-end deterministic study pipeline across loaded samples and controls. */
export function analyzeStudy(options: {
  datasets: Map<string, FcsDataset>;
  workspace: FlowCytoWorkspace;
  sampleIds?: string[];
  templateId?: string;
  minGoodFraction?: number;
  applyToWorkspace?: boolean;
  runComparison?: boolean;
  channels?: string[];
}): StudyAnalysisResult {
  const keys =
    options.sampleIds && options.sampleIds.length > 0
      ? options.sampleIds
      : Array.from(options.datasets.keys());
  if (keys.length === 0) {
    throw new Error('analyze_study requires at least one loaded dataset');
  }

  const entries = keys.map((id) => {
    const ds = options.datasets.get(id);
    if (!ds) throw new Error(`Unknown dataset "${id}" in analyze_study`);
    return { id, dataset: ds, role: classifySampleRole(ds) };
  });

  const bioSamples = entries.filter((e) => e.role === 'sample');
  const activeSamples = bioSamples.length > 0 ? bioSamples : entries;
  const fmoEntries = entries.filter((e) => e.role === 'fmo');
  const unstainedEntry = entries.find((e) => e.role === 'unstained');
  const primaryBio = activeSamples[0];
  const fmoChannels: string[] = [];
  const fmoDatasets: Record<string, FcsDataset> = {};
  const resolveFmoChannel = (fmoDs: FcsDataset): string | undefined => {
    const stem = fmoDs.sampleName.replace(/\.fcs$/i, '');
    const afterFmo = stem.replace(/^.*FMO[_-]?/i, '');
    const parts = afterFmo.split(/[_/]+/).filter(Boolean);
    for (const part of parts) {
      const idx = resolveChannelIndex(primaryBio.dataset, part);
      if (idx >= 0) return primaryBio.dataset.channels[idx].name;
    }
    return undefined;
  };
  for (const f of fmoEntries) {
    const chName = resolveFmoChannel(f.dataset);
    if (chName) {
      fmoChannels.push(chName);
      fmoDatasets[chName] = f.dataset;
    }
  }

  const minGood = options.minGoodFraction ?? 0.85;
  const qcMap = new Map<string, QcResult>();
  for (const s of activeSamples) {
    qcMap.set(s.id, runTimeSeriesQc(s.dataset, { minGoodFraction: minGood }));
  }

  const primary = activeSamples[0];
  let primaryDs = primary.dataset;
  let compensationApplied = options.workspace.compensationMatrices.length > 0;
  let activeComp = options.workspace.compensationMatrices.at(-1);

  if (!activeComp && primaryDs.spillover && primaryDs.modality === 'conventional') {
    const matrix = buildCompensationMatrix(primaryDs.spillover);
    primaryDs = applyCompensation(primaryDs, matrix);
    activeComp = matrix;
    compensationApplied = true;
    if (options.applyToWorkspace !== false) {
      options.workspace.compensationMatrices.push(matrix);
    }
  } else if (activeComp && primaryDs.modality === 'conventional') {
    primaryDs = applyCompensation(primaryDs, activeComp);
    compensationApplied = true;
  }

  let gates = options.workspace.gates;
  if (gates.length === 0) {
    if (options.templateId) {
      const pack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === options.templateId);
      if (!pack) {
        throw new Error(`Unknown template "${options.templateId}"`);
      }
      gates = applyGateTemplate(primaryDs, pack, {
        transforms: options.workspace.transforms,
      }).gates;
    } else {
      gates = proposeGatingStrategy(primaryDs, {
        transforms: options.workspace.transforms,
        unstainedDataset: unstainedEntry?.dataset,
        fmoDatasets,
      }).map((p) => p.gate);
    }
    if (options.applyToWorkspace !== false) {
      options.workspace.gates = gates;
    }
  }

  const primaryQc = qcMap.get(primary.id)!;
  const evalRes = evaluateGateDag(primaryDs, gates, {
    transforms: options.workspace.transforms,
    rootMask: primaryQc.mask,
  });
  const populationStats = computePopulationStats(primaryDs, gates, {
    evaluation: evalRes,
    channels: options.channels,
    transforms: options.workspace.transforms,
    rootMask: primaryQc.mask,
  });

  const fmoChecks: FmoValidationResult[] = [];
  for (const f of fmoEntries) {
    const chName = resolveFmoChannel(f.dataset);
    const targetGate = gates.find(
      (g) =>
        g.type !== 'boolean' &&
        chName &&
        (g.xChannel === chName || ('yChannel' in g && g.yChannel === chName)),
    );
    if (targetGate && chName) {
      const fmoComp = activeComp ? applyCompensation(f.dataset, activeComp) : f.dataset;
      fmoChecks.push(
        checkFmoBoundary({
          fmoDataset: fmoComp,
          gate: targetGate,
          allGates: gates,
          channel: chName,
          transforms: options.workspace.transforms,
        }),
      );
    }
  }

  let comparison: CohortComparisonResult | undefined;
  if (options.runComparison !== false && activeSamples.length >= 2 && gates.length > 0) {
    const prepared = activeSamples.map((s) => ({
      id: s.id,
      dataset: activeComp && s.id === primary.id ? primaryDs : activeComp ? applyCompensation(s.dataset, activeComp) : s.dataset,
    }));
    const mid = Math.ceil(prepared.length / 2);
    comparison = compareSamples({
      baseline: prepared.slice(0, mid),
      treatment: prepared.slice(mid),
      gates,
      transforms: options.workspace.transforms,
      channels: options.channels,
    });
  }

  const diagnostics = diagnosePanel(primaryDs, {
    comp: activeComp,
    model: options.workspace.unmixingModels.at(-1),
    transforms: options.workspace.transforms,
    fmoChannels,
  });

  const keyFindings: string[] = [
    `Primary sample "${primaryDs.sampleName}" (${primaryDs.modality}) retains ${(primaryQc.goodEventFraction * 100).toFixed(1)}% good events (${primaryQc.passed ? 'QC PASS' : 'QC WARN'}).`,
  ];
  const leafPop = populationStats.filter((s) => s.gateId !== 'root').slice(-2);
  for (const st of leafPop) {
    keyFindings.push(`${st.gateName}: ${st.count.toLocaleString()} events (${st.pctParent.toFixed(1)}% of parent).`);
  }
  if (comparison?.findings[0]) {
    keyFindings.push(comparison.findings[0]);
  }
  if (fmoChecks.length > 0) {
    const passed = fmoChecks.filter((c) => c.passed).length;
    keyFindings.push(`FMO boundary validation: ${passed}/${fmoChecks.length} gates passed <= 1% leakage.`);
  }

  const recommendedNextSteps: string[] = [];
  for (const iss of diagnostics.issues.slice(0, 3)) {
    recommendedNextSteps.push(iss.recommendation);
  }
  if (recommendedNextSteps.length === 0) {
    recommendedNextSteps.push('Export results via Prism (.pzfx), Notion Markdown/API, or vector SVG/PDF figure layout.');
  }

  const { mask: _mask, ...qcSummary } = primaryQc;

  return {
    modality: primaryDs.modality,
    primarySampleId: primary.id,
    samples: entries.map((e) => {
      const q = qcMap.get(e.id);
      return {
        sampleId: e.id,
        name: e.dataset.sampleName,
        role: e.role,
        modality: e.dataset.modality,
        eventCount: e.dataset.eventCount,
        qcPassed: q ? q.passed : true,
        qcGoodFraction: q ? q.goodEventFraction : 1,
      };
    }),
    compensationApplied,
    gateCount: gates.length,
    qc: qcSummary,
    populationStats,
    fmoChecks,
    comparison,
    diagnostics,
    keyFindings,
    recommendedNextSteps,
  };
}
