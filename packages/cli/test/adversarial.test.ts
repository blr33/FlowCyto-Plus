import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, parseFcs, serializeWorkspaceJson, writeFcs } from '@flowcyto/cyto-core';
import { generateCellCycleAndProliferationFixture, generatePbmcStarterBundle, generateSpectralAuroraBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_OK, EXIT_USAGE, exportPlotPng, installAgentConfigs, parseCliArgs, runCli, runGitInit, runInitAgent } from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe('@flowcyto/cli adversarial hardening', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('H-30: compensate -> stats --workspace does not double-compensate already-compensated FCS', async () => {
    const tmp = makeTempDir('flowcyto-cli-nocomp2-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(300);
    const rawFcs = path.join(tmp, 'raw.fcs');
    const compFcs = path.join(tmp, 'comp.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(rawFcs, pbmc.files['PBMC_Healthy_Donor1.fcs']);

    const cRes = await captureCli(['compensate', rawFcs, '--out', compFcs, '--workspace', wsPath, '--json']);
    expect(cRes.code).toBe(EXIT_OK);

    const sComp = await captureCli(['stats', compFcs, '--workspace', wsPath, '--format', 'json']);
    expect(sComp.code).toBe(EXIT_OK);
    const parsed = JSON.parse(sComp.stdout);
    expect(parsed.samples[0].compensated).toBe(false);
  });

  it('H-35: unmix accepts --method wls', async () => {
    const tmp = makeTempDir('flowcyto-cli-wls-');
    dirs.push(tmp);
    const aurora = generateSpectralAuroraBundle(250);
    const ctrlDir = path.join(tmp, 'controls');
    fs.mkdirSync(ctrlDir, { recursive: true });
    const samplePath = path.join(tmp, 'sample.fcs');
    for (const [name, bytes] of Object.entries(aurora.files)) {
      if (name.toLowerCase().includes('sample') || name.toLowerCase().includes('pbmc') || name.toLowerCase().includes('aurora')) {
        if (!name.toLowerCase().includes('ref') && !name.toLowerCase().includes('unstained')) {
          fs.writeFileSync(samplePath, bytes);
          continue;
        }
      }
      fs.writeFileSync(path.join(ctrlDir, name), bytes);
    }
    const outFcs = path.join(tmp, 'nested/out/unmixed_wls.fcs');
    const res = await captureCli([
      'unmix',
      samplePath,
      '--controls',
      ctrlDir,
      '--method',
      'wls',
      '--out',
      outFcs,
      '--json',
    ]);
    expect(res.code).toBe(EXIT_OK);
    const json = JSON.parse(res.stdout);
    expect(json.method).toBe('wls');
    expect(fs.existsSync(outFcs)).toBe(true);
    expect(parseFcs(new Uint8Array(fs.readFileSync(outFcs))).eventCount).toBe(250);
  });

  it('H-34, M-32, M-33, M-35, L-14: diff /dev/null, inspect empty dir, stats --format validation, nested --out, --help --json', async () => {
    const tmp = makeTempDir('flowcyto-cli-edge-');
    dirs.push(tmp);
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir);

    // M-32: inspect empty dir
    const insp = await captureCli(['inspect', emptyDir, '--json']);
    expect(insp.code).toBe(EXIT_OK);
    expect(JSON.parse(insp.stdout).files).toEqual([]);

    // L-14: --help --json emits valid JSON
    const help = await captureCli(['--help', '--json']);
    expect(help.code).toBe(EXIT_OK);
    expect(JSON.parse(help.stdout).name).toBe('@flowcyto/cli');

    const pbmc = generatePbmcStarterBundle(150);
    const fcsPath = path.join(tmp, 'a.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const wsPath = path.join(tmp, 'a.flowcyto.json');
    fs.writeFileSync(wsPath, serializeWorkspaceJson(createEmptyWorkspace('A')));

    // H-34: diff /dev/null works for both FCS and workspace JSON
    const diffFcs = await captureCli(['diff', '/dev/null', fcsPath, '--json']);
    expect(diffFcs.code).toBe(EXIT_OK);
    expect(JSON.parse(diffFcs.stdout).eventCountDelta).toBe(150);

    const diffWs = await captureCli(['diff', '/dev/null', wsPath, '--json']);
    expect(diffWs.code).toBe(EXIT_OK);
    expect(JSON.parse(diffWs.stdout).equal).toBe(true);

    // M-33: stats --format json prints valid JSON without --json; invalid --format exits EXIT_USAGE
    const statsJson = await captureCli(['stats', fcsPath, '--format', 'json']);
    expect(statsJson.code).toBe(EXIT_OK);
    expect(JSON.parse(statsJson.stdout).format).toBe('json');

    await expect(runCli(['stats', fcsPath, '--format', 'bogus'])).rejects.toMatchObject({
      exitCode: EXIT_USAGE,
    });

    // M-35: plot and convert create missing parent directories for --out
    const nestedSvg = path.join(tmp, 'deep/dir/plot.svg');
    const plotRes = await captureCli(['plot', fcsPath, '--x', 'FSC-A', '--y', 'SSC-A', '--out', nestedSvg]);
    expect(plotRes.code).toBe(EXIT_OK);
    expect(fs.existsSync(nestedSvg)).toBe(true);

    const nestedCsv = path.join(tmp, 'deep2/dir/events.csv');
    const convRes = await captureCli(['convert', fcsPath, '--to', 'csv', '--out', nestedCsv]);
    expect(convRes.code).toBe(EXIT_OK);
    expect(fs.existsSync(nestedCsv)).toBe(true);
  });

  it('L-8 & L-15: installAgentConfigs refuses symlinks, rejects malformed TOML, and respects read-only 0444 files', () => {
    const tmp = makeTempDir('flowcyto-cli-agent-');
    dirs.push(tmp);

    // Malformed TOML rejected
    const codexDir = path.join(tmp, 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), '[broken_header\nkey = "unclosed\n');
    expect(() => installAgentConfigs({ targets: ['codex'], configDir: tmp })).toThrow(/Malformed TOML/);

    // Symlink target refused
    const claudeDir = path.join(tmp, 'claude-code');
    fs.mkdirSync(claudeDir, { recursive: true });
    const outside = path.join(tmp, 'outside.json');
    fs.writeFileSync(outside, '{}');
    fs.symlinkSync(outside, path.join(claudeDir, 'mcp.json'));
    expect(() => installAgentConfigs({ targets: ['claude-code'], configDir: tmp })).toThrow(/symbolic link/i);

    // Read-only 0444 file refused (not silently overwritten via rename)
    const agDir = path.join(tmp, 'antigravity');
    fs.mkdirSync(agDir, { recursive: true });
    const roPath = path.join(agDir, 'mcp_config.json');
    fs.writeFileSync(roPath, '{}');
    fs.chmodSync(roPath, 0o444);
    try {
      if (process.getuid && process.getuid() !== 0) {
        expect(() => installAgentConfigs({ targets: ['antigravity'], configDir: tmp })).toThrow();
      }
    } finally {
      fs.chmodSync(roPath, 0o644);
    }
  });

  it('rejects missing flag values, resolves WS endpoint lazily, and validates mcp --token', async () => {
    expect(() => parseCliArgs(['gate', 'a.fcs', '--workspace'])).toThrow(/Missing value for --workspace/);
    expect(() => parseCliArgs(['gate', 'a.fcs', '--workspace', '--json'])).toThrow(
      /Missing value for --workspace/,
    );
    // Negative numbers must still parse cleanly
    const negParsed = parseCliArgs(['qc', 'a.fcs', '--flow-z', '-0.5']);
    expect(negParsed.flags['flow-z']).toBe('-0.5');

    // Invalid FLOWCYTO_WS_URL must NOT break --help, and DOES fail lazily with EXIT_USAGE on --sync
    const prevWsUrl = process.env.FLOWCYTO_WS_URL;
    process.env.FLOWCYTO_WS_URL = 'ws://evil.example:1234';
    try {
      const helpRes = await captureCli(['--help', '--json']);
      expect(helpRes.code).toBe(EXIT_OK);

      const tmp = makeTempDir('flowcyto-cli-lazyws-');
      dirs.push(tmp);
      const fcs = path.join(tmp, 'a.fcs');
      fs.writeFileSync(fcs, generatePbmcStarterBundle(100).files['PBMC_Healthy_Donor1.fcs']);
      await expect(runCli(['inspect', fcs, '--sync', '--json'])).rejects.toMatchObject({
        exitCode: EXIT_USAGE,
      });
    } finally {
      if (prevWsUrl === undefined) delete process.env.FLOWCYTO_WS_URL;
      else process.env.FLOWCYTO_WS_URL = prevWsUrl;
    }

    // mcp --token validation
    await expect(runCli(['mcp', '--token='])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(runCli(['mcp', '--token=   '])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(runCli(['mcp', '--token'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
  });

  it('handles case-insensitive FLOWCYTO_COMPENSATED, partial matrix safety, compensation in dimred/cell-cycle/proliferation/plot, FMO quadrant auditing, and 9-arg diff', async () => {
    const tmp = makeTempDir('flowcyto-cli-comp-fmo-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(600);
    const rawFcs = path.join(tmp, 'healthy.fcs');
    const fmoFcs = path.join(tmp, 'FMO_CCR7_BV605.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(rawFcs, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(fmoFcs, pbmc.files['FMO_CCR7_BV605.fcs']);

    // Partial-channel compensation matrix in workspace must NOT crash applyCompensation
    const partialWs = createEmptyWorkspace('Partial');
    partialWs.compensationMatrices.push({
      id: 'partial_mat',
      name: 'Partial',
      channels: ['FITC-A', 'NON_EXISTENT_CH'],
      spillover: [
        [1, 0.1],
        [0.1, 1],
      ],
      inverse: [
        [1.01, -0.101],
        [-0.101, 1.01],
      ],
      conditionNumber: 1.2,
    });
    const partialWsPath = path.join(tmp, 'partial.flowcyto.json');
    fs.writeFileSync(partialWsPath, serializeWorkspaceJson(partialWs));
    const statsPartial = await captureCli(['stats', rawFcs, '--workspace', partialWsPath, '--json']);
    expect(statsPartial.code).toBe(EXIT_OK);

    // Case-insensitive flowcyto_compensated keyword prevents double-compensation
    const dsRaw = parseFcs(new Uint8Array(fs.readFileSync(rawFcs)));
    expect(dsRaw.spillover).toBeDefined();
    const lcCompFcs = path.join(tmp, 'lc_compensated.fcs');
    const dsWithLcKey = {
      ...dsRaw,
      keywords: { ...dsRaw.keywords, flowcyto_compensated: 'true' },
    };
    fs.writeFileSync(lcCompFcs, writeFcs(dsWithLcKey, { version: 'FCS3.1' }));
    const statsLc = await captureCli(['stats', lcCompFcs, '--workspace', partialWsPath, '--json']);
    expect(statsLc.code).toBe(EXIT_OK);
    expect(JSON.parse(statsLc.stdout).samples[0].compensated).toBe(false);

    // cell-cycle and proliferation run cleanly with --workspace and --raw
    const ccFixture = generateCellCycleAndProliferationFixture(400);
    const ccPath = path.join(tmp, 'cc.fcs');
    fs.writeFileSync(ccPath, Object.values(ccFixture.files)[0]);
    const ccRes = await captureCli(['cell-cycle', ccPath, '--workspace', partialWsPath, '--raw', '--json']);
    expect(ccRes.code).toBe(EXIT_OK);
    const prolifRes = await captureCli(['proliferation', ccPath, '--workspace', partialWsPath, '--raw', '--json']);
    expect(prolifRes.code).toBe(EXIT_OK);

    // gate --propose --fmo matches yChannel CCR7 on positive quadrants (Q2/Q1) and passes channel explicitly
    const propRes = await captureCli([
      'gate',
      rawFcs,
      '--propose',
      '--fmo',
      fmoFcs,
      '--workspace',
      wsPath,
      '--json',
    ]);
    expect(propRes.code).toBe(EXIT_OK);
    const propJson = JSON.parse(propRes.stdout);
    expect(Array.isArray(propJson.fmoChecks)).toBe(true);
    expect(propJson.fmoChecks).toHaveLength(2);
    expect(propJson.fmoChecks.every((c: any) => c.channel === 'BV605-A')).toBe(true);
    expect(propJson.fmoChecks.map((c: any) => c.gateId).sort()).toEqual(['ai_cd4_cm', 'ai_cd4_naive']);

    // Standalone gate --fmo (without --gate) selects positive CCR7 quadrant (not Q3 TEMRA) and accepts CH=file.fcs
    const standaloneFmo = await captureCli([
      'gate',
      rawFcs,
      '--fmo',
      fmoFcs,
      '--workspace',
      wsPath,
      '--json',
    ]);
    expect(standaloneFmo.code).toBe(EXIT_OK);
    const stFmoJson = JSON.parse(standaloneFmo.stdout);
    expect(stFmoJson.channel).toBe('BV605-A');
    expect(stFmoJson.gateId).not.toBe('ai_cd4_temra');
    expect(['ai_cd4_cm', 'ai_cd4_naive']).toContain(stFmoJson.gateId);

    const prefixedFmo = await captureCli([
      'gate',
      rawFcs,
      '--fmo',
      `BV605-A=${fmoFcs}`,
      '--workspace',
      wsPath,
      '--json',
    ]);
    expect(prefixedFmo.code).toBe(EXIT_OK);
    expect(JSON.parse(prefixedFmo.stdout).channel).toBe('BV605-A');

    // dimred and plot work with --workspace, --gate, and --raw
    const dimredRes = await captureCli([
      'dimred',
      rawFcs,
      '--method',
      'pca',
      '--workspace',
      wsPath,
      '--gate',
      'ai_cells',
      '--max-events',
      '200',
      '--json',
    ]);
    expect(dimredRes.code).toBe(EXIT_OK);
    expect(JSON.parse(dimredRes.stdout).eventCount).toBeLessThanOrEqual(200);

    const pngOut = path.join(tmp, 'gated.png');
    const plotRes = await captureCli([
      'plot',
      rawFcs,
      '--x',
      'FSC-A',
      '--y',
      'SSC-A',
      '--format',
      'png',
      '--colormap',
      'plasma',
      '--workspace',
      wsPath,
      '--gate',
      'ai_cells',
      '--out',
      pngOut,
      '--json',
    ]);
    expect(plotRes.code).toBe(EXIT_OK);
    expect(fs.existsSync(pngOut)).toBe(true);

    // 9-arg Git diff driver invocation (rename/copy)
    const ws2Path = path.join(tmp, 'study2.flowcyto.json');
    fs.copyFileSync(wsPath, ws2Path);
    const diff9 = await captureCli([
      'diff',
      'old/study.flowcyto.json',
      wsPath,
      '1111111111111111111111111111111111111111',
      '100644',
      ws2Path,
      '2222222222222222222222222222222222222222',
      '100644',
      'new/study.flowcyto.json',
      'R100',
      '--json',
    ]);
    expect(diff9.code).toBe(EXIT_OK);
    expect(JSON.parse(diff9.stdout).equal).toBe(true);
  });

  it('enforces symlinked subdirs, no orphaned .bak on read-only targets, hardened TOML parser/merger, and file modes in agent-configs', () => {
    const tmp = makeTempDir('flowcyto-cli-agent-adv-');
    dirs.push(tmp);

    // 1. Symlinked subdirectory refused
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const cfgDir = path.join(tmp, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.symlinkSync(outside, path.join(cfgDir, 'codex'));
    expect(() => installAgentConfigs({ targets: ['codex'], configDir: cfgDir })).toThrow(/symbolic link/i);

    // 2. Read-only target leaves NO orphaned .bak files
    const roCfgDir = path.join(tmp, 'ro-cfg');
    const agDir = path.join(roCfgDir, 'antigravity');
    fs.mkdirSync(agDir, { recursive: true });
    const roFile = path.join(agDir, 'mcp_config.json');
    fs.writeFileSync(roFile, '{}');
    fs.chmodSync(roFile, 0o444);
    try {
      if (process.getuid && process.getuid() !== 0) {
        expect(() => installAgentConfigs({ targets: ['antigravity'], configDir: roCfgDir })).toThrow();
        const files = fs.readdirSync(agDir);
        expect(files.some((f) => f.endsWith('.bak'))).toBe(false);
      }
    } finally {
      fs.chmodSync(roFile, 0o644);
    }

    // 3. TOML multiline '''...''', quote-aware # comments, inline mcp_servers rejection, and [mcp_servers.flowcyto] comment/EOF replacement
    const tomlCfgDir = path.join(tmp, 'toml-cfg');
    const codexDir = path.join(tomlCfgDir, 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const tomlPath = path.join(codexDir, 'config.toml');

    // Reject inline mcp_servers = { ... }
    fs.writeFileSync(tomlPath, 'mcp_servers = { other = { command = "x" } }\n');
    expect(() => installAgentConfigs({ targets: ['codex'], configDir: tomlCfgDir })).toThrow(/mcp_servers/);

    // Accept multiline '''...''', quote-aware #, and replace [mcp_servers.flowcyto] # comment at EOF without trailing newline
    fs.writeFileSync(
      tomlPath,
      [
        'note = \'\'\'',
        '[not_a_table]',
        '\'\'\'',
        'val = "keep # hash" # real comment',
        '[mcp_servers."my#srv"] # header comment',
        'command = "foo"',
        '[mcp_servers.flowcyto] # old comment',
        'command = "old-flowcyto"',
      ].join('\n'), // deliberately NO trailing newline!
    );
    const res = installAgentConfigs({ targets: ['codex'], configDir: tomlCfgDir });
    expect(res[0].action).toBe('updated');
    const merged = fs.readFileSync(tomlPath, 'utf8');
    expect(merged).toContain('[not_a_table]');
    expect(merged).toContain('[mcp_servers."my#srv"]');
    expect(merged).not.toContain('old-flowcyto');
    expect(merged).toContain(`command = ${JSON.stringify(process.execPath)}`);
    expect(merged).toContain('--workspace-root');
    expect(merged).toContain('[mcp_servers.flowcyto.env]');

    // 4. File permissions: 0o600 for private agent configs, 0o644 for repo files
    const mode = fs.statSync(tomlPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
    const gitRes = runGitInit(repoDir);
    const agentRes = runInitAgent(repoDir);
    expect(fs.statSync(gitRes.gitattributesPath).mode & 0o777).toBe(0o644);
    expect(fs.statSync(agentRes.skillPath).mode & 0o777).toBe(0o644);
    expect(fs.statSync(agentRes.agentsPath).mode & 0o777).toBe(0o644);
  });

  it('Track F P0/P1: non-destructive init-agent, JSONC/TOML/atomic install-agent, no double-comp in analyze/compare/notion, diagnose --controls, strict compare & --gate, multi-sample CSV, and 512x512 PNG parity', async () => {
    const tmp = makeTempDir('flowcyto-cli-trackf-');
    dirs.push(tmp);

    // 1. Non-destructive init-agent preserves custom AGENTS.md & SKILL.md, creates .bak, updates idempotently
    const repoDir = path.join(tmp, 'existing-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const agentsFile = path.join(repoDir, 'AGENTS.md');
    const skillFile = path.join(repoDir, 'SKILL.md');
    fs.writeFileSync(agentsFile, '# My Existing Team Rules\nNever delete raw data.\n', 'utf8');
    fs.writeFileSync(skillFile, '# My Existing Skill\nCustom instructions.\n', 'utf8');

    const initDry = runInitAgent(repoDir, { dryRun: true });
    expect(initDry.agentsAction).toBe('dry-run');
    expect(fs.readFileSync(agentsFile, 'utf8')).not.toContain('<!-- flowcyto:start -->');

    const init1 = runInitAgent(repoDir);
    expect(init1.agentsAction).toBe('updated');
    expect(init1.skillAction).toBe('updated');
    expect(init1.agentsBackupPath && fs.existsSync(init1.agentsBackupPath)).toBe(true);
    expect(init1.skillBackupPath && fs.existsSync(init1.skillBackupPath)).toBe(true);
    const mergedAgents = fs.readFileSync(agentsFile, 'utf8');
    expect(mergedAgents).toContain('# My Existing Team Rules');
    expect(mergedAgents).toContain('Never delete raw data.');
    expect(mergedAgents).toContain('<!-- flowcyto:start -->');
    expect(mergedAgents).toContain('<!-- flowcyto:end -->');

    // Re-running init-agent updates delimited block without duplicating it
    runInitAgent(repoDir);
    const mergedAgents2 = fs.readFileSync(agentsFile, 'utf8');
    expect(mergedAgents2.match(/<!-- flowcyto:start -->/g)?.length).toBe(1);

    // 2. install-agent: JSONC support (VS Code comments + trailing commas), --workspace-root & --mcp-bin,
    // TOML dotted-key rejection, and atomic pre-validation preventing partial mutation on --target all
    const cfgDir = path.join(tmp, 'agent-cfg');
    const vscDir = path.join(cfgDir, 'vscode');
    fs.mkdirSync(vscDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscDir, 'mcp.json'),
      `{\n  // VS Code comment with URL http://127.0.0.1:47831\n  "servers": {\n    "keep": { "command": "foo", },\n  },\n}\n`,
      'utf8',
    );
    const studyRoot = path.join(tmp, 'my-studies');
    fs.mkdirSync(studyRoot, { recursive: true });
    const vscRes = installAgentConfigs({
      targets: ['vscode'],
      configDir: cfgDir,
      workspaceRoot: studyRoot,
      mcpBin: '/custom/bin/flowcyto-mcp',
    });
    expect(vscRes[0].action).toBe('updated');
    const vscParsed = JSON.parse(fs.readFileSync(path.join(vscDir, 'mcp.json'), 'utf8'));
    expect(vscParsed.servers.keep.command).toBe('foo');
    expect(vscParsed.servers.flowcyto.command).toBe('/custom/bin/flowcyto-mcp');
    expect(vscParsed.servers.flowcyto.args).toEqual(['--workspace-root', path.resolve(studyRoot)]);

    // TOML dotted key under [mcp_servers] rejected cleanly
    const codexDir = path.join(cfgDir, 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      '[mcp_servers]\nflowcyto.command = "old"\n',
      'utf8',
    );
    const ccPath = path.join(cfgDir, 'claude-code', 'mcp.json');
    expect(() =>
      installAgentConfigs({ targets: ['claude-code', 'codex'], configDir: cfgDir }),
    ).toThrow(/mcp_servers/);
    // Atomic pre-validation: claude-code must NOT have been created when codex failed!
    expect(fs.existsSync(ccPath)).toBe(false);

    // 3. No double-compensation in analyze, compare, and notion on already-compensated FCS files
    const pbmc = generatePbmcStarterBundle(400);
    const rawHealthy = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    const rawStim = path.join(tmp, 'PBMC_Stimulated_Donor1.fcs');
    const compHealthy = path.join(tmp, 'PBMC_Healthy_Donor1_comp.fcs');
    const compStim = path.join(tmp, 'PBMC_Stimulated_Donor1_comp.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(rawHealthy, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(rawStim, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    expect((await captureCli(['compensate', rawHealthy, '--out', compHealthy, '--workspace', wsPath, '--json'])).code).toBe(EXIT_OK);
    expect((await captureCli(['compensate', rawStim, '--out', compStim, '--workspace', wsPath, '--json'])).code).toBe(EXIT_OK);

    const anRaw = await captureCli(['analyze', rawHealthy, '--workspace', path.join(tmp, 'ws_raw.flowcyto.json'), '--json']);
    const anComp = await captureCli(['analyze', compHealthy, '--workspace', wsPath, '--json']);
    expect(anRaw.code).toBe(EXIT_OK);
    expect(anComp.code).toBe(EXIT_OK);
    const rawPeMean = JSON.parse(anRaw.stdout).populationStats[0].channels['PE-A'].mean;
    const compPeMean = JSON.parse(anComp.stdout).populationStats[0].channels['PE-A'].mean;
    expect(Math.abs(compPeMean - rawPeMean)).toBeLessThan(1.0);

    // 4. diagnose --controls actually loads single-stain, unstained, and FMO controls and avoids --use-embedded
    const ctrlDir = path.join(tmp, 'controls');
    fs.mkdirSync(ctrlDir, { recursive: true });
    for (const [fname, bytes] of Object.entries(pbmc.files)) {
      if (fname !== 'PBMC_Healthy_Donor1.fcs' && fname !== 'PBMC_Stimulated_Donor1.fcs') {
        fs.writeFileSync(path.join(ctrlDir, fname), bytes);
      }
    }
    const diagNoCtrl = await captureCli(['diagnose', rawHealthy, '--json']);
    const diagNoCtrlJson = JSON.parse(diagNoCtrl.stdout);
    expect(
      diagNoCtrlJson.issues.every((i: any) => !String(i.recommendation).includes('--use-embedded')),
    ).toBe(true);
    expect(
      diagNoCtrlJson.issues.some((i: any) => i.category === 'controls' && i.channel === 'BV605-A'),
    ).toBe(true);

    const diagWithCtrl = await captureCli(['diagnose', rawHealthy, '--controls', ctrlDir, '--json']);
    expect(diagWithCtrl.code).toBe(EXIT_OK);
    const diagWithCtrlJson = JSON.parse(diagWithCtrl.stdout);
    // FMO_CCR7_BV605.fcs in --controls covers BV605-A, so no missing-FMO warning for BV605-A!
    expect(
      diagWithCtrlJson.issues.some((i: any) => i.category === 'controls' && i.channel === 'BV605-A'),
    ).toBe(false);

    // 5. compare: unmatched --baseline/--treatment or overlap exits 2 (never silently falls back to 50/50)
    await expect(
      runCli(['compare', rawHealthy, rawStim, '--workspace', wsPath, '--baseline', 'NO_MATCH', '--treatment', 'Stimulated']),
    ).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(
      runCli(['compare', rawHealthy, rawStim, '--workspace', wsPath, '--baseline', 'Donor1', '--treatment', 'Donor1']),
    ).rejects.toMatchObject({ exitCode: EXIT_USAGE });

    // 6. Unknown --gate fails with exit code 2 in dimred, cell-cycle, proliferation, and plot
    await expect(
      runCli(['dimred', rawHealthy, '--method', 'pca', '--workspace', wsPath, '--gate', 'DOES_NOT_EXIST']),
    ).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(
      runCli(['plot', rawHealthy, '--x', 'FSC-A', '--y', 'SSC-A', '--workspace', wsPath, '--gate', 'DOES_NOT_EXIST']),
    ).rejects.toMatchObject({ exitCode: EXIT_USAGE });

    // 7. Multi-sample stats --format csv emits single unified header and zero blank lines
    const csvOut = path.join(tmp, 'multi_stats.csv');
    const statsCsvRes = await captureCli(['stats', rawHealthy, rawStim, '--workspace', wsPath, '--format', 'csv', '--out', csvOut]);
    expect(statsCsvRes.code).toBe(EXIT_OK);
    const csvLines = fs.readFileSync(csvOut, 'utf8').trimEnd().split('\n');
    const headerLines = csvLines.filter((l) => l.startsWith('Sample,GateID,'));
    expect(headerLines).toHaveLength(1);
    expect(csvLines.some((l) => l.trim() === '')).toBe(false);

    // Empty dir qc fails with EXIT_USAGE instead of returning allPassed: true
    const emptyDir = path.join(tmp, 'empty_qc');
    fs.mkdirSync(emptyDir);
    await expect(runCli(['qc', emptyDir, '--json'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });

    // 8. exportPlotPng: 512x512 IHDR, alias resolution ("cd3"), contour, gates, and empty-histogram clean render
    const dsParsed = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const png512 = exportPlotPng(dsParsed, {
      xChannel: 'cd3',
      yChannel: 'SSC-A',
      plotType: 'contour',
      gates: [
        {
          id: 'g_rect',
          name: 'T Cells',
          parentId: null,
          type: 'rectangle',
          xChannel: 'FITC-A',
          yChannel: 'SSC-A',
          xMin: 0.4,
          xMax: 0.9,
          yMin: 0.1,
          yMax: 0.6,
          coordinateSpace: 'display',
        },
      ],
    });
    const dv = new DataView(png512.buffer, png512.byteOffset, png512.byteLength);
    expect(dv.getUint32(16, false)).toBe(512);
    expect(dv.getUint32(20, false)).toBe(512);

    const emptyMask = new Uint8Array(dsParsed.eventCount);
    const emptyHistPng = exportPlotPng(dsParsed, { xChannel: 'FSC-A', mask: emptyMask });
    expect(emptyHistPng.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });
});
