import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import {
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  CYTO_TOOLS,
  evaluateGateDag,
  executeCytoTool,
  parseFcs,
  parseLmd,
  parseWorkspaceJson,
  serializeWorkspaceJson,
  type ColormapName,
  type CytoToolContext,
  type CytoToolName,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import {
  BUILTIN_FLUOROPHORES,
  BUILTIN_GATING_TEMPLATES,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { exportPlotPng } from './png.js';
import {
  hasDuplicateOriginHeader,
  isAllowedHost,
  isAllowedOrigin,
  resolveSafeWorkspacePath,
  SecurityError,
  verifyBearerToken,
} from './security.js';
import {
  type WsBridgeBroadcaster,
  type WsBridgeEventType,
} from './ws-bridge.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpServerOptions {
  workspaceRoot?: string;
  wsBridge?: WsBridgeBroadcaster;
  preloadStarterFixture?: boolean;
}

export type WorkspaceMcpToolName =
  | 'list_files'
  | 'load_folder'
  | 'load_workspace'
  | 'save_workspace';

export type AllMcpToolName = CytoToolName | WorkspaceMcpToolName;

export const WORKSPACE_TOOL_NAMES: readonly WorkspaceMcpToolName[] = [
  'list_files',
  'load_folder',
  'load_workspace',
  'save_workspace',
] as const;

export const ALL_MCP_TOOL_NAMES: readonly AllMcpToolName[] = [
  ...CYTO_TOOL_NAMES,
  ...WORKSPACE_TOOL_NAMES,
];

const WORKSPACE_TOOL_DESCRIPTIONS: Record<WorkspaceMcpToolName, string> = {
  list_files:
    'List cytometry files (.fcs, .lmd, .acs, .wsp, .flowcyto.json) inside the workspace root safely.',
  load_folder:
    'Load all .fcs and .lmd files from a workspace directory into the active MCP session and emit sample:load events.',
  load_workspace:
    'Load a .flowcyto.json workspace file from inside the workspace root into the active MCP session.',
  save_workspace:
    'Atomically persist the active MCP session workspace to a .flowcyto.json file inside the workspace root.',
};

const WORKSPACE_TOOL_SCHEMAS: Record<WorkspaceMcpToolName, Record<string, unknown>> = {
  list_files: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Optional relative subdirectory inside workspace root (defaults to ".")' },
      recursive: { type: 'boolean', description: 'Whether to scan subdirectories recursively (default true)' },
    },
  },
  load_folder: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Relative subdirectory inside workspace root containing .fcs/.lmd files (defaults to ".")' },
      recursive: { type: 'boolean', description: 'Whether to scan nested subdirectories (default false)' },
    },
  },
  load_workspace: {
    type: 'object',
    properties: {
      filePath: { type: 'string', description: 'Workspace-contained path to a .flowcyto.json file' },
    },
    required: ['filePath'],
  },
  save_workspace: {
    type: 'object',
    properties: {
      filePath: { type: 'string', description: 'Workspace-contained destination path ending in .flowcyto.json or .json' },
    },
    required: ['filePath'],
  },
};

