import { figure } from './layout';
import { csv, python, groupStats, batchExport } from './exports';
import * as c from '@flowcyto/cyto-core';
import { attach, eventKey, withClusters, restoreStudio, studioState } from './restore';
import * as d from '@flowcyto/cyto-data';
import type {
  FcsDataset as Data,
  GateNode as Gate,
  TransformSpec,
  CompensationMatrix,
  SpectralUnmixingModel,
} from '@flowcyto/cyto-core';

import { fixtures, snapshot, type View, type Study, type Sample, type Fixture } from '../store/model';
export type { View, Study, Sample, Fixture } from '../store/model';
export const label = (s: string) =>
  s
    .replace(/\.fcs$/i, '')
    .replace(/^PBMC_/, '')
    .replaceAll('_', ' ')
    .replace('Donor1', 'Donor 1');
export function controls(raw: Data[]) {
  const singleStains: Record<string, Data> = {};
  const unstained = raw.find((x) => /unstained/i.test(x.sampleName));
  for (const ds of raw) {
    const name =
      ds.keywords.$SRC?.match(/^Single Stain Control (.+)/i)?.[1] ??
      ds.sampleName.match(/_Ref_(.+)\.fcs$/i)?.[1];
    if (name) singleStains[name] = ds;
  }
  return { singleStains, unstained };
}
function spectral(raw: Data[], method: 'ols' | 'wls' | 'nnls', af: boolean) {
  return c.extractSpectralSignatures({
    ...controls(raw),
    detectors: raw[0].channels.filter((x) => !x.isScatterOrTime).map((x) => x.name),
    method,
    includeAutofluorescence: af,
  });
}
function calculate(
  raw: Data[],
  fixture: Study['fixture'],
  comp?: CompensationMatrix,
  model?: SpectralUnmixingModel,
  workspace = c.createEmptyWorkspace(fixture === 'local' ? 'Local Workspace' : fixtures[fixture]),
) {
  const study: Study = { fixture, comp, model, samples: [], workspace };
  let starter: Gate[] = [];
  study.samples = raw.map((ds, i) => {
    const unmix = model ? c.unmixSpectral(ds, model) : undefined;
    const data = unmix?.dataset ?? (comp ? c.applyCompensation(ds, comp) : ds);
    const role: Sample['role'] = /unstained/i.test(ds.sampleName)
      ? 'unstained'
      : /^(Comp_|Spectral_Ref_)/i.test(ds.sampleName)
        ? 'single_stain'
        : /^FMO/i.test(ds.sampleName)
          ? 'fmo'
          : 'sample';
    if (!i && fixture !== 'local' && !workspace.gates.length) {
      starter = c.proposeGatingStrategy(data).map((p) => p.gate);
      if (fixture === 'pbmc') {
        const names: Record<string, string> = {
          ai_cells: 'Cells',
          ai_live: 'Live',
          ai_t_cells: 'T Cells',
          ai_cd4_t: 'CD4+',
          ai_cd8_t: 'CD8+',
          ai_b_cells: 'B Cells',
          ai_nk_cells: 'NK Cells',
          ai_cd4_naive: 'Naive · Q2',
          ai_cd4_cm: 'CD4 Memory · Q1',
          ai_cd4_em: 'Effector · Q4',
          ai_cd4_temra: 'TEMRA · Q3',
          ai_monocytes: 'Monocytes',
        };
        starter = starter.map((g) => ({ ...g, name: names[g.id] ?? g.name }));
      }
    }
    const gates = fixture === 'local' || workspace.gates.length ? workspace.gates : starter;
    if (gates.length && fixture === 'local') evaluate(data, gates);
    return {
      raw: ds,
      data,
      eventKey: fixture === 'local' ? eventKey(ds) : undefined,
      residual: unmix?.meanRmsResidual,
      role,
      name: label(ds.sampleName),
      qc: c.runTimeSeriesQc(data),
      gates,
    };
  });
  return study;
}
function fixture(name: Fixture, restore?: Pick<Study, 'comp' | 'model'>) {
  const generate = {
    pbmc: d.generatePbmcStarterBundle,
    spectral: d.generateSpectralAuroraBundle,
    cytof: d.generateCytofFixture,
    cycle: d.generateCellCycleAndProliferationFixture,
    beads: d.generateMultiplexBeadFixture,
  };
  const raw = Object.values(generate[name]().files).map((x) => c.parseFcs(x));
  if (restore) return calculate(raw, name, restore.comp, restore.model);
  return calculate(
    raw,
    name,
    raw[0].spillover ? c.buildCompensationMatrix(raw[0].spillover) : undefined,
    name === 'spectral' ? spectral(raw, 'ols', true) : undefined,
  );
}
function correct(
  study: Study,
  action:
    | 'auto'
    | 'raw'
    | CompensationMatrix
    | SpectralUnmixingModel
    | { af: boolean; solver: 'ols' | 'wls' | 'nnls' },
) {
  const raw = study.samples.map((s) => s.raw);
  let comp = study.comp,
    model = study.model;
  if (action === 'raw') comp = undefined;
  else if (action === 'auto') {
    if (model) model = spectral(raw, model.method, model.includeAutofluorescence);
    else comp = c.computeSpilloverFromControls({ ...controls(raw), channels: comp?.channels });
  } else if ('af' in action) model = spectral(raw, action.solver, action.af);
  else if ('signatures' in action)
    model = { ...action, conditionNumber: c.matrixConditionNumber(action.signatures) };
  else comp = c.buildCompensationMatrix({ channels: action.channels, matrix: action.spillover });
  if (comp)
    comp.ssm = c.computeSpilloverSpreadingMatrix(
      Object.keys(controls(raw).singleStains).length ? controls(raw).singleStains : raw[0],
      comp,
    );
  const next = calculate(raw, study.fixture, comp, model, {
    ...study.workspace,
    gates: [],
  });
  next.samples.forEach((s, i) => {
    const old = study.samples[i];
    const rebuilt = attach({ ...s, gates: old.gates }, old.derived);
    c.evaluateGateDag(rebuilt.data, rebuilt.gates);
    next.samples[i] = rebuilt;
  });
  return { ...next, workspace: study.workspace, layout: study.layout, views: study.views };
}
type Upload = { name: string; bytes: Uint8Array };
function migrate(
  files: Upload[],
  study: Study,
  current: number,
  sourceType?: c.MigrationSourceType,
  mode: 'replace' | 'append' = 'replace',
) {
  const raw: Data[] = [];
  const warnings: string[] = [];
  let workspace: c.FlowCytoWorkspace | undefined;
  function read({ name, bytes }: Upload) {
    if (/\.fcs$/i.test(name)) {
      const data = c.parseFcs(bytes);
      raw.push(data, ...(data.extraDatasets ?? []));
    } else if (/\.lmd$/i.test(name)) {
      const archive = c.parseLmd(bytes);
      raw.push(archive.primary, ...archive.datasets.filter((_, i) => i !== archive.primaryIndex));
    } else if (/\.acs$/i.test(name)) {
      for (const [path, content] of Object.entries(c.parseAcs(bytes).files))
        if (/\.(fcs|lmd|wsp|flowcyto\.json|flowcyto|xml)$/i.test(path) && !/toc\.xml/i.test(path))
          read({ name: path, bytes: content });
    } else {
      const content = new TextDecoder().decode(bytes);
      if (/\.(json|flowcyto)$/i.test(name)) workspace = c.parseWorkspaceJson(content);
      else {
        const report = c.migrateWorkspace({
          sourceType: sourceType === 'fcs-express' && !content.trim().startsWith('<') ? 'matrix' : sourceType,
          fileName: name,
          content,
        });
        warnings.push(...report.warnings);
        workspace = report.workspace;
      }
    }
  }
  files.forEach(read);
  if (raw.some((x) => !x.eventCount || !x.channels.length)) throw Error('Empty dataset');
  if (!raw.length && !workspace) throw Error('No supported data in this archive.');
  if (workspace) {
    // Migration reports may contain a placeholder identity inverse.
    workspace.compensationMatrices = workspace.compensationMatrices.map((m) =>
      c.buildCompensationMatrix({ channels: m.channels, matrix: m.spillover }, m.id, m.name),
    );
    const saved = studioState(workspace);
    if (saved) {
      const comp = workspace.compensationMatrices[0],
        model = workspace.unmixingModels[0];
      const base =
        !raw.length && saved.fixture !== 'local'
          ? fixture(saved.fixture, { comp, model })
          : calculate(raw.length ? raw : study.samples.map((s) => s.raw), 'local', comp, model);
      return { study: restoreStudio(base, workspace, saved), warnings, current: saved.index };
    }
    workspace.gates = workspace.gates.map((g) =>
      g.type === 'boolean'
        ? g
        : {
            ...g,
            xTransform: g.xTransform ?? workspace!.transforms[g.xChannel],
            yTransform: g.yTransform ?? ('yChannel' in g ? workspace!.transforms[g.yChannel] : undefined),
          },
    );
  }
  if (!raw.length) {
    const s = study.samples[current];
    const correction = workspace?.unmixingModels[0] ?? workspace?.compensationMatrices[0];
    const next = correction ? correct(study, correction) : { ...study, samples: [...study.samples] };
    if (workspace?.gates.length) {
      evaluate(next.samples[current].data, workspace.gates);
      next.samples[current] = { ...next.samples[current], gates: workspace.gates };
    }
    if (!workspace?.gates.length && !correction)
      throw Error('No compatible gates or matrices found. Include the original FCS files.');
    warnings.unshift('Applied metadata to ' + s.name);
    return { study: { ...next, workspace: workspace! }, warnings, current };
  }
  if (mode === 'append' && !workspace && study.samples.length > 0) {
    const activeGates = study.samples[current]?.gates ?? [];
    let comp = study.comp;
    let model = study.model;
    let loaded: Study;
    try {
      loaded = calculate(raw, 'local', comp, model, {
        ...study.workspace,
        gates: [],
      });
    } catch {
      comp = undefined;
      model = undefined;
      warnings.push('Added as raw events (panel channels differ from current correction).');
      loaded = calculate(raw, 'local', undefined, undefined, {
        ...study.workspace,
        gates: [],
      });
    }
    const appended = loaded.samples.map((s) => {
      if (!activeGates.length) return s;
      try {
        evaluate(s.data, activeGates);
        return { ...s, gates: activeGates };
      } catch {
        return { ...s, gates: [] };
      }
    });
    const nextStudy: Study = {
      ...study,
      fixture: 'local',
      samples: [...study.samples, ...appended],
    };
    if (!warnings.length) {
      warnings.push(
        'Added ' + appended.length + ' sample' + (appended.length === 1 ? '' : 's') + ' to workspace',
      );
    }
    return { study: nextStudy, warnings, current: study.samples.length };
  }
  const loaded = calculate(
    raw,
    'local',
    workspace?.compensationMatrices[0],
    workspace?.unmixingModels[0],
    workspace,
  );
  if (!loaded.comp && raw.some((x) => x.spillover))
    warnings.push('Raw events. Review embedded spillover in Compensation.');
  return { study: loaded, warnings, current: 0 };
}

