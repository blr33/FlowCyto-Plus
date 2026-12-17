#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startHttpMcpServer, startStdioMcpServer } from './server.js';
import {
  createWsBridgeOrRelay,
  resolveWsBridgeEndpoint,
  type WsBridgeBroadcaster,
} from './ws-bridge.js';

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
  const wsPortFlag = getArg('--ws-port');
  const wsEndpoint = resolveWsBridgeEndpoint({
    port: wsPortFlag !== undefined ? Number.parseInt(wsPortFlag, 10) : undefined,
    wsUrl: getArg('--ws-url'),
  });
  const workspaceRoot = getArg('--workspace-root') ?? process.cwd();
  const hasEnvToken = Object.prototype.hasOwnProperty.call(process.env, 'FLOWCYTO_MCP_TOKEN');
  const token = getArg('--token') ?? (hasEnvToken ? process.env.FLOWCYTO_MCP_TOKEN : undefined);
  const noWs = argv.includes('--no-ws');
  const noFixtures =
    argv.includes('--no-fixtures') ||
    process.env.FLOWCYTO_NO_FIXTURES === '1' ||
    process.env.FLOWCYTO_NO_FIXTURES === 'true';

  let wsBridge: WsBridgeBroadcaster | undefined;
  if (!noWs) {
    try {
      const resolved = await createWsBridgeOrRelay({
        host: wsEndpoint.host,
        port: wsEndpoint.port,
      });
      wsBridge = resolved.bridge;
      if (resolved.mode === 'server') {
        process.stderr.write(
          `[flowcyto-mcp] Canvas WS bridge listening on ws://${resolved.host}:${resolved.port}\n`,
        );
      } else {
        process.stderr.write(
          `[flowcyto-mcp] Canvas WS bridge already hosted on ws://${resolved.host}:${resolved.port}; relaying live updates in client mode\n`,
        );
      }
    } catch (err) {
      process.stderr.write(
        `[flowcyto-mcp] WS bridge unavailable: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      wsBridge = undefined;
    }
  }

  if (isHttp) {
    const srv = await startHttpMcpServer({
      port,
      workspaceRoot,
      token,
      wsBridge,
      preloadStarterFixture: !noFixtures,
    });
    process.stderr.write(
      `[flowcyto-mcp] Streamable HTTP MCP listening on http://${srv.host}:${srv.port}/mcp\n`,
    );
  } else {
    startStdioMcpServer({
      workspaceRoot,
      wsBridge,
      preloadStarterFixture: !noFixtures,
    });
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
