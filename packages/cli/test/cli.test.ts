import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { CanvasWsBridge } from '@flowcyto/mcp-server';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, '../dist/index.js');

function runFlowCyto(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 25_000,
  });
}

function runFlowCytoAsync(
  args: string[],
  cwd?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('@flowcyto/cli E2E', () => {
  const dirs: string[] = [];

  function makeTmp(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('inspects FCS & symlinked FCS files with clean --json and --ascii output', () => {
    const tmp = makeTmp('flowcyto-cli-inspect-');
    const pbmc = generatePbmcStarterBundle(600);
    const fcsPath = path.join(tmp, 'donor1.fcs');
    const linkPath = path.join(tmp, 'donor1_link.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.symlinkSync(fcsPath, linkPath);

    const res = runFlowCyto(['inspect', linkPath, '--json']);
    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.eventCount).toBe(600);
    expect(json.modality).toBe('conventional');
    expect(json.hasSpillover).toBe(true);

    const asciiRes = runFlowCyto(['inspect', fcsPath, '--ascii', '--x', 'FSC-A', '--y', 'SSC-A']);
    expect(asciiRes.status).toBe(0);
    expect(asciiRes.stdout).toContain('FSC-A');
    expect(asciiRes.stdout).toContain('┌');
  });

  it('returns deterministic exit code 3 on QC failure and 0 on QC pass', () => {
    const tmp = makeTmp('flowcyto-cli-qc-');
    const pbmc = generatePbmcStarterBundle(3000);
    const anomPath = path.join(tmp, 'healthy_anom.fcs');
    const cleanPath = path.join(tmp, 'stim_clean.fcs');
    fs.writeFileSync(anomPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(cleanPath, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    // Anomalous file fails strict 0.99 threshold -> exit code 3
    const failRes = runFlowCyto(['qc', anomPath, '--min-good', '0.99', '--json']);
    expect(failRes.status).toBe(3);
    const failJson = JSON.parse(failRes.stdout);
    expect(failJson.allPassed).toBe(false);
    expect(failJson.results[0].anomalousIntervals.length).toBeGreaterThan(0);

    // Clean file passes 0.85 threshold -> exit code 0
    const passRes = runFlowCyto(['qc', cleanPath, '--min-good', '0.85', '--json']);
    expect(passRes.status).toBe(0);
    const passJson = JSON.parse(passRes.stdout);
    expect(passJson.allPassed).toBe(true);
    expect(passJson.results[0].goodEventFraction).toBeGreaterThan(0.95);
  });

  it('runs compensate, spectral unmix, gate, apply-template, stats, dimred, plot, convert, migrate, and diff E2E', async () => {
    const tmp = makeTmp('flowcyto-cli-pipe-');
    const pbmc = generatePbmcStarterBundle(800);
    const healthyPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    const stimPath = path.join(tmp, 'PBMC_Stimulated_Donor1.fcs');
    const fmoPath = path.join(tmp, 'FMO_CCR7_BV605.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(healthyPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(stimPath, pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    fs.writeFileSync(fmoPath, pbmc.files['FMO_CCR7_BV605.fcs']);

    // Compensate using embedded $SPILLOVER
    const compOut = path.join(tmp, 'comp.fcs');
    const compRes = runFlowCyto(['compensate', healthyPath, '--out', compOut, '--json']);
    expect(compRes.status).toBe(0);
    expect(fs.existsSync(compOut)).toBe(true);

    // Spectral unmix (NNLS + Autofluorescence)
    const specDir = path.join(tmp, 'spectral');
    fs.mkdirSync(specDir);
    const specBundle = generateSpectralAuroraBundle(400);
    for (const [k, v] of Object.entries(specBundle.files)) {
      fs.writeFileSync(path.join(specDir, k), v);
    }
    const unmixOut = path.join(tmp, 'unmixed.fcs');
    const unmixRes = runFlowCyto([
      'unmix',
      path.join(specDir, 'Spectral_Aurora_PBMC.fcs'),
      '--controls',
      specDir,
      '--method',
      'nnls',
      '--autofluorescence',
      '--out',
      unmixOut,
      '--json',
    ]);
    expect(unmixRes.status).toBe(0);
    const unmixJson = JSON.parse(unmixRes.stdout);
    expect(unmixJson.method).toBe('nnls');
    expect(unmixJson.endmembers).toContain('Autofluorescence');
    expect(fs.existsSync(unmixOut)).toBe(true);

    // Gate propose + workspace persistence + --sync to live WS bridge
    const received: unknown[] = [];
    const bridgeWithHook = new CanvasWsBridge({
      port: 0,
      onMessage: (m) => received.push(m),
    });
    const hookPort = await bridgeWithHook.start();

    try {
      const gateRes = await runFlowCytoAsync([
        'gate',
        compOut,
        '--propose',
        '--workspace',
        wsPath,
        '--sync',
        '--ws-port',
        String(hookPort),
        '--json',
      ]);
      expect(gateRes.status).toBe(0);
      expect(JSON.parse(gateRes.stdout).proposedCount).toBeGreaterThan(0);
      expect(fs.existsSync(wsPath)).toBe(true);
      expect(received.length).toBeGreaterThanOrEqual(1);
    } finally {
      await bridgeWithHook.stop();
    }

    // FMO check via CLI
    const fmoRes = runFlowCyto([
      'gate',
      compOut,
      '--fmo',
      fmoPath,
      '--add',
      JSON.stringify({
        id: 'ccr7_test',
        name: 'CCR7+',
        parentId: null,
        type: 'range',
        xChannel: 'BV605-A',
        min: 0.75,
        max: 1.0,
        coordinateSpace: 'display',
      }),
      '--json',
    ]);
    expect(fmoRes.status).toBe(0);
    expect(JSON.parse(fmoRes.stdout).gateId).toBe('ccr7_test');

    // Batch apply-template
    const batchOut = path.join(tmp, 'batch_out');
    const tmplRes = runFlowCyto([
      'apply-template',
      healthyPath,
      stimPath,
      '--template',
      'pbmc-10color-standard',
      '--out',
      batchOut,
      '--json',
    ]);
    expect(tmplRes.status).toBe(0);
    expect(JSON.parse(tmplRes.stdout).sampleCount).toBe(2);
    expect(fs.existsSync(path.join(batchOut, 'PBMC_Healthy_Donor1.stats.csv'))).toBe(true);

    // Stats (prism & json)
    const prismRes = runFlowCyto(['stats', compOut, '--workspace', wsPath, '--format', 'prism']);
    expect(prismRes.status).toBe(0);
    expect(prismRes.stdout).toContain('<GraphPadPrismFile');

    // DimRed PCA
    const pcaRes = runFlowCyto(['dimred', compOut, '--method', 'pca', '--max-events', '200', '--json']);
    expect(pcaRes.status).toBe(0);
    expect(JSON.parse(pcaRes.stdout).explainedVarianceRatio.length).toBe(2);

    // Plot SVG, PNG, PDF
    const svgOut = path.join(tmp, 'plot.svg');
    const pngOut = path.join(tmp, 'plot.png');
    const pdfOut = path.join(tmp, 'plot.pdf');
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'svg', '--out', svgOut]).status).toBe(0);
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'png', '--out', pngOut]).status).toBe(0);
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'pdf', '--out', pdfOut]).status).toBe(0);
    expect(fs.readFileSync(svgOut, 'utf8')).toContain('<svg');
    expect(fs.readFileSync(pngOut).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(fs.readFileSync(pdfOut, 'utf8').startsWith('%PDF-1.4')).toBe(true);

    // Convert -> .wsp, .acs, anndata, r-script, then migrate .wsp -> .flowcyto.json
    const wspOut = path.join(tmp, 'export.wsp');
    const acsOut = path.join(tmp, 'export.acs');
    const pyDir = path.join(tmp, 'py_bundle');
    expect(runFlowCyto(['convert', compOut, '--workspace', wsPath, '--to', 'wsp', '--out', wspOut]).status).toBe(0);
    expect(runFlowCyto(['convert', compOut, '--workspace', wsPath, '--to', 'acs', '--out', acsOut]).status).toBe(0);
    expect(runFlowCyto(['convert', compOut, '--to', 'anndata', '--out', pyDir]).status).toBe(0);
    expect(fs.existsSync(path.join(pyDir, 'export_anndata.py'))).toBe(true);

    const migOut = path.join(tmp, 'migrated.flowcyto.json');
    const migRes = runFlowCyto(['migrate', wspOut, '--out', migOut, '--json']);
    expect(migRes.status).toBe(0);
    expect(JSON.parse(migRes.stdout).importedGates).toBeGreaterThan(0);

    // Semantic diff on FCS files
    const diffRes = runFlowCyto(['diff', healthyPath, stimPath, '--json']);
    expect(diffRes.status).toBe(0);
    expect(JSON.parse(diffRes.stdout).equal).toBe(false);
  });

  it('runs git-init, init-agent, and install-agent non-destructive merge + .bak backup across all 5 platforms', () => {
    const repoDir = makeTmp('flowcyto-cli-git-');
    fs.mkdirSync(path.join(repoDir, '.git'));
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n',
      'utf8',
    );

    const gitRes = runFlowCyto(['git-init', repoDir, '--json']);
    expect(gitRes.status).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, '.gitattributes'), 'utf8')).toContain('*.fcs diff=flowcyto-fcs');
    const gitCfg = fs.readFileSync(path.join(repoDir, '.git', 'config'), 'utf8');
    expect(gitCfg).toContain('repositoryformatversion = 0');
    expect(gitCfg).toContain('[diff "flowcyto-fcs"]');

    const initAgentRes = runFlowCyto(['init-agent', repoDir, '--json']);
    expect(initAgentRes.status).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, 'SKILL.md'), 'utf8')).toContain('flowcyto-cytometry');
    expect(fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8')).toContain('.flowcyto.json');

    // Pre-populate existing configs for all 5 platforms to prove non-destructive merge + .bak creation
    const cfgDir = makeTmp('flowcyto-cli-agents-');
    const preFiles: Array<[string, string]> = [
      [path.join(cfgDir, 'claude-code', 'mcp.json'), JSON.stringify({ theme: 'dark', mcpServers: { existing: { command: 'foo' } } }, null, 2)],
      [path.join(cfgDir, 'claude-desktop', 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { other: { command: 'bar' } } }, null, 2)],
      [path.join(cfgDir, 'codex', 'config.toml'), '# User comment\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n'],
      [path.join(cfgDir, 'antigravity', 'mcp_config.json'), JSON.stringify({ mcpServers: { keepme: { command: 'baz' } } }, null, 2)],
      [path.join(cfgDir, 'chatgpt', 'flowcyto_connector.md'), '# My Existing ChatGPT Notes\nKeep this note.\n'],
    ];
    for (const [fp, content] of preFiles) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, content, 'utf8');
    }

    // Dry-run does not modify files
    const dryRes = runFlowCyto(['install-agent', '--target', 'all', '--config-dir', cfgDir, '--dry-run', '--json']);
    expect(dryRes.status).toBe(0);
    expect(JSON.parse(dryRes.stdout).results.every((r: any) => r.action === 'dry-run')).toBe(true);

    // Real install merges non-destructively and writes .bak for every pre-existing config
    const instRes = runFlowCyto(['install-agent', '--target', 'all', '--config-dir', cfgDir, '--json']);
    expect(instRes.status).toBe(0);
    const instJson = JSON.parse(instRes.stdout);
    expect(instJson.results).toHaveLength(5);

    for (const r of instJson.results) {
      expect(r.action).toBe('updated');
      expect(r.backupPath).toMatch(/\.bak$/);
      expect(fs.existsSync(r.backupPath)).toBe(true);
    }

    // Verify existing keys/comments/notes survived alongside flowcyto
    const cc = JSON.parse(fs.readFileSync(preFiles[0][0], 'utf8'));
    expect(cc.theme).toBe('dark');
    expect(cc.mcpServers.existing.command).toBe('foo');
    expect(cc.mcpServers.flowcyto.command).toBe('flowcyto-mcp');

    const cd = JSON.parse(fs.readFileSync(preFiles[1][0], 'utf8'));
    expect(cd.mcpServers.other.command).toBe('bar');
    expect(cd.mcpServers.flowcyto.command).toBe('flowcyto-mcp');

    const codex = fs.readFileSync(preFiles[2][0], 'utf8');
    expect(codex).toContain('# User comment');
    expect(codex).toContain('[mcp_servers.other]');
    expect(codex).toContain('[mcp_servers.flowcyto]');

    const agy = JSON.parse(fs.readFileSync(preFiles[3][0], 'utf8'));
    expect(agy.mcpServers.keepme.command).toBe('baz');
    expect(agy.mcpServers.flowcyto.command).toBe('flowcyto-mcp');

    const gpt = fs.readFileSync(preFiles[4][0], 'utf8');
    expect(gpt).toContain('Keep this note.');
    expect(gpt).toContain('http://127.0.0.1:47832/mcp');
  });

  it('returns deterministic exit code 2 on invalid commands or schema errors and works via symlinked bin', () => {
    const unknown = runFlowCyto(['nonexistent-cmd', '--json']);
    expect(unknown.status).toBe(2);
    expect(JSON.parse(unknown.stdout).exitCode).toBe(2);

    const badTarget = runFlowCyto(['install-agent', '--target', 'invalid-agent', '--json']);
    expect(badTarget.status).toBe(2);
    expect(JSON.parse(badTarget.stdout).error).toMatch(/Unknown --target/);

    // Verify symlinked bin execution (mirrors node_modules/.bin/flowcyto & npx flowcyto)
    const tmp = makeTmp('flowcyto-cli-binlink-');
    const binLink = path.join(tmp, 'flowcyto-link.js');
    fs.symlinkSync(CLI_BIN, binLink);
    const verRes = spawnSync(process.execPath, [binLink, '--version', '--json'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(verRes.status).toBe(0);
    expect(JSON.parse(verRes.stdout).version).toBe('0.1.0');
  });
});