// Evaluate display-space gates against cached transformed columns during pointer drags.
const cache = new WeakMap<Data, Map<string, Float32Array>>();
function column(ds: Data, name: string, t: TransformSpec) {
  const idx = c.resolveChannelIndex(ds, name);
  if (idx < 0) throw Error('Unknown channel: ' + name);
  let map = cache.get(ds);
  if (!map) {
    map = new Map();
    cache.set(ds, map);
  }
  const key = idx + JSON.stringify(t);
  if (!map.has(key)) {
    if (map.size >= 32) map.delete(map.keys().next().value!);
    map.set(key, c.transformColumn(ds.columns[idx], t));
  }
  return map.get(key)!;
}
function evaluate(data: Data, gates: Gate[], rootMask?: Uint8Array) {
  const ids = new Set(gates.map((g) => g.id));
  if (ids.size !== gates.length || ids.has('root') || gates.some((g) => g.parentId && !ids.has(g.parentId)))
    throw Error('Invalid gate IDs or parents');
  const columns: Float32Array[] = [],
    channels: c.ChannelMeta[] = [];
  const names = new Map<string, string>();
  function mapped(name: string, raw: boolean, spec?: TransformSpec) {
    const idx = c.resolveChannelIndex(data, name),
      ch = data.channels[idx];
    if (!ch) throw Error('Unknown channel: ' + name);
    const tx = spec ?? c.defaultTransformForChannel(ch, data.modality);
    const key = idx + ':' + (raw ? 'raw' : JSON.stringify(tx));
    if (!names.has(key)) {
      const alias = 'axis_' + channels.length;
      names.set(key, alias);
      channels.push({ ...ch, index: channels.length + 1, name: alias, stain: alias, label: alias });
      columns.push(raw ? data.columns[idx] : column(data, name, tx));
    }
    return names.get(key)!;
  }
  const projected = gates.map((g) => {
    if (g.type === 'boolean') return g;
    const raw = g.coordinateSpace === 'raw';
    const xChannel = mapped(g.xChannel, raw, g.xTransform);
    const yChannel = g.type === 'range' ? undefined : mapped(g.yChannel, raw, g.yTransform);
    return { ...g, xChannel, ...(yChannel ? { yChannel } : {}), coordinateSpace: 'raw' as const };
  });
  return c.evaluateGateDag({ ...data, channels, columns }, projected, { rootMask });
}
function plot(ds: Data, v: View, mask?: Uint8Array, selected?: Uint8Array, bins = 256) {
  const x = column(ds, v.x, v.tx),
    y = column(ds, v.y, v.ty);
  let events = 0,
    edgeX = 0,
    edgeY = 0;
  for (let i = 0; i < x.length; i++)
    if (!mask || mask[i]) {
      events++;
      if (!(x[i] > 0 && x[i] < 1)) edgeX++;
      if (!(y[i] > 0 && y[i] < 1)) edgeY++;
    }
  const info = {
    events,
    edgeX,
    edgeY,
    lines: undefined,
    counts: undefined,
    overlay: undefined,
    density: undefined,
    contours: undefined,
  };
  if (v.type === 'histogram' || v.type === 'ridge') {
    const hist = (m?: Uint8Array) => c.bin1D(x, m, { range: [0, 1], bins: 160, kdeSigma: 2 });
    return {
      ...info,
      lines: v.type === 'ridge' ? [hist(), hist(mask), hist(selected ?? mask)] : [hist(mask)],
    };
  }
  const bin = (m?: Uint8Array) => c.bin2D(x, y, m, { bins, xRange: [0, 1], yRange: [0, 1] });
  const { counts } = bin(mask);
  if (v.type === 'dot') return { ...info, counts, overlay: bin(selected ?? mask).counts };
  const density = c.smoothGrid2D(counts, bins, bins, v.type === 'density' ? 1.1 : 2.4);
  return {
    ...info,
    counts,
    density,
    contours:
      v.type === 'density'
        ? undefined
        : c.extractContourLevels(density, bins, bins, [0.12, 0.21, 0.32, 0.44, 0.55, 0.65, 0.76, 0.87, 0.96]),
  };
}
function stats(ds: Data, gates: Gate[], channel: string, rootMask?: Uint8Array) {
  const evaluation = evaluate(ds, gates, rootMask);
  const rows = c
    .computePopulationStats(ds, gates, { channels: [channel], evaluation, rootMask })
    .map((row) => {
      const mask = evaluation.masks.get(row.gateId),
        parent = row.parentId ? evaluation.masks.get(row.parentId) : rootMask;
      const stain =
        mask && row.count && row.parentCount > row.count
          ? c.computeStainIndex(
              ds.columns[c.resolveChannelIndex(ds, channel)],
              mask,
              mask.map((x, i) => +(!x && (!parent || parent[i]))),
            )
          : NaN;
      return {
        ...row,
        pctParent: row.parentCount ? row.pctParent : NaN,
        pctTotal: row.totalCount ? row.pctTotal : NaN,
        stain,
      };
    });
  return {
    rows,
    cycle: ds.modality === 'cell_cycle' ? c.analyzeCellCycle(ds, { mask: rootMask }) : undefined,
    proliferation:
      ds.modality === 'cell_cycle'
        ? c.analyzeProliferation(ds, { maxGenerations: 6, mask: rootMask })
        : undefined,
    beads: ds.modality === 'bead' ? c.analyzeMultiplexBeads(ds, { mask: rootMask }) : undefined,
  };
}
function propose(ds: Data, fmo?: Data, rootMask?: Uint8Array, unstained?: Data) {
  const proposals = c.proposeGatingStrategy(ds, {
    rootMask,
    unstainedDataset: unstained,
  });
  const allGates = proposals.map((p) => p.gate);
  const gate = allGates.find((g) => g.type === 'quadrant' && g.region === 'Q2' && g.yChannel === 'BV605-A');
  const check =
    gate && fmo ? c.checkFmoBoundary({ gate, allGates, fmoDataset: fmo, channel: 'BV605-A' }) : undefined;
  return { proposals, check };
}
function dim(
  ds: Data,
  channels: string[],
  maxEvents: number,
  method: 'pca' | 'umap',
  cluster: 'flowsom' | 'leiden',
  mask?: Uint8Array,
) {
  const opts = { channels, maxEvents, mask, seed: 42 };
  if (channels.length < 2 || !Number.isInteger(maxEvents) || maxEvents < 20 || maxEvents > 5000)
    throw Error('Choose at least two markers and 20 to 5,000 events.');
  if ((mask?.reduce((n, x) => n + x, 0) ?? ds.eventCount) < 20)
    throw Error('Select a population with at least 20 events.');
  const embedding = (method === 'pca' ? c.runPca : c.runUmap)(ds, opts);
  const clusters = (cluster === 'flowsom' ? c.runFlowSom : c.runLeidenClustering)(ds, opts);
  if (
    clusters.sampleIndices.length !== embedding.sampleIndices.length ||
    clusters.sampleIndices.some((idx, i) => idx !== embedding.sampleIndices[i])
  )
    throw Error('Subsamples differ.');
  return { embedding, clusters };
}
function repl(study: Study, index: number, cmd: string, exclude = false) {
  const [tool, ...args] = cmd.trim().split(/\s+/);
  if (tool === 'help')
    return Object.fromEntries(c.CYTO_TOOL_NAMES.map((k) => [k, c.CYTO_TOOLS[k].description]));
  const key = tool.replace('-', '_') as c.CytoToolName;
  if (!c.CYTO_TOOL_NAMES.includes(key)) throw Error('Unknown command. Enter help.');
  const argsObject = args.length ? JSON.parse(args.join(' ')) : {};
  if (key === 'stats') {
    const input = c.CYTO_TOOLS.stats.inputSchema.parse(argsObject);
    const sample = study.samples[Number(input.sampleId ?? index)];
    if (!sample) throw Error('Unknown sample');
    const { data, gates, qc } = sample;
    const rootMask = exclude ? qc.mask : undefined;
    const stats = c.computePopulationStats(data, gates, {
      channels: input.channels,
      rootMask,
      evaluation: evaluate(data, gates, rootMask),
    });
    const format = input.format ?? 'json',
      sampleName = data.sampleName;
    const text =
      format === 'prism'
        ? c.exportPrismPzfx([{ groupName: 'Samples', samples: [{ sampleName, stats }] }])
        : format === 'csv' || format === 'tsv'
          ? c.exportStatsTable(stats, format, sampleName)
          : undefined;
    return { format, sampleName, stats, text };
  }
  const raw = key === 'unmix' || key === 'compensate';
  const datasets = new Map(study.samples.map((s, i) => [String(i), raw ? s.raw : s.data]));
  const controlsMap = controls(study.samples.map((s) => s.raw));
  const id = (data?: Data) => String(study.samples.findIndex((s) => s.raw === data));
  const bioIds = study.samples
    .map((s, i) => ({ s, i: String(i) }))
    .filter((x) => x.s.role === 'sample')
    .map((x) => x.i);
  const defaults =
    key === 'dimred'
      ? { method: 'pca', maxEvents: 1000 }
      : key === 'compare_samples'
        ? {
            baselineIds: bioIds.slice(0, Math.max(1, Math.ceil(bioIds.length / 2))),
            treatmentIds: bioIds.slice(Math.max(1, Math.ceil(bioIds.length / 2))),
          }
        : key === 'unmix'
          ? {
              singleStainMap: Object.fromEntries(
                Object.entries(controlsMap.singleStains).map(([k, v]) => [k, id(v)]),
              ),
              unstainedId: id(controlsMap.unstained),
              detectors: study.model?.detectors,
              method: study.model?.method,
              includeAutofluorescence: study.model?.includeAutofluorescence,
            }
          : {};
  return c.executeCytoTool(
    key,
    { ...defaults, ...argsObject },
    { datasets, activeSampleId: String(index), workspace: structuredClone(snapshot(study, index)) },
  );
}
function analyze(study: Study, index: number, templateId?: string) {
  const datasets = new Map(study.samples.map((s, i) => [String(i), s.data]));
  const ws = structuredClone(snapshot(study, index));
  return c.analyzeStudy({ datasets, workspace: ws, templateId, applyToWorkspace: true });
}
function compare(study: Study, index: number, baselineIndices: number[], treatmentIndices: number[]) {
  const gates = study.samples[index]?.gates ?? [];
  return c.compareSamples({
    baseline: baselineIndices.map((i) => ({ id: String(i), dataset: study.samples[i].data })),
    treatment: treatmentIndices.map((i) => ({ id: String(i), dataset: study.samples[i].data })),
    gates,
    transforms: study.workspace.transforms,
  });
}
function diagnose(study: Study, index: number) {
  const sample = study.samples[index];
  const rawList = study.samples.map((s) => s.raw);
  const fmoChannels = study.samples
    .filter((s) => s.role === 'fmo')
    .map((s) => s.raw.sampleName.replace(/^FMO_([^_]+).*/i, '$1'));
  return c.diagnosePanel(sample.data, {
    controls: controls(rawList).singleStains,
    unstained: controls(rawList).unstained,
    fmoChannels,
    comp: study.comp,
    model: study.model,
    transforms: study.workspace.transforms,
  });
}
function notionReport(
  study: Study,
  index: number,
  options: {
    title?: string;
    embedUrl?: string;
    parentPageId?: string;
    databaseId?: string;
    includeDiagnostics?: boolean;
    includeComparison?: boolean;
    notes?: string;
  },
) {
  const datasets = new Map(study.samples.map((s, i) => [String(i), s.data]));
  const ws = structuredClone(snapshot(study, index));
  return c.executeCytoTool(
    'notion_export',
    {
      sampleId: String(index),
      title: options.title,
      embedUrl: options.embedUrl,
      parentPageId: options.parentPageId,
      databaseId: options.databaseId,
      includeDiagnostics: options.includeDiagnostics,
      includeComparison: options.includeComparison,
      notes: options.notes,
      format: 'both',
    },
    { datasets, activeSampleId: String(index), workspace: ws },
  ) as {
    format: string;
    title: string;
    markdown: string;
    blocks: c.NotionBlock[];
    pagePayload?: Record<string, unknown>;
    diagnostics?: c.PanelDiagnosticsResult;
  };
}
function batch(study: Study, index: number) {
  const gates = study.samples[index].gates;
  return study.samples.map((s) => {
    if (s.role !== 'sample') return s.gates;
    const next = c.applyGateTemplate(s.data, gates);
    if (next.skippedSteps.length) throw Error('Channels do not match ' + s.name);
    return next.gates;
  });
}
export const jobs = {
  figure,
  csv,
  python,
  groupStats,
  batchExport,
  preview: (ds: Data, comp: CompensationMatrix, v: View, mask?: Uint8Array) => {
    const after = c.applyCompensation(ds, comp);
    return [plot(ds, v, mask), plot(after, v, mask)];
  },
  fixture,
  promote: (ds: Data, indices: Uint32Array, ids: Int32Array, name: string) => {
    const derived = { indices: Array.from(indices), ids: Array.from(ids), name };
    const data = withClusters(ds, [derived]);
    return { derived, channel: data.channels.at(-1)!, column: data.columns.at(-1)! };
  },
  restore: (name: Fixture, comp?: CompensationMatrix, model?: SpectralUnmixingModel) =>
    fixture(name, { comp, model }),
  evaluate,
  plot,
  stats,
  dim,
  correct,
  migrate,
  propose,
  repl,
  analyze,
  compare,
  diagnose,
  notionReport,
  batch,
  template: (ds: Data, id: string) =>
    c.applyGateTemplate(ds, d.BUILTIN_GATING_TEMPLATES.find((t) => t.id === id)!).gates,
  ssm: (study: Study, comp: CompensationMatrix) => {
    const raw = study.samples.map((s) => s.raw),
      refs = controls(raw).singleStains;
    return c.computeSpilloverSpreadingMatrix(Object.keys(refs).length ? refs : raw[0], comp);
  },
  validate: (ds: Data, gates: Gate[]) => {
    evaluate(ds, gates);
    return gates;
  },
};