const TOOL_JSON_SCHEMAS: Record<CytoToolName, Record<string, unknown>> = {
  inspect: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Loaded sample ID or safe relative FCS path' },
      filePath: { type: 'string', description: 'Optional FCS/LMD file path inside workspace root' },
      includeKeywords: { type: 'boolean' },
      asciiPlot: {
        type: 'object',
        properties: { xChannel: { type: 'string' }, yChannel: { type: 'string' } },
        required: ['xChannel'],
      },
    },
  },
  qc: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      minGoodFraction: { type: 'number', minimum: 0, maximum: 1 },
      flowRateZThreshold: { type: 'number' },
      signalDriftZThreshold: { type: 'number' },
      numBins: { type: 'integer' },
      checkMargins: { type: 'boolean' },
    },
  },
  compensate: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      unstainedId: { type: 'string' },
      singleStainMap: { type: 'object', additionalProperties: { type: 'string' } },
      useEmbeddedSpillover: { type: 'boolean' },
      outputSampleId: { type: 'string' },
    },
  },
  unmix: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      unstainedId: { type: 'string' },
      singleStainMap: { type: 'object', additionalProperties: { type: 'string' } },
      detectors: { type: 'array', items: { type: 'string' } },
      method: { type: 'string', enum: ['ols', 'wls', 'nnls'] },
      includeAutofluorescence: { type: 'boolean' },
      outputSampleId: { type: 'string' },
    },
    required: ['singleStainMap'],
  },
  gate: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      action: { type: 'string', enum: ['add', 'update', 'remove', 'evaluate', 'check_fmo'] },
      gate: { type: 'object' },
      gateId: { type: 'string' },
      fmoSampleId: { type: 'string' },
      maxFmoLeakagePct: { type: 'number' },
    },
    required: ['action'],
  },
  propose_gates: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      applyToWorkspace: { type: 'boolean' },
    },
  },
  apply_template: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      templateId: { type: 'string' },
      applyToWorkspace: { type: 'boolean' },
    },
    required: ['templateId'],
  },
  stats: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      channels: { type: 'array', items: { type: 'string' } },
      format: { type: 'string', enum: ['json', 'csv', 'tsv', 'prism'] },
    },
  },
  dimred: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      method: { type: 'string', enum: ['pca', 'umap', 'flowsom', 'leiden'] },
      channels: { type: 'array', items: { type: 'string' } },
      maxEvents: { type: 'integer' },
      gateId: { type: 'string' },
      seed: { type: 'integer' },
      metaClusters: { type: 'integer' },
    },
    required: ['method'],
  },
  cell_cycle: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      dnaChannel: { type: 'string' },
      gateId: { type: 'string' },
    },
  },
  proliferation: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      dyeChannel: { type: 'string' },
      maxGenerations: { type: 'integer' },
      undividedPeak: { type: 'number' },
      gateId: { type: 'string' },
    },
  },
  bead_assay: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      apcChannel: { type: 'string' },
      peChannel: { type: 'string' },
      analyteCount: { type: 'integer' },
      analyteNames: { type: 'array', items: { type: 'string' } },
    },
  },
  plot: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      xChannel: { type: 'string' },
      yChannel: { type: 'string' },
      format: { type: 'string', enum: ['svg', 'pdf', 'png', 'ascii'] },
      plotType: { type: 'string', enum: ['density', 'contour', 'histogram'] },
      theme: { type: 'string', enum: ['light', 'dark'] },
      colormap: { type: 'string', enum: ['viridis', 'turbo', 'plasma', 'magma', 'jet'] },
      gateId: { type: 'string' },
      outPath: {
        type: 'string',
        description: 'Optional workspace-contained path to write plot directly to disk and return { outPath, bytes }',
      },
    },
    required: ['xChannel'],
  },
  convert: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      to: { type: 'string', enum: ['fcs31', 'csv', 'anndata', 'r-script', 'wsp', 'gatingml', 'acs'] },
      maxEvents: { type: 'integer' },
      outPath: {
        type: 'string',
        description: 'Optional workspace-contained path to write converted output directly to disk and return { outPath, bytes }',
      },
    },
    required: ['to'],
  },
  migrate: {
    type: 'object',
    properties: {
      sourceType: {
        type: 'string',
        enum: ['wsp', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'],
      },
      fileName: { type: 'string' },
      filePath: { type: 'string' },
      content: { type: 'string' },
      applyToWorkspace: { type: 'boolean' },
    },
  },
  diff: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['fcs', 'workspace'] },
      leftId: { type: 'string' },
      rightId: { type: 'string' },
    },
    required: ['kind', 'leftId', 'rightId'],
  },
};

export const MCP_RESOURCES = [
  {
    uri: 'flowcyto://workspace/current',
    name: 'Current FlowCyto Workspace',
    description: 'Active .flowcyto.json workspace state (samples, gates, matrices, transforms, provenance)',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://fixtures/list',
    name: 'Built-in Synthetic Fixtures',
    description: 'Available deterministic multi-modality FCS fixture bundles',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://fluorophores',
    name: 'Fluorophore Spectra Database',
    description: 'Curated excitation/emission spectra and stain indices',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://templates',
    name: 'Gating Template Packs',
    description: 'Built-in hierarchical immunophenotyping, spectral, CyTOF, cell cycle, CFSE, and bead templates',
    mimeType: 'application/json',
  },
] as const;

export const MCP_PROMPTS = [
  {
    name: 'analyze-pbmc-folder',
    description: 'End-to-end PBMC QC, compensation, gating proposal, FMO check, and population statistics workflow',
    arguments: [{ name: 'folder', description: 'Relative workspace folder containing FCS files', required: false }],
  },
  {
    name: 'spectral-unmixing-workflow',
    description: 'Full-spectrum reference extraction with Autofluorescence endmember and OLS/NNLS unmixing audit',
    arguments: [{ name: 'method', description: 'Unmixing solver (ols or nnls)', required: false }],
  },
  {
    name: 'fmo-gating-audit',
    description: 'Validate fluorescence gate boundaries against FMO controls (<= 1% leakage threshold)',
    arguments: [{ name: 'channel', description: 'Target channel to audit', required: false }],
  },
] as const;

function sanitizeForJson(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return {
      encoding: 'base64',
      byteLength: value.byteLength,
      base64: Buffer.from(value).toString('base64'),
    };
  }
  if (Array.isArray(value)) return value.map(sanitizeForJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeForJson(v);
    }
    return out;
  }
  return value;
}

function isWorkspaceTool(name: string): name is WorkspaceMcpToolName {
  return (WORKSPACE_TOOL_NAMES as readonly string[]).includes(name);
}

function isSupportedWorkspaceFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.fcs') ||
    lower.endsWith('.lmd') ||
    lower.endsWith('.acs') ||
    lower.endsWith('.wsp') ||
    lower.endsWith('.flowcyto.json')
  );
}

const MAX_FCS_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_WORKSPACE_SCAN_FILES = 500;

const ALLOWED_PLOT_OUT_EXTS = new Set(['.svg', '.pdf', '.png', '.txt']);
const ALLOWED_CONVERT_OUT_EXTS = new Set([
  '.fcs',
  '.csv',
  '.tsv',
  '.wsp',
  '.xml',
  '.gatingml',
  '.acs',
  '.py',
  '.r',
  '.json',
]);
const ALLOWED_MIGRATE_IN_EXTS = new Set([
  '.wsp',
  '.xml',
  '.gatingml',
  '.mtx',
  '.csv',
  '.tsv',
  '.txt',
  '.json',
  '.acs',
]);

