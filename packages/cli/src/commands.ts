import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  analyzeStudy,
  applyCompensation,
  applyGateTemplate,
  buildCompensationMatrix,
  buildNotionPagePayload,
  checkFmoBoundary,
  compareSamples,
  computePopulationStats,
  computeSpilloverFromControls,
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  CYTO_TOOLS,
  diagnosePanel,
  diffFcsHeaders,
  diffWorkspaces,
  evaluateGateDag,
  exportEventsCsv,
  exportNotionMarkdown,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  exportStatsTable,
  extractSpectralSignatures,
  GateNodeSchema,
  migrateWorkspace,
  parseAcs,
  parseCompensationMatrixText,
  parseFcs,
  parseLmd,
  parseWorkspaceJson,
  proposeGatingStrategy,
  publishReportToNotion,
  renderAsciiPlot,
  resolveChannelIndex,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runTimeSeriesQc,
  runUmap,
  serializeWorkspaceJson,
  unmixSpectral,
  writeAcs,
  writeFcs,
  writeGatingMl,
  writeWsp,
  type ColormapName,
  type CytoToolName,
  type FcsDataset,
  type FlowCytoWorkspace,
  type GateNode,
  type NotionPlotAttachment,
  type NotionReportInput,
} from '@flowcyto/cyto-core';
import {
  BUILTIN_GATING_TEMPLATES,
  parseCustomTemplatesPack,
  type GatingTemplatePack,
} from '@flowcyto/cyto-data';
import { pushWsBridgeEvent, resolveWsBridgeEndpoint, runMcpCli } from '@flowcyto/mcp-server';
import {
  ALL_AGENT_TARGETS,
  installAgentConfigs,
  runGitInit,
  runInitAgent,
  type AgentTarget,
} from './agent-configs.js';
import { exportPlotPng } from './png.js';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_QC_FAIL = 3;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = EXIT_ERROR) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  json: boolean;
  sync: boolean;
  quiet: boolean;
  workspacePath?: string;
  wsHost: string;
  wsPort: number;
}

const VALUE_FLAGS = new Set([
  'workspace',
  'workspace-root',
  'ws-port',
  'ws-url',
  'min-good',
  'bins',
  'flow-z',
  'signal-z',
  'controls',
  'matrix',
  'out',
  'method',
  'add',
  'fmo',
  'unstained',
  'max-fmo-pct',
  'template',
  'format',
  'channels',
  'max-events',
  'clusters',
  'seed',
  'x',
  'y',
  'theme',
  'plot-type',
  'colormap',
  'to',
  'type',
  'port',
  'token',
  'target',
  'config-dir',
  'gate',
  'dna-channel',
  'dye-channel',
  'max-generations',
  'undivided-peak',
  'apc-channel',
  'pe-channel',
  'analyte-count',
  'analyte-names',
  'baseline',
  'treatment',
  'min-delta-pct',
  'parent-page',
  'database',
  'append-page',
  'title',
  'token-env',
  'embed-url',
  'notes',
]);

function resolveCliWsEndpoint(flags: Record<string, string | boolean>): {
  host: string;
  port: number;
} {
  let port: number | undefined;
  const rawWsPort = flags['ws-port'];
  if (typeof rawWsPort === 'string') {
    const trimmed = rawWsPort.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new CliError(`Invalid integer value for --ws-port: "${rawWsPort}"`, EXIT_USAGE);
    }
    port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CliError(`--ws-port must be between 1 and 65535, got "${rawWsPort}"`, EXIT_USAGE);
    }
  }
  try {
    const endpoint = resolveWsBridgeEndpoint({
      port,
      wsUrl: typeof flags['ws-url'] === 'string' ? flags['ws-url'] : undefined,
    });
    return { host: endpoint.host, port: endpoint.port };
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), EXIT_USAGE);
  }
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
            throw new CliError(`Missing value for --${key}`, EXIT_USAGE);
          }
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
    i++;
  }

  const command = positionals.shift() ?? 'help';
  let cachedEndpoint: { host: string; port: number } | undefined;
  const getEndpoint = () => {
    if (!cachedEndpoint) {
      cachedEndpoint = resolveCliWsEndpoint(flags);
    }
    return cachedEndpoint;
  };

  const parsed: Omit<ParsedCliArgs, 'wsHost' | 'wsPort'> = {
    command,
    positionals,
    flags,
    json: Boolean(flags.json),
    sync: Boolean(flags.sync),
    quiet: Boolean(flags.quiet),
    workspacePath: typeof flags.workspace === 'string' ? flags.workspace : undefined,
  };

  return Object.defineProperties(parsed, {
    wsHost: {
      enumerable: false,
      get: () => getEndpoint().host,
    },
    wsPort: {
      enumerable: false,
      get: () => getEndpoint().port,
    },
  }) as ParsedCliArgs;
}

function loadDatasetFile(filePath: string): FcsDataset {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`File not found: ${filePath}`, EXIT_ERROR);
  }
  const bytes = new Uint8Array(fs.readFileSync(resolved));
  const lower = resolved.toLowerCase();
  if (lower.endsWith('.lmd')) return parseLmd(bytes).primary;
  if (lower.endsWith('.acs')) {
    const acs = parseAcs(bytes);
    const fcsKey = Object.keys(acs.files).find((k) => k.toLowerCase().endsWith('.fcs'));
    if (!fcsKey) throw new CliError(`No .fcs dataset found inside ACS archive ${filePath}`);
    return parseFcs(acs.files[fcsKey]);
  }
  return parseFcs(bytes);
}

function loadWorkspaceOrNew(wsPath?: string): FlowCytoWorkspace {
  if (wsPath && fs.existsSync(wsPath)) {
    return parseWorkspaceJson(fs.readFileSync(wsPath, 'utf8'));
  }
  return createEmptyWorkspace('FlowCyto CLI Workspace');
}

function saveWorkspaceIfRequested(wsPath: string | undefined, ws: FlowCytoWorkspace): void {
  if (!wsPath) return;
  const resolved = path.resolve(wsPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, serializeWorkspaceJson(ws), 'utf8');
}

async function maybeSync(
  parsed: ParsedCliArgs,
  type: 'workspace:update' | 'gate:propose' | 'plot:focus' | 'qc:highlight' | 'sample:load',
  payload: unknown,
): Promise<void> {
  if (!parsed.sync) return;
  const res = await pushWsBridgeEvent(
    { type, payload },
    { host: parsed.wsHost, port: parsed.wsPort, timeoutMs: 1500 },
  );
  if (!res.ok && !parsed.quiet) {
    process.stderr.write(`[flowcyto --sync] warning: ${res.error ?? 'bridge unavailable'}\n`);
  }
}

function writeCliOutputFile(outPath: string, data: string | Uint8Array): void {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (typeof data === 'string') {
    fs.writeFileSync(resolved, data, 'utf8');
  } else {
    fs.writeFileSync(resolved, data);
  }
}

/**
 * Apply the workspace's active compensation matrix (or embedded `$SPILLOVER` if present)
 * unless the user explicitly passed `--raw` or the dataset is already compensated.
 */
function maybeCompensateDataset(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  rawFlag: boolean,
): FcsDataset {
  if (rawFlag) return ds;
  const compEntry = Object.entries(ds.keywords).find(([k]) => {
    const upper = k.trim().toUpperCase();
    return upper === 'FLOWCYTO_COMPENSATED' || upper === '$FLOWCYTO_COMPENSATED';
  });
  const alreadyComp = String(compEntry?.[1] ?? '')
    .trim()
    .toLowerCase();
  if (alreadyComp === 'true' || alreadyComp === '1') return ds;
  const sampleRef = ws.samples.find(
    (s) => s.name === ds.sampleName || s.id === ds.sampleName,
  );
  const preferredMat = sampleRef?.compensationId
    ? ws.compensationMatrices.find((m) => m.id === sampleRef.compensationId)
    : ws.compensationMatrices[ws.compensationMatrices.length - 1];

  if (preferredMat && preferredMat.channels.length > 0) {
    const overlap = preferredMat.channels.filter((ch) =>
      ds.channels.some((c) => c.name === ch),
    ).length;
    if (overlap === preferredMat.channels.length) {
      return applyCompensation(ds, preferredMat);
    }
  }

  if (ds.spillover) {
    const embedded = buildCompensationMatrix(
      ds.spillover,
      `embedded_${ds.sampleName}`,
      `${ds.sampleName} Embedded`,
    );
    return applyCompensation(ds, embedded);
  }

  return ds;
}

