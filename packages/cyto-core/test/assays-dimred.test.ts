import {
  generateCellCycleAndProliferationFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  evaluate4PL,
  executeCytoTool,
  findUmapAbParams,
  interpolate4PL,
  parseFcs,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runUmap,
  type CytoToolContext,
} from '../src/index.js';

describe('Specialized assays, high-dimensional analysis, and 16-tool registry', () => {
  it('models cell-cycle DNA content (%G0/G1, %S, %G2/M) accurately against ground truth', () => {
    const bundle = generateCellCycleAndProliferationFixture(5000);
    const ds = parseFcs(bundle.files['CellCycle_PI_CFSE.fcs']);
    const cc = analyzeCellCycle(ds, { dnaChannel: 'PI-A' });

    // Ground truth: 58% G0/G1 (~60000), 22% S, 20% G2/M (~120000)
    expect(cc.pctG0G1).toBeGreaterThan(52);
    expect(cc.pctG0G1).toBeLessThan(64);
    expect(cc.pctS).toBeGreaterThan(16);
    expect(cc.pctS).toBeLessThan(28);
    expect(cc.pctG2M).toBeGreaterThan(15);
    expect(cc.pctG2M).toBeLessThan(25);
    expect(cc.g2g1Ratio).toBeGreaterThan(1.88);
    expect(cc.g2g1Ratio).toBeLessThan(2.12);
    expect(cc.cvG1).toBeGreaterThan(2);
    expect(cc.cvG1).toBeLessThan(10);
    expect(cc.fitCurve.length).toBeGreaterThan(50);
  });

  it('deconvolves CFSE halving generations (G0..G5) and computes Division & Proliferation Indices', () => {
    const bundle = generateCellCycleAndProliferationFixture(5000);
    const ds = parseFcs(bundle.files['CellCycle_PI_CFSE.fcs']);
    const prolif = analyzeProliferation(ds, { dyeChannel: 'CFSE-A', maxGenerations: 6 });

    expect(prolif.generations).toHaveLength(6);
    expect(prolif.generations[0].peakIntensity).toBeGreaterThan(45000);
    expect(prolif.generations[0].peakIntensity).toBeLessThan(80000);
    // Peak intensity halves each generation
    expect(prolif.generations[0].peakIntensity / prolif.generations[1].peakIntensity).toBeCloseTo(2.0, 1);
    expect(prolif.divisionIndex).toBeGreaterThan(0.5);
    expect(prolif.proliferationIndex).toBeGreaterThan(prolif.divisionIndex);
    expect(prolif.percentDivided).toBeGreaterThan(40);
    expect(prolif.percentDivided).toBeLessThan(95);
  });

  it('identifies all 6 multiplex cytokine beads and interpolates 4PL standard curves', () => {
    const bundle = generateMultiplexBeadFixture(3600);
    const ds = parseFcs(bundle.files['LEGENDplex_Cytokine_Beads.fcs']);
    const curve = { a: 100, b: 1.2, c: 50, d: 50000 };
    const yCheck = evaluate4PL(50, curve);
    expect(yCheck).toBeCloseTo(25050, 2);
    expect(interpolate4PL(yCheck, curve)).toBeCloseTo(50, 4);

    const beads = analyzeMultiplexBeads(ds, {
      analyteCount: 6,
      standardCurves: { 'IL-6': curve, 'IFN-g': curve },
    });
    expect(beads.analytes).toHaveLength(6);
    expect(beads.analytes.map((a) => a.name)).toEqual([
      'IL-2',
      'IL-4',
      'IL-6',
      'IL-10',
      'TNF-a',
      'IFN-g',
    ]);
    expect(beads.analytes.slice(0, 3).every((a) => a.sizeClass === 'A')).toBe(true);
    expect(beads.analytes.slice(3, 6).every((a) => a.sizeClass === 'B')).toBe(true);
    // Ground-truth PE levels: [950, 420, 18500, 2600, 12400, 34000]
    expect(beads.analytes[2].peMedian).toBeGreaterThan(15000);
    expect(beads.analytes[2].peMedian).toBeLessThan(22000);
    expect(beads.analytes[5].peMedian).toBeGreaterThan(28000);
    expect(beads.analytes[2].concentration).toBeGreaterThan(0);
    expect(beads.analytes[5].concentration).toBeGreaterThan(beads.analytes[2].concentration!);
  });

  it('runs deterministic PCA, UMAP, FlowSOM, and Leiden clustering with cluster heatmaps', () => {
    const bundle = generatePbmcStarterBundle(1500);
    const ds = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);
    const markerChannels = ['FITC-A', 'PE-A', 'PerCP-Cy5-5-A', 'BV421-A', 'PE-Cy7-A', 'BV510-A'];

    const pca = runPca(ds, { channels: markerChannels, components: 3, maxEvents: 600, seed: 7 });
    expect(pca.embedding).toHaveLength(3);
    expect(pca.explainedVarianceRatio![0]).toBeGreaterThanOrEqual(pca.explainedVarianceRatio![1]);
    expect(pca.explainedVarianceRatio![1]).toBeGreaterThanOrEqual(pca.explainedVarianceRatio![2]);

    // UMAP strict determinism and minDist curve parameter sensitivity
    const [aTight, bTight] = findUmapAbParams(1.0, 0.05);
    const [aWide, bWide] = findUmapAbParams(1.0, 0.5);
    expect(aTight).toBeGreaterThan(aWide);
    expect(bWide).toBeGreaterThan(bTight);

    const umap1 = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.1, seed: 99 });
    const umap2 = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.1, seed: 99 });
    const umapWide = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.6, seed: 99 });
    expect(umap1.embedding[0].length).toBe(250);
    expect(Array.from(umap1.embedding[0])).toEqual(Array.from(umap2.embedding[0]));
    expect(Array.from(umap1.embedding[1])).toEqual(Array.from(umap2.embedding[1]));
    expect(Array.from(umap1.embedding[0])).not.toEqual(Array.from(umapWide.embedding[0]));

    const som = runFlowSom(ds, {
      channels: markerChannels,
      gridSize: 5,
      metaClusters: 6,
      maxEvents: 400,
      seed: 11,
    });
    expect(som.clusterCount).toBe(6);
    expect(som.clusterIds.length).toBe(400);
    expect(som.heatmapMedians.length).toBe(6);
    expect(som.heatmapZScores[0].length).toBe(markerChannels.length);

    const leiden = runLeidenClustering(ds, {
      channels: markerChannels,
      maxEvents: 250,
      nNeighbors: 10,
      seed: 13,
    });
    expect(leiden.clusterCount).toBeGreaterThanOrEqual(2);
    expect(leiden.clusterSizes.reduce((a, b) => a + b, 0)).toBe(250);
  });

  it('registers and validates all 16 unified FlowCyto tools via Zod schemas', () => {
    expect(CYTO_TOOL_NAMES).toHaveLength(16);

    const pbmc = generatePbmcStarterBundle(600);
    const spec = generateSpectralAuroraBundle(400);
    const cc = generateCellCycleAndProliferationFixture(600);
    const bead = generateMultiplexBeadFixture(600);

    const ctx: CytoToolContext = {
      datasets: new Map([
        ['healthy', parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs'])],
        ['stim', parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs'])],
        ['spec_sample', parseFcs(spec.files['Spectral_Aurora_PBMC.fcs'])],
        ['spec_unstained', parseFcs(spec.files['Spectral_Unstained.fcs'])],
        ['spec_bv421', parseFcs(spec.files['Spectral_Ref_BV421.fcs'])],
        ['spec_fitc', parseFcs(spec.files['Spectral_Ref_FITC.fcs'])],
        ['cc', parseFcs(cc.files['CellCycle_PI_CFSE.fcs'])],
        ['bead', parseFcs(bead.files['LEGENDplex_Cytokine_Beads.fcs'])],
      ]),
      activeSampleId: 'healthy',
      workspace: createEmptyWorkspace('Tool Registry Test'),
    };

    expect((executeCytoTool('inspect', { sampleId: 'healthy' }, ctx) as any).eventCount).toBe(600);
    expect((executeCytoTool('qc', { sampleId: 'healthy' }, ctx) as any).totalEvents).toBe(600);
    expect((executeCytoTool('compensate', { sampleId: 'healthy' }, ctx) as any).channels.length).toBe(8);
    expect(
      (
        executeCytoTool(
          'unmix',
          {
            sampleId: 'spec_sample',
            unstainedId: 'spec_unstained',
            singleStainMap: { BV421: 'spec_bv421', FITC: 'spec_fitc' },
            method: 'nnls',
          },
          ctx,
        ) as any
      ).method,
    ).toBe('nnls');
    expect(
      (executeCytoTool('propose_gates', { sampleId: 'healthy', applyToWorkspace: true }, ctx) as any)
        .proposedCount,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('gate', { sampleId: 'healthy', action: 'evaluate' }, ctx) as any).gateCount,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('apply_template', { sampleId: 'healthy', templateId: 'pbmc-10color-standard' }, ctx) as any)
        .appliedGates,
    ).toBeGreaterThan(0);
    expect((executeCytoTool('stats', { sampleId: 'healthy', format: 'csv' }, ctx) as any).text).toContain(
      'Population',
    );
    expect(
      (executeCytoTool('dimred', { sampleId: 'healthy', method: 'pca', maxEvents: 100 }, ctx) as any)
        .method,
    ).toBe('pca');
    expect((executeCytoTool('cell_cycle', { sampleId: 'cc' }, ctx) as any).pctG0G1).toBeGreaterThan(40);
    expect(
      (executeCytoTool('proliferation', { sampleId: 'cc' }, ctx) as any).generations.length,
    ).toBeGreaterThanOrEqual(4);
    expect((executeCytoTool('bead_assay', { sampleId: 'bead' }, ctx) as any).analytes.length).toBe(6);
    expect(
      (executeCytoTool('plot', { sampleId: 'healthy', xChannel: 'FSC-A', yChannel: 'SSC-A', format: 'svg' }, ctx) as any)
        .content,
    ).toContain('<svg');
    const wspOut = executeCytoTool('convert', { sampleId: 'healthy', to: 'wsp' }, ctx) as any;
    expect(wspOut.content).toContain('<Workspace');
    expect(
      (executeCytoTool('migrate', { content: wspOut.content, fileName: 'out.wsp' }, ctx) as any)
        .importedGates,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('diff', { kind: 'fcs', leftId: 'healthy', rightId: 'stim' }, ctx) as any)
        .equal,
    ).toBe(false);

    // Invalid Zod input throws cleanly
    expect(() => executeCytoTool('qc', { minGoodFraction: 5 }, ctx)).toThrow();
  });
});