function assertSafeOutputTarget(
  toolName: 'plot' | 'convert',
  relOut: string,
  convertTarget?: string,
): void {
  const segments = relOut.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg.startsWith('.'))) {
    throw new SecurityError(
      `Refusing to write to hidden or dot-prefixed path: "${relOut}"`,
      403,
    );
  }
  const lower = relOut.toLowerCase();
  const ext = path.extname(lower);
  if (toolName === 'plot') {
    if (!ALLOWED_PLOT_OUT_EXTS.has(ext)) {
      throw new SecurityError(
        `Disallowed plot output extension "${ext || '(none)'}"; allowed: .svg, .pdf, .png, .txt`,
        400,
      );
    }
    return;
  }
  if (convertTarget === 'anndata' && ext === '') {
    return;
  }
  if (!ALLOWED_CONVERT_OUT_EXTS.has(ext) && !lower.endsWith('.flowcyto.json')) {
    throw new SecurityError(
      `Disallowed convert output extension "${ext || '(none)'}" for outPath "${relOut}"`,
      400,
    );
  }
}

function assertFileSizeWithin(safePath: string, maxBytes: number, label: string): void {
  const st = fs.statSync(safePath);
  if (!st.isFile()) {
    throw new SecurityError(`Expected a regular file for ${label}`, 400);
  }
  if (st.size > maxBytes) {
    throw new SecurityError(
      `${label} exceeds maximum allowed size (${st.size} > ${maxBytes} bytes)`,
      413,
    );
  }
}

