#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startHttpMcpServer, startStdioMcpServer } from './server.js';
import { CanvasWsBridge } from './ws-bridge.js';

export * from './security.js';
export * from './ws-bridge.js';
export * from './server.js';

function resolveRealPathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function runMcpCli(argv: string[]): Promise<void> {
  const isHttp = argv.includes('--http');
  const getArg = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };

  const port = Number.parseInt(getArg('--port') ?? '47832', 10);
  const wsPort = Number.parseInt(getArg('--ws-port') ?? '47831', 10);
  const workspaceRoot = getArg('--workspace-root') ?? process.cwd();
  const token = getArg('--token') ?? process.env.FLOWCYTO_MCP_TOKEN;
  const noWs = argv.includes('--no-ws');

  let wsBridge: CanvasWsBridge | undefined;
  if (!noWs) {
    wsBridge = new CanvasWsBridge({ port: wsPort });
    try {
      await wsBridge.start();
      process.stderr.write(`[flowcyto-mcp] Canvas WS bridge listening on ws://127.0.0.1:${wsBridge.port}\n`);
    } catch {
      // Another instance (e.g., Tauri desktop app) may already host :47831
      wsBridge = undefined;
    }
  }

  if (isHttp) {
    const srv = await startHttpMcpServer({
      port,
      workspaceRoot,
      token,
      wsBridge,
    });
    process.stderr.write(
      `[flowcyto-mcp] Streamable HTTP MCP listening on http://${srv.host}:${srv.port}/mcp\n`,
    );
  } else {
    startStdioMcpServer({ workspaceRoot, wsBridge });
  }
}

const isDirectMain =
  Boolean(process.argv[1]) &&
  resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(fileURLToPath(import.meta.url));

if (isDirectMain) {
  runMcpCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[flowcyto-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
