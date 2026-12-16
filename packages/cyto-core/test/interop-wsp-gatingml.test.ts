import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  computePopulationStats,
  createEmptyWorkspace,
  diffFcsHeaders,
  diffWorkspaces,
  evaluateGateDag,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  exportStatsTable,
  migrateWorkspace,
  parseCompensationMatrixText,
  parseFcs,
  parseGatingMl,
  parseWorkspaceJson,
  parseWsp,
  renderAsciiPlot,
  serializeWorkspaceJson,
  writeCompensationMatrixText,
  writeGatingMl,
  writeWsp,
  type GateNode,
  type TransformSpec,
} from '../src/index.js';

describe('Interop codecs (FlowJo .wsp, Gating-ML 2.0, Matrices, Workspace, SVG/PDF/Prism/Python/R)', () => {
  const sampleGates: GateNode[] = [
    {
      id: 'g_cells',
      name: 'Cells',
      parentId: null,
      type: 'polygon',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      vertices: [
        [0.18, 0.04],
        [0.95, 0.04],
        [0.95, 0.85],
        [0.18, 0.85],
      ],
      coordinateSpace: 'display',
    },
    {
      id: 'g_lymph_ell',
      name: 'Lymphocytes Ellipse',
      parentId: 'g_cells',
      type: 'ellipse',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      cx: 0.36,
      cy: 0.13,
      rx: 0.14,
      ry: 0.08,
      angleRad: 0.25,
      coordinateSpace: 'display',
    },
    {
      id: 'g_t',
      name: 'T Cells',
      parentId: 'g_lymph_ell',
      type: 'rectangle',
      xChannel: 'FITC-A',
      yChannel: 'BV421-A',
      xMin: 0.48,
      xMax: 0.98,
      yMin: 0.0,
      yMax: 0.45,
      coordinateSpace: 'display',
    },
    {
      id: 'g_cd4_range',
      name: 'CD4 High Range',
      parentId: 'g_t',
      type: 'range',
      xChannel: 'PE-A',
      min: 0.5,
      max: 1.0,
      coordinateSpace: 'display',
    },
    {
      id: 'g_naive_quad',
      name: 'Naive Q2',
      parentId: 'g_cd4_range',
      type: 'quadrant',
      xChannel: 'APC-A',
      yChannel: 'BV605-A',
      cx: 0.48,
      cy: 0.48,
      region: 'Q2',
      coordinateSpace: 'display',
    },
    {
      id: 'g_non_cd4',
      name: 'T NOT CD4',
      parentId: 'g_t',
      type: 'boolean',
      op: 'NOT',
      refs: ['g_cd4_range'],
      coordinateSpace: 'display',
    },
  ];

  const sampleTransforms: Record<string, TransformSpec> = {
    'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    'FSC-A': { type: 'linear', min: 0, max: 262144 },
  };

  it('achieves exact FlowJo .wsp XML roundtrip parity across all 6 gate types + spillover + transforms', () => {
    const bundle = generatePbmcStarterBundle(2000);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const ds = applyCompensation(raw, raw.spillover!);

    const beforeEval = evaluateGateDag(ds, sampleGates, { transforms: sampleTransforms });
    const wspXml = writeWsp({
      samples: [
        {
          sampleId: '1',
          name: ds.sampleName,
          gates: sampleGates,
          spillover: ds.spillover,
          transforms: sampleTransforms,
        },
      ],
    });

    const parsed = parseWsp(wspXml);
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.gates).toHaveLength(sampleGates.length);
    expect(parsed.samples[0].spillover?.channels).toEqual(ds.spillover?.channels);
    expect(parsed.transforms['FITC-A']?.type).toBe('logicle');

    const afterEval = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
    for (const g of sampleGates) {
      expect(afterEval.counts.get(g.id)).toBe(beforeEval.counts.get(g.id));
    }
  });

  it('achieves exact Gating-ML 2.0 XML roundtrip parity across all 6 gate types', () => {
    const bundle = generatePbmcStarterBundle(2000);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const ds = applyCompensation(raw, raw.spillover!);

    const beforeEval = evaluateGateDag(ds, sampleGates, { transforms: sampleTransforms });
    const gmlXml = writeGatingMl(sampleGates, sampleTransforms);
    const parsed = parseGatingMl(gmlXml);

    expect(parsed.gates).toHaveLength(sampleGates.length);
    const afterEval = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
    for (const g of sampleGates) {
      expect(afterEval.counts.get(g.id)).toBe(beforeEval.counts.get(g.id));
    }
  });

  it('parses/writes compensation matrices (.mtx, CSV, TSV, FlowJo XML, Cytobank CSV) and runs Migration Wizard', () => {
    const spill = {
      channels: ['FITC-A', 'PE-A', 'APC-A'],
      matrix: [
        [1, 0.14, 0],
        [0.02, 1, 0.01],
        [0, 0.03, 1],
      ],
    };

    for (const fmt of ['csv', 'tsv', 'mtx', 'flowjo-xml', 'cytobank-csv', 'omiq-csv'] as const) {
      const text = writeCompensationMatrixText(spill, fmt);
      const parsed = parseCompensationMatrixText(text, fmt);
      expect(parsed.channels).toEqual(spill.channels);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          expect(parsed.matrix[r][c]).toBeCloseTo(spill.matrix[r][c], 3);
        }
      }
    }

    const wspXml = writeWsp({
      samples: [{ name: 'Donor1.fcs', gates: sampleGates, spillover: spill }],
    });
    const migrated = migrateWorkspace({ fileName: 'legacy.wsp', content: wspXml });
    expect(migrated.sourceType).toBe('wsp');
    expect(migrated.importedGates).toBe(sampleGates.length);
    expect(migrated.importedMatrices).toBe(1);
    expect(migrated.workspace.schemaVersion).toBe('1.0.0');
  });

  it('validates .flowcyto.json schema and computes semantic FCS & workspace diffs', () => {
    const ws1 = createEmptyWorkspace('Run A');
    ws1.gates = [sampleGates[0]];
    const json = serializeWorkspaceJson(ws1);
    const restored = parseWorkspaceJson(json);
    expect(restored.name).toBe('Run A');

    const ws2 = parseWorkspaceJson(json);
    ws2.gates.push(sampleGates[1]);
    const wsDiff = diffWorkspaces(ws1, ws2);
    expect(wsDiff.equal).toBe(false);
    expect(wsDiff.addedGates).toEqual(['g_lymph_ell']);

    const bundle = generatePbmcStarterBundle(300);
    const a = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const b = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);
    expect(diffFcsHeaders(a, a).equal).toBe(true);
    const fcsDiff = diffFcsHeaders(a, b);
    expect(fcsDiff.equal).toBe(false);
    expect(fcsDiff.changedKeywords.some((k) => k.key === '$FIL')).toBe(true);
  });

  it('exports tidy CSV/TSV, Prism .pzfx, Python AnnData/FlowKit, R flowCore, vector SVG, valid PDF 1.4, and ASCII plots', () => {
    const bundle = generatePbmcStarterBundle(600);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const stats = computePopulationStats(ds, sampleGates.slice(0, 3));

    const csv = exportStatsTable(stats, 'csv', ds.sampleName);
    expect(csv).toContain('GateID,Population,ParentID,Count');
    const tsv = exportStatsTable(stats, 'tsv', ds.sampleName);
    expect(tsv).toContain('\t');

    const pzfx = exportPrismPzfx([{ groupName: 'Healthy', samples: [{ sampleName: ds.sampleName, stats }] }]);
    expect(pzfx).toContain('<GraphPadPrismFile');
    expect(pzfx).toContain('Cells');

    const py = exportPythonHandoff(ds, { maxEvents: 50 });
    expect(py.exportAnnDataScript).toContain('ad.AnnData');
    expect(py.loadFlowKitScript).toContain('flowkit');
    expect(py.eventsCsv.split('\n').length).toBe(52);

    const rScript = exportRFlowCoreScript(ds);
    expect(rScript).toContain('library(flowCore)');
    expect(rScript).toContain('library(flowWorkspace)');

    const svgLight = exportPlotSvg(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      theme: 'light',
      gates: sampleGates,
    });
    expect(svgLight).toContain('<svg');
    expect(svgLight).toContain('fill="#ffffff"');
    expect(svgLight).toContain('<polygon');

    const svgDarkContour = exportPlotSvg(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      plotType: 'contour',
      theme: 'dark',
    });
    expect(svgDarkContour).toContain('fill="#0f172a"');
    expect(svgDarkContour).toContain('<path');

    const pdfBytes = exportPlotPdf(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      theme: 'light',
      gates: sampleGates,
    });
    const pdfStr = new TextDecoder().decode(pdfBytes);
    expect(pdfStr.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfStr.trim().endsWith('%%EOF')).toBe(true);

    const ascii = renderAsciiPlot(ds, { xChannel: 'FSC-A', yChannel: 'SSC-A' });
    expect(ascii).toContain('FSC-A');
    expect(ascii).toContain('┌');
  });
});