function writeFileAtomic(targetPath: string, data: string | Uint8Array): number {
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    if (typeof data === 'string') {
      fs.writeFileSync(tmpPath, data, 'utf8');
      fs.renameSync(tmpPath, targetPath);
      return Buffer.byteLength(data, 'utf8');
    }
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
    return data.byteLength;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export class FlowCytoMcpEngine {
  readonly workspaceRoot: string;
  readonly context: CytoToolContext;
  readonly wsBridge?: WsBridgeBroadcaster;
  private readonly samplePaths = new Map<string, string>();

  constructor(options: McpServerOptions = {}) {
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
    this.wsBridge = options.wsBridge;
    this.context = {
      datasets: new Map<string, FcsDataset>(),
      workspace: createEmptyWorkspace('FlowCyto MCP Session'),
    };

    const envNoFixtures =
      process.env.FLOWCYTO_NO_FIXTURES === '1' || process.env.FLOWCYTO_NO_FIXTURES === 'true';
    const shouldPreload =
      options.preloadStarterFixture !== undefined ? options.preloadStarterFixture : !envNoFixtures;

    if (shouldPreload) {
      const pbmc = generatePbmcStarterBundle(1500);
      const healthy = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
      const stim = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
      const fmo = parseFcs(pbmc.files['FMO_CCR7_BV605.fcs']);
      this.context.datasets.set('PBMC_Healthy_Donor1.fcs', healthy);
      this.context.datasets.set('PBMC_Stimulated_Donor1.fcs', stim);
      this.context.datasets.set('FMO_CCR7_BV605.fcs', fmo);
      this.context.activeSampleId = 'PBMC_Healthy_Donor1.fcs';
      this.context.workspace.samples = [
        {
          id: 'PBMC_Healthy_Donor1.fcs',
          name: 'PBMC_Healthy_Donor1.fcs',
          groupId: 'all_samples',
          modality: healthy.modality,
          role: 'sample',
          eventCount: healthy.eventCount,
        },
        {
          id: 'PBMC_Stimulated_Donor1.fcs',
          name: 'PBMC_Stimulated_Donor1.fcs',
          groupId: 'all_samples',
          modality: stim.modality,
          role: 'sample',
          eventCount: stim.eventCount,
        },
        {
          id: 'FMO_CCR7_BV605.fcs',
          name: 'FMO_CCR7_BV605.fcs',
          groupId: 'all_samples',
          modality: fmo.modality,
          role: 'fmo',
          eventCount: fmo.eventCount,
        },
      ];
    }
  }

  private canonicalRoot(): string {
    return fs.existsSync(this.workspaceRoot)
      ? fs.realpathSync(this.workspaceRoot)
      : path.resolve(this.workspaceRoot);
  }

  private toRelativePath(safeAbsPath: string): string {
    return path.relative(this.canonicalRoot(), safeAbsPath).replace(/\\/g, '/');
  }

  private loadFileIntoContext(userPath: string, options: { setActive?: boolean } = {}): string {
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, userPath);
    if (!/\.(fcs|lmd)$/i.test(safePath)) {
      throw new SecurityError(
        `Unsupported cytometry file extension for "${path.basename(safePath)}"; expected .fcs or .lmd`,
        400,
      );
    }
    assertFileSizeWithin(safePath, MAX_FCS_FILE_BYTES, 'FCS/LMD dataset');
    const bytes = new Uint8Array(fs.readFileSync(safePath));
    const ds = safePath.toLowerCase().endsWith('.lmd') ? parseLmd(bytes).primary : parseFcs(bytes);
    const key = path.basename(safePath);
    const relPath = this.toRelativePath(safePath);
    this.context.datasets.set(key, ds);
    this.samplePaths.set(key, relPath);
    if (options.setActive !== false) {
      this.context.activeSampleId = key;
    }
    if (!this.context.workspace.samples.some((s) => s.id === key)) {
      this.context.workspace.samples.push({
        id: key,
        name: ds.sampleName,
        filePath: relPath,
        groupId: 'all_samples',
        modality: ds.modality,
        eventCount: ds.eventCount,
      });
    }
    this.emitWs('sample:load', {
      sampleId: key,
      sampleName: ds.sampleName,
      samplePath: safePath,
      relativePath: relPath,
      eventCount: ds.eventCount,
      modality: ds.modality,
      channels: ds.channels.map((c) => ({ name: c.name, stain: c.stain })),
    });
    return key;
  }

  private maybeAutoLoadSampleRef(val: string, options: { setActive?: boolean } = {}): string {
    if (this.context.datasets.has(val)) return val;
    if (val.includes('/') || val.includes('\\') || val.includes('..')) {
      return this.loadFileIntoContext(val, options);
    }
    // Also auto-load bare filenames (e.g. "unstained.fcs") if present inside workspaceRoot
    try {
      const candidate = resolveSafeWorkspacePath(this.workspaceRoot, val);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return this.loadFileIntoContext(val, options);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    return val;
  }

  private listWorkspaceFiles(
    dirArg: string | undefined,
    recursive: boolean,
    filterFn: (fileName: string) => boolean,
  ): Array<{ path: string; name: string; extension: string; sizeBytes: number }> {
    const startDir =
      dirArg && dirArg.trim().length > 0 && dirArg.trim() !== '.'
        ? resolveSafeWorkspacePath(this.workspaceRoot, dirArg)
        : this.canonicalRoot();
    if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
      throw new Error(`Directory not found: "${dirArg ?? '.'}"`);
    }

    const rootCanon = this.canonicalRoot();
    const isInside = (p: string) => p === rootCanon || p.startsWith(rootCanon + path.sep);
    const visited = new Set<string>();
    const results: Array<{ path: string; name: string; extension: string; sizeBytes: number }> = [];

    const walk = (curDir: string) => {
      let canonDir: string;
      try {
        canonDir = fs.realpathSync(curDir);
      } catch {
        return;
      }
      if (!isInside(canonDir) || visited.has(canonDir)) return;
      visited.add(canonDir);

      for (const entry of fs.readdirSync(canonDir, { withFileTypes: true })) {
        if (results.length >= MAX_WORKSPACE_SCAN_FILES) break;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(canonDir, entry.name);
        let realFull: string;
        try {
          realFull = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!isInside(realFull)) continue;
        const st = fs.statSync(realFull);
        if (st.isDirectory()) {
          if (recursive) walk(realFull);
        } else if (st.isFile() && filterFn(entry.name)) {
          const lower = entry.name.toLowerCase();
          const ext = lower.endsWith('.flowcyto.json')
            ? 'flowcyto.json'
            : path.extname(lower).replace(/^\./, '');
          results.push({
            path: path.relative(rootCanon, realFull).replace(/\\/g, '/'),
            name: entry.name,
            extension: ext,
            sizeBytes: st.size,
          });
        }
      }
    };

    walk(startDir);
    results.sort((a, b) => a.path.localeCompare(b.path));
    return results;
  }

  private executeWorkspaceTool(
    toolName: WorkspaceMcpToolName,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (toolName === 'list_files') {
      const dir = typeof args.dir === 'string' ? args.dir : '.';
      const recursive = args.recursive !== false;
      const files = this.listWorkspaceFiles(dir, recursive, isSupportedWorkspaceFile);
      return {
        workspaceRoot: this.workspaceRoot,
        directory: dir,
        count: files.length,
        files,
      };
    }

    if (toolName === 'load_folder') {
      const dir = typeof args.dir === 'string' ? args.dir : '.';
      const recursive = args.recursive === true;
      const files = this.listWorkspaceFiles(dir, recursive, (name) =>
        /\.(fcs|lmd)$/i.test(name),
      );
      const samples: Array<{
        sampleId: string;
        sampleName: string;
        samplePath: string;
        eventCount: number;
        modality: string;
      }> = [];
      for (const f of files) {
        const key = this.loadFileIntoContext(f.path);
        const ds = this.context.datasets.get(key)!;
        samples.push({
          sampleId: key,
          sampleName: ds.sampleName,
          samplePath: f.path,
          eventCount: ds.eventCount,
          modality: ds.modality,
        });
      }
      return {
        directory: dir,
        loadedCount: samples.length,
        activeSampleId: this.context.activeSampleId ?? null,
        samples,
      };
    }

    if (toolName === 'load_workspace') {
      const filePath = typeof args.filePath === 'string' ? args.filePath : '';
      if (!filePath) throw new Error('load_workspace requires filePath');
      const lower = filePath.toLowerCase();
      if (!lower.endsWith('.flowcyto.json') && !lower.endsWith('.json')) {
        throw new SecurityError('load_workspace requires a .flowcyto.json or .json file', 400);
      }
      const safePath = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
      assertFileSizeWithin(safePath, MAX_TEXT_FILE_BYTES, 'Workspace JSON');
      const raw = fs.readFileSync(safePath, 'utf8');
      const ws = parseWorkspaceJson(raw);
      this.context.workspace = ws;
      const relPath = this.toRelativePath(safePath);
      const wsDir = path.dirname(safePath);
      const reloadedSamples: string[] = [];
      const warnings: string[] = [];
      for (const sample of ws.samples) {
        if (!sample.filePath) continue;
        const candidates = path.isAbsolute(sample.filePath)
          ? [sample.filePath]
          : [sample.filePath, path.relative(this.canonicalRoot(), path.resolve(wsDir, sample.filePath))];
        let loaded = false;
        for (const cand of candidates) {
          try {
            const resolved = resolveSafeWorkspacePath(this.workspaceRoot, cand);
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
            assertFileSizeWithin(resolved, MAX_FCS_FILE_BYTES, 'FCS/LMD dataset');
            const bytes = new Uint8Array(fs.readFileSync(resolved));
            const ds = resolved.toLowerCase().endsWith('.lmd') ? parseLmd(bytes).primary : parseFcs(bytes);
            const sampleKey = sample.id || path.basename(resolved);
            this.context.datasets.set(sampleKey, ds);
            this.samplePaths.set(sampleKey, this.toRelativePath(resolved));
            if (!this.context.activeSampleId) this.context.activeSampleId = sampleKey;
            reloadedSamples.push(sampleKey);
            loaded = true;
            break;
          } catch {
            // Try next candidate or warn below
          }
        }
        if (!loaded) {
          warnings.push(`Referenced sample file not found in workspace: "${sample.filePath}"`);
        }
      }
      if (reloadedSamples.length > 0) {
        this.context.activeSampleId = reloadedSamples[0];
      }
      this.emitWs('workspace:update', {
        tool: 'load_workspace',
        filePath: relPath,
        gates: ws.gates,
        workspace: ws,
      });
      return {
        filePath: relPath,
        name: ws.name,
        gateCount: ws.gates.length,
        sampleCount: ws.samples.length,
        reloadedSampleCount: reloadedSamples.length,
        reloadedSamples,
        warnings,
        compensationMatrixCount: ws.compensationMatrices.length,
        unmixingModelCount: ws.unmixingModels.length,
        workspace: ws,
      };
    }

    // save_workspace
    const filePath = typeof args.filePath === 'string' ? args.filePath : '';
    if (!filePath) throw new Error('save_workspace requires filePath');
    const lower = filePath.toLowerCase();
    if (!lower.endsWith('.flowcyto.json') && !lower.endsWith('.json')) {
      throw new SecurityError('save_workspace path must end with .flowcyto.json or .json', 400);
    }
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
    this.context.workspace.updatedAt = new Date().toISOString();
    const serialized = serializeWorkspaceJson(this.context.workspace);
    const bytes = writeFileAtomic(safePath, serialized);
    const relPath = this.toRelativePath(safePath);
    return {
      filePath: relPath,
      outPath: relPath,
      bytes,
      gateCount: this.context.workspace.gates.length,
      sampleCount: this.context.workspace.samples.length,
    };
  }

  private emitWs(type: WsBridgeEventType, payload: unknown): void {
    if (!this.wsBridge) return;
    this.wsBridge.broadcast({ type, payload });
  }

  private resolveSampleMeta(sampleIdArg?: unknown): {
    sampleId?: string;
    sampleName?: string;
    samplePath?: string;
  } {
    const key =
      typeof sampleIdArg === 'string' && sampleIdArg.length > 0
        ? sampleIdArg
        : this.context.activeSampleId ?? this.context.datasets.keys().next().value;
    if (!key) return {};
    const ds = this.context.datasets.get(key);
    const wsSample = this.context.workspace.samples.find(
      (s) => s.id === key || s.name === key || (ds && s.name === ds.sampleName),
    );
    return {
      sampleId: key,
      sampleName: ds?.sampleName ?? wsSample?.name ?? key,
      samplePath: this.samplePaths.get(key) ?? wsSample?.filePath,
    };
  }

  handleRequest(req: unknown): JsonRpcResponse | null {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC object' },
      };
    }
    const rpc = req as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
    const id = rpc.id ?? null;

    if (typeof rpc.method !== 'string' || rpc.method.length === 0) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // JSON-RPC 2.0 notifications (omitted `id`) must never receive a response.
    if (!hasId || rpc.method === 'notifications/initialized' || rpc.method === 'initialized') {
      return null;
    }

    try {
      switch (rpc.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: 'flowcyto-mcp',
                version: '0.1.1',
              },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                ...CYTO_TOOL_NAMES.map((name) => ({
                  name,
                  description: CYTO_TOOLS[name].description,
                  inputSchema: TOOL_JSON_SCHEMAS[name],
                })),
                ...WORKSPACE_TOOL_NAMES.map((name) => ({
                  name,
                  description: WORKSPACE_TOOL_DESCRIPTIONS[name],
                  inputSchema: WORKSPACE_TOOL_SCHEMAS[name],
                })),
              ],
            },
          };

        case 'tools/call': {
          const params = rpc.params ?? {};
          const rawName = String(params.name ?? '');
          const args = { ...((params.arguments as Record<string, unknown>) ?? {}) };

          // Handle MCP workspace lifecycle tools first
          if (isWorkspaceTool(rawName)) {
            const wsRes = this.executeWorkspaceTool(rawName, args);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(wsRes, null, 2) }],
                structuredContent: wsRes,
                isError: false,
              },
            };
          }

          const toolName = rawName as CytoToolName;
          if (!CYTO_TOOL_NAMES.includes(toolName)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: "${rawName}"` },
            };
          }

          // Extract optional outPath for convert/plot before calling cyto-core
          const outPath =
            (toolName === 'convert' || toolName === 'plot') &&
            typeof args.outPath === 'string' &&
            args.outPath.length > 0
              ? args.outPath
              : undefined;
          if (outPath !== undefined) {
            delete args.outPath;
          }

          // Support `unstained` alias alongside `unstainedId` for compensate/unmix
          if (
            (toolName === 'compensate' || toolName === 'unmix') &&
            typeof args.unstained === 'string' &&
            args.unstained.length > 0 &&
            !args.unstainedId
          ) {
            args.unstainedId = args.unstained;
            delete args.unstained;
          }

          let filePathJustLoaded = false;
          // Safe filePath loading with strict workspace path containment
          if (typeof args.filePath === 'string' && args.filePath.length > 0) {
            if (toolName === 'migrate') {
              const safePath = resolveSafeWorkspacePath(this.workspaceRoot, args.filePath);
              const ext = path.extname(safePath.toLowerCase());
              if (!ALLOWED_MIGRATE_IN_EXTS.has(ext) && !safePath.toLowerCase().endsWith('.flowcyto.json')) {
                throw new SecurityError(
                  `Disallowed migrate file extension "${ext || '(none)'}"`,
                  400,
                );
              }
              assertFileSizeWithin(safePath, MAX_TEXT_FILE_BYTES, 'Migration artifact');
              args.content = fs.readFileSync(safePath, 'utf8');
              args.fileName = args.fileName ?? path.basename(safePath);
            } else {
              const loadedId = this.loadFileIntoContext(args.filePath);
              args.sampleId = loadedId;
              filePathJustLoaded = true;
            }
            delete args.filePath;
          }

          if (toolName === 'diff' && args.kind === 'workspace') {
            for (const [idField, wsField] of [
              ['leftId', 'leftWorkspace'],
              ['rightId', 'rightWorkspace'],
            ] as const) {
              const ref = args[idField];
              if (!args[wsField] && typeof ref === 'string' && ref.length > 0) {
                if (ref === 'current' || ref === 'workspace://current') {
                  args[wsField] = this.context.workspace;
                } else {
                  const safeWsPath = resolveSafeWorkspacePath(this.workspaceRoot, ref);
                  const lowerRef = safeWsPath.toLowerCase();
                  if (!lowerRef.endsWith('.flowcyto.json') && !lowerRef.endsWith('.json')) {
                    throw new SecurityError(
                      `Workspace diff requires .flowcyto.json or .json files; got "${ref}"`,
                      400,
                    );
                  }
                  assertFileSizeWithin(safeWsPath, MAX_TEXT_FILE_BYTES, 'Workspace JSON');
                  args[wsField] = parseWorkspaceJson(fs.readFileSync(safeWsPath, 'utf8'));
                }
              }
            }
          } else {
            // Reject path-traversal attempts & auto-load workspace-contained files in sample ref fields
            for (const field of ['sampleId', 'leftId', 'rightId'] as const) {
              const val = args[field];
              if (typeof val === 'string' && val.length > 0) {
                args[field] = this.maybeAutoLoadSampleRef(val, { setActive: field === 'sampleId' });
              }
            }
            for (const field of ['fmoSampleId', 'unstainedId'] as const) {
              const val = args[field];
              if (typeof val === 'string' && val.length > 0) {
                args[field] = this.maybeAutoLoadSampleRef(val, { setActive: false });
              }
            }
          }

          // Auto-load singleStainMap file paths for compensate & unmix without mutating activeSampleId
          if (
            (toolName === 'compensate' || toolName === 'unmix') &&
            args.singleStainMap &&
            typeof args.singleStainMap === 'object' &&
            !Array.isArray(args.singleStainMap)
          ) {
            const resolvedMap: Record<string, string> = Object.create(null);
            for (const [ch, refVal] of Object.entries(
              args.singleStainMap as Record<string, unknown>,
            )) {
              if (ch === '__proto__' || ch === 'constructor' || ch === 'prototype') continue;
              if (typeof refVal === 'string' && refVal.length > 0) {
                resolvedMap[ch] = this.maybeAutoLoadSampleRef(refVal, { setActive: false });
              }
            }
            args.singleStainMap = resolvedMap;
          }

          let rawResult: any;
          if (toolName === 'plot' && args.format === 'png') {
            const meta = this.resolveSampleMeta(args.sampleId);
            const ds = meta.sampleId ? this.context.datasets.get(meta.sampleId) : undefined;
            if (!ds) throw new Error('No dataset loaded in FlowCyto context');
            let mask: Uint8Array | null = null;
            if (typeof args.gateId === 'string' && args.gateId.length > 0) {
              const ev = evaluateGateDag(ds, this.context.workspace.gates, {
                transforms: this.context.workspace.transforms,
              });
              mask = ev.masks.get(args.gateId) ?? null;
            }
            const bytes = exportPlotPng(ds, {
              xChannel: String(args.xChannel),
              yChannel: typeof args.yChannel === 'string' ? args.yChannel : undefined,
              theme: args.theme === 'dark' ? 'dark' : 'light',
              colormap: typeof args.colormap === 'string' ? (args.colormap as ColormapName) : undefined,
              mask,
            });
            rawResult = { format: 'png', byteLength: bytes.length, bytes };
          } else {
            rawResult = executeCytoTool(toolName, args, this.context);
          }

          // If outPath was supplied on convert/plot, write directly inside workspaceRoot to avoid inline base64
          let safeResult: unknown;
          if (outPath !== undefined) {
            const safeOut = resolveSafeWorkspacePath(this.workspaceRoot, outPath);
            const relOut = this.toRelativePath(safeOut);
            assertSafeOutputTarget(
              toolName as 'plot' | 'convert',
              relOut,
              typeof args.to === 'string' ? args.to : undefined,
            );
            let writtenBytes = 0;
            if (rawResult && rawResult.bytes instanceof Uint8Array) {
              writtenBytes = writeFileAtomic(safeOut, rawResult.bytes);
            } else if (rawResult && typeof rawResult.content === 'string') {
              writtenBytes = writeFileAtomic(safeOut, rawResult.content);
            } else if (rawResult && rawResult.bundle && typeof rawResult.bundle === 'object') {
              const bundle = rawResult.bundle as {
                eventsCsv: string;
                metadataJson: string;
                exportAnnDataScript: string;
                loadFlowKitScript: string;
              };
              if (safeOut.toLowerCase().endsWith('.json')) {
                writtenBytes = writeFileAtomic(safeOut, JSON.stringify(bundle, null, 2));
              } else {
                fs.mkdirSync(safeOut, { recursive: true });
                writtenBytes += writeFileAtomic(path.join(safeOut, 'events.csv'), bundle.eventsCsv);
                writtenBytes += writeFileAtomic(path.join(safeOut, 'metadata.json'), bundle.metadataJson);
                writtenBytes += writeFileAtomic(
                  path.join(safeOut, 'export_anndata.py'),
                  bundle.exportAnnDataScript,
                );
                writtenBytes += writeFileAtomic(
                  path.join(safeOut, 'load_flowkit.py'),
                  bundle.loadFlowKitScript,
                );
              }
            } else {
              writtenBytes = writeFileAtomic(safeOut, JSON.stringify(sanitizeForJson(rawResult), null, 2));
            }
            safeResult = {
              format: rawResult?.format ?? args.to ?? args.format,
              outPath: relOut,
              bytes: writtenBytes,
            };
          } else {
            safeResult = sanitizeForJson(rawResult);
          }

          const sampleMeta = this.resolveSampleMeta(args.sampleId);

          // Push full actionable live canvas updates over :47831 WS bridge
          if (toolName === 'inspect' && !filePathJustLoaded) {
            this.emitWs('sample:load', {
              ...sampleMeta,
              ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
            });
          } else if (toolName === 'qc') {
            this.emitWs('qc:highlight', {
              ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
              ...sampleMeta,
              qc: safeResult,
            });
          } else if (toolName === 'propose_gates') {
            const proposals =
              safeResult && typeof safeResult === 'object' && Array.isArray((safeResult as any).proposals)
                ? (safeResult as any).proposals
                : [];
            this.emitWs('gate:propose', {
              ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
              ...sampleMeta,
              gates: proposals.map((p: any) => p.gate),
              proposals,
              workspace: this.context.workspace,
            });
          } else if (toolName === 'plot') {
            this.emitWs('plot:focus', {
              ...sampleMeta,
              channel: args.xChannel,
              xChannel: args.xChannel,
              yChannel: args.yChannel,
            });
          } else if (
            toolName === 'gate' ||
            toolName === 'apply_template' ||
            toolName === 'compensate' ||
            toolName === 'unmix' ||
            toolName === 'migrate'
          ) {
            this.emitWs('workspace:update', {
              tool: toolName,
              action: toolName === 'gate' ? args.action : undefined,
              replace: toolName === 'gate' && args.action === 'remove' ? true : undefined,
              ...sampleMeta,
              gates: this.context.workspace.gates,
              gate: args.gate,
              workspace: this.context.workspace,
              result: safeResult,
              gateCount: this.context.workspace.gates.length,
              sampleCount: this.context.workspace.samples.length,
            });
          }

          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(safeResult, null, 2) }],
              structuredContent: safeResult,
              isError: false,
            },
          };
        }

        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { resources: MCP_RESOURCES },
          };

        case 'resources/read': {
          const uri = String(rpc.params?.uri ?? '');
          let payload: unknown;
          if (uri === 'flowcyto://workspace/current') {
            payload = this.context.workspace;
          } else if (uri === 'flowcyto://fixtures/list') {
            payload = [
              { id: 'pbmc-10color-bundle', name: '10-Color PBMC + Comp + FMO', modality: 'conventional' },
              { id: 'spectral-aurora-bundle', name: 'Cytek Aurora 16-Detector Spectral', modality: 'spectral' },
              { id: 'cytof-helios-bundle', name: 'Helios CyTOF Mass Cytometry', modality: 'cytof' },
              { id: 'cell-cycle-cfse-bundle', name: 'PI Cell Cycle + CFSE Proliferation', modality: 'cell_cycle' },
              { id: 'multiplex-bead-bundle', name: 'LEGENDplex 6-Plex Cytokine Bead Assay', modality: 'bead' },
            ];
          } else if (uri === 'flowcyto://fluorophores') {
            payload = BUILTIN_FLUOROPHORES;
          } else if (uri === 'flowcyto://templates') {
            payload = BUILTIN_GATING_TEMPLATES;
          } else {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown resource URI: "${uri}"` },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(payload, null, 2),
                },
              ],
            },
          };
        }

        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { prompts: MCP_PROMPTS },
          };

        case 'prompts/get': {
          const name = String(rpc.params?.name ?? '');
          const args = (rpc.params?.arguments as Record<string, string>) ?? {};
          const promptDef = MCP_PROMPTS.find((p) => p.name === name);
          if (!promptDef) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown prompt: "${name}"` },
            };
          }
          const messagesByPrompt: Record<string, string> = {
            'analyze-pbmc-folder': `Analyze the PBMC flow cytometry dataset${args.folder ? ` in "${args.folder}"` : ''}: (1) inspect headers & channels, (2) run PeacoQC time-series quality control, (3) compensate using embedded spillover or single-stain controls, (4) call propose_gates and apply_template, (5) validate CCR7/BV605 gate boundary with FMO control, and (6) export population statistics.`,
            'spectral-unmixing-workflow': `Run full-spectrum unmixing using method="${args.method ?? 'nnls'}": extract reference signatures from single-stain controls plus unstained Autofluorescence endmember, inspect condition number and RMS residuals, and summarize unmixed lineage populations.`,
            'fmo-gating-audit': `Audit the gate threshold for channel "${args.channel ?? 'BV605-A'}" against the FMO control using gate(action="check_fmo") with maxFmoLeakagePct=1.0, and recommend an adjusted boundary if leakage exceeds 1%.`,
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: promptDef.description,
              messages: [
                {
                  role: 'user',
                  content: { type: 'text', text: messagesByPrompt[name] },
                },
              ],
            },
          };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: "${rpc.method}"` },
          };
      }
    } catch (err) {
      if (err instanceof SecurityError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32003, message: err.message },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
}

