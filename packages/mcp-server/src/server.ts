import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import {
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  CYTO_TOOLS,
  executeCytoTool,
  parseFcs,
  parseLmd,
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
import {
  hasDuplicateOriginHeader,
  isAllowedHost,
  isAllowedOrigin,
  resolveSafeWorkspacePath,
  SecurityError,
  verifyBearerToken,
} from './security.js';
import { CanvasWsBridge, type WsBridgeEventType } from './ws-bridge.js';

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
  wsBridge?: CanvasWsBridge;
  preloadStarterFixture?: boolean;
}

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
      method: { type: 'string', enum: ['ols', 'nnls'] },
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
      format: { type: 'string', enum: ['svg', 'pdf', 'ascii'] },
      plotType: { type: 'string', enum: ['density', 'contour', 'histogram'] },
      theme: { type: 'string', enum: ['light', 'dark'] },
      colormap: { type: 'string', enum: ['viridis', 'turbo', 'plasma', 'magma', 'jet'] },
      gateId: { type: 'string' },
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

export class FlowCytoMcpEngine {
  readonly workspaceRoot: string;
  readonly context: CytoToolContext;
  readonly wsBridge?: CanvasWsBridge;

  constructor(options: McpServerOptions = {}) {
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
    this.wsBridge = options.wsBridge;
    this.context = {
      datasets: new Map<string, FcsDataset>(),
      workspace: createEmptyWorkspace('FlowCyto MCP Session'),
    };

    if (options.preloadStarterFixture !== false) {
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

  private loadFileIntoContext(userPath: string): string {
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, userPath);
    const bytes = new Uint8Array(fs.readFileSync(safePath));
    const ds = safePath.toLowerCase().endsWith('.lmd') ? parseLmd(bytes).primary : parseFcs(bytes);
    const key = path.basename(safePath);
    this.context.datasets.set(key, ds);
    this.context.activeSampleId = key;
    if (!this.context.workspace.samples.some((s) => s.id === key)) {
      this.context.workspace.samples.push({
        id: key,
        name: ds.sampleName,
        filePath: path.relative(this.workspaceRoot, safePath),
        groupId: 'all_samples',
        modality: ds.modality,
        eventCount: ds.eventCount,
      });
    }
    this.emitWs('sample:load', { sampleId: key, eventCount: ds.eventCount, modality: ds.modality });
    return key;
  }

  private emitWs(type: WsBridgeEventType, payload: unknown): void {
    if (!this.wsBridge) return;
    this.wsBridge.broadcast({ type, payload });
  }

  handleRequest(req: JsonRpcRequest): JsonRpcResponse | null {
    const id = req.id ?? null;

    // Notifications (no id) return null
    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      return null;
    }

    try {
      switch (req.method) {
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
                version: '0.1.0',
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
              tools: CYTO_TOOL_NAMES.map((name) => ({
                name,
                description: CYTO_TOOLS[name].description,
                inputSchema: TOOL_JSON_SCHEMAS[name],
              })),
            },
          };

        case 'tools/call': {
          const params = req.params ?? {};
          const toolName = String(params.name ?? '') as CytoToolName;
          if (!CYTO_TOOL_NAMES.includes(toolName)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: "${toolName}"` },
            };
          }

          const args = { ...((params.arguments as Record<string, unknown>) ?? {}) };

          // Safe filePath loading with strict workspace path containment
          if (typeof args.filePath === 'string' && args.filePath.length > 0) {
            if (toolName === 'migrate') {
              const safePath = resolveSafeWorkspacePath(this.workspaceRoot, args.filePath);
              args.content = fs.readFileSync(safePath, 'utf8');
              args.fileName = args.fileName ?? path.basename(safePath);
            } else {
              const loadedId = this.loadFileIntoContext(args.filePath);
              args.sampleId = loadedId;
            }
            delete args.filePath;
          }

          // Also reject path-traversal attempts passed in sampleId/leftId/rightId
          for (const field of ['sampleId', 'leftId', 'rightId', 'fmoSampleId', 'unstainedId']) {
            const val = args[field];
            if (
              typeof val === 'string' &&
              !this.context.datasets.has(val) &&
              (val.includes('/') || val.includes('\\') || val.includes('..'))
            ) {
              const loadedId = this.loadFileIntoContext(val);
              args[field] = loadedId;
            }
          }

          const rawResult = executeCytoTool(toolName, args, this.context);
          const safeResult = sanitizeForJson(rawResult);

          // Push live canvas updates over :47831 WS bridge
          if (toolName === 'qc') {
            this.emitWs('qc:highlight', safeResult);
          } else if (toolName === 'propose_gates') {
            this.emitWs('gate:propose', safeResult);
          } else if (toolName === 'plot') {
            this.emitWs('plot:focus', { xChannel: args.xChannel, yChannel: args.yChannel });
          } else if (
            toolName === 'gate' ||
            toolName === 'apply_template' ||
            toolName === 'compensate' ||
            toolName === 'unmix' ||
            toolName === 'migrate'
          ) {
            this.emitWs('workspace:update', {
              tool: toolName,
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
          const uri = String(req.params?.uri ?? '');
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
          const name = String(req.params?.name ?? '');
          const args = (req.params?.arguments as Record<string, string>) ?? {};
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
            error: { code: -32601, message: `Method not found: "${req.method}"` },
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
  const expectedToken = options.token ?? process.env.FLOWCYTO_MCP_TOKEN;
  const engine = new FlowCytoMcpEngine(options);
  const sessionId = crypto.randomUUID();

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

    // 2. Health endpoint
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          server: 'flowcyto-mcp',
          tools: CYTO_TOOL_NAMES.length,
        }),
      );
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

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Payload exceeds ${maxBodyBytes} byte limit` }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(bodyStr) as JsonRpcRequest;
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
      res.writeHead(resp ? 200 : 202, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
      });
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
