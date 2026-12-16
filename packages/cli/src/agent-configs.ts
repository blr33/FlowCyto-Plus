import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type AgentTarget =
  | 'claude-code'
  | 'claude-desktop'
  | 'codex'
  | 'antigravity'
  | 'chatgpt';

export const ALL_AGENT_TARGETS: readonly AgentTarget[] = [
  'claude-code',
  'claude-desktop',
  'codex',
  'antigravity',
  'chatgpt',
];

export interface InstallAgentFileResult {
  target: AgentTarget;
  configPath: string;
  backupPath?: string;
  action: 'created' | 'updated' | 'dry-run';
  format: 'json' | 'toml' | 'markdown';
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function atomicWrite(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function backupIfExists(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const bak = `${filePath}.${timestampSlug()}.bak`;
  fs.copyFileSync(filePath, bak);
  return bak;
}

function defaultTargetPath(target: AgentTarget, configDirOverride?: string): string {
  const home = os.homedir();
  if (configDirOverride) {
    const base = path.resolve(configDirOverride);
    switch (target) {
      case 'claude-code':
        return path.join(base, 'claude-code', 'mcp.json');
      case 'claude-desktop':
        return path.join(base, 'claude-desktop', 'claude_desktop_config.json');
      case 'codex':
        return path.join(base, 'codex', 'config.toml');
      case 'antigravity':
        return path.join(base, 'antigravity', 'mcp_config.json');
      case 'chatgpt':
        return path.join(base, 'chatgpt', 'flowcyto_connector.md');
    }
  }

  const platform = process.platform;
  switch (target) {
    case 'claude-code':
      return path.join(home, '.claude.json');
    case 'claude-desktop':
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'win32') {
        return path.join(process.env.APPDATA ?? home, 'Claude', 'claude_desktop_config.json');
      }
      return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
    case 'codex':
      return path.join(home, '.codex', 'config.toml');
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    case 'chatgpt':
      return path.join(home, '.config', 'flowcyto', 'chatgpt_connector.md');
  }
}

/** Non-destructively merge `mcpServers.flowcyto` into a JSON config file, preserving all existing keys. */
function mergeJsonMcpConfig(existingContent: string | null): string {
  let obj: Record<string, unknown> = {};
  if (existingContent !== null && existingContent.trim().length > 0) {
    const parsed: unknown = JSON.parse(existingContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Existing JSON config root must be an object');
    }
    obj = parsed as Record<string, unknown>;
  }
  const existingServers =
    obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : {};

  obj.mcpServers = {
    ...existingServers,
    flowcyto: {
      command: 'flowcyto-mcp',
      args: [],
      env: {
        FLOWCYTO_WS_PORT: '47831',
        FLOWCYTO_WS_URL: 'ws://127.0.0.1:47831',
      },
    },
  };
  return JSON.stringify(obj, null, 2) + '\n';
}

/** Non-destructively merge `[mcp_servers.flowcyto]` into a TOML config file preserving existing comments & tables. */
function mergeCodexTomlConfig(existingContent: string | null): string {
  const block = [
    '[mcp_servers.flowcyto]',
    'command = "flowcyto-mcp"',
    'args = []',
    '',
    '[mcp_servers.flowcyto.env]',
    'FLOWCYTO_WS_PORT = "47831"',
    'FLOWCYTO_WS_URL = "ws://127.0.0.1:47831"',
    '',
  ].join('\n');

  if (!existingContent || existingContent.trim().length === 0) {
    return `# FlowCyto MCP server configuration for OpenAI Codex\n${block}`;
  }

  // Replace existing [mcp_servers.flowcyto] (and optional [mcp_servers.flowcyto.env]) if present
  const envSectionRegex = /^\[mcp_servers\.flowcyto\.env\][^\S\r\n]*\r?\n(?:(?!^\[)[\s\S]*?)*/m;
  const cleaned = existingContent.replace(envSectionRegex, '');
  const sectionRegex = /^\[mcp_servers\.flowcyto\][^\S\r\n]*\r?\n(?:(?!^\[)[\s\S]*?)*/m;
  if (sectionRegex.test(cleaned)) {
    return cleaned.replace(sectionRegex, block).trimEnd() + '\n';
  }
  return cleaned.trimEnd() + '\n\n' + block;
}

/** Non-destructively merge a managed FlowCyto connector block into a Markdown guide for ChatGPT MCP. */
function mergeChatGptMarkdownConfig(existingContent: string | null): string {
  const startMarker = '<!-- flowcyto:mcp:start -->';
  const endMarker = '<!-- flowcyto:mcp:end -->';
  const block = [
    startMarker,
    '## FlowCyto Local MCP Connector (ChatGPT Desktop / Streamable HTTP)',
    '',
    'Start the local Streamable HTTP MCP endpoint:',
    '',
    '```bash',
    'flowcyto mcp --http --port 47832',
    '```',
    '',
    '- **Endpoint URL**: `http://127.0.0.1:47832/mcp`',
    '- **Health Check**: `http://127.0.0.1:47832/health`',
    '- **Canvas WS Bridge**: `ws://127.0.0.1:47831`',
    endMarker,
  ].join('\n');

  if (!existingContent || existingContent.trim().length === 0) {
    return block + '\n';
  }
  const regex = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`, 'm');
  if (regex.test(existingContent)) {
    return existingContent.replace(regex, block).trimEnd() + '\n';
  }
  return existingContent.trimEnd() + '\n\n' + block + '\n';
}

export function installAgentConfigs(options: {
  targets: readonly AgentTarget[];
  dryRun?: boolean;
  configDir?: string;
}): InstallAgentFileResult[] {
  const results: InstallAgentFileResult[] = [];

  for (const target of options.targets) {
    const configPath = defaultTargetPath(target, options.configDir);
    const exists = fs.existsSync(configPath);
    const existing = exists ? fs.readFileSync(configPath, 'utf8') : null;

    let format: 'json' | 'toml' | 'markdown';
    let nextContent: string;
    if (target === 'codex') {
      format = 'toml';
      nextContent = mergeCodexTomlConfig(existing);
    } else if (target === 'chatgpt') {
      format = 'markdown';
      nextContent = mergeChatGptMarkdownConfig(existing);
    } else {
      format = 'json';
      nextContent = mergeJsonMcpConfig(existing);
    }

    if (options.dryRun) {
      results.push({
        target,
        configPath,
        action: 'dry-run',
        format,
      });
      continue;
    }

    const backupPath = backupIfExists(configPath);
    atomicWrite(configPath, nextContent);
    results.push({
      target,
      configPath,
      backupPath,
      action: exists ? 'updated' : 'created',
      format,
    });
  }

  return results;
}

/** Configure `.gitattributes` and local `.git/config` semantic diff drivers for `.fcs` and `.flowcyto.json`. */
export function runGitInit(targetDir: string): {
  dir: string;
  gitattributesPath: string;
  gitConfigUpdated: boolean;
} {
  const dir = path.resolve(targetDir);
  fs.mkdirSync(dir, { recursive: true });

  const attrPath = path.join(dir, '.gitattributes');
  const existingAttr = fs.existsSync(attrPath) ? fs.readFileSync(attrPath, 'utf8') : '';
  const requiredLines = [
    '*.fcs diff=flowcyto-fcs',
    '*.lmd diff=flowcyto-fcs',
    '*.flowcyto.json diff=flowcyto-workspace',
  ];
  const lines = existingAttr
    ? existingAttr.split(/\r?\n/)
    : ['# FlowCyto semantic cytometry Git diff attributes'];
  for (const line of requiredLines) {
    if (!lines.includes(line)) lines.push(line);
  }
  atomicWrite(attrPath, lines.join('\n').trimEnd() + '\n');

  const gitConfigPath = path.join(dir, '.git', 'config');
  let gitConfigUpdated = false;
  if (fs.existsSync(gitConfigPath)) {
    const existingCfg = fs.readFileSync(gitConfigPath, 'utf8');
    let nextCfg = existingCfg;
    if (!nextCfg.includes('[diff "flowcyto-fcs"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-fcs"]\n\ttextconv = flowcyto inspect --json\n';
    }
    if (!nextCfg.includes('[diff "flowcyto-workspace"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-workspace"]\n\tcommand = flowcyto diff\n';
    }
    if (nextCfg !== existingCfg) {
      backupIfExists(gitConfigPath);
      atomicWrite(gitConfigPath, nextCfg);
      gitConfigUpdated = true;
    }
  }

  return { dir, gitattributesPath: attrPath, gitConfigUpdated };
}

/** Generate domain-tailored `SKILL.md` and `AGENTS.md` for AI cytometry workflows. */
export function runInitAgent(targetDir: string): {
  dir: string;
  skillPath: string;
  agentsPath: string;
} {
  const dir = path.resolve(targetDir);
  fs.mkdirSync(dir, { recursive: true });

  const skillPath = path.join(dir, 'SKILL.md');
  const agentsPath = path.join(dir, 'AGENTS.md');

  const skillContent = `---
name: flowcyto-cytometry
description: Deterministic AI-native flow, spectral, and mass cytometry analysis via FlowCyto CLI and MCP tools.
---

# FlowCyto Cytometry Skill

Use FlowCyto's deterministic tools (\`flowcyto\` CLI with \`--json\` or \`flowcyto-mcp\`) for all flow, spectral, and CyTOF analyses:

1. **Inspect**: \`flowcyto inspect <file.fcs> --json\` to check modality, channels, embedded \`$SPILLOVER\`, and event count.
2. **Quality Control**: \`flowcyto qc <files...> --min-good 0.85 --json\` (exit code \`3\` on QC failure).
3. **Compensation / Spectral Unmixing**:
   - Conventional: \`flowcyto compensate <sample.fcs> --controls <dir> --out comp.fcs\`
   - Full-Spectrum: \`flowcyto unmix <sample.fcs> --controls <dir> --method nnls --autofluorescence\`
4. **Gating & FMO Audit**:
   - Propose gates: \`flowcyto gate <sample.fcs> --propose --workspace study.flowcyto.json\`
   - Validate FMO leakage (\`<= 1%\`): \`flowcyto gate <sample.fcs> --fmo FMO.fcs --workspace study.flowcyto.json\`
   - Batch templating: \`flowcyto apply-template *.fcs --template pbmc-10color-standard --out results/\`
5. **Statistics & Publication Exports**:
   - \`flowcyto stats *.fcs --workspace study.flowcyto.json --format prism\`
   - \`flowcyto plot <sample.fcs> --x FSC-A --y SSC-A --format svg --theme light --out plot.svg\`
   - \`flowcyto convert <sample.fcs> --to wsp|gatingml|anndata|r-script|acs\`
`;

  const agentsContent = `# FlowCyto Repository Agent Instructions

- Treat \`.fcs\` and \`.lmd\` raw acquisition files as immutable inputs.
- Persist all gating hierarchies, transforms, compensation/unmixing matrices, and provenance in version-controlled \`.flowcyto.json\` workspace files.
- Always run \`flowcyto qc --min-good 0.85 --json\` before downstream population statistics or clustering.
- Validate positive gate boundaries against FMO controls whenever FMO tubes are present.
- Use \`--sync\` when the FlowCyto Desktop/Web Studio is open so human reviewers see live gate proposals on \`ws://127.0.0.1:47831\`.
`;

  atomicWrite(skillPath, skillContent);
  atomicWrite(agentsPath, agentsContent);

  return { dir, skillPath, agentsPath };
}
