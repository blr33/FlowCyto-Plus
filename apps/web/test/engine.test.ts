import { describe, it, expect } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { jobs } from '../src/workers/engine';
import { viewFor } from '../src/store/workspaceStore';
import { linked, partition, replaceGate, quadrantLabels, mergeGates } from '../src/store/gates';
import { snapshot, viewKey } from '../src/store/model';
import { move } from '../src/components/plots/GateOverlay';
import { vectorFigure, pdfFigure } from '../src/workers/layout';

describe('studio worker kernels', () => {
  const study = jobs.fixture('pbmc');
  const { data, qc, gates } = study.samples[0];
  it('keeps cached gate counts identical to core and changes the QC denominator', () => {
    const result = jobs.evaluate(data, gates, qc.mask);
    const direct = c.evaluateGateDag(data, gates, { rootMask: qc.mask });
    expect(result.counts).toEqual(direct.counts);
    expect(result.counts.get('root')).toBe(11100);
    expect(qc.bins.filter((b) => b.flagged)).toHaveLength(6);
    const rows = jobs.stats(data, gates, 'APC-A', qc.mask).rows;
    expect(rows.find((r) => r.gateId === 'ai_cd4_cm')?.parentCount).toBe(result.counts.get('ai_cd4_t'));
    expect(jobs.propose(data, study.samples[2].data).check?.fmoTotalCount).toBeGreaterThan(0);
  });
  it('retains native geometry across raw and transformed gates, including flipped corners', () => {
    const g = gates.find((g) => g.type === 'rectangle')!;
    const resized = move(g, 0, [0.99, 0.98]);
    const mixed: c.GateNode[] = [
      ...gates.filter((a) => a.id !== g.id),
      resized,
      {
        id: 'raw',
        parentId: g.id,
        name: 'raw',
        type: 'range',
        coordinateSpace: 'raw',
        min: 0,
        max: 80000,
        xChannel: 'FSC-A',
      },
      {
        id: 'log',
        parentId: null,
        name: 'log',
        type: 'range',
        xChannel: 'FSC-A',
        xTransform: { type: 'log10' },
        min: 0.1,
        max: 0.7,
      },
    ];
    expect(jobs.evaluate(data, mixed).counts).toEqual(c.evaluateGateDag(data, mixed).counts);
    expect(() => jobs.evaluate(data, [...gates, g])).toThrow();
  });
  it('round-trips workspace JSON and rebuilds the inverse for migrated matrices', () => {
    const upload = (name: string, s: string) => ({ name, bytes: new TextEncoder().encode(s) });
    const json = c.serializeWorkspaceJson(snapshot(study, 0));
    const opened = jobs.migrate([upload('file.flowcyto.json', json)], study, 0);
    expect(opened.study.samples[0].gates).toHaveLength(gates.length);
    const files = generatePbmcStarterBundle().files;
    const imported = jobs.migrate(
      [
        { name: 'sample.fcs', bytes: Object.values(files)[0] },
        upload(
          'matrix.csv',
          c.writeCompensationMatrixText(
            study.comp
              ? { channels: study.comp.channels, matrix: study.comp.spillover }
              : study.samples[0].raw.spillover!,
          ),
        ),
      ],
      study,
      0,
    );
    expect(imported.study.comp!.inverse[0][1]).toBeCloseTo(study.comp!.inverse[0][1], 5);
    expect(imported.study.samples[0].data.columns[3][42]).toBeCloseTo(data.columns[3][42], 2);
  });
  it('unmixes both ways and uses the same subsample for clustering and projection', () => {
    const aurora = jobs.fixture('spectral');
    const next = jobs.correct(aurora, { solver: 'nnls', af: false });
    const weighted = jobs.correct(aurora, { solver: 'wls', af: true });
    expect(weighted.model?.method).toBe('wls');
    expect(weighted.samples[0].data.columns.at(-1)!.every(Number.isFinite)).toBe(true);
    expect(weighted.samples[0].data.columns.at(-1)).not.toEqual(aurora.samples[0].data.columns.at(-1));
    expect(aurora.model?.detectors).toHaveLength(16);
    expect(next.model?.endmembers).toHaveLength(4);
    expect(next.samples[0].data.columns.at(-1)!.every((v) => v >= 0)).toBe(true);
    const { embedding, clusters } = jobs.dim(data, ['FITC-A', 'APC-A'], 100, 'pca', 'flowsom', qc.mask);
    expect(embedding.sampleIndices).toEqual(clusters.sampleIndices);
    expect(embedding.sampleIndices.every((i) => qc.mask[i] === 1)).toBe(true);
  });
  it('opens a stored ACS, an LMD chain and the built-in assay fixtures', () => {
    const small = c.parseFcs(Object.values(generatePbmcStarterBundle(150).files).at(0)!);
    const lmd = jobs.migrate(
      [{ name: 'sample.lmd', bytes: c.writeLmd([small], { includeFcs20Header: true }) }],
      study,
      0,
    );
    expect(lmd.study.samples[0].data.version).toBe('FCS3.0');
    expect(lmd.study.samples).toHaveLength(2);
    const acs = jobs.migrate(
      [{ name: 'sample.acs', bytes: c.writeAcs({ 'sample.fcs': c.writeFcs(small) }) }],
      study,
      0,
    );
    expect(acs.study.samples[0].data.eventCount).toBe(150);
    expect(
      jobs.stats(jobs.fixture('cycle').samples[0].data, [], 'PI-A').proliferation?.generations,
    ).toHaveLength(6);
    expect(jobs.stats(jobs.fixture('beads').samples[0].data, [], 'PE-A').beads?.analytes).toHaveLength(6);
  });
  it('renders four distinct panels and valid PDF object offsets', () => {
    const panels = Array.from({ length: 4 }, (_, i) => ({
      ds: data,
      options: { xChannel: 'APC-A', title: 'Panel ' + i, width: 480, height: 380 },
    }));
    const svg = vectorFigure(panels);
    expect(svg.match(/<g id="panel-\d+"/g)).toHaveLength(4);
    expect(svg.match(/<svg\b/g)).toHaveLength(1);
    const pdf = new TextDecoder().decode(pdfFigure(panels));
    expect(pdf.match(/Panel [0-3]/g)).toHaveLength(4);
    expect(pdf.indexOf('xref')).toBe(Number(pdf.match(/startxref\n(\d+)/)?.[1]));
  });
  it('partitions each parent exactly once after any quadrant moves', () => {
    for (const sample of [study.samples[0], jobs.fixture('spectral').samples[0]]) {
      const original = sample.gates.find((g) => g.type === 'quadrant')!;
      for (const tree of [sample.gates, partition({ ...original, parentId: null, id: 'custom' })]) {
        for (const g of tree) {
          if (g.type !== 'quadrant') continue;
          const moved = replaceGate(tree, { ...g, cx: 0.34, cy: 0.58 });
          expect(
            mergeGates(tree, [{ ...g, cx: 0.34, cy: 0.58 }])
              .filter((a) => linked(g, a))
              .every((a) => a.type === 'quadrant' && a.cx === 0.34 && a.cy === 0.58),
          ).toBe(true);
          const siblings = moved.filter((a) => linked(g, a));
          expect(siblings).toHaveLength(4);
          const { counts, masks } = jobs.evaluate(sample.data, moved, sample.qc.mask);
          const parent = g.parentId ? masks.get(g.parentId)! : sample.qc.mask;
          expect(parent.every((v, i) => siblings.reduce((n, a) => n + masks.get(a.id)![i], 0) === v)).toBe(
            true,
          );
          expect(
            quadrantLabels(moved, g, (id) => counts.get(id ?? 'root')!).reduce(
              (n, x) => n + parseFloat(x.label),
              0,
            ),
          ).toBeCloseTo(100, 8);
        }
      }
    }
  });
  it('round-trips independent trees, sparse cluster membership, scales, layout and QC', () => {
    const name = 'Cluster_42';
    const { derived, channel, column } = jobs.promote(
      data,
      new Uint32Array([0, 1, 2]),
      new Int32Array([0, 1, 0]),
      name,
    );
    const parent: c.GateNode = {
      type: 'range',
      id: 'sampled',
      name: 'Subsample',
      parentId: null,
      xChannel: name,
      coordinateSpace: 'raw',
      min: -0.5,
      max: 1.5,
    };
    const child = { ...parent, id: 'promoted', name: 'Cluster 1', parentId: 'sampled', max: 0.5 };
    const samples = study.samples.slice();
    samples[0] = {
      ...samples[0],
      derived: [derived],
      data: { ...data, columns: [...data.columns, column], channels: [...data.channels, channel] },
      gates: [parent, child],
    };
    samples[1] = { ...samples[1], gates: [] };
    const view = viewFor(data);
    const layout = {
      view,
      panels: [{ title: 'Custom', sample: 0, histogram: false, gateId: 'promoted' }],
      marker: view.x,
      overlay: true,
      dark: false,
    };
    const ws = snapshot({ ...study, samples, layout }, 1, true, 'root', view);
    const json = c.serializeWorkspaceJson(c.parseWorkspaceJson(c.serializeWorkspaceJson(ws)));
    const result = jobs.migrate(
      [{ name: 'workspace.flowcyto.json', bytes: new TextEncoder().encode(json) }],
      jobs.fixture('cycle'),
      0,
    );
    expect(result.current).toBe(1);
    expect(result.study.restored?.exclude).toBe(true);
    expect(result.study.views?.[viewKey(1, 'root')]).toEqual(view);
    expect(result.study.layout).toEqual(layout);
    expect(result.study.samples[1].gates).toEqual([]);
    const reopened = result.study.samples[0];
    const counts = jobs.evaluate(reopened.data, reopened.gates).counts;
    expect(counts.get('promoted')).toBe(2);
    expect(counts.get('sampled')).toBe(3);
  });
  it('uses distinct non-Time axes with empty stains and the same QC counts in stats, batch and console', () => {
    const channels = ['Time', 'B', 'A'].map((name, i) => ({
      ...data.channels[i],
      name,
      stain: '',
      label: name,
    }));
    expect(viewFor({ ...data, channels })).toMatchObject({ x: 'B', y: 'A' });
    const stats = jobs.stats(data, gates, 'APC-A', qc.mask);
    const consoleRows = (
      jobs.repl(study, 0, 'stats {"channels":["APC-A"]}', true) as { stats: c.PopulationStats[] }
    ).stats;
    expect(consoleRows.map((r) => r.count)).toEqual(stats.rows.map((r) => r.count));
    const table = jobs.groupStats(study.samples, 'APC-A', true);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0][2]).toBe(stats.rows[0].channels['APC-A'].mean);
    expect(jobs.batchExport(table, 'prism')).toContain('MFI (APC-A)');
  });
  it('exports distinct, gated quadrant panels with identical titles', () => {
    const q1 = gates.find((g) => g.type === 'quadrant' && g.region === 'Q1')!;
    const q2 = gates.find((g) => g.type === 'quadrant' && g.region === 'Q2')!;
    const view = viewFor(data, q1);
    const layout = {
      marker: view.x,
      view,
      panels: [q1, q2].map((g) => ({ sample: 0, gateId: g.id, histogram: false, title: 'Same' })),
      dark: false,
      overlay: false,
    };
    const [a, b] = jobs.figure(study.samples, layout, false, 'preview').images!;
    expect(a).not.toEqual(b);
    expect(a).toContain('>Q1<');
    expect(b).toContain('>Q2<');
  });
  it('rejects non-event workspace files and incompatible panels in append mode without corrupting compensation', () => {
    const pbmcFiles = generatePbmcStarterBundle().files;
    const pbmcFcs = Object.values(pbmcFiles)[0];
    const wsp = c.writeWsp({
      samples: [
        {
          name: 'Donor1.fcs',
          gates,
          spillover: study.comp
            ? { channels: study.comp.channels, matrix: study.comp.spillover }
            : study.samples[0].raw.spillover,
          transforms: study.workspace.transforms,
        },
      ],
    });
    const localComp = jobs.migrate(
      [
        { name: 'Donor1.fcs', bytes: pbmcFcs },
        { name: 'study.wsp', bytes: new TextEncoder().encode(wsp) },
      ],
      study,
      0,
      undefined,
      'replace',
    ).study;
    expect(localComp.fixture).toBe('local');
    expect(localComp.comp).toBeDefined();

    // 1. WSP + FCS must be rejected in append mode
    expect(() =>
      jobs.migrate(
        [
          { name: 'Donor2.fcs', bytes: pbmcFcs },
          { name: 'study.wsp', bytes: new TextEncoder().encode(wsp) },
        ],
        localComp,
        0,
        undefined,
        'append',
      ),
    ).toThrow(/Add Samples only accepts \.fcs or \.lmd/i);

    // 2. Incompatible CyTOF panel must be rejected in append mode rather than clearing compensation
    const cytofStudy = jobs.fixture('cytof');
    const cytofBytes = c.writeFcs(cytofStudy.samples[0].raw);
    expect(() =>
      jobs.migrate([{ name: 'cytof.fcs', bytes: cytofBytes }], localComp, 0, undefined, 'append'),
    ).toThrow(/Cannot append incompatible panel/i);
    // Original compensated study remains untouched
    expect(localComp.comp).toBeDefined();
    expect(localComp.samples).toHaveLength(1);
  });
});
