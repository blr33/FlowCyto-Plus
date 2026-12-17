import crypto from 'node:crypto';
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

function assertNotSymlink(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symbolic link: "${filePath}"`);
    }
    return st;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function ensureNoSymlinkSubdirs(rootDir: string, targetPath: string): void {
  const root = path.resolve(rootDir);
  const parent = path.dirname(path.resolve(targetPath));
  const rel = path.relative(root, parent);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symbolic link directory: "${cur}"`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected directory at "${cur}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
  }
}

function atomicWrite(filePath: string, content: string, mode = 0o600): void {
  const existingStat = assertNotSymlink(filePath);
  if (existingStat) {
    // Respect read-only permissions (e.g. 0444) instead of silently bypassing via rename.
    fs.accessSync(filePath, fs.constants.W_OK);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function backupIfExists(filePath: string): string | undefined {
  const st = assertNotSymlink(filePath);
  if (!st) return undefined;
  fs.accessSync(filePath, fs.constants.W_OK);
  fs.accessSync(path.dirname(filePath), fs.constants.W_OK);
  const rand = crypto.randomBytes(4).toString('hex');
  const bak = `${filePath}.${timestampSlug()}.${rand}.bak`;
  const data = fs.readFileSync(filePath);
  fs.writeFileSync(bak, data, { flag: 'wx', mode: 0o600 });
  return bak;
}

function defaultTargetRootAndPath(
  target: AgentTarget,
  configDirOverride?: string,
): { rootDir: string; configPath: string } {
  const home = os.homedir();
  if (configDirOverride) {
    const base = path.resolve(configDirOverride);
    switch (target) {
      case 'claude-code':
        return { rootDir: base, configPath: path.join(base, 'claude-code', 'mcp.json') };
      case 'claude-desktop':
        return {
          rootDir: base,
          configPath: path.join(base, 'claude-desktop', 'claude_desktop_config.json'),
        };
      case 'codex':
        return { rootDir: base, configPath: path.join(base, 'codex', 'config.toml') };
      case 'antigravity':
        return { rootDir: base, configPath: path.join(base, 'antigravity', 'mcp_config.json') };
      case 'chatgpt':
        return { rootDir: base, configPath: path.join(base, 'chatgpt', 'flowcyto_connector.md') };
    }
  }

  const platform = process.platform;
  switch (target) {
    case 'claude-code':
      return { rootDir: home, configPath: path.join(home, '.claude.json') };
    case 'claude-desktop':
      if (platform === 'darwin') {
        return {
          rootDir: home,
          configPath: path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        };
      }
      if (platform === 'win32') {
        const appData = process.env.APPDATA ?? home;
        return {
          rootDir: appData,
          configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
        };
      }
      return {
        rootDir: home,
        configPath: path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
      };
    case 'codex':
      return { rootDir: home, configPath: path.join(home, '.codex', 'config.toml') };
    case 'antigravity':
      return {
        rootDir: home,
        configPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      };
    case 'chatgpt':
      return {
        rootDir: home,
        configPath: path.join(home, '.config', 'flowcyto', 'chatgpt_connector.md'),
      };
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

/** Strip trailing TOML `#` comment while respecting basic (`"..."`) and literal (`'...'`) strings. */
function stripTomlComment(line: string): string {
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (inQuote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i).trim();
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    }
  }
  return line.trim();
}

/** Validate basic TOML structural integrity before merging so malformed files are rejected. */
function validateTomlStructure(content: string): void {
  const lines = content.split(/\r?\n/);
  let bracketDepth = 0;
  let multilineQuote: '"""' | "'''" | null = null;
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let pos = 0;

    if (multilineQuote !== null) {
      if (multilineQuote === "'''") {
        const endIdx = raw.indexOf("'''");
        if (endIdx < 0) continue;
        pos = endIdx + 3;
        multilineQuote = null;
      } else {
        let escaped = false;
        let closedAt = -1;
        for (let j = 0; j < raw.length; j++) {
          if (escaped) {
            escaped = false;
            continue;
          }
          if (raw[j] === '\\') {
            escaped = true;
            continue;
          }
          if (raw.startsWith('"""', j)) {
            closedAt = j + 3;
            break;
          }
        }
        if (closedAt < 0) continue;
        pos = closedAt;
        multilineQuote = null;
      }
    }

    if (pos === 0) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (bracketDepth === 0 && trimmed.startsWith('[')) {
        const noComment = stripTomlComment(trimmed);
        if (
          (noComment.startsWith('[[') && !noComment.endsWith(']]')) ||
          (!noComment.startsWith('[[') && !noComment.endsWith(']'))
        ) {
          throw new Error(`Malformed TOML table header at line ${i + 1}`);
        }
        currentSection = noComment.replace(/^\[+|\]+$/g, '').trim();
        continue;
      }

      if (bracketDepth === 0) {
        if (
          (!currentSection && /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*=/.test(trimmed)) ||
          (/^(?:mcp_servers|"mcp_servers"|'mcp_servers')\.flowcyto\s*=/.test(trimmed)) ||
          (currentSection === 'mcp_servers' && /^(?:flowcyto|"flowcyto"|'flowcyto')\s*=/.test(trimmed))
        ) {
          throw new Error(`Invalid TOML at line ${i + 1}: "mcp_servers" must be a table`);
        }
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx < 0) {
          throw new Error(`Malformed TOML line ${i + 1}: expected key = value or [table]`);
        }
      }
    }

    let inSingleQuote: '"' | "'" | null = null;
    let esc = false;
    for (let j = pos; j < raw.length; ) {
      const ch = raw[j];
      if (multilineQuote !== null) {
        if (multilineQuote === "'''") {
          if (raw.startsWith("'''", j)) {
            multilineQuote = null;
            j += 3;
            continue;
          }
          j++;
          continue;
        }
        if (esc) {
          esc = false;
          j++;
          continue;
        }
        if (ch === '\\') {
          esc = true;
          j++;
          continue;
        }
        if (raw.startsWith('"""', j)) {
          multilineQuote = null;
          j += 3;
          continue;
        }
        j++;
        continue;
      }

      if (inSingleQuote !== null) {
        if (inSingleQuote === '"' && esc) {
          esc = false;
          j++;
          continue;
        }
        if (inSingleQuote === '"' && ch === '\\') {
          esc = true;
          j++;
          continue;
        }
        if (ch === inSingleQuote) {
          inSingleQuote = null;
        }
        j++;
        continue;
      }

      if (ch === '#') break;
      if (raw.startsWith('"""', j)) {
        multilineQuote = '"""';
        j += 3;
        continue;
      }
      if (raw.startsWith("'''", j)) {
        multilineQuote = "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inSingleQuote = ch;
        j++;
        continue;
      }
      if (ch === '[' || ch === '{') bracketDepth++;
      else if (ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
      j++;
    }
    if (inSingleQuote !== null) {
      throw new Error(`Malformed TOML at line ${i + 1}: unclosed string literal`);
    }
  }

  if (multilineQuote !== null || bracketDepth !== 0) {
    throw new Error('Malformed TOML: unclosed multiline string or bracket/brace');
  }
}

