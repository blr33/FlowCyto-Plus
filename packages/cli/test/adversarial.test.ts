import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, parseFcs, serializeWorkspaceJson } from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle, generateSpectralAuroraBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_OK, EXIT_USAGE, installAgentConfigs, runCli } from '../src/index.js';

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
});
