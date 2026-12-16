import { describe, it, expect } from 'vitest';
import * as c from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { jobs } from '../src/workers/engine';
import { snapshot } from '../src/store/model';
import { move } from '../src/components/plots/GateOverlay';
import { vectorFigure, pdfFigure } from '../src/components/LayoutComposer';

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
        upload('matrix.csv', c.writeCompensationMatrixText(data.spillover!)),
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
    expect(vectorFigure(panels).match(/<svg x=/g)).toHaveLength(4);
    const pdf = new TextDecoder().decode(pdfFigure(panels));
    expect(pdf.match(/Panel [0-3]/g)).toHaveLength(4);
    expect(pdf.indexOf('xref')).toBe(Number(pdf.match(/startxref\n(\d+)/)?.[1]));
  });
});