/** Parse `--fmo` specifier (`file.fcs` or `CH=file.fcs[,CH2=file2.fcs]`) into a channel-keyed FMO map. */
function resolveFmoDatasets(
  ds: FcsDataset,
  fmoSpec: string,
  ws: FlowCytoWorkspace,
  rawFlag: boolean,
): Record<string, FcsDataset> {
  const map: Record<string, FcsDataset> = {};
  const entries = fmoSpec.split(',').map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx > 0 && !fs.existsSync(path.resolve(entry))) {
      const chKey = entry.slice(0, eqIdx).trim();
      const filePath = entry.slice(eqIdx + 1).trim();
      const fmoDs = maybeCompensateDataset(loadDatasetFile(filePath), ws, rawFlag);
      map[chKey] = fmoDs;
      const idx = resolveChannelIndex(ds, chKey);
      if (idx >= 0) {
        const ch = ds.channels[idx];
        map[ch.name] = fmoDs;
        if (ch.stain) map[ch.stain] = fmoDs;
      }
      continue;
    }
    const fmoDs = maybeCompensateDataset(loadDatasetFile(entry), ws, rawFlag);
    const base = path.basename(entry, path.extname(entry)).toLowerCase();
    const normBase = base.replace(/[^a-z0-9]/g, '');
    const tokens = base.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && t !== 'fmo');
    let matched: (typeof ds.channels)[number] | undefined;
    let bestScore = 0;
    for (const c of ds.channels) {
      if (c.isScatterOrTime) continue;
      const normName = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const baseName = c.name.toLowerCase().replace(/[-_][ahw]$/i, '').replace(/[^a-z0-9]/g, '');
      const normStain = c.stain.toLowerCase().replace(/[^a-z0-9]/g, '');
      let score = 0;
      for (const cand of [normName, baseName, normStain]) {
        if (cand.length < 2) continue;
        if (tokens.includes(cand)) {
          score = Math.max(score, 1000 + cand.length);
        } else if (normBase.includes(cand)) {
          score = Math.max(score, cand.length);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        matched = c;
      }
    }
    if (matched) {
      map[matched.name] = fmoDs;
      if (matched.stain) map[matched.stain] = fmoDs;
    } else {
      map[path.basename(entry)] = fmoDs;
    }
  }
  return map;
}

function lookupFmoForChannel(
  fmoDatasets: Record<string, FcsDataset>,
  ds: FcsDataset,
  channelName: string,
): FcsDataset | undefined {
  if (fmoDatasets[channelName]) return fmoDatasets[channelName];
  const ci = resolveChannelIndex(ds, channelName);
  const meta = ci >= 0 ? ds.channels[ci] : undefined;
  if (meta) {
    if (fmoDatasets[meta.name]) return fmoDatasets[meta.name];
    if (meta.stain && fmoDatasets[meta.stain]) return fmoDatasets[meta.stain];
  }
  for (const [k, fmoDs] of Object.entries(fmoDatasets)) {
    if (k.toLowerCase() === channelName.toLowerCase()) return fmoDs;
    if (meta?.stain && k.toLowerCase() === meta.stain.toLowerCase()) return fmoDs;
    if (ci >= 0 && resolveChannelIndex(ds, k) === ci) return fmoDs;
  }
  return undefined;
}

function isPositiveGateOnAxis(gate: GateNode, axis: 'x' | 'y'): boolean {
  if (gate.type === 'boolean') return false;
  if (gate.type === 'quadrant') {
    return axis === 'x'
      ? gate.region === 'Q2' || gate.region === 'Q3'
      : gate.region === 'Q1' || gate.region === 'Q2';
  }
  if (gate.type === 'rectangle') {
    return axis === 'x'
      ? !(gate.xMin <= 0 && gate.xMax < 0.99)
      : !(gate.yMin <= 0 && gate.yMax < 0.99);
  }
  if (gate.type === 'range') {
    return axis === 'x' ? !(gate.min <= 0 && gate.max < 0.99) : false;
  }
  return true;
}

function gateMatchesChannel(
  ds: FcsDataset,
  gate: GateNode,
  chQuery: string,
): 'x' | 'y' | null {
  if (gate.type === 'boolean') return null;
  const queryIdx = resolveChannelIndex(ds, chQuery);
  const matches = (gateCh: string): boolean => {
    if (gateCh.toLowerCase() === chQuery.toLowerCase()) return true;
    const gateIdx = resolveChannelIndex(ds, gateCh);
    return queryIdx >= 0 && gateIdx === queryIdx;
  };
  if (matches(gate.xChannel)) return 'x';
  if ('yChannel' in gate && gate.yChannel && matches(gate.yChannel)) return 'y';
  return null;
}