function advanceTomlMultilineState(
  line: string,
  state: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let multiline = state;
  let inSingle: '"' | "'" | null = null;
  let esc = false;
  for (let j = 0; j < line.length; ) {
    const ch = line[j];
    if (multiline !== null) {
      if (multiline === "'''") {
        if (line.startsWith("'''", j)) {
          multiline = null;
          j += 3;
          continue;
        }
        j++;
        continue;
      }
      if (esc) {
        esc = false;
        j++;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        j++;
        continue;
      }
      if (line.startsWith('"""', j)) {
        multiline = null;
        j += 3;
        continue;
      }
      j++;
      continue;
    }
    if (inSingle !== null) {
      if (inSingle === '"' && esc) {
        esc = false;
        j++;
        continue;
      }
      if (inSingle === '"' && ch === '\\') {
        esc = true;
        j++;
        continue;
      }
      if (ch === inSingle) inSingle = null;
      j++;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', j)) {
      multiline = '"""';
      j += 3;
      continue;
    }
    if (line.startsWith("'''", j)) {
      multiline = "'''";
      j += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inSingle = ch;
    }
    j++;
  }
  return multiline;
}

/** Non-destructively merge `[mcp_servers.flowcyto]` into a TOML config file preserving existing comments & tables. */
function mergeCodexTomlConfig(existingContent: string | null): string {
  const blockLines = [
    '[mcp_servers.flowcyto]',
    'command = "flowcyto-mcp"',
    'args = []',
    '',
    '[mcp_servers.flowcyto.env]',
    'FLOWCYTO_WS_PORT = "47831"',
    'FLOWCYTO_WS_URL = "ws://127.0.0.1:47831"',
    '',
  ];
  const block = blockLines.join('\n');

  if (!existingContent || existingContent.trim().length === 0) {
    return `# FlowCyto MCP server configuration for OpenAI Codex\n${block}`;
  }

  validateTomlStructure(existingContent);

  const lines = existingContent.split(/\r?\n/);
  const outLines: string[] = [];
  let multiline: '"""' | "'''" | null = null;
  let skippingSection: 'flowcyto' | 'env' | null = null;
  let insertedBlock = false;

  for (const line of lines) {
    if (multiline === null) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        const header = stripTomlComment(trimmed);
        if (header.startsWith('[') && !header.startsWith('[[') && header.endsWith(']')) {
          const sectionName = header
            .slice(1, -1)
            .split('.')
            .map((p) => p.trim().replace(/^["']|["']$/g, ''))
            .join('.');
          if (sectionName === 'mcp_servers.flowcyto') {
            skippingSection = 'flowcyto';
            if (!insertedBlock) {
              outLines.push(...blockLines);
              insertedBlock = true;
            }
            multiline = advanceTomlMultilineState(line, multiline);
            continue;
          }
          if (sectionName === 'mcp_servers.flowcyto.env') {
            skippingSection = 'env';
            multiline = advanceTomlMultilineState(line, multiline);
            continue;
          }
          skippingSection = null;
        } else if (header.startsWith('[[')) {
          skippingSection = null;
        }
      }
    }

    multiline = advanceTomlMultilineState(line, multiline);
    if (skippingSection !== null) {
      continue;
    }
    outLines.push(line);
  }

  if (insertedBlock) {
    return outLines.join('\n').trimEnd() + '\n';
  }
  const joined = outLines.join('\n').trimEnd();
  return joined ? `${joined}\n\n${block}` : block;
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
    const { rootDir, configPath } = defaultTargetRootAndPath(target, options.configDir);
    ensureNoSymlinkSubdirs(rootDir, configPath);
    const st = assertNotSymlink(configPath);
    if (st && !st.isFile()) {
      throw new Error(`Target path is not a regular file: "${configPath}"`);
    }
    const exists = st !== null;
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

    ensureNoSymlinkSubdirs(rootDir, configPath);
    if (exists) {
      fs.accessSync(configPath, fs.constants.W_OK);
      fs.accessSync(path.dirname(configPath), fs.constants.W_OK);
    }
    const backupPath = backupIfExists(configPath);
    atomicWrite(configPath, nextContent, 0o600);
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
  ensureNoSymlinkSubdirs(dir, attrPath);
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
  atomicWrite(attrPath, lines.join('\n').trimEnd() + '\n', 0o644);

  const gitConfigPath = path.join(dir, '.git', 'config');
  let gitConfigUpdated = false;
  if (fs.existsSync(gitConfigPath)) {
    ensureNoSymlinkSubdirs(dir, gitConfigPath);
    assertNotSymlink(gitConfigPath);
    const existingCfg = fs.readFileSync(gitConfigPath, 'utf8');
    let nextCfg = existingCfg;
    if (!nextCfg.includes('[diff "flowcyto-fcs"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-fcs"]\n\ttextconv = flowcyto inspect --json --\n';
    }
    if (!nextCfg.includes('[diff "flowcyto-workspace"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-workspace"]\n\tcommand = flowcyto diff --\n';
    }
    if (nextCfg !== existingCfg) {
      fs.accessSync(gitConfigPath, fs.constants.W_OK);
      fs.accessSync(path.dirname(gitConfigPath), fs.constants.W_OK);
      backupIfExists(gitConfigPath);
      atomicWrite(gitConfigPath, nextCfg, 0o644);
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

  atomicWrite(skillPath, skillContent, 0o644);
  atomicWrite(agentsPath, agentsContent, 0o644);

  return { dir, skillPath, agentsPath };
}
