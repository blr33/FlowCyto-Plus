import { describe, expect, it } from 'vitest';
import {
  analyzeStudy,
  applyCompensation,
  buildCompensationMatrix,
  buildNotionBlockTree,
  buildNotionDatabaseProperties,
  buildNotionEmbedUrl,
  buildNotionPagePayload,
  chunkNotionBlocks,
  compareSamples,
  createEmptyWorkspace,
  diagnosePanel,
  evaluateGateDag,
  executeCytoTool,
  exportNotionMarkdown,
  parseFcs,
  proposeGatingStrategy,
  publishReportToNotion,
  runTimeSeriesQc,
  uploadPngToNotion,
  validateNotionId,
  type CytoToolContext,
  type NotionReportInput,
} from '../src/index.js';
import { generateCytofFixture, generatePbmcStarterBundle } from '@flowcyto/cyto-data';

describe('Notion integration & Agentic scientific tools', () => {
  it('validates Notion IDs, builds embed URLs, chunks long text/tables, and exports Markdown', () => {
    const cleanId = '1234567890abcdef1234567890abcdef';
    expect(validateNotionId(cleanId)).toBe('12345678-90ab-cdef-1234-567890abcdef');
    expect(validateNotionId('12345678-90AB-CDEF-1234-567890ABCDEF')).toBe(
      '12345678-90ab-cdef-1234-567890abcdef',
    );
    expect(() => validateNotionId('../etc/passwd')).toThrow(/Invalid Notion ID/);
    expect(() => validateNotionId('not-a-hex-id')).toThrow(/Invalid Notion ID/);

    const embed = buildNotionEmbedUrl('https://studio.flowcyto.org/', {
      fixture: 'pbmc',
      sample: 0,
      gate: 'ai_t_cells',
      x: 'FITC-A',
      y: 'BV421-A',
      theme: 'light',
    });
    expect(embed).toContain('embed=notion');
    expect(embed).toContain('gate=ai_t_cells');

    const pbmc = generatePbmcStarterBundle(400);
    const ds = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const compDs = applyCompensation(ds, buildCompensationMatrix(ds.spillover!));
    const gates = proposeGatingStrategy(compDs).map((p) => p.gate);
    const qc = runTimeSeriesQc(compDs);
    const ev = evaluateGateDag(compDs, gates, { rootMask: qc.mask });
    const hugeNote = 'N'.repeat(4500);

    const report: NotionReportInput = {
      title: 'PBMC Test Report',
      sampleName: ds.sampleName,
      modality: ds.modality,
      eventCount: ds.eventCount,
      qc,
      gates,
      stats: gates.map((g, i) => ({
        gateId: g.id,
        gateName: g.name,
        parentId: g.parentId,
        count: ev.counts.get(g.id) ?? 100 - i,
        parentCount: ds.eventCount,
        totalCount: ds.eventCount,
        pctParent: 50,
        pctTotal: 25,
        channels: {},
      })),
      notes: hugeNote,
      embedUrl: embed,
      cliCommand: 'flowcyto analyze PBMC_Healthy_Donor1.fcs --json',
    };

    const md = exportNotionMarkdown(report);
    expect(md).toContain('# PBMC Test Report');
    expect(md).toContain('## Gating Hierarchy');
    expect(md).toContain('## Population Statistics');

    const blocks = buildNotionBlockTree(report);
    const notePara = blocks.find((b) => b.type === 'paragraph') as {
      paragraph: { rich_text: Array<{ text: { content: string } }> };
    };
    expect(notePara.paragraph.rich_text.length).toBeGreaterThan(2);
    for (const seg of notePara.paragraph.rich_text) {
      expect(seg.text.content.length).toBeLessThanOrEqual(1950);
    }

    const dbProps = buildNotionDatabaseProperties(report);
    expect(dbProps).toHaveProperty('Name');
    expect(dbProps).toHaveProperty('Events');
    expect(chunkNotionBlocks(Array.from({ length: 210 }, () => notePara), 95)).toHaveLength(3);

    const built = buildNotionPagePayload(report, { databaseId: cleanId });
    expect((built.payload.parent as { database_id: string }).database_id).toBe(
      '12345678-90ab-cdef-1234-567890abcdef',
    );
  });

  it('uploads PNGs, publishes multi-chunk pages via mock fetch, and blocks unsafe origins or token leaks', async () => {
    const secretToken = 'secret_notion_test_token_9999';
    await expect(
      uploadPngToNotion({
        token: secretToken,
        filename: 'plot.png',
        pngBytes: new Uint8Array([137, 80, 78, 71]),
        apiBaseUrl: 'https://evil.example.com',
      }),
    ).rejects.toThrow(/untrusted Notion API origin/);

    const requests: Array<{ url: string; method: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method });
      if (url.endsWith('/v1/file_uploads')) {
        return new Response(JSON.stringify({ id: 'file_up_123' }), { status: 200 });
      }
      if (url.includes('/v1/file_uploads/file_up_123/send')) {
        return new Response(JSON.stringify({ status: 'uploaded' }), { status: 200 });
      }
      if (url.endsWith('/v1/pages')) {
        return new Response(
          JSON.stringify({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', url: 'https://notion.so/test' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const pbmc = generatePbmcStarterBundle(300);
    const ds = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const result = await publishReportToNotion(
      {
        title: 'Mock Notion Sync',
        sampleName: ds.sampleName,
        modality: ds.modality,
        eventCount: ds.eventCount,
        gates: [],
        stats: Array.from({ length: 120 }, (_, i) => ({
          gateId: 'g' + i,
          gateName: 'Gate ' + i,
          parentId: null,
          count: 100,
          parentCount: 300,
          totalCount: 300,
          pctParent: 33.3,
          pctTotal: 33.3,
          channels: {},
        })),
      },
      {
        token: secretToken,
        parentPageId: '1234567890abcdef1234567890abcdef',
        plots: [{ filename: 'pbmc.png', pngBytes: new Uint8Array([137, 80, 78, 71]), caption: 'CD3 vs CD19' }],
        fetchImpl: mockFetch,
      },
    );

    expect(result.pageId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(result.uploadedImages).toBe(1);
    expect(requests.some((r) => r.url.endsWith('/v1/file_uploads'))).toBe(true);
    expect(requests.some((r) => r.url.endsWith('/v1/pages'))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secretToken);

    const failFetch = (async () =>
      new Response(`Unauthorized with ${secretToken}`, { status: 401 })) as unknown as typeof fetch;
    await expect(
      publishReportToNotion(
        {
          title: 'Fail',
          sampleName: 'x.fcs',
          modality: 'conventional',
          eventCount: 10,
          gates: [],
          stats: [],
        },
        {
          token: secretToken,
          parentPageId: '1234567890abcdef1234567890abcdef',
          fetchImpl: failFetch,
        },
      ),
    ).rejects.not.toThrow(secretToken);
  });

  it('runs diagnosePanel, compareSamples, analyzeStudy, and the 4 new Zod tools deterministically', () => {
    const pbmc = generatePbmcStarterBundle(500);
    const healthy = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const stim = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    const fmo = parseFcs(pbmc.files['FMO_CCR7_BV605.fcs']);
    const unstained = parseFcs(pbmc.files['Unstained_Control.fcs']);

    // Uncompensated spillover triggers warn in diagnosePanel
    const rawDiag = diagnosePanel(healthy);
    expect(rawDiag.issues.some((i) => i.category === 'spillover')).toBe(true);

    // CyTOF Log10 transform triggers warn
    const cytof = parseFcs(generateCytofFixture(400).files['CyTOF_Helios_PBMC.fcs']);
    const cytofDiag = diagnosePanel(cytof, {
      transforms: { Gd156Di: { type: 'log10', minDecade: 1, maxDecade: 5 } },
    });
    expect(cytofDiag.issues.some((i) => i.category === 'transform')).toBe(true);

    const ctx: CytoToolContext = {
      datasets: new Map([
        ['healthy_1', healthy],
        ['healthy_2', healthy],
        ['stim_1', stim],
        ['stim_2', stim],
        ['fmo_ccr7', fmo],
        ['unstained', unstained],
      ]),
      activeSampleId: 'healthy_1',
      workspace: createEmptyWorkspace('Agentic PBMC Study'),
    };

    const studyRes = analyzeStudy({ datasets: ctx.datasets, workspace: ctx.workspace });
    expect(studyRes.compensationApplied).toBe(true);
    expect(studyRes.gateCount).toBeGreaterThanOrEqual(6);
    expect(studyRes.fmoChecks.length).toBeGreaterThanOrEqual(1);
    expect(studyRes.comparison?.topShifts.length).toBeGreaterThan(0);
    expect(studyRes.keyFindings.length).toBeGreaterThan(0);

    const cmp = compareSamples({
      baseline: [
        { id: 'healthy_1', dataset: applyCompensation(healthy, ctx.workspace.compensationMatrices[0]) },
        { id: 'healthy_2', dataset: applyCompensation(healthy, ctx.workspace.compensationMatrices[0]) },
      ],
      treatment: [
        { id: 'stim_1', dataset: applyCompensation(stim, ctx.workspace.compensationMatrices[0]) },
        { id: 'stim_2', dataset: applyCompensation(stim, ctx.workspace.compensationMatrices[0]) },
      ],
      gates: ctx.workspace.gates,
    });
    expect(cmp.populations.length).toBeGreaterThan(0);

    const toolAnalyze = executeCytoTool('analyze_study', { applyToWorkspace: true }, ctx) as {
      gateCount: number;
    };
    expect(toolAnalyze.gateCount).toBeGreaterThan(0);

    const toolCompare = executeCytoTool(
      'compare_samples',
      { baselineIds: ['healthy_1'], treatmentIds: ['stim_1'] },
      ctx,
    ) as { topShifts: unknown[] };
    expect(toolCompare.topShifts.length).toBeGreaterThan(0);

    const toolDiag = executeCytoTool('diagnose_panel', { sampleId: 'healthy_1' }, ctx) as {
      score: number;
    };
    expect(toolDiag.score).toBeGreaterThan(0);

    const toolNotion = executeCytoTool(
      'notion_export',
      { title: 'Study Export', format: 'both' },
      ctx,
    ) as { markdown: string; blocks: unknown[] };
    expect(toolNotion.markdown).toContain('# Study Export');
    expect(toolNotion.blocks.length).toBeGreaterThan(3);
  });
});