function emitOutput(parsed: ParsedCliArgs, data: unknown, humanText: string): void {
  if (parsed.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (!parsed.quiet) {
    process.stdout.write(humanText.endsWith('\n') ? humanText : humanText + '\n');
  }
}

function listFcsFiles(target: string): string[] {
  const resolved = path.resolve(target);
  const stat = fs.statSync(resolved); // follows symlinks cleanly!
  if (stat.isDirectory()) {
    return fs
      .readdirSync(resolved)
      .filter((f) => /\.(fcs|lmd)$/i.test(f))
      .sort()
      .map((f) => path.join(resolved, f));
  }
  return [resolved];
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string, fallback?: number): number | undefined {
  const v = strFlag(flags, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new CliError(`Invalid numeric value for --${key}: "${v}"`, EXIT_USAGE);
  }
  return n;
}

export const CLI_HELP_TEXT = `flowcyto — Open-source AI-native flow cytometry workbench CLI

Usage:
  flowcyto <command> [args] [options]

Commands:
  inspect <file-or-dir>         Inspect FCS/LMD/ACS headers, channels, modality, spillover
  qc <files...>                 PeacoQC time-series QC (--min-good 0.85, exit 3 on fail)
  compensate <sample>           Compute/apply compensation (--controls <dir> | --matrix <file>)
  unmix <sample>                Full-spectrum OLS/WLS/NNLS unmixing (--controls <dir> --method nnls)
  gate <sample>                 Propose, add, evaluate gates, or audit FMO (--propose [--fmo <f>] [--unstained <f>])
  analyze <files...>            One-shot study pipeline (QC, comp, gates, FMO audit, comparison, diagnostics)
  compare <files...>            Compare baseline vs treatment population frequencies & MFIs (--baseline <pat>)
  diagnose <sample>             Audit margins, spillover condition number, SSM hotspots, transforms & controls
  notion <export|publish>       Export Markdown/API blocks or publish report with PNG plots to Notion
  schema [tool]                 Inspect machine-readable tool schemas and flags for AI agents
  apply-template <files...>     Headless batch template pipeline (--template <id|json> --out <dir> [--raw])
  stats <files...>              Population stats (--format table|csv|tsv|prism|json [--raw])
  dimred <sample>               PCA, UMAP, FlowSOM, or Leiden (--method pca|umap|flowsom|leiden)
  cell-cycle <sample>           DNA content cell-cycle model (--dna-channel <ch> [--gate <id>])
  proliferation <sample>        CFSE/CTV generation proliferation model (--dye-channel <ch> [--max-generations <n>])
  bead-assay <sample>           Multiplex cytokine bead assay (--apc-channel <ch> --pe-channel <ch>)
  plot <sample>                 Export plot (--x <ch> [--y <ch>] --format svg|png|pdf|ascii)
  convert <input>               Convert to fcs31|csv|anndata|r-script|wsp|gatingml|acs
  migrate <input>               Migrate FlowJo .wsp / Gating-ML / matrices to .flowcyto.json
  diff <a.fcs|a.ws> <b.fcs|b.ws> Semantic header/gate diff
  mcp                           Launch FlowCyto MCP server (STDIO or --http --port 47832)
  git-init [dir]                Configure .gitattributes & .git/config diff drivers
  init-agent [dir]              Generate SKILL.md and AGENTS.md for cytometry AI agents
  install-agent                 Install MCP config for 9 agent targets (Claude, Codex, Cursor, Windsurf, VS Code, ...)

Global Options:
  --json                        Strict JSON output on stdout (diagnostics on stderr)
  --sync                        Push live updates to ws://127.0.0.1:47831
  --workspace <file>            Load/save .flowcyto.json workspace
  --quiet                       Suppress human-readable output
`;

export async function runCli(argv: string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  const { command, positionals, flags } = parsed;

  if (flags.version || command === 'version') {
    emitOutput(parsed, { name: '@flowcyto/cli', version: '0.1.3' }, 'flowcyto 0.1.3');
    return EXIT_OK;
  }
  if (flags.help || command === 'help') {
    emitOutput(
      parsed,
      {
        name: '@flowcyto/cli',
        version: '0.1.3',
        usage: CLI_HELP_TEXT.trim(),
      },
      CLI_HELP_TEXT.trim(),
    );
    return EXIT_OK;
  }

  switch (command) {
    case 'inspect': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto inspect <file-or-dir> [--ascii --x <ch> --y <ch>]', EXIT_USAGE);
      }
      const files = positionals.flatMap(listFcsFiles);
      if (files.length === 0) {
        emitOutput(parsed, { files: [] }, 'No FCS/LMD files found.');
        return EXIT_OK;
      }
      const summaries = files.map((fp) => {
        const ds = loadDatasetFile(fp);
        const ascii = flags.ascii
          ? renderAsciiPlot(ds, {
              xChannel: strFlag(flags, 'x') ?? ds.channels[0].name,
              yChannel: strFlag(flags, 'y') ?? ds.channels[1]?.name,
            })
          : undefined;
        return {
          file: fp,
          sampleName: ds.sampleName,
          version: ds.version,
          modality: ds.modality,
          eventCount: ds.eventCount,
          channelCount: ds.channels.length,
          dataType: ds.dataType,
          byteOrder: ds.byteOrder,
          timestep: ds.timestep,
          hasSpillover: Boolean(ds.spillover),
          channels: ds.channels.map((c) => ({
            index: c.index,
            name: c.name,
            stain: c.stain,
            range: c.range,
          })),
          keywords: flags.keywords ? ds.keywords : undefined,
          asciiPlot: ascii,
        };
      });
      await maybeSync(parsed, 'sample:load', {
        ...summaries[0],
        samplePath: path.resolve(summaries[0].file),
      });
      const payload = summaries.length === 1 ? summaries[0] : { files: summaries };
      const human = summaries
        .map(
          (s) =>
            `${s.sampleName} (${s.version}, ${s.modality}, ${s.eventCount} events, ${s.channelCount} channels${s.hasSpillover ? ', $SPILLOVER' : ''})${s.asciiPlot ? '\n' + s.asciiPlot : ''}`,
        )
        .join('\n\n');
      emitOutput(parsed, payload, human);
      return EXIT_OK;
    }

    case 'qc': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto qc <files...> [--min-good 0.85]', EXIT_USAGE);
      }
      const minGood = numFlag(flags, 'min-good', 0.85)!;
      if (minGood < 0 || minGood > 1) {
        throw new CliError('--min-good must be between 0 and 1', EXIT_USAGE);
      }
      const files = positionals.flatMap(listFcsFiles);
      const results = files.map((fp) => {
        const ds = loadDatasetFile(fp);
        const r = runTimeSeriesQc(ds, {
          minGoodFraction: minGood,
          numBins: numFlag(flags, 'bins'),
          flowRateZThreshold: numFlag(flags, 'flow-z'),
          signalDriftZThreshold: numFlag(flags, 'signal-z'),
        });
        return {
          file: fp,
          sampleName: r.sampleName,
          totalEvents: r.totalEvents,
          goodEvents: r.goodEvents,
          goodEventFraction: Number(r.goodEventFraction.toFixed(4)),
          marginEvents: r.marginEvents,
          flaggedBinCount: r.flaggedBinCount,
          totalBins: r.totalBins,
          passed: r.passed,
          minGoodFraction: r.minGoodFraction,
          anomalousIntervals: r.anomalousIntervals,
          flaggedChannels: r.flaggedChannels,
        };
      });
      const allPassed = results.every((r) => r.passed);
      await maybeSync(parsed, 'qc:highlight', {
        allPassed,
        sampleName: results[0]?.sampleName,
        samplePath: results[0] ? path.resolve(results[0].file) : undefined,
        qc: results[0],
        anomalousIntervals: results[0]?.anomalousIntervals ?? [],
        results,
      });
      const payload = { allPassed, minGoodFraction: minGood, results };
      const human = results
        .map(
          (r) =>
            `[${r.passed ? 'PASS' : 'FAIL'}] ${r.sampleName}: ${(r.goodEventFraction * 100).toFixed(1)}% good (${r.goodEvents}/${r.totalEvents}), ${r.anomalousIntervals.length} anomaly interval(s)`,
        )
        .join('\n');
      emitOutput(parsed, payload, human);
      return allPassed ? EXIT_OK : EXIT_QC_FAIL;
    }

    case 'compensate': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto compensate <sample.fcs> [--controls <dir> | --matrix <file>] [--out <file>]', EXIT_USAGE);
      }
      const ds = loadDatasetFile(positionals[0]);
      const controlsDir = strFlag(flags, 'controls');
      const matrixPath = strFlag(flags, 'matrix');
      let comp;
      if (matrixPath) {
        const spill = parseCompensationMatrixText(fs.readFileSync(path.resolve(matrixPath), 'utf8'));
        comp = buildCompensationMatrix(spill, 'cli_comp', path.basename(matrixPath));
      } else if (controlsDir) {
        const ctrlFiles = listFcsFiles(controlsDir);
        let unstained: FcsDataset | undefined;
        const singleStains: Record<string, FcsDataset> = {};
        for (const f of ctrlFiles) {
          const base = path.basename(f).toLowerCase();
          const ctrlDs = loadDatasetFile(f);
          if (base.includes('unstained')) {
            unstained = ctrlDs;
          } else {
            // Match single-stain filename to dataset channel name
            const matchedCh = ds.channels.find((ch) => {
              const normCh = ch.name.toLowerCase().replace(/[^a-z0-9]/g, '');
              const normFile = base.replace(/[^a-z0-9]/g, '');
              return normFile.includes(normCh);
            });
            if (matchedCh) singleStains[matchedCh.name] = ctrlDs;
          }
        }
        comp = computeSpilloverFromControls({ unstained, singleStains });
      } else if (ds.spillover) {
        comp = buildCompensationMatrix(ds.spillover, 'embedded_comp', `${ds.sampleName} Embedded`);
      } else {
        throw new CliError('No --controls, --matrix, or embedded $SPILLOVER found', EXIT_USAGE);
      }

      const compensated = applyCompensation(ds, comp);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      ws.compensationMatrices = [
        ...ws.compensationMatrices.filter((m) => m.id !== comp.id),
        comp,
      ];
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), writeFcs(compensated, { version: 'FCS3.1' }));
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'compensate',
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        compensationMatrix: comp,
        gates: ws.gates,
        workspace: ws,
      });
      const payload = {
        sampleName: ds.sampleName,
        channels: comp.channels,
        conditionNumber: Number(comp.conditionNumber.toFixed(3)),
        outputFile: outPath ?? null,
      };
      emitOutput(
        parsed,
        payload,
        `Compensated ${ds.sampleName} across ${comp.channels.length} channels (cond=${payload.conditionNumber})${outPath ? ` -> ${outPath}` : ''}`,
      );
      return EXIT_OK;
    }

    case 'unmix': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto unmix <sample.fcs> --controls <dir> [--method ols|wls|nnls] [--autofluorescence]', EXIT_USAGE);
      }
      const controlsDir = strFlag(flags, 'controls');
      if (!controlsDir) {
        throw new CliError('unmix requires --controls <dir>', EXIT_USAGE);
      }
      const ds = loadDatasetFile(positionals[0]);
      const ctrlFiles = listFcsFiles(controlsDir);
      let unstained: FcsDataset | undefined;
      const singleStains: Record<string, FcsDataset> = {};
      for (const f of ctrlFiles) {
        const base = path.basename(f, path.extname(f));
        if (base.toLowerCase().includes('unstained')) {
          unstained = loadDatasetFile(f);
        } else if (base.toLowerCase().includes('ref') || base.toLowerCase().includes('comp')) {
          const fluorName = base.replace(/^.*?(ref|comp)[_-]/i, '') || base;
          singleStains[fluorName] = loadDatasetFile(f);
        }
      }
      const detectors = ds.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
      const method = (strFlag(flags, 'method') ?? 'ols') as 'ols' | 'wls' | 'nnls';
      if (method !== 'ols' && method !== 'wls' && method !== 'nnls') {
        throw new CliError('--method must be "ols", "wls", or "nnls"', EXIT_USAGE);
      }
      const includeAF = flags['no-autofluorescence'] ? false : Boolean(flags.autofluorescence || unstained);
      const model = extractSpectralSignatures({
        unstained,
        singleStains,
        detectors,
        includeAutofluorescence: includeAF,
        method,
      });
      const res = unmixSpectral(ds, model, method);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      ws.unmixingModels = [...ws.unmixingModels.filter((m) => m.id !== model.id), model];
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), writeFcs(res.dataset, { version: 'FCS3.1' }));
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'unmix',
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        method,
        endmembers: model.endmembers,
        unmixingModel: model,
        gates: ws.gates,
        workspace: ws,
      });
      const payload = {
        sampleName: ds.sampleName,
        method,
        endmembers: model.endmembers,
        conditionNumber: Number(model.conditionNumber.toFixed(3)),
        meanRmsResidual: Number(res.meanRmsResidual.toFixed(3)),
        outputFile: outPath ?? null,
      };
      emitOutput(
        parsed,
        payload,
        `Unmixed ${ds.sampleName} (${method.toUpperCase()}): ${model.endmembers.join(', ')} (RMS=${payload.meanRmsResidual})`,
      );
      return EXIT_OK;
    }

    case 'gate': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto gate <sample.fcs> [--propose [--fmo <fmo.fcs>] [--unstained <file.fcs>] | --add <json> | --fmo <fmo.fcs>]',
          EXIT_USAGE,
        );
      }
      const samplePath = path.resolve(positionals[0]);
      const rawFlag = Boolean(flags.raw);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag);

      if (flags.propose) {
        const unstainedPath = strFlag(flags, 'unstained');
        const unstainedDataset = unstainedPath
          ? maybeCompensateDataset(loadDatasetFile(unstainedPath), ws, rawFlag)
          : undefined;
        const fmoSpec = strFlag(flags, 'fmo');
        const fmoDatasets = fmoSpec ? resolveFmoDatasets(ds, fmoSpec, ws, rawFlag) : undefined;

        const proposals = proposeGatingStrategy(ds, {
          transforms: ws.transforms,
          unstainedDataset,
          fmoDatasets,
        });
        ws.gates = proposals.map((p) => p.gate);
        saveWorkspaceIfRequested(parsed.workspacePath, ws);

        // If FMO controls were provided, also audit matching proposed gates for leakage
        const fmoChecks: ReturnType<typeof checkFmoBoundary>[] = [];
        if (fmoDatasets) {
          const maxFmoPct = numFlag(flags, 'max-fmo-pct', 1.0);
          for (const p of proposals) {
            if (p.gate.type === 'boolean') continue;
            const axes: Array<{ ch: string; axis: 'x' | 'y' }> = [
              { ch: p.gate.xChannel, axis: 'x' },
            ];
            if ('yChannel' in p.gate && p.gate.yChannel) {
              axes.push({ ch: p.gate.yChannel, axis: 'y' });
            }
            for (const { ch, axis } of axes) {
              const fmoDs = lookupFmoForChannel(fmoDatasets, ds, ch);
              if (!fmoDs) continue;
              if (!isPositiveGateOnAxis(p.gate, axis)) continue;
              fmoChecks.push(
                checkFmoBoundary({
                  fmoDataset: fmoDs,
                  gate: p.gate,
                  allGates: ws.gates,
                  channel: ch,
                  maxAllowedPct: maxFmoPct,
                  transforms: ws.transforms,
                }),
              );
            }
          }
        }

        await maybeSync(parsed, 'gate:propose', {
          sampleName: ds.sampleName,
          samplePath,
          gates: ws.gates,
          proposals,
          fmoChecks: fmoChecks.length > 0 ? fmoChecks : undefined,
          workspace: ws,
        });
        emitOutput(
          parsed,
          {
            sampleName: ds.sampleName,
            proposedCount: proposals.length,
            proposals,
            ...(fmoChecks.length > 0 ? { fmoChecks } : {}),
          },
          proposals
            .map(
              (p) =>
                `${p.gate.id}: ${p.gate.name} (${p.estimatedCount} events, ${p.estimatedPctParent}% parent, conf=${p.confidence})`,
            )
            .join('\n'),
        );
        return EXIT_OK;
      }

      const addSpec = strFlag(flags, 'add');
      if (addSpec) {
        let gateObj: GateNode;
        try {
          gateObj = GateNodeSchema.parse(JSON.parse(addSpec));
        } catch (err) {
          throw new CliError(
            `Invalid --add gate JSON: ${err instanceof Error ? err.message : String(err)}`,
            EXIT_USAGE,
          );
        }
        ws.gates = [...ws.gates.filter((g) => g.id !== gateObj.id), gateObj];
        saveWorkspaceIfRequested(parsed.workspacePath, ws);
      }

      const fmoSpec = strFlag(flags, 'fmo');
      if (fmoSpec) {
        const fmoDatasets = resolveFmoDatasets(ds, fmoSpec, ws, rawFlag);
        const fmoEntries = Object.entries(fmoDatasets);
        if (fmoEntries.length === 0) {
          throw new CliError('No FMO dataset could be loaded from --fmo', EXIT_USAGE);
        }

        // Infer FMO channel from CH= prefix, dataset channel match, or filename tokens against workspace gates
        const firstRawEntry = fmoSpec.split(',').map((s) => s.trim()).filter(Boolean)[0] ?? fmoSpec;
        const eqIdx = firstRawEntry.indexOf('=');
        const explicitCh =
          eqIdx > 0 && !fs.existsSync(path.resolve(firstRawEntry))
            ? firstRawEntry.slice(0, eqIdx).trim()
            : undefined;
        let inferredChannel = explicitCh;
        if (!inferredChannel) {
          for (const [k] of fmoEntries) {
            const idx = resolveChannelIndex(ds, k);
            if (idx >= 0) {
              inferredChannel = ds.channels[idx].name;
              break;
            }
          }
        }
        if (!inferredChannel) {
          const base = path.basename(firstRawEntry, path.extname(firstRawEntry)).toLowerCase();
          const tokens = base.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && t !== 'fmo');
          for (const g of ws.gates) {
            if (g.type === 'boolean') continue;
            for (const gCh of ['yChannel' in g && g.yChannel ? g.yChannel : '', g.xChannel]) {
              if (!gCh) continue;
              const gIdx = resolveChannelIndex(ds, gCh);
              const gMeta = gIdx >= 0 ? ds.channels[gIdx] : undefined;
              const gTerms = [gCh, gMeta?.name ?? '', gMeta?.stain ?? '']
                .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ''))
                .filter((s) => s.length >= 2);
              if (tokens.some((tok) => gTerms.some((gt) => gt === tok || gt.includes(tok) || tok.includes(gt)))) {
                inferredChannel = gCh;
                break;
              }
            }
            if (inferredChannel) break;
          }
        }

        const gateId = strFlag(flags, 'gate');
        let targetGate: GateNode | null = null;
        if (gateId) {
          targetGate = ws.gates.find((g) => g.id === gateId) ?? null;
        } else {
          const reversed = [...ws.gates].reverse();
          if (inferredChannel) {
            targetGate =
              reversed.find((g) => {
                const axis = gateMatchesChannel(ds, g, inferredChannel!);
                return axis !== null && isPositiveGateOnAxis(g, axis);
              }) ??
              reversed.find((g) => gateMatchesChannel(ds, g, inferredChannel!) !== null) ??
              null;
          }
          if (!targetGate) {
            targetGate =
              reversed.find((g) => g.type !== 'boolean') ??
              ws.gates[ws.gates.length - 1] ??
              null;
          }
        }

        if (!targetGate) {
          throw new CliError(
            'No gate found in workspace to audit against FMO (use --add or --workspace)',
            EXIT_USAGE,
          );
        }

        let targetChannel = inferredChannel;
        if (targetGate.type !== 'boolean') {
          if (targetChannel) {
            const matchedAxis = gateMatchesChannel(ds, targetGate, targetChannel);
            if (matchedAxis === 'x') targetChannel = targetGate.xChannel;
            else if (matchedAxis === 'y' && 'yChannel' in targetGate && targetGate.yChannel) {
              targetChannel = targetGate.yChannel;
            }
          } else {
            targetChannel = targetGate.xChannel;
          }
        }
        const fmoDs =
          (targetChannel ? lookupFmoForChannel(fmoDatasets, ds, targetChannel) : undefined) ??
          fmoEntries[0][1];

        const fmoRes = checkFmoBoundary({
          fmoDataset: fmoDs,
          gate: targetGate,
          allGates: ws.gates,
          channel: targetChannel,
          maxAllowedPct: numFlag(flags, 'max-fmo-pct', 1.0),
          transforms: ws.transforms,
        });
        await maybeSync(parsed, 'workspace:update', {
          tool: 'gate',
          action: 'check_fmo',
          sampleName: ds.sampleName,
          samplePath,
          gates: ws.gates,
          workspace: ws,
          fmoCheck: fmoRes,
        });
        emitOutput(parsed, fmoRes, fmoRes.message);
        return EXIT_OK;
      }

      const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
      await maybeSync(parsed, 'workspace:update', {
        tool: 'gate',
        sampleName: ds.sampleName,
        samplePath,
        gates: ws.gates,
        workspace: ws,
        counts: Object.fromEntries(ev.counts),
      });
      const payload = {
        sampleName: ds.sampleName,
        gateCount: ws.gates.length,
        counts: Object.fromEntries(ev.counts.entries()),
      };
      emitOutput(
        parsed,
        payload,
        Object.entries(payload.counts)
          .map(([id, cnt]) => `${id}: ${cnt}`)
          .join('\n'),
      );
      return EXIT_OK;
    }

    case 'apply-template': {
      const templateArg = strFlag(flags, 'template');
      if (positionals.length === 0 || !templateArg) {
        throw new CliError(
          'Usage: flowcyto apply-template <files...> --template <id-or-json> [--out <dir>] [--raw]',
          EXIT_USAGE,
        );
      }
      let pack: GatingTemplatePack | undefined = BUILTIN_GATING_TEMPLATES.find(
        (t) => t.id === templateArg,
      );
      if (!pack && fs.existsSync(path.resolve(templateArg))) {
        const parsedPacks = parseCustomTemplatesPack(fs.readFileSync(path.resolve(templateArg), 'utf8'));
        pack = parsedPacks[0];
      }
      if (!pack) {
        throw new CliError(`Unknown template "${templateArg}"`, EXIT_USAGE);
      }

      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const files = positionals.flatMap(listFcsFiles);
      const outDir = strFlag(flags, 'out');
      if (outDir) fs.mkdirSync(path.resolve(outDir), { recursive: true });

      let lastGates: GateNode[] = [];
      let lastSampleName = '';
      let lastSamplePath = '';
      const batchResults = files.map((fp) => {
        const rawDs = loadDatasetFile(fp);
        const ds = maybeCompensateDataset(rawDs, ws, rawFlag);
        const applied = applyGateTemplate(ds, pack!, { transforms: ws.transforms });
        lastGates = applied.gates;
        lastSampleName = ds.sampleName;
        lastSamplePath = path.resolve(fp);
        const stats = computePopulationStats(ds, applied.gates, {
          evaluation: applied.evaluation,
          transforms: ws.transforms,
        });
        if (outDir) {
          const base = path.basename(fp, path.extname(fp));
          fs.writeFileSync(
            path.join(path.resolve(outDir), `${base}.stats.csv`),
            exportStatsTable(stats, 'csv', ds.sampleName),
            'utf8',
          );
        }
        return {
          file: fp,
          sampleName: ds.sampleName,
          compensated: !rawFlag && ds !== rawDs,
          appliedGates: applied.gates.length,
          skippedSteps: applied.skippedSteps,
          counts: Object.fromEntries(applied.evaluation.counts.entries()),
        };
      });

      if (lastGates.length > 0) {
        ws.gates = lastGates;
        saveWorkspaceIfRequested(parsed.workspacePath, ws);
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'apply_template',
        templateId: pack.id,
        sampleName: lastSampleName,
        samplePath: lastSamplePath,
        gates: lastGates,
        workspace: ws,
      });

      const payload = { templateId: pack.id, sampleCount: batchResults.length, samples: batchResults };
      emitOutput(
        parsed,
        payload,
        batchResults.map((b) => `${b.sampleName}: applied ${b.appliedGates} gates`).join('\n'),
      );
      return EXIT_OK;
    }

    case 'stats': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto stats <files...> [--format table|csv|tsv|prism|json] [--raw]',
          EXIT_USAGE,
        );
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const format = strFlag(flags, 'format') ?? (parsed.json ? 'json' : 'table');
      if (!['table', 'csv', 'tsv', 'prism', 'json'].includes(format)) {
        throw new CliError(
          `Unsupported stats format "${format}" (expected table|csv|tsv|prism|json)`,
          EXIT_USAGE,
        );
      }
      const channels = strFlag(flags, 'channels')?.split(',').map((s) => s.trim()).filter(Boolean);
      const files = positionals.flatMap(listFcsFiles);

      const perSample = files.map((fp) => {
        const rawDs = loadDatasetFile(fp);
        const ds = maybeCompensateDataset(rawDs, ws, rawFlag);
        const stats = computePopulationStats(ds, ws.gates, {
          channels,
          transforms: ws.transforms,
        });
        return { sampleName: ds.sampleName, compensated: !rawFlag && ds !== rawDs, stats };
      });

      if (format === 'csv' || format === 'tsv') {
        const text = perSample
          .map((s) => exportStatsTable(s.stats, format, s.sampleName))
          .join('\n');
        emitOutput(parsed, { format, samples: perSample }, text);
        return EXIT_OK;
      }
      if (format === 'prism') {
        const pzfx = exportPrismPzfx([{ groupName: 'Samples', samples: perSample }]);
        emitOutput(parsed, { format: 'prism', pzfx, samples: perSample }, pzfx);
        return EXIT_OK;
      }
      if (format === 'json') {
        const payload = { format: 'json', samples: perSample };
        emitOutput(parsed, payload, JSON.stringify(payload, null, 2));
        return EXIT_OK;
      }
      const table = perSample
        .map((s) =>
          [
            `=== ${s.sampleName} ===`,
            ...s.stats.map(
              (st) =>
                `${st.gateName.padEnd(28)} count=${String(st.count).padStart(7)}  %parent=${st.pctParent.toFixed(1).padStart(5)}%  %total=${st.pctTotal.toFixed(1).padStart(5)}%`,
            ),
          ].join('\n'),
        )
        .join('\n\n');
      emitOutput(parsed, { format: 'json', samples: perSample }, table);
      return EXIT_OK;
    }

    case 'dimred': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto dimred <sample.fcs> --method pca|umap|flowsom|leiden', EXIT_USAGE);
      }
      const method = strFlag(flags, 'method') ?? 'pca';
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag);
      const channels = strFlag(flags, 'channels')?.split(',').map((s) => s.trim()).filter(Boolean);
      const maxEvents = numFlag(flags, 'max-events', 1000)!;
      const seed = numFlag(flags, 'seed', 42)!;
      const gateId = strFlag(flags, 'gate');
      let mask: Uint8Array | null = null;
      if (gateId) {
        const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
        mask = ev.masks.get(gateId) ?? null;
      }

      let result: unknown;
      if (method === 'pca') {
        const r = runPca(ds, { channels, maxEvents, seed, mask, transforms: ws.transforms });
        result = {
          method: 'pca',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          explainedVarianceRatio: r.explainedVarianceRatio,
        };
      } else if (method === 'umap') {
        const r = runUmap(ds, { channels, maxEvents, seed, mask, transforms: ws.transforms });
        result = { method: 'umap', channels: r.channels, eventCount: r.sampleIndices.length };
      } else if (method === 'flowsom') {
        const r = runFlowSom(ds, {
          channels,
          maxEvents,
          seed,
          mask,
          transforms: ws.transforms,
          metaClusters: numFlag(flags, 'clusters', 8),
        });
        result = {
          method: 'flowsom',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          clusterCount: r.clusterCount,
          clusterSizes: r.clusterSizes,
        };
      } else if (method === 'leiden') {
        const r = runLeidenClustering(ds, { channels, maxEvents, seed, mask, transforms: ws.transforms });
        result = {
          method: 'leiden',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          clusterCount: r.clusterCount,
          clusterSizes: r.clusterSizes,
        };
      } else {
        throw new CliError(`Unknown dimred method "${method}" (expected pca|umap|flowsom|leiden)`, EXIT_USAGE);
      }

      emitOutput(parsed, result, JSON.stringify(result, null, 2));
      return EXIT_OK;
    }

    case 'cell-cycle': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto cell-cycle <sample.fcs> [--dna-channel <ch>] [--gate <id>] [--workspace <file>] [--json]',
          EXIT_USAGE,
        );
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag);
      const gateId = strFlag(flags, 'gate');
      let mask: Uint8Array | null = null;
      if (gateId) {
        const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
        mask = ev.masks.get(gateId) ?? null;
      }
      const res = analyzeCellCycle(ds, {
        dnaChannel: strFlag(flags, 'dna-channel'),
        mask,
      });
      emitOutput(
        parsed,
        { sampleName: ds.sampleName, ...res },
        `${ds.sampleName} (${res.dnaChannel}): G0/G1=${res.pctG0G1.toFixed(1)}%, S=${res.pctS.toFixed(1)}%, G2/M=${res.pctG2M.toFixed(1)}%, G2/G1=${res.g2g1Ratio.toFixed(2)}, CV_G1=${res.cvG1.toFixed(2)}%`,
      );
      return EXIT_OK;
    }

    case 'proliferation': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto proliferation <sample.fcs> [--dye-channel <ch>] [--max-generations <n>] [--undivided-peak <v>] [--gate <id>] [--json]',
          EXIT_USAGE,
        );
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag);
      const gateId = strFlag(flags, 'gate');
      let mask: Uint8Array | null = null;
      if (gateId) {
        const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
        mask = ev.masks.get(gateId) ?? null;
      }
      const res = analyzeProliferation(ds, {
        dyeChannel: strFlag(flags, 'dye-channel'),
        maxGenerations: numFlag(flags, 'max-generations'),
        undividedPeak: numFlag(flags, 'undivided-peak'),
        mask,
      });
      emitOutput(
        parsed,
        { sampleName: ds.sampleName, ...res },
        `${ds.sampleName} (${res.dyeChannel}): DivIdx=${res.divisionIndex.toFixed(3)}, ProlifIdx=${res.proliferationIndex.toFixed(3)}, %Divided=${res.percentDivided.toFixed(1)}% (${res.generations.length} generations)`,
      );
      return EXIT_OK;
    }

    case 'bead-assay': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto bead-assay <sample.fcs> [--apc-channel <ch>] [--pe-channel <ch>] [--analyte-count <n>] [--analyte-names a,b,c] [--json]',
          EXIT_USAGE,
        );
      }
      const ds = loadDatasetFile(positionals[0]);
      const analyteNames = strFlag(flags, 'analyte-names')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = analyzeMultiplexBeads(ds, {
        apcChannel: strFlag(flags, 'apc-channel'),
        peChannel: strFlag(flags, 'pe-channel'),
        analyteCount: numFlag(flags, 'analyte-count'),
        analyteNames,
      });
      const human = [
        `${ds.sampleName} (${res.apcChannel} -> ${res.peChannel}, ${res.analytes.length} analytes):`,
        ...res.analytes.map(
          (a) =>
            `  ${a.name.padEnd(16)} count=${String(a.count).padStart(5)}  median=${a.peMedian.toFixed(1).padStart(8)}  gMFI=${a.peGMFI.toFixed(1).padStart(8)}  rCV=${a.peRCV.toFixed(1)}%`,
        ),
      ].join('\n');
      emitOutput(parsed, { sampleName: ds.sampleName, ...res }, human);
      return EXIT_OK;
    }

    case 'plot': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto plot <sample.fcs> --x <ch> [--y <ch>] [--format svg|png|pdf|ascii]', EXIT_USAGE);
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag);
      const xChannel = strFlag(flags, 'x') ?? ds.channels[0].name;
      const yChannel = strFlag(flags, 'y');
      const format = strFlag(flags, 'format') ?? 'svg';
      const theme = (strFlag(flags, 'theme') ?? 'light') as 'light' | 'dark';
      const plotType = strFlag(flags, 'plot-type') as 'density' | 'contour' | 'histogram' | undefined;
      const colormap = strFlag(flags, 'colormap') as ColormapName | undefined;
      const gateId = strFlag(flags, 'gate');
      const outPath = strFlag(flags, 'out');

      let mask: Uint8Array | null = null;
      if (gateId) {
        const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
        mask = ev.masks.get(gateId) ?? null;
      }
      const xIdx = resolveChannelIndex(ds, xChannel);
      const xChName = xIdx >= 0 ? ds.channels[xIdx].name : xChannel;
      const xTransform = ws.transforms[xChName] ?? ws.transforms[xChannel];
      const yIdx = yChannel ? resolveChannelIndex(ds, yChannel) : -1;
      const yChName = yChannel && yIdx >= 0 ? ds.channels[yIdx].name : yChannel;
      const yTransform = yChName
        ? ws.transforms[yChName] ?? (yChannel ? ws.transforms[yChannel] : undefined)
        : undefined;

      await maybeSync(parsed, 'plot:focus', {
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        channel: xChannel,
        xChannel,
        yChannel,
      });

      if (format === 'ascii') {
        const ascii = renderAsciiPlot(ds, { xChannel, yChannel, xTransform, yTransform, mask });
        if (outPath) writeCliOutputFile(outPath, ascii);
        emitOutput(parsed, { format: 'ascii', content: ascii }, ascii);
        return EXIT_OK;
      }
      if (format === 'svg') {
        const svg = exportPlotSvg(ds, {
          xChannel,
          yChannel,
          xTransform,
          yTransform,
          theme,
          plotType,
          colormap,
          gates: ws.gates,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, svg);
        emitOutput(parsed, { format: 'svg', outputFile: outPath ?? null, byteLength: svg.length }, outPath ? `Wrote SVG to ${outPath}` : svg);
        return EXIT_OK;
      }
      if (format === 'pdf') {
        const pdf = exportPlotPdf(ds, {
          xChannel,
          yChannel,
          xTransform,
          yTransform,
          theme,
          plotType,
          colormap,
          gates: ws.gates,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, pdf);
        emitOutput(
          parsed,
          { format: 'pdf', outputFile: outPath ?? null, byteLength: pdf.length },
          `Generated PDF (${pdf.length} bytes)${outPath ? ` -> ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }
      if (format === 'png') {
        const png = exportPlotPng(ds, {
          xChannel: xChName,
          yChannel: yChName,
          xTransform,
          yTransform,
          theme,
          colormap,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, png);
        emitOutput(
          parsed,
          { format: 'png', outputFile: outPath ?? null, byteLength: png.length },
          `Generated PNG (${png.length} bytes)${outPath ? ` -> ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }
      throw new CliError(`Unsupported plot format "${format}" (expected svg|png|pdf|ascii)`, EXIT_USAGE);
    }

    case 'convert': {
      const to = strFlag(flags, 'to');
      if (positionals.length === 0 || !to) {
        throw new CliError(
          'Usage: flowcyto convert <input.fcs> --to fcs31|csv|anndata|r-script|wsp|gatingml|acs [--out <path>]',
          EXIT_USAGE,
        );
      }
      const ds = loadDatasetFile(positionals[0]);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const outPath = strFlag(flags, 'out');
      const maxEvents = numFlag(flags, 'max-events');

      if (to === 'fcs31') {
        const bytes = writeFcs(ds, { version: 'FCS3.1' });
        if (outPath) writeCliOutputFile(outPath, bytes);
        emitOutput(parsed, { to, byteLength: bytes.length, outputFile: outPath ?? null }, `Wrote FCS 3.1 (${bytes.length} bytes)`);
        return EXIT_OK;
      }
      if (to === 'csv') {
        const csv = exportEventsCsv(ds, null, maxEvents);
        if (outPath) writeCliOutputFile(outPath, csv);
        emitOutput(parsed, { to, byteLength: csv.length, outputFile: outPath ?? null }, outPath ? `Wrote CSV to ${outPath}` : csv);
        return EXIT_OK;
      }
      if (to === 'anndata') {
        const bundle = exportPythonHandoff(ds, { maxEvents });
        if (outPath) {
          const dir = path.resolve(outPath);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'events.csv'), bundle.eventsCsv, 'utf8');
          fs.writeFileSync(path.join(dir, 'metadata.json'), bundle.metadataJson, 'utf8');
          fs.writeFileSync(path.join(dir, 'export_anndata.py'), bundle.exportAnnDataScript, 'utf8');
          fs.writeFileSync(path.join(dir, 'load_flowkit.py'), bundle.loadFlowKitScript, 'utf8');
        }
        emitOutput(parsed, { to, outputDir: outPath ?? null, files: ['events.csv', 'metadata.json', 'export_anndata.py', 'load_flowkit.py'] }, `Exported Python AnnData/FlowKit bundle${outPath ? ` to ${outPath}` : ''}`);
        return EXIT_OK;
      }
      if (to === 'r-script') {
        const script = exportRFlowCoreScript(ds);
        if (outPath) writeCliOutputFile(outPath, script);
        emitOutput(parsed, { to, outputFile: outPath ?? null, content: script }, outPath ? `Wrote R script to ${outPath}` : script);
        return EXIT_OK;
      }
      if (to === 'wsp') {
        const xml = writeWsp({
          samples: [{ name: ds.sampleName, gates: ws.gates, spillover: ds.spillover, transforms: ws.transforms }],
        });
        if (outPath) writeCliOutputFile(outPath, xml);
        emitOutput(parsed, { to, outputFile: outPath ?? null, byteLength: xml.length }, outPath ? `Wrote .wsp to ${outPath}` : xml);
        return EXIT_OK;
      }
      if (to === 'gatingml') {
        const xml = writeGatingMl(ws.gates, ws.transforms);
        if (outPath) writeCliOutputFile(outPath, xml);
        emitOutput(parsed, { to, outputFile: outPath ?? null, byteLength: xml.length }, outPath ? `Wrote Gating-ML to ${outPath}` : xml);
        return EXIT_OK;
      }
      if (to === 'acs') {
        const acsBytes = writeAcs({
          [ds.sampleName]: writeFcs(ds, { version: 'FCS3.1' }),
          'workspace.flowcyto.json': new TextEncoder().encode(serializeWorkspaceJson(ws)),
        });
        if (outPath) writeCliOutputFile(outPath, acsBytes);
        emitOutput(parsed, { to, byteLength: acsBytes.length, outputFile: outPath ?? null }, `Wrote .acs (${acsBytes.length} bytes)`);
        return EXIT_OK;
      }
      throw new CliError(`Unsupported --to format "${to}"`, EXIT_USAGE);
    }

    case 'migrate': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto migrate <input.wsp|matrix.csv> [--out workspace.flowcyto.json]', EXIT_USAGE);
      }
      const inPath = path.resolve(positionals[0]);
      if (!fs.existsSync(inPath)) {
        throw new CliError(`Input file not found: ${positionals[0]}`, EXIT_ERROR);
      }
      const content = fs.readFileSync(inPath, 'utf8');
      const report = migrateWorkspace({
        fileName: path.basename(inPath),
        content,
        sourceType: strFlag(flags, 'type') as any,
      });
      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), serializeWorkspaceJson(report.workspace), 'utf8');
      }
      emitOutput(
        parsed,
        {
          sourceType: report.sourceType,
          importedGates: report.importedGates,
          importedMatrices: report.importedMatrices,
          importedSamples: report.importedSamples,
          outputFile: outPath ?? null,
          warnings: report.warnings,
        },
        `Migrated ${report.sourceType}: ${report.importedGates} gates, ${report.importedMatrices} matrices${outPath ? ` -> ${outPath}` : ''}`,
      );
      return EXIT_OK;
    }

    case 'diff': {
      if (positionals.length < 2) {
        throw new CliError('Usage: flowcyto diff <a.fcs|a.flowcyto.json> <b.fcs|b.flowcyto.json>', EXIT_USAGE);
      }
      // Git external diff driver invokes 7 args (or 9 args on rename/copy):
      // <path> <old-file> <old-hex> <old-mode> <new-file> <new-hex> <new-mode> [<rename-to> <xfrm>]
      const isGitDriver = positionals.length === 7 || positionals.length === 9;
      const logicalPath = isGitDriver ? positionals[0] : undefined;
      const renamePath = positionals.length === 9 ? positionals[7] : undefined;
      const aPath = isGitDriver ? positionals[1] : positionals[0];
      const bPath = isGitDriver ? positionals[4] : positionals[1];

      const isNullPath = (p: string) => p === '/dev/null' || p.toLowerCase() === 'nul';
      const isWs =
        Boolean(logicalPath && logicalPath.toLowerCase().endsWith('.json')) ||
        Boolean(renamePath && renamePath.toLowerCase().endsWith('.json')) ||
        (aPath.toLowerCase().endsWith('.json') &&
          (bPath.toLowerCase().endsWith('.json') || isNullPath(bPath))) ||
        (bPath.toLowerCase().endsWith('.json') && isNullPath(aPath));
      if (isWs) {
        const readWsOrEmpty = (p: string): FlowCytoWorkspace => {
          if (isNullPath(p)) {
            return createEmptyWorkspace(logicalPath ?? 'empty');
          }
          return parseWorkspaceJson(fs.readFileSync(path.resolve(p), 'utf8'));
        };
        const wsA = readWsOrEmpty(aPath);
        const wsB = readWsOrEmpty(bPath);
        const diff = diffWorkspaces(wsA, wsB);
        emitOutput(
          parsed,
          diff,
          diff.equal
            ? 'Workspaces are semantically identical.'
            : `Workspace diff: +${diff.addedGates.length} gates, -${diff.removedGates.length} gates, ~${diff.modifiedGates.length} modified`,
        );
        return EXIT_OK;
      }
      const loadFcsOrEmpty = (p: string): FcsDataset => {
        if (isNullPath(p)) {
          return {
            version: 'FCS3.1',
            sampleName: logicalPath ?? 'empty',
            modality: 'conventional',
            byteOrder: 'LE',
            dataType: 'F',
            delimiter: '/',
            eventCount: 0,
            channels: [],
            columns: [],
            keywords: {},
          };
        }
        return loadDatasetFile(p);
      };
      const dsA = loadFcsOrEmpty(aPath);
      const dsB = loadFcsOrEmpty(bPath);
      const diff = diffFcsHeaders(dsA, dsB);
      emitOutput(
        parsed,
        diff,
        diff.equal
          ? 'FCS headers are structurally identical.'
          : `FCS diff: eventCountDelta=${diff.eventCountDelta}, changedKeywords=${diff.changedKeywords.length}, spilloverChanged=${diff.spilloverChanged}`,
      );
      return EXIT_OK;
    }

    case 'mcp': {
      const passthrough: string[] = [];
      if (flags.http) passthrough.push('--http');
      if (flags['no-ws']) passthrough.push('--no-ws');
      if (flags['no-fixtures']) passthrough.push('--no-fixtures');
      for (const optFlag of ['port', 'ws-port', 'ws-url', 'workspace-root'] as const) {
        if (Object.prototype.hasOwnProperty.call(flags, optFlag)) {
          const val = flags[optFlag];
          if (val === true || String(val).trim().length === 0) {
            throw new CliError(`--${optFlag} must be a non-empty value`, EXIT_USAGE);
          }
          passthrough.push(`--${optFlag}`, String(val));
        }
      }
      if (Object.prototype.hasOwnProperty.call(flags, 'token')) {
        if (flags.token === true || String(flags.token).trim().length === 0) {
          throw new CliError('--token must be a non-empty value', EXIT_USAGE);
        }
        passthrough.push('--token', String(flags.token));
      }
      await runMcpCli(passthrough);
      return EXIT_OK;
    }

    case 'git-init': {
      const res = runGitInit(positionals[0] ?? process.cwd());
      emitOutput(
        parsed,
        res,
        `Configured FlowCyto Git diff drivers in ${res.dir} (.gitattributes${res.gitConfigUpdated ? ' + .git/config' : ''})`,
      );
      return EXIT_OK;
    }

    case 'init-agent': {
      const res = runInitAgent(positionals[0] ?? process.cwd());
      emitOutput(
        parsed,
        res,
        `Generated ${res.skillPath} and ${res.agentsPath}`,
      );
      return EXIT_OK;
    }

    case 'analyze': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto analyze <files...> [--template <id>] [--min-good 0.85]', EXIT_USAGE);
      }
      const files = positionals.flatMap(listFcsFiles);
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for analyze', EXIT_USAGE);
      }
      const datasets = new Map<string, FcsDataset>();
      for (const fp of files) {
        datasets.set(path.basename(fp), loadDatasetFile(fp));
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const minGood = numFlag(flags, 'min-good', 0.85) ?? 0.85;
      const templateId = strFlag(flags, 'template');
      const chArg = strFlag(flags, 'channels');
      const channels = chArg ? chArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const res = analyzeStudy({
        datasets,
        workspace: ws,
        templateId,
        minGoodFraction: minGood,
        applyToWorkspace: true,
        channels,
      });
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      if (parsed.sync) {
        await maybeSync(parsed, 'workspace:update', {
          tool: 'analyze_study',
          gates: ws.gates,
          workspace: ws,
          gateCount: ws.gates.length,
        });
      }
      emitOutput(
        parsed,
        res,
        [
          `Study Analysis (${res.modality}) · ${res.samples.length} files · ${res.gateCount} gates`,
          ...res.keyFindings.map((f) => `  • ${f}`),
          `Diagnostics: ${res.diagnostics.status.toUpperCase()} (${res.diagnostics.score}/100)`,
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'compare': {
      if (positionals.length < 2) {
        throw new CliError(
          'Usage: flowcyto compare <files...> --workspace <ws.flowcyto.json> [--baseline <name>] [--treatment <name>]',
          EXIT_USAGE,
        );
      }
      const files = positionals.flatMap(listFcsFiles);
      if (files.length < 2) {
        throw new CliError('compare requires at least 2 FCS/LMD files', EXIT_USAGE);
      }
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const loaded = files.map((fp) => {
        let ds = loadDatasetFile(fp);
        const comp = ws.compensationMatrices.at(-1);
        if (comp && ds.modality === 'conventional') {
          ds = applyCompensation(ds, comp);
        } else if (!comp && ds.spillover && ds.modality === 'conventional') {
          ds = applyCompensation(ds, buildCompensationMatrix(ds.spillover));
        }
        return { id: path.basename(fp), dataset: ds };
      });
      if (ws.gates.length === 0) {
        ws.gates = proposeGatingStrategy(loaded[0].dataset, { transforms: ws.transforms }).map((p) => p.gate);
      }
      const basePat = strFlag(flags, 'baseline')?.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
      const treatPat = strFlag(flags, 'treatment')?.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
      let baseline = loaded.slice(0, Math.ceil(loaded.length / 2));
      let treatment = loaded.slice(Math.ceil(loaded.length / 2));
      if (basePat?.length || treatPat?.length) {
        const matchedBase = basePat?.length
          ? loaded.filter((s) => basePat.some((p) => s.id.toLowerCase().includes(p) || s.dataset.sampleName.toLowerCase().includes(p)))
          : loaded.filter((s) => !treatPat!.some((p) => s.id.toLowerCase().includes(p) || s.dataset.sampleName.toLowerCase().includes(p)));
        const matchedTreat = treatPat?.length
          ? loaded.filter((s) => treatPat.some((p) => s.id.toLowerCase().includes(p) || s.dataset.sampleName.toLowerCase().includes(p)))
          : loaded.filter((s) => !matchedBase.includes(s));
        if (matchedBase.length > 0 && matchedTreat.length > 0) {
          baseline = matchedBase;
          treatment = matchedTreat;
        }
      }
      const chArg = strFlag(flags, 'channels');
      const cmp = compareSamples({
        baseline,
        treatment,
        gates: ws.gates,
        transforms: ws.transforms,
        channels: chArg ? chArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        minAbsDeltaPct: numFlag(flags, 'min-delta-pct', 0),
      });
      emitOutput(
        parsed,
        cmp,
        [
          `Cohort Comparison (${baseline.length} baseline vs ${treatment.length} treatment):`,
          ...cmp.topShifts.slice(0, 8).map((r) => `  ${r.gateName}: ${r.baselineMeanPct}% -> ${r.treatmentMeanPct}% (${r.deltaPctParent >= 0 ? '+' : ''}${r.deltaPctParent}%)`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'diagnose': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto diagnose <sample.fcs> [--controls <dir>] [--json]', EXIT_USAGE);
      }
      const ds = loadDatasetFile(positionals[0]);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const diag = diagnosePanel(ds, {
        comp: ws.compensationMatrices.at(-1),
        model: ws.unmixingModels.at(-1),
        transforms: ws.transforms,
      });
      emitOutput(
        parsed,
        diag,
        [
          `Panel Diagnostics: ${diag.sampleName} (${diag.modality}) · ${diag.status.toUpperCase()} (${diag.score}/100)`,
          ...diag.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.channel ? i.channel + ': ' : ''}${i.message}`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'notion': {
      const action = positionals[0];
      if (!action || (action !== 'export' && action !== 'publish')) {
        throw new CliError(
          'Usage: flowcyto notion <export|publish> <sample.fcs...> [--workspace <ws.flowcyto.json>] [--format md|json] [--out <file>] [--parent-page <id> | --database <id> | --append-page <id>]',
          EXIT_USAGE,
        );
      }
      const fileArgs = positionals.slice(1).flatMap(listFcsFiles);
      if (fileArgs.length === 0) {
        throw new CliError('notion command requires at least one FCS/LMD input file', EXIT_USAGE);
      }
      const datasets = new Map<string, FcsDataset>();
      for (const fp of fileArgs) datasets.set(path.basename(fp), loadDatasetFile(fp));
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const analysis = analyzeStudy({ datasets, workspace: ws, applyToWorkspace: true });
      const primaryDs = datasets.get(analysis.primarySampleId)!;
      const comp = ws.compensationMatrices.at(-1);
      const evalDs = comp && primaryDs.modality === 'conventional' ? applyCompensation(primaryDs, comp) : primaryDs;
      const title = strFlag(flags, 'title') ?? `${ws.name || primaryDs.sampleName} · FlowCyto Report`;
      const report: NotionReportInput = {
        title,
        sampleName: primaryDs.sampleName,
        modality: analysis.modality,
        instrument: primaryDs.keywords.$CYT,
        eventCount: primaryDs.eventCount,
        correctionSummary: analysis.compensationApplied ? 'Compensated' : 'Raw acquisition',
        qc: analysis.qc,
        gates: ws.gates,
        stats: analysis.populationStats,
        fmoChecks: analysis.fmoChecks,
        diagnostics: {
          status: analysis.diagnostics.status,
          score: analysis.diagnostics.score,
          issues: analysis.diagnostics.issues,
        },
        comparison: analysis.comparison
          ? {
              baselineNames: analysis.comparison.baselineIds,
              treatmentNames: analysis.comparison.treatmentIds,
              topShifts: analysis.comparison.topShifts.slice(0, 10),
              findings: analysis.comparison.findings,
            }
          : undefined,
        workspace: ws,
        embedUrl: strFlag(flags, 'embed-url'),
        cliCommand: `flowcyto analyze "${primaryDs.sampleName}" --workspace study.flowcyto.json --json`,
        notes: strFlag(flags, 'notes'),
      };

      if (action === 'export') {
        const fmt = (strFlag(flags, 'format') ?? 'md').toLowerCase();
        const outPath = strFlag(flags, 'out');
        if (fmt === 'json') {
          const parentPageId = strFlag(flags, 'parent-page');
          const databaseId = strFlag(flags, 'database');
          const jsonObj =
            parentPageId || databaseId
              ? buildNotionPagePayload(report, { parentPageId, databaseId })
              : { title, report };
          const text = JSON.stringify(jsonObj, null, 2);
          if (outPath) {
            fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
            fs.writeFileSync(path.resolve(outPath), text, 'utf8');
            emitOutput(parsed, { outPath, format: 'json', bytes: Buffer.byteLength(text) }, `Wrote Notion JSON to ${outPath}`);
          } else {
            emitOutput(parsed, jsonObj, text);
          }
        } else {
          const md = exportNotionMarkdown(report);
          if (outPath) {
            fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
            fs.writeFileSync(path.resolve(outPath), md, 'utf8');
            emitOutput(parsed, { outPath, format: 'md', bytes: Buffer.byteLength(md) }, `Wrote Notion Markdown to ${outPath}`);
          } else {
            emitOutput(parsed, { title, markdown: md }, md);
          }
        }
        return EXIT_OK;
      }

      const tokenEnv = strFlag(flags, 'token-env') ?? 'NOTION_TOKEN';
      const token = (process.env[tokenEnv] || process.env.NOTION_TOKEN || process.env.FLOWCYTO_NOTION_TOKEN || '').trim();
      if (!token) {
        throw new CliError(`Missing Notion integration token in $${tokenEnv} / $NOTION_TOKEN`, EXIT_USAGE);
      }
      const plots: NotionPlotAttachment[] = [];
      if (flags.plots) {
        const seen = new Set<string>();
        const ev = evaluateGateDag(evalDs, ws.gates, { transforms: ws.transforms });
        for (const g of ws.gates) {
          if (g.type === 'boolean') continue;
          const xCh = g.xChannel;
          const yCh = 'yChannel' in g ? g.yChannel : undefined;
          const k = `${xCh}|${yCh ?? ''}`;
          if (seen.has(k)) continue;
          seen.add(k);
          plots.push({
            filename: `${g.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'gate'}.png`,
            caption: `${g.name}: ${xCh}${yCh ? ' × ' + yCh : ''}`,
            pngBytes: exportPlotPng(evalDs, {
              xChannel: xCh,
              yChannel: yCh,
              xTransform: ws.transforms[xCh],
              yTransform: yCh ? ws.transforms[yCh] : undefined,
              mask: g.parentId ? ev.masks.get(g.parentId) ?? null : null,
            }),
          });
          if (plots.length >= 4) break;
        }
      }
      const pubRes = await publishReportToNotion(report, {
        token,
        parentPageId: strFlag(flags, 'parent-page'),
        databaseId: strFlag(flags, 'database'),
        appendToPageId: strFlag(flags, 'append-page'),
        plots,
      });
      emitOutput(
        parsed,
        pubRes,
        `Published Notion page ${pubRes.pageId}${pubRes.url ? ' (' + pubRes.url + ')' : ''} (${pubRes.blocksSent} blocks, ${pubRes.uploadedImages} PNG plots)`,
      );
      return EXIT_OK;
    }

    case 'schema': {
      const targetTool = positionals[0];
      const allSchemas = Object.fromEntries(
        CYTO_TOOL_NAMES.map((name: CytoToolName) => [
          name,
          {
            description: CYTO_TOOLS[name].description,
            inputKeys: Object.keys((CYTO_TOOLS[name].inputSchema as { shape?: Record<string, unknown> }).shape ?? {}),
          },
        ]),
      );
      if (targetTool) {
        if (!Object.prototype.hasOwnProperty.call(allSchemas, targetTool)) {
          throw new CliError(`Unknown tool "${targetTool}". Available: ${CYTO_TOOL_NAMES.join(', ')}`, EXIT_USAGE);
        }
        const entry = { name: targetTool, ...allSchemas[targetTool] };
        emitOutput(parsed, entry, JSON.stringify(entry, null, 2));
        return EXIT_OK;
      }
      const payload = { version: '0.1.3', coreTools: allSchemas, cliCommands: ['inspect', 'qc', 'compensate', 'unmix', 'gate', 'analyze', 'compare', 'diagnose', 'notion', 'schema', 'apply-template', 'stats', 'dimred', 'cell-cycle', 'proliferation', 'bead-assay', 'plot', 'convert', 'migrate', 'diff', 'mcp', 'git-init', 'init-agent', 'install-agent'] };
      emitOutput(parsed, payload, JSON.stringify(payload, null, 2));
      return EXIT_OK;
    }

    case 'install-agent': {
      const targetArg = strFlag(flags, 'target') ?? 'all';
      const targets: AgentTarget[] =
        targetArg === 'all'
          ? [...ALL_AGENT_TARGETS]
          : targetArg
              .split(',')
              .map((t) => t.trim())
              .map((t) => {
                if (!ALL_AGENT_TARGETS.includes(t as AgentTarget)) {
                  throw new CliError(
                    `Unknown --target "${t}". Valid: ${ALL_AGENT_TARGETS.join(', ')}, all`,
                    EXIT_USAGE,
                  );
                }
                return t as AgentTarget;
              });
      const results = installAgentConfigs({
        targets,
        dryRun: Boolean(flags['dry-run']),
        configDir: strFlag(flags, 'config-dir'),
      });
      emitOutput(
        parsed,
        { dryRun: Boolean(flags['dry-run']), results },
        results
          .map(
            (r) =>
              `[${r.action}] ${r.target}: ${r.configPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}`,
          )
          .join('\n'),
      );
      return EXIT_OK;
    }

    default:
      throw new CliError(`Unknown command "${command}". Run "flowcyto --help" for usage.`, EXIT_USAGE);
  }
}
