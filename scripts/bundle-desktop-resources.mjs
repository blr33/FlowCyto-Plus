#!/usr/bin/env node
/**
 * Bundles @flowcyto/mcp-server and @flowcyto/cli into self-contained Node CJS
 * scripts inside apps/desktop/src-tauri/resources/ so packaged Tauri desktop
 * builds ship working MCP and CLI entrypoints out of the box.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

const mcpEntry = path.join(repoRoot, 'packages', 'mcp-server', 'dist', 'index.js');
const cliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const resourcesDir = path.join(repoRoot, 'apps', 'desktop', 'src-tauri', 'resources');
const mcpOut = path.join(resourcesDir, 'flowcyto-mcp.cjs');
const cliOut = path.join(resourcesDir, 'flowcyto-cli.cjs');

for (const [label, entry] of [
  ['@flowcyto/mcp-server', mcpEntry],
  ['@flowcyto/cli', cliEntry],
]) {
  if (!fs.existsSync(entry)) {
    console.error(
      `[bundle-desktop-resources] Missing ${label} build output at ${entry}.\n` +
        `Run "npm run build -w @flowcyto/cyto-data && npm run build -w @flowcyto/cyto-core && npm run build -w @flowcyto/mcp-server && npm run build -w @flowcyto/cli" first.`,
    );
    process.exit(1);
  }
}

fs.mkdirSync(resourcesDir, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'warning',
  external: ['bufferutil', 'utf-8-validate'],
  define: {
    'import.meta.url': '__flowcytoImportMetaUrl',
  },
  banner: {
    js: 'const __flowcytoImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
  },
};

const disableNestedMcpAutostart = {
  name: 'disable-nested-mcp-autostart',
  setup(b) {
    b.onLoad({ filter: /packages[/\\]mcp-server[/\\]dist[/\\]index\.js$/ }, async (args) => {
      const src = await fs.promises.readFile(args.path, 'utf8');
      const patched = src.replace(/if\s*\(\s*isDirectMain\s*\)/g, 'if (false)');
      return { contents: patched, loader: 'js' };
    });
  },
};

await build({
  ...common,
  entryPoints: [mcpEntry],
  outfile: mcpOut,
});

await build({
  ...common,
  entryPoints: [cliEntry],
  outfile: cliOut,
  plugins: [disableNestedMcpAutostart],
});

if (process.platform !== 'win32') {
  fs.chmodSync(mcpOut, 0o755);
  fs.chmodSync(cliOut, 0o755);
}

const mcpKb = (fs.statSync(mcpOut).size / 1024).toFixed(1);
const cliKb = (fs.statSync(cliOut).size / 1024).toFixed(1);
console.log(
  `[bundle-desktop-resources] Bundled resources:\n` +
    `  - ${path.relative(repoRoot, mcpOut)} (${mcpKb} KiB)\n` +
    `  - ${path.relative(repoRoot, cliOut)} (${cliKb} KiB)`,
);