/** Start MCP STDIO transport (newline-delimited JSON-RPC over stdin/stdout). */
export function startStdioMcpServer(options: McpServerOptions = {}): FlowCytoMcpEngine {
  const engine = new FlowCytoMcpEngine(options);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      };
      process.stdout.write(JSON.stringify(errResp) + '\n');
      return;
    }
    const resp = engine.handleRequest(req);
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  });

  return engine;
}

export interface HttpMcpServerOptions extends McpServerOptions {
  port?: number;
  host?: string;
  token?: string;
  maxBodyBytes?: number;
}

export interface RunningHttpMcpServer {
  port: number;
  host: string;
  engine: FlowCytoMcpEngine;
  close: () => Promise<void>;
}

/**
 * Start MCP Streamable HTTP server bound strictly to `127.0.0.1`
 * with strict Host/Origin validation, optional Bearer auth, and payload size limits.
 */
export async function startHttpMcpServer(
  options: HttpMcpServerOptions = {},
): Promise<RunningHttpMcpServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 47832;
  const maxBodyBytes = options.maxBodyBytes ?? 4_194_304;
  const hasEnvToken = Object.prototype.hasOwnProperty.call(process.env, 'FLOWCYTO_MCP_TOKEN');
  const expectedToken =
    options.token !== undefined ? options.token : hasEnvToken ? process.env.FLOWCYTO_MCP_TOKEN : undefined;
  if (expectedToken !== undefined && expectedToken.trim().length === 0) {
    throw new SecurityError('FLOWCYTO_MCP_TOKEN must not be empty', 400);
  }
  const engine = new FlowCytoMcpEngine(options);
  const issuedSessions = new Set<string>();

  const server = http.createServer((req, res) => {
    // 1. Strict Host & Origin checks (mitigate DNS rebinding & cross-site requests)
    if (
      hasDuplicateOriginHeader(req.rawHeaders) ||
      !isAllowedOrigin(req.headers.origin) ||
      !isAllowedHost(req.headers.host)
    ) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden Origin or Host header' }));
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let urlPath = '/';
    try {
      urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }

    // 2. Health endpoint
    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          server: 'flowcyto-mcp',
          tools: ALL_MCP_TOOL_NAMES.length,
        }),
      );
      return;
    }

    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found: use POST /mcp or GET /health' }));
      return;
    }

    // 3. Optional Bearer token verification
    if (!verifyBearerToken(req.headers.authorization, expectedToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing Bearer token' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed: use POST /mcp' }));
      return;
    }

    const contentType = req.headers['content-type'];
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().includes('application/json')
    ) {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unsupported Media Type: expected application/json' }));
      return;
    }

    const incomingSession = req.headers['mcp-session-id'];
    if (incomingSession !== undefined) {
      if (typeof incomingSession !== 'string' || !issuedSessions.has(incomingSession)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown or expired Mcp-Session-Id' }));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Payload exceeds ${maxBodyBytes} byte limit` }));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted || res.writableEnded) return;
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyStr);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          }),
        );
        return;
      }

      const resp = engine.handleRequest(parsed);
      let activeSession = typeof incomingSession === 'string' ? incomingSession : undefined;
      if (
        !activeSession &&
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as { method?: unknown }).method === 'initialize'
      ) {
        activeSession = crypto.randomUUID();
        issuedSessions.add(activeSession);
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (activeSession) headers['Mcp-Session-Id'] = activeSession;
      res.writeHead(resp ? 200 : 202, headers);
      res.end(resp ? JSON.stringify(resp) : '');
    });
  });

  const actualPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : requestedPort);
    });
  });

  return {
    port: actualPort,
    host,
    engine,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export {
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generateSpectralAuroraBundle,
};
